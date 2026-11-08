import type { AssembledMessage, PromptSnapshot, PromptTask, TaskType, ChatWorkflowStage } from '../shared/project.js'
import {
  ANALYSIS_PROTOCOLS,
  TASK_PROTOCOLS,
  PROMPT_DEFINITIONS,
  PROMPT_MARKERS,
  type PromptDefinition,
  type PromptMarker
} from './prompt-preset.js'
import { ProjectError } from './project-store.js'
import type { PromptSettingsStore } from './prompt-store.js'
import type { NovelPromptPreset } from '../shared/prompt-settings'
export type { PromptMarker } from './prompt-preset.js'

export const ANALYSIS_TASKS: ReadonlySet<PromptTask> = new Set([
  'knowledge', 'report', 'style_distill', 'book_summary', 'synopsis_compress',
  'synopsis_step', 'synopsis_final', 'distill_segment', 'distill_stage', 'distill_master',
  'book_outline', 'chat_summary'
])

export function promptTask(taskType: TaskType, stage?: ChatWorkflowStage | null): PromptTask {
  return taskType === 'chat' && stage && stage !== 'reviewed' ? stage : taskType
}

export function resolvePromptDefinitions(task: PromptTask, snapshot: PromptSnapshot): PromptDefinition[] {
  // 1. 后台分析类任务：严格遵循内置结构化 JSON 协议，不受酒馆预设影响
  if (ANALYSIS_TASKS.has(task)) {
    return [
      { id: 'core', name: '共同边界', role: 'system', content: PROMPT_DEFINITIONS[0].content },
      { id: `task.${task}`, name: `任务协议：${task}`, role: 'system', tasks: [task], content: ANALYSIS_PROTOCOLS[task] },
      ...PROMPT_MARKERS.map((marker) => ({ id: `marker.${marker}`, name: marker, role: 'user' as const, marker }))
    ]
  }

  // 2. 创作类任务：保留共同边界和任务协议，活跃预设只提供额外指导
  const activePreset = snapshot.activePreset
  const activeBlocks = activePreset?.blocks.filter((b) => b.enabled) ?? []
  const required: PromptDefinition[] = [
    { id: 'core', name: '共同边界', role: 'system', content: PROMPT_DEFINITIONS[0].content },
    { id: `task.${task}`, name: `任务协议：${task}`, role: 'system', tasks: [task], content: TASK_PROTOCOLS[task] }
  ]

  if (activeBlocks.length > 0) {
    return [
      ...required,
      ...activeBlocks
        .slice()
        .sort((a, b) => a.order - b.order)
        .filter((b) => b.id !== 'core' && b.id !== `task.${task}`)
        .map((b) => {
          const markerKey = b.marker ? (b.marker.startsWith('marker.') ? b.marker.slice(7) : b.marker) as PromptMarker : undefined
          return {
            id: b.id,
            name: b.name,
            role: b.role,
            content: b.content,
            position: b.position,
            depth: b.depth,
            order: b.order,
            marker: markerKey
          }
        })
    ]
  }

  // 3. 回退状态：未配置预设或全部关闭时使用内置协议
  return [
    ...required,
    ...PROMPT_MARKERS.map((marker) => ({ id: `marker.${marker}`, name: marker, role: 'user' as const, marker }))
  ]
}

