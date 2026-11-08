import { z } from 'zod'

export const PromptTaskSchema = z.enum([
  'continue', 'rewrite', 'polish', 'chat', 'direction', 'chapter_outline', 'content',
  'knowledge', 'report', 'style_distill', 'book_summary', 'synopsis_compress',
  'synopsis_step', 'synopsis_final', 'distill_segment', 'distill_stage', 'distill_master',
  'book_outline', 'chat_summary'
])
export type PromptTask = z.infer<typeof PromptTaskSchema>

/**
 * 资料插槽标记的唯一清单（main 的运行时装配与 renderer 的预设编辑器都从这里派生，
 * 新增插槽只改这一处，避免两侧清单漂移）。
 */
export const PROMPT_MARKERS = [
  'project_rules', 'outlines', 'knowledge', 'synopsis', 'style_samples',
  'references', 'suggestions', 'preset', 'target', 'history', 'task'
] as const
export type PromptMarker = typeof PROMPT_MARKERS[number]
export const PresetBlockSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string(),
  // 酒馆原始块文本（仅做过 setvar/getvar 变量展开，未经清洗）。携带脚本的预设（直通
  // 路径）需要它把酒馆原生语义（<<<|catgodml|...>>> 指令、<run_tool_replacement> 标记、
  // <|sep|>/<|merge|> 条件标签）原样交给兼容层里的脚本；无脚本预设不带此字段。
  rawContent: z.string().optional(),
  enabled: z.boolean(),
  position: z.enum(['relative', 'in_chat']).default('relative'),
  depth: z.number().int().min(0).default(0),
  order: z.number().int().default(0),
  marker: z.string().optional()
})
export type PresetBlock = z.infer<typeof PresetBlockSchema>

export const PresetConversionReferenceSchema = z.object({ name: z.string(), revision: z.string(), url: z.string().url() })
export const PresetConversionUsageSchema = z.object({
  promptTokens: z.number().nonnegative(), completionTokens: z.number().nonnegative(), totalTokens: z.number().nonnegative(),
  requests: z.number().int().nonnegative(), reportedRequests: z.number().int().nonnegative()
})

// 远程脚本清单条目：预设脚本内容中发现的远程 URL 及发现它的脚本条目名。
// 远程注入脚本（如 SPreset 的 inject.js）在预设文件内只存引导代码，逻辑本体在运行时
// 从这些地址拉取；清单用于导入界面公示，执行与否由脚本执行门禁决定。
export const PresetRemoteScriptSchema = z.object({
  url: z.string().min(1),
  foundIn: z.array(z.string().min(1)).min(1)
})
export type PresetRemoteScript = z.infer<typeof PresetRemoteScriptSchema>

// 酒馆助手引导脚本：预设内启用的脚本原文。直通路径下兼容层按酒馆原生语义执行它
// （注册 regexBinding_scriptId、注入远程注入脚本）；停用脚本不进入执行清单，
// 但其远程 URL 仍进 remoteScripts 公示清单。
export const PresetTavernScriptSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  content: z.string()
})
export type PresetTavernScript = z.infer<typeof PresetTavernScriptSchema>

// 预设级正则脚本原文（ST extensions.regex_scripts 条目，字段面见
// docs/tavern-shim-interface.md §2）。保留原文而非投影：兼容层里的脚本会读写这些条目。
export const PresetRegexScriptSchema = z.record(z.string(), z.unknown())
export type PresetRegexScript = z.infer<typeof PresetRegexScriptSchema>

/**
 * 预设采样参数（票据 T5 采样参数直通）：静态导入从 ST 预设设置键
 * （temp_openai → temperature、top_p_openai → top_p、openai_max_tokens → max_tokens、
 * reasoning_effort 原值，取值面为 ST 1.18.0 reasoning_effort_types）读入；
 * 缺失或全无效时不携带，请求构建按字段逐一取用。
 */
export const PresetSamplingSchema = z.object({
  temperature: z.number().finite().min(0).max(4),
  top_p: z.number().finite().min(0).max(1),
  reasoning_effort: z.enum(['auto', 'low', 'medium', 'high', 'min', 'max']),
  max_tokens: z.number().int().positive()
}).partial()
export type PresetSampling = z.infer<typeof PresetSamplingSchema>

