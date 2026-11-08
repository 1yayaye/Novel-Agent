import { createHash, randomUUID } from 'node:crypto'
import type { ZodType } from 'zod'
import {
  type ConnectionTestResult,
  type ListRemoteModelsInput,
  type ListRemoteModelsResult,
  type ModelConnectionSummary,
  type PromptSnapshot,
  type ReasoningEffort,
  type RemoteModelSummary,
  type TaskType
} from '../shared/project'
import { ConnectionStore, getFinalEndpointUrl, getModelsEndpointUrl, validateBaseUrl } from './connection-store'
import type { DiagnosticsService } from './diagnostics'
import type { ModelLogEntry, ModelLogError } from '../shared/contracts/system'
import type { PresetSampling } from '../shared/prompt-settings'
import { ProjectError } from './project-store'

const CONTENT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000
const EMBEDDING_REQUEST_TIMEOUT_MS = 60 * 1000
const STREAM_IDLE_TIMEOUT_MS = 60 * 1000
const ALLOWED_FINISH_REASONS = new Set(['stop', 'length', 'tool_calls'])

// finish_reason=length 意味着输出在 max_tokens 处被切断：结构化 JSON 和工具调用参数都会是半截。
// 这类截断不能靠下游的 JSON 修复兜底"静默成功"，必须在此拒绝（ADR-0008：强制工具选择只保证调用发生，不保证调用完整）。
function isTruncatedOutput(finishReason: string, options: ChatCompletionOptions): boolean {
  return finishReason === 'length' && (Boolean(options.responseFormat) || Boolean(options.tools?.length))
}

// tools/tool_choice 是 OpenAI 兼容请求体的 wire 格式字段；流式与非流式两条路径共用此装配逻辑。
function applyToolsToPayload(payload: Record<string, unknown>, options: ChatCompletionOptions): void {
  if (options.tools && options.tools.length > 0) {
    payload.tools = options.tools
    if (options.toolChoice !== undefined) {
      payload.tool_choice = options.toolChoice
    }
  }
}

// 模型日志的错误归一：ProjectError 自带 code，其余（网络错误、AbortError 等）统一归为 UNKNOWN_ERROR。
function modelLogError(error: unknown): ModelLogError {
  if (error instanceof ProjectError) return { code: error.code, message: error.message }
  return { code: 'UNKNOWN_ERROR', message: error instanceof Error ? error.message : String(error) }
}

/**
 * 直通路径的改写协作对象（构造期注入）：把网关构建的最终请求体送进酒馆运行时兼容层
 * 改写往返（wire 级挂点，docs/tavern-shim-interface.md §6）。结构签名与 TavernRuntime 一致，
 * 缺省（未注入）时请求原样出网，静态转换路径行为不变。
 */
export interface TavernRewriteCollaborator {
  rewriteWirePayload(payload: unknown): Promise<{ payload: unknown; warnings: string[] }>
  /**
   * MESSAGE_RECEIVED 闭环通知（票据 T5）：chat completion 响应正常完成后调用（非流式与
   * 流式两条路径一致），携带完整回复文本；TavernRuntime 据此追加楼层并推送兼容层页。
   * 缺省（未注入或协作对象未实现）时不产生任何行为。
   */
  notifyMessageReceived?(notification: { text: string }): void
}

interface RequestBudget {
  signal: AbortSignal
  timedOut(): boolean
  touch(): void
  dispose(): void
  timeoutMessage: string
}

function createRequestBudget(parent: AbortSignal | undefined, timeoutMs: number, timeoutMessage: string): RequestBudget {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const arm = () => {
    if (controller.signal.aborted) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('request timeout'))
    }, timeoutMs)
  }

  const onParentAbort = () => {
    if (timer !== undefined) clearTimeout(timer)
    controller.abort(parent?.reason)
  }

  if (parent?.aborted) {
    onParentAbort()
  } else {
    parent?.addEventListener('abort', onParentAbort, { once: true })
    arm()
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    touch: arm,
    timeoutMessage,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    }
  }
}

function isTimeoutSignal(signal: AbortSignal | undefined): boolean {
  const reason = signal?.reason as { name?: unknown } | undefined
  return reason?.name === 'TimeoutError'
}

async function readResponseTextWithActivity(response: Response, budget: RequestBudget): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw new ProjectError('MODEL_OUTPUT_INVALID', '响应缺少数据流')

  const decoder = new TextDecoder()
  let text = ''
  let bodyComplete = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        bodyComplete = true
        break
      }
      budget.touch()
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    if (!bodyComplete) {
      try { await reader.cancel() } catch {}
    }
    try { reader.releaseLock() } catch {}
  }
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ToolFunctionDefinition {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  strict?: boolean
}

export interface ToolDefinition {
  type: 'function'
  function: ToolFunctionDefinition
}

export type ToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } }

export interface ToolCall {
  id?: string
  index?: number
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface ChatStreamChunk {
  text: string
  done: boolean
  usage?: TokenUsage
  toolCalls?: ToolCall[]
}

export interface ChatCompletionOptions {
  connectionId: string
  taskType?: TaskType
  priority?: 'high' | 'low'
  messages: ChatMessage[]
  temperature?: number
  maxTokens?: number
  reasoningEffort?: ReasoningEffort
  requestBudget?: PromptSnapshot['budget']
  responseFormat?: {
    type: 'json_schema'
    json_schema: {
      name: string
      strict?: boolean
      schema: Record<string, unknown>
    }
  }
  tools?: ToolDefinition[]
  toolChoice?: ToolChoice
  signal?: AbortSignal
  isContentRequest?: boolean
  taskId?: string
}

export interface StructuredJsonOptions<T> {
  connectionId: string
  taskType?: TaskType
  priority?: 'high' | 'low'
  messages: ChatMessage[]
  jsonSchema: Record<string, unknown>
  zodSchema: ZodType<T>
  schemaName?: string
  temperature?: number
  maxTokens?: number
  reasoningEffort?: ReasoningEffort
  requestBudget?: PromptSnapshot['budget']
  signal?: AbortSignal
  isContentRequest?: boolean
  taskId?: string
}

export interface EmbeddingOptions {
  connectionId: string
  texts: string[]
  signal?: AbortSignal
  isContentRequest?: boolean
  priority?: 'high' | 'low'
  taskId?: string
}

export interface EmbeddingResult {
  embeddings: number[][]
  dimensions: number
  usage?: TokenUsage
}

interface QueuedTask<T> {
  id: string
  priority: 'high' | 'low'
  execute: () => Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
  started: boolean
  holdSlot?: boolean
}

class ConnectionQueue {
  private active = false
  private highQueue: Array<QueuedTask<unknown>> = []
  private lowQueue: Array<QueuedTask<unknown>> = []

