import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseTavernPreset } from '../src/main/tavern-importer'

/**
 * 直通路径的运行时资产（票据 T4）：激活已确认的脚本型预设时，预设不经过 LLM 两阶段
 * 转换，块正文按 ADR-0008 直接作为消息发送；兼容层要承载脚本行为，就需要导入侧把
 * 酒馆助手引导脚本与预设级正则原文随预设记录保留下来，供 tavern-runtime 下发给 shim。
 *
 * 接缝：parseTavernPreset（导入公共边界）。
 */
const fixturesDir = join(process.cwd(), 'tests/fixtures/tavern-presets')

describe('导入侧运行时资产：酒馆助手引导脚本与预设正则', () => {
  it('真实预设：Meowssiah 保留启用的 SPreset 引导脚本与 14 条预设正则原文', () => {
    const preset = parseTavernPreset(
      readFileSync(join(fixturesDir, 'Meowssiah_1.9.12.json'), 'utf8'),
      'Meowssiah'
    )

    // 引导脚本：启用的酒馆助手脚本原文（id/name/content），供兼容层按原语义执行
    expect(preset.tavernScripts).toHaveLength(1)
    const bootstrap = preset.tavernScripts![0]
    expect(bootstrap.name).toBe('SPreset')
    expect(bootstrap.content).toContain('regexBinding_scriptId')
    expect(bootstrap.content).toContain('https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js')
    expect(bootstrap.id).toBeTruthy()

    // 预设级正则：原文逐条保留（字段面按 docs/tavern-shim-interface.md §2）
    expect(preset.regexScripts).toHaveLength(14)
    const first = preset.regexScripts![0] as Record<string, unknown>
    expect(first.id).toBe('1d78fce4-3e3c-4d8f-b9dc-f26555be0a6d')
    expect(first.scriptName).toBe('思维链标签转义')
    expect(typeof first.findRegex).toBe('string')
    expect(first.disabled).toBe(false)
  })

  it('停用的引导脚本不进入执行清单（远程 URL 公示不受影响）', () => {
    const source = {
      name: '停用脚本预设',
      prompts: [{ identifier: 'main', name: '主提示', role: 'system', content: '写小说正文', enabled: true }],
      extensions: {
        tavern_helper: {
          scripts: [
            { name: '停用引导', enabled: false, content: "fetch('https://example.com/inject.js')" }
          ]
        }
      }
    }
    const preset = parseTavernPreset(JSON.stringify(source), '停用脚本预设')
    expect(preset.tavernScripts).toEqual([])
    // 门禁公示清单仍枚举停用脚本中的远程 URL（T2 语义不变）
    expect(preset.remoteScripts).toEqual([{ url: 'https://example.com/inject.js', foundIn: ['停用引导'] }])
  })

  it('无脚本预设不带引导脚本清单；正则数据与脚本门禁无关，有则照常保留', () => {
    const zhinao = parseTavernPreset(
      readFileSync(join(fixturesDir, '智脑-Z（10.1）-2.json'), 'utf8'),
      '智脑-Z'
    )
    expect(zhinao.tavernScripts).toBeUndefined()
    expect(zhinao.scriptExecution).toBeUndefined()
    if (zhinao.regexScripts?.length) {
      expect(zhinao.regexScripts[0]).toHaveProperty('findRegex')
    }
  })

  it('运行时资产通过 NovelPromptPreset schema 往返校验', async () => {
    const { NovelPromptPresetSchema } = await import('../src/shared/prompt-settings')
    const preset = parseTavernPreset(
      readFileSync(join(fixturesDir, 'Meowssiah_1.9.12.json'), 'utf8'),
      'Meowssiah'
    )
    expect(NovelPromptPresetSchema.parse(preset)).toEqual(preset)
  })
})

// ---------------------------------------------------------------------------
// 下发与执行侧：tavern-runtime 把资产放进引导状态；shim 内核按序注入引导脚本。
// ---------------------------------------------------------------------------
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PromptSettingsStore } from '../src/main/prompt-store'
import { createTavernRuntime } from '../src/main/tavern-runtime'
import { createTavernShimKernel, type TavernBootstrapState } from '../src/shim/kernel'
import type { NovelPromptPreset, PresetStoreData } from '../src/shared/prompt-settings'

