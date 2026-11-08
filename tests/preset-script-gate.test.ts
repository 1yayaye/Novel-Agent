import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseTavernPreset } from '../src/main/tavern-importer'
import {
  isScriptExecutionAllowed,
  NovelPromptPresetSchema,
  type NovelPromptPreset
} from '../src/shared/prompt-settings'
import { PromptSettingsStore } from '../src/main/prompt-store'
import { PresetConversionService } from '../src/main/preset-conversion'
import { ProjectStore } from '../src/main/project-store'
import { ConnectionStore, calculateContentTargetFingerprint } from '../src/main/connection-store'
import type { PresetConversionStatus } from '../src/shared/project'

const fixturesDir = join(process.cwd(), 'tests/fixtures/tavern-presets')

function scriptedPresetSource(): Record<string, unknown> {
  return {
    name: '脚本门禁预设',
    prompts: [
      { identifier: 'main', name: '主提示', role: 'system', content: '写小说正文，注重节奏。', enabled: true },
      { identifier: 'decor', name: '装饰', role: 'system', content: '参考资料见 https://docs.example.com/guide', enabled: true }
    ],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'decor', enabled: true }] }],
    extensions: {
      tavern_helper: {
        scripts: [
          { name: 'SPreset', enabled: true, content: "fetch('https://example.com/inject.js').then(inject)" },
          { name: '辅助脚本', enabled: false, content: 'const api = "https://example.com/inject.js";' }
        ]
      }
    }
  }
}

