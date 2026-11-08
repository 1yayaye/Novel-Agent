import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTavernRuntime } from '../src/main/tavern-runtime'
import { PromptSettingsStore } from '../src/main/prompt-store'
import { DiagnosticsService } from '../src/main/diagnostics'
import { createServiceRouter } from '../src/main/service-router'
import { ProjectStore } from '../src/main/project-store'
import { createTavernShimKernel } from '../src/shim/kernel'
import { DEFAULT_PRESET_STORE, type PresetStoreData } from '../src/shared/prompt-settings'

/**
 * 票据 T6：兼容层诊断链路一致性测试。
 *
 * 接缝（预先约定，全部为公共边界 + 协议替身）：
 * 1. tavern.* RPC 通道域（协议替身 = 注册进内存通道表的处理器，真实 DiagnosticsService 落盘）：
 *    未实现 API、远程脚本拉取失败、改写往返超时三类事件必须进入诊断链路并可查询。
 * 2. shim 内核 bridge 替身：拉取失败后的重试推送路径（tavern:retry-scripts）。
 * 3. 渲染层日志面板（ModelLogDialog）的兼容层诊断区（另见 tavern-shim-log-frontend.test.tsx）。
 */
function scriptPresetData(): PresetStoreData {
  return {
    ...DEFAULT_PRESET_STORE,
    scriptExecutionEnabled: true,
    activePresetId: 'spreset-1',
    presets: [
      {
        id: 'spreset-1',
        name: 'SPreset 预设',
        blocks: [{ id: 'main-block', name: '主提示词', role: 'system', content: '正文', enabled: true, position: 'relative', depth: 0, order: 0 }],
        remoteScripts: [{ url: 'https://cdn.example/inject.js', foundIn: ['SPreset 引导'] }],
        scriptExecution: { confirmed: true },
        createdAt: 1,
        updatedAt: 1
      }
    ]
  }
}

interface TavernDiagnosticsHarness {
  runtime: ReturnType<typeof createTavernRuntime>
  diagnostics: DiagnosticsService
  events: { channel: string; payload: unknown }[]
  call: (channel: string, payload?: unknown) => Promise<unknown>
  dataPath: string
  cleanup: () => void
}

function createHarness(options: { storeData?: PresetStoreData; timeoutMs?: number; fetchRemoteScript?: (url: string) => Promise<string> } = {}): TavernDiagnosticsHarness {
  const dataPath = mkdtempSync(join(tmpdir(), 'tavern-diag-'))
  const promptStore = new PromptSettingsStore(dataPath)
  if (options.storeData) promptStore.save(options.storeData)
  const diagnostics = new DiagnosticsService(dataPath)
  const events: { channel: string; payload: unknown }[] = []
  // 与 service-router 相同的布线：诊断入库即推送 diagnostics:shim-log（router 级集成另测）
  diagnostics.setShimLogListener((entry) => { events.push({ channel: 'diagnostics:shim-log', payload: entry }) })
  const runtime = createTavernRuntime({
    promptStore,
    diagnostics,
    emitEvent: (channel, payload) => { events.push({ channel, payload }) },
    timeoutMs: options.timeoutMs,
    fetchRemoteScript: options.fetchRemoteScript ?? (async (url) => `// fetched ${url}`)
  })
  const channels = new Map<string, (input: unknown) => Promise<unknown>>()
  runtime.registerChannels((channel, _input, _output, action) => {
    channels.set(channel, async (input) => action(input))
  })
  return {
    runtime,
    diagnostics,
    events,
    call: async (channel, payload) => channels.get(channel)?.(payload),
    dataPath,
    cleanup: () => rmSync(dataPath, { recursive: true, force: true })
  }
}

let cleanupPaths: string[] = []
afterEach(() => {
  for (const path of cleanupPaths) rmSync(path, { recursive: true, force: true })
  cleanupPaths = []
})

