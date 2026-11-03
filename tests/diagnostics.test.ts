import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DiagnosticsService } from '../src/main/diagnostics'
import type { ModelLogEntry, ModelLogSummary } from '../src/shared/contracts/system'

describe('DiagnosticsService', () => {
  let tempDir: string
  let service: DiagnosticsService

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'novel-agent-diag-test-'))
    service = new DiagnosticsService(tempDir)
  })

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  })

  it('redacts sensitive headers containing auth, key, secret, or token', () => {
    const rawHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-1234567890',
      'X-API-Key': 'secret-token-value',
      'Custom-Token': 'auth-token',
      'X-Normal-Header': 'public-value'
    }

    const redacted = service.redactHeaders(rawHeaders)
    expect(redacted['Content-Type']).toBe('application/json')
    expect(redacted['Authorization']).toBe('[REDACTED]')
    expect(redacted['X-API-Key']).toBe('[REDACTED]')
    expect(redacted['Custom-Token']).toBe('[REDACTED]')
    expect(redacted['X-Normal-Header']).toBe('public-value')
  })

  it('logs standard summary events to events.log without logging text payload', () => {
    service.logTaskEvent({
      taskId: 'task-123',
      taskType: 'continue',
      durationMs: 450,
      statusCode: 200,
      inputTokens: 120,
      outputTokens: 80,
      error: 'AUDIT_SECRET_MARKER'
    })

    const eventsLogPath = join(tempDir, 'logs', 'events.log')
    expect(existsSync(eventsLogPath)).toBe(true)

    const content = readFileSync(eventsLogPath, 'utf8')
    expect(content).toContain('"taskType":"continue"')
    expect(content).toContain('"durationMs":450')
    expect(content).toContain('"inputTokens":120')
    expect(content).not.toContain('AUDIT_SECRET_MARKER')
    expect(content).toContain('"error":"UNKNOWN_ERROR"')
  })

  it('writes detailed content payloads only when detailed logging is enabled', () => {
    const stateBefore = service.getLogState()
    expect(stateBefore.detailedLoggingEnabled).toBe(false)

    // Log payload when disabled
    service.logDetailedPayload('chat_request', { prompt: 'Secret novel paragraph' })
    expect(readdirSync(stateBefore.logDirectory).filter((f) => f.endsWith('.json')).length).toBe(0)

    // Enable detailed logging
    const stateAfter = service.setDetailedLogging(true)
    expect(stateAfter.detailedLoggingEnabled).toBe(true)
    expect(existsSync(stateAfter.logDirectory)).toBe(true)

    service.logDetailedPayload('chat_request', { prompt: 'Detailed prompt for debugging' })
    const files = readdirSync(stateAfter.logDirectory).filter((f) => f.endsWith('.json'))
    expect(files.length).toBe(1)

    const content = readFileSync(join(stateAfter.logDirectory, files[0]), 'utf8')
    expect(content).toContain('Detailed prompt for debugging')

    // Clear detailed logs
    service.clearDetailedLogs()
    expect(readdirSync(stateAfter.logDirectory).filter((f) => f.endsWith('.json')).length).toBe(0)
  })

  it('cleans leftover sessions from previous crashes on startup', () => {
    const logsDir = join(tempDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    const leftoverDir = join(logsDir, 'session-old-crashed-123')
    mkdirSync(leftoverDir, { recursive: true })
    writeFileSync(join(leftoverDir, 'leftover.log'), 'test')

    expect(existsSync(leftoverDir)).toBe(true)

    // Create new service instance -> triggers cleanLeftoverSessions
    const newService = new DiagnosticsService(tempDir)
    expect(existsSync(leftoverDir)).toBe(false)

    // cleanUp removes current session
    newService.setDetailedLogging(true)
    const currentSessionDir = newService.getLogState().logDirectory
    expect(existsSync(currentSessionDir)).toBe(true)
    newService.cleanUp()
    expect(existsSync(currentSessionDir)).toBe(false)
  })

  describe('model communication log', () => {
    const recordRequest = (overrides: Partial<Parameters<DiagnosticsService['recordModelRequest']>[0]> = {}) => {
      return service.recordModelRequest({
        connection: { id: 'conn-1', name: '测试连接', model: 'test-model' },
        url: 'http://localhost/v1/chat/completions',
        taskType: 'chat',
        taskId: 'task-1',
        attempt: 0,
        transport: 'non_stream',
        requestPayload: { model: 'test-model', messages: [{ role: 'user', content: '你好' }] },
        ...overrides
      })
    }

    it('records request -> response lifecycle and lists entries in time order', () => {
      const first = recordRequest()
      const second = recordRequest({ attempt: 1, transport: 'stream' })

      expect(first.state).toBe('pending')
      expect(first.completedAt).toBeNull()
      expect(first.response).toBeNull()
      expect(service.getModelLogs().map((entry) => entry.id)).toEqual([first.id, second.id])

      const completed = service.recordModelResponse(first.id, {
        httpStatus: 200,
        finishReason: 'stop',
        text: '回答',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        durationMs: 120
      })
      expect(completed?.id).toBe(first.id)
      expect(completed?.state).toBe('completed')
      expect(completed?.completedAt).not.toBeNull()
      expect(completed?.response?.text).toBe('回答')

      const failed = service.recordModelResponse(second.id, {
        httpStatus: 500,
        error: { code: 'CONNECTION_FAILED', message: '服务端错误' }
      })
      expect(failed?.state).toBe('failed')

      const logs = service.getModelLogs()
      expect(logs).toHaveLength(2)
      expect(logs[0].response?.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 })
      expect(logs[1].response?.error?.code).toBe('CONNECTION_FAILED')
    })

    it('returns null for unknown ids on getModelLog and recordModelResponse', () => {
      expect(service.getModelLog('missing-id')).toBeNull()
      expect(service.recordModelResponse('missing-id', { text: 'x' })).toBeNull()
    })

    it('evicts the oldest entries beyond the 60-entry ring buffer', () => {
      for (let attempt = 0; attempt < 65; attempt++) {
        recordRequest({ attempt })
      }
      const logs = service.getModelLogs()
      expect(logs).toHaveLength(60)
      expect(logs[0].attempt).toBe(5)
      expect(logs[59].attempt).toBe(64)
    })

    it('clearModelLogs empties the buffer and deletes the jsonl file', () => {
      recordRequest()
      const logPath = join(tempDir, 'logs', 'model-log.jsonl')
      expect(existsSync(logPath)).toBe(true)

      expect(service.clearModelLogs()).toEqual({ success: true })
      expect(existsSync(logPath)).toBe(false)
      expect(service.getModelLogs()).toEqual([])
    })

    it('restores entries from model-log.jsonl in a new service instance on the same dataPath', () => {
      const first = recordRequest()
      const second = recordRequest({ attempt: 1, transport: 'stream', requestPayload: { stream: true } })
      service.recordModelResponse(first.id, {
        httpStatus: 200,
        finishReason: 'stop',
        text: '持久化',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
      })

      const restored = new DiagnosticsService(tempDir).getModelLogs()
      expect(restored.map((entry) => entry.id)).toEqual([first.id, second.id])
      expect(restored[0].state).toBe('completed')
      expect(restored[0].completedAt).not.toBeNull()
      expect(restored[0].response?.text).toBe('持久化')
      expect(restored[0].requestPayload).toEqual({ model: 'test-model', messages: [{ role: 'user', content: '你好' }] })
      expect(restored[1].state).toBe('pending')
      expect(restored[1].response).toBeNull()
      expect(restored[1].requestPayload).toEqual({ stream: true })
    })

    it('skips corrupt lines and orphan response lines when loading the jsonl file', () => {
      const entry: ModelLogEntry = {
        id: 'entry-manual',
        startedAt: 1000,
        completedAt: 1100,
        state: 'completed',
        connectionName: 'C',
        connectionId: 'c1',
        model: 'm',
        url: 'http://x',
        taskType: null,
        taskId: null,
        attempt: 0,
        transport: 'non_stream',
        requestPayload: { ok: true },
        response: null
      }
      const responseLine = JSON.stringify({
        type: 'response', id: 'entry-manual', completedAt: 1100,
        httpStatus: 200, finishReason: 'stop', text: 'ok',
        toolCalls: null, usage: null, ttftMs: null, durationMs: 100, error: null
      })
      const orphanResponse = JSON.stringify({
        type: 'response', id: 'orphan', completedAt: 1200,
        httpStatus: 200, finishReason: null, text: 'orphan',
        toolCalls: null, usage: null, ttftMs: null, durationMs: 1, error: null
      })
      const logPath = join(tempDir, 'logs', 'model-log.jsonl')
      writeFileSync(logPath, `${JSON.stringify({ type: 'request', ...entry })}\n{corrupt line\n${orphanResponse}\n${responseLine}\n`, 'utf8')

      const restored = new DiagnosticsService(tempDir).getModelLogs()
      expect(restored).toHaveLength(1)
      expect(restored[0].id).toBe('entry-manual')
      expect(restored[0].state).toBe('completed')
      expect(restored[0].response?.text).toBe('ok')
      expect(restored[0].response?.durationMs).toBe(100)
    })

    it('notifies the single listener with summaries carrying no payload or response', () => {
      const summaries: ModelLogSummary[] = []
      service.setModelLogListener((summary) => summaries.push(summary))

      const entry = recordRequest()
      expect(summaries).toHaveLength(1)
      expect(summaries[0].id).toBe(entry.id)
      expect(summaries[0].state).toBe('pending')
      expect(summaries[0].hasResponse).toBe(false)
      expect(summaries[0]).not.toHaveProperty('requestPayload')
      expect(summaries[0]).not.toHaveProperty('response')

      service.recordModelResponse(entry.id, { httpStatus: 200, text: 'done' })
      expect(summaries).toHaveLength(2)
      expect(summaries[1].state).toBe('completed')
      expect(summaries[1].hasResponse).toBe(true)

      // 单监听者语义：后设置的覆盖前者
      const lateSummaries: ModelLogSummary[] = []
      service.setModelLogListener((summary) => lateSummaries.push(summary))
      recordRequest()
      expect(summaries).toHaveLength(2)
      expect(lateSummaries).toHaveLength(1)
    })
  })
})
