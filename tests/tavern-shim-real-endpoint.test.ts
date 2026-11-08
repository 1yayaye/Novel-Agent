/**
 * @vitest-environment jsdom
 *
 * 真实端点端到端（显式运行，消耗 1 次真实调用）：Meowssiah 直通路径 + 兼容层在环 +
 * 真实模型应答——验证模型在「伪造 few-shot + 诱饵 context + tool_choice auto」引导下
 * 发起 soliumbra_reply 工具调用，且聊天流把工具参数解析为最终正文。
 *
 * 默认跳过：设 NOVEL_AGENT_REAL_ENDPOINT_TESTS=1 才运行，避免测试套件静默消耗调用。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  REMOTE_INJECT_URL,
  remoteInjectReachable,
  runGoldenPassthrough,
  type GoldenPassthroughResult
} from './tavern-shim-golden-harness'

// 与 tests/meowssiah-real-chat.test.ts 同源的远程端点与凭据
const BASE_URL = 'https://gcli.ggchan.dev/v1'
const API_KEY = 'gg-gcli-w4Me7HTQ3gPUQlPuvckzesJgktT-GRgXr1EQsUBr_44'
const MODEL = 'pg-gemini-3.8-flash'

function extractSpresetFeatures(): Record<string, unknown> {
  const fixtureDir = join(process.cwd(), 'tests/fixtures/tavern-presets')
  const fixture = JSON.parse(readFileSync(join(fixtureDir, 'Meowssiah_1.9.12.json'), 'utf8')) as {
    prompts?: { name?: string; content?: string }[]
  }
  const block = (fixture.prompts ?? []).find((b) => b.name === 'SPreset配置' || b.name === 'SPresetSettings')
  const content = block?.content ?? ''
  return JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1)) as Record<string, unknown>
}

describe.skipIf(!remoteInjectReachable || process.env.NOVEL_AGENT_REAL_ENDPOINT_TESTS !== '1')(
  `真实端点端到端：Meowssiah 直通路径（消耗 1 次真实调用，模型 ${MODEL}）`,
  () => {
    let result: GoldenPassthroughResult
    const capturedRequests: Record<string, unknown>[] = []
    let restoreFetch: (() => void) | null = null

    beforeAll(async () => {
      const features = extractSpresetFeatures()
      const logUpload = features.LogUpload as { enabled?: boolean } | undefined
      if (logUpload) logUpload.enabled = false
      // fetch 抓包（酒馆控制台等价物）：真实端点不走本地 mock，只能拦全局 fetch
      const originalFetch = globalThis.fetch.bind(globalThis)
      globalThis.fetch = async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : String(input?.url ?? '')
        let body: Record<string, unknown> = {}
        const rawBody = init?.body ?? input?.body
        if (typeof rawBody === 'string') {
          try { body = JSON.parse(rawBody) } catch { /* 非 JSON 体 */ }
        }
        const response = await originalFetch(input, init)
        if (url.includes('/chat/completions')) capturedRequests.push(body)
        return response
      }
      restoreFetch = () => { globalThis.fetch = originalFetch }
      result = await runGoldenPassthrough({
        presetFile: 'Meowssiah_1.9.12.json',
        userMessage: '你好，这是测试文本',
        realEndpoint: { baseUrl: BASE_URL, apiKey: API_KEY, model: MODEL },
        completionTimeoutMs: 180000,
        beforeSend: () => {
          const editorBridge = (globalThis as unknown as { window: Record<string, unknown> }).window.SPresetEditorBridge as {
            commitBindings?: (data: unknown) => { valid: boolean; errors?: string[] }
          } | undefined
          expect(editorBridge?.commitBindings, '远程注入脚本应暴露 SPresetEditorBridge').toBeTruthy()
          const commit = editorBridge!.commitBindings!({ features })
          expect(commit.valid, `commitBindings 失败: ${commit.errors?.join('; ')}`).toBe(true)
        }
      })
      writeFileSync(join(result.traceDir, '05_real_endpoint_note.json'), JSON.stringify({
        endpoint: BASE_URL,
        model: MODEL,
        userMessage: '你好，这是测试文本',
        finalState: result.finalState,
        finalContentPreview: result.finalContent.slice(0, 200),
        capturedRequests: capturedRequests.length
      }, null, 2), 'utf8')
    }, 240000)

    afterAll(() => {
      result?.dispose()
      restoreFetch?.()
    })

    it('单次请求完成：诱饵结构 + auto 引导下模型发起 soliumbra_reply 并解析为正文', () => {
      expect(result.finalState).toBe('completed')
      expect(capturedRequests.length).toBe(1)
      const payload = capturedRequests[0] as { messages?: unknown[]; tools?: { function: { name: string } }[]; tool_choice?: unknown }
      expect(payload.messages).toHaveLength(8)
      expect(payload.tools?.map((t) => t.function.name)).toContain('context')
      expect(payload.tools?.map((t) => t.function.name)).toContain('soliumbra_reply')
      expect(payload.tool_choice).toBe('auto')
      // 模型应答被解析为正文（soliumbra_reply 的 game_content 等参数），非空
      expect(result.finalContent.length).toBeGreaterThan(0)
    })
  }
)
