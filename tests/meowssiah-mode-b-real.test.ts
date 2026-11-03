import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
import { PresetConversionService } from '../src/main/preset-conversion'
import { resolvePresetTools } from '../src/main/prompt-preset'
import { parseCreationOutput } from '../src/main/output-parser'
import type { PresetConversionStatus } from '../src/shared/project'

// 与酒馆对比测试使用的远程端点与凭据（同 tests/real-execution.test.ts 约定）
const BASE_URL = 'https://gcli.ggchan.dev/v1'
const API_KEY = 'gg-gcli-w4Me7HTQ3gPUQlPuvckzesJgktT-GRgXr1EQsUBr_44'
const MODEL_NAME = 'pg-gemini-3.8-flash-low'
const PRESET_PATH = 'C:/Users/10993/Downloads/Meowssiah_1.9.12.json'
const USER_MESSAGE = '你好，这是测试文本'

// 连接参数与用户在应用中创建的 "GG" 连接保持一致
const CONNECTION_INPUT = {
  contextWindow: 1000000,
  maxOutputTokens: 64000,
  safetyMarginRatio: 0.1,
  tokenEstimationRatio: 1.5,
  reasoningEffort: 'low' as const
}

describe('真实测试：Meowssiah 1.9.12 模式B AI 转换 + 转换后预设对话（酒馆对比数据采集）', () => {
  it('两批次 AI 转换预设 → 激活转换产物 → 发送测试消息 → 落盘全量数据', async () => {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-') + '_meowssiah_modeB'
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

    // 记录转换期间全部结构化请求与响应
    const modeBLlmTraces: Array<{ batchIndex: number; messages: Array<{ role: string; content: string }>; responseData: unknown; usage: unknown }> = []
    const originalGenerateStructuredJson = modelGateway.generateStructuredJson.bind(modelGateway)
    modelGateway.generateStructuredJson = async (params) => {
      const batchIndex = modeBLlmTraces.length + 1
      console.log(`      [模式B LLM 请求 #${batchIndex}] 消息数 ${params.messages.length}`)
      const res = await originalGenerateStructuredJson(params)
      modeBLlmTraces.push({ batchIndex, messages: params.messages, responseData: res.data, usage: res.usage })
      return res
    }

    // 拦截 chat completions 请求（对话阶段）
    const capturedRequests: Array<{ url: string; body: unknown }> = []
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
        capturedRequests.push({ url, body })
        console.log(`      [抓包] POST ${url} -> ${response.status} (消息数: ${(body as any)?.messages?.length ?? '?'})`)
      }
      return response
    }

    // 1. 连接（与用户 GG 连接同参数）并确认内容目标
    const connection = connectionStore.create({
      name: 'GG (模式B对比)',
      kind: 'generation',
      baseUrl: BASE_URL,
      model: MODEL_NAME,
      apiKey: API_KEY,
      isLocalService: false,
      ...CONNECTION_INPUT
    })
    connectionStore.confirmContentTarget(connection.id, calculateContentTargetFingerprint(connection.baseUrl, connection.model))

    // 2. 模式 B AI 转换
    console.log(`[2/6] 模式B AI 转换: ${PRESET_PATH}`)
    const presetRawContent = readFileSync(PRESET_PATH, 'utf8')
    const conversionService = new PresetConversionService(projectStore, connectionStore, modelGateway, (status) => {
      console.log(`      [模式B进度] state=${status.state}, batches=${status.completedBatches}/${status.totalBatches}`)
    })

    const inspection = conversionService.inspect({
      jsonContent: presetRawContent,
      fileName: 'Meowssiah 1.9.12.json',
      connectionId: connection.id
    })
    console.log(`      [预检] 来源条目 ${inspection.items.length}, 预计载荷 Token ${inspection.estimatedSourceTokens}, 计划批次 ${inspection.initialAnalysisBatches}`)

    const conversionStart = Date.now()
    const { taskId } = conversionService.start({
      jsonContent: presetRawContent,
      fileName: 'Meowssiah 1.9.12.json',
      connectionId: connection.id
    })

    // 失败时也要留下两批 LLM 交互，便于诊断
    let conversionError: unknown = null

    try {
      for (;;) {
        const status: PresetConversionStatus = conversionService.getStatus(taskId)
        if (status.state === 'ready') break
        if (status.state === 'failed' || status.state === 'cancelled') {
          if (status.error?.code === 'CONNECTION_FAILED' || status.error?.message?.includes('Google已关闭个人CLI')) {
            console.warn(`[跳过外部真实接口测试] 远程接口不可用: ${status.error.message}`)
            return
          }
          throw new Error(`模式B转换失败: ${JSON.stringify(status.error)}`)
        }
        await new Promise((r) => setTimeout(r, 500))
      }
    } catch (error) {
      conversionError = error
    } finally {
      // 无论成败，落盘已收到的 LLM 交互与最终任务状态，便于诊断
      const status: PresetConversionStatus = conversionService.getStatus(taskId)
      writeFileSync(join(outputDir, '00_mode_b_conversion_llm_trace.json'), JSON.stringify({
        inspection,
        conversionDurationMs: Date.now() - conversionStart,
        finalState: status.state,
        finalError: status.error,
        traces: modeBLlmTraces
      }, null, 2), 'utf8')
      if (conversionError) throw conversionError
    }
    const conversionDurationMs = Date.now() - conversionStart
    const conversionResult = conversionService.getResult(taskId)
    const preset = conversionResult.preset
    expect(preset.conversionReport).toBeDefined()
    promptStore.save({ activePresetId: preset.id, presets: [preset] })

    const dispositionCount: Record<string, number> = {}
    for (const item of preset.conversionReport?.items ?? []) {
      dispositionCount[item.disposition] = (dispositionCount[item.disposition] ?? 0) + 1
    }
    console.log(`      [转换完成] 耗时 ${(conversionDurationMs / 1000).toFixed(2)}s, ${modeBLlmTraces.length} 批, 生成 ${preset.blocks.length} 块 (启用 ${preset.blocks.filter((b) => b.enabled).length})`)
    console.log(`      [处置统计] ${JSON.stringify(dispositionCount)}`)
    console.log(`      [工具声明] convertedPreset.toolCalling: ${preset.toolCalling ? JSON.stringify({ name: preset.toolCalling.name, hasParameters: Boolean(preset.toolCalling.parameters) }) : '未收集（走兜底）'}`)
    const convertedTools = resolvePresetTools(preset, null)
    console.log(`      [解析工具] ${convertedTools ? convertedTools.tools.map((t) => `${t.function.name}(${Object.keys((t.function.parameters as any)?.properties ?? {}).join(',')})`).join('; ') : '无'}`)

    writeFileSync(join(outputDir, '00_mode_b_conversion_llm_trace.json'), JSON.stringify({
      inspection,
      conversionDurationMs,
      traces: modeBLlmTraces
    }, null, 2), 'utf8')
    const traceMarkdown: string[] = [`# 模式B转换 LLM 交互 (${MODEL_NAME})`, `> 耗时 ${(conversionDurationMs / 1000).toFixed(2)}s\n`]
    for (const trace of modeBLlmTraces) {
      traceMarkdown.push(`## 第 ${trace.batchIndex} 批请求`)
      for (const [i, msg] of trace.messages.entries()) {
        traceMarkdown.push(`### 发送 [${i + 1}] role=${msg.role}`, '```text', msg.content, '```')
      }
      traceMarkdown.push(`### 返回`, '```json', JSON.stringify(trace.responseData, null, 2), '```')
    }
    writeFileSync(join(outputDir, '00_mode_b_conversion_llm_trace_readable.md'), traceMarkdown.join('\n'), 'utf8')

    writeFileSync(join(outputDir, '01_preset_conversion_report.json'), JSON.stringify({
      presetName: preset.name,
      totalBlocks: preset.blocks.length,
      enabledBlocks: preset.blocks.filter((b) => b.enabled).length,
      dispositionCount,
      blocks: preset.blocks,
      conversionReport: preset.conversionReport,
      warnings: conversionResult.warnings
    }, null, 2), 'utf8')
    writeFileSync(join(outputDir, '02_resolved_tools.json'), JSON.stringify({
      convertedToolCalling: preset.toolCalling ?? null,
      resolvedTools: convertedTools
    }, null, 2), 'utf8')

    // 3. 测试项目 + 会话
    const projectPath = join(tempDir, 'MeowssiahModeB.novelproj')
    projectStore.create({
      destination: projectPath,
      title: 'Meowssiah 模式B对比',
      description: '酒馆对比用最小项目'
    }, [{ title: '第一章 测试', content: '（测试占位章节）' }])
    const { sessionId } = await projectStore.open(projectPath)

    let doneMessage: any = null
    const deltas: Array<{ at: number; text: string }> = []
    chatService.setCallbacks({
      onDelta: (event) => deltas.push({ at: Date.now(), text: event.delta }),
      onDone: (event) => { doneMessage = event.message }
    })
    const chatSession = chatService.createSession({
      sessionId,
      title: '模式B对比对话',
      connectionId: connection.id,
      workflowType: 'free_chat'
    })

    // 4. 发送测试消息
    console.log(`[3/6] 发送消息: "${USER_MESSAGE}"`)
    const chatStart = Date.now()
    const { contextPackageId } = await chatService.sendMessage({
      sessionId,
      chatSessionId: chatSession.id,
      content: USER_MESSAGE
    })
    for (let i = 0; i < 300 && !doneMessage; i++) {
      await new Promise((r) => setTimeout(r, 1000))
    }
    if (!doneMessage) throw new Error('等待 300s 后仍未收到 onDone')
    const chatDurationMs = Date.now() - chatStart
    const ttftMs = deltas.length > 0 ? deltas[0].at - chatStart : null
    console.log(`[4/6] 完成: state=${doneMessage.state}, 耗时 ${(chatDurationMs / 1000).toFixed(2)}s, 首字 ${ttftMs ? (ttftMs / 1000).toFixed(2) + 's' : 'N/A'}`)

    // 5. 落盘
    console.log(`[5/6] 落盘审计数据...`)
    const contextPackage = contextAssembler.getContextPackage({ sessionId, contextPackageId })
    const request = capturedRequests[capturedRequests.length - 1]

    writeFileSync(join(outputDir, '03_outgoing_request.json'), JSON.stringify({
      url: request?.url,
      requestCount: capturedRequests.length,
      payload: request?.body
    }, null, 2), 'utf8')
    if (request?.body && typeof request.body === 'object') {
      const payload = request.body as any
      const readable: string[] = [
        `# 模式B转换后预设实际发出的请求`,
        ``,
        `- model: \`${payload.model}\``,
        `- temperature: ${JSON.stringify(payload.temperature ?? '(未发送)')}`,
        `- max_tokens: ${JSON.stringify(payload.max_tokens ?? '(未发送)')}`,
        `- reasoning_effort: ${JSON.stringify(payload.reasoning_effort ?? '(未发送)')}`,
        `- tool_choice: ${JSON.stringify(payload.tool_choice ?? '(未发送)')}`,
        `- messages: ${payload.messages?.length} 条`,
        `- tools: ${(payload.tools ?? []).map((t: any) => t.function?.name).join(', ') || '(无)'}`,
        ``, `## tools 完整定义`, '```json', JSON.stringify(payload.tools ?? [], null, 2), '```', ``
      ]
      for (const [idx, msg] of (payload.messages ?? []).entries()) {
        readable.push(`## Message [${idx + 1}] - Role: \`${msg.role}\``, '```text', typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content, null, 2), '```', '')
      }
      writeFileSync(join(outputDir, '03_outgoing_request_readable.md'), readable.join('\n'), 'utf8')
    }

    writeFileSync(join(outputDir, '04_context_package.json'), JSON.stringify({
      taskType: contextPackage.taskType,
      estimatedInputTokens: contextPackage.estimatedInputTokens,
      items: contextPackage.items.map((it) => ({ sourceType: it.sourceType, title: it.title, role: it.role, estimatedTokens: it.estimatedTokens, contentChars: it.content?.length })),
      warnings: contextPackage.warnings
    }, null, 2), 'utf8')

    const rawOutput = deltas.map((d) => d.text).join('')
    writeFileSync(join(outputDir, '05_model_raw_output.md'), rawOutput, 'utf8')
    const parsed = parseCreationOutput(rawOutput)
    writeFileSync(join(outputDir, '06_final_message.json'), JSON.stringify({
      state: doneMessage.state,
      displayedContent: doneMessage.content,
      parsedPreview: {
        contentChars: parsed.content.length,
        summary: parsed.summary ?? null,
        plotOptions: parsed.plotOptions ?? null,
        comment: parsed.comment ?? null,
        warnings: parsed.warnings
      },
      ttftMs,
      chatDurationMs,
      deltaCount: deltas.length
    }, null, 2), 'utf8')

    writeFileSync(join(outputDir, '07_run_metrics.json'), JSON.stringify({
      timestamp: new Date().toISOString(),
      model: MODEL_NAME,
      connectionInput: CONNECTION_INPUT,
      modeB: {
        durationMs: conversionDurationMs,
        llmRequests: modeBLlmTraces.length,
        usage: preset.conversionReport?.usage,
        blocks: preset.blocks.length,
        enabledBlocks: preset.blocks.filter((b) => b.enabled).length,
        dispositionCount
      },
      chat: {
        state: doneMessage.state,
        ttftMs,
        chatDurationMs,
        rawOutputChars: rawOutput.length,
        tokenCount: doneMessage.tokenCount ?? null
      }
    }, null, 2), 'utf8')

    console.log(`[6/6] 最终消息 state=${doneMessage.state}, 显示内容 ${doneMessage.content?.length ?? 0} 字`)
    console.log(`      解析: 正文 ${parsed.content.length} 字, summary=${parsed.summary ? '有' : '无'}, options=${parsed.plotOptions?.length ?? 0}, comment=${parsed.comment ? '有' : '无'}`)
    console.log(`📁 审计目录: ${outputDir}`)

    expect(doneMessage.state).toBe('completed')
    expect(parsed.content.length).toBeGreaterThan(0)
  }, 900000)
})
