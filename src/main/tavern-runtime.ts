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

export interface TavernRuntime {
  /** 把 tavern.* 通道注册到 service-router 的方法表。 */
  registerChannels(register: ChannelRegistrar): void
  channels(): string[]
  /** 直通路径的 wire 级挂点入口；也是 model-gateway 构造期注入的改写协作对象。 */
  rewriteWirePayload(payload: unknown): Promise<{ payload: unknown; warnings: string[] }>
  /** 状态桥推送订阅（tavern:gate / tavern:rewrite-request）；返回退订函数。 */
  onPush(listener: (channel: string, payload: unknown) => void): () => void
  /** 门禁重算后推送（预设保存/激活切换由 router 钩子触发）。 */
  onGateChanged(): void
  /** 会话开启：重算门禁并推送（兼容层随之重建）。 */
  onSessionOpened(): void
  /** 会话关闭：推送销毁信号。 */
  onSessionClosed(): void
  /** 兼容层页上报的最近一次诊断（unimplemented API、脚本告警等）。 */
  lastShimReport(): unknown[]
  dispose(): void
}

const DEFAULT_REWRITE_TIMEOUT_MS = 5_000
const MAX_REMOTE_SCRIPT_BYTES = 2 * 1024 * 1024
/** 超时/销毁/会话关闭时替答的哨兵载荷；真实请求体不可能等于它。 */
const SETTLED_PAYLOAD = Symbol('tavern-rewrite-settled')

export const TAVERN_CHANNELS = ['tavern.state.get', 'tavern.script.fetch', 'tavern.rewrite.respond', 'tavern.shim.report', 'tavern.script.retry'] as const

export function createTavernRuntime(deps: TavernRuntimeDeps): TavernRuntime {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_REWRITE_TIMEOUT_MS
  const fetchRemoteScript = deps.fetchRemoteScript ?? (async (url) => (await fetch(url)).text())
  const pendingRewrites = new Map<string, { resolve: (result: { payload: unknown; warnings: string[] }) => void; timer: NodeJS.Timeout }>()
  const pushListeners = new Set<(channel: string, payload: unknown) => void>()
  let shimReport: unknown[] = []

  const push = (channel: string, payload: unknown) => {
    deps.emitEvent?.(channel, payload)
    for (const listener of pushListeners) {
      try {
        listener(channel, payload)
      } catch { /* 订阅者异常不阻断推送 */ }
    }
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
      content: block.content,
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
      extensionSettings: { regex: [], regexBinding_scriptId: '', preset_allowed_regex: { openai: [] } }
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
      push('tavern:gate', gate.allowed ? { allowed: true } : { allowed: false, reason: gate.reason })
    },

    onSessionOpened() {
      this.onGateChanged()
    },

    onSessionClosed() {
      settlePending(['兼容层会话已关闭，请求已照发'])
      push('tavern:gate', { allowed: false, reason: 'session-closed' })
    },

    lastShimReport: () => shimReport.slice(),

    dispose() {
      settlePending(['兼容层已停止，请求已照发'])
    }
  }
}
