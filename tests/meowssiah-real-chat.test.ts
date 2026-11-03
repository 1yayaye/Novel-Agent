import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ProjectStore } from '../src/main/project-store'
import { ConnectionStore, calculateContentTargetFingerprint } from '../src/main/connection-store'
import { PromptSettingsStore } from '../src/main/prompt-store'
import { SearchIndex } from '../src/main/search-index'
import { ContextAssembler } from '../src/main/context-assembler'
import { ModelGateway } from '../src/main/model-gateway'
import { DiagnosticsService } from '../src/main/diagnostics'
import { ChatService } from '../src/main/chat-service'
import { parseTavernPreset } from '../src/main/tavern-importer'
import { resolvePresetTools } from '../src/main/prompt-preset'
import { parseCreationOutput } from '../src/main/output-parser'

// 与酒馆对比测试使用的远程端点与凭据（同 tests/real-execution.test.ts 约定）
const BASE_URL = 'https://gcli.ggchan.dev/v1'
const API_KEY = 'gg-gcli-w4Me7HTQ3gPUQlPuvckzesJgktT-GRgXr1EQsUBr_44'
const MODEL_NAME = 'pg-gemini-3.8-flash-low'
const PRESET_PATH = 'C:/Users/10993/Downloads/Meowssiah_1.9.12.json'
const USER_MESSAGE = '你好，这是测试文本'