export const PresetConversionReportSchema = z.object({
  sourceFingerprint: z.string(),
  fileName: z.string().optional(),
  referenceVersion: z.string(),
  references: z.array(PresetConversionReferenceSchema),
  model: z.object({ connectionId: z.string().uuid(), connectionVersion: z.number().int(), name: z.string(), model: z.string() }),
  createdAt: z.number().int(),
  convertedFingerprint: z.string(),
  modified: z.boolean(),
  compatibility: z.literal('ai-adapted-static'),
  // 远程脚本清单：预设脚本内容中枚举出的远程 URL（可选，旧报告无此字段）
  remoteScripts: z.array(PresetRemoteScriptSchema).optional(),
  items: z.array(z.object({
    sourceId: z.string(),
    path: z.string(),
    name: z.string(),
    kind: z.enum(['prompt', 'order', 'script', 'regex', 'extension', 'settings']),
    disposition: z.enum(['retained', 'adapted', 'ignored', 'unsupported']),
    reason: z.string().min(1),
    targetBlockIds: z.array(z.string()),
    losses: z.array(z.string())
  })),
  warnings: z.array(z.string()),
  usage: PresetConversionUsageSchema
})
export type PresetConversionReport = z.infer<typeof PresetConversionReportSchema>

// 预设工具调用的默认工具名。这是整个工具调用链路（schema 默认值、工具定义、导入识别、输出解析）
// 的唯一事实来源；改名只应发生在这里。
export const SOLIUMBRA_TOOL_NAME = 'soliumbra_reply'

export const PresetToolCallingSchema = z.object({
  enabled: z.boolean().default(true),
  name: z.string().default(SOLIUMBRA_TOOL_NAME),
  description: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  toolChoice: z.union([
    z.literal('auto'),
    z.literal('none'),
    z.literal('required'),
    z.object({ type: z.literal('function'), function: z.object({ name: z.string() }) })
  ]).optional()
})
export type PresetToolCalling = z.infer<typeof PresetToolCallingSchema>

export const NovelPromptPresetSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  blocks: z.array(PresetBlockSchema),
  toolCalling: PresetToolCallingSchema.optional(),
  conversionReport: PresetConversionReportSchema.optional(),
  // 脚本执行门禁（两个新字段仅携带酒馆助手脚本的预设才会有；无脚本预设不带，行为不变）：
  // remoteScripts —— 全部脚本内容中枚举出的远程 URL 清单，公示脚本会从哪里拉取逻辑本体；
  // scriptExecution —— 逐预设确认状态。缺省或 confirmed=false 一律拒绝执行。
  // 预设采样参数（仅含至少一个有效采样字段的预设才携带）：请求构建时逐字段直通。
  sampling: PresetSamplingSchema.optional(),
  remoteScripts: z.array(PresetRemoteScriptSchema).optional(),
  scriptExecution: z.object({ confirmed: z.boolean() }).optional(),
  // 直通路径运行时资产（仅携带脚本/正则的预设才有）：启用的引导脚本原文与预设级正则原文，
  // 由 tavern-runtime 原样下发给兼容层；无脚本预设不带，行为不变。
  tavernScripts: z.array(PresetTavernScriptSchema).optional(),
  regexScripts: z.array(PresetRegexScriptSchema).optional(),
  createdAt: z.number(),
  updatedAt: z.number()
})
export type NovelPromptPreset = z.infer<typeof NovelPromptPresetSchema>

/**
 * 脚本执行门禁的唯一判定：全局开关与逐预设确认必须同时满足。
 * 旧记录缺门禁字段时视作未确认，即默认拒绝。
 */
export function isScriptExecutionAllowed(preset: NovelPromptPreset | null, globalEnabled: boolean): boolean {
  return Boolean(globalEnabled && preset?.scriptExecution?.confirmed)
}

export const PresetStoreDataSchema = z.object({
  activePresetId: z.string().nullable(),
  presets: z.array(NovelPromptPresetSchema),
  // 全局脚本执行开关：缺省即关闭。关闭时任何预设的脚本（含远程注入脚本）都不执行，
  // 无论其逐预设确认状态；作为随时可关的总闸与确认机制互为双保险。
  // 用可选而非 default(false)：旧预设库文件不加键、往返形状不变，默认拒绝由门禁判定承担。
  scriptExecutionEnabled: z.boolean().optional()
})
export type PresetStoreData = z.infer<typeof PresetStoreDataSchema>

export const DEFAULT_PRESET_STORE: PresetStoreData = {
  activePresetId: null,
  presets: [],
  scriptExecutionEnabled: false
}

export const PromptSettingsStateSchema = z.object({
  store: PresetStoreDataSchema,
  warnings: z.array(z.string())
})
export type PromptSettingsState = z.infer<typeof PromptSettingsStateSchema>

export const PromptSnapshotSchema = z.object({
  activePreset: NovelPromptPresetSchema.nullable(),
  definitionFingerprint: z.string(),
  fingerprint: z.string(),
  budget: z.object({
    connectionId: z.string(),
    connectionVersion: z.number().int().positive(),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    safetyMarginRatio: z.number().min(0).max(0.5),
    tokenEstimationRatio: z.number().positive()
  }).optional()
})
export type PromptSnapshot = z.infer<typeof PromptSnapshotSchema>

