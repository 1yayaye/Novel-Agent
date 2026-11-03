/**
 * tests/tavern-shim-node-host.ts
 *
 * 酒馆运行时兼容层的 Node 脚本宿主（测试基础设施）。与 WebView2 页面宿主同约定：
 * - exposeGlobals 的 target 就是脚本运行的全局作用域（这里取 vitest jsdom 环境的 globalThis），
 *   脚本经间接求值在全局作用域执行——脚本对 globalThis.fetch 的包装因此对内核可见；
 * - <script type="module">（SPreset 的 importFromModule 产物，inject.js:99-128）在真实浏览器里
 *   延迟到当前任务之后执行，宿主据此把模块脚本排队并在宏任务里求值，保证脚本先注册
 *   module_imported 监听器再收到事件；
 * - 模块解析：`import {...} from "./scripts/openai.js"` 等路径映射到内核 internalModules 的
 *   语义导出面（docs/tavern-shim-interface.md §5），与构建脚本为页面宿主生成的静态
 *   re-export 文件同构。
 */
import { runInThisContext } from 'node:vm'
import $ from 'jquery'
import {
  createTavernShimKernel,
  type TavernShimBridge,
  type TavernShimKernel,
  type KernelOptions
} from '../src/shim/kernel'

/**
 * 以经典脚本语义执行代码（不是 eval）：脚本顶层 let/const 需要进入全局词法环境并被
 * 后续脚本看到（inject.js 的 `const ctx`、生成模块的 `const SPresetImports` 依赖这一点）；
 * eval 的顶层 const 是临时的，vm.runInThisContext 与浏览器 <script> 同语义。
 */
function runAsScript(code: string, filename: string): void {
  runInThisContext(code, { filename })
}

export interface NodeShimHost {
  kernel: TavernShimKernel
  /** 等待模块脚本队列清空（含 MutationObserver 投递与 ready 回调的异步时序）。 */
  flushModuleScripts(maxWaitMs?: number): Promise<void>
}