export function compilePromptMessages(
  task: PromptTask,
  input: {
    instruction: string
    materials?: Partial<Record<PromptMarker, AssembledMessage[]>>
    targetLength?: number
    creativity?: 'low' | 'medium' | 'high'
    includedDefinitionIds?: string[]
  },
  snapshot: PromptSnapshot
): AssembledMessage[] {
  const allDefinitions = resolvePromptDefinitions(task, snapshot)
  const requiredDefinitionIds = new Set(['core', `task.${task}`])
  const definitions = allDefinitions.filter((definition) =>
    definition.marker || requiredDefinitionIds.has(definition.id) || !input.includedDefinitionIds || input.includedDefinitionIds.includes(definition.id)
  )
  const messages: AssembledMessage[] = []
  const history = input.materials?.history ?? []
  const inChatDefinitions = definitions.filter((entry) => entry.position === 'in_chat')
  const emittedMarkers = new Set<string>()
  const declaredMarkers = new Set(definitions.map((d) => d.marker).filter(Boolean) as string[])

  const emitUndeclaredMaterials = () => {
    for (const marker of PROMPT_MARKERS) {
      if (marker !== 'history' && marker !== 'task' && !declaredMarkers.has(marker) && !emittedMarkers.has(marker)) {
        const mat = input.materials?.[marker]
        if (mat && mat.length > 0) {
          messages.push(...mat)
          emittedMarkers.add(marker)
        }
      }
    }
  }

  const emitHistoryAndInChat = () => {
    emitUndeclaredMaterials()
    emittedMarkers.add('history')
    for (let index = 0; index <= history.length; index++) {
      const atPosition = inChatDefinitions
        .filter((entry) => Math.max(0, history.length - (entry.depth ?? 0)) === index)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      for (const entry of atPosition) {
        if (entry.content && entry.content.trim()) messages.push({ role: entry.role, content: entry.content })
        if (entry.marker && !emittedMarkers.has(entry.marker)) {
          const mat = input.materials?.[entry.marker]
          if (mat && mat.length > 0) {
            messages.push(...mat)
            emittedMarkers.add(entry.marker)
          }
        }
      }
      if (history[index]) messages.push(history[index])
    }
  }

  for (const definition of definitions) {
    if (definition.position === 'in_chat') continue

    if (definition.marker === 'history') {
      emitUndeclaredMaterials()
      if (definition.content && definition.content.trim()) {
        messages.push({ role: definition.role, content: definition.content })
      }
      emitHistoryAndInChat()
    } else if (definition.marker === 'task') {
      // 若预设未声明 history 插槽但传入了历史正文，在任务前保底补发历史与未声明材料
      if (!declaredMarkers.has('history') && history.length > 0 && !emittedMarkers.has('history')) {
        emitHistoryAndInChat()
      } else {
        emitUndeclaredMaterials()
      }
      if (definition.content && definition.content.trim()) {
        messages.push({ role: definition.role, content: definition.content })
      }
      if (!emittedMarkers.has('task')) {
        messages.push({ role: 'user', content: authorTaskMessage(input) })
        emittedMarkers.add('task')
      }
    } else {
      if (definition.content && definition.content.trim()) {
        messages.push({ role: definition.role, content: definition.content })
      }
      if (definition.marker && !emittedMarkers.has(definition.marker)) {
        const mat = input.materials?.[definition.marker]
        if (mat && mat.length > 0) {
          messages.push(...mat)
          emittedMarkers.add(definition.marker)
        }
      }
    }
  }

  // 保底：若预设未声明 history 且历史正文尚未发射
  if (!emittedMarkers.has('history')) {
    if (history.length > 0 || inChatDefinitions.length > 0) {
      emitHistoryAndInChat()
    } else {
      emitUndeclaredMaterials()
    }
  }
  // 保底：若预设完全未声明 task 插槽，在最后补发任务指令
  if (!emittedMarkers.has('task')) {
    messages.push({ role: 'user', content: authorTaskMessage(input) })
  }

  return messages
}

function authorTaskMessage(input: { instruction: string; targetLength?: number; creativity?: 'low' | 'medium' | 'high' }): string {
  const parameters = [
    input.targetLength ? `目标篇幅约 ${input.targetLength} 字，避免为凑字数填充重复内容。` : '',
    input.creativity ? `探索范围：${({ low: '在已定事件与设定内细化表达，不增加剧情分支', medium: '允许符合人物动机的局部发展，不改变关键事件', high: '可探索合理分支与新细节，但须遵守事实、范围与作者要求' })[input.creativity]}。` : '',
    input.instruction.trim() || '请根据以上资料完成本次任务。'
  ].filter(Boolean)
  return `【本次作者任务】\n${parameters.join('\n')}`
}

/** 直通路径宏求值上下文。 */
interface TavernMacroContext {
  /** 最近一条用户消息正文（{{lastUserMessage}} 的取值）。 */
  lastUserMessage: string
}

/**
 * 剔除 {{// ...}} 注释宏。注释体内可嵌套任意 {{...}} 宏，懒惰正则会在嵌套处提前
 * 截断（曾把「用户角色」块的注释残片漏进请求），这里按花括号平衡扫描整段丢弃；
 * 未闭合的注释丢弃到文本末尾。
 */
function stripTavernComments(text: string): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    const open = text.indexOf('{{', index)
    if (open < 0) {
      out += text.slice(index)
      break
    }
    out += text.slice(index, open)
    let cursor = open + 2
    while (cursor < text.length && /\s/.test(text[cursor] ?? '')) cursor++
    if (!text.startsWith('//', cursor)) {
      out += '{{'
      index = open + 2
      continue
    }
    let depth = 1
    let scan = open + 2
    while (scan < text.length && depth > 0) {
      if (text.startsWith('{{', scan)) {
        depth += 1
        scan += 2
      } else if (text.startsWith('}}', scan)) {
        depth -= 1
        scan += 2
      } else {
        scan += 1
      }
    }
    index = scan
  }
  return out
}

