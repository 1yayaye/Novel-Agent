/**
 * src/shim/kernel/internal-modules.ts
 *
 * module_imported 通道的语义导出（docs/tavern-shim-interface.md §5）。
 * inject.js 的 importFromModule 会生成 <script type="module"> 从 ./scripts/openai.js、
 * ./script.js、./scripts/preset-manager.js、./scripts/utils.js 导入（inject.js:3250-3277），
 * 构建脚本把本模块的面生成为那些路径上的静态 re-export 文件。
 *
 * 关键语义：streamingProcessor 每次生成在 ST 里整体替换（inject.js:111-113 注释），
 * 兼容层改为持有稳定对象、按代重置内部状态——属性级 monkey-patch（脚本的主要动手方式）
 * 因此天然可见，页面上以同一引用暴露（live binding 语义由稳定引用达成）。
 */

import { unimplemented, type DiagnosticRecorder } from './stubs.js'

/** ST Message（openai.js 导出）的兼容层形状：字段面按接口清单 §5。 */
export class Message {
  identifier: string
  role: string
  content: string
  name?: string
  tool_calls?: unknown[]
  signature?: string
  reasoning?: string

  constructor(init: Partial<Message> = {}) {
    this.identifier = init.identifier ?? ''
    this.role = init.role ?? 'system'
    this.content = init.content ?? ''
    this.name = init.name
    this.tool_calls = init.tool_calls
    this.signature = init.signature
    this.reasoning = init.reasoning
  }
}

/** ST MessageCollection：聊天历史容器，getChat() 返回消息序列。 */
export class MessageCollection {
  identifier: string
  private readonly messages: Message[] = []

  constructor(init: { identifier?: string } = {}) {
    this.identifier = init.identifier ?? ''
  }

  add(message: Message): void {
    this.messages.push(message)
  }

  getChat(): Message[] {
    return [...this.messages]
  }
}

/** ST PromptManager.preparePrompt 的返回类型；脚本按 constructor 反射构造同类对象。 */
export class Prompt {
  identifier: string
  role: string
  content: string
  [key: string]: unknown

  constructor(init: Record<string, unknown> = {}) {
    this.identifier = String(init.identifier ?? '')
    this.role = String(init.role ?? 'system')
    this.content = String(init.content ?? '')
    Object.assign(this, init)
  }
}

export interface InternalModules {
  Message: typeof Message
  MessageCollection: typeof MessageCollection
  promptManager: {
    preparePrompt: (prompt: Record<string, unknown>, original?: Record<string, unknown>) => Prompt
    getPromptOrderForCharacter: (characterId?: number) => { order: { identifier: string; enabled: boolean }[] }
    getPromptCollection: () => unknown[]
    isPromptDisabledForActiveCharacter: (identifier: string) => boolean
    getActiveGroupCharacters: () => unknown[]
    serviceSettings: Record<string, unknown>
  }
  sendOpenAIRequest: (...args: unknown[]) => never
  streamingProcessor: { generate: () => Promise<never>; generator: () => never }
  displayVersion: string
  getPresetManager: (type: string) => { getPresetName: () => string }
  equalsIgnoreCaseAndAccents: (a: string, b: string) => boolean
  getSanitizedFilename: (name: string) => string
}

export function createInternalModules(options: {
  chatCompletionSettings: Record<string, unknown>
  record: DiagnosticRecorder
  stVersion: string
}): InternalModules {
  const { chatCompletionSettings, record, stVersion } = options

  // prompt_order 读取保持活性：脚本改写 prompt_order 后无需重建模块面。
  const activePromptOrder = (): { identifier: string; enabled: boolean }[] => {
    const promptOrder = chatCompletionSettings.prompt_order as { order?: { identifier: string; enabled: boolean }[] }[] | undefined
    return promptOrder?.[1]?.order ?? []
  }

  return {
    Message,
    MessageCollection,
    promptManager: {
      // 编译输入层不设挂点（ADR-0010 §4）：脚本经 monkey-patch 本函数在仿真环境内部
      // 完成编译期影响；内核只提供身份编译原语（同构 Prompt）供其包装。
      preparePrompt: (prompt, _original) => new Prompt(prompt),
      getPromptOrderForCharacter: () => ({ order: activePromptOrder().map((entry) => ({ ...entry })) }),
      getPromptCollection: () => (chatCompletionSettings.prompts as unknown[] | undefined) ?? [],
      isPromptDisabledForActiveCharacter: (identifier) =>
        !activePromptOrder().find((entry) => entry.identifier === identifier)?.enabled,
      getActiveGroupCharacters: () => [],
      serviceSettings: chatCompletionSettings
    },
    sendOpenAIRequest: unimplemented('sendOpenAIRequest', record),
    streamingProcessor: {
      generate: unimplemented('streamingProcessor.generate', record) as unknown as InternalModules['streamingProcessor']['generate'],
      generator: unimplemented('streamingProcessor.generator', record) as unknown as InternalModules['streamingProcessor']['generator']
    },
    displayVersion: stVersion,
    getPresetManager: (type) => {
      if (type !== 'openai') {
        record('unimplemented-api', `未实现的 preset-manager 类型: ${type}`)
        throw new Error(`兼容层未实现该 preset-manager 类型: ${type}`)
      }
      return {
        getPresetName: () => String(chatCompletionSettings.preset_settings_openai ?? '')
      }
    },
    // ./scripts/utils.js 的两个工具函数，语义取自 ST utils.js 原实现。
    equalsIgnoreCaseAndAccents: (a, b) => a.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase() === b.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase(),
    getSanitizedFilename: (name) => name.replace(/[^a-z0-9\u4e00-\u9fff.-]/gi, '_')
  }
}
