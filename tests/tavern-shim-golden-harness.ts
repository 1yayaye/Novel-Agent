/**
 * tests/tavern-shim-golden-harness.ts
 *
 * golden 直通路径共用测试台（票据 T8）：真实服务栈（导入器 → 预设库 → 上下文装配 →
 * 模型网关）+ 酒馆运行时兼容层在环（Node 脚本宿主）+ 本地模型端点抓包。
 *
 * 每个预设一个测试文件（vitest jsdom 环境按文件隔离）：远程注入脚本会包装页面全局
 * fetch、多个预设共用一个文件时前一个的包装链会改写后一个的请求——文件隔离是
 * golden 互相独立的硬前提，不是组织偏好。
 *
 * 断言约定（所有 golden 共用）：预设启用块内容按 ADR-0008 直接进入出网请求（直通
 * 路径，不经 LLM 两阶段转换），生成完成（completed）。UI 型脚本的悬浮窗/配置向导
 * 在无头兼容层不可用（「UI 不可用」），golden 只承诺其存在不破坏生成路径。
 *
 * 远程脚本网络策略 remoteScriptPolicy：返回 true 的 URL 走真实网络（SPreset 的
 * inject.js，可达性由各文件 skipIf 守卫）；false 的 URL 按「拉取失败」落兼容层诊断
 * 并可经重试通道重拉——与生产语义一致（公示清单 ≠ 必然可执行）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { expect } from 'vitest'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectStore } from '../src/main/project-store'
import { ConnectionStore, calculateContentTargetFingerprint } from '../src/main/connection-store'
import { PromptSettingsStore } from '../src/main/prompt-store'
import { SearchIndex } from '../src/main/search-index'
import { ContextAssembler } from '../src/main/context-assembler'
import { ModelGateway } from '../src/main/model-gateway'
import { DiagnosticsService } from '../src/main/diagnostics'
import { ChatService } from '../src/main/chat-service'
import { parseTavernPreset } from '../src/main/tavern-importer'
import { createTavernRuntime, type TavernRuntime } from '../src/main/tavern-runtime'
import type { NovelPromptPreset } from '../src/shared/prompt-settings'
import type { TavernBootstrapState, ShimDiagnostic } from '../src/shim/kernel'
import { createNodeShimHost, type NodeShimHost } from './tavern-shim-node-host'

export const FIXTURES_DIR = join(process.cwd(), 'tests/fixtures/tavern-presets')
/** 远程注入脚本（SPreset inject.js）的拉取地址，Meowssiah 与毓忻共用。 */
export const REMOTE_INJECT_URL = 'https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js'
export const GOLDEN_USER_MESSAGE = '你好，这是 golden 测试文本'

/** 远程注入脚本按生产行为联网拉取——不可达时 golden 文件整体跳过。 */
export const remoteInjectReachable = await fetch(REMOTE_INJECT_URL, { method: 'GET', signal: AbortSignal.timeout(8000) })
  .then((response) => response.ok)
  .catch(() => false)

export interface GoldenPassthroughOptions {
  /** tests/fixtures/tavern-presets 下的预设文件名。 */
  presetFile: string
  /** 激活预设名；缺省取文件名去扩展名。 */
  presetName?: string
  /**
   * 远程脚本网络策略：true 走真实网络，false 按拉取失败落诊断。缺省全部走真实网络。
   */
  remoteScriptPolicy?: (url: string) => boolean
  /** 发送消息前钩子（如 SPreset 编辑器桥配置「最终请求处理」）。 */
  beforeSend?: () => Promise<void> | void
  /** 发送的聊天气泡文本；缺省 GOLDEN_USER_MESSAGE（控制台对齐运行可传原文）。 */
  userMessage?: string
  /** 连接模型名；缺省 golden-model（控制台对齐运行可传酒馆同款模型名）。 */
  model?: string
  /**
   * 真实端点覆盖：提供时跳过本地 mock、直连该端点（消耗真实调用，仅限显式传入的
   * 端到端验证运行）；缺省走本地抓包端点。
   */
  realEndpoint?: { baseUrl: string; apiKey: string; model: string }
  /** 生成完成等待上限（毫秒），缺省 60 秒。 */
  completionTimeoutMs?: number
}

export interface GoldenPassthroughResult {
  preset: NovelPromptPreset
  host: NodeShimHost
  tavernRuntime: TavernRuntime
  /** 兼容层引导状态（tavern.state.get 快照）。 */
  bootstrap: TavernBootstrapState
  /** 兼容层内核诊断（未实现 API、拉取失败、超时等）。 */
  diagnostics: readonly ShimDiagnostic[]
  /** 本地端点抓到的出网请求体（按到达顺序）。 */
  capturedRequests: Record<string, unknown>[]
  /** 最终消息状态：completed / failed / timeout。 */
  finalState: string
  /** 消息正文（完成时为模型应答文本）。 */
  finalContent: string
  /** 编号 traces 目录（01-04 由测试台落盘，后续编号由调用方续写）。 */
  traceDir: string
  /** 结束整个 golden 运行：关端点、删临时目录。 */
  dispose(): void
}