  enqueue<T>(priority: 'high' | 'low', execute: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.acquire(priority, signal).then(async (release) => {
      try {
        return await execute()
      } finally {
        release()
      }
    })
  }

  acquire(priority: 'high' | 'low', signal?: AbortSignal): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      let task!: QueuedTask<() => void>
      const queue = priority === 'high' ? this.highQueue : this.lowQueue
      const cleanup = () => signal?.removeEventListener('abort', cancel)
      const cancel = () => {
        if (task.started) return
        const index = queue.indexOf(task as unknown as QueuedTask<unknown>)
        if (index === -1) return
        queue.splice(index, 1)
        cleanup()
        reject(new ProjectError('TASK_CANCELLED', '任务已由作者取消'))
      }

      if (signal?.aborted) {
        reject(new ProjectError('TASK_CANCELLED', '任务已由作者取消'))
        return
      }

      task = {
        id: randomUUID(),
        priority,
        execute: async () => {
          task.started = true
          cleanup()
          let released = false
          return () => {
            if (released) return
            released = true
            this.release()
          }
        },
        resolve: (release) => {
          cleanup()
          resolve(release)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
        started: false,
        holdSlot: true
      }

      signal?.addEventListener('abort', cancel, { once: true })
      queue.push(task as unknown as QueuedTask<unknown>)
      this.processNext()
    })
  }

  private processNext(): void {
    if (this.active) return

    const task = this.highQueue.shift() || this.lowQueue.shift()
    if (!task) return

    this.active = true
    task.execute()
      .then((res) => {
        task.resolve(res)
      })
      .catch((err) => {
        task.reject(err)
      })
      .finally(() => {
        if (!task.holdSlot) this.release()
      })
  }

  private release(): void {
    this.active = false
    this.processNext()
  }
}

export class ModelGateway {
  private readonly queues = new Map<string, ConnectionQueue>()

  constructor(
    private readonly connectionStore: ConnectionStore,
    private readonly diagnostics?: DiagnosticsService,
    private readonly rewriteCollaborator?: TavernRewriteCollaborator,
    /** 活跃预设采样提供者（票据 T5 采样参数直通）：返回静态导入读出的预设采样字段。 */
    private readonly presetSampling?: () => PresetSampling | null
  ) {}

  /**
   * 采样字段唯一解析点（两条请求路径与预算断言共用）：显式调用参数 > 活跃预设采样 >
   * 连接默认。预设 reasoning_effort 的 'auto' 与 ST getReasoningEffort 语义一致地省略
   * （openai.js:2577 起：auto 交还 provider 默认）。max_tokens 参与输入预算计算，
   * 必须在 assertRequestAllowed 之前定值。
   */
  private resolveSamplingFields(
    options: Pick<ChatCompletionOptions, 'temperature' | 'maxTokens' | 'reasoningEffort'>,
    connection: ModelConnectionSummary
  ): { temperature?: number; topP?: number; reasoningEffort?: string; maxTokens: number } {
    const sampling = this.presetSampling?.() ?? null
    const temperature = options.temperature ?? sampling?.temperature
    const topP = sampling?.top_p
    const rawEffort = options.reasoningEffort ?? sampling?.reasoning_effort ?? connection.reasoningEffort
    const reasoningEffort = rawEffort === 'auto' ? undefined : (rawEffort ?? undefined)
    const maxTokens = options.maxTokens ?? sampling?.max_tokens ?? connection.maxOutputTokens
    return { temperature, topP, reasoningEffort, maxTokens }
  }

  /** 解析结果按 wire 字段名落到请求体（capability 缺失的 temperature 不发送）。 */
  private applySamplingFields(payload: Record<string, unknown>, connection: ModelConnectionSummary, resolved: ReturnType<ModelGateway['resolveSamplingFields']>): void {
    if (resolved.temperature !== undefined && connection.capabilities.temperature) {
      payload.temperature = resolved.temperature
    }
    if (resolved.topP !== undefined) {
      payload.top_p = resolved.topP
    }
    if (resolved.reasoningEffort) {
      payload.reasoning_effort = resolved.reasoningEffort
    }
    payload.max_tokens = resolved.maxTokens
  }

  /**
   * wire 级挂点（两条请求路径共用）：请求体送兼容层改写往返，改写后的对象继续出网；
   * 告警（如脚本超时照发）写入模型通信日志条目与诊断 events.log。
   */
  private async applyTavernRewrite(payload: Record<string, unknown>): Promise<{ payload: Record<string, unknown>; warnings: string[] }> {
    if (!this.rewriteCollaborator) return { payload, warnings: [] }
    const { payload: rewritten, warnings } = await this.rewriteCollaborator.rewriteWirePayload(payload)
    if (warnings.length) {
      this.diagnostics?.logWarning('tavern-rewrite', warnings.join('; '))
    }
    return { payload: (rewritten ?? payload) as Record<string, unknown>, warnings }
  }

  private getQueue(connectionId: string): ConnectionQueue {
    let queue = this.queues.get(connectionId)
    if (!queue) {
      queue = new ConnectionQueue()
      this.queues.set(connectionId, queue)
    }
    return queue
  }