/**
 * 酒馆宏求值（直通路径的 ST 语义子集）：注释与 {{trim}} 剔除；缺省人设名与酒馆
 * 一致（无角色卡/人设时 ST 取 "user"/"Assistant"）；{{lastUserMessage}} 取真实消息。
 * 其余宏（{{SPreset::...}}、{{random}} 等）原样保留——它们是兼容层脚本（MacroNest 等）
 * 的输入，不属于编译期求值面。
 */
function evaluateTavernMacros(text: string, ctx: TavernMacroContext): string {
  const stripped = stripTavernComments(text)
  return stripped
    .replace(/\{\{\s*trim\s*\}\}/gi, '')
    .replace(/\{\{\s*user\s*\}\}/gi, 'user')
    .replace(/\{\{\s*(?:char|bot)\s*\}\}/gi, 'Assistant')
    .replace(/\{\{\s*lastUserMessage\s*\}\}/gi, ctx.lastUserMessage)
    .replace(/\{\{\s*(?:persona|user_persona|personality|char_personality|description|char_description|scenario)\s*\}\}/gi, '')
    .replace(/<world_info>|<worldinfo>|\{\{\s*(?:worldInfo|world_info|lore|lorebook)\s*\}\}|<lore>|<lorebook>/gi, '')
    .replace(/<chat_history>|<chathistory>|\{\{\s*(?:chat_history|chatHistory|history)\s*\}\}|<history>/gi, '')
    .replace(/<input>|\{\{\s*input\s*\}\}/gi, '')
}

/**
 * 直通路径生编译（酒馆语义等价，票据 T4 的结构对齐增量）：携带脚本的预设按酒馆形状
 * 编译消息——内容取 rawContent（未清洗），宏按酒馆语义求值，chatHistory 标记位内联
 * 展开聊天历史。不追加应用侧协议/任务/创作规则（对比报告中的「预设外注入」在直通
 * 模式不存在），也不做预算裁剪——预设语义全权接管，后续 ChatSquash 与
 * FinalRequestProcessing 由兼容层里的脚本自己完成。
 */
export function compileTavernDirectMessages(
  preset: NovelPromptPreset,
  history: AssembledMessage[],
  lastUserMessage: string
): AssembledMessage[] {
  const macroCtx: TavernMacroContext = { lastUserMessage }
  const blocks = preset.blocks.filter((block) => block.enabled).sort((a, b) => a.order - b.order)
  const messages: AssembledMessage[] = []
  let historyEmitted = false

  const emitHistory = () => {
    historyEmitted = true
    const inChat = blocks.filter((block) => block.position === 'in_chat')
    for (let index = 0; index <= history.length; index++) {
      for (const entry of inChat
        .filter((block) => Math.max(0, history.length - block.depth) === index)
        .sort((a, b) => a.order - b.order)) {
        const content = evaluateTavernMacros(entry.rawContent ?? entry.content, macroCtx)
        if (content.trim()) messages.push({ role: entry.role, content })
      }
      if (history[index]) messages.push(history[index]!)
    }
  }

  for (const block of blocks) {
    if (block.position === 'in_chat') continue
    const markerKey = block.marker
      ? ((block.marker.startsWith('marker.') ? block.marker.slice(7) : block.marker) as PromptMarker)
      : undefined
    if (markerKey === 'history') {
      emitHistory()
      continue
    }
    // 其余标记：history 之外只有两类——真 ST 标记（世界书/人设/描述等，直通环境无
    // 材料不产消息）与应用静态路径自造的 marker.task（酒馆没有这个标记，直通下它是
    // 普通提示词块，如 SPreset 的 setLastMessage 指令块，按正文发送）
    if (markerKey && markerKey !== 'task') continue
    const content = evaluateTavernMacros(block.rawContent ?? block.content, macroCtx)
    if (content.trim()) messages.push({ role: block.role, content })
  }
  if (!historyEmitted && history.length > 0) emitHistory()
  return messages
}

export function assertPromptSnapshotFresh(
  store: PromptSettingsStore,
  snapshot: PromptSnapshot,
  connection: { id: string; version: number; contextWindow: number; maxOutputTokens: number; safetyMarginRatio: number; tokenEstimationRatio: number }
): void {
  const current = store.snapshot(connection)
  if (snapshot.fingerprint !== current.fingerprint || JSON.stringify(snapshot.budget) !== JSON.stringify(current.budget)) {
    throw new ProjectError('STALE_CONTEXT_PACKAGE', '全局预设设置、提示词定义或连接预算已变化，请重新生成预览或创建任务')
  }
}
