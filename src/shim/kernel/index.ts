/**
 * src/shim/kernel/index.ts
 *
 * 酒馆运行时兼容层内核（环境无关核心）。宿主（兼容层页面或 Node 测试）只提供
 * TavernShimBridge（与 sidecar 的请求/推送通道）与可选的 ScriptHost / $ 实例，
 * 内核拥有其余全部酒馆语义：ctx 字段面、正则族结构、事件总线、远程脚本注入、
 * wire 级改写往返。仿真面依据 docs/tavern-shim-interface.md（接口清单）。
 *
 * 密钥隔离边界（既定决策）：内核从 bootstrap 状态起就剥离凭据字段；chatCompletionSettings
 * 里只允许 provider 元数据（*_model、chat_completion_source）等脚本可见信息。
 */

import { createEventBus, EVENT_TYPES, type TavernEventBus } from './event-bus.js'
import { createTavernHelperStub, createTavernHelperVariablesStore, unimplemented, type ShimDiagnostic } from './stubs.js'
import { createInternalModules, type InternalModules } from './internal-modules.js'
import { generateCorrelationId } from '../../shared/platform-bridge/transport.js'

export { EVENT_TYPES } from './event-bus.js'
export type { TavernEventBus } from './event-bus.js'
export type { ShimDiagnostic } from './stubs.js'
export type { InternalModules } from './internal-modules.js'

/** sidecar 状态桥下发的引导状态（tavern.state.get 返回值）。 */
export interface TavernBootstrapState {
  executionAllowed: boolean
  /** 门禁拒绝原因；允许执行时缺省。 */
  reason?: string
  preset: { id: string; name: string } | null
  /** 逐预设确认过的远程脚本 URL 名单（导入侧 collectTavernScripts 枚举）。 */
  remoteScripts: string[]
  /** 预设自带的酒馆助手引导脚本原文（仅启用的脚本）；注入时 getScriptId 指向各自身份。 */
  presetScripts: { id: string; name: string; content: string }[]
  chatCompletionSettings: Record<string, unknown> | null
  extensionSettings: Record<string, unknown> | null
  /**
   * 变量与消息状态注水（票据 T5）：sidecar 进程内存态的 TavernHelper 变量桶（键
   * 'global' / 'script:{id}'，与内核写穿透落点一致）与楼层镜像（ctx.chat 元素子集）。
   * 事实来源在 sidecar 内存中——跨兼容层页重建与会话切换存活；sidecar 进程重启后变量桶
   * 回零、楼层随会话作废（不落盘）。缺省（旧 sidecar / 测试替身未携带）时内核从空状态起。
   */
  chatState?: { variables: Record<string, Record<string, unknown>>; messages: Record<string, unknown>[] }
}

export interface TavernShimBridge {
  invoke(channel: string, payload?: unknown): Promise<unknown>
  onEvent(channel: string, listener: (payload: unknown) => void): void
}

/** 页面提供的脚本注入宿主；Node 测试用替身记录注入调用。 */
export interface ScriptHost {
  injectInlineScript(id: string, code: string): void
}

export interface KernelOptions {
  scriptHost?: ScriptHost
  /** 完整 jQuery 实例（ADR-0010 决策：stub 不可行）；缺省时 $ 桩抛错。 */
  $?: unknown
  /** 与 ST 对齐的 build 期版本号（GET /version 与 displayVersion 的来源）。 */
  stVersion?: string
}

export interface TavernContext extends Record<string, unknown> {
  chatCompletionSettings: Record<string, unknown>
  eventSource: TavernEventBus
  eventTypes: typeof EVENT_TYPES
  extensionSettings: Record<string, unknown>
  callGenericPopup: (content: unknown, type: number, ...opts: unknown[]) => Promise<number>
  POPUP_TYPE: { TEXT: 1; CONFIRM: 2; INPUT: 3; DISPLAY: 4; CROP: 5 }
  t: (key: string, ...args: unknown[]) => string
  saveSettingsDebounced: () => void
  uuidv4: () => string
  main_api: string
  mainApi: string
  isMobile: () => boolean
  chat: unknown[]
  streamingProcessor: Record<string, unknown>
  renderExtensionTemplateAsync: (extension: string, template: string) => Promise<string>
  registerFunctionTool: (...args: unknown[]) => never
  unregisterFunctionTool: (...args: unknown[]) => never
  reloadCurrentChat: () => Promise<never>
  getCurrentChatId: () => never
}

