import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ProjectErrorCodeSchema } from '../shared/contracts/system'
import type { LogStateResult, SuccessResult } from '../shared/project'
import type { ModelLogEntry, ModelLogResponse, ModelLogSummary, ShimDiagnostic } from '../shared/contracts/system'

export interface TaskLogEvent {
  taskId?: string
  taskType: string
  durationMs: number
  statusCode?: number
  retryCount?: number
  inputTokens?: number
  outputTokens?: number
  error?: string
}

export interface ModelLogRequestInput {
  connection: { id: string; name: string; model: string }
  url: string
  taskType?: string
  taskId?: string
  attempt: number
  transport: 'stream' | 'non_stream'
  requestPayload: unknown
  /** 兼容层改写往返的告警（脚本超时照发等）；出网载荷已是照发/改写后的最终体。 */
  warnings?: string[]
}

// 内存环形缓冲与落盘共用同一上限：超出后淘汰最旧条目；落盘总量再受 32MB 硬顶约束。
const MODEL_LOG_CAPACITY = 60
const MODEL_LOG_FILE_MAX_BYTES = 32 * 1024 * 1024
// 兼容层诊断（shim-log.jsonl）：低频事件流，条数上限即可，无需字节数剪枝。
const SHIM_LOG_CAPACITY = 100

export class DiagnosticsService {
  private detailedLoggingEnabled = false
  private currentSessionId: string
  private sessionLogDir: string
  private baseLogsDir: string
  private readonly modelLogPath: string
  private modelLogBuffer: ModelLogEntry[] = []
  private modelLogLoaded = false
  private modelLogListener?: (summary: ModelLogSummary) => void
  private readonly shimLogPath: string
  private shimLogBuffer: ShimDiagnostic[] = []
  private shimLogLoaded = false
  private shimLogListener?: (entry: ShimDiagnostic) => void

  constructor(private readonly dataPath: string) {
    this.baseLogsDir = join(dataPath, 'logs')
    mkdirSync(this.baseLogsDir, { recursive: true })
    this.currentSessionId = `session-${Date.now()}-${randomUUID().slice(0, 6)}`
    this.sessionLogDir = join(this.baseLogsDir, this.currentSessionId)
    this.modelLogPath = join(this.baseLogsDir, 'model-log.jsonl')
    this.shimLogPath = join(this.baseLogsDir, 'shim-log.jsonl')
    this.cleanLeftoverSessions()
  }

  getLogState(): LogStateResult {
    return {
      detailedLoggingEnabled: this.detailedLoggingEnabled,
      logDirectory: this.detailedLoggingEnabled ? this.sessionLogDir : this.baseLogsDir
    }
  }

  setDetailedLogging(enabled: boolean): LogStateResult {
    this.detailedLoggingEnabled = enabled
    if (enabled && !existsSync(this.sessionLogDir)) {
      mkdirSync(this.sessionLogDir, { recursive: true })
    }
    return this.getLogState()
  }

  clearDetailedLogs(): SuccessResult {
    try {
      if (existsSync(this.sessionLogDir)) {
        const files = readdirSync(this.sessionLogDir)
        for (const file of files) {
          try {
            unlinkSync(join(this.sessionLogDir, file))
          } catch {}
        }
      }
    } catch {}
    return { success: true }
  }

  logTaskEvent(event: TaskLogEvent): void {
    const stableError = event.error === undefined
      ? undefined
      : ProjectErrorCodeSchema.safeParse(event.error).success
      ? event.error
      : 'UNKNOWN_ERROR'

    const entry = {
      timestamp: Date.now(),
      taskId: event.taskId,
      taskType: event.taskType,
      durationMs: event.durationMs,
      statusCode: event.statusCode,
      retryCount: event.retryCount ?? 0,
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      error: stableError
    }

    const logLine = `${JSON.stringify(entry)}\n`
    try {
      const generalLogPath = join(this.baseLogsDir, 'events.log')
      writeFileSync(generalLogPath, logLine, { flag: 'a', encoding: 'utf8' })
    } catch {}

    if (this.detailedLoggingEnabled) {
      try {
        mkdirSync(this.sessionLogDir, { recursive: true })
        const sessionLogPath = join(this.sessionLogDir, 'session-events.log')
        writeFileSync(sessionLogPath, logLine, { flag: 'a', encoding: 'utf8' })
      } catch {}
    }
  }

  logDetailedPayload(category: string, data: Record<string, unknown>): void {
    if (!this.detailedLoggingEnabled) return
    try {
      mkdirSync(this.sessionLogDir, { recursive: true })
      const filename = `${Date.now()}-${category}-${randomUUID().slice(0, 6)}.json`
      const targetPath = join(this.sessionLogDir, filename)
      writeFileSync(targetPath, JSON.stringify({ timestamp: Date.now(), category, ...data }, null, 2), 'utf8')
    } catch {}
  }

