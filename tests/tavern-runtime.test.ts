import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTavernRuntime, type TavernRuntime } from '../src/main/tavern-runtime'
import { PromptSettingsStore } from '../src/main/prompt-store'
import { createServiceRouter } from '../src/main/service-router'
import { ProjectStore } from '../src/main/project-store'
import { DEFAULT_PRESET_STORE, type PresetStoreData } from '../src/shared/prompt-settings'

/**
 * 酒馆运行时（sidecar 深模块）一致性测试：
 * tavern.* 通道域、改写往返协议（5 秒超时照发 + 告警）与状态桥（tavern:gate 推送）。
 * 门禁判定唯一事实来源是共享 isScriptExecutionAllowed（全局开关 + 逐预设确认）。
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
        blocks: [
          { id: 'main-block', name: '主提示词', role: 'system', content: '你是一位小说编辑', enabled: true, position: 'relative', depth: 0, order: 0 },
          { id: 'jailbreak-block', name: '附言', role: 'assistant', content: '附言内容', enabled: false, position: 'relative', depth: 0, order: 1 }
        ],
        remoteScripts: [{ url: 'https://cdn.example/inject.js', foundIn: ['SPreset 引导'] }],
        scriptExecution: { confirmed: true },
        createdAt: 1,
        updatedAt: 1
      }
    ]
  }
}

function createRuntimeHarness(options: { storeData?: PresetStoreData; timeoutMs?: number } = {}) {
  const dataPath = mkdtempSync(join(tmpdir(), 'tavern-runtime-'))
  const promptStore = new PromptSettingsStore(dataPath)
  if (options.storeData) promptStore.save(options.storeData)
  const events: { channel: string; payload: unknown }[] = []
  const runtime = createTavernRuntime({
    promptStore,
    emitEvent: (channel, payload) => { events.push({ channel, payload }) },
    timeoutMs: options.timeoutMs,
    fetchRemoteScript: async (url) => `// fetched ${url}`
  })
  const channels = new Map<string, (input: unknown) => Promise<unknown>>()
  runtime.registerChannels((channel, _input, _output, action) => {
    channels.set(channel, async (input) => action(input))
  })
  return {
    runtime,
    promptStore,
    events,
    channels,
    call: async (channel: string, payload?: unknown) => channels.get(channel)?.(payload),
    cleanup: () => rmSync(dataPath, { recursive: true, force: true })
  }
}

let cleanupPaths: string[] = []
afterEach(() => {
  for (const path of cleanupPaths) rmSync(path, { recursive: true, force: true })
  cleanupPaths = []
})

describe('酒馆运行时：tavern.* 通道域', () => {
  it('tavern.state.get 缺省拒绝：无激活预设即不允许执行，不下发任何数据面', async () => {
    const harness = createRuntimeHarness()
    const state = await harness.call('tavern.state.get') as { executionAllowed: boolean; remoteScripts: unknown[]; chatCompletionSettings: unknown }
    expect(state.executionAllowed).toBe(false)
    expect(state.remoteScripts).toEqual([])
    expect(state.chatCompletionSettings).toBeNull()
    harness.cleanup()
  })

  it('全局开关关闭或逐预设未确认时拒绝，两者同时满足才放行', async () => {
    const confirmed = scriptPresetData()
    const globalOff: PresetStoreData = { ...confirmed, scriptExecutionEnabled: false }
    const harnessOff = createRuntimeHarness({ storeData: globalOff })
    expect(((await harnessOff.call('tavern.state.get')) as { executionAllowed: boolean }).executionAllowed).toBe(false)
    harnessOff.cleanup()

    const unconfirmed = scriptPresetData()
    unconfirmed.presets[0].scriptExecution = { confirmed: false }
    const harnessUnconfirmed = createRuntimeHarness({ storeData: unconfirmed })
    expect(((await harnessUnconfirmed.call('tavern.state.get')) as { executionAllowed: boolean }).executionAllowed).toBe(false)
    harnessUnconfirmed.cleanup()
  })

  it('门禁放行后下发 remoteScripts 名单与从预设块映射的 chatCompletionSettings 面（永无凭据字段）', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    const state = await harness.call('tavern.state.get') as {
      executionAllowed: boolean
      preset: { id: string; name: string }
      remoteScripts: string[]
      chatCompletionSettings: Record<string, unknown>
    }
    expect(state.executionAllowed).toBe(true)
    expect(state.preset).toEqual({ id: 'spreset-1', name: 'SPreset 预设' })
    expect(state.remoteScripts).toEqual(['https://cdn.example/inject.js'])

    const settings = state.chatCompletionSettings
    expect(settings.preset_settings_openai).toBe('SPreset 预设')
    expect(settings.prompts).toEqual([
      expect.objectContaining({ identifier: 'main-block', role: 'system', content: '你是一位小说编辑' }),
      expect.objectContaining({ identifier: 'jailbreak-block', content: '附言内容' })
    ])
    expect(settings.prompt_order).toEqual([{ character_id: 100001, order: [
      { identifier: 'main-block', enabled: true },
      { identifier: 'jailbreak-block', enabled: false }
    ] }])
    // 密钥隔离边界：状态只来自预设库，凭据字段无来源
    expect(JSON.stringify(settings)).not.toMatch(/api_key|proxy_password|reverse_proxy/i)
    harness.cleanup()
  })

  it('tavern.script.fetch 经注入的下载器取回远程脚本文本', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    const result = await harness.call('tavern.script.fetch', { url: 'https://cdn.example/inject.js' }) as { text?: string; error?: string }
    expect(result.text).toBe('// fetched https://cdn.example/inject.js')
    harness.cleanup()
  })

  it('tavern.rewrite.respond 完成挂起的改写往返；未知请求返回未命中', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    const pending = harness.runtime.rewriteWirePayload({ stop: [] })
    await Promise.resolve()
    expect(harness.events.some((event) => event.channel === 'tavern:rewrite-request')).toBe(true)
    const requestId = ((harness.events.find((event) => event.channel === 'tavern:rewrite-request')?.payload) as { requestId: string }).requestId
    expect(await harness.call('tavern.rewrite.respond', { requestId, payload: { stop: ['###'] } })).toEqual({ ok: true })
    expect((await pending).payload).toEqual({ stop: ['###'] })

    expect(await harness.call('tavern.rewrite.respond', { requestId: 'nope', payload: {} })).toEqual({ ok: false })
    harness.cleanup()
  })

  it('tavern.shim.report 接收内核诊断并可在 lastShimReport 读取', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    await harness.call('tavern.shim.report', { diagnostics: [{ kind: 'unimplemented-api', detail: 'x', at: 1 }] })
    expect(harness.runtime.lastShimReport()).toHaveLength(1)
    harness.cleanup()
  })
})

describe('酒馆运行时：变量与消息状态桥（票据 T5，sidecar 侧持久化）', () => {
  it('tavern.vars.write 三种操作按酒馆助手语义落到对应变量桶，并随 tavern.state.get 注水回内核', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    const scriptId = 'helper-script-1'
    await harness.call('tavern.vars.write', { op: 'insertOrAssign', type: 'script', script_id: scriptId, variables: { 'locked-regexes': [1, 2] } })
    await harness.call('tavern.vars.write', { op: 'insertOrAssign', variables: { 全局计数: 3 } })
    await harness.call('tavern.vars.write', { op: 'replace', variables: { 全局计数: 9 } })
    await harness.call('tavern.vars.write', { op: 'delete', variables: undefined, name: '不存在' })

    const state = await harness.call('tavern.state.get') as { chatState?: { variables: Record<string, Record<string, unknown>> } }
    const variables = state.chatState?.variables ?? {}
    expect(variables[`script:${scriptId}`]).toEqual({ 'locked-regexes': [1, 2] })
    expect(variables.global).toEqual({ 全局计数: 9 })
    harness.cleanup()
  })

  it('变量状态跨会话存活：onSessionClosed 清楼层但保留变量桶', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    await harness.call('tavern.vars.write', { op: 'insertOrAssign', variables: { 存活: true } })
    harness.runtime.onSessionClosed()
    harness.runtime.onSessionOpened()
    const state = await harness.call('tavern.state.get') as { chatState?: { variables: Record<string, Record<string, unknown>> } }
    expect(state.chatState?.variables.global).toEqual({ 存活: true })
    harness.cleanup()
  })

  it('会话开启后 notifyMessageReceived 追加楼层并推送 tavern:message-received；会话未开启不产生楼层', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    harness.runtime.notifyMessageReceived({ text: '会话未开启，不应成楼层' })
    expect(harness.events.some((event) => event.channel === 'tavern:message-received')).toBe(false)

    harness.runtime.onSessionOpened()
    harness.runtime.notifyMessageReceived({ text: '第一层' })
    harness.runtime.notifyMessageReceived({ text: '第二层' })
    const pushes = harness.events.filter((event) => event.channel === 'tavern:message-received')
    expect(pushes).toHaveLength(2)
    expect(pushes[0].payload).toEqual({
      messageId: 0,
      type: 'normal',
      message: { mes: '第一层', is_user: false, is_system: false, swipe_id: 0 }
    })
    expect((pushes[1].payload as { messageId: number }).messageId).toBe(1)

    const state = await harness.call('tavern.state.get') as { chatState?: { messages: unknown[] } }
    expect(state.chatState?.messages).toHaveLength(2)
    harness.cleanup()
  })

  it('tavern.messages.write 回写楼层：脚本改写的 mes 持久化到 sidecar 楼层', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    harness.runtime.onSessionOpened()
    harness.runtime.notifyMessageReceived({ text: '原文' })
    await harness.call('tavern.messages.write', { op: 'set', message_id: 0, message: { mes: '脚本改写后' } })

    const state = await harness.call('tavern.state.get') as { chatState?: { messages: Array<{ mes: string }> } }
    expect(state.chatState?.messages[0].mes).toBe('脚本改写后')
    harness.cleanup()
  })
})

describe('酒馆运行时：改写往返协议', () => {
  it('门禁拒绝时原样照发，不产生挂点推送', async () => {
    const harness = createRuntimeHarness()
    const payload = { stop: [] }
    const result = await harness.runtime.rewriteWirePayload(payload)
    expect(result).toEqual({ payload, warnings: [] })
    expect(harness.events).toEqual([])
    harness.cleanup()
  })

  it('超时照发并告警：注入 30ms 超时，无响应时返回原载荷', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData(), timeoutMs: 30 })
    const payload = { stop: [] }
    const startedAt = Date.now()
    const result = await harness.runtime.rewriteWirePayload(payload)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25)
    expect(result.payload).toBe(payload)
    expect(result.warnings[0]).toContain('超时')
    harness.cleanup()
  })

  it('dispose 后挂起的往返立即照发并告警', async () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData(), timeoutMs: 60_000 })
    const pending = harness.runtime.rewriteWirePayload({ stop: [] })
    await Promise.resolve()
    harness.runtime.dispose()
    const result = await pending
    expect(result.warnings[0]).toContain('兼容层')
    harness.cleanup()
  })
})

describe('酒馆运行时：状态桥（tavern:gate 推送）', () => {
  it('onGateChanged 按门禁推送 allowed；onSessionClosed 推送 allowed=false', () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    harness.runtime.onGateChanged()
    expect(harness.events.at(-1)).toEqual({ channel: 'tavern:gate', payload: { allowed: true } })
    harness.runtime.onSessionClosed()
    expect(harness.events.at(-1)).toEqual({ channel: 'tavern:gate', payload: { allowed: false, reason: 'session-closed' } })
    harness.cleanup()
  })

  it('门禁状态不变时不重复推送：普通预设编辑不触发重建，激活预设切换才推送', () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    harness.runtime.onGateChanged()
    const gateCount = () => harness.events.filter((event) => event.channel === 'tavern:gate').length
    expect(gateCount()).toBe(1)

    // 与门禁无关的普通块文本编辑：allowed / 原因 / 激活预设均不变 → 不推送
    const edited = harness.promptStore.get().store
    harness.promptStore.save({
      ...edited,
      presets: edited.presets.map((preset) =>
        preset.id === 'spreset-1'
          ? { ...preset, blocks: preset.blocks.map((block) => ({ ...block, content: `${block.content}（修订）` })) }
          : preset
      )
    })
    harness.runtime.onGateChanged()
    expect(gateCount()).toBe(1)

    // 激活预设切换：兼容层须拿到新预设的引导状态 → 再次推送
    const switched = scriptPresetData()
    switched.activePresetId = 'spreset-2'
    switched.presets = [...switched.presets, { ...switched.presets[0], id: 'spreset-2', name: 'SPreset 第二预设' }]
    harness.promptStore.save(switched)
    harness.runtime.onGateChanged()
    expect(gateCount()).toBe(2)
    harness.cleanup()
  })

  it('会话关闭推送记录签名：重开会话后同门禁状态仍会重新推送', () => {
    const harness = createRuntimeHarness({ storeData: scriptPresetData() })
    const gateCount = () => harness.events.filter((event) => event.channel === 'tavern:gate').length
    harness.runtime.onGateChanged()
    harness.runtime.onSessionClosed()
    harness.runtime.onSessionOpened()
    expect(gateCount()).toBe(3)
    expect(harness.events.at(-1)).toEqual({ channel: 'tavern:gate', payload: { allowed: true } })
    harness.cleanup()
  })
})

describe('酒馆运行时：service-router 集成', () => {
  it('tavern.* 通道注册进 router；预设保存后推送 tavern:gate', async () => {
    const dataPath = mkdtempSync(join(tmpdir(), 'tavern-router-'))
    cleanupPaths.push(dataPath)
    const store = new ProjectStore(dataPath)
    const promptStore = new PromptSettingsStore(dataPath)
    const events: { channel: string; payload: unknown }[] = []
    let runtime: TavernRuntime | undefined
    const router = createServiceRouter({
      store,
      promptStore,
      tavernRuntime: runtime = createTavernRuntime({
        promptStore,
        emitEvent: (channel, payload) => { events.push({ channel, payload }) }
      })
    })

    expect(router.has('tavern.state.get')).toBe(true)
    expect(router.has('tavern.script.fetch')).toBe(true)
    expect(router.has('tavern.rewrite.respond')).toBe(true)
    expect(router.has('tavern.shim.report')).toBe(true)

    const denied = await router.handle('tavern.state.get', undefined)
    expect(denied.ok).toBe(true)
    expect((denied as { value: { executionAllowed: boolean } }).value.executionAllowed).toBe(false)

    const saved = await router.handle('prompt.savePresetStore', scriptPresetData())
    expect(saved.ok).toBe(true)
    expect(events.at(-1)?.channel).toBe('tavern:gate')
    expect((events.at(-1)?.payload as { allowed: boolean }).allowed).toBe(true)
  })
})
