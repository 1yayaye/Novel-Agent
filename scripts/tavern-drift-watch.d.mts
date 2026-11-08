// 类型声明：漂移哨兵的纯比对逻辑（供 tests/tavern-drift-watch.test.ts 与未来调用方使用）。
export interface DriftChange {
  kind: 'script-content' | 'script-new' | 'script-removed' | 'tavern-helper-release'
  [key: string]: unknown
}
export interface DriftReport {
  drift: boolean
  changes: DriftChange[]
}
export function computeDrift(baseline: unknown, current: unknown): DriftReport
