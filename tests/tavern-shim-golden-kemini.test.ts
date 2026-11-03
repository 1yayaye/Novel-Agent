/**
 * @vitest-environment jsdom
 *
 * Golden 测试（票据 T8）：Kemini Dramatron v3.1 预设走直通路径。携带的「脚本3」是
 * 配置向导型酒馆助手脚本（首次使用引导、逐页配置预设条目）——向导 UI 在无头兼容层
 * **UI 不可用**（脚本探测不到可用的 TavernHelper API 后自行休眠），golden 承诺的是
 * 它不破坏生成路径。
 *
 * 脚本内容里的 http SVG 命名空间串不是远程脚本，tavern.script.fetch 仅允许 https，
 * 按「拉取失败」落兼容层诊断。
 */
import { describe, expect, it } from 'vitest'

import {
  expectGoldenPresetContent,
  runGoldenPassthrough
} from './tavern-shim-golden-harness'

const PRESET_FILE = 'Kemini_Dramatron_v3.1.json'

describe('golden：Kemini Dramatron 直通路径（配置向导 UI 不可用，生成路径不受影响）', () => {
  let result: Awaited<ReturnType<typeof runGoldenPassthrough>>

  it('脚本休眠不破坏生成，预设内容直通出网请求', { timeout: 120000 }, async () => {
    result = await runGoldenPassthrough({
      presetFile: PRESET_FILE,
      remoteScriptPolicy: () => false
    })

    // 直通路径：预设启用块内容按 ADR-0008 直接进入出网请求（不经 LLM 两阶段转换）
    expectGoldenPresetContent(result)

    // 生成完成；向导脚本休眠未造成改写超时或未实现 API 噪声
    expect(result.finalState).toBe('completed')
    expect(result.diagnostics.filter((entry) => entry.kind === 'rewrite-timeout')).toEqual([])
    expect(result.diagnostics.filter((entry) => entry.kind === 'unimplemented-api')).toEqual([])

    // 脚本内容里的 http URL 按仅允许 https 的语义落「拉取失败」诊断，未静默
    const fetchFailed = result.diagnostics.filter((entry) => entry.kind === 'script-fetch-failed')
    expect(fetchFailed.length).toBeGreaterThan(0)
  }, 180000)
})
