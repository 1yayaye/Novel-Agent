/**
 * @vitest-environment jsdom
 *
 * Golden 测试（票据 T8）：Izumi 1002 预设走直通路径。携带的「泉此方悬浮窗」是 UI 型
 * 酒馆助手脚本——悬浮窗渲染与聊天界面联动在无头兼容层 **UI 不可用**（脚本触到未仿真
 * 的聊天界面 API 后降级为 standalone 模式），golden 承诺的是它不破坏生成路径。
 *
 * 脚本内容里的远程 URL（tenor 动图、api.example.com）是资源引用噪声而非可执行脚本，
 * golden 网络策略拒绝拉取，按「拉取失败」落兼容层诊断（生产语义：公示清单 ≠ 必然可执行，
 * 失败可经日志面板重试）。
 */
import { describe, expect, it } from 'vitest'

import {
  expectGoldenPresetContent,
  runGoldenPassthrough
} from './tavern-shim-golden-harness'

const PRESET_FILE = 'Izumi 1002.json'

describe('golden：Izumi 1002 直通路径（悬浮窗 UI 不可用，生成路径不受影响）', () => {
  let result: Awaited<ReturnType<typeof runGoldenPassthrough>>

  it('脚本在兼容层执行并降级，生成完成且预设内容直通出网请求', { timeout: 120000 }, async () => {
    result = await runGoldenPassthrough({
      presetFile: PRESET_FILE,
      remoteScriptPolicy: () => false
    })

    // 直通路径：预设启用块内容按 ADR-0008 直接进入出网请求（不经 LLM 两阶段转换）
    expectGoldenPresetContent(result)

    // 生成完成；UI 脚本未造成改写超时或脚本告警中断
    expect(result.finalState).toBe('completed')
    expect(result.diagnostics.filter((entry) => entry.kind === 'rewrite-timeout')).toEqual([])

    // 「UI 不可用」的证据：脚本触到未仿真的聊天界面 API（unimplemented-api），降级存活
    const unimplemented = result.diagnostics.filter((entry) => entry.kind === 'unimplemented-api')
    expect(unimplemented.length).toBeGreaterThan(0)

    // 远程 URL 噪声按拉取失败落诊断，未静默
    const fetchFailed = result.diagnostics.filter((entry) => entry.kind === 'script-fetch-failed')
    expect(fetchFailed.length).toBeGreaterThan(0)
  }, 180000)
})