  async testConnection(input: { connectionId?: string; draft?: { baseUrl: string; model: string; apiKey?: string; customHeaders?: Record<string, string>; isLocalService?: boolean } }): Promise<ConnectionTestResult> {
    let baseUrl: string
    let model: string
    let apiKey: string | undefined
    let customHeaders: Record<string, string> | undefined
    let isLocalService = false

    if (input.connectionId) {
      const { connection, secret } = this.connectionStore.getInternal(input.connectionId)
      baseUrl = connection.baseUrl
      model = connection.model
      apiKey = secret.apiKey
      customHeaders = secret.customHeaders
      isLocalService = connection.isLocalService
    } else if (input.draft) {
      baseUrl = input.draft.baseUrl
      model = input.draft.model
      apiKey = input.draft.apiKey
      customHeaders = input.draft.customHeaders
      isLocalService = input.draft.isLocalService ?? false
    } else {
      throw new ProjectError('VALIDATION_ERROR', '缺少连接信息')
    }

    const startTime = Date.now()
    const { url } = getFinalEndpointUrl(baseUrl, 'chat')

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(customHeaders || {})
    }
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`
    }

    const payload = {
      model,
      messages: [{ role: 'user', content: 'Ping' }],
      max_tokens: 2
    }

    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 15000)
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      }).finally(() => clearTimeout(timeoutId))

      const latencyMs = Date.now() - startTime

      if (!response.ok) {
        let errDetail = ''
        try {
          const errBody = await response.text()
          errDetail = errBody.slice(0, 300)
        } catch {}
        if (response.status === 401 || response.status === 403) {
          throw new ProjectError('AUTH_FAILED', `认证失败 (HTTP ${response.status})：${errDetail || '请检查 API Key'}`)
        }
        throw new ProjectError('CONNECTION_FAILED', `连接测试失败 (HTTP ${response.status})：${errDetail || response.statusText}`)
      }

      return {
        success: true,
        latencyMs,
        message: '连接正常'
      }
    } catch (error) {
      if (error instanceof ProjectError) throw error
      const isAbort = error instanceof Error && error.name === 'AbortError'
      throw new ProjectError('CONNECTION_FAILED', isAbort ? '连接超时（15秒未响应）' : `连接失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async listModels(input: ListRemoteModelsInput): Promise<ListRemoteModelsResult> {
    let baseUrl: string
    let apiKey: string | undefined
    let customHeaders: Record<string, string> | undefined
    let isLocalService = false

    if (input.connectionId) {
      const { connection, secret } = this.connectionStore.getInternal(input.connectionId)
      baseUrl = input.draft?.baseUrl || connection.baseUrl
      apiKey = input.draft?.apiKey || secret.apiKey
      customHeaders = input.draft?.customHeaders || secret.customHeaders
      isLocalService = input.draft?.isLocalService ?? connection.isLocalService
    } else if (input.draft) {
      baseUrl = input.draft.baseUrl
      apiKey = input.draft.apiKey
      customHeaders = input.draft.customHeaders
      isLocalService = input.draft.isLocalService ?? false
    } else {
      throw new ProjectError('VALIDATION_ERROR', '缺少连接信息')
    }

    validateBaseUrl(baseUrl, isLocalService)

    const { url } = getModelsEndpointUrl(baseUrl)

    const headers: Record<string, string> = {
      'Accept': 'application/json',
      ...(customHeaders || {})
    }
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`
    }

    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 15000)
      let response = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal
      }).finally(() => clearTimeout(timeoutId))

      if (response.status === 404 && !baseUrl.includes('/v1')) {
        const fallbackUrl = baseUrl.replace(/\/+$/, '') + '/v1/models'
        try {
          const fallbackController = new AbortController()
          const fbTimeoutId = setTimeout(() => fallbackController.abort(), 15000)
          const fallbackResponse = await fetch(fallbackUrl, {
            method: 'GET',
            headers,
            signal: fallbackController.signal
          }).finally(() => clearTimeout(fbTimeoutId))
          if (fallbackResponse.ok) {
            response = fallbackResponse
          }
        } catch {
          // ignore fallback failure
        }
      }

      if (!response.ok) {
        let errDetail = ''
        try {
          const errBody = await response.text()
          errDetail = errBody.slice(0, 300)
        } catch {}
        if (response.status === 401 || response.status === 403) {
          throw new ProjectError('AUTH_FAILED', `认证失败 (HTTP ${response.status})：${errDetail || '请检查 API Key'}`)
        }
        if (response.status === 404) {
          throw new ProjectError('CONNECTION_FAILED', `端点未找到 (HTTP 404)：目标服务未提供 /models 列表接口`)
        }
        throw new ProjectError('CONNECTION_FAILED', `获取模型列表失败 (HTTP ${response.status})：${errDetail || response.statusText}`)
      }

      const body = await response.json() as unknown
      const rawList: unknown[] = []

      if (Array.isArray(body)) {
        rawList.push(...body)
      } else if (body && typeof body === 'object') {
        const obj = body as Record<string, unknown>
        if (Array.isArray(obj.data)) {
          rawList.push(...obj.data)
        } else if (Array.isArray(obj.models)) {
          rawList.push(...obj.models)
        }
      }

      const models: RemoteModelSummary[] = []
      const seenIds = new Set<string>()

      for (const item of rawList) {
        if (typeof item === 'string' && item.trim()) {
          const id = item.trim()
          if (!seenIds.has(id)) {
            seenIds.add(id)
            models.push({ id })
          }
        } else if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>
          const id = typeof record.id === 'string'
            ? record.id.trim()
            : typeof record.name === 'string'
            ? record.name.trim()
            : typeof record.model === 'string'
            ? record.model.trim()
            : ''
          if (id && !seenIds.has(id)) {
            seenIds.add(id)
            models.push({
              id,
              name: typeof record.name === 'string' ? record.name : undefined,
              ownedBy: typeof record.owned_by === 'string' ? record.owned_by : typeof record.ownedBy === 'string' ? record.ownedBy : undefined
            })
          }
        }
      }

      models.sort((a, b) => a.id.localeCompare(b.id))

      return { models }
    } catch (error) {
      if (error instanceof ProjectError) throw error
      const isAbort = error instanceof Error && error.name === 'AbortError'
      throw new ProjectError('CONNECTION_FAILED', isAbort ? '请求超时（15秒未响应）' : `获取模型列表失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }


  async chatCompletion(options: ChatCompletionOptions): Promise<{ text: string; usage?: TokenUsage; toolCalls?: ToolCall[] }> {
    const { connectionId, priority = 'high', isContentRequest = true } = options

    if (isContentRequest) {
      this.connectionStore.assertContentTargetConfirmed(connectionId)
    }

    const { connection, secret } = this.connectionStore.getInternal(connectionId)
    const queue = this.getQueue(connectionId)
    const budget = createRequestBudget(options.signal, CONTENT_REQUEST_TIMEOUT_MS, '模型请求超过10分钟截止时间')
    const requestOptions = { ...options, signal: budget.signal }

    return queue.enqueue(priority, async () => {
      return this.executeNonStreamingRequestWithRetry(connection, secret, requestOptions)
    }, budget.signal).catch((error) => {
      throw this.normalizeRequestError(error, budget, options.signal)
    }).finally(() => budget.dispose())
  }

  async *chatCompletionStream(options: ChatCompletionOptions): AsyncIterable<ChatStreamChunk> {
    const { connectionId, priority = 'high', isContentRequest = true } = options

    if (isContentRequest) {
      this.connectionStore.assertContentTargetConfirmed(connectionId)
    }

    const { connection, secret } = this.connectionStore.getInternal(connectionId)
    const queue = this.getQueue(connectionId)
    const budget = createRequestBudget(options.signal, CONTENT_REQUEST_TIMEOUT_MS, '模型请求超过10分钟截止时间')
    let release: (() => void) | undefined

    try {
      release = await queue.acquire(priority, budget.signal)
      const streamProducer = await this.executeStreamingRequestWithRetry(connection, secret, {
        ...options,
        signal: budget.signal
      })

      let hasYieldedAnyContent = false
      let finalUsage: TokenUsage | undefined

      for await (const chunk of streamProducer) {
        if (chunk.text || (chunk.toolCalls && chunk.toolCalls.length > 0)) {
          hasYieldedAnyContent = true
        }
        if (chunk.usage) {
          finalUsage = chunk.usage
        }
        yield chunk
      }

      if (!hasYieldedAnyContent) {
        throw new ProjectError('MODEL_OUTPUT_INVALID', '模型返回空输出')
      }
    } catch (error) {
      throw this.normalizeRequestError(error, budget, options.signal)
    } finally {
      release?.()
      budget.dispose()
    }
  }