describe('真实测试：Meowssiah 1.9.12 静态导入 + 默认设置自由对话（酒馆对比数据采集）', () => {
  it('导入预设 → 默认连接 → 发送测试消息 → 落盘完整请求与返回', async () => {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-') + '_meowssiah_chat'
    const baseDir = join(process.cwd(), 'test-results/real-execution', timestamp)
    const outputDir = join(baseDir, 'traces')
    const tempDir = join(baseDir, 'env')
    mkdirSync(outputDir, { recursive: true })
    mkdirSync(tempDir, { recursive: true })

    console.log(`[1/6] 审计输出目录: ${outputDir}`)

    const projectStore = new ProjectStore(tempDir)
    const promptStore = new PromptSettingsStore(tempDir)
    const connectionStore = new ConnectionStore(tempDir)
    const diagnostics = new DiagnosticsService(tempDir)
    diagnostics.setDetailedLogging(true)
    const modelGateway = new ModelGateway(connectionStore, diagnostics)
    const searchIndex = new SearchIndex(projectStore, modelGateway, connectionStore)
    const contextAssembler = new ContextAssembler(projectStore, promptStore, searchIndex, connectionStore, modelGateway)
    const chatService = new ChatService(projectStore, promptStore, modelGateway, connectionStore, contextAssembler, searchIndex)

    // 拦截全局 fetch，记录发往 chat/completions 的完整请求体（酒馆控制台等价物）
    const capturedRequests: Array<{ url: string; method: string; body: unknown }> = []
    // 失败响应体片段：ChatService 会把请求错误吞进 state=failed，这里保留原始原因用于判断是否远程不可用
    const capturedFailures: Array<{ url: string; status: number; errorText: string }> = []
    const originalFetch = globalThis.fetch.bind(globalThis)
    globalThis.fetch = async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input?.url ?? '')
      let body: unknown
      const rawBody = init?.body ?? input?.body
      if (typeof rawBody === 'string') {
        try {
          body = JSON.parse(rawBody)
        } catch {
          body = rawBody
        }
      }
      const response = await originalFetch(input, init)
      if (url.includes('/chat/completions')) {
        capturedRequests.push({ url, method: init?.method ?? 'POST', body })
        console.log(`      [抓包] POST ${url} -> ${response.status} (消息数: ${(body as any)?.messages?.length ?? '?'})`)
        if (!response.ok) {
          let errorText = ''
          try {
            errorText = (await response.clone().text()).slice(0, 300)
          } catch {}
          capturedFailures.push({ url, status: response.status, errorText })
        }
      }
      return response
    }

    // 2. 连接：全部使用应用 UI 新建连接的默认值（128k 上下文 / 4096 输出 / 0.1 安全余量 / 1.5 估算系数 / 不指定推理力度）
    const connection = connectionStore.create({
      name: 'gcli.ggchan (对比测试)',
      kind: 'generation',
      baseUrl: BASE_URL,
      model: MODEL_NAME,
      apiKey: API_KEY,
      isLocalService: false,
      contextWindow: 128000,
      maxOutputTokens: 4096,
      safetyMarginRatio: 0.1,
      tokenEstimationRatio: 1.5
    })
    connectionStore.confirmContentTarget(connection.id, calculateContentTargetFingerprint(connection.baseUrl, connection.model))

    // 3. 静态导入预设（与前端 parseTavernFile 相同路径）并激活
    console.log(`[2/6] 静态导入预设: ${PRESET_PATH}`)
    const presetRaw = readFileSync(PRESET_PATH, 'utf8')
    const preset = parseTavernPreset(presetRaw, 'Meowssiah 1.9.12')
    promptStore.save({ activePresetId: preset.id, presets: [preset] })
    const enabledBlocks = preset.blocks.filter((b) => b.enabled)
    console.log(`      块总数 ${preset.blocks.length}，启用 ${enabledBlocks.length}；toolCalling: ${preset.toolCalling ? `${preset.toolCalling.name} (parameters=${preset.toolCalling.parameters ? Object.keys((preset.toolCalling.parameters as any).properties ?? {}).join(',') : '无'})` : '未识别'}`)

    writeFileSync(join(outputDir, '01_imported_preset_blocks.json'), JSON.stringify({
      presetName: preset.name,
      totalBlocks: preset.blocks.length,
      enabledBlocks: enabledBlocks.length,
      toolCalling: preset.toolCalling,
      blocks: preset.blocks
    }, null, 2), 'utf8')

    const resolvedTools = resolvePresetTools(preset, null)
    writeFileSync(join(outputDir, '02_resolved_tools.json'), JSON.stringify(resolvedTools, null, 2), 'utf8')
    console.log(`      resolvePresetTools: ${resolvedTools ? `tools=${resolvedTools.tools.map((t) => t.function.name).join(',')}, toolChoice=${JSON.stringify(resolvedTools.toolChoice)}` : '无'}`)

    // 4. 最小测试项目 + 自由对话会话
    const projectPath = join(tempDir, 'MeowssiahCompare.novelproj')
    projectStore.create({
      destination: projectPath,
      title: 'Meowssiah 对比测试',
      description: '酒馆对比用最小项目'
    }, [
      { title: '第一章 测试', content: '（测试占位章节）' }
    ])
    const { sessionId } = await projectStore.open(projectPath)

    const deltas: Array<{ at: number; text: string }> = []
    let doneMessage: any = null
    chatService.setCallbacks({
      onDelta: (event) => {
        deltas.push({ at: Date.now(), text: event.delta })
      },
      onDone: (event) => {
        doneMessage = event.message
      }
    })

    const chatSession = chatService.createSession({
      sessionId,
      title: 'Meowssiah 对比对话',
      connectionId: connection.id,
      workflowType: 'free_chat'
    })

    // 5. 发送测试消息并等待完成
    console.log(`[3/6] 发送消息: "${USER_MESSAGE}"`)
    const startAt = Date.now()
    const { messageId, contextPackageId } = await chatService.sendMessage({
      sessionId,
      chatSessionId: chatSession.id,
      content: USER_MESSAGE
    })

    for (let i = 0; i < 300 && !doneMessage; i++) {
      await new Promise((r) => setTimeout(r, 1000))
    }
    if (!doneMessage) throw new Error('等待 300s 后仍未收到 onDone')

    // 远程真实接口不可用时跳过（与 meowssiah-mode-b-real.test.ts 的跳过约定一致）：
    // 端点依赖本地已连接的 Google AI Studio Playground 浏览器执行器，未连接时所有请求返回
    // 503 playground_executor_unavailable，对话必然 state=failed，此时跳过而非判失败。
    const executorUnavailable = capturedFailures.some(
      (f) => f.errorText.includes('playground_executor_unavailable') || f.errorText.includes('请先连接 Google AI Studio Playground 浏览器执行器')
    )
    if (doneMessage.state === 'failed' && executorUnavailable) {
      console.warn(`[跳过外部真实接口测试] 远程接口不可用: ${capturedFailures[capturedFailures.length - 1]?.errorText ?? '未知错误'}`)
      return
    }

    const totalDurationMs = Date.now() - startAt
    const ttftMs = deltas.length > 0 ? deltas[0].at - startAt : null
    console.log(`[4/6] 完成: state=${doneMessage.state}, 耗时 ${(totalDurationMs / 1000).toFixed(2)}s, 首字 ${ttftMs ? (ttftMs / 1000).toFixed(2) + 's' : 'N/A'}, delta 片段 ${deltas.length}`)

    // 6. 落盘全部审计数据
    console.log(`[5/6] 落盘审计数据...`)
    const contextPackage = contextAssembler.getContextPackage({ sessionId, contextPackageId })
    const request = capturedRequests[capturedRequests.length - 1]

    writeFileSync(join(outputDir, '03_outgoing_request.json'), JSON.stringify({
      url: request?.url,
      method: request?.method,
      requestCount: capturedRequests.length,
      payload: request?.body
    }, null, 2), 'utf8')

    if (request?.body && typeof request.body === 'object') {
      const payload = request.body as any
      const readable: string[] = [
        `# 项目实际发出的请求（抓包）`,
        ``,
        `- URL: \`${request.url}\``,
        `- model: \`${payload.model}\``,
        `- stream: ${payload.stream}`,
        `- temperature: ${JSON.stringify(payload.temperature ?? '(未发送)')}`,
        `- top_p: ${JSON.stringify(payload.top_p ?? '(未发送)')}`,
        `- max_tokens: ${JSON.stringify(payload.max_tokens ?? '(未发送)')}`,
        `- reasoning_effort: ${JSON.stringify(payload.reasoning_effort ?? '(未发送)')}`,
        `- tool_choice: ${JSON.stringify(payload.tool_choice ?? '(未发送)')}`,
        `- messages: ${payload.messages?.length} 条`,
        `- tools: ${(payload.tools ?? []).map((t: any) => t.function?.name).join(', ') || '(无)'}`,
        ``,
        `## tools 完整定义`,
        '```json',
        JSON.stringify(payload.tools ?? [], null, 2),
        '```',
        ``
      ]
      for (const [idx, msg] of (payload.messages ?? []).entries()) {
        readable.push(`## Message [${idx + 1}] - Role: \`${msg.role}\``)
        readable.push('```text')
        readable.push(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content, null, 2))
        readable.push('```')
        readable.push('')
      }
      writeFileSync(join(outputDir, '03_outgoing_request_readable.md'), readable.join('\n'), 'utf8')
    }

    writeFileSync(join(outputDir, '04_context_package.json'), JSON.stringify({
      id: contextPackage.id,
      taskType: contextPackage.taskType,
      estimatedInputTokens: contextPackage.estimatedInputTokens,
      availableInputTokens: contextPackage.availableInputTokens,
      items: contextPackage.items.map((it) => ({
        sourceType: it.sourceType,
        title: it.title,
        role: it.role,
        positionType: it.positionType,
        depth: it.depth,
        estimatedTokens: it.estimatedTokens,
        contentChars: it.content?.length
      })),
      warnings: contextPackage.warnings
    }, null, 2), 'utf8')

    // 模型原始输出 = 全部 delta 顺序拼接（与解析器输入一致）
    const rawOutput = deltas.map((d) => d.text).join('')
    writeFileSync(join(outputDir, '05_model_raw_output.md'), rawOutput, 'utf8')

    const parsed = parseCreationOutput(rawOutput)
    const finalMessage = {
      id: messageId,
      state: doneMessage.state,
      tokenCount: doneMessage.tokenCount,
      displayedContent: doneMessage.content,
      parsedPreview: {
        contentChars: parsed.content.length,
        summary: parsed.summary ?? null,
        plotOptions: parsed.plotOptions ?? null,
        comment: parsed.comment ?? null,
        warnings: parsed.warnings
      },
      usage: doneMessage.tokenCount ?? null,
      ttftMs,
      totalDurationMs,
      deltaCount: deltas.length
    }
    writeFileSync(join(outputDir, '06_final_message.json'), JSON.stringify(finalMessage, null, 2), 'utf8')

    const metrics = {
      timestamp: new Date().toISOString(),
      baseUrl: BASE_URL,
      model: MODEL_NAME,
      connectionDefaults: {
        contextWindow: 128000,
        maxOutputTokens: 4096,
        safetyMarginRatio: 0.1,
        tokenEstimationRatio: 1.5,
        reasoningEffort: null
      },
      requestCount: capturedRequests.length,
      chat: {
        ttftMs,
        totalDurationMs,
        deltaCount: deltas.length,
        rawOutputChars: rawOutput.length,
        state: doneMessage.state,
        tokenCount: doneMessage.tokenCount ?? null
      }
    }
    writeFileSync(join(outputDir, '07_run_metrics.json'), JSON.stringify(metrics, null, 2), 'utf8')

    console.log(`[6/6] 最终消息 state=${doneMessage.state}, 显示内容 ${doneMessage.content?.length ?? 0} 字`)
    console.log(`      解析: 正文 ${parsed.content.length} 字, summary=${parsed.summary ? '有' : '无'}, options=${parsed.plotOptions?.length ?? 0}, comment=${parsed.comment ? '有' : '无'}`)
    if (parsed.warnings.length > 0) console.log(`      解析警告: ${parsed.warnings.join('; ')}`)
    console.log(`📁 审计目录: ${outputDir}`)

    // 清理临时环境目录，保留 traces；SQLite 文件可能仍被连接池占用，清理失败不影响结果
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch (cleanupError) {
      console.warn(`      [清理] 临时目录保留（SQLite 仍占用）: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
    }

    expect(capturedRequests.length).toBeGreaterThan(0)
    expect(doneMessage.state).toBe('completed')
    expect(parsed.content.length).toBeGreaterThan(0)
  }, 600000)
})