describe('兼容层诊断链路：未实现 API 落盘（tavern.* RPC 边界）', () => {
  it('兼容层页经 tavern.shim.report 上报未实现 API 诊断：进入诊断服务缓冲并落盘 shim-log.jsonl', async () => {
    const harness = createHarness({ storeData: scriptPresetData() })
    cleanupPaths.push(harness.dataPath)

    const result = await harness.call('tavern.shim.report', {
      diagnostics: [
        { kind: 'unimplemented-api', detail: '未实现的酒馆 API 被调用: ctx.registerFunctionTool', at: 1 },
        { kind: 'unimplemented-api', detail: '未实现的酒馆 API 被调用: TavernHelper.getVariables', at: 2 }
      ]
    })
    expect(result).toEqual({ ok: true })

    const entries = harness.diagnostics.getShimDiagnostics()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ kind: 'unimplemented-api', detail: expect.stringContaining('registerFunctionTool') })

    const logPath = join(harness.dataPath, 'logs', 'shim-log.jsonl')
    expect(existsSync(logPath)).toBe(true)
    expect(readFileSync(logPath, 'utf8')).toContain('TavernHelper.getVariables')
  })

  it('诊断跨进程重启仍可查：新 DiagnosticsService 实例从 shim-log.jsonl 还原', async () => {
    const harness = createHarness({ storeData: scriptPresetData() })
    cleanupPaths.push(harness.dataPath)
    await harness.call('tavern.shim.report', {
      diagnostics: [{ kind: 'unimplemented-api', detail: '未实现的酒馆 API 被调用: ctx.reloadCurrentChat', at: 7 }]
    })

    const reopened = new DiagnosticsService(harness.dataPath)
    expect(reopened.getShimDiagnostics()).toEqual([
      { kind: 'unimplemented-api', detail: '未实现的酒馆 API 被调用: ctx.reloadCurrentChat', at: 7 }
    ])
  })

  it('诊断入库即推送 diagnostics:shim-log 摘要事件，供日志面板实时刷新', async () => {
    const harness = createHarness({ storeData: scriptPresetData() })
    cleanupPaths.push(harness.dataPath)
    await harness.call('tavern.shim.report', {
      diagnostics: [{ kind: 'unimplemented-api', detail: '未实现的酒馆 API 被调用: ctx.getCurrentChatId', at: 3 }]
    })
    expect(harness.events.at(-1)?.channel).toBe('diagnostics:shim-log')
    expect(harness.events.at(-1)?.payload).toMatchObject({ kind: 'unimplemented-api' })
  })
})

describe('远程脚本拉取失败：明确错误与重试路径（tavern.* RPC 边界）', () => {
  it('tavern.script.retry 通道向兼容层页推送 tavern:retry-scripts 重试信号', async () => {
    const harness = createHarness({ storeData: scriptPresetData() })
    cleanupPaths.push(harness.dataPath)
    expect(await harness.call('tavern.script.retry')).toEqual({ ok: true })
    expect(harness.events.at(-1)).toEqual({ channel: 'tavern:retry-scripts', payload: {} })
  })

  it('tavern.script.fetch 失败时错误信息明确含 URL 与原因（不再静默失去预设行为）', async () => {
    const harness = createHarness({
      storeData: scriptPresetData(),
      fetchRemoteScript: async () => { throw new Error('ENOTFOUND cdn.example') }
    })
    cleanupPaths.push(harness.dataPath)
    const result = await harness.call('tavern.script.fetch', { url: 'https://cdn.example/inject.js' }) as { text?: string; error?: string }
    expect(result.text).toBeUndefined()
    expect(result.error).toContain('https://cdn.example/inject.js')
    expect(result.error).toContain('ENOTFOUND')
  })
})

describe('远程脚本拉取失败：内核重试路径（bridge 协议替身）', () => {
  interface RetryBridgeDouble {
    invocations: { channel: string; payload: unknown }[]
    pushes: { channel: string; payload: unknown }[]
    invoke(channel: string, payload?: unknown): Promise<unknown>
    onEvent(channel: string, listener: (payload: unknown) => void): Promise<void>
    emitToKernel(channel: string, payload: unknown): Promise<void>
    setFetchResults(results: Record<string, { text?: string; error?: string }>): void
  }

  function createRetryBridge(urls: string[]): RetryBridgeDouble {
    const invocations: { channel: string; payload: unknown }[] = []
    const pushes: { channel: string; payload: unknown }[] = []
    const listeners = new Map<string, Set<(payload: unknown) => void>>()
    let fetchResults: Record<string, { text?: string; error?: string }> = {}
    for (const url of urls) fetchResults[url] = { error: '远程脚本下载失败: ENOTFOUND' }
    return {
      invocations,
      pushes,
      async invoke(channel: string, payload?: unknown) {
        invocations.push({ channel, payload })
        if (channel === 'tavern.state.get') {
          return { executionAllowed: true, preset: { id: 'preset-1', name: 'SPreset 样例' }, remoteScripts: urls, chatCompletionSettings: null, extensionSettings: null }
        }
        if (channel === 'tavern.script.fetch') {
          const url = (payload as { url: string }).url
          return fetchResults[url] ?? { error: `远程脚本下载失败: ${url}` }
        }
        return { ok: true }
      },
      async onEvent(channel, listener) {
        let set = listeners.get(channel)
        if (!set) { set = new Set(); listeners.set(channel, set) }
        set.add(listener)
      },
      async emitToKernel(channel, payload) {
        pushes.push({ channel, payload })
        for (const listener of listeners.get(channel) ?? []) await listener(payload)
      },
      setFetchResults(results) { fetchResults = results }
    }
  }

  function retryHarness() {
    const scriptDouble = { injected: [] as { id: string; code: string }[] }
    return { scriptDouble, scriptHost: { injectInlineScript: (id: string, code: string) => { scriptDouble.injected.push({ id, code }) } } }
  }

  it('拉取失败落 script-fetch-failed 诊断（含 URL 与原因），boot 不中断', async () => {
    const bad = 'https://cdn.example/bad.js'
    const bridge = createRetryBridge([bad])
    const { scriptHost, scriptDouble } = retryHarness()
    const kernel = createTavernShimKernel(bridge, { scriptHost })
    await kernel.boot()

    const entry = kernel.diagnostics().find((item) => item.kind === 'script-fetch-failed')
    expect(entry?.detail).toContain(bad)
    expect(entry?.detail).toContain('ENOTFOUND')
    expect(scriptDouble.injected).toEqual([])
  })

  it('宿主推送 tavern:retry-scripts 后：仅重拉失败脚本，成功即注入并上报恢复后诊断', async () => {
    const bad = 'https://cdn.example/bad.js'
    const bridge = createRetryBridge([bad])
    const { scriptHost, scriptDouble } = retryHarness()
    const kernel = createTavernShimKernel(bridge, { scriptHost })
    await kernel.boot()

    bridge.setFetchResults({ [bad]: { text: 'window.__recovered = true;' } })
    const reportCountBefore = bridge.invocations.filter((call) => call.channel === 'tavern.shim.report').length
    await bridge.emitToKernel('tavern:retry-scripts', {})

    // 只重拉失败脚本，不重放成功过的
    const fetchCalls = bridge.invocations.filter((call) => call.channel === 'tavern.script.fetch')
    expect(fetchCalls).toHaveLength(2)
    expect(scriptDouble.injected.map((item) => item.code)).toEqual(['window.__recovered = true;'])
    // 重试后重新上报诊断，sidecar 据此刷新面板
    expect(bridge.invocations.filter((call) => call.channel === 'tavern.shim.report')).toHaveLength(reportCountBefore + 1)
    // 诊断是追加式日志：恢复不抹历史，但失败记录不再增长（仍只有 boot 那一次）
    expect(kernel.diagnostics().filter((item) => item.kind === 'script-fetch-failed')).toHaveLength(1)
  })

  it('重试仍失败：诊断再次记录，不注入任何脚本', async () => {
    const bad = 'https://cdn.example/bad.js'
    const bridge = createRetryBridge([bad])
    const { scriptHost, scriptDouble } = retryHarness()
    const kernel = createTavernShimKernel(bridge, { scriptHost })
    await kernel.boot()

    await bridge.emitToKernel('tavern:retry-scripts', {})
    const failures = kernel.diagnostics().filter((item) => item.kind === 'script-fetch-failed')
    expect(failures.length).toBeGreaterThanOrEqual(2)
    expect(scriptDouble.injected).toEqual([])
  })
})

