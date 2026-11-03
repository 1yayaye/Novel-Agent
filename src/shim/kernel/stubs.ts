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
 * 酒馆助手变量/消息函数子集的桩：全部抛错（票据 T3 范围——变量与消息函数语义
 * 属后续票据）。getScriptId 是真实实现，由内核按当前脚本 id 提供，不在此列。
 */
export function createTavernHelperStub(record: DiagnosticRecorder): Record<string, (...args: unknown[]) => never> {
  const names = [
    'getVariables',
    'replaceVariables',
    'insertOrAssignVariables',
    'deleteVariable',
    'getChatMessages',
    'setChatMessages',
    'createChatMessages',
    'deleteChatMessages',
    'triggerSlash'
  ]
  return Object.fromEntries(names.map((name) => [name, unimplemented(`TavernHelper.${name}`, record)]))
}