describe('tavern-runtime 下发运行时资产（直通路径状态桥）', () => {
  it('tavern.state.get 携带引导脚本清单；预设正则进入 chatCompletionSettings.extensions.regex_scripts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-assets-'))
    try {
      const preset: NovelPromptPreset = {
        ...parseTavernPreset(
          readFileSync(join(fixturesDir, 'Meowssiah_1.9.12.json'), 'utf8'),
          'Meowssiah'
        ),
        scriptExecution: { confirmed: true }
      }
      const promptStore = new PromptSettingsStore(dir)
      promptStore.save({ activePresetId: preset.id, presets: [preset], scriptExecutionEnabled: true })
      const runtime = createTavernRuntime({ promptStore })
      const channels = new Map<string, (input: unknown) => unknown>()
      runtime.registerChannels((channel, _in, _out, action) => { channels.set(channel, action) })
      const state = channels.get('tavern.state.get')!(undefined) as TavernBootstrapState

      expect(state.executionAllowed).toBe(true)
      expect(state.presetScripts).toHaveLength(1)
      expect(state.presetScripts![0].name).toBe('SPreset')
      expect(state.presetScripts![0].content).toContain('regexBinding_scriptId')
      const extensions = (state.chatCompletionSettings as Record<string, unknown>).extensions as Record<string, unknown>
      expect(extensions.regex_scripts).toHaveLength(14)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sidecar 默认依赖：网关请求经改写往返出网，推送进运行时 outbox', async () => {
    const { createDefaultSidecarDeps } = await import('../src/main/sidecar')
    const { createServer } = await import('node:http')
    const dir = mkdtempSync(join(tmpdir(), 'tavern-sidecar-'))
    const deps = createDefaultSidecarDeps(dir)
    try {
      const preset: NovelPromptPreset = {
        ...parseTavernPreset(
          readFileSync(join(fixturesDir, 'Meowssiah_1.9.12.json'), 'utf8'),
          'Meowssiah'
        ),
        scriptExecution: { confirmed: true }
      }
      deps.promptStore.save({ activePresetId: preset.id, presets: [preset], scriptExecutionEnabled: true })

      const pushes: { channel: string; payload: unknown }[] = []
      const channels = new Map<string, (input: unknown) => unknown>()
      deps.tavernRuntime!.registerChannels((channel, _in, _out, action) => { channels.set(channel, action) })
      // 仿真兼容层：收到 rewrite-request 推送立即回传 stop 改写（与内核 handler 同语义）
      deps.tavernRuntime!.onPush((channel, payload) => {
        pushes.push({ channel, payload })
        if (channel === 'tavern:rewrite-request') {
          const { requestId, payload: wirePayload } = payload as { requestId: string; payload: Record<string, unknown> }
          channels.get('tavern.rewrite.respond')!({ requestId, payload: { ...wirePayload, stop: ['SIDECAR_STOP'] } })
        }
      })

      const outgoingBodies: Record<string, unknown>[] = []
      const server = createServer((req, res) => {
        let raw = ''
        req.on('data', (c) => { raw += c })
        req.on('end', () => {
          try { outgoingBodies.push(JSON.parse(raw)) } catch { outgoingBodies.push({}) }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      const address = server.address()
      const serverUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`
      const connection = deps.connectionStore!.create({
        name: '测试', kind: 'generation', baseUrl: serverUrl, model: 'm',
        isLocalService: true, contextWindow: 128000, maxOutputTokens: 1024, safetyMarginRatio: 0.1, tokenEstimationRatio: 1.5
      })
      deps.connectionStore!.confirmContentTarget(connection.id, (await import('../src/main/connection-store')).calculateContentTargetFingerprint(connection.baseUrl, connection.model))

      await deps.modelGateway!.chatCompletion({ connectionId: connection.id, messages: [{ role: 'user', content: '写一段' }] })
      expect(pushes.some((event) => event.channel === 'tavern:rewrite-request')).toBe(true)
      // 出网请求带上了仿真兼容层回传的改写
      expect((outgoingBodies[0].stop as string[])).toEqual(['SIDECAR_STOP'])
      await new Promise<void>((resolve) => server.close(() => resolve()))
    } finally {
      await deps.diagnostics?.clearDetailedLogs()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('shim 内核注入引导脚本（直通路径执行侧）', () => {
  function createBridgeDouble(state: Partial<TavernBootstrapState>, remoteBodies: Record<string, string> = {}) {
    const bootstrap: TavernBootstrapState = {
      executionAllowed: true,
      preset: { id: 'p', name: '样例' },
      remoteScripts: [],
      presetScripts: [],
      chatCompletionSettings: null,
      extensionSettings: null,
      ...state
    }
    const injected: { id: string; code: string }[] = []
    const invocations: { channel: string; payload: unknown }[] = []
    // 宿主替身：注入 = 在 exposeGlobals 装好的全局面上执行脚本文本（与页面宿主同约定）
    const target: Record<string, unknown> = {}
    const bridgeObj = {
      async invoke(channel: string, payload?: unknown) {
        invocations.push({ channel, payload })
        if (channel === 'tavern.state.get') return bootstrap
        if (channel === 'tavern.script.fetch') {
          const url = (payload as { url: string }).url
          return remoteBodies[url] !== undefined ? { text: remoteBodies[url] } : { error: `下载失败: ${url}` }
        }
        return { ok: true }
      },
      onEvent() {}
    }
    return {
      injected,
      invocations,
      target,
      bridge: bridgeObj,
      scriptHost: {
        injectInlineScript(id: string, code: string) {
          injected.push({ id, code })
          new Function('SillyTavern', 'getScriptId', 'window', code)(target.SillyTavern, target.getScriptId, target)
        }
      }
    }
  }

  it('boot 先注入预设引导脚本再注入远程脚本，注入期间 getScriptId 返回该脚本 id', async () => {
    const bootstrapCode = 'window.__boundScriptId = getScriptId();'
    const bridgeDouble = createBridgeDouble({
      presetScripts: [{ id: 'helper-1', name: 'SPreset', content: bootstrapCode }],
      remoteScripts: ['https://cdn.example/inject.js']
    }, { 'https://cdn.example/inject.js': 'window.__remoteLoaded = true;' })
    const kernel = createTavernShimKernel(bridgeDouble.bridge, { scriptHost: bridgeDouble.scriptHost })
    kernel.exposeGlobals(bridgeDouble.target)
    await kernel.boot()

    expect(bridgeDouble.injected.map((item) => item.id)).toEqual(['preset-script-helper-1', 'remote-script-0'])
    // 引导脚本执行时 getScriptId 可用且指向自身（引导脚本据此注册正则绑定）
    expect(bridgeDouble.target.__boundScriptId).toBe('helper-1')
  })

  it('无预设脚本的引导状态：注入行为不变（只有远程脚本）', async () => {
    const bridgeDouble = createBridgeDouble({ remoteScripts: ['https://cdn.example/inject.js'] }, { 'https://cdn.example/inject.js': '// ok' })
    const kernel = createTavernShimKernel(bridgeDouble.bridge, { scriptHost: bridgeDouble.scriptHost })
    await kernel.boot()
    expect(bridgeDouble.injected.map((item) => item.id)).toEqual(['remote-script-0'])
  })
})
