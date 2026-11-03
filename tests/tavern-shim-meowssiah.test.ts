/**
 * @vitest-environment jsdom
 *
 * Golden 测试（票据 T4）：Meowssiah 1.9.12 预设走直通路径——真实服务栈（导入器 → 预设库 →
 * 上下文装配 → 模型网关）+ 酒馆运行时兼容层在环 + fetch 抓包 + 编号 traces。
 *
 * 预设按静态导入（ADR-0008：预设正文直接作为消息发送，不经 LLM 两阶段转换），脚本执行
 * 门禁确认后，引导脚本与远程注入脚本（inject.js）按生产行为在兼容层仿真环境里执行；
 * 断言改写后的出网请求与酒馆行为对齐：预设内容进入请求、脚本改写（最终请求处理）落到请求体。
 *
 * 远程注入脚本按生产行为联网拉取；离线环境跳过本测试（确定性机制覆盖见
 * tests/tavern-shim-sim-run.test.ts）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ProjectStore } from '../src/main/project-store'
import { ConnectionStore, calculateContentTargetFingerprint } from '../src/main/connection-store'
import { PromptSettingsStore } from '../src/main/prompt-store'
import { SearchIndex } from '../src/main/search-index'
import { ContextAssembler } from '../src/main/context-assembler'
import { ModelGateway } from '../src/main/model-gateway'
import { DiagnosticsService } from '../src/main/diagnostics'
import { ChatService } from '../src/main/chat-service'
import { parseTavernPreset } from '../src/main/tavern-importer'
import { createTavernRuntime } from '../src/main/tavern-runtime'
import type { NovelPromptPreset } from '../src/shared/prompt-settings'
import { createNodeShimHost, type NodeShimHost } from './tavern-shim-node-host'

const FIXTURE_PATH = join(process.cwd(), 'tests/fixtures/tavern-presets/Meowssiah_1.9.12.json')
const REMOTE_INJECT_URL = 'https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js'
const USER_MESSAGE = '你好，这是 golden 测试文本'

// 远程注入脚本按生产行为联网拉取——不可达即跳过（保持生产语义，不做本地替身）
const remoteReachable = await fetch(REMOTE_INJECT_URL, { method: 'GET', signal: AbortSignal.timeout(8000) })
  .then((response) => response.ok)
  .catch(() => false)

describe.skipIf(!remoteReachable)('golden：Meowssiah 直通路径（真实服务栈 + 兼容层在环 + 远程注入脚本）', () => {
  let server: Server
  let serverUrl = ''
  const capturedRequests: Record<string, unknown>[] = []
  let tempDir: string
  let traceDir: string
  let host: NodeShimHost
  let preset: NovelPromptPreset
  let finalState = 'not-run'
  const cleanupDirs: string[] = []

  beforeAll(async () => {
    // 本地模型端点：抓包 + 固定应答（golden 断言面向请求侧，不依赖真实模型）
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
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    serverUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`

    tempDir = mkdtempSync(join(tmpdir(), 'tavern-shim-golden-'))
    cleanupDirs.push(tempDir)
    traceDir = join(process.cwd(), 'test-results/tavern-shim-meowssiah', new Date().toISOString().replace(/[:.]/g, '-'), 'traces')
    mkdirSync(traceDir, { recursive: true })

    // ---- 真实服务栈（与 sidecar 默认依赖同构：运行时先建，网关构造期注入协作对象）----
    const projectStore = new ProjectStore(tempDir)
    const promptStore = new PromptSettingsStore(tempDir)
    const connectionStore = new ConnectionStore(tempDir)
    const diagnostics = new DiagnosticsService(tempDir)
    const tavernRuntime = createTavernRuntime({ promptStore, timeoutMs: 5000 })
    const modelGateway = new ModelGateway(connectionStore, diagnostics, tavernRuntime)
    const searchIndex = new SearchIndex(projectStore, modelGateway, connectionStore)
    const contextAssembler = new ContextAssembler(projectStore, promptStore, searchIndex, connectionStore, modelGateway)
    const chatService = new ChatService(projectStore, promptStore, modelGateway, connectionStore, contextAssembler, searchIndex)

    // ---- 预设：静态导入（直通路径），确认脚本执行后激活 ----
    preset = {
      ...parseTavernPreset(readFileSync(FIXTURE_PATH, 'utf8'), 'Meowssiah 1.9.12'),
      scriptExecution: { confirmed: true }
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
    host = createNodeShimHost(bridge)
    await host.kernel.boot()
    await host.flushModuleScripts()

    // 兼容层页在环期间 shim 诊断上报（与页面宿主同约定）
    await bridge.invoke('tavern.shim.report', { diagnostics: host.kernel.diagnostics() })

    // 编号 traces：引导状态
    writeFileSync(join(traceDir, '01_bootstrap_state.json'), JSON.stringify(channels.get('tavern.state.get')?.(undefined), null, 2), 'utf8')

    // ---- 会话与消息（真实服务栈发送）----
    const projectPath = join(tempDir, 'Golden.novelproj')
    projectStore.create({
      destination: projectPath,
      title: 'Meowssiah golden',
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
      name: 'golden 本地端点', kind: 'generation', baseUrl: serverUrl, model: 'golden-model',
      isLocalService: true, contextWindow: 128000, maxOutputTokens: 4096, safetyMarginRatio: 0.1, tokenEstimationRatio: 1.5
    })
    connectionStore.confirmContentTarget(connection.id, calculateContentTargetFingerprint(connection.baseUrl, connection.model))

    // 兼容层脚本面已就绪后，经 SPreset 编辑器桥启用「最终请求处理」（用户在预设面板配置的等价操作）
    const editorBridge = (globalThis as unknown as { window: Record<string, unknown> }).window.SPresetEditorBridge as {
      commitBindings?: (data: unknown) => { valid: boolean; errors?: string[] }
    } | undefined
    expect(editorBridge?.commitBindings, '远程注入脚本应暴露 SPresetEditorBridge').toBeTruthy()
    const commit = editorBridge!.commitBindings!({
      features: {
        // SPreset「最终请求处理」契约：脚本收到 {request, provider, ...} 包装，
        // 原地修改 request 或返回 request（inject.js processSPresetFinalRequest）
        finalRequestProcessing: {
          enabled: true,
          script: '(args) => { args.request.stop = [...(args.request.stop || []), "GOLDEN_FETCH_STOP"]; return args.request; }'
        }
      }
    })
    expect(commit.valid, `commitBindings 失败: ${commit.errors?.join('; ')}`).toBe(true)

    await chatService.sendMessage({ sessionId, chatSessionId: chatSession.id, content: USER_MESSAGE })
    for (let i = 0; i < 150 && !done.message; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    finalState = done.message?.state ?? 'timeout'

    // ---- 编号 traces ----
    writeFileSync(join(traceDir, '02_shim_diagnostics.json'), JSON.stringify({
      kernel: host.kernel.diagnostics(),
      runtimeReport: tavernRuntime.lastShimReport()
    }, null, 2), 'utf8')
    writeFileSync(join(traceDir, '03_outgoing_request.json'), JSON.stringify({
      requestCount: capturedRequests.length,
      payload: capturedRequests.at(-1) ?? null
    }, null, 2), 'utf8')
    writeFileSync(join(traceDir, '04_model_log.json'), JSON.stringify(diagnostics.getModelLogs(), null, 2), 'utf8')
    writeFileSync(join(traceDir, '05_rewrite_evidence.json'), JSON.stringify({
      regexBindingScriptId: (host.kernel.getContext().extensionSettings as Record<string, unknown>).regexBinding_scriptId,
      presetBootstrapId: preset.tavernScripts?.[0]?.id ?? null,
      promptManagerPatchedByInject: String(host.kernel.internalModules.promptManager.preparePrompt).includes('ensureSPresetStructuredMessageContent'),
      spresetImportsExposed: Boolean((globalThis as unknown as { window: Record<string, unknown> }).window.SPresetImports),
      finalState: done.message?.state ?? 'timeout'
    }, null, 2), 'utf8')
    console.log(`📁 golden traces: ${traceDir}`)
    console.log(`   完成状态: ${done.message?.state ?? 'timeout'}；出网请求数 ${capturedRequests.length}`)
  }, 60000)

  afterAll(() => {
    server.close()
    for (const dir of cleanupDirs) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  })

  it('引导脚本注册：正则绑定锁定面登记了引导脚本自身 id', () => {
    expect((host.kernel.getContext().extensionSettings as Record<string, unknown>).regexBinding_scriptId)
      .toBe(preset.tavernScripts?.[0]?.id ?? null)
  })

  it('远程注入脚本在仿真层完整运行：模块通道暴露、PromptManager 被其 monkey-patch', () => {
    expect((globalThis as unknown as { window: Record<string, unknown> }).window.SPresetImports).toBeTruthy()
    // inject.js 的 MacroNest 包装在 preparePrompt 函数体里（监听器可 toString，接口清单 §4）
    expect(String(host.kernel.internalModules.promptManager.preparePrompt)).toContain('ensureSPresetStructuredMessageContent')
  })

  it('直通路径：预设正文按 ADR-0008 直接进入出网请求（不经 LLM 两阶段转换）', () => {
    const payload = capturedRequests.at(-1) as { messages?: Array<{ content: unknown }> } | undefined
    expect(payload).toBeTruthy()
    const serialized = JSON.stringify(payload?.messages ?? [])
    const enabledBlock = preset.blocks.find((block) => block.enabled && block.content.trim().length > 40)
    expect(enabledBlock).toBeTruthy()
    expect(serialized).toContain(enabledBlock!.content.slice(0, 30))
  })

  it('脚本改写落进请求：「最终请求处理」追加的 stop 串出现在出网请求体', () => {
    const payload = capturedRequests.at(-1) as { stop?: string[] } | undefined
    expect(payload?.stop).toContain('GOLDEN_FETCH_STOP')
  })

  it('生成完成且模型通信日志记录改写后的出网载荷', () => {
    expect(finalState).toBe('completed')
    expect(capturedRequests.length).toBeGreaterThan(0)
    const last = capturedRequests.at(-1) as { messages?: unknown[]; stop?: string[] } | undefined
    expect(Array.isArray(last?.messages)).toBe(true)
    expect(last?.stop).toContain('GOLDEN_FETCH_STOP')
  })
})
