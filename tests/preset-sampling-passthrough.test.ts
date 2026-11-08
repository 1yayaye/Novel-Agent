import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConnectionStore, calculateContentTargetFingerprint } from '../src/main/connection-store'
import { ModelGateway } from '../src/main/model-gateway'
import { DiagnosticsService } from '../src/main/diagnostics'
import type { PresetSampling } from '../src/shared/prompt-settings'

/**
 * 采样参数直通（票据 T5）：静态导入读出的预设采样字段（temperature / top_p /
 * reasoning_effort / max_tokens）经网关构造期注入的采样提供者进入请求构建，
 * 对齐酒馆行为（ST openai.js：settings.temp_openai / top_p_openai /
 * reasoning_effort / openai_max_tokens 直通 wire 字段）。
 */

function listen(server: import('node:http').Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`)
    })
  })
}

function createHarness(sampling: PresetSampling | null) {
  const requests: Record<string, unknown>[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      try { requests.push(JSON.parse(raw)) } catch { requests.push({}) }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
    })
  })
  const tempDir = mkdtempSync(join(tmpdir(), 'gw-sampling-'))
  const store = new ConnectionStore(tempDir)
  const diagnostics = new DiagnosticsService(tempDir)
  const gateway = new ModelGateway(store, diagnostics, undefined, sampling ? () => sampling : () => null)
  return {
    requests,
    gateway,
    server,
    async connect(serverUrl: string) {
      const connection = store.create({
        name: '测试连接', kind: 'generation', baseUrl: serverUrl, model: 'test-model',
        isLocalService: true, contextWindow: 128000, maxOutputTokens: 1024, safetyMarginRatio: 0.1, tokenEstimationRatio: 1.5
      })
      store.confirmContentTarget(connection.id, calculateContentTargetFingerprint(connection.baseUrl, connection.model))
      return connection
    },
    cleanup() {
      server.close()
      try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
    }
  }
}

describe('ModelGateway × 预设采样参数直通', () => {
  it('预设采样字段进入请求体（wire 字段名 temperature/top_p/reasoning_effort/max_tokens）', async () => {
    const h = createHarness({ temperature: 0.7, top_p: 0.95, reasoning_effort: 'high', max_tokens: 2048 })
    const serverUrl = await listen(h.server)
    const connection = await h.connect(serverUrl)
    try {
      await h.gateway.chatCompletion({ connectionId: connection.id, messages: [{ role: 'user', content: '写一段' }] })
      expect(h.requests[0].temperature).toBe(0.7)
      expect(h.requests[0].top_p).toBe(0.95)
      expect(h.requests[0].reasoning_effort).toBe('high')
      expect(h.requests[0].max_tokens).toBe(2048)
    } finally {
      h.cleanup()
    }
  })

  it('显式调用参数优先于预设采样；无采样字段不产生对应 wire 字段', async () => {
    const h = createHarness({ temperature: 0.7, max_tokens: 2048 })
    const serverUrl = await listen(h.server)
    const connection = await h.connect(serverUrl)
    try {
      await h.gateway.chatCompletion({
        connectionId: connection.id,
        messages: [{ role: 'user', content: '写一段' }],
        maxTokens: 512
      })
      expect(h.requests[0].temperature).toBe(0.7)
      expect(h.requests[0].max_tokens).toBe(512)
      expect('top_p' in h.requests[0]).toBe(false)
      expect('reasoning_effort' in h.requests[0]).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  it('无活跃预设采样时请求体与现状一致（connection.maxOutputTokens 兜底，无 top_p）', async () => {
    const h = createHarness(null)
    const serverUrl = await listen(h.server)
    const connection = await h.connect(serverUrl)
    try {
      await h.gateway.chatCompletion({ connectionId: connection.id, messages: [{ role: 'user', content: '写一段' }] })
      expect(h.requests[0].max_tokens).toBe(1024)
      expect('top_p' in h.requests[0]).toBe(false)
      expect('temperature' in h.requests[0]).toBe(false)
    } finally {
      h.cleanup()
    }
  })
})
