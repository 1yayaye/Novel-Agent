/** @vitest-environment jsdom */
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelLogEntry, ModelLogSummary } from '../src/shared/project'
import { ModelLogDialog } from '../src/renderer/components/dialogs/ModelLogDialog'

const COMPLETED_ENTRY: ModelLogEntry = {
  id: 'log-completed-1',
  startedAt: new Date('2026-11-03T12:34:56').getTime(),
  completedAt: new Date('2026-11-03T12:35:07').getTime(),
  state: 'completed',
  connectionName: 'Gemini 直连',
  connectionId: 'conn-1',
  model: 'gemini-3.8-flash',
  url: 'https://example.com/v1/chat/completions',
  taskType: 'chat',
  taskId: null,
  attempt: 1,
  transport: 'stream',
  requestPayload: {
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: '为第一章写一段开头' }],
    temperature: 0.7
  },
  response: {
    httpStatus: 200,
    finishReason: 'stop',
    text: '这是模型的返回文本。',
    toolCalls: null,
    usage: { promptTokens: 2536, completionTokens: 1203, totalTokens: 3739 },
    ttftMs: 320,
    durationMs: 11100,
    error: null
  }
}

const PENDING_ENTRY: ModelLogEntry = {
  id: 'log-pending-2',
  startedAt: new Date('2026-11-03T12:36:00').getTime(),
  completedAt: null,
  state: 'pending',
  connectionName: 'Gemini 直连',
  connectionId: 'conn-1',
  model: 'gemini-3.8-flash',
  url: 'https://example.com/v1/chat/completions',
  taskType: 'continue',
  taskId: 'task-9',
  attempt: 2,
  transport: 'stream',
  requestPayload: { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: '继续写' }] },
  response: null
}

function toSummary(entry: ModelLogEntry): ModelLogSummary {
  const { requestPayload: _payload, response, ...rest } = entry
  return { ...rest, hasResponse: response !== null }
}

function mockBridge(initialEntries: ModelLogEntry[]) {
  let callback: ((summary: ModelLogSummary) => void) | null = null
  return {
    diagnostics: {
      getModelLogs: vi.fn().mockResolvedValue({ entries: initialEntries }),
      getModelLog: vi.fn().mockImplementation(async (input: { id: string }) => ({
        entry: initialEntries.find((entry) => entry.id === input.id) ?? null
      })),
      clearModelLogs: vi.fn().mockResolvedValue({ success: true }),
      onModelLog: vi.fn().mockImplementation((cb: (summary: ModelLogSummary) => void) => {
        callback = cb
        return () => { callback = null }
      }),
      // 兼容层诊断流（票据 T6）：面板挂载即订阅，本文件只关心模型通信视图
      getShimDiagnostics: vi.fn().mockResolvedValue({ entries: [] }),
      clearShimDiagnostics: vi.fn().mockResolvedValue({ success: true }),
      onShimLog: vi.fn().mockReturnValue(() => {}),
      _triggerSummary: (summary: ModelLogSummary) => {
        if (callback) callback(summary)
      }
    },
    tavern: {
      retryScriptFetch: vi.fn().mockResolvedValue({ ok: true })
    }
  }
}

let bridge: ReturnType<typeof mockBridge>

function setupBridge(initialEntries: ModelLogEntry[]) {
  bridge = mockBridge(initialEntries)
  Object.defineProperty(window, 'novelAgent', { configurable: true, value: bridge })
}

