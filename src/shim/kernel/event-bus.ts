/**
 * src/shim/kernel/event-bus.ts
 *
 * 酒馆运行时兼容层：ST EventEmitter 语义复刻。
 * 语义以 SillyTavern 1.18.0 public/lib/eventemitter.js 为准（仓库 .scratch/tavern-shim/st-eventemitter.js
 * 为其副本）：events 是普通对象、事件名为键、值为可按下标改写的监听器数组；emit 顺序 await 且
 * 吞掉监听器异常；先发后订的事件按 autoFireAfterEmit 名单补发最后一次载荷。
 *
 * 事件名字符串值取自 1.18.0 public/scripts/events.js（.scratch/tavern-shim/st-events.js），
 * 覆盖 inject.js 实际消费的闭合集合（docs/tavern-shim-interface.md §4）。
 */

export const EVENT_TYPES = {
  APP_READY: 'app_ready',
  MESSAGE_RECEIVED: 'message_received',
  GENERATION_STARTED: 'generation_started',
  GENERATION_STOPPED: 'generation_stopped',
  GENERATION_ENDED: 'generation_ended',
  SETTINGS_UPDATED: 'settings_updated',
  OAI_PRESET_IMPORT_READY: 'oai_preset_import_ready',
  GENERATE_AFTER_DATA: 'generate_after_data',
  TEXT_COMPLETION_SETTINGS_READY: 'text_completion_settings_ready',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  PRESET_CHANGED: 'preset_changed',
  PRESET_RENAMED_BEFORE: 'preset_renamed_before',
  PRESET_RENAMED: 'preset_renamed',
  // inject.js 自造通道：importFromModule 完成后由脚本自身发出（inject.js:106-128）
  MODULE_IMPORTED: 'module_imported'
} as const

export type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES]

// inject.js 在 APP_READY 之后才安装 makeLast 监听器（inject.js:4152-4170），
// 与 ST eventSource 一致：这两个事件先发后订时补发。
const AUTO_FIRE_EVENTS: readonly string[] = [EVENT_TYPES.APP_READY, 'app_initialized']

export interface TavernEventBus {
  readonly events: Record<string, ((...args: unknown[]) => unknown)[]>
  on(event: string, listener: (...args: unknown[]) => unknown): void
  makeFirst(event: string, listener: (...args: unknown[]) => unknown): void
  makeLast(event: string, listener: (...args: unknown[]) => unknown): void
  removeListener(event: string, listener: (...args: unknown[]) => unknown): void
  emit(event: string, ...args: unknown[]): Promise<void>
  emitAndWait(event: string, ...args: unknown[]): void
}

export interface EventBusOptions {
  /** 监听器异常与无法投递时的诊断出口；缺省静默（与 ST console.error 行为对齐的最低限度）。 */
  onError?: (error: unknown) => void
}

export function createEventBus(options: EventBusOptions = {}): TavernEventBus {
  const reportError = options.onError ?? (() => {})
  const events: Record<string, ((...args: unknown[]) => unknown)[]> = {}
  const autoFireLastArgs = new Map<string, unknown[]>()

  const ensureList = (event: string) => {
    if (typeof events[event] !== 'object') events[event] = []
    return events[event]
  }

  const autoFire = (event: string, listener: (...args: unknown[]) => unknown) => {
    if (AUTO_FIRE_EVENTS.includes(event) && autoFireLastArgs.has(event)) {
      void listener(...(autoFireLastArgs.get(event) as unknown[]))
    }
  }

  const bus: TavernEventBus = {
    events,
    on(event, listener) {
      if (event === undefined) {
        reportError(new Error('EventEmitter: Cannot listen to undefined event'))
        return
      }
      ensureList(event).push(listener)
      autoFire(event, listener)
    },
    makeFirst(event, listener) {
      const list = ensureList(event)
      const index = list.indexOf(listener)
      if (index > -1) list.splice(index, 1)
      list.unshift(listener)
      autoFire(event, listener)
    },
    makeLast(event, listener) {
      const list = ensureList(event)
      const index = list.indexOf(listener)
      if (index > -1) list.splice(index, 1)
      list.push(listener)
      autoFire(event, listener)
    },
    removeListener(event, listener) {
      const list = events[event]
      if (typeof list !== 'object') return
      const index = list.indexOf(listener)
      if (index > -1) list.splice(index, 1)
    },
    async emit(event, ...args) {
      const list = events[event]
      // 与 ST 一致：无监听器也要落到 autoFireLastArgs（晚订阅补发依据），不提前返回。
      if (typeof list === 'object') {
        for (const listener of list.slice()) {
          try {
            await listener(...args)
          } catch (error) {
            reportError(error)
          }
        }
      }
      if (AUTO_FIRE_EVENTS.includes(event)) autoFireLastArgs.set(event, args)
    },
    emitAndWait(event, ...args) {
      const list = events[event]
      if (typeof list === 'object') {
        for (const listener of list.slice()) {
          try {
            listener(...args)
          } catch (error) {
            reportError(error)
          }
        }
      }
      if (AUTO_FIRE_EVENTS.includes(event)) autoFireLastArgs.set(event, args)
    }
  }

  return bus
}