export interface TavernShimKernel {
  readonly eventBus: TavernEventBus
  readonly eventTypes: typeof EVENT_TYPES
  /** module_imported 通道的语义导出面（构建脚本将其 re-export 为 ./scripts/*.js 模块路径）。 */
  internalModules: InternalModules
  boot(): Promise<void>
  getContext(): TavernContext
  exposeGlobals(target: Record<string, unknown>): void
  diagnostics(): readonly ShimDiagnostic[]
  dispose(): void
}

// ST 1.18.0 popup.js 的 POPUP_TYPE/POPUP_RESULT 数值已逐值核对（POPUP_TYPE.CONFIRM === 2）。
const POPUP_TYPE = { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 } as const
const POPUP_RESULT_AFFIRMATIVE = 1

// 凭据字段名黑名单：chatCompletionSettings 进入兼容层前剥离这些字段（无论嵌套深度）。
// 匹配对象是 key.toLowerCase()：api.?key 覆盖 api_key/apikey/api-key 及其任意后缀；
// (^|_)keys?($|_) 覆盖裸 key/keys 与键名中的独立键段（key、keys_url、foo_keys），
// 不误伤 keyword/keydown 等普通词；其余为 token/secret/password/reverse_proxy 形状。
const CREDENTIAL_KEY_PATTERN = /(api.?key|(^|_)keys?($|_)|_token$|^token$|^tokens$|_secret$|^secret$|_password$|^password$|^reverse_proxy$)/

/**
 * 正则扩展编辑器内建模板（inject.js:5651 加载 ('regex', 'editor')）。
 * 字段名与 ST 内建正则扩展一致，脚本按 name 取值填充与回读。
 */
const REGEX_EDITOR_TEMPLATE = `
<div class="regex_editor">
  <label>脚本名称 <input name="scriptName" type="text" /></label>
  <label>查找正则 <textarea name="findRegex"></textarea></label>
  <label>替换内容 <textarea name="replaceString"></textarea></label>
  <label>修剪字符串 <input name="trimStrings" type="text" /></label>
  <label><input name="markdownOnly" type="checkbox" /> 仅作用于显示</label>
  <label><input name="promptOnly" type="checkbox" /> 仅作用于提示词</label>
  <label><input name="runOnEdit" type="checkbox" /> 编辑时运行</label>
  <label><input name="substituteRegex" type="checkbox" /> 替换宏</label>
  <label>最小深度 <input name="minDepth" type="number" /></label>
  <label>最大深度 <input name="maxDepth" type="number" /></label>
</div>
`

function stripCredentialFields(value: unknown, record: (detail: string) => void, path = ''): unknown {
  if (Array.isArray(value)) return value.map((item, index) => stripCredentialFields(item, record, `${path}[${index}]`))
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (CREDENTIAL_KEY_PATTERN.test(key.toLowerCase())) {
        record(`已剥离凭据字段: ${path ? `${path}.` : ''}${key}`)
        continue
      }
      result[key] = stripCredentialFields(child, record, path ? `${path}.${key}` : key)
    }
    return result
  }
  return value
}

