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
 * 酒馆助手函数面：脚本变量四函数为最小真实实现（正则绑定依赖），消息函数与
 * 斜杠命令仍为未实现桩（票据 T3 既定决策：抛错并落诊断）。getScriptId 是真实实现，
 * 由内核按当前脚本 id 提供，不在此列。
 */
export function createTavernHelperStub(record: DiagnosticRecorder): Record<string, (...args: unknown[]) => unknown> {
  const variables = createTavernHelperVariablesStore()
  return {
    getVariables: (input?: unknown) => {
      try {
        return variables.getVariables(input as { type?: string; script_id?: string })
      } catch (error) {
        record('script-warning', `TavernHelper.getVariables 异常: ${String(error)}`)
        throw error
      }
    },
    replaceVariables: (input?: unknown) => variables.replaceVariables(input as { variables?: Record<string, unknown> }),
    insertOrAssignVariables: (input?: unknown) => variables.insertOrAssignVariables(input as { variables?: Record<string, unknown> }),
    deleteVariable: (input?: unknown) => variables.deleteVariable(input as { name?: string }),
    ...Object.fromEntries([
      'getChatMessages',
      'setChatMessages',
      'createChatMessages',
      'deleteChatMessages',
      'triggerSlash'
    ].map((name) => [name, unimplemented(`TavernHelper.${name}`, record)]))
  }
}