beforeEach(() => {
  setupBridge([])
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ModelLogDialog (model communication console view)', () => {
  it('renders initial entries as terminal blocks with request JSON and status lines', async () => {
    setupBridge([COMPLETED_ENTRY, PENDING_ENTRY])
    render(<ModelLogDialog onClose={vi.fn()} />)

    await waitFor(() => expect(bridge.diagnostics.getModelLogs).toHaveBeenCalled())
    // 两条记录各渲染一个请求块
    expect((await screen.findAllByText(/Chat Completion request:/)).length).toBe(2)
    // 请求 payload 完整 JSON（两条请求体各含各自的消息文本）
    expect(screen.getByText(/"temperature": 0\.7/)).toBeTruthy()
    expect(screen.getByText(/为第一章写一段开头/)).toBeTruthy()
    expect(screen.getByText(/继续写/)).toBeTruthy()
    // completed 条目的返回与结束行
    expect(screen.getByText(/Response:/)).toBeTruthy()
    expect(screen.getByText(/这是模型的返回文本。/)).toBeTruthy()
    expect(screen.getByText(/finished \(200 · 11\.1s · finish_reason=stop · prompt 2536 \/ completion 1203 \/ total 3739 tokens\)/)).toBeTruthy()
    // pending 条目的进行中文案
    expect(screen.getByText(/Streaming request in progress/)).toBeTruthy()
    // 头部元信息
    expect(screen.getByText(/taskType=chat · attempt 1 · stream/)).toBeTruthy()
    expect(screen.getByText(/模型通信（2）/)).toBeTruthy()
  })

  it('updates an existing block in place when a settle event arrives for a known id', async () => {
    setupBridge([PENDING_ENTRY])
    render(<ModelLogDialog onClose={vi.fn()} />)

    expect(await screen.findByText(/Streaming request in progress/)).toBeTruthy()
    expect(screen.queryByText(/finished \(200/)).toBeNull()

    const settled = {
      ...PENDING_ENTRY,
      state: 'completed' as const,
      completedAt: new Date('2026-11-03T12:36:09').getTime(),
      response: {
        httpStatus: 200,
        finishReason: 'stop',
        text: '续写结果。',
        toolCalls: null,
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        ttftMs: 200,
        durationMs: 9000,
        error: null
      }
    }
    bridge.diagnostics.getModelLog.mockResolvedValue({ entry: settled })
    bridge.diagnostics._triggerSummary(toSummary(settled))

    await screen.findByText(/finished \(200 · 9\.0s · finish_reason=stop · prompt 100 \/ completion 50 \/ total 150 tokens\)/)
    expect(bridge.diagnostics.getModelLog).toHaveBeenCalledWith({ id: PENDING_ENTRY.id })
    // 原位更新：pending 行被替换而不是追加新块
    expect(screen.queryByText(/Streaming request in progress/)).toBeNull()
    expect(screen.getByText(/续写结果。/)).toBeTruthy()
    expect(screen.getByText(/模型通信（1）/)).toBeTruthy()
  })

  it('appends a new block when an event with an unknown id arrives', async () => {
    setupBridge([COMPLETED_ENTRY])
    render(<ModelLogDialog onClose={vi.fn()} />)

    expect(await screen.findByText(/这是模型的返回文本。/)).toBeTruthy()

    const fresh: ModelLogEntry = {
      ...PENDING_ENTRY,
      id: 'log-new-3',
      state: 'failed',
      response: {
        httpStatus: 429,
        finishReason: null,
        text: '',
        toolCalls: null,
        usage: null,
        ttftMs: null,
        durationMs: 4200,
        error: { code: 'RATE_LIMITED', message: '请求过于频繁' }
      }
    }
    bridge.diagnostics.getModelLog.mockResolvedValue({ entry: fresh })
    bridge.diagnostics._triggerSummary(toSummary(fresh))

    await screen.findByText(/failed \(RATE_LIMITED\): 请求过于频繁/)
    expect(screen.getByText(/模型通信（2）/)).toBeTruthy()
    // 旧条目仍在
    expect(screen.getByText(/这是模型的返回文本。/)).toBeTruthy()
  })

  it('clears the local list and calls clearModelLogs when the clear button is clicked', async () => {
    setupBridge([COMPLETED_ENTRY, PENDING_ENTRY])
    render(<ModelLogDialog onClose={vi.fn()} />)

    await screen.findAllByText(/Chat Completion request:/)
    fireEvent.click(screen.getByRole('button', { name: /清空/ }))

    await waitFor(() => expect(bridge.diagnostics.clearModelLogs).toHaveBeenCalled())
    expect(await screen.findByText('暂无记录')).toBeTruthy()
    expect(screen.queryByText(/Chat Completion request:/)).toBeNull()
  })

  it('copies the whole rendered text via navigator.clipboard.writeText', async () => {
    setupBridge([COMPLETED_ENTRY])
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<ModelLogDialog onClose={vi.fn()} />)

    await screen.findByText(/Chat Completion request:/)
    fireEvent.click(screen.getByRole('button', { name: /复制全部/ }))

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const copied = writeText.mock.calls[0][0] as string
    expect(copied).toContain('Chat Completion request:')
    expect(copied).toContain('finished (200 · 11.1s')
  })
})