/** 内核语义导出面 → importFromModule 的相对路径（inject.js:3250-3277）。 */
function resolveModuleFace(kernel: TavernShimKernel, from: string): Record<string, unknown> {
  const path = from.replace(/^\.\//, '').replace(/\.js$/, '')
  const mods = kernel.internalModules
  switch (path) {
    case 'scripts/openai':
      return {
        promptManager: mods.promptManager,
        Message: mods.Message,
        MessageCollection: mods.MessageCollection,
        sendOpenAIRequest: mods.sendOpenAIRequest
      }
    case 'script':
      return { streamingProcessor: mods.streamingProcessor, displayVersion: mods.displayVersion }
    case 'scripts/preset-manager':
      return { getPresetManager: mods.getPresetManager }
    case 'scripts/utils':
      return { equalsIgnoreCaseAndAccents: mods.equalsIgnoreCaseAndAccents, getSanitizedFilename: mods.getSanitizedFilename }
    default:
      throw new Error(`兼容层未仿真该内部模块路径: ${from}`)
  }
}

/** 模块脚本体改写：import 声明换成对宿主暂存面的解构（生成代码的其余部分逐字执行）。 */
function executeModuleScript(kernel: TavernShimKernel, code: string): void {
  const specs: Array<{ names: string[]; from: string }> = []
  const body = code.replace(
    /^import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["'];?\s*$/gm,
    (_match, names: string, from: string) => {
      specs.push({ names: names.split(',').map((name) => name.trim()).filter(Boolean), from })
      return ''
    }
  )
  const faces = specs.map((spec) => resolveModuleFace(kernel, spec.from))
  // 暂存面挂在 window（生成代码以 window.* 为全局面），测试与脚本同域可读
  const jsdomWindow = (globalThis as unknown as { window?: Record<string, unknown> }).window ?? (globalThis as unknown as Record<string, unknown>)
  const stash = jsdomWindow.__shimModuleFaces as unknown[] | undefined
  const faceSlots = Array.isArray(stash) ? stash : []
  faces.forEach((face, index) => { faceSlots[index] = face })
  jsdomWindow.__shimModuleFaces = faceSlots
  const prelude = specs
    .map((_spec, index) => `const { ${specs[index].names.join(', ')} } = window.__shimModuleFaces[${index}];`)
    .join('\n')
  // 模块脚本拥有独立词法作用域（浏览器 module 语义）：包进 IIFE——全局词法绑定（ctx 等）
  // 仍可解析，但模块自己的顶层 const 不与经典脚本的全局词法环境冲突。
  runAsScript(`(() => {\n${prelude}\n${body}\n})()`, 'shim-module')
}

export function createNodeShimHost(
  bridge: TavernShimBridge,
  options: Omit<KernelOptions, '$'> & { $?: unknown } = {}
): NodeShimHost {
  const kernel = createTavernShimKernel(bridge, {
    ...options,
    $: options.$ ?? $,
    // 引导脚本/远程脚本注入 = 经典脚本语义求值（与页面宿主的 <script> 同语义）
    scriptHost: options.scriptHost ?? { injectInlineScript: (_id, code) => { runAsScript(code, 'shim-injected-script') } }
  })
  const globals = globalThis as unknown as Record<string, unknown>

  // 无头 jQuery UI 等价物：排序面板存在性检查不崩即可（接口清单 §7）
  const jquery = options.$ ?? ($ as unknown as { fn: Record<string, unknown> })
  const jqueryFn = (jquery as { fn: Record<string, unknown> }).fn
  if (typeof jqueryFn.sortable !== 'function') {
    jqueryFn.sortable = function sortable(this: unknown) { return this }
  }

  // 脚本可见的宿主通知面：toastr 全局守卫（inject.js 经 globalThis.toastr 访问）
  if (typeof globals.toastr === 'undefined') {
    globals.toastr = Object.fromEntries(['info', 'success', 'warning', 'error'].map((level) => [level, () => {}]))
  }

  // jsdom 不实现 requestAnimationFrame；脚本用它合并 MutationObserver 抖动（inject.js:394）
  if (typeof globals.requestAnimationFrame !== 'function') {
    globals.requestAnimationFrame = (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 16) as unknown as number
    globals.cancelAnimationFrame = (handle: number) => clearTimeout(handle as unknown as NodeJS.Timeout)
  }

  // jsdom 不实现 iframe.sandbox（DOMTokenList）；远程注入脚本给编辑器 iframe 加 sandbox
  // 标记（inject.js:2986）。无头环境只需存在性等价：方法不抛、集合为空。
  const iframeProto = (globals.HTMLIFrameElement as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (iframeProto && !('sandbox' in iframeProto)) {
    Object.defineProperty(iframeProto, 'sandbox', {
      configurable: true,
      get() {
        const tokens = new Set<string>()
        return {
          add: (...names: string[]) => { for (const name of names) tokens.add(name) },
          remove: (...names: string[]) => { for (const name of names) tokens.delete(name) },
          toggle: (name: string) => (tokens.has(name) ? (tokens.delete(name), false) : (tokens.add(name), true)),
          contains: (name: string) => tokens.has(name)
        }
      }
    })
  }

  // Meowssiah 引导脚本在酒馆助手 iframe 中运行，injectScript(window.frameElement, ...) 沿
  // parent 链向上找 BODY；无头环境给一个挂在 body 上的替身，注入动作落到宿主文档（脚本
  // 元素带 src，实际执行由内核的远程脚本注入通道负责，DOM 层注入是幂等的公示行为）。
  try {
    const jsdomWindow = globals.window as unknown as Record<string, unknown>
    const body = (globals.document as { body?: unknown } | undefined)?.body
    if (jsdomWindow && body) {
      Object.defineProperty(jsdomWindow, 'frameElement', {
        configurable: true,
        value: { parentElement: body }
      })
    }
  } catch { /* 旧 jsdom 不可写时退化为引导脚本自身容错 */ }

  // 模块脚本拦截：importFromModule 把生成代码挂 <script type="module"> 后追加进 body
  const moduleQueue: string[] = []
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLScriptElement && node.type === 'module' && node.textContent) {
          moduleQueue.push(node.textContent)
        }
      }
    }
  })
  if (typeof globals.document !== 'undefined') {
    observer.observe(globals.document as unknown as Document, { childList: true, subtree: true })
  }

  kernel.exposeGlobals(globals)

  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  return {
    kernel,
    async flushModuleScripts(maxWaitMs = 3000) {
      const deadline = Date.now() + maxWaitMs
      let idleTicks = 0
      for (;;) {
        await tick()
        if (moduleQueue.length) {
          idleTicks = 0
          while (moduleQueue.length) {
            executeModuleScript(kernel, moduleQueue.shift() as string)
            await tick()
          }
          continue
        }
        // ready 回调（fetch /version 等）与 MutationObserver 投递都在宏/微任务里，连续
        // 若干空转后才视为静默；有硬超时兜底。
        if (++idleTicks >= 10 || Date.now() > deadline) return
      }
    }
  }
}
