/**
 * src/shim/kernel/stubs.ts
 *
 * 兼容层未实现 API 的桩工厂。既定决策：未实现 API 抛错并落诊断——脚本调用缺口时
 * 立刻得到明确失败与诊断记录，而不是拿到伪造数据静默走偏。
 *
 * ShimDiagnostic 的形状（kind 联合）由 src/shared/contracts/system.ts 的
 * ShimDiagnosticSchema 唯一拥有：sidecar 落盘与渲染层展示共用同一 schema，内核只是生产者。
 */

import type { ShimDiagnostic } from '../../shared/contracts/system.js'

export type { ShimDiagnostic }

export type DiagnosticRecorder = (kind: ShimDiagnostic['kind'], detail: string) => void

/** 调用即抛错的未实现 API。错误信息稳定包含 API 名，便于脚本侧与诊断侧定位。 */
export function unimplemented(api: string, record: DiagnosticRecorder): (...args: unknown[]) => never {
  return (...args: unknown[]) => {
    void args
    record('unimplemented-api', `未实现的酒馆 API 被调用: ${api}`)
    throw new Error(`兼容层未实现该酒馆 API: ${api}`)
  }
}

/**
 * 酒馆助手脚本变量存储（最小真实语义）：按 script_id 分桶的键值面，覆盖 SPreset
 * 正则绑定的读写路径（loadLockedRegexes 经 getVariables({type:'script'}) 读取，
 * inject.js:6248）。消息函数语义属后续票据，仍为未实现桩。
 */
export function createTavernHelperVariablesStore(): {
  getVariables(input?: { type?: string; script_id?: string }): Record<string, unknown>
  replaceVariables(input: { type?: string; script_id?: string; variables?: Record<string, unknown> }): void
  insertOrAssignVariables(input: { type?: string; script_id?: string; variables?: Record<string, unknown> }): void
  deleteVariable(input: { type?: string; script_id?: string; name?: string }): void
} {
  const buckets = new Map<string, Record<string, unknown>>()
  const bucketOf = (input?: { type?: string; script_id?: string }): Record<string, unknown> => {
    const key = input?.type === 'script' ? `script:${input.script_id ?? ''}` : 'global'
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {}
      buckets.set(key, bucket)
    }
    return bucket
  }
  return {
    getVariables: (input) => ({ ...bucketOf(input) }),
    replaceVariables: (input) => {
      const bucket = bucketOf(input)
      for (const key of Object.keys(bucket)) delete bucket[key]
      Object.assign(bucket, input.variables ?? {})
    },
    insertOrAssignVariables: (input) => {
      Object.assign(bucketOf(input), input.variables ?? {})
    },
    deleteVariable: (input) => {
      if (input.name !== undefined) delete bucketOf(input)[input.name]
    }
  }
}

/**
 * 酒馆助手函数面（票据 T5）：变量与消息函数子集为真实实现——内核持同步镜像
 * （酒馆助手语义是同步调用，inject.js:6248 立即读回），每次写操作经 deps 回调
 * 写穿透到 sidecar（tavern.vars.write / tavern.messages.write）持久化，boot 时随
 * 引导状态注水。triggerSlash 仍为未实现桩（票据 T3 既定决策：抛错并落诊断）。
 * getScriptId 是真实实现，由内核按当前脚本 id 提供，不在此列。
 */
export interface TavernHelperStubDeps {
  variables: ReturnType<typeof createTavernHelperVariablesStore>
  /** ctx.chat 的同一数组引用：消息函数子集在它之上就地读写（脚本可直接改写 chat[i]）。 */
  chat: Record<string, unknown>[]
  writeVariables: (payload: Record<string, unknown>) => void
  writeMessages: (payload: Record<string, unknown>) => void
}

/** 楼层字段子集（docs/tavern-shim-interface.md §1 chat 元素形状）。 */
type ChatFloor = { mes: string; is_user: boolean; is_system: boolean; swipe_id: number }

