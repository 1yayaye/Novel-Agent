/**
 * @vitest-environment jsdom
 *
 * Golden 测试（票据 T8）：[主预设] V19.7.3 狐神抚 · 毓忻 走直通路径——双脚本预设：
 * 「【SoliUmbra】预设内置正则 v2」是 SPreset 系引导脚本（拉取远程 inject.js，按生产
 * 语义联网执行）；「🦊玄狐・狐神撫」是悬浮窗 UI 型脚本，悬浮窗渲染在无头兼容层
 * **UI 不可用**，golden 承诺它与引导脚本共存时不破坏生成路径。
 *
 * 玄狐脚本内容里的远程 URL（siliconflow、jina.ai、example.com、localhost 等）是示例与
 * 资源引用噪声而非引导代码，golden 网络策略只放行 inject.js，其余按「拉取失败」落
 * 兼容层诊断（生产语义：公示清单 ≠ 必然可执行，失败可经日志面板重试）。
 */
import { describe, expect, it } from 'vitest'

import {
  REMOTE_INJECT_URL,
  expectGoldenPresetContent,
  remoteInjectReachable,
  runGoldenPassthrough
} from './tavern-shim-golden-harness'

const PRESET_FILE = '[主预设] V19.7.3 狐神抚 · 毓忻.json'

describe.skipIf(!remoteInjectReachable)('golden：毓忻（狐神抚）直通路径（引导脚本 + 悬浮窗 UI 不可用）', () => {
  let result: Awaited<ReturnType<typeof runGoldenPassthrough>>

  it('引导脚本执行、悬浮窗脚本共存，预设内容直通出网请求', { timeout: 180000 }, async () => {
    result = await runGoldenPassthrough({
      presetFile: PRESET_FILE,
      remoteScriptPolicy: (url) => url === REMOTE_INJECT_URL
    })

    // 引导脚本注册：正则绑定锁定面登记了引导脚本自身身份。双脚本共享页面全局作用域
    // （与生产兼容层页一致），SoliUmbra 的登记在其 jQuery ready 回调里发生——届时
    // getScriptId 已指向最后注入的脚本（内核约定 currentScriptId 指向最近注入的引导
    // 脚本），故锁定面登记的是预设脚本身份之一而非必然首个。
    const registeredId = (result.host.kernel.getContext().extensionSettings as Record<string, unknown>).regexBinding_scriptId
    expect(result.preset.tavernScripts?.map((script) => script.id)).toContain(registeredId)

    // 远程注入脚本在仿真层完整运行：模块通道暴露、PromptManager 被其 monkey-patch
    expect((globalThis as unknown as { window: Record<string, unknown> }).window.SPresetImports).toBeTruthy()
    expect(String(result.host.kernel.internalModules.promptManager.preparePrompt))
      .toContain('ensureSPresetStructuredMessageContent')

    // 直通路径：预设启用块内容按 ADR-0008 直接进入出网请求（不经 LLM 两阶段转换）
    expectGoldenPresetContent(result)

    // 生成完成；双脚本共存未造成改写超时
    expect(result.finalState).toBe('completed')
    expect(result.diagnostics.filter((entry) => entry.kind === 'rewrite-timeout')).toEqual([])

    // 玄狐脚本里的噪声 URL 按网络策略拒绝拉取，落诊断且未静默
    const fetchFailed = result.diagnostics.filter((entry) => entry.kind === 'script-fetch-failed')
    expect(fetchFailed.length).toBeGreaterThan(0)
  }, 240000)
})
