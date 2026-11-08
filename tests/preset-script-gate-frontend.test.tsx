/** @vitest-environment jsdom */
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PRESET_STORE, type PresetStoreData, type NovelPromptPreset } from '../src/shared/prompt-settings'
import { CreativeSettingsDialog } from '../src/renderer/components/dialogs/CreativeSettingsDialog'
import { PresetConversionReportView } from '../src/renderer/components/dialogs/PresetConversionReportView'

vi.mock('../src/renderer/components/editor/ProseEditor.js', () => ({
  ProseEditor: ({ value, onChange }: any) => <textarea aria-label="作品规则正文" value={value} onChange={(event) => onChange(event.target.value)} />
}))

const scriptedPreset: NovelPromptPreset = {
  id: 'scripted-1',
  name: '脚本预设',
  blocks: [{ id: 'b1', name: '主提示', role: 'system', content: '写小说', enabled: true, position: 'relative', depth: 0, order: 0 }],
  remoteScripts: [{ url: 'https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js', foundIn: ['SPreset'] }],
  scriptExecution: { confirmed: false },
  createdAt: 1,
  updatedAt: 1
}

const scriptlessPreset: NovelPromptPreset = {
  id: 'plain-1',
  name: '无脚本预设',
  blocks: [{ id: 'b1', name: '主提示', role: 'system', content: '写小说', enabled: true, position: 'relative', depth: 0, order: 0 }],
  createdAt: 1,
  updatedAt: 1
}

function api() {
  return {
    prompt: {
      getPresetStore: vi.fn().mockResolvedValue({ store: { ...structuredClone(DEFAULT_PRESET_STORE), activePresetId: scriptedPreset.id, presets: [scriptedPreset] }, warnings: [] }),
      savePresetStore: vi.fn().mockImplementation(async (input) => ({ store: structuredClone(input), warnings: [] })),
      parseTavernFile: vi.fn(),
      getBundle: vi.fn().mockResolvedValue({ rules: { content: '', version: 1 }, presets: [], styleSamples: [] })
    },
    connection: { list: vi.fn().mockResolvedValue([]) },
    preset: { list: vi.fn().mockResolvedValue([]) },
    styleSample: { list: vi.fn().mockResolvedValue([]) },
    creativeRule: { update: vi.fn() }
  }
}

let bridge: ReturnType<typeof api>
beforeEach(() => {
  bridge = api()
  Object.defineProperty(window, 'novelAgent', { configurable: true, value: bridge })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: vi.fn().mockImplementation((query) => ({ matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })) })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

function savedPayload(): PresetStoreData {
  const call = bridge.prompt.savePresetStore.mock.calls.at(-1)
  if (!call) throw new Error('savePresetStore 尚未被调用')
  return call[0] as PresetStoreData
}

describe('导入界面的脚本执行门禁（T2）', () => {
  it('带远程脚本的预设展示远程清单、用途说明与未确认状态（默认拒绝）', async () => {
    render(<CreativeSettingsDialog onClose={vi.fn()} />)
    await screen.findByText('https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js')
    // 用途说明：脚本运行时会从远程地址拉取代码并注入执行
    expect(screen.getByText(/拉取代码并注入执行/)).toBeTruthy()
    // 默认未确认：开关未勾选，并明确标注拒绝
    const confirm = screen.getByRole('switch', { name: '启用脚本执行' }) as HTMLInputElement
    expect(confirm.checked).toBe(false)
    expect(screen.getByText('未确认（拒绝执行）')).toBeTruthy()
  })

  it('逐预设确认后随「保存全局设置」持久化', async () => {
    render(<CreativeSettingsDialog onClose={vi.fn()} />)
    await screen.findByText('https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js')
    fireEvent.click(screen.getByRole('switch', { name: '启用脚本执行' }))
    expect(screen.getByText('已确认')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存全局设置' }))
    await waitFor(() => expect(bridge.prompt.savePresetStore).toHaveBeenCalledTimes(1))
    const payload = savedPayload()
    expect(payload.presets.find((p) => p.id === scriptedPreset.id)?.scriptExecution).toEqual({ confirmed: true })
    // 未确认不改变全局开关
    expect(payload.scriptExecutionEnabled).toBe(false)
  })

  it('全局脚本执行开关默认关闭，可随时开启并保存', async () => {
    render(<CreativeSettingsDialog onClose={vi.fn()} />)
    const globalSwitch = await screen.findByRole('switch', { name: '允许预设脚本执行' }) as HTMLInputElement
    expect(globalSwitch.checked).toBe(false)
    fireEvent.click(globalSwitch)
    fireEvent.click(screen.getByRole('button', { name: '保存全局设置' }))
    await waitFor(() => expect(bridge.prompt.savePresetStore).toHaveBeenCalledTimes(1))
    expect(savedPayload().scriptExecutionEnabled).toBe(true)
  })

  it('无脚本预设不展示远程脚本面板，保存负载不含门禁字段', async () => {
    bridge.prompt.getPresetStore.mockResolvedValue({ store: { ...structuredClone(DEFAULT_PRESET_STORE), activePresetId: scriptlessPreset.id, presets: [scriptlessPreset] }, warnings: [] })
    render(<CreativeSettingsDialog onClose={vi.fn()} />)
    await screen.findByRole('switch', { name: '主提示' })
    expect(screen.queryByText('远程脚本清单')).toBeNull()
    expect(screen.queryByRole('switch', { name: '启用脚本执行' })).toBeNull()
    // 无脚本预设下全局开关照常可用（切换产生待保存修改）
    fireEvent.click(screen.getByRole('switch', { name: '允许预设脚本执行' }))
    fireEvent.click(screen.getByRole('button', { name: '保存全局设置' }))
    await waitFor(() => expect(bridge.prompt.savePresetStore).toHaveBeenCalledTimes(1))
    const payload = savedPayload()
    expect(payload.scriptExecutionEnabled).toBe(true)
    expect(payload.presets[0].scriptExecution).toBeUndefined()
    expect(payload.presets[0].remoteScripts).toBeUndefined()
  })

  it('兼容报告视图展示远程脚本清单', () => {
    render(<PresetConversionReportView report={{
      sourceFingerprint: 'fp', referenceVersion: 'v', references: [],
      model: { connectionId: 'c', connectionVersion: 1, name: '测试连接', model: 'gemini' },
      createdAt: 1, convertedFingerprint: 'cf', modified: false, compatibility: 'ai-adapted-static',
      remoteScripts: [{ url: 'https://example.com/inject.js', foundIn: ['SPreset'] }],
      items: [], warnings: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0, reportedRequests: 0 }
    }} />)
    expect(screen.getByText('https://example.com/inject.js')).toBeTruthy()
    expect(screen.getByText(/SPreset/)).toBeTruthy()
  })
})