const asFloor = (raw: Record<string, unknown>): ChatFloor => ({
  mes: String(raw.mes ?? ''),
  is_user: raw.is_user === true,
  is_system: raw.is_system === true,
  swipe_id: Number(raw.swipe_id) || 0
})

export function createTavernHelperStub(record: DiagnosticRecorder, deps: TavernHelperStubDeps): Record<string, (...args: unknown[]) => unknown> {
  const { variables, chat, writeVariables, writeMessages } = deps
  const syncVariableWrite = (payload: Record<string, unknown>) => {
    try {
      writeVariables(payload)
    } catch (error) {
      record('script-warning', `变量状态写穿透失败: ${String(error)}`)
    }
  }
  return {
    getVariables: (input?: unknown) => {
      try {
        return variables.getVariables(input as { type?: string; script_id?: string })
      } catch (error) {
        record('script-warning', `TavernHelper.getVariables 异常: ${String(error)}`)
        throw error
      }
    },
    replaceVariables: (input?: unknown) => {
      const inputRecord = (input ?? {}) as { variables?: Record<string, unknown>; type?: string; script_id?: string }
      variables.replaceVariables(inputRecord)
      syncVariableWrite({ op: 'replace', type: inputRecord.type, script_id: inputRecord.script_id, variables: inputRecord.variables ?? {} })
    },
    insertOrAssignVariables: (input?: unknown) => {
      const inputRecord = (input ?? {}) as { variables?: Record<string, unknown>; type?: string; script_id?: string }
      variables.insertOrAssignVariables(inputRecord)
      syncVariableWrite({ op: 'insertOrAssign', type: inputRecord.type, script_id: inputRecord.script_id, variables: inputRecord.variables ?? {} })
    },
    deleteVariable: (input?: unknown) => {
      const inputRecord = (input ?? {}) as { name?: string; type?: string; script_id?: string }
      variables.deleteVariable(inputRecord)
      syncVariableWrite({ op: 'delete', type: inputRecord.type, script_id: inputRecord.script_id, name: inputRecord.name })
    },
    getChatMessages: () => chat.map((floor, message_id) => ({ ...floor, message_id })),
    setChatMessages: (input?: unknown) => {
      const { message_id, message } = (input ?? {}) as { message_id?: unknown; message?: Record<string, unknown> }
      if (!Number.isInteger(message_id) || !message || typeof message !== 'object') {
        record('unimplemented-api', 'TavernHelper.setChatMessages 需要 { message_id, message }')
        throw new Error('TavernHelper.setChatMessages 需要 { message_id, message }')
      }
      const index = message_id as number
      const floor = chat[index] as Record<string, unknown> | undefined
      if (!floor) throw new Error(`TavernHelper.setChatMessages：楼层不存在: ${index}`)
      Object.assign(floor, message)
      writeMessages({ op: 'set', message_id: index, message: { ...floor } })
    },
    createChatMessages: (input?: unknown) => {
      const { messages } = (input ?? {}) as { messages?: Record<string, unknown> | Record<string, unknown>[] }
      const list = (Array.isArray(messages) ? messages : messages ? [messages] : []).map(asFloor)
      for (const floor of list) {
        chat.push({ ...floor })
        writeMessages({ op: 'create', message: { ...floor } })
      }
    },
    deleteChatMessages: (input?: unknown) => {
      const { message_id } = (input ?? {}) as { message_id?: unknown }
      if (!Number.isInteger(message_id)) {
        record('unimplemented-api', 'TavernHelper.deleteChatMessages 需要 { message_id }')
        throw new Error('TavernHelper.deleteChatMessages 需要 { message_id }')
      }
      chat.splice(message_id as number, 1)
      writeMessages({ op: 'delete', message_id })
    },
    triggerSlash: unimplemented('TavernHelper.triggerSlash', record)
  }
}