export function createTavernShimKernel(bridge: TavernShimBridge, options: KernelOptions = {}): TavernShimKernel {
  const stVersion = options.stVersion ?? '1.18.0'
  const diagnostics: ShimDiagnostic[] = []
  const record: Parameters<typeof unimplemented>[1] = (kind, detail) => {
    diagnostics.push({ kind, detail, at: Date.now() })
  }

  const eventBus = createEventBus({ onError: (error) => record('script-warning', `事件监听器异常: ${String(error)}`) })

  let booted = false
  let currentScriptId: string | null = null
  let disposed = false
  // 页面全局面引用：exposeGlobals 的 target。脚本在页面全局作用域包装 fetch，
  // 改写往返据此取「当前」fetch（含脚本包装）执行 wire 级请求。
  let pageGlobal: Record<string, unknown> | null = null

  const chatCompletionSettings: Record<string, unknown> = {}
  const extensionSettings: Record<string, unknown> = {
    // §2 正则族结构：全局正则数组与 SPreset 锁定面的骨架，字段形状按接口清单；
    // 具体内容随引导状态注入。
    regex: []
  }

  // 变量与消息状态桥（票据 T5）：内核持同步镜像（酒馆助手语义是同步调用），sidecar 经
  // tavern.vars.write / tavern.messages.write 回写其内存态事实来源；boot 时随引导状态
  // chatState 注水。
  const variablesStore = createTavernHelperVariablesStore()
  const writeVariableState = (payload: Record<string, unknown>) => {
    void bridge.invoke('tavern.vars.write', payload).catch((error) => {
      record('script-warning', `tavern.vars.write 写穿透失败: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  const writeMessageState = (payload: Record<string, unknown>) => {
    void bridge.invoke('tavern.messages.write', payload).catch((error) => {
      record('script-warning', `tavern.messages.write 写穿透失败: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // MESSAGE_RECEIVED 闭环：sidecar 在网关响应完成后推送楼层，内核放进 ctx.chat 并发事件；
  // 监听器（非流式输出预处理）就地改写后，与推送时快照比对检出差异并回写 sidecar 内存态。
  bridge.onEvent('tavern:message-received', async (raw) => {
    const { messageId, type, message } = (raw ?? {}) as { messageId?: unknown; type?: unknown; message?: Record<string, unknown> }
    if (!Number.isInteger(messageId) || !message || typeof message !== 'object') return
    const index = messageId as number
    const floor = { ...message }
    context.chat[index] = floor
    const snapshot = JSON.stringify(floor)
    await eventBus.emit(EVENT_TYPES.MESSAGE_RECEIVED, index, typeof type === 'string' ? type : 'normal')
    const mutated = context.chat[index] as Record<string, unknown>
    if (mutated && JSON.stringify(mutated) !== snapshot) {
      writeMessageState({ op: 'set', message_id: index, message: { ...mutated } })
    }
  })

  const context: TavernContext = {
    chatCompletionSettings,
    eventSource: eventBus,
    eventTypes: EVENT_TYPES,
    extensionSettings,
    callGenericPopup: async () => POPUP_RESULT_AFFIRMATIVE, // 无头环境统一 AFFIRMATIVE
    POPUP_TYPE,
    t: (key) => key, // 无翻译表时返回原文键，与 ST 缺译行为一致
    // 晚求值宏面：脚本配置里的前后缀（ChatSquash user_prefix 等）在运行期才过
    // substituteParams。取值与直通编译一致：缺省人设名 user/Assistant，
    // lastUserMessage 取楼层镜像里最后一条用户消息。
    substituteParams: (text: string) => {
      const source = String(text ?? '')
      const stripped = source.replace(/\{\{\s*\/\/[\s\S]*?\}\}/g, '')
      const floors = context.chat as { role?: string; content?: unknown }[]
      const lastUser = [...floors].reverse().find((floor) => floor?.role === 'user')
      return stripped
        .replace(/\{\{\s*trim\s*\}\}/gi, '')
        .replace(/\{\{\s*user\s*\}\}/gi, 'user')
        .replace(/\{\{\s*(?:char|bot)\s*\}\}/gi, 'Assistant')
        .replace(/\{\{\s*lastUserMessage\s*\}\}/gi, String(lastUser?.content ?? ''))
    },
    saveSettingsDebounced: () => {}, // 兼容层页内设置不持久化，静默吞掉
    uuidv4: () => generateCorrelationId(),
    main_api: 'openai',
    mainApi: 'openai',
    isMobile: () => false,
    chat: [],
    streamingProcessor: {},
    renderExtensionTemplateAsync: async (extension, template) => {
      if (extension === 'regex' && template === 'editor') return REGEX_EDITOR_TEMPLATE
      record('unimplemented-api', `未实现的扩展模板: ${extension}/${template}`)
      throw new Error(`兼容层未实现该扩展模板: ${extension}/${template}`)
    },
    registerFunctionTool: unimplemented('ctx.registerFunctionTool', record),
    unregisterFunctionTool: unimplemented('ctx.unregisterFunctionTool', record),
    reloadCurrentChat: async () => unimplemented('ctx.reloadCurrentChat', record)(),
    getCurrentChatId: unimplemented('ctx.getCurrentChatId', record) as unknown as TavernContext['getCurrentChatId']
  }

  // wire 级改写往返（主挂点，docs/tavern-shim-interface.md §6）：宿主推送待发请求体，
  // 内核先以同一对象引用发出 CHAT_COMPLETION_SETTINGS_READY（事件级改写），再把它作为
  // generate 请求体走页面 fetch——脚本对 fetch 的包装（日志抓取、「最终请求处理」改写，
  // inject.js:2477-2550）在这一层生效。内核 fetch 接住改写后的 body 回传宿主；通道失败
  // 时回传原载荷并落告警（照发语义在内核层立即生效，宿主侧另有 5 秒超时兜底）。
  //
  // 捕获按 requestId 一请求一份（rewriteCaptures），经标记头传给页面 fetch 基座归属归属
  // 请求体：网关队列只按 connectionId 串行，不同连接的改写往返可并发进入本处理器，共享
  // 单槽会让 A 请求按 B 的 body 照发。脚本包装若重建 init 丢掉标记头，基座无法归属该
  // 请求体，按「未改写」回传原载荷（与通道失败同语义，宁缺毋串）。
  const REWRITE_CAPTURE_HEADER = 'x-novel-agent-shim-rewrite'
  const rewriteCaptures = new Map<string, { body: Record<string, unknown> | null }>()

  bridge.onEvent('tavern:rewrite-request', async (raw) => {
    const { requestId, payload: wirePayload } = raw as { requestId: string; payload: Record<string, unknown> }
    if (typeof requestId !== 'string' || !wirePayload) return
    // 酒馆管线顺序：GENERATE_AFTER_DATA 先于 CHAT_COMPLETION_SETTINGS_READY——
    // 脚本（SPreset ChatSquash）在 data.prompt 上原地压接历史/条目，数组与
    // request.messages 是同一引用，改动直接落进出网载荷。
    if (Array.isArray(wirePayload.messages)) {
      await eventBus.emit(EVENT_TYPES.GENERATE_AFTER_DATA, { prompt: wirePayload.messages })
    }
    await eventBus.emit(EVENT_TYPES.CHAT_COMPLETION_SETTINGS_READY, wirePayload)
    let responded: Record<string, unknown> = wirePayload
    const pageFetch = pageGlobal?.fetch
    if (typeof pageFetch === 'function') {
      const capture: { body: Record<string, unknown> | null } = { body: null }
      rewriteCaptures.set(requestId, capture)
      try {
        await (pageFetch as (input: string, init?: Record<string, unknown>) => Promise<unknown>)(
          '/api/backends/chat-completions/generate',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', [REWRITE_CAPTURE_HEADER]: requestId },
            body: JSON.stringify(wirePayload)
          }
        )
        if (capture.body) responded = capture.body
      } catch (error) {
        record('script-warning', `页面 fetch 覆写通道失败，请求按原载荷照发: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        rewriteCaptures.delete(requestId)
      }
    }
    await bridge.invoke('tavern.rewrite.respond', { requestId, payload: responded })
  })

  // 拉取失败的远程脚本清单：保留到成功注入为止——宿主可推送 tavern:retry-scripts 触发重试，
  // 避免「拉取失败即静默失去预设行为」。
  const failedRemoteScripts = new Set<string>()

/**
   * 内核侧页面 fetch 基座（脚本包装之下的原始实现）：
   * - /version → 版本探测（inject.js:3241）；
   * - /api/backends/chat-completions/generate → 接住 JSON 请求体并回以良性空应答；
   * - 绝对 http(s) URL（远程脚本下载、脚本日志上传等出网请求）→ 透传真实网络；
   * - 其余相对目标 → 404 并落告警。
   */
  const createKernelPageFetch = () => {
    const networkFetch = globalThis.fetch.bind(globalThis)
    return async (input: unknown, init?: { body?: unknown; headers?: unknown }) => {
      const url = typeof input === 'string' ? input : String((input as { url?: unknown })?.url ?? '')
      const jsonResponse = (body: string, status = 200) =>
        new Response(body, { status, headers: { 'content-type': 'application/json' } })
      if (/^https?:\/\//i.test(url)) return networkFetch(input as Parameters<typeof networkFetch>[0], init as never)
      if (/\/?version\/?$/.test(url) && !url.includes('/api/')) {
        return jsonResponse(JSON.stringify({ pkgVersion: stVersion }))
      }
      if (url.includes('/api/backends/chat-completions/generate')) {
        // 归属改写捕获：只有携带标记头且对应请求仍在途的 generate 才记录请求体；
        // 脚本自行发起的 generate 调用（无标记头）不进入任何改写往返。脚本包装重建的
        // init.headers 可能是 Headers 实例（inject.js:1669 new Headers(...)），两种形状都读。
        const readHeader = (headers: unknown, name: string): unknown => {
          const getter = (headers as { get?: (key: string) => unknown } | null)?.get
          return typeof getter === 'function' ? getter.call(headers, name) : (headers as Record<string, unknown>)?.[name]
        }
        const captureId = readHeader(init?.headers, REWRITE_CAPTURE_HEADER)
        const capture = typeof captureId === 'string' ? rewriteCaptures.get(captureId) : undefined
        if (capture) {
          try {
            capture.body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as Record<string, unknown>
          } catch {
            capture.body = null
          }
        }
        return jsonResponse(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }))
      }
      record('script-warning', `页面 fetch 访问了未仿真的目标，已拒绝: ${url}`)
      return jsonResponse(JSON.stringify({ error: '兼容层未仿真该请求目标' }), 404)
    }
  }

  const injectApprovedScripts = async (urls: readonly string[]) => {
    for (const [index, url] of urls.entries()) {
      if (!options.scriptHost) {
        record('script-warning', `缺少脚本注入宿主，跳过远程脚本: ${url}`)
        continue
      }
      const response = (await bridge.invoke('tavern.script.fetch', { url })) as { text?: string; error?: string } | undefined
      if (!response || typeof response.text !== 'string') {
        failedRemoteScripts.add(url)
        record('script-fetch-failed', `远程脚本拉取失败: ${url} — ${response?.error ?? 'sidecar 无响应'}；预设携带的脚本行为未生效，可在日志面板重试拉取`)
        continue
      }
      options.scriptHost.injectInlineScript(`remote-script-${index}`, response.text)
      failedRemoteScripts.delete(url)
    }
  }

  /**
   * 注入预设引导脚本。currentScriptId 保持指向最近注入的引导脚本——与酒馆助手把脚本
   * 放进各自 iframe、getScriptId 在 iframe 生命周期内恒定的语义一致（引导脚本常在
   * jQuery ready 等异步回调里才取自身身份登记 regexBinding_scriptId）。
   */
  const injectPresetScripts = async (scripts: readonly { id: string; name: string; content: string }[]) => {
    for (const script of scripts) {
      if (!options.scriptHost) {
        record('script-warning', `缺少脚本注入宿主，跳过预设引导脚本: ${script.name}`)
        continue
      }
      currentScriptId = script.id
      options.scriptHost.injectInlineScript(`preset-script-${script.id}`, script.content)
    }
  }

  const reportDiagnostics = async () => {
    await bridge.invoke('tavern.shim.report', { diagnostics: diagnostics.slice() })
  }

  // 重试路径（票据 T6）：宿主（日志面板 → tavern.script.retry → tavern:retry-scripts 推送）
  // 触发后只重拉失败脚本，重试结果重新上报诊断，sidecar 据此刷新面板。
  bridge.onEvent('tavern:retry-scripts', async () => {
    if (!booted || failedRemoteScripts.size === 0) return
    await injectApprovedScripts([...failedRemoteScripts])
    await reportDiagnostics()
  })

  const kernel: TavernShimKernel = {
    eventBus,
    eventTypes: EVENT_TYPES,
    internalModules: null as unknown as InternalModules,

    async boot() {
      if (booted) return
      booted = true
      const state = (await bridge.invoke('tavern.state.get')) as TavernBootstrapState | undefined
      if (!state || typeof state !== 'object') {
        record('boot', '引导状态缺失：tavern.state.get 未返回有效状态')
        return
      }
      if (!state.executionAllowed) {
        record('boot', `脚本执行被门禁拒绝: ${state.reason ?? '未确认'}`)
        await reportDiagnostics()
        return
      }
      const strippedSettings = stripCredentialFields(state.chatCompletionSettings ?? {}, (detail) =>
        record('credential-stripped', detail)
      ) as Record<string, unknown>
      Object.assign(chatCompletionSettings, strippedSettings)
      Object.assign(extensionSettings, stripCredentialFields(state.extensionSettings ?? {}, (detail) =>
        record('credential-stripped', detail)
      ) as Record<string, unknown>)
      // 变量与消息状态注水：桶键 'global' / 'script:{id}' 与写穿透落点互逆
      const chatState = state.chatState
      if (chatState) {
        for (const [key, bucket] of Object.entries(chatState.variables ?? {})) {
          const isScriptBucket = key.startsWith('script:')
          variablesStore.replaceVariables({ type: isScriptBucket ? 'script' : undefined, script_id: isScriptBucket ? key.slice('script:'.length) : undefined, variables: bucket })
        }
        for (const [index, floor] of (chatState.messages ?? []).entries()) {
          context.chat[index] = { ...floor }
        }
      }
      kernel.internalModules = createInternalModules({ chatCompletionSettings, record, stVersion })
      context.streamingProcessor = kernel.internalModules.streamingProcessor
      // 时序与酒馆一致：预设引导脚本先执行（登记正则绑定），远程注入脚本随后注入
      await injectPresetScripts(state.presetScripts ?? [])
      await injectApprovedScripts(state.remoteScripts ?? [])
      await reportDiagnostics()
      await eventBus.emit(EVENT_TYPES.APP_READY)
    },

    getContext: () => {
      if (disposed) throw new Error('兼容层内核已销毁')
      return context
    },

    exposeGlobals(target) {
      pageGlobal = target
      // SillyTavern 全局面除 getContext 外还暴露 extensionSettings：Meowssiah 类引导脚本
      // 直接写 SillyTavern.extensionSettings.regexBinding_scriptId（酒馆助手脚本域同形状）
      target.SillyTavern = { getContext: () => kernel.getContext(), extensionSettings }
      target.getScriptId = () => currentScriptId
      target.TavernHelper = {
        getScriptId: () => currentScriptId,
        ...createTavernHelperStub(record, {
          variables: variablesStore,
          chat: context.chat as Record<string, unknown>[],
          writeVariables: writeVariableState,
          writeMessages: writeMessageState
        })
      }
      if (options.$ !== undefined) target.$ = options.$
      target.versionNumber = parseVersionNumber(stVersion)
      // 页面 fetch 基座：脚本（远程注入脚本）在启动后包装 globalThis.fetch
      target.fetch = createKernelPageFetch()
    },

    diagnostics: () => diagnostics.slice(),

    dispose() {
      disposed = true
    }
  }

  return kernel
}

/** window.versionNumber = major*10000+minor*100+patch（inject.js:3243 的版本探测语义）。 */
function parseVersionNumber(version: string): number {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10) || 0)
  return (parts[0] ?? 0) * 10000 + (parts[1] ?? 0) * 100 + (parts[2] ?? 0)
}