  async generateStructuredJson<T>(options: StructuredJsonOptions<T>): Promise<{ data: T; usage?: TokenUsage; rawOutput: string }> {
    const { connectionId, priority = 'high', isContentRequest = true, zodSchema, jsonSchema } = options

    if (isContentRequest) {
      this.connectionStore.assertContentTargetConfirmed(connectionId)
    }

    const { connection, secret } = this.connectionStore.getInternal(connectionId)
    const queue = this.getQueue(connectionId)
    const budget = createRequestBudget(options.signal, CONTENT_REQUEST_TIMEOUT_MS, '模型请求超过10分钟截止时间')
    const requestOptions = { ...options, signal: budget.signal }

    return queue.enqueue(priority, async () => {
      // 1. Initial Attempt
      let rawOutput = ''
      let usage: TokenUsage | undefined

      try {
        const result = await this.executeNonStreamingRequestWithRetry(connection, secret, {
          ...requestOptions,
          messages: connection.capabilities.jsonSchema ? options.messages : [
            ...options.messages,
            { role: 'system', content: `输出必须符合以下 JSON Schema，仅返回 JSON：\n${JSON.stringify(jsonSchema)}` }
          ],
          responseFormat: connection.capabilities.jsonSchema
            ? {
                type: 'json_schema',
                json_schema: {
                  name: options.schemaName || 'response_data',
                  strict: true,
                  schema: jsonSchema
                }
              }
            : undefined
        })
        rawOutput = result.text
        usage = result.usage
      } catch (err) {
        if (err instanceof ProjectError) throw err
        throw new ProjectError('CONNECTION_FAILED', `模型调用失败：${err instanceof Error ? err.message : String(err)}`)
      }

      // 2. Parse & Validate
      const firstParseResult = this.parseAndValidate(rawOutput, zodSchema)
      if (firstParseResult.success) {
        return { data: firstParseResult.data, usage, rawOutput }
      }

      // 3. One Minimal Repair Request (SPEC 10.4)
      const repairMessages: ChatMessage[] = [
        {
          role: 'system',
          content: 'You are a JSON repair tool. Repair the provided invalid JSON to strictly adhere to the requested schema. Output ONLY valid JSON, with no explanation and no markdown code fences.'
        },
        {
          role: 'user',
          content: `Schema:\n${JSON.stringify(jsonSchema, null, 2)}\n\nValidation Error:\n${firstParseResult.error}\n\nInvalid Output:\n${rawOutput}`
        }
      ]

      let repairedOutput = ''
      try {
        const repairResult = await this.executeNonStreamingRequestWithRetry(connection, secret, {
          ...requestOptions,
          messages: repairMessages,
          responseFormat: connection.capabilities.jsonSchema
            ? {
                type: 'json_schema',
                json_schema: {
                  name: 'repaired_response',
                  strict: true,
                  schema: jsonSchema
                }
              }
            : undefined
        })
        repairedOutput = repairResult.text
        if (repairResult.usage && usage) {
          usage = {
            promptTokens: usage.promptTokens + repairResult.usage.promptTokens,
            completionTokens: usage.completionTokens + repairResult.usage.completionTokens,
            totalTokens: usage.totalTokens + repairResult.usage.totalTokens
          }
        }
      } catch (error) {
        if (error instanceof ProjectError) throw error
        throw new ProjectError('MODEL_OUTPUT_INVALID', `结构化输出解析失败：${firstParseResult.error}`)
      }

      const secondParseResult = this.parseAndValidate(repairedOutput, zodSchema)
      if (secondParseResult.success) {
        return { data: secondParseResult.data, usage, rawOutput: repairedOutput }
      }

      throw new ProjectError('MODEL_OUTPUT_INVALID', `结构化输出修复后仍不符合规范：${secondParseResult.error}`)
    }, budget.signal).catch((error) => {
      throw this.normalizeRequestError(error, budget, options.signal)
    }).finally(() => budget.dispose())
  }

  async createEmbeddings(options: EmbeddingOptions): Promise<EmbeddingResult> {
    const { connectionId, priority = 'low', isContentRequest = true, texts } = options
    if (texts.length === 0) {
      return { embeddings: [], dimensions: 0 }
    }

    if (isContentRequest) {
      this.connectionStore.assertContentTargetConfirmed(connectionId)
    }

    const { connection, secret } = this.connectionStore.getInternal(connectionId)
    const queue = this.getQueue(connectionId)
    const budget = createRequestBudget(options.signal, EMBEDDING_REQUEST_TIMEOUT_MS, 'Embedding 请求超过60秒截止时间')
    const requestOptions = { ...options, signal: budget.signal }

    return queue.enqueue(priority, async () => {
      let attempts = 0
      const maxRetries = 2
      const startTime = Date.now()

      while (attempts <= maxRetries) {
        if (requestOptions.signal?.aborted) {
          throw new ProjectError('TASK_CANCELLED', '任务已由作者取消')
        }

        try {
          const { url } = getFinalEndpointUrl(connection.baseUrl, 'embeddings')
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...(secret.customHeaders || {})
          }
          if (secret.apiKey) {
            headers['Authorization'] = `Bearer ${secret.apiKey}`
          }

          const payload = {
            model: connection.model,
            input: texts
          }

          const response = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: requestOptions.signal,
            redirect: 'error'
          })

          if (!response.ok) {
            const errText = await response.text().catch(() => '')
            if (response.status === 401 || response.status === 403) {
              throw new ProjectError('AUTH_FAILED', `认证失败 (HTTP ${response.status})：${errText.slice(0, 200)}`)
            }
            if (response.status === 429) {
              const err = new ProjectError('RATE_LIMITED', `服务限流 (HTTP 429)：${errText.slice(0, 200)}`)
              ;(err as unknown as { response: Response }).response = response
              throw err
            }
            if (response.status >= 500) {
              throw new ProjectError('CONNECTION_FAILED', `服务端错误 (HTTP ${response.status})：${errText.slice(0, 200)}`)
            }
            throw new ProjectError('CONNECTION_FAILED', `请求失败 (HTTP ${response.status})：${errText.slice(0, 200)}`)
          }

          const json = await response.json() as {
            data?: Array<{ embedding: number[]; index?: number }>
            usage?: { prompt_tokens?: number; total_tokens?: number }
          }

          if (!json.data || !Array.isArray(json.data) || json.data.length !== texts.length) {
            throw new ProjectError('MODEL_OUTPUT_INVALID', 'Embedding 响应数据缺失或数量与输入不一致')
          }

          const sorted = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
          const embeddings = sorted.map((d) => d.embedding)

          if (embeddings.length === 0 || !embeddings[0] || embeddings[0].length === 0) {
            throw new ProjectError('MODEL_OUTPUT_INVALID', 'Embedding 向量数据为空')
          }

          const dimensions = embeddings[0].length
          for (let i = 1; i < embeddings.length; i++) {
            if (embeddings[i].length !== dimensions) {
              throw new ProjectError('MODEL_OUTPUT_INVALID', `Embedding 批次维度不一致: index 0 维度为 ${dimensions}，index ${i} 维度为 ${embeddings[i].length}`)
            }
          }

          const usage: TokenUsage | undefined = json.usage
            ? {
                promptTokens: json.usage.prompt_tokens ?? 0,
                completionTokens: 0,
                totalTokens: json.usage.total_tokens ?? (json.usage.prompt_tokens ?? 0)
              }
            : undefined

          const durationMs = Date.now() - startTime
          this.diagnostics?.logTaskEvent({
            taskId: options.taskId,
            taskType: 'knowledge',
            durationMs,
            statusCode: response.status,
            retryCount: attempts,
            inputTokens: usage?.promptTokens
          })

          const fingerprint = createHash('sha256').update(`${connection.baseUrl}:${connection.model}`).digest('hex').slice(0, 24)
          this.connectionStore.updateEmbeddingMetadata(connectionId, dimensions, fingerprint)

          return { embeddings, dimensions, usage }
        } catch (error) {
          if (requestOptions.signal?.aborted) {
            throw new ProjectError('TASK_CANCELLED', '任务已由作者取消')
          }
          if (error instanceof ProjectError) {
            if (error.code === 'AUTH_FAILED' || error.code === 'TASK_CANCELLED' || error.code === 'CONTENT_TARGET_CONFIRMATION_REQUIRED') {
              throw error
            }
          }

          attempts++
          if (attempts > maxRetries) {
            const durationMs = Date.now() - startTime
            this.diagnostics?.logTaskEvent({
              taskId: options.taskId,
              taskType: 'knowledge',
              durationMs,
              retryCount: attempts - 1,
              error: error instanceof ProjectError ? error.code : 'UNKNOWN_ERROR'
            })
            if (error instanceof ProjectError) throw error
            throw new ProjectError('CONNECTION_FAILED', `Embedding 请求重试失败（共 ${attempts} 次）：${error instanceof Error ? error.message : String(error)}`)
          }

          const retryAfterMs = this.calculateRetryDelay(attempts, error)
          await this.sleep(retryAfterMs, requestOptions.signal)
        }
      }

