/**
 * @vitest-environment jsdom
 *
 * Golden 测试（票据 T8）：智脑-Z（10.1）-2 预设走直通路径——无脚本预设：不带门禁
 * 字段（导入原状、脚本执行默认拒绝），兼容层按门禁拒绝语义空转，生成路径完全不经
 * 脚本机制。UI 面无涉。
 */
import { describe, expect, it } from 'vitest'

import {
  expectGoldenPresetContent,
  runGoldenPassthrough
} from './tavern-shim-golden-harness'

const PRESET_FILE = '智脑-Z（10.1）-2.json'

describe('golden：智脑-Z 直通路径（无脚本预设，兼容层空转）', () => {
  let result: Awaited<ReturnType<typeof runGoldenPassthrough>>

  it('门禁拒绝空转，预设内容直通出网请求', { timeout: 120000 }, async () => {
    result = await runGoldenPassthrough({ presetFile: PRESET_FILE })

    // 无脚本预设不带门禁字段：默认未确认 → 兼容层引导按拒绝语义空转，无脚本注入
    expect(result.bootstrap.executionAllowed).toBe(false)
    expect(result.bootstrap.presetScripts).toEqual([])
    expect(result.bootstrap.remoteScripts).toEqual([])
    expect(result.diagnostics.some((entry) => entry.kind === 'boot' && entry.detail.includes('脚本执行被门禁拒绝'))).toBe(true)
    expect(result.diagnostics.filter((entry) => entry.kind === 'script-fetch-failed' || entry.kind === 'unimplemented-api')).toEqual([])

    // 直通路径：预设启用块内容按 ADR-0008 直接进入出网请求（不经 LLM 两阶段转换）
    expectGoldenPresetContent(result)

    // 生成完成
    expect(result.finalState).toBe('completed')
  }, 180000)
})
