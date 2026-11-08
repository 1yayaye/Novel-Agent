/**
 * @vitest-environment jsdom
 *
 * 酒馆运行时兼容层仿真层端到端（Node 脚本宿主，jsdom + 完整 jQuery）。
 *
 * 用与 SPreset 相同的机制（getScriptId 注册、<script type=module> 通道 + getter 容器、
 * globalThis.fetch 包装、事件监听改写）验证仿真层可承载引导脚本与远程注入脚本的完整链路：
 * 注册 → 正则绑定 → wire 级请求改写。离线确定性的机制覆盖；真实 inject.js 的联网验证
 * 在 tests/tavern-shim-meowssiah.test.ts（golden）。
 */
import { describe, expect, it } from 'vitest'

import { createNodeShimHost } from './tavern-shim-node-host'
import type { TavernBootstrapState } from '../src/shim/kernel'

// Meowssiah 引导脚本的机制等价物：注册自身 id 到正则绑定锁定面
const BOOTSTRAP_SCRIPT = `
$(() => {
  SillyTavern.extensionSettings.regexBinding_scriptId = getScriptId();
});
`

// 远程注入脚本的机制等价物：importFromModule 通道 + module_imported 监听器 monkey-patch
// + CHAT_COMPLETION_SETTINGS_READY 事件改写 + generate 请求 fetch 包装改写
const REMOTE_SCRIPT = `
const ctx = SillyTavern.getContext();

function injectScriptRaw(id, content) {
  const script = document.createElement('script');
  script.id = id;
  script.type = 'module';
  script.textContent = content;
  document.body.appendChild(script);
}

function importFromModule(container, imports) {
  let injectContent = '';
  for (const importItem of imports) {
    injectContent += 'import { ' + importItem.items.join(', ') + ' } from "' + importItem.from + '.js";\\n';
  }
  injectContent += '\\nconst ' + container + ' = {};';
  for (const importItem of imports) {
    for (const item of importItem.items) {
      injectContent += '\\nObject.defineProperty(' + container + ", '" + item + "', { enumerable: true, get: () => " + item + ' });';
    }
  }
  injectContent += '\\nwindow.' + container + ' = ' + container + ';\\n';
  injectContent += "ctx.eventSource.emit('module_imported', { id: '" + container + "', imports: " + container + ' });';
  injectScriptRaw(container + '_imports', injectContent);
}

importFromModule('SPresetImports', [
  { items: ['promptManager', 'MessageCollection', 'Message'], from: './scripts/openai' },
  { items: ['streamingProcessor'], from: './script' }
]);

ctx.eventSource.on('module_imported', (data) => {
  if (data.id !== 'SPresetImports') return;
  const originalPreparePrompt = SPresetImports.promptManager.preparePrompt;
  SPresetImports.promptManager.preparePrompt = function (prompt, original) {
    const result = originalPreparePrompt.apply(this, [prompt, original]);
    result.content = '[monkey-patched] ' + result.content;
    return result;
  };
});

ctx.eventSource.on(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY, (data) => {
  data.stop = ['SIM_EVENT_STOP'];
});

const originalFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  if (String(input).includes('/api/backends/chat-completions/generate')) {
    const request = JSON.parse(init.body);
    request.stop = [...(request.stop || []), 'SIM_FETCH_STOP'];
    init = { ...init, body: JSON.stringify(request) };
  }
  return originalFetch.apply(this, [input, init]);
};
`

function createBridge(state: Partial<TavernBootstrapState>, remoteBodies: Record<string, string>) {
  const bootstrap: TavernBootstrapState = {
    executionAllowed: true,
    preset: { id: 'p', name: '仿真预设' },
    remoteScripts: [],
    presetScripts: [],
    chatCompletionSettings: null,
    extensionSettings: null,
    ...state
  }
  const respondPayloads: unknown[] = []
  const pushListeners = new Map<string, (payload: unknown) => void>()
  return {
    respondPayloads,
    dispatchRewrite: async (requestId: string, payload: unknown) => {
      await pushListeners.get('tavern:rewrite-request')?.({ requestId, payload })
    },
    bridge: {
      async invoke(channel: string, payload?: unknown) {
        if (channel === 'tavern.state.get') return bootstrap
        if (channel === 'tavern.script.fetch') {
          const url = (payload as { url: string }).url
          return remoteBodies[url] !== undefined ? { text: remoteBodies[url] } : { error: `下载失败: ${url}` }
        }
        if (channel === 'tavern.rewrite.respond') respondPayloads.push((payload as { payload: unknown }).payload)
        return { ok: true }
      },
      onEvent(channel: string, listener: (payload: unknown) => void) {
        pushListeners.set(channel, listener)
      }
    }
  }
}

describe('仿真层：引导脚本 + 远程注入脚本完整链路', () => {
  it('注册（getScriptId）→ 正则绑定 → 模块通道 monkey-patch → wire 级改写（事件 + fetch 包装）', async () => {
    const remoteUrl = 'https://cdn.example/inject.js'
    const harness = createBridge({
      presetScripts: [{ id: 'helper-77', name: 'SPreset', content: BOOTSTRAP_SCRIPT }],
      remoteScripts: [remoteUrl],
      chatCompletionSettings: { prompts: [{ identifier: 'main', role: 'system', content: '主提示词' }] },
      extensionSettings: { regex: [], regexBinding_scriptId: '', preset_allowed_regex: { openai: [] } }
    }, { [remoteUrl]: REMOTE_SCRIPT })

    const host = createNodeShimHost(harness.bridge)
    await host.kernel.boot()
    await host.flushModuleScripts()

    const ctx = host.kernel.getContext()

    // 1. 注册与正则绑定：引导脚本把自身 id 登记进正则绑定锁定面
    expect((ctx.extensionSettings as Record<string, unknown>).regexBinding_scriptId).toBe('helper-77')

    // 2. 模块通道：生成脚本按 getter 容器暴露导出面（挂在页面 window），且监听器完成了 monkey-patch
    const imports = (globalThis as unknown as { window: Record<string, unknown> }).window.SPresetImports as Record<string, unknown>
    expect(imports).toBeTruthy()
    const patchedManager = imports.promptManager as { preparePrompt: (...args: unknown[]) => unknown }
    // 补丁打在共享导出面对象上：内核与脚本两侧同时可见（stable-reference 语义）
    expect(patchedManager.preparePrompt).toBe(host.kernel.internalModules.promptManager.preparePrompt)
    const prepared = patchedManager.preparePrompt({ identifier: 'main', content: '正文', role: 'system' }) as { content: string }
    expect(prepared.content).toBe('[monkey-patched] 正文')

    // 3. wire 级改写：事件监听器 + fetch 包装两层都落在最终回传载荷上
    await harness.dispatchRewrite('req-1', { messages: [{ role: 'user', content: '写一段' }], stop: [] })
    const responded = harness.respondPayloads[0] as Record<string, unknown>
    expect(responded.stop).toEqual(['SIM_EVENT_STOP', 'SIM_FETCH_STOP'])

    // 无未实现 API 缺口（脚本全程未触雷）
    expect(host.kernel.diagnostics().filter((entry) => entry.kind === 'unimplemented-api')).toEqual([])
  }, 15000)
})