/**
 * 跑通一个预设的直通路径 golden：静态导入激活 →（脚本预设）兼容层在环执行脚本 →
 * 经真实服务栈发送一条消息 → 抓包出网请求。编号 traces 落
 * test-results/tavern-shim-golden/<预设名>/。
 */
export async function runGoldenPassthrough(options: GoldenPassthroughOptions): Promise<GoldenPassthroughResult> {
  const cleanupDirs: string[] = []
  let server: Server | null = null
  const dispose = () => {
    server?.close()
    for (const dir of cleanupDirs) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  }
  try {
    // ---- 本地模型端点：抓包 + 固定应答（golden 断言面向请求侧，不依赖真实模型）----
    const capturedRequests: Record<string, unknown>[] = []
    let serverUrl: string
    if (options.realEndpoint) {
      serverUrl = options.realEndpoint.baseUrl
    } else {
      server = createServer((req, res) => {
        let raw = ''
        req.on('data', (chunk) => { raw += chunk })
        req.on('end', () => {
          let body: Record<string, unknown> = {}
          try { body = JSON.parse(raw) } catch { /* 忽略非 JSON 体 */ }
          capturedRequests.push(body)
          if (body.stream === true) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write('data: {"choices":[{"delta":{"content":"GOLDEN_OK 正文"}}]}\n\n')
            res.write('data: [DONE]\n\n')
            res.end()
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ choices: [{ message: { content: 'GOLDEN_OK 正文' }, finish_reason: 'stop' }] }))
          }
        })
      })
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
      const address = server.address()
      serverUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'tavern-shim-golden-'))
    cleanupDirs.push(tempDir)
    const presetName = options.presetName ?? options.presetFile.replace(/\.json$/, '')
    const traceDir = join(process.cwd(), 'test-results/tavern-shim-golden', presetName.replace(/[\\/:*?"<>|]/g, '_'))
    mkdirSync(traceDir, { recursive: true })

    // ---- 真实服务栈（与 sidecar 默认依赖同构：运行时先建，网关构造期注入协作对象）----
    const projectStore = new ProjectStore(tempDir)
    const promptStore = new PromptSettingsStore(tempDir)
    const connectionStore = new ConnectionStore(tempDir)
    const diagnostics = new DiagnosticsService(tempDir)
    const networkFetch = globalThis.fetch.bind(globalThis)
    const tavernRuntime = createTavernRuntime({
      promptStore,
      timeoutMs: 5000,
      ...(options.remoteScriptPolicy
        ? { fetchRemoteScript: async (url: string) => {
            if (!options.remoteScriptPolicy!(url)) throw new Error(`golden 网络策略拒绝拉取: ${url}`)
            return (await networkFetch(url)).text()
          } }
        : {})
    })
    const modelGateway = new ModelGateway(connectionStore, diagnostics, tavernRuntime, () => promptStore.getActivePreset()?.sampling ?? null)
    const searchIndex = new SearchIndex(projectStore, modelGateway, connectionStore)
    const contextAssembler = new ContextAssembler(projectStore, promptStore, searchIndex, connectionStore, modelGateway)
    const chatService = new ChatService(projectStore, promptStore, modelGateway, connectionStore, contextAssembler, searchIndex)

    // ---- 预设：静态导入（直通路径），携带脚本时确认脚本执行并打开全局开关；
    // 无脚本预设不带门禁字段（导入原状），兼容层按门禁拒绝语义空转 ----
    const imported = parseTavernPreset(readFileSync(join(FIXTURES_DIR, options.presetFile), 'utf8'), presetName)
    const preset: NovelPromptPreset = {
      ...imported,
      ...(imported.tavernScripts?.length ? { scriptExecution: { confirmed: true } } : {})
    }
    promptStore.save({ activePresetId: preset.id, presets: [preset], scriptExecutionEnabled: true })

    // ---- 兼容层在环：bridge 即 sidecar 的 tavern.* 通道接线 ----
    const channels = new Map<string, (input: unknown) => unknown>()
    tavernRuntime.registerChannels((channel, _input, _output, action) => { channels.set(channel, (input) => action(input)) })
    const bridge = {
      invoke: (channel: string, payload?: unknown) => Promise.resolve(channels.get(channel)?.(payload)),
      onEvent: (channel: string, listener: (payload: unknown) => void) => {
        tavernRuntime.onPush((pushChannel, payload) => { if (pushChannel === channel) listener(payload) })
      }
    }
    const host = createNodeShimHost(bridge)
    await host.kernel.boot()
    await host.flushModuleScripts()
    await bridge.invoke('tavern.shim.report', { diagnostics: host.kernel.diagnostics() })
    const bootstrap = channels.get('tavern.state.get')?.(undefined) as TavernBootstrapState

    // ---- 会话与消息（真实服务栈发送）----
    const projectPath = join(tempDir, 'Golden.novelproj')
    projectStore.create({
      destination: projectPath,
      title: `${presetName} golden`,
      description: '兼容层在环 golden 测试'
    }, [{ title: '第一章 测试', content: '（测试占位章节）' }])
    const { sessionId } = await projectStore.open(projectPath)

    const done: { message: { state: string; content?: string } | null | undefined } = { message: null }
    chatService.setCallbacks({
      onDelta: () => {},
      onDone: (event) => { done.message = event.message }
    })
    const chatSession = chatService.createSession({
      sessionId,
      title: 'golden 对话',
      connectionId: connectionStore.list('generation')[0]?.id ?? '',
      workflowType: 'free_chat'
    })
    const connection = connectionStore.create({
      name: options.realEndpoint ? 'golden 真实端点' : 'golden 本地端点',
      kind: 'generation', baseUrl: serverUrl,
      model: options.realEndpoint?.model ?? options.model ?? 'golden-model',
      ...(options.realEndpoint ? { apiKey: options.realEndpoint.apiKey } : {}),
      isLocalService: !options.realEndpoint, contextWindow: 128000, maxOutputTokens: 4096, safetyMarginRatio: 0.1, tokenEstimationRatio: 1.5
    })
    connectionStore.confirmContentTarget(connection.id, calculateContentTargetFingerprint(connection.baseUrl, connection.model))

    await options.beforeSend?.()

    await chatService.sendMessage({ sessionId, chatSessionId: chatSession.id, content: options.userMessage ?? GOLDEN_USER_MESSAGE })
    const deadline = Date.now() + (options.completionTimeoutMs ?? 60000)
    while (!done.message && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }

    const result: GoldenPassthroughResult = {
      preset,
      host,
      tavernRuntime,
      bootstrap,
      diagnostics: host.kernel.diagnostics(),
      capturedRequests,
      finalState: done.message?.state ?? 'timeout',
      finalContent: done.message?.content ?? '',
      traceDir,
      dispose
    }

    // ---- 编号 traces ----
    writeFileSync(join(traceDir, '01_bootstrap_state.json'), JSON.stringify(bootstrap, null, 2), 'utf8')
    writeFileSync(join(traceDir, '02_shim_diagnostics.json'), JSON.stringify({
      kernel: host.kernel.diagnostics(),
      runtimeReport: tavernRuntime.lastShimReport()
    }, null, 2), 'utf8')
    writeFileSync(join(traceDir, '03_outgoing_request.json'), JSON.stringify({
      requestCount: capturedRequests.length,
      payload: capturedRequests.at(-1) ?? null
    }, null, 2), 'utf8')
    writeFileSync(join(traceDir, '04_model_log.json'), JSON.stringify(diagnostics.getModelLogs(), null, 2), 'utf8')
    console.log(`📁 golden traces: ${traceDir}`)
    console.log(`   完成状态: ${result.finalState}；出网请求数 ${capturedRequests.length}`)
    return result
  } catch (error) {
    dispose()
    throw error
  }
}

/** golden 通用断言素材：最后一个出网请求体与预设首个启用的长内容块。 */
export function goldenRequestEvidence(result: GoldenPassthroughResult): {
  lastRequest: Record<string, unknown> | undefined
  enabledBlock: { name: string; content: string } | undefined
} {
  const lastRequest = result.capturedRequests.at(-1)
  const enabledBlock = result.preset.blocks.find((block) => block.enabled && block.content.trim().length > 40)
  return { lastRequest, enabledBlock }
}

/**
 * 直通路径核心断言：预设启用块内容按 ADR-0008 直接进入出网请求（不经 LLM 两阶段转换）。
 * 出网体按 JSON 序列化比对（多行内容在 JSON 里以 \n 转义出现，原文片段须同样转义）。
 */
export function expectGoldenPresetContent(result: GoldenPassthroughResult): void {
  const { lastRequest, enabledBlock } = goldenRequestEvidence(result)
  expect(enabledBlock, '预设应存在启用的长内容块').toBeTruthy()
  const escaped = JSON.stringify(enabledBlock!.content).slice(1, -1)
  const serialized = JSON.stringify((lastRequest?.messages as unknown[]) ?? [])
  expect(serialized).toContain(escaped.slice(0, 30))
}
