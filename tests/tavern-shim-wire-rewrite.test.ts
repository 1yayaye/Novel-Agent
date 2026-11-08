import { describe, expect, it } from 'vitest'

import { createTavernShimKernel, type TavernBootstrapState } from '../src/shim/kernel'

/**
 * wire 级改写往返的页面 fetch 覆写通道（docs/tavern-shim-interface.md §6/§7）。
 *
 * 接线顺序（与酒馆一致）：
 * 1. 内核把 wire 载荷经 CHAT_COMPLETION_SETTINGS_READY 发给脚本（事件级改写，载荷同引用）；
 * 2. 再以 `/api/backends/chat-completions/generate` 走页面 fetch——脚本对 globalThis.fetch 的
 *    包装（日志抓取、「最终请求处理」脚本改请求体，inject.js:2477-2550）在此生效；
 * 3. 内核 fetch 实现接住（可能被改写过的）请求体并回传宿主；脚本包装抛错时回传原载荷并落告警。
 */

function createKernelHarness(options: { presetScripts?: { id: string; name: string; content: string }[] } = {}) {
  const bootstrap: TavernBootstrapState = {
    executionAllowed: true,
    preset: { id: 'p', name: '样例' },
    remoteScripts: [],
    presetScripts: options.presetScripts ?? [],
    chatCompletionSettings: null,
    extensionSettings: null
  }
  const respondPayloads: unknown[] = []
  const pushListeners = new Map<string, (payload: unknown) => void>()
  // 与页面宿主同约定：全局面就是脚本运行的全局（exposeGlobals 的 target），脚本经
  // 间接求值在全局作用域执行——globalThis.fetch 的包装因此对内核可见。
  const target = globalThis as unknown as Record<string, unknown>
  const kernel = createTavernShimKernel({
    async invoke(channel: string, payload?: unknown) {
      if (channel === 'tavern.state.get') return bootstrap
      if (channel === 'tavern.rewrite.respond') respondPayloads.push((payload as { payload: unknown }).payload)
      return { ok: true }
    },
    onEvent(channel, listener) {
      pushListeners.set(channel, listener)
    }
  }, {
    scriptHost: { injectInlineScript: (_id, code) => { (0, eval)(code) } }
  })
  kernel.exposeGlobals(target)
  return {
    kernel,
    target,
    respondPayloads,
    /** 宿主推送一条 rewrite-request（与 sidecar 的 tavern:rewrite-request 推送同形）。 */
    dispatchRewrite: async (requestId: string, payload: unknown) => {
      await pushListeners.get('tavern:rewrite-request')?.({ requestId, payload })
    }
  }
}

describe('shim 内核：页面 fetch 覆写通道', () => {
  it('exposeGlobals 安装内核 fetch：/version 返回 pkgVersion，generate 端点接住 JSON 请求体', async () => {
    const { kernel, target } = createKernelHarness()
    await kernel.boot()
    const pageFetch = target.fetch as (input: string, init?: { body?: string; method?: string }) => Promise<Response>
    expect(typeof pageFetch).toBe('function')

    const version = await (await pageFetch('/version')).json() as { pkgVersion: string }
    expect(version.pkgVersion).toBe('1.18.0')

    const generate = await pageFetch('/api/backends/chat-completions/generate', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: '写一段' }] })
    })
    expect(generate.ok).toBe(true)
  })

  it('改写往返：事件改写后经页面 fetch 通道，「最终请求处理」包装改写的请求体回传宿主', async () => {
    // 仿 SPreset fetch 包装：拦截 generate 请求并改写 body（inject.js:2477-2490 语义）
    const bootstrapScript = `
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async function (input, init) {
        if (String(input).includes('/api/backends/chat-completions/generate')) {
          const request = JSON.parse(init.body);
          request.stop = ['GOLDEN_STOP'];
          init = { ...init, body: JSON.stringify(request) };
        }
        return originalFetch.apply(this, [input, init]);
      };
    `
    const { kernel, target, respondPayloads, dispatchRewrite } = createKernelHarness({
      presetScripts: [{ id: 'helper-1', name: 'SPreset', content: bootstrapScript }]
    })
    await kernel.boot()

    const wirePayload = { messages: [{ role: 'user', content: '写一段' }], stop: [] as string[] }
    kernel.eventBus.on('chat_completion_settings_ready', (payload) => {
      // 事件级改写：与酒馆一致，监听器改的就是即将 stringify 出网的对象
      ;(payload as { custom_prompt_post_processing: string }).custom_prompt_post_processing = 'merge'
    })
    await dispatchRewrite('req-1', wirePayload)

    const responded = respondPayloads[0] as Record<string, unknown>
    expect(responded.custom_prompt_post_processing).toBe('merge')
    expect(responded.stop).toEqual(['GOLDEN_STOP'])
  })

  it('脚本 fetch 包装抛错：回传原载荷并落告警诊断（照发语义在内核层立即生效）', async () => {
    const bootstrapScript = `
      globalThis.fetch = async function () { throw new Error('最终请求处理失败'); };
    `
    const { kernel, target, respondPayloads, dispatchRewrite } = createKernelHarness({
      presetScripts: [{ id: 'helper-1', name: 'SPreset', content: bootstrapScript }]
    })
    await kernel.boot()

    const wirePayload = { messages: [{ role: 'user', content: '写一段' }], stop: [] }
    await dispatchRewrite('req-2', wirePayload)
    expect(respondPayloads[0]).toEqual(wirePayload)
    expect(kernel.diagnostics().some((entry) => entry.kind === 'script-warning' && entry.detail.includes('最终请求处理失败'))).toBe(true)
  })

  it('并发改写往返按 requestId 归属：两个请求同时改写不串包（网关按连接串行、跨连接可并发）', async () => {
    // 仿 SPreset fetch 包装（inject.js:1662-1671）：解析请求体改写后以 new Headers(...)
    // 重建 init——标记头必须经 Headers 实例仍可归属；两个改写往返在途时互相交错，
    // 单槽共享会让先发的请求回传后发请求的 body。
    const bootstrapScript = `
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async function (input, init) {
        if (String(input).includes('/api/backends/chat-completions/generate')) {
          const request = JSON.parse(init.body);
          request.stop = ['STOP_' + request.messages[0].content];
          const headers = new Headers(init?.headers);
          init = { ...init, headers, body: JSON.stringify(request) };
        }
        return originalFetch.apply(this, [input, init]);
      };
    `
    const { kernel, respondPayloads, dispatchRewrite } = createKernelHarness({
      presetScripts: [{ id: 'helper-1', name: 'SPreset', content: bootstrapScript }]
    })
    await kernel.boot()

    const payloadA = { messages: [{ role: 'user', content: 'A' }], stop: [] as string[] }
    const payloadB = { messages: [{ role: 'user', content: 'B' }], stop: [] as string[] }
    await Promise.all([dispatchRewrite('req-a', payloadA), dispatchRewrite('req-b', payloadB)])

    expect(respondPayloads).toHaveLength(2)
    const stops = respondPayloads.map((payload) => (payload as { stop?: string[] }).stop).sort()
    expect(stops).toEqual([['STOP_A'], ['STOP_B']])
  })
})