  /** 非致命告警（如兼容层改写超时照发）：events.log 常驻，详细日志开启时同步进会话日志。 */
  logWarning(source: string, detail: string): void {
    const logLine = `${JSON.stringify({ timestamp: Date.now(), level: 'warning', source, detail })}\n`
    try {
      writeFileSync(join(this.baseLogsDir, 'events.log'), logLine, { flag: 'a', encoding: 'utf8' })
    } catch {}
    if (this.detailedLoggingEnabled) {
      try {
        mkdirSync(this.sessionLogDir, { recursive: true })
        writeFileSync(join(this.sessionLogDir, 'session-events.log'), logLine, { flag: 'a', encoding: 'utf8' })
      } catch {}
    }
  }

  // 模型通信日志：始终记录每次 chat completions 的请求 payload 与返回原文（有界：内存 60 条 + model-log.jsonl）。
  // 只记请求体不记 headers——Authorization 等密钥只出现在 headers 里，payload 本身无需脱敏（参见 redactHeaders 的过滤规则）。
  recordModelRequest(input: ModelLogRequestInput): ModelLogEntry {
    this.ensureModelLogLoaded()
    const entry: ModelLogEntry = {
      id: randomUUID(),
      startedAt: Date.now(),
      completedAt: null,
      state: 'pending',
      connectionName: input.connection.name,
      connectionId: input.connection.id,
      model: input.connection.model,
      url: input.url,
      taskType: input.taskType ?? null,
      taskId: input.taskId ?? null,
      attempt: input.attempt,
      transport: input.transport,
      requestPayload: input.requestPayload,
      ...(input.warnings?.length ? { warnings: input.warnings } : {}),
      response: null
    }
    this.modelLogBuffer.push(entry)
    if (this.modelLogBuffer.length > MODEL_LOG_CAPACITY) {
      this.modelLogBuffer.shift()
    }
    this.appendModelLogLine({ type: 'request', ...entry })
    this.notifyModelLogListener(entry)
    return entry
  }

  recordModelResponse(id: string, patch: Partial<ModelLogResponse>): ModelLogEntry | null {
    this.ensureModelLogLoaded()
    const entry = this.modelLogBuffer.find((item) => item.id === id)
    if (!entry) return null
    const response: ModelLogResponse = {
      httpStatus: patch.httpStatus ?? null,
      finishReason: patch.finishReason ?? null,
      text: patch.text ?? '',
      toolCalls: patch.toolCalls ?? null,
      usage: patch.usage ?? null,
      ttftMs: patch.ttftMs ?? null,
      durationMs: patch.durationMs ?? null,
      error: patch.error ?? null
    }
    entry.response = response
    entry.state = response.error ? 'failed' : 'completed'
    entry.completedAt = Date.now()
    this.appendModelLogLine({ type: 'response', id, completedAt: entry.completedAt, ...response })
    this.notifyModelLogListener(entry)
    return entry
  }

  getModelLogs(): ModelLogEntry[] {
    this.ensureModelLogLoaded()
    return [...this.modelLogBuffer]
  }

  getModelLog(id: string): ModelLogEntry | null {
    this.ensureModelLogLoaded()
    return this.modelLogBuffer.find((entry) => entry.id === id) ?? null
  }

  clearModelLogs(): SuccessResult {
    this.modelLogBuffer = []
    try {
      if (existsSync(this.modelLogPath)) {
        unlinkSync(this.modelLogPath)
      }
    } catch {}
    return { success: true }
  }

  setModelLogListener(listener: (summary: ModelLogSummary) => void): void {
    this.modelLogListener = listener
  }