      throw new ProjectError('CONNECTION_FAILED', 'Embedding 请求失败')
    }, budget.signal).catch((error) => {
      throw this.normalizeRequestError(error, budget, options.signal)
    }).finally(() => budget.dispose())
  }

  private normalizeRequestError(error: unknown, budget: RequestBudget, parent?: AbortSignal): unknown {
    if (budget.timedOut() || isTimeoutSignal(parent)) {
      return new ProjectError('CONNECTION_FAILED', budget.timeoutMessage)
    }
    if (parent?.aborted) {
      return new ProjectError('TASK_CANCELLED', '任务已由作者取消')
    }
    return error
  }

  private parseAndValidate<T>(rawText: string, schema: ZodType<T>): { success: true; data: T } | { success: false; error: string } {
    let cleanText = rawText.trim()
    // Strip markdown fences if present
    if (cleanText.startsWith('```json')) {
      cleanText = cleanText.slice(7)
    } else if (cleanText.startsWith('```')) {
      cleanText = cleanText.slice(3)
    }
    if (cleanText.endsWith('```')) {
      cleanText = cleanText.slice(0, -3)
    }
    cleanText = cleanText.trim()

    let jsonParsed: unknown
    try {
      jsonParsed = JSON.parse(cleanText)
    } catch (err) {
      return { success: false, error: `JSON 语法错误: ${err instanceof Error ? err.message : String(err)}` }
    }

    const zodResult = schema.safeParse(jsonParsed)
    if (!zodResult.success) {
      return { success: false, error: zodResult.error.message }
    }

    return { success: true, data: zodResult.data }
  }

  private async executeStreamingRequestWithRetry(
    connection: ModelConnectionSummary,
    secret: { apiKey?: string; customHeaders?: Record<string, string> },
    options: ChatCompletionOptions
  ): Promise<AsyncIterable<ChatStreamChunk>> {
    let attempts = 0
    const maxRetries = 2
    const startTime = Date.now()

    while (attempts <= maxRetries) {
      if (options.signal?.aborted) {
        throw new ProjectError('TASK_CANCELLED', '任务已由作者取消')
      }

      try {
        return await this.performStreamingFetch(connection, secret, options, attempts)
      } catch (error) {
        if (options.signal?.aborted) {
          throw new ProjectError('TASK_CANCELLED', '任务已由作者取消')
        }
        if (error instanceof ProjectError) {
          if (error.code === 'AUTH_FAILED' || error.code === 'MODEL_CONTEXT_EXCEEDED' || error.code === 'VERSION_CONFLICT' || error.code === 'CONNECTION_NOT_FOUND' || error.code === 'VALIDATION_ERROR' || error.code === 'TASK_CANCELLED' || error.code === 'CONTENT_TARGET_CONFIRMATION_REQUIRED') {
            throw error
          }
        }

        attempts++
        if (attempts > maxRetries) {
          const durationMs = Date.now() - startTime
          this.diagnostics?.logTaskEvent({
            taskId: options.taskId,
            taskType: options.taskType || 'chat',
            durationMs,
            retryCount: attempts - 1,
            error: error instanceof ProjectError ? error.code : 'UNKNOWN_ERROR'
          })
          if (error instanceof ProjectError) throw error
          throw new ProjectError('CONNECTION_FAILED', `模型请求重试失败（共 ${attempts} 次）：${error instanceof Error ? error.message : String(error)}`)
        }

        const retryAfterMs = this.calculateRetryDelay(attempts, error)
        await this.sleep(retryAfterMs, options.signal)
      }
    }

    throw new ProjectError('CONNECTION_FAILED', '模型连接失败')
  }

  private assertRequestAllowed(connection: ModelConnectionSummary, options: ChatCompletionOptions, maxTokens: number): void {
    if (!options.requestBudget) return
    const { connectionId } = options.requestBudget
    if (connectionId !== options.connectionId || connectionId !== connection.id) {
      throw new ProjectError('VALIDATION_ERROR', '冻结请求预算与模型连接不一致')
    }
    const { contextWindow, safetyMarginRatio, tokenEstimationRatio } = options.requestBudget
    const inputLimit = contextWindow - maxTokens - Math.floor(contextWindow * safetyMarginRatio)
    const schemaText = options.responseFormat ? JSON.stringify(options.responseFormat.json_schema.schema) : ''
    const toolsText = options.tools ? JSON.stringify(options.tools) : ''
    const estimated = options.messages.reduce((total, message) => total + 4 + Math.ceil(message.content.length * tokenEstimationRatio), 2)
      + Math.ceil(schemaText.length * tokenEstimationRatio)
      + Math.ceil(toolsText.length * tokenEstimationRatio)
    if (estimated > inputLimit) throw new ProjectError('MODEL_CONTEXT_EXCEEDED', '完整请求（含结构约束）超过冻结输入预算，请缩小任务范围')
  }

  private async executeNonStreamingRequestWithRetry(
    connection: ModelConnectionSummary,
    secret: { apiKey?: string; customHeaders?: Record<string, string> },
    options: ChatCompletionOptions
  ): Promise<{ text: string; usage?: TokenUsage; toolCalls?: ToolCall[] }> {
    let attempts = 0
    const maxRetries = 2
    const startTime = Date.now()
    // 采样字段在预算断言前一次定值（预设 max_tokens 参与输入预算计算）
    const samplingFields = this.resolveSamplingFields(options, connection)

    while (attempts <= maxRetries) {
      if (options.signal?.aborted) {
        throw new ProjectError('TASK_CANCELLED', '任务已由作者取消')
      }

      let modelLogEntry: ModelLogEntry | undefined
      let httpStatus: number | null = null
      try {
        this.assertRequestAllowed(connection, options, samplingFields.maxTokens)
        const { url } = getFinalEndpointUrl(connection.baseUrl, 'chat')
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          ...(secret.customHeaders || {})
        }
        if (secret.apiKey) {
          headers['Authorization'] = `Bearer ${secret.apiKey}`
        }

        const payload: Record<string, unknown> = {
          model: connection.model,
          messages: options.messages,
          stream: false
        }
        this.applySamplingFields(payload, connection, samplingFields)
        if (options.responseFormat) {
          payload.response_format = options.responseFormat
        }
        applyToolsToPayload(payload, options)
        const { payload: finalPayload, warnings: rewriteWarnings } = await this.applyTavernRewrite(payload)

        modelLogEntry = this.diagnostics?.recordModelRequest({
          connection: { id: connection.id, name: connection.name, model: connection.model },
          url,
          taskType: options.taskType,
          taskId: options.taskId,
          attempt: attempts,
          transport: 'non_stream',
          requestPayload: finalPayload,
          warnings: rewriteWarnings
        })

        const activityBudget = createRequestBudget(options.signal, STREAM_IDLE_TIMEOUT_MS, '结构化模型请求超过60秒无数据')
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(finalPayload),
            signal: activityBudget.signal,
            redirect: 'error'
          })
          httpStatus = response.status

          if (!response.ok) {
            const errText = await readResponseTextWithActivity(response, activityBudget).catch(() => '')
            if (activityBudget.timedOut()) {
              throw new ProjectError('CONNECTION_FAILED', activityBudget.timeoutMessage)
            }
            if (response.status === 401 || response.status === 403) {
              throw new ProjectError('AUTH_FAILED', `认证失败 (HTTP ${response.status})：${errText.slice(0, 200)}`)
            }
            if (response.status === 400 && (errText.includes('context_length') || errText.includes('maximum context length') || errText.includes('token count'))) {
              throw new ProjectError('MODEL_CONTEXT_EXCEEDED', `模型上下文超限：${errText.slice(0, 200)}`)
            }
            if (response.status === 429) {
              const err = new ProjectError('RATE_LIMITED', `服务限流 (HTTP 429)：${errText.slice(0, 200)}`)
              ;(err as unknown as { response: Response }).response = response
              throw err
            }
            if (response.status >= 500) {
              throw new ProjectError('CONNECTION_FAILED', `服务端错误 (HTTP ${response.status})：${errText.slice(0, 200)}`)
            }
            throw new ProjectError('CONNECTION_FAILED', `请求失败 (HTTP ${response.status})：${errText.slice(0, 200)}`)
          }

          const responseText = await readResponseTextWithActivity(response, activityBudget)
          const json = JSON.parse(responseText) as {
            choices?: Array<{ message?: { content?: string; tool_calls?: any[] }; finish_reason?: string | null }>
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
          }

          const text = json.choices?.[0]?.message?.content || ''
          const finishReason = json.choices?.[0]?.finish_reason
          if (finishReason && (!ALLOWED_FINISH_REASONS.has(finishReason) || isTruncatedOutput(finishReason, options))) {
            throw new ProjectError('MODEL_OUTPUT_INVALID', `模型输出未正常结束（finish_reason: ${finishReason}）`)
          }
          const rawToolCalls = json.choices?.[0]?.message?.tool_calls
          const toolCalls: ToolCall[] | undefined = Array.isArray(rawToolCalls) && rawToolCalls.length > 0
            ? rawToolCalls.map((tc: any, idx: number) => ({
                id: tc.id,
                index: typeof tc.index === 'number' ? tc.index : idx,
                type: 'function',
                function: {
                  name: tc.function?.name || '',
                  arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {})
                }
              }))
            : undefined

          const usage: TokenUsage | undefined = json.usage
            ? {
                promptTokens: json.usage.prompt_tokens ?? 0,
                completionTokens: json.usage.completion_tokens ?? 0,
                totalTokens: json.usage.total_tokens ?? 0
              }
            : undefined

          const durationMs = Date.now() - startTime
          this.diagnostics?.logTaskEvent({
            taskId: options.taskId,
            taskType: options.taskType || 'structured_json',
            durationMs,
            statusCode: response.status,
            retryCount: attempts,
            inputTokens: usage?.promptTokens,
            outputTokens: usage?.completionTokens
          })

          if (modelLogEntry) {
            this.diagnostics?.recordModelResponse(modelLogEntry.id, {
              httpStatus: response.status,
              finishReason: finishReason ?? null,
              text,
              toolCalls: toolCalls
                ? toolCalls.map((tc, i) => ({ index: tc.index ?? i, name: tc.function.name, arguments: tc.function.arguments }))
                : null,
              usage: usage ?? null,
              durationMs
            })
          }

          // MESSAGE_RECEIVED 闭环：正常完成的回复文本交酒馆运行时追加楼层
          this.rewriteCollaborator?.notifyMessageReceived?.({ text })
          return { text, usage, toolCalls }
        } catch (error) {
          if (activityBudget.timedOut()) {
            throw new ProjectError('CONNECTION_FAILED', activityBudget.timeoutMessage)
          }
          throw error
        } finally {
          activityBudget.dispose()
        }
      } catch (error) {
        if (modelLogEntry) {
          this.diagnostics?.recordModelResponse(modelLogEntry.id, {
            httpStatus,
            error: modelLogError(error)
          })
        }
        if (options.signal?.aborted) {
          throw new ProjectError('TASK_CANCELLED', '任务已由作者取消')
        }
        if (error instanceof ProjectError) {
          if (error.code === 'AUTH_FAILED' || error.code === 'MODEL_CONTEXT_EXCEEDED' || error.code === 'VERSION_CONFLICT' || error.code === 'CONNECTION_NOT_FOUND' || error.code === 'VALIDATION_ERROR' || error.code === 'TASK_CANCELLED') {
            throw error
          }
        }

        attempts++
        if (attempts > maxRetries) {
          const durationMs = Date.now() - startTime
          this.diagnostics?.logTaskEvent({
            taskId: options.taskId,
            taskType: options.taskType || 'structured_json',
            durationMs,
            retryCount: attempts - 1,
            error: error instanceof ProjectError ? error.code : 'UNKNOWN_ERROR'
          })
          if (error instanceof ProjectError) throw error
          throw new ProjectError('CONNECTION_FAILED', `模型请求重试失败（共 ${attempts} 次）：${error instanceof Error ? error.message : String(error)}`)
        }

        const retryAfterMs = this.calculateRetryDelay(attempts, error)
        await this.sleep(retryAfterMs, options.signal)
      }
    }

    throw new ProjectError('CONNECTION_FAILED', '模型连接失败')
  }

  private async performStreamingFetch(
    connection: ModelConnectionSummary,
    secret: { apiKey?: string; customHeaders?: Record<string, string> },
    options: ChatCompletionOptions,
    attempt: number
  ): Promise<AsyncIterable<ChatStreamChunk>> {
    const samplingFields = this.resolveSamplingFields(options, connection)
    this.assertRequestAllowed(connection, options, samplingFields.maxTokens)
    // sseGenerator 是普通函数声明（this 非箭头绑定），协作对象经局部量捕获传入
    const rewriteCollaborator = this.rewriteCollaborator
    const { url } = getFinalEndpointUrl(connection.baseUrl, 'chat')
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(secret.customHeaders || {})
    }
    if (secret.apiKey) {
      headers['Authorization'] = `Bearer ${secret.apiKey}`
    }

    const payload: Record<string, unknown> = {
      model: connection.model,
      messages: options.messages,
      stream: true
    }
    if (connection.capabilities.usage) {
      payload.stream_options = { include_usage: true }
    }
    this.applySamplingFields(payload, connection, samplingFields)
    if (options.responseFormat) {
      payload.response_format = options.responseFormat
    }
    applyToolsToPayload(payload, options)
    const { payload: finalPayload, warnings: rewriteWarnings } = await this.applyTavernRewrite(payload)

    const modelLogEntry = this.diagnostics?.recordModelRequest({
      connection: { id: connection.id, name: connection.name, model: connection.model },
      url,
      taskType: options.taskType,
      taskId: options.taskId,
      attempt,
      transport: 'stream',
      requestPayload: finalPayload,
      warnings: rewriteWarnings
    })
    const diagnostics = this.diagnostics

    const activityBudget = createRequestBudget(options.signal, STREAM_IDLE_TIMEOUT_MS, '模型流式请求超过60秒无数据')
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(finalPayload),
        signal: activityBudget.signal,
        redirect: 'error'
      })
    } catch (error) {
      const timedOut = activityBudget.timedOut()
      const failure = timedOut ? new ProjectError('CONNECTION_FAILED', activityBudget.timeoutMessage) : error
      activityBudget.dispose()
      if (modelLogEntry) {
        diagnostics?.recordModelResponse(modelLogEntry.id, { httpStatus: null, error: modelLogError(failure) })
      }
      throw failure
    }

    if (!response.ok) {
      try {
        const errText = await response.text().catch(() => '')
        if (response.status === 401 || response.status === 403) {
          throw new ProjectError('AUTH_FAILED', `认证失败 (HTTP ${response.status})：${errText.slice(0, 200)}`)
        }
        if (response.status === 400 && (errText.includes('context_length') || errText.includes('maximum context length') || errText.includes('token count'))) {
          throw new ProjectError('MODEL_CONTEXT_EXCEEDED', `模型上下文超限：${errText.slice(0, 200)}`)
        }
        if (response.status === 429) {
          const err = new ProjectError('RATE_LIMITED', `服务限流 (HTTP 429)：${errText.slice(0, 200)}`)
          ;(err as unknown as { response: Response }).response = response
          throw err
        }
        if (response.status >= 500) {
          throw new ProjectError('CONNECTION_FAILED', `服务端错误 (HTTP ${response.status})：${errText.slice(0, 200)}`)
        }
        throw new ProjectError('CONNECTION_FAILED', `请求失败 (HTTP ${response.status})：${errText.slice(0, 200)}`)
      } catch (error) {
        if (modelLogEntry) {
          diagnostics?.recordModelResponse(modelLogEntry.id, { httpStatus: response.status, error: modelLogError(error) })
        }
        throw error
      } finally {
        activityBudget.dispose()
      }
    }

    if (!response.body) {
      activityBudget.dispose()
      const failure = new ProjectError('MODEL_OUTPUT_INVALID', '响应缺少数据流')
      if (modelLogEntry) {
        diagnostics?.recordModelResponse(modelLogEntry.id, { httpStatus: response.status, error: modelLogError(failure) })
      }
      throw failure
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf8')

    async function* sseGenerator(): AsyncIterable<ChatStreamChunk> {
      let buffer = ''
      let normalCompletion = false
      let bodyComplete = false
      let finishReason: string | undefined

      // 模型日志累积：经 emit 的每个增量先记入本地聚合（文本拼接、工具调用按 index 合并），首块内容时间作为 ttft。
      let recorded = false
      let loggedText = ''
      const loggedToolCalls = new Map<number, { name: string; arguments: string }>()
      let loggedUsage: TokenUsage | undefined
      let firstContentAt: number | undefined
      const streamStartedAt = modelLogEntry?.startedAt ?? Date.now()

      const emit = (chunk: ChatStreamChunk): ChatStreamChunk => {
        if (chunk.text || (chunk.toolCalls && chunk.toolCalls.length > 0)) {
          firstContentAt ??= Date.now()
        }
        if (chunk.text) {
          loggedText += chunk.text
        }
        if (chunk.toolCalls) {
          for (let i = 0; i < chunk.toolCalls.length; i++) {
            const tc = chunk.toolCalls[i]
            const idx = tc.index ?? i
            const existing = loggedToolCalls.get(idx) || { name: tc.function?.name || '', arguments: '' }
            if (tc.function?.name) existing.name = tc.function.name
            if (tc.function?.arguments) existing.arguments += tc.function.arguments
            loggedToolCalls.set(idx, existing)
          }
        }
        if (chunk.usage) {
          loggedUsage = chunk.usage
        }
        return chunk
      }

      const recordOutcome = (error?: ModelLogError): void => {
        if (recorded || !modelLogEntry) return
        recorded = true
        diagnostics?.recordModelResponse(modelLogEntry.id, {
          httpStatus: response.status,
          finishReason: finishReason ?? null,
          text: loggedText,
          toolCalls: loggedToolCalls.size > 0
            ? [...loggedToolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([index, tc]) => ({ index, name: tc.name, arguments: tc.arguments }))
            : null,
          usage: loggedUsage ?? null,
          ttftMs: firstContentAt !== undefined ? firstContentAt - streamStartedAt : null,
          durationMs: Date.now() - streamStartedAt,
          error: error ?? null
        })
      }

      // MESSAGE_RECEIVED 闭环：流式正常完成（收到 done 信号）后通知，文本为增量聚合
      const notifyCompletion = (): void => {
        rewriteCollaborator?.notifyMessageReceived?.({ text: loggedText })
      }

      const parseLine = (line: string): ChatStreamChunk | undefined => {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return

        const dataStr = trimmed.slice(5).trim()
        if (dataStr === '[DONE]') {
          if (finishReason && (!ALLOWED_FINISH_REASONS.has(finishReason) || isTruncatedOutput(finishReason, options))) {
            throw new ProjectError('MODEL_OUTPUT_INVALID', `流式输出未正常结束（finish_reason: ${finishReason}）`)
          }
          normalCompletion = true
          return { text: '', done: true }
        }

        let parsed: {
          choices?: Array<{ delta?: { content?: string; tool_calls?: any[] }; finish_reason?: string | null }>
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
          error?: unknown
        }
        try {
          parsed = JSON.parse(dataStr) as typeof parsed
        } catch {
          throw new ProjectError('MODEL_OUTPUT_INVALID', '流式响应包含无效 JSON')
        }

        if (!parsed || typeof parsed !== 'object') {
          throw new ProjectError('MODEL_OUTPUT_INVALID', '流式响应数据格式无效')
        }
        if (parsed.error !== undefined) {
          throw new ProjectError('MODEL_OUTPUT_INVALID', '供应商返回流式错误事件')
        }

        const reason = parsed.choices?.[0]?.finish_reason
        if (reason) {
          if (!ALLOWED_FINISH_REASONS.has(reason) || isTruncatedOutput(reason, options)) {
            throw new ProjectError('MODEL_OUTPUT_INVALID', `流式输出未正常结束（finish_reason: ${reason}）`)
          }
          finishReason = reason
        }

        const deltaText = parsed.choices?.[0]?.delta?.content || ''
        const rawToolCalls = parsed.choices?.[0]?.delta?.tool_calls
        const toolCalls: ToolCall[] | undefined = Array.isArray(rawToolCalls) && rawToolCalls.length > 0
          ? rawToolCalls.map((tc: any, i: number) => ({
              id: tc.id,
              index: typeof tc.index === 'number' ? tc.index : i,
              type: 'function',
              function: {
                name: tc.function?.name || '',
                arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : ''
              }
            }))
          : undefined

        const usage: TokenUsage | undefined = parsed.usage
          ? {
              promptTokens: parsed.usage.prompt_tokens ?? 0,
              completionTokens: parsed.usage.completion_tokens ?? 0,
              totalTokens: parsed.usage.total_tokens ?? 0
            }
          : undefined

        if (deltaText || toolCalls || usage) {
          return {
            text: deltaText,
            done: false,
            usage,
            toolCalls
          }
        }
      }

      try {
        while (true) {
          if (options.signal?.aborted) {
            try {
              await reader.cancel()
            } catch {}
            throw new ProjectError('TASK_CANCELLED', '任务已由作者取消')
          }

          const { done, value } = await reader.read()
          if (done) {
            bodyComplete = true
            break
          }
          activityBudget.touch()

          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ''

          for (const line of lines) {
            const chunk = parseLine(line)
            if (chunk) {
              yield emit(chunk)
              if (chunk.done) {
                recordOutcome()
                notifyCompletion()
                return
              }
            }
          }
        }

        buffer += decoder.decode()
        for (const line of buffer.split(/\r?\n/)) {
          const chunk = parseLine(line)
          if (chunk) {
            yield emit(chunk)
            if (chunk.done) {
              recordOutcome()
              notifyCompletion()
              return
            }
          }
        }

        if (!normalCompletion && (!finishReason || !ALLOWED_FINISH_REASONS.has(finishReason) || isTruncatedOutput(finishReason, options))) {
          throw new ProjectError('MODEL_OUTPUT_INVALID', '流式响应在正常结束信号前中断')
        }

        normalCompletion = true
        yield { text: '', done: true }
        recordOutcome()
        notifyCompletion()
      } catch (error) {
        let failure: unknown = error
        if (activityBudget.timedOut()) {
          failure = new ProjectError('CONNECTION_FAILED', activityBudget.timeoutMessage)
        } else if (options.signal?.aborted) {
          failure = new ProjectError('TASK_CANCELLED', '任务已由作者取消')
        }
        recordOutcome(modelLogError(failure))
        throw failure
      } finally {
        if (!recorded) {
          // 消费方提前放弃流（break/return）不会进入 catch，这里兜底补记，避免条目停留在 pending。
          if (normalCompletion) {
            recordOutcome()
          } else if (options.signal?.aborted) {
            recordOutcome({ code: 'TASK_CANCELLED', message: '任务已由作者取消' })
          } else {
            recordOutcome({ code: 'CONNECTION_FAILED', message: '流未消费完' })
          }
        }
        if (!bodyComplete) {
          try {
            await reader.cancel()
          } catch {}
          await new Promise<void>((resolve) => setImmediate(resolve))
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        try {
          reader.releaseLock()
        } catch {}
        activityBudget.dispose()
      }
    }

    return sseGenerator()
  }

  private calculateRetryDelay(attempt: number, error: unknown): number {
    if (error && typeof error === 'object' && 'response' in error) {
      const resp = (error as { response: Response }).response
      const retryAfterHeader = resp.headers?.get('retry-after')
      if (retryAfterHeader) {
        const seconds = parseInt(retryAfterHeader, 10)
        if (!isNaN(seconds) && seconds > 0) {
          return seconds * 1000
        }
        const dateMs = Date.parse(retryAfterHeader)
        if (!isNaN(dateMs) && dateMs > Date.now()) {
          return dateMs - Date.now()
        }
      }
    }

    // Default backoff: attempt 1 -> 1000ms, attempt 2 -> 3000ms + random jitter 100-400ms
    const base = attempt === 1 ? 1000 : 3000
    const jitter = Math.floor(Math.random() * 300) + 100
    return base + jitter
  }

  private async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve()
      }, ms)

      if (signal) {
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new ProjectError('TASK_CANCELLED', '任务已由作者取消'))
        }, { once: true })
      }
    })
  }
}
