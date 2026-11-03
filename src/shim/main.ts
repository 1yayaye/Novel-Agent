/**
 * src/shim/main.ts
 *
 * 酒馆运行时兼容层页面入口（esbuild 浏览器构建目标，产物 out/shim/，由 WinUI 宿主以
 * https://tavern-shim/ 虚拟主机加载）。职责只有装配：复用渲染层同一套 WebView2 传输、
 * 内置完整 jQuery（ADR-0010：stub 不可行）、装 /version fetch 门面、发布全局对象，
 * 然后把启动交给内核；全部酒馆语义都在 src/shim/kernel 内。
 */

import $ from 'jquery'
import { WebView2Transport } from '../shared/platform-bridge/transport.js'
import { createTavernShimKernel } from './kernel/index.js'

const ST_VERSION = '1.18.0'

/** 脚本探测 /version 得 window.versionNumber（inject.js:3241-3249），本页直接代答，不出网。 */
function installFetchFacade(): void {
  const realFetch = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === '/version') {
      return new Response(JSON.stringify({ pkgVersion: ST_VERSION }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return realFetch(input, init)
  }
}

async function main(): Promise<void> {
  const transport = new WebView2Transport(undefined, { defaultTimeoutMs: 15_000 })
  const kernel = createTavernShimKernel(
    {
      invoke: (channel, payload) => transport.invoke(channel, payload),
      onEvent: (channel, listener) => {
        transport.on(channel, listener)
      }
    },
    {
      $,
      stVersion: ST_VERSION,
      scriptHost: {
        injectInlineScript: (id, code) => {
          // 远程注入脚本按原文执行（ADR-0010 §2：不改写、不进模型上下文）
          const element = document.createElement('script')
          element.id = id
          element.textContent = code
          document.body.appendChild(element)
        }
      }
    }
  )

  // 全局对象先于内核启动装配：远程脚本注入发生在 boot() 内部
  kernel.exposeGlobals(window as unknown as Record<string, unknown>)
  // module_imported 静态模块文件（out/shim/scripts/*.js）从这里取语义导出
  ;(globalThis as unknown as Record<string, unknown>).__novelAgentTavernShim = kernel.internalModules
  installFetchFacade()

  try {
    await kernel.boot()
  } catch (error) {
    await transport
      .invoke('tavern.shim.report', {
        diagnostics: [{ kind: 'boot', detail: `兼容层启动失败: ${String(error)}`, at: Date.now() }]
      })
      .catch(() => {})
  }
}

void main()
