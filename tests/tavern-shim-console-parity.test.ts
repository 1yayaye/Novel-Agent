/**
 * @vitest-environment jsdom
 *
 * 控制台对齐运行（非 CI 断言测试）：用与酒馆控制台抓包相同的消息原文「你好，这是测试文本」
 * 走 Meowssiah 直通路径，落盘出网请求（03_outgoing_request.json）供与
 * 小猫之神酒馆控制台信息.txt 逐项比对。
 *
 * 关键：提交预设作者随预设下发的真实 SPreset 编辑器配置（「SPreset配置」块内嵌 JSON，
 * 含 FinalRequestProcessing 9985 字符脚本、ChatSquash、RegexBinding、ToolBindings 等）
 * ——酒馆里的伪造初始化对话与诱饵 context 工具正是这套绑定驱动的。仅关闭
 * LogUpload（作者的日志外传遥测，与请求体内容无关），其余原样。
 */
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  FIXTURES_DIR,
  REMOTE_INJECT_URL,
  remoteInjectReachable,
  runGoldenPassthrough,
  type GoldenPassthroughResult
} from './tavern-shim-golden-harness'

/** 从预设 fixture 原文提取「SPreset配置」块内嵌的编辑器配置 JSON。 */
function extractSpresetFeatures(): Record<string, unknown> {
  const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, 'Meowssiah_1.9.12.json'), 'utf8')) as {
    prompts?: { name?: string; content?: string }[]
  }
  const block = (fixture.prompts ?? []).find((b) => b.name === 'SPreset配置' || b.name === 'SPresetSettings')
  expect(block?.content, '预设应携带「SPreset配置」块').toBeTruthy()
  const start = block!.content!.indexOf('{')
  const end = block!.content!.lastIndexOf('}')
  expect(start, '配置块应含 JSON').toBeGreaterThanOrEqual(0)
  return JSON.parse(block!.content!.slice(start, end + 1)) as Record<string, unknown>
}

describe.skipIf(!remoteInjectReachable)(`控制台对齐：Meowssiah 直通路径（消息原文 + 预设作者真实绑定）`, () => {
  let result: GoldenPassthroughResult

  beforeAll(async () => {
    const features = extractSpresetFeatures()
    result = await runGoldenPassthrough({
      presetFile: 'Meowssiah_1.9.12.json',
      userMessage: '你好，这是测试文本',
      model: 'pg-gemini-3.8-flash',
      beforeSend: () => {
        // 关闭作者的日志外传遥测（LogUpload.enabled 默认 true，接口清单已记录）；
        // 它只外传请求日志，不影响请求体，控制台比对不依赖它。
        const logUpload = features.LogUpload as { enabled?: boolean } | undefined
        if (logUpload) logUpload.enabled = false
        const editorBridge = (globalThis as unknown as { window: Record<string, unknown> }).window.SPresetEditorBridge as {
          commitBindings?: (data: unknown) => { valid: boolean; errors?: string[] }
        } | undefined
        expect(editorBridge?.commitBindings, '远程注入脚本应暴露 SPresetEditorBridge').toBeTruthy()
        const commit = editorBridge!.commitBindings!({ features })
        expect(commit.valid, `commitBindings 失败: ${commit.errors?.join('; ')}`).toBe(true)
      }
    })
    writeFileSync(join(result.traceDir, '05_console_parity_note.json'), JSON.stringify({
      userMessage: '你好，这是测试文本',
      bindings: '预设「SPreset配置」块内嵌的真实编辑器配置（LogUpload 已关）',
      compareAgainst: 'C:/Users/10993/Desktop/小猫之神酒馆控制台信息.txt'
    }, null, 2), 'utf8')
  }, 180000)

  afterAll(() => {
    result?.dispose()
  })

  it('生成完成且抓到出网请求', () => {
    expect(result.finalState).toBe('completed')
    expect(result.capturedRequests.length).toBeGreaterThan(0)
  })
})
