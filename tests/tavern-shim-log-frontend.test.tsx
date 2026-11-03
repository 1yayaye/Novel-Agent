/** @vitest-environment jsdom */
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelLogEntry, ModelLogSummary, ShimDiagnostic } from '../src/shared/project'
import { ModelLogDialog } from '../src/renderer/components/dialogs/ModelLogDialog'

/**
 * 票据 T6：兼容层诊断在现有日志面板（ModelLogDialog）中的呈现。
 * 面板提供「模型通信 / 兼容层诊断」两个数据流；兼容层诊断区展示未实现 API、
 * 远程脚本拉取失败等条目，拉取失败时提供重试路径（tavern.script.retry）。
 */
const COMPLETED_ENTRY: ModelLogEntry = {
  id: 'log-1',
  startedAt: new Date('2026-11-03T12:00:00').getTime(),
  completedAt: null,
  state: 'completed',
  connectionName: 'Gemini 直连',
  connectionId: 'conn-1',
  model: 'gemini-3.8-flash',
  url: 'https://example.com/v1/chat/completions',
  taskType: 'chat',
  taskId: null,
  attempt: 1,
  transport: 'stream',
  requestPayload: { messages: [{ role: 'user', content: '你好' }] },
  response: null
}

const SHIM_ENTRIES: ShimDiagnostic[] = [
  { kind: 'unimplemented-api', detail: '未实现的酒馆 API 被调用: ctx.registerFunctionTool', at: new Date('2026-11-03T12:01:00').getTime() },
  { kind: 'script-fetch-failed', detail: '远程脚本拉取失败: https://cdn.example/inject.js — ENOTFOUND；预设携带的脚本行为未生效，可在日志面板重试拉取', at: new Date('2026-11-03T12:02:00').getTime() },
  { kind: 'rewrite-timeout', detail: '兼容层脚本改写超时（5000 毫秒），请求已照发', at: new Date('2026-11-03T12:03:00').getTime() }
]

function mockBridge(modelEntries: ModelLogEntry[], shimEntries: ShimDiagnostic[]) {
  let modelCallback: ((summary: ModelLogSummary) => void) | null = null
  let shimCallback: ((entry: ShimDiagnostic) => void) | null = null
  return {
    diagnostics: {
      getModelLogs: vi.fn().mockResolvedValue({ entries: modelEntries }),
      getModelLog: vi.fn().mockResolvedValue({ entry: null }),
      clearModelLogs: vi.fn().mockResolvedValue({ success: true }),
      onModelLog: vi.fn().mockImplementation((cb: (summary: ModelLogSummary) => void) => {
        modelCallback = cb
        return () => { modelCallback = null }
      }),
      getShimDiagnostics: vi.fn().mockResolvedValue({ entries: shimEntries }),
      clearShimDiagnostics: vi.fn().mockResolvedValue({ success: true }),
      onShimLog: vi.fn().mockImplementation((cb: (entry: ShimDiagnostic) => void) => {
        shimCallback = cb
        return () => { shimCallback = null }
      }),
      _triggerShimLog: (entry: ShimDiagnostic) => { if (shimCallback) shimCallback(entry) }
    },
    tavern: {
      retryScriptFetch: vi.fn().mockResolvedValue({ ok: true })
    }
  }
}

let bridge: ReturnType<typeof mockBridge>

function setupBridge(modelEntries: ModelLogEntry[] = [], shimEntries: ShimDiagnostic[] = []) {
  bridge = mockBridge(modelEntries, shimEntries)
  Object.defineProperty(window, 'novelAgent', { configurable: true, value: bridge })
}

beforeEach(() => {
  setupBridge()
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

function openShimTab() {
  fireEvent.click(screen.getByRole('button', { name: /兼容层诊断/ }))
}

describe('ModelLogDialog：兼容层诊断区', () => {
  it('切换到兼容层诊断标签后展示诊断条目（kind 与 detail）', async () => {
    setupBridge([], SHIM_ENTRIES)
    render(<ModelLogDialog onClose={vi.fn()} />)

    openShimTab()
    expect(await screen.findByText(/registerFunctionTool/)).toBeTruthy()
    expect(screen.getByText(/远程脚本拉取失败: https:\/\/cdn\.example\/inject\.js/)).toBeTruthy()
    expect(screen.getByText(/兼容层脚本改写超时（5000 毫秒），请求已照发/)).toBeTruthy()
    expect(bridge.diagnostics.getShimDiagnostics).toHaveBeenCalled()
  })

  it('存在 script-fetch-failed 条目时提供重试拉取按钮，点击调用 tavern.script.retry', async () => {
    setupBridge([], SHIM_ENTRIES)
    render(<ModelLogDialog onClose={vi.fn()} />)

    openShimTab()
    const retryButton = (await screen.findByRole('button', { name: /重试拉取/ })) as HTMLButtonElement
    expect(retryButton.disabled).toBe(false)
    fireEvent.click(retryButton)
    await waitFor(() => expect(bridge.tavern.retryScriptFetch).toHaveBeenCalledTimes(1))
  })

  it('无拉取失败时重试按钮禁用（无可重试项）', async () => {
    setupBridge([], [SHIM_ENTRIES[0]])
    render(<ModelLogDialog onClose={vi.fn()} />)

    openShimTab()
    const retryButton = (await screen.findByRole('button', { name: /重试拉取/ })) as HTMLButtonElement
    expect(retryButton.disabled).toBe(true)
  })

  it('diagnostics:shim-log 推送实时追加条目', async () => {
    setupBridge([], [])
    render(<ModelLogDialog onClose={vi.fn()} />)

    openShimTab()
    await screen.findByRole('button', { name: /重试拉取/ })
    bridge.diagnostics._triggerShimLog({
      kind: 'script-fetch-failed',
      detail: '远程脚本拉取失败: https://cdn.example/late.js — timeout',
      at: Date.now()
    })
    expect(await screen.findByText(/https:\/\/cdn\.example\/late\.js/)).toBeTruthy()
  })

  it('模型通信标签仍是默认视图，不受兼容层诊断数据影响', async () => {
    setupBridge([COMPLETED_ENTRY], SHIM_ENTRIES)
    render(<ModelLogDialog onClose={vi.fn()} />)

    expect(await screen.findByText(/Chat Completion request:/)).toBeTruthy()
    expect(screen.queryByText(/registerFunctionTool/)).toBeNull()
  })
})
