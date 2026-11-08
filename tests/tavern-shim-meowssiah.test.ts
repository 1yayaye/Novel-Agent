/**
 * @vitest-environment jsdom
 *
 * Golden 测试（票据 T4，T8 收编进共用测试台）：Meowssiah 1.9.12 预设走直通路径——
 * 真实服务栈（导入器 → 预设库 → 上下文装配 → 模型网关）+ 酒馆运行时兼容层在环 +
 * fetch 抓包 + 编号 traces（tests/tavern-shim-golden-harness.ts）。
 *
 * 预设按静态导入（ADR-0008：预设正文直接作为消息发送，不经 LLM 两阶段转换），脚本执行
 * 门禁确认后，引导脚本与远程注入脚本（inject.js）按生产行为在兼容层仿真环境里执行；
 * 断言改写后的出网请求与酒馆行为对齐：预设内容进入请求、脚本改写（最终请求处理）落到请求体。
 *
 * 远程注入脚本按生产行为联网拉取；离线环境跳过本测试（确定性机制覆盖见
 * tests/tavern-shim-sim-run.test.ts）。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  REMOTE_INJECT_URL,
  expectGoldenPresetContent,
  remoteInjectReachable,
  runGoldenPassthrough,
  type GoldenPassthroughResult
} from './tavern-shim-golden-harness'

const FIXTURE_FILE = 'Meowssiah_1.9.12.json'

describe.skipIf(!remoteInjectReachable)(`golden：Meowssiah 直通路径（真实服务栈 + 兼容层在环 + 远程注入脚本 ${REMOTE_INJECT_URL}）`, () => {
  let result: GoldenPassthroughResult

  beforeAll(async () => {
    result = await runGoldenPassthrough({
      presetFile: FIXTURE_FILE,
      // SPreset 编辑器桥在远程注入脚本执行后才存在；发送前配置「最终请求处理」
      // （用户在预设面板配置的等价操作）
      beforeSend: () => {
        const editorBridge = (globalThis as unknown as { window: Record<string, unknown> }).window.SPresetEditorBridge as {
          commitBindings?: (data: unknown) => { valid: boolean; errors?: string[] }
        } | undefined
        expect(editorBridge?.commitBindings, '远程注入脚本应暴露 SPresetEditorBridge').toBeTruthy()
        const commit = editorBridge!.commitBindings!({
          features: {
            // SPreset「最终请求处理」契约：脚本收到 {request, provider, ...} 包装，
            // 原地修改 request 或返回 request（inject.js processSPresetFinalRequest）
            finalRequestProcessing: {
              enabled: true,
              script: '(args) => { args.request.stop = [...(args.request.stop || []), "GOLDEN_FETCH_STOP"]; return args.request; }'
            }
          }
        })
        expect(commit.valid, `commitBindings 失败: ${commit.errors?.join('; ')}`).toBe(true)
      }
    })

    // 编号 traces：改写证据（01-04 由测试台落盘）
    writeFileSync(join(result.traceDir, '05_rewrite_evidence.json'), JSON.stringify({
      regexBindingScriptId: (result.host.kernel.getContext().extensionSettings as Record<string, unknown>).regexBinding_scriptId,
      presetBootstrapId: result.preset.tavernScripts?.[0]?.id ?? null,
      promptManagerPatchedByInject: String(result.host.kernel.internalModules.promptManager.preparePrompt).includes('ensureSPresetStructuredMessageContent'),
      spresetImportsExposed: Boolean((globalThis as unknown as { window: Record<string, unknown> }).window.SPresetImports),
      finalState: result.finalState
    }, null, 2), 'utf8')
  }, 180000)

  afterAll(() => {
    result?.dispose()
  })

  it('引导脚本注册：正则绑定锁定面登记了引导脚本自身 id', () => {
    expect((result.host.kernel.getContext().extensionSettings as Record<string, unknown>).regexBinding_scriptId)
      .toBe(result.preset.tavernScripts?.[0]?.id ?? null)
  })

  it('远程注入脚本在仿真层完整运行：模块通道暴露、PromptManager 被其 monkey-patch', () => {
    expect((globalThis as unknown as { window: Record<string, unknown> }).window.SPresetImports).toBeTruthy()
    // inject.js 的 MacroNest 包装在 preparePrompt 函数体里（监听器可 toString，接口清单 §4）
    expect(String(result.host.kernel.internalModules.promptManager.preparePrompt)).toContain('ensureSPresetStructuredMessageContent')
  })

  it('直通路径：预设正文按 ADR-0008 直接进入出网请求（不经 LLM 两阶段转换）', () => {
    expectGoldenPresetContent(result)
  })

  it('脚本改写落进请求：「最终请求处理」追加的 stop 串出现在出网请求体', () => {
    const payload = result.capturedRequests.at(-1) as { stop?: string[] } | undefined
    expect(payload?.stop).toContain('GOLDEN_FETCH_STOP')
  })

  it('生成完成且出网请求带改写后的载荷', () => {
    expect(result.finalState).toBe('completed')
    expect(result.capturedRequests.length).toBeGreaterThan(0)
    const last = result.capturedRequests.at(-1) as { messages?: unknown[]; stop?: string[] } | undefined
    expect(Array.isArray(last?.messages)).toBe(true)
    expect(last?.stop).toContain('GOLDEN_FETCH_STOP')
  })
})