  // 兼容层诊断：酒馆运行时兼容层页上报的事件（未实现 API、脚本拉取失败、超时告警等）。
  // 与模型通信日志同一形态——内存环形缓冲 + jsonl 落盘，重启后可查。
  recordShimDiagnostics(entries: readonly ShimDiagnostic[]): void {
    this.ensureShimLogLoaded()
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || typeof entry.kind !== 'string' || typeof entry.detail !== 'string') continue
      const normalized: ShimDiagnostic = { kind: entry.kind, detail: entry.detail, at: typeof entry.at === 'number' ? entry.at : Date.now() }
      this.shimLogBuffer.push(normalized)
      if (this.shimLogBuffer.length > SHIM_LOG_CAPACITY) this.shimLogBuffer.shift()
      this.appendShimLogLine(normalized)
      this.notifyShimLogListener(normalized)
    }
  }

  getShimDiagnostics(): ShimDiagnostic[] {
    this.ensureShimLogLoaded()
    return [...this.shimLogBuffer]
  }

  clearShimDiagnostics(): SuccessResult {
    this.shimLogBuffer = []
    try {
      if (existsSync(this.shimLogPath)) unlinkSync(this.shimLogPath)
    } catch {}
    return { success: true }
  }

  setShimLogListener(listener: (entry: ShimDiagnostic) => void): void {
    this.shimLogListener = listener
  }

  private notifyShimLogListener(entry: ShimDiagnostic): void {
    if (!this.shimLogListener) return
    try {
      this.shimLogListener(entry)
    } catch {}
  }

  private appendShimLogLine(entry: ShimDiagnostic): void {
    try {
      appendFileSync(this.shimLogPath, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {}
  }

  // 惰性加载：从 jsonl 还原历史条目，超出上限时从最旧一端剪枝并重写文件。
  private ensureShimLogLoaded(): void {
    if (this.shimLogLoaded) return
    this.shimLogLoaded = true
    try {
      if (!existsSync(this.shimLogPath)) return
      const entries: ShimDiagnostic[] = []
      for (const line of readFileSync(this.shimLogPath, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const record = JSON.parse(line) as ShimDiagnostic
          if (record && typeof record === 'object' && typeof record.kind === 'string' && typeof record.detail === 'string') {
            entries.push(record)
          }
        } catch {}
      }
      if (entries.length > SHIM_LOG_CAPACITY) {
        entries.splice(0, entries.length - SHIM_LOG_CAPACITY)
        try {
          writeFileSync(this.shimLogPath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8')
        } catch {}
      }
      this.shimLogBuffer = entries
    } catch {}
  }

  redactHeaders(headers: Record<string, string>): Record<string, string> {
    const redacted: Record<string, string> = {}
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase()
      if (lower.includes('auth') || lower.includes('key') || lower.includes('secret') || lower.includes('token')) {
        redacted[key] = '[REDACTED]'
      } else {
        redacted[key] = value
      }
    }
    return redacted
  }

  cleanUp(): void {
    try {
      if (existsSync(this.sessionLogDir)) {
        rmSync(this.sessionLogDir, { recursive: true, force: true })
      }
    } catch {}
  }

  private cleanLeftoverSessions(): void {
    try {
      if (!existsSync(this.baseLogsDir)) return
      const entries = readdirSync(this.baseLogsDir)
      for (const entry of entries) {
        if (entry.startsWith('session-') && entry !== this.currentSessionId) {
          const fullPath = join(this.baseLogsDir, entry)
          try {
            if (statSync(fullPath).isDirectory()) {
              rmSync(fullPath, { recursive: true, force: true })
            }
          } catch {}
        }
      }
    } catch {}
  }

  // JSONL 惰性加载：首次访问时把 request/response 两类行按 id 折叠还原成条目，剪枝后重写文件。
  private ensureModelLogLoaded(): void {
    if (this.modelLogLoaded) return
    this.modelLogLoaded = true
    try {
      if (!existsSync(this.modelLogPath)) return
      let entries = this.foldModelLogLines(readModelLogLines(this.modelLogPath))
      entries = this.pruneModelLogEntries(entries)
      if (entries.length > 0) {
        this.modelLogBuffer = entries
      }
    } catch {}
  }

  private foldModelLogLines(lines: string[]): ModelLogEntry[] {
    const byId = new Map<string, ModelLogEntry>()
    for (const line of lines) {
      let record: Record<string, unknown>
      try {
        record = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (!record || typeof record !== 'object') continue
      if (record.type === 'request' && typeof record.id === 'string') {
        const { type: _type, ...entry } = record
        byId.set(record.id, entry as unknown as ModelLogEntry)
      } else if (record.type === 'response' && typeof record.id === 'string' && byId.has(record.id)) {
        const entry = byId.get(record.id)!
        const { type: _type, id: _id, completedAt, ...response } = record
        entry.response = response as unknown as ModelLogResponse
        entry.state = response.error ? 'failed' : 'completed'
        entry.completedAt = typeof completedAt === 'number' ? completedAt : null
      }
    }
    return [...byId.values()]
  }

  // 按条数与总字节数从最旧一端剪枝；发生剪枝时用完整条目重写文件（response 已内嵌，无需单独的 response 行）。
  private pruneModelLogEntries(entries: ModelLogEntry[]): ModelLogEntry[] {
    let pruned = false
    while (entries.length > MODEL_LOG_CAPACITY) {
      entries.shift()
      pruned = true
    }
    while (entries.length > 0 && this.modelLogEntriesSize(entries) > MODEL_LOG_FILE_MAX_BYTES) {
      entries.shift()
      pruned = true
    }
    if (pruned) {
      try {
        const lines = entries.map((entry) => JSON.stringify({ type: 'request', ...entry }))
        writeFileSync(this.modelLogPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8')
      } catch {}
    }
    return entries
  }

  private modelLogEntriesSize(entries: ModelLogEntry[]): number {
    return entries.reduce((total, entry) => total + Buffer.byteLength(JSON.stringify({ type: 'request', ...entry }), 'utf8'), 0)
  }

  private appendModelLogLine(line: Record<string, unknown>): void {
    try {
      appendFileSync(this.modelLogPath, `${JSON.stringify(line)}\n`, 'utf8')
    } catch {}
  }

  private notifyModelLogListener(entry: ModelLogEntry): void {
    if (!this.modelLogListener) return
    try {
      const { requestPayload: _payload, response, ...rest } = entry
      this.modelLogListener({ ...rest, hasResponse: response !== null })
    } catch {}
  }
}

function readModelLogLines(path: string): string[] {
  const content = readFileSync(path, 'utf8')
  return content.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
}
