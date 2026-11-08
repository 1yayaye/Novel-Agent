/**
 * src/main/tavern-runtime.ts
 *
 * 酒馆运行时（sidecar 深模块）：tavern.* 通道域、改写往返协议与状态桥的唯一所有者。
 *
 * - 门禁：脚本执行判定只引用共享 isScriptExecutionAllowed（全局开关 + 逐预设确认，缺省拒绝），
 *   本模块不持有第二份判定逻辑。
 * - 密钥隔离边界（结构性保证）：状态只从预设库（promptStore）构建，从不触碰连接凭据
 *   （connectionStore 不在本模块依赖里），chatCompletionSettings 面只含脚本需要的
 *   provider 元数据与预设块内容。
 * - 改写往返协议：model-gateway（直通路径）调用 rewriteWirePayload 下发 wire 级请求体，
 *   经 tavern:rewrite-request 推送到兼容层页；脚本监听 CHAT_COMPLETION_SETTINGS_READY 改写后
 *   经 tavern.rewrite.respond 回传。既定决策：5 秒超时照发 + 告警。
 */

import { randomUUID } from 'node:crypto'
import { isScriptExecutionAllowed, type NovelPromptPreset } from '../shared/prompt-settings.js'
import { PromptSettingsStore } from './prompt-store.js'
import type { TavernBootstrapState } from '../shim/kernel/index.js'

export interface TavernRuntimeDeps {
  promptStore: PromptSettingsStore
  /** 直接推送出口；未提供时推送只进 onPush 订阅者（service-router 订阅转事件总线）。 */
  emitEvent?: (channel: string, payload: unknown) => void
  /** 改写往返超时（既定决策 5 秒照发 + 告警）；测试可注入更短值。 */
  timeoutMs?: number
  /** 远程脚本文本下载器；缺省用全局 fetch。 */
  fetchRemoteScript?: (url: string) => Promise<string>
  /**
   * 诊断接收端（票据 T6）：兼容层上报的未实现 API / 拉取失败 / 超时告警经此落盘并
   * 推送日志面板；窄接口，本模块不依赖 DiagnosticsService 全量。
   */
  diagnostics?: { recordShimDiagnostics(entries: readonly unknown[]): void }
}

export type ChannelRegistrar = (
  channel: string,
  inputSchema: unknown,
  outputSchema: unknown,
  action: (value: unknown) => unknown
) => void

/**
 * 兼容层楼层（ctx.chat 元素子集，docs/tavern-shim-interface.md §1：mes/is_user/is_system/swipe_id）。
 * sidecar 持有楼层列表这一事实来源：网关响应完成时追加，脚本改写经 tavern.messages.write 回写。
 */
export interface TavernChatFloor {
  mes: string
  is_user: boolean
  is_system: boolean
  swipe_id: number
}

export interface TavernRuntime {
  /** 把 tavern.* 通道注册到 service-router 的方法表。 */
  registerChannels(register: ChannelRegistrar): void
  channels(): string[]
  /** 直通路径的 wire 级挂点入口；也是 model-gateway 构造期注入的改写协作对象。 */
  rewriteWirePayload(payload: unknown): Promise<{ payload: unknown; warnings: string[] }>
  /**
   * 网关响应完成通知（MESSAGE_RECEIVED 闭环入口）：会话开启时追加助手楼层并推送
   * tavern:message-received，由兼容层页发 MESSAGE_RECEIVED 事件并回写脚本改写。
   */
  notifyMessageReceived(payload: { text: string }): void
  /** 状态桥推送订阅（tavern:gate / tavern:rewrite-request / tavern:message-received）；返回退订函数。 */
  onPush(listener: (channel: string, payload: unknown) => void): () => void
  /** 门禁重算后推送（预设保存/激活切换由 router 钩子触发）。 */
  onGateChanged(): void
  /** 会话开启：重算门禁并推送（兼容层随之重建）。 */
  onSessionOpened(): void
  /** 会话关闭：推送销毁信号；楼层随会话作废，变量桶保留（跨楼层/跨会话存活）。 */
  onSessionClosed(): void
  /** 兼容层页上报的最近一次诊断（unimplemented API、脚本告警等）。 */
  lastShimReport(): unknown[]
  dispose(): void
}

const DEFAULT_REWRITE_TIMEOUT_MS = 5_000
const MAX_REMOTE_SCRIPT_BYTES = 2 * 1024 * 1024
/** 超时/销毁/会话关闭时替答的哨兵载荷；真实请求体不可能等于它。 */
const SETTLED_PAYLOAD = Symbol('tavern-rewrite-settled')