describe('改写往返超时：告警进诊断链路（tavern.* RPC 边界）', () => {
  it('超时照发的同时把告警落为 rewrite-timeout 诊断，日志面板可见', async () => {
    const harness = createHarness({ storeData: scriptPresetData(), timeoutMs: 30 })
    cleanupPaths.push(harness.dataPath)
    const result = await harness.runtime.rewriteWirePayload({ stop: [] })
    expect(result.warnings[0]).toContain('超时')

    const entries = harness.diagnostics.getShimDiagnostics()
    expect(entries.some((entry) => entry.kind === 'rewrite-timeout' && entry.detail.includes('超时'))).toBe(true)
  })

  it('正常回传不产生超时诊断', async () => {
    const harness = createHarness({ storeData: scriptPresetData(), timeoutMs: 5_000 })
    cleanupPaths.push(harness.dataPath)
    const pending = harness.runtime.rewriteWirePayload({ stop: [] })
    await Promise.resolve()
    const requestId = ((harness.events.find((event) => event.channel === 'tavern:rewrite-request')?.payload) as { requestId: string }).requestId
    await harness.call('tavern.rewrite.respond', { requestId, payload: { stop: ['###'] } })
    await pending
    expect(harness.diagnostics.getShimDiagnostics()).toEqual([])
  })
})

describe('service-router 集成：诊断链路通道与布线', () => {
  it('diagnostics.getShimDiagnostics / clearShimDiagnostics 注册；tavern.shim.report 经 router 落盘可查', async () => {
    const dataPath = mkdtempSync(join(tmpdir(), 'tavern-diag-router-'))
    cleanupPaths.push(dataPath)
    const store = new ProjectStore(dataPath)
    const promptStore = new PromptSettingsStore(dataPath)
    promptStore.save(scriptPresetData())
    const router = createServiceRouter({ store, promptStore, diagnostics: new DiagnosticsService(dataPath) })

    expect(router.has('diagnostics.getShimDiagnostics')).toBe(true)
    expect(router.has('diagnostics.clearShimDiagnostics')).toBe(true)
    expect(router.has('tavern.script.retry')).toBe(true)

    const reported = await router.handle('tavern.shim.report', {
      diagnostics: [{ kind: 'unimplemented-api', detail: '未实现的酒馆 API 被调用: ctx.reloadCurrentChat', at: 11 }]
    })
    expect(reported.ok).toBe(true)

    const listed = await router.handle('diagnostics.getShimDiagnostics', undefined)
    expect((listed as { value: { entries: { kind: string }[] } }).value.entries).toHaveLength(1)

    const cleared = await router.handle('diagnostics.clearShimDiagnostics', undefined)
    expect(cleared.ok).toBe(true)
    const after = await router.handle('diagnostics.getShimDiagnostics', undefined)
    expect((after as { value: { entries: unknown[] } }).value.entries).toEqual([])
  })
})
