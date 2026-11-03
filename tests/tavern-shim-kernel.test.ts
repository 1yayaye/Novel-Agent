import { describe, expect, it } from 'vitest'
import { createEventBus, EVENT_TYPES } from '../src/shim/kernel/event-bus'
import { createTavernShimKernel, type TavernBootstrapState } from '../src/shim/kernel'

/**
 * 酒馆运行时兼容层内核一致性测试（票据 T3）。
 *
 * 接缝（预先约定）：
 * 1. createTavernShimKernel —— 内核公共接口（事件总线 / ctx 面 / 远程脚本注入 / wire 挂点往返），
 *    Node 环境无关核心 + 内存传输替身（本文件）。
 * 2. service-router 上的 tavern.* 通道域 + TavernRuntime.rewriteWirePayload —— sidecar 公共边界
 *    （tavern-runtime.test.ts）。
 *
 * 本节：事件总线必须复刻 ST 1.18.0 EventEmitter 语义（public/lib/eventemitter.js，.scratch 副本
 * st-eventemitter.js）：events 为普通对象、监听器数组可按下标改写、makeFirst/makeLast 调整顺序、
 * emit 顺序 await、监听器异常不中断后续、APP_READY 类事件先发后订也补发。
 */
describe('shim 内核：事件总线（ST EventEmitter 语义）', () => {
  it('on 按注册顺序同步数组 push，events 暴露可按下标改写的真实函数数组', async () => {
    const bus = createEventBus()
    const seen: string[] = []
    const first = () => { seen.push('first') }
    const second = () => { seen.push('second') }

    bus.on('generation_started', first)
    bus.on('generation_started', second)

    expect(bus.events.generation_started).toEqual([first, second])
    // inject.js:4004-4033 直接按下标替换监听器并按 toString() 匹配——数组必须是可变普通数组
    bus.events.generation_started[0] = () => { seen.push('replaced') }
    expect(bus.events.generation_started[1].toString()).toContain('second')

    await bus.emit('generation_started')
    expect(seen).toEqual(['replaced', 'second'])
  })

  it('makeFirst 与 makeLast 调整监听器位置（makeLast 先移除再追加）', () => {
    const bus = createEventBus()
    const order: string[] = []
    const a = () => { order.push('a') }
    const b = () => { order.push('b') }
    const c = () => { order.push('c') }

    bus.on('generation_started', a)
    bus.on('generation_started', b)
    bus.makeFirst('generation_started', a)
    expect(bus.events.generation_started).toEqual([a, b])

    bus.on('generation_started', c)
    bus.makeLast('generation_started', c)
    expect(bus.events.generation_started).toEqual([a, b, c])

    // makeLast 对已注册监听器：移除后追加到末尾
    bus.makeLast('generation_started', a)
    expect(bus.events.generation_started).toEqual([b, c, a])
  })

  it('emit 顺序 await 异步监听器，单个监听器抛错不阻断后续', async () => {
    const bus = createEventBus()
    const seen: string[] = []
    let releaseSecond: () => void = () => {}
    const gate = new Promise<void>((resolve) => { releaseSecond = resolve })

    bus.on('message_received', async () => { await gate; seen.push('slow') })
    bus.on('message_received', () => { seen.push('fast') })
    bus.on('message_received', () => { throw new Error('监听器异常') })
    bus.on('message_received', () => { seen.push('after-error') })

    const emitted = bus.emit('message_received', 0, 'normal')
    expect(seen).toEqual([]) // 未 await 前：第一个监听器仍在等待
    releaseSecond()
    await emitted
    expect(seen).toEqual(['slow', 'fast', 'after-error'])
  })

  it('APP_READY 属于先发后订补发组：晚订阅者立即收到最后一次载荷', async () => {
    const bus = createEventBus()
    const received: unknown[] = []
    await bus.emit(EVENT_TYPES.APP_READY)
    bus.on(EVENT_TYPES.APP_READY, (...args: unknown[]) => { received.push(args) })
    expect(received).toEqual([[]])
  })

  it('removeListener 移除指定监听器，未注册事件名不报错', () => {
    const bus = createEventBus()
    const a = () => {}
    bus.on('generation_started', a)
    bus.removeListener('generation_started', a)
    expect(bus.events.generation_started).toEqual([])
    expect(() => bus.removeListener('generation_started', a)).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// 传输替身：内核侧只依赖 bridge.invoke / bridge.onEvent 两个入口。
// ---------------------------------------------------------------------------
interface BridgeDouble {
  invocations: { channel: string; payload: unknown }[]
  pushes: { channel: string; payload: unknown }[]
  invoke(channel: string, payload?: unknown): Promise<unknown>
  onEvent(channel: string, listener: (payload: unknown) => void): Promise<void>
  emitToKernel(channel: string, payload: unknown): Promise<void>
}

function createBridgeDouble(options: {
  state?: Partial<TavernBootstrapState>
  scriptBodies?: Record<string, string>
} = {}): BridgeDouble {
  const bootstrap: TavernBootstrapState = {
    executionAllowed: true,
    preset: { id: 'preset-1', name: 'SPreset 样例' },
    remoteScripts: [],
    presetScripts: [],
    chatCompletionSettings: null,
    extensionSettings: null,
    ...options.state
  }
  const invocations: { channel: string; payload: unknown }[] = []
  const pushes: { channel: string; payload: unknown }[] = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  return {
    invocations,
    pushes,
    async invoke(channel: string, payload?: unknown) {
      invocations.push({ channel, payload })
      if (channel === 'tavern.state.get') return bootstrap
      if (channel === 'tavern.script.fetch') {
        const url = (payload as { url: string }).url
        const text = options.scriptBodies?.[url]
        if (text === undefined) return { error: `远程脚本下载失败: ${url}` }
        return { text }
      }
      return { ok: true }
    },
    async onEvent(channel: string, listener: (payload: unknown) => void) {
      let set = listeners.get(channel)
      if (!set) { set = new Set(); listeners.set(channel, set) }
      set.add(listener)
    },
    async emitToKernel(channel: string, payload: unknown) {
      pushes.push({ channel, payload })
      for (const listener of listeners.get(channel) ?? []) await listener(payload)
    }
  }
}

describe('shim 内核：getContext 字段面（docs/tavern-shim-interface.md §1）', () => {
  it('boot 后暴露 ctx 必备字段：chatCompletionSettings / eventSource / eventTypes / extensionSettings 等', async () => {
    const bridge = createBridgeDouble({
      state: {
        chatCompletionSettings: { prompts: [{ identifier: 'main', role: 'system', content: '主提示词' }] },
        extensionSettings: { regex: [] }
      }
    })
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()

    const ctx = kernel.getContext()
    expect(ctx.chatCompletionSettings.prompts).toHaveLength(1)
    expect(ctx.eventSource.events).toBeTypeOf('object')
    expect(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY).toBe('chat_completion_settings_ready')
    expect(ctx.extensionSettings.regex).toEqual([])
    expect(ctx.main_api).toBe('openai')
    expect(ctx.mainApi).toBe('openai')
    expect(typeof ctx.isMobile).toBe('function') // inject.js:5007 以函数调用
    expect(typeof ctx.saveSettingsDebounced).toBe('function')
    expect(ctx.t('任意键')).toBe('任意键')
    expect(ctx.uuidv4()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(Array.isArray(ctx.chat)).toBe(true)
    expect(ctx.streamingProcessor).toBeTypeOf('object')
  })

  it('POPUP_TYPE 与 ST 1.18.0 popup.js 一致；callGenericPopup CONFIRM 无头解析为 AFFIRMATIVE(1)', async () => {
    const kernel = createTavernShimKernel(createBridgeDouble())
    await kernel.boot()
    const ctx = kernel.getContext()
    expect(ctx.POPUP_TYPE).toMatchObject({ TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 })
    await expect(ctx.callGenericPopup('<div/>', ctx.POPUP_TYPE.CONFIRM)).resolves.toBe(1)
    await expect(ctx.callGenericPopup('内容', ctx.POPUP_TYPE.DISPLAY)).resolves.toBe(1)
  })

  it('未实现 API 抛错并落诊断：registerFunctionTool / reloadCurrentChat / getCurrentChatId', async () => {
    const kernel = createTavernShimKernel(createBridgeDouble())
    await kernel.boot()
    const ctx = kernel.getContext()

    expect(() => ctx.registerFunctionTool({ name: 'x' } as never)).toThrow(/未实现/)
    await expect(ctx.reloadCurrentChat()).rejects.toThrow(/未实现/)
    expect(() => ctx.getCurrentChatId()).toThrow(/未实现/)

    const diagnostics = kernel.diagnostics()
    expect(diagnostics.some((entry) => entry.kind === 'unimplemented-api' && entry.detail.includes('registerFunctionTool'))).toBe(true)
    expect(diagnostics.some((entry) => entry.kind === 'unimplemented-api' && entry.detail.includes('reloadCurrentChat'))).toBe(true)
  })

  it('renderExtensionTemplateAsync 提供 regex/editor 内建模板；未知模板抛错', async () => {
    const kernel = createTavernShimKernel(createBridgeDouble())
    await kernel.boot()
    const ctx = kernel.getContext()
    const editor = await ctx.renderExtensionTemplateAsync('regex', 'editor')
    expect(editor).toContain('findRegex')
    await expect(ctx.renderExtensionTemplateAsync('regex', 'unknown')).rejects.toThrow(/未实现/)
  })

  it('exposeGlobals 把 SillyTavern.getContext 与 getScriptId 装到宿主全局', async () => {
    const kernel = createTavernShimKernel(createBridgeDouble())
    await kernel.boot()
    const target: Record<string, unknown> = {}
    kernel.exposeGlobals(target)
    const silly = target.SillyTavern as { getContext: () => unknown }
    expect(silly.getContext()).toBe(kernel.getContext())
    expect(typeof target.getScriptId).toBe('function')
    expect((target.getScriptId as () => string | null)()).toBeNull()
  })
})

describe('shim 内核：密钥隔离与正则族结构', () => {
  const SETTINGS_WITH_SECRETS = {
    prompts: [{ identifier: 'main', role: 'system', content: '正文' }],
    preset_settings_openai: 'SPreset 样例',
    chat_completion_source: 'claude',
    claude_model: 'claude-sonnet-4',
    api_key_openai: 'sk-secret-1',
    api_key_custom: 'sk-secret-2',
    // 无下划线驼峰/键段变体同样命中黑名单；keyword 是普通词，不得误伤
    apikey: 'sk-no-underscore',
    keys_url: 'https://keys.example',
    keyword: '保留我',
    proxy_password: 'pw',
    reverse_proxy: 'https://proxy.example/v1?key=embedded',
    custom_prompt_post_processing: 'none'
  }

  it('boot 剥离 chatCompletionSettings / extensionSettings 中一切凭据形状字段，保留 provider 元数据', async () => {
    const bridge = createBridgeDouble({
      state: {
        chatCompletionSettings: SETTINGS_WITH_SECRETS,
        extensionSettings: { regex: [], tavern_helper_token: 'tk', SPreset: { RegexBinding: {} } }
      }
    })
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const ctx = kernel.getContext()

    const settings = ctx.chatCompletionSettings as Record<string, unknown>
    expect(settings.claude_model).toBe('claude-sonnet-4')
    expect(settings.chat_completion_source).toBe('claude')
    expect(settings.api_key_openai).toBeUndefined()
    expect(settings.api_key_custom).toBeUndefined()
    expect(settings.apikey).toBeUndefined()
    expect(settings.keys_url).toBeUndefined()
    // 普通词不误伤：键名只是以 key 开头但不是独立键段的字段保留
    expect(settings.keyword).toBe('保留我')
    expect(settings.proxy_password).toBeUndefined()
    expect(settings.reverse_proxy).toBeUndefined()
    expect((ctx.extensionSettings as Record<string, unknown>).tavern_helper_token).toBeUndefined()
    // 深层凭据同样剥离
    expect(kernel.diagnostics().some((entry) => entry.kind === 'credential-stripped' && entry.detail.includes('api_key_openai'))).toBe(true)
  })

  it('正则族结构：预设级 regex_scripts 挂在 chatCompletionSettings.extensions，全局列表与锁定 id 从引导状态来', async () => {
    const presetRegex = [{ id: 'preset_main', scriptName: '[s] 主正则', findRegex: '/a/g', replaceString: 'b', disabled: false }]
    const bridge = createBridgeDouble({
      state: {
        chatCompletionSettings: {
          ...SETTINGS_WITH_SECRETS,
          extensions: { regex_scripts: presetRegex }
        },
        extensionSettings: {
          regex: [{ id: 'global_1', scriptName: '全局正则', findRegex: '/c/g', replaceString: 'd', disabled: false }],
          regexBinding_scriptId: 'helper-script-1',
          preset_allowed_regex: { openai: ['SPreset 样例'] }
        }
      }
    })
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const ctx = kernel.getContext()
    const extensions = (ctx.chatCompletionSettings as Record<string, unknown>).extensions as Record<string, unknown>
    expect(extensions.regex_scripts).toEqual(presetRegex)
    const extSettings = ctx.extensionSettings as Record<string, unknown>
    expect(extSettings.regexBinding_scriptId).toBe('helper-script-1')
    expect((extSettings.preset_allowed_regex as Record<string, unknown>).openai).toEqual(['SPreset 样例'])
    expect(Array.isArray(extSettings.regex)).toBe(true)
  })
})

describe('shim 内核：module_imported 语义导出（inject.js:3250-3277 所需模块面）', () => {
  it('./scripts/openai.js 面：Message / MessageCollection / promptManager（preparePrompt 可被 Reflect.construct 复用）', async () => {
    const kernel = createTavernShimKernel(createBridgeDouble())
    await kernel.boot()
    const mods = kernel.internalModules

    const message = new mods.Message({ role: 'assistant', content: '你好' })
    expect(message.role).toBe('assistant')
    expect(message.content).toBe('你好')

    const collection = new mods.MessageCollection({ identifier: 'chatHistory' })
    collection.add(message)
    expect(collection.identifier).toBe('chatHistory')
    expect(collection.getChat()).toEqual([message])

    const prompt = { identifier: 'main', content: '正文', role: 'system' }
    const prepared = mods.promptManager.preparePrompt(prompt)
    expect(prepared.content).toBe('正文')
    // inject.js:3300 附近以 originalResult.constructor 反射构造新 Prompt
    const rebuilt = Reflect.construct(prepared.constructor, [prompt]) as { content: string }
    expect(rebuilt.content).toBe('正文')
  })

  it('promptManager.serviceSettings 指向 ctx.chatCompletionSettings；streamingProcessor 全页稳定同一对象', async () => {
    const bridge = createBridgeDouble({ state: { chatCompletionSettings: { prompts: [] } } })
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const mods = kernel.internalModules
    expect(mods.promptManager.serviceSettings).toBe(kernel.getContext().chatCompletionSettings)
    expect(mods.streamingProcessor).toBe(kernel.getContext().streamingProcessor)
  })

  it('preset-manager / utils / displayVersion 面：getPresetManager 返回当前预设门面，工具函数语义正确', async () => {
    const bridge = createBridgeDouble({
      state: { chatCompletionSettings: { preset_settings_openai: 'SPreset 样例', prompts: [] } }
    })
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const mods = kernel.internalModules

    expect(mods.getPresetManager('openai').getPresetName()).toBe('SPreset 样例')
    expect(mods.equalsIgnoreCaseAndAccents('Café', 'cafe')).toBe(true)
    expect(mods.equalsIgnoreCaseAndAccents('abc', 'abd')).toBe(false)
    expect(mods.getSanitizedFilename('a/b:c?.txt')).toBe('a_b_c_.txt')
    expect(mods.displayVersion).toBe('1.18.0')
  })

  it('sendOpenAIRequest 属未实现 API：抛错并落诊断', async () => {
    const kernel = createTavernShimKernel(createBridgeDouble())
    await kernel.boot()
    expect(() => kernel.internalModules.sendOpenAIRequest()).toThrow(/未实现/)
    expect(kernel.diagnostics().some((entry) => entry.detail.includes('sendOpenAIRequest'))).toBe(true)
  })
})

function createScriptHostDouble() {
  const injected: { id: string; code: string }[] = []
  return {
    injected,
    scriptHost: { injectInlineScript: (id: string, code: string) => { injected.push({ id, code }) } }
  }
}

describe('shim 内核：脚本执行门禁与远程脚本注入', () => {
  it('门禁拒绝：不抓取、不注入任何远程脚本，诊断记录原因并上报 tavern.shim.report', async () => {
    const scriptDouble = createScriptHostDouble()
    const scriptHost = scriptDouble.scriptHost
    const bridge = createBridgeDouble({
      state: { executionAllowed: false, reason: '预设未确认', remoteScripts: ['https://cdn.example/inject.js'], preset: null }
    })
    const kernel = createTavernShimKernel(bridge, { scriptHost })
    await kernel.boot()

    expect(scriptDouble.injected).toEqual([])
    expect(bridge.invocations.some((call) => call.channel === 'tavern.script.fetch')).toBe(false)
    expect(bridge.invocations.some((call) => call.channel === 'tavern.shim.report')).toBe(true)
    expect(kernel.diagnostics().some((entry) => entry.kind === 'boot' && entry.detail.includes('预设未确认'))).toBe(true)
  })

  it('门禁通过：按确认名单抓取远程脚本文本并注入，完成后发 APP_READY', async () => {
    const scriptDouble = createScriptHostDouble()
    const scriptHost = scriptDouble.scriptHost
    const remoteUrl = 'https://cdn.example/inject.js'
    const bridge = createBridgeDouble({
      state: { remoteScripts: [remoteUrl] },
      scriptBodies: { [remoteUrl]: 'window.__remoteLoaded = true;' }
    })
    const kernel = createTavernShimKernel(bridge, { scriptHost })
    const appReady: unknown[] = []
    kernel.eventBus.on(EVENT_TYPES.APP_READY, () => { appReady.push(true) })
    await kernel.boot()

    expect(bridge.invocations).toContainEqual({ channel: 'tavern.script.fetch', payload: { url: remoteUrl } })
    expect(scriptDouble.injected).toHaveLength(1)
    expect(scriptDouble.injected[0].code).toBe('window.__remoteLoaded = true;')
    // 注入完成后才发 APP_READY（脚本据此安装监听器，与 ST 启动时序一致）
    expect(appReady).toHaveLength(1)
  })

  it('单个远程脚本抓取失败：落诊断、继续注入其余脚本', async () => {
    const scriptDouble = createScriptHostDouble()
    const scriptHost = scriptDouble.scriptHost
    const bad = 'https://cdn.example/bad.js'
    const good = 'https://cdn.example/good.js'
    const bridge = createBridgeDouble({
      state: { remoteScripts: [bad, good] },
      scriptBodies: { [good]: '// good' }
    })
    const kernel = createTavernShimKernel(bridge, { scriptHost })
    await kernel.boot()

    expect(scriptDouble.injected.map((item) => item.code)).toEqual(['// good'])
    expect(kernel.diagnostics().some((entry) => entry.kind === 'script-fetch-failed' && entry.detail.includes(bad))).toBe(true)
    // 注入完成后仍发 APP_READY，失败不阻断兼容层启动
    expect(bridge.invocations.some((call) => call.channel === 'tavern.shim.report')).toBe(true)
  })
})

describe('shim 内核：变量与消息状态桥（票据 T5，sidecar 持久化 + RPC 写穿透）', () => {
  it('boot 注水 chatState.variables：TavernHelper.getVariables 同步读回 sidecar 侧变量桶', async () => {
    const bridge = createBridgeDouble({
      state: {
        chatState: {
          variables: {
            global: { 全局计数: 3 },
            'script:helper-1': { 'locked-regexes': [{ id: 'r1' }] }
          },
          messages: []
        }
      }
    })
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const helper = ((): { getVariables: (input?: unknown) => Record<string, unknown> } => {
      const target: Record<string, unknown> = {}
      kernel.exposeGlobals(target)
      return target.TavernHelper as never
    })()

    expect(helper.getVariables({ type: 'script', script_id: 'helper-1' })).toEqual({ 'locked-regexes': [{ id: 'r1' }] })
    expect(helper.getVariables()).toEqual({ 全局计数: 3 })
  })

  it('变量写入本地即时生效并写穿透 tavern.vars.write（op 与桶身份原样落 sidecar）', async () => {
    const bridge = createBridgeDouble()
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const target: Record<string, unknown> = {}
    kernel.exposeGlobals(target)
    const helper = target.TavernHelper as {
      getVariables: (input?: unknown) => Record<string, unknown>
      insertOrAssignVariables: (input: unknown) => void
      replaceVariables: (input: unknown) => void
      deleteVariable: (input: unknown) => void
    }

    helper.insertOrAssignVariables({ type: 'script', script_id: 'helper-1', variables: { a: 1 } })
    expect(helper.getVariables({ type: 'script', script_id: 'helper-1' })).toEqual({ a: 1 })
    helper.replaceVariables({ variables: { b: 2 } })
    helper.deleteVariable({ name: 'b' })

    const writes = bridge.invocations.filter((call) => call.channel === 'tavern.vars.write')
    expect(writes).toEqual([
      { channel: 'tavern.vars.write', payload: { op: 'insertOrAssign', type: 'script', script_id: 'helper-1', variables: { a: 1 } } },
      { channel: 'tavern.vars.write', payload: { op: 'replace', variables: { b: 2 } } },
      { channel: 'tavern.vars.write', payload: { op: 'delete', name: 'b' } }
    ])
    expect(helper.getVariables()).toEqual({})
  })
})

describe('shim 内核：MESSAGE_RECEIVED 闭环（楼层推送 → 事件 → 改写回写）', () => {
  it('tavern:message-received 推送把楼层放进 ctx.chat 并发 MESSAGE_RECEIVED(messageId, type)', async () => {
    const bridge = createBridgeDouble()
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const received: unknown[][] = []
    kernel.eventBus.on(EVENT_TYPES.MESSAGE_RECEIVED, (...args: unknown[]) => { received.push(args) })

    await bridge.emitToKernel('tavern:message-received', {
      messageId: 0,
      type: 'normal',
      message: { mes: '第一层', is_user: false, is_system: false, swipe_id: 0 }
    })

    const ctx = kernel.getContext()
    expect(ctx.chat[0]).toEqual({ mes: '第一层', is_user: false, is_system: false, swipe_id: 0 })
    expect(received).toEqual([[0, 'normal']])
  })

  it('监听器就地改写楼层（非流式输出预处理）后，改写回写 tavern.messages.write 持久化到 sidecar', async () => {
    const bridge = createBridgeDouble()
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    kernel.eventBus.on(EVENT_TYPES.MESSAGE_RECEIVED, (messageId) => {
      const message = (kernel.getContext().chat as Record<string, unknown>[])[messageId as number]
      message.mes = '脚本改写后'
    })

    await bridge.emitToKernel('tavern:message-received', {
      messageId: 0,
      type: 'normal',
      message: { mes: '原文', is_user: false, is_system: false, swipe_id: 0 }
    })

    expect(bridge.invocations).toContainEqual({
      channel: 'tavern.messages.write',
      payload: { op: 'set', message_id: 0, message: { mes: '脚本改写后', is_user: false, is_system: false, swipe_id: 0 } }
    })
  })

  it('监听器未改写楼层时不产生回写', async () => {
    const bridge = createBridgeDouble()
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    await bridge.emitToKernel('tavern:message-received', {
      messageId: 0,
      type: 'normal',
      message: { mes: '原文', is_user: false, is_system: false, swipe_id: 0 }
    })
    expect(bridge.invocations.some((call) => call.channel === 'tavern.messages.write')).toBe(false)
  })

  it('消息函数子集：createChatMessages 追加楼层并写穿透，getChatMessages 带 message_id 读回，deleteChatMessages 删除', async () => {
    const bridge = createBridgeDouble({
      state: { chatState: { variables: {}, messages: [{ mes: '既有楼层', is_user: true, is_system: false, swipe_id: 0 }] } }
    })
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    const target: Record<string, unknown> = {}
    kernel.exposeGlobals(target)
    const helper = target.TavernHelper as {
      getChatMessages: () => Array<Record<string, unknown>>
      createChatMessages: (input: unknown) => void
      deleteChatMessages: (input: unknown) => void
    }

    helper.createChatMessages({ messages: [{ mes: '新增楼层', is_user: true }] })
    expect(kernel.getContext().chat[1]).toEqual({ mes: '新增楼层', is_user: true, is_system: false, swipe_id: 0 })
    expect(bridge.invocations).toContainEqual({
      channel: 'tavern.messages.write',
      payload: { op: 'create', message: { mes: '新增楼层', is_user: true, is_system: false, swipe_id: 0 } }
    })

    await bridge.emitToKernel('tavern:message-received', {
      messageId: 2,
      type: 'normal',
      message: { mes: '助手层', is_user: false, is_system: false, swipe_id: 0 }
    })
    expect(helper.getChatMessages().map((floor) => floor.message_id)).toEqual([0, 1, 2])

    helper.deleteChatMessages({ message_id: 1 })
    // message_id 是数组下标语义（与 ST chat 一致）：删除后后续楼层前移
    expect(helper.getChatMessages().map((floor) => floor.message_id)).toEqual([0, 1])
    expect(bridge.invocations).toContainEqual({ channel: 'tavern.messages.write', payload: { op: 'delete', message_id: 1 } })
  })
})

describe('shim 内核：wire 级改写往返（主挂点）', () => {
  it('tavern:rewrite-request 推送触发 CHAT_COMPLETION_SETTINGS_READY，监听器对同一对象引用的改写回传宿主', async () => {
    const bridge = createBridgeDouble()
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()

    const seenPayloads: Record<string, unknown>[] = []
    kernel.eventBus.on(EVENT_TYPES.CHAT_COMPLETION_SETTINGS_READY, (payload) => {
      const wirePayload = payload as Record<string, unknown>
      seenPayloads.push(wirePayload)
      wirePayload.stop = ['###']
    })

    const wirePayload = { messages: [{ role: 'user', content: '写一段' }], stop: [] as string[], stream: false }
    await bridge.emitToKernel('tavern:rewrite-request', { requestId: 'req-1', payload: wirePayload })

    // 载荷必须是即将 stringify 出网的同一对象引用（接口清单 §6）
    expect(seenPayloads).toHaveLength(1)
    expect(seenPayloads[0]).toBe(wirePayload)
    expect(wirePayload.stop).toEqual(['###'])
    expect(bridge.invocations).toContainEqual({
      channel: 'tavern.rewrite.respond',
      payload: { requestId: 'req-1', payload: wirePayload }
    })
  })

  it('改写监听器抛错不阻断往返：载荷原样回传宿主', async () => {
    const bridge = createBridgeDouble()
    const kernel = createTavernShimKernel(bridge)
    await kernel.boot()
    kernel.eventBus.on(EVENT_TYPES.CHAT_COMPLETION_SETTINGS_READY, () => { throw new Error('脚本炸了') })

    const wirePayload = { messages: [], stop: [] }
    await bridge.emitToKernel('tavern:rewrite-request', { requestId: 'req-2', payload: wirePayload })
    expect(bridge.invocations).toContainEqual({
      channel: 'tavern.rewrite.respond',
      payload: { requestId: 'req-2', payload: wirePayload }
    })
    expect(kernel.diagnostics().some((entry) => entry.kind === 'script-warning' && entry.detail.includes('脚本炸了'))).toBe(true)
  })
})