export const TAVERN_CHANNELS = ['tavern.state.get', 'tavern.script.fetch', 'tavern.rewrite.respond', 'tavern.shim.report', 'tavern.script.retry', 'tavern.vars.write', 'tavern.messages.write'] as const

/** 变量桶键：与内核 TavernHelper 语义一致——type:'script' 按脚本分桶，其余进 global。 */
const variableBucketKey = (input: { type?: unknown; script_id?: unknown }): string =>
  input.type === 'script' ? `script:${String(input.script_id ?? '')}` : 'global'

export function createTavernRuntime(deps: TavernRuntimeDeps): TavernRuntime {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_REWRITE_TIMEOUT_MS
  const fetchRemoteScript = deps.fetchRemoteScript ?? (async (url) => (await fetch(url)).text())
  const pendingRewrites = new Map<string, { resolve: (result: { payload: unknown; warnings: string[] }) => void; timer: NodeJS.Timeout }>()
  const pushListeners = new Set<(channel: string, payload: unknown) => void>()
  let shimReport: unknown[] = []

  // 变量与消息状态桥（票据 T5）：sidecar 进程内存是事实来源，跨兼容层页重建与
  // 会话切换存活；sidecar 进程重启后变量桶回零、楼层随会话作废（不落盘）。
  // 内核持同步镜像，写操作经 tavern.vars.write / tavern.messages.write 回写到这里，
  // boot 时随 tavern.state.get 的 chatState 注水回去。
  const variableBuckets = new Map<string, Record<string, unknown>>()
  let floors: TavernChatFloor[] = []
  let sessionOpen = false

  const bucketOf = (input: { type?: unknown; script_id?: unknown }): Record<string, unknown> => {
    const key = variableBucketKey(input)
    let bucket = variableBuckets.get(key)
    if (!bucket) {
      bucket = {}
      variableBuckets.set(key, bucket)
    }
    return bucket
  }

  const chatState = () => ({
    variables: Object.fromEntries(variableBuckets),
    messages: floors.map((floor) => ({ ...floor }))
  })

  const push = (channel: string, payload: unknown) => {
    deps.emitEvent?.(channel, payload)
    for (const listener of pushListeners) {
      try {
        listener(channel, payload)
      } catch { /* 订阅者异常不阻断推送 */ }
    }
  }

  // 门禁推送变化检测：宿主收到 tavern:gate 即按 allowed 销毁重建/关闭兼容层页（重跑全部
  // 引导脚本并重新出网拉取远程脚本），重复推送等价于页内脚本被静默重放。因此只在门禁状态
  // （allowed / 拒绝原因 / 激活预设 / 会话开启）实际变化时推送；普通预设编辑不动这些状态，
  // 不再触发重建。会话关闭推送也走同一路径记录签名，保证重开时必然重新推送。
  let lastPushedGate: string | null = null
  const pushGate = (payload: { allowed: boolean; reason?: string }) => {
    const store = deps.promptStore.get().store
    const signature = JSON.stringify({ ...payload, presetId: store.activePresetId ?? null, sessionOpen })
    if (signature === lastPushedGate) return
    lastPushedGate = signature
    push('tavern:gate', payload)
  }

  const buildGateDecision = (): { allowed: boolean; reason?: string } => {
    const store = deps.promptStore.get().store
    const preset = store.presets.find((item) => item.id === store.activePresetId) ?? null
    if (!preset) return { allowed: false, reason: '无激活预设' }
    return isScriptExecutionAllowed(preset, store.scriptExecutionEnabled === true)
      ? { allowed: true }
      : { allowed: false, reason: '脚本执行未确认或全局开关关闭' }
  }

  const getActiveConfirmedPreset = (): NovelPromptPreset | null => {
    const store = deps.promptStore.get().store
    const preset = store.presets.find((item) => item.id === store.activePresetId) ?? null
    if (!preset || !isScriptExecutionAllowed(preset, store.scriptExecutionEnabled === true)) return null
    return preset
  }

  /** 预设块 → ST chatCompletionSettings 面（settings 级形状，供脚本读取与改写）。 */
  const buildChatCompletionSettings = (preset: NovelPromptPreset): Record<string, unknown> => ({
    prompts: preset.blocks.map((block) => ({
      identifier: block.id,
      name: block.name,
      role: block.role,
      // 直通预设优先原始文本：脚本按酒馆语义读到的预设正文应与酒馆一致（含标记与指令）
      content: block.rawContent ?? block.content,
      marker: block.marker ? true : false,
      injection_position: block.position === 'in_chat' ? 'absolute' : 'relative',
      injection_depth: block.depth
    })),
    prompt_order: [
      {
        character_id: 100001,
        order: preset.blocks.map((block) => ({ identifier: block.id, enabled: block.enabled }))
      }
    ],
    preset_settings_openai: preset.name,
    custom_prompt_post_processing: 'none',
    chat_completion_source: '',
    // 预设级正则原文：兼容层里的脚本（SPreset 正则绑定）按酒馆语义读写这一数组
    extensions: { regex_scripts: preset.regexScripts ?? [] }
  })

  const buildBootstrapState = (): TavernBootstrapState => {
    const store = deps.promptStore.get().store
    const preset = store.presets.find((item) => item.id === store.activePresetId) ?? null
    if (!preset) {
      return { executionAllowed: false, reason: '无激活预设', preset: null, remoteScripts: [], presetScripts: [], chatCompletionSettings: null, extensionSettings: null }
    }
    const gate = buildGateDecision()
    if (!gate.allowed) {
      return { executionAllowed: false, reason: gate.reason, preset: { id: preset.id, name: preset.name }, remoteScripts: [], presetScripts: [], chatCompletionSettings: null, extensionSettings: null }
    }
    return {
      executionAllowed: true,
      preset: { id: preset.id, name: preset.name },
      remoteScripts: preset.remoteScripts?.map((entry) => entry.url) ?? [],
      // 直通路径运行时资产：启用的引导脚本原文（兼容层按序执行，getScriptId 指向各自身份）
      presetScripts: preset.tavernScripts ?? [],
      chatCompletionSettings: buildChatCompletionSettings(preset),
      // §2 正则族骨架：全局正则列表由脚本自身维护，锁定 id 由引导脚本登记
      extensionSettings: { regex: [], regexBinding_scriptId: '', preset_allowed_regex: { openai: [] } },
      // 变量与消息状态注水：sidecar 进程内存态的变量桶与楼层镜像随引导状态回放
      chatState: chatState()
    }
  }

  const handlers: Record<string, (input: unknown) => unknown> = {
    'tavern.state.get': () => buildBootstrapState(),
    'tavern.script.fetch': async (input) => {
      const url = (input as { url?: unknown } | null)?.url
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) return { error: '远程脚本地址无效（仅允许 https）' }
      try {
        const text = await fetchRemoteScript(url)
        if (text.length > MAX_REMOTE_SCRIPT_BYTES) return { error: `远程脚本超过大小上限（${MAX_REMOTE_SCRIPT_BYTES} 字节）` }
        return { text }
      } catch (error) {
        return { error: `远程脚本下载失败: ${url} — ${(error as Error)?.message ?? String(error)}` }
      }
    },
    'tavern.rewrite.respond': (input) => {
      const { requestId, payload } = (input ?? {}) as { requestId?: unknown; payload?: unknown }
      const pending = typeof requestId === 'string' ? pendingRewrites.get(requestId) : undefined
      if (!pending) return { ok: false }
      clearTimeout(pending.timer)
      pendingRewrites.delete(requestId as string)
      pending.resolve({ payload, warnings: [] })
      return { ok: true }
    },
    'tavern.shim.report': (input) => {
      const diagnostics = (input as { diagnostics?: unknown[] } | null)?.diagnostics
      if (Array.isArray(diagnostics)) {
        shimReport = diagnostics
        deps.diagnostics?.recordShimDiagnostics(diagnostics)
      }
      return { ok: true }
    },
    // 重试路径：日志面板发起，向兼容层页推送 tavern:retry-scripts；内核只重拉失败脚本
    'tavern.script.retry': () => {
      push('tavern:retry-scripts', {})
      return { ok: true }
    },
    // 变量写穿透：内核 TavernHelper 变量函数的 sidecar 落点（replace 清桶后整体赋值）
    'tavern.vars.write': (input) => {
      const write = (input ?? {}) as { op?: unknown; type?: unknown; script_id?: unknown; variables?: unknown; name?: unknown }
      const bucket = bucketOf(write)
      if (write.op === 'insertOrAssign') {
        Object.assign(bucket, (write.variables ?? {}) as Record<string, unknown>)
      } else if (write.op === 'replace') {
        for (const key of Object.keys(bucket)) delete bucket[key]
        Object.assign(bucket, (write.variables ?? {}) as Record<string, unknown>)
      } else if (write.op === 'delete' && typeof write.name === 'string') {
        delete bucket[write.name]
      }
      return { ok: true }
    },
    // 楼层写穿透：脚本改写（MESSAGE_RECEIVED 非流式预处理）与消息函数子集的 sidecar 落点
    'tavern.messages.write': (input) => {
      const write = (input ?? {}) as { op?: unknown; message_id?: unknown; message?: unknown }
      if (write.op === 'set' && Number.isInteger(write.message_id) && (write.message ?? null) !== null) {
        const index = write.message_id as number
        const current = floors[index]
        const patch = write.message as Partial<TavernChatFloor>
        floors[index] = current
          ? { ...current, ...patch, mes: typeof patch.mes === 'string' ? patch.mes : current.mes }
          : { mes: typeof patch.mes === 'string' ? patch.mes : '', is_user: patch.is_user === true, is_system: patch.is_system === true, swipe_id: Number(patch.swipe_id) || 0 }
      } else if (write.op === 'create' && (write.message ?? null) !== null) {
        const patch = write.message as Partial<TavernChatFloor>
        floors.push({ mes: typeof patch.mes === 'string' ? patch.mes : '', is_user: patch.is_user === true, is_system: patch.is_system === true, swipe_id: Number(patch.swipe_id) || 0 })
      } else if (write.op === 'delete' && Number.isInteger(write.message_id)) {
        floors.splice(write.message_id as number, 1)
      }
      return { ok: true }
    }
  }

  const settlePending = (warnings: string[]) => {
    for (const [, pending] of pendingRewrites) {
      clearTimeout(pending.timer)
      pending.resolve({ payload: SETTLED_PAYLOAD, warnings })
    }
    pendingRewrites.clear()
  }

  return {
    registerChannels(register) {
      for (const channel of TAVERN_CHANNELS) {
        register(channel, undefined, undefined, handlers[channel])
      }
    },

    channels: () => [...TAVERN_CHANNELS],

    onPush(listener) {
      pushListeners.add(listener)
      return () => { pushListeners.delete(listener) }
    },

    async rewriteWirePayload(payload) {
      const preset = getActiveConfirmedPreset()
      if (!preset) return { payload, warnings: [] }
      const requestId = randomUUID()
      const result = await new Promise<{ payload: unknown; warnings: string[] }>((resolve) => {
        const timer = setTimeout(() => {
          pendingRewrites.delete(requestId)
          const warning = `兼容层脚本改写超时（${timeoutMs} 毫秒），请求已照发`
          // 超时告警同时落诊断链路（票据 T6）：网关返回值之外，日志面板同样可见
          deps.diagnostics?.recordShimDiagnostics([{ kind: 'rewrite-timeout', detail: warning, at: Date.now() }])
          resolve({ payload: SETTLED_PAYLOAD, warnings: [warning] })
        }, timeoutMs)
        pendingRewrites.set(requestId, { resolve, timer })
        push('tavern:rewrite-request', { requestId, payload })
      })
      // 照发语义：超时/销毁/会话关闭时返回原载荷，由调用方决定后续（网关照常出网）。
      return result.payload === SETTLED_PAYLOAD ? { payload, warnings: result.warnings } : result
    },

    onGateChanged() {
      const gate = buildGateDecision()
      pushGate(gate.allowed ? { allowed: true } : { allowed: false, reason: gate.reason })
    },

    onSessionOpened() {
      sessionOpen = true
      this.onGateChanged()
    },

    onSessionClosed() {
      sessionOpen = false
      floors = []
      settlePending(['兼容层会话已关闭，请求已照发'])
      pushGate({ allowed: false, reason: 'session-closed' })
    },

    // MESSAGE_RECEIVED 闭环入口：网关在响应完成后调用。仅会话开启（兼容层页在线）时
    // 追加助手楼层并推送；类型取 ST 生成主路径的 'normal'（st-script.js:3740 的 this.type）。
    notifyMessageReceived({ text }) {
      if (!sessionOpen || typeof text !== 'string') return
      const messageId = floors.length
      const floor: TavernChatFloor = { mes: text, is_user: false, is_system: false, swipe_id: 0 }
      floors.push(floor)
      push('tavern:message-received', { messageId, type: 'normal', message: { ...floor } })
    },

    lastShimReport: () => shimReport.slice(),

    dispose() {
      settlePending(['兼容层已停止，请求已照发'])
    }
  }
}