describe('预设脚本执行门禁：导入侧（T2）', () => {
  it('导入器枚举全部脚本内容中的远程 URL，预设记录默认未确认（拒绝执行）', () => {
    const preset = parseTavernPreset(JSON.stringify(scriptedPresetSource()), '脚本门禁预设')
    expect(preset.remoteScripts).toEqual([
      { url: 'https://example.com/inject.js', foundIn: ['SPreset', '辅助脚本'] }
    ])
    // 远程脚本默认拒绝：导入即带未确认状态
    expect(preset.scriptExecution).toEqual({ confirmed: false })
  })

  it('真实预设：Meowssiah 的远程注入脚本进入清单；智脑-Z 无脚本预设不带任何门禁字段', () => {
    const meowssiah = parseTavernPreset(
      readFileSync(join(fixturesDir, 'Meowssiah_1.9.12.json'), 'utf8'),
      'Meowssiah'
    )
    expect(meowssiah.remoteScripts).toEqual([
      { url: 'https://jnai2d9kgnbs6xzx5c.com/regex_bind/inject.js', foundIn: ['SPreset'] }
    ])
    expect(meowssiah.scriptExecution).toEqual({ confirmed: false })

    const zhinao = parseTavernPreset(
      readFileSync(join(fixturesDir, '智脑-Z（10.1）-2.json'), 'utf8'),
      '智脑-Z'
    )
    expect(zhinao.remoteScripts).toBeUndefined()
    expect(zhinao.scriptExecution).toBeUndefined()
  })

  it('提示词正文中的 URL 与正则脚本不算远程脚本；URL 尾部标点被剥离', () => {
    const source = {
      name: '正文 URL 预设',
      prompts: [{ identifier: 'main', name: '主提示', role: 'system', content: '接口文档 http://localhost:11434/api</code 与 https://docs.example.com/guide', enabled: true }],
      extensions: {
        tavern_helper: { scripts: [{ name: '本地脚本', enabled: true, content: 'const x = 1' }] },
        regex_scripts: [{ scriptName: '替换规则', findRegex: 'a', replaceString: 'https://regex.example.com/x', disabled: false }]
      }
    }
    const preset = parseTavernPreset(JSON.stringify(source), '正文 URL 预设')
    // 携带脚本 → 进入门禁，但远程清单只包含脚本内容里的 URL
    expect(preset.scriptExecution).toEqual({ confirmed: false })
    expect(preset.remoteScripts).toEqual([])

    const trailing = parseTavernPreset(JSON.stringify({
      name: '尾部标点',
      prompts: [{ identifier: 'main', name: '主提示', content: 'x', enabled: true }],
      extensions: { tavern_helper: { scripts: [{ name: 'S', content: 'fetch("https://api.example.com/v1", {mode:"cors"})' }] } }
    }))
    expect(trailing.remoteScripts).toEqual([{ url: 'https://api.example.com/v1', foundIn: ['S'] }])
  })

  it('门禁判定：全局开关与逐预设确认必须同时满足，缺省一律拒绝', () => {
    const unconfirmed: NovelPromptPreset = parseTavernPreset(JSON.stringify(scriptedPresetSource()))
    const confirmed: NovelPromptPreset = { ...unconfirmed, scriptExecution: { confirmed: true } }
    const scriptless: NovelPromptPreset = { id: 'x', name: '无脚本', blocks: [], createdAt: 1, updatedAt: 1 }

    // 默认拒绝：未确认预设即使全局开关打开也不执行
    expect(isScriptExecutionAllowed(unconfirmed, true)).toBe(false)
    expect(isScriptExecutionAllowed(unconfirmed, false)).toBe(false)
    // 确认后仅在全局开关开启时执行
    expect(isScriptExecutionAllowed(confirmed, true)).toBe(true)
    expect(isScriptExecutionAllowed(confirmed, false)).toBe(false)
    // 无脚本预设永远谈不上脚本执行
    expect(isScriptExecutionAllowed(scriptless, true)).toBe(false)
    expect(isScriptExecutionAllowed(null, true)).toBe(false)
    // 旧预设记录（无门禁字段）行为不变：视作未确认
    const legacy = JSON.parse(JSON.stringify(unconfirmed)) as NovelPromptPreset
    delete (legacy as Record<string, unknown>).scriptExecution
    delete (legacy as Record<string, unknown>).remoteScripts
    expect(isScriptExecutionAllowed(legacy, true)).toBe(false)
  })

  it('确认状态与全局开关随预设库持久化', () => {
    const dir = mkdtempSync(join(tmpdir(), 'script-gate-'))
    try {
      const preset = parseTavernPreset(JSON.stringify(scriptedPresetSource()))
      const confirmed: NovelPromptPreset = { ...preset, scriptExecution: { confirmed: true } }
      const first = new PromptSettingsStore(dir)
      first.save({
        activePresetId: confirmed.id,
        presets: [confirmed],
        scriptExecutionEnabled: true
      })

      const second = new PromptSettingsStore(dir)
      const reloaded = second.get().store.presets[0]
      expect(reloaded.scriptExecution).toEqual({ confirmed: true })
      expect(reloaded.remoteScripts).toEqual(preset.remoteScripts)
      expect(second.get().store.scriptExecutionEnabled).toBe(true)
      // 关闭全局开关同样持久化
      second.save({
        activePresetId: confirmed.id,
        presets: [confirmed],
        scriptExecutionEnabled: false
      })
      expect(new PromptSettingsStore(dir).get().store.scriptExecutionEnabled).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AI 转换路径：远程清单进入转换报告与结果预设，默认未确认', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'script-gate-ai-'))
    try {
      const projectStore = new ProjectStore(dir)
      const connectionStore = new ConnectionStore(dir)
      const connection = connectionStore.create({
        name: '测试生成模型', kind: 'generation', baseUrl: 'https://api.example.com/v1',
        model: 'gemini-2.5-flash', apiKey: 'sk-test', isLocalService: false,
        contextWindow: 128000, maxOutputTokens: 8192, safetyMarginRatio: 0.1, tokenEstimationRatio: 1.2
      })
      connectionStore.confirmContentTarget(connection.id, calculateContentTargetFingerprint(connection.baseUrl, connection.model))

      const calls: Array<Record<string, unknown>> = []
      const gateway = {
        generateStructuredJson: async (params: Record<string, unknown>) => {
          calls.push(params)
          if (calls.length === 1) {
            return {
              data: {
                globalSummary: '静态提示词与一个远程注入脚本。',
                historySourceId: null,
                taskSourceId: null,
                extensionDecisions: [{ sourceId: 'source.2', disposition: 'unsupported', reason: '运行时远程注入脚本', losses: ['远程拉取逻辑'] }]
              },
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
            }
          }
          return {
            data: {
              entries: ['source.0', 'source.1'].map((sourceId) => ({
                sourceId, disposition: 'retained', reason: '可直接复用', losses: [],
                role: 'system', position: 'relative', depth: 0, marker: null, rewrittenContent: null
              }))
            },
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
          }
        }
      }

      const service = new PresetConversionService(projectStore, connectionStore, gateway as never, () => {})
      const jsonContent = JSON.stringify(scriptedPresetSource())
      const { taskId } = service.start({ jsonContent, fileName: '脚本门禁预设.json', connectionId: connection.id })

      let status: PresetConversionStatus = service.getStatus(taskId)
      for (let i = 0; i < 100 && !['ready', 'failed', 'cancelled'].includes(status.state); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        status = service.getStatus(taskId)
      }
      expect(status.state).toBe('ready')

      const result = service.getResult(taskId)
      expect(result.preset.remoteScripts).toEqual([
        { url: 'https://example.com/inject.js', foundIn: ['SPreset', '辅助脚本'] }
      ])
      expect(result.preset.scriptExecution).toEqual({ confirmed: false })
      expect(result.preset.conversionReport?.remoteScripts).toEqual([
        { url: 'https://example.com/inject.js', foundIn: ['SPreset', '辅助脚本'] }
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('新旧记录校验往返：门禁字段通过 schema 校验，无脚本预设解析结果不变', () => {
    const preset = parseTavernPreset(JSON.stringify(scriptedPresetSource()))
    expect(NovelPromptPresetSchema.parse(preset)).toEqual(preset)

    const scriptless: NovelPromptPreset = {
      id: 'x', name: '无脚本预设',
      blocks: [{ id: 'b', name: '主提示', role: 'system', content: '写小说', enabled: true, position: 'relative', depth: 0, order: 0 }],
      createdAt: 1, updatedAt: 1
    }
    expect(NovelPromptPresetSchema.parse(scriptless)).toEqual(scriptless)
  })
})
