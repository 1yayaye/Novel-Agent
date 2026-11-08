import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  parseTavernPreset,
  cleanTavernContent,
  detectBlockMarker
} from '../src/main/tavern-importer'
import {
  DEFAULT_PRESET_STORE,
  type NovelPromptPreset,
  type PresetStoreData
} from '../src/shared/prompt-settings'
import {
  compilePromptMessages,
  resolvePromptDefinitions,
  ANALYSIS_TASKS
} from '../src/main/prompt-runtime'
import { ANALYSIS_PROTOCOLS, FALLBACK_CREATION_PROTOCOLS } from '../src/main/prompt-preset'
import { PromptSettingsStore } from '../src/main/prompt-store'

describe('酒馆预设导入解析与清洗 (tavern-importer)', () => {
  it('采样参数直通（票据 T5）：ST 预设设置键 temp_openai/top_p_openai/openai_max_tokens/reasoning_effort 读进 preset.sampling', () => {
    const json = JSON.stringify({
      name: '采样预设',
      prompts: [{ identifier: 'main', name: '主提示', role: 'system', content: '写小说', enabled: true }],
      temp_openai: 0.7,
      top_p_openai: 0.95,
      openai_max_tokens: 2048,
      reasoning_effort: 'high'
    })
    const preset = parseTavernPreset(json)
    expect(preset.sampling).toEqual({ temperature: 0.7, top_p: 0.95, max_tokens: 2048, reasoning_effort: 'high' })
  })

  it('采样字段部分存在时只保留有效项；缺失或全无效时不产生 sampling 字段', () => {
    const partial = parseTavernPreset(JSON.stringify({
      name: '部分采样',
      prompts: [{ identifier: 'main', content: '写小说', enabled: true }],
      temp_openai: 0.3
    }))
    expect(partial.sampling).toEqual({ temperature: 0.3 })

    const none = parseTavernPreset(JSON.stringify({
      name: '无采样',
      prompts: [{ identifier: 'main', content: '写小说', enabled: true }]
    }))
    expect('sampling' in none).toBe(false)

    const invalid = parseTavernPreset(JSON.stringify({
      name: '无效采样',
      prompts: [{ identifier: 'main', content: '写小说', enabled: true }],
      temp_openai: 'hot',
      top_p_openai: Number.NaN,
      openai_max_tokens: -5,
      reasoning_effort: 'ludicrous'
    }))
    expect('sampling' in invalid).toBe(false)
  })
  it('<<< 宏块洪水的恶意输入在线性时间内完成清洗且语义不变', () => {
    // 曾经的懒惰正则 <<<[\s\S]*?>>> 在这种输入上是 O(n²)，1MB 实测卡死主进程数分钟
    const flood = '正文甲<<<'.repeat(200_000) + '正文乙'
    const startedAt = Date.now()
    const cleaned = cleanTavernContent(flood)
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(cleaned).toContain('正文甲')
    expect(cleaned).toContain('正文乙')

    // 正常宏语义保持：deepthink 替换、setLastMessage 保留正文、其余剔除
    const macros = '前<<<| catgodml | deepthink >>>中<<<| catgodml | setLastMessage: 剧情正文 >>>尾<<<| catgodml | registerPart:foo:描述 >>>'
    const cleanedMacros = cleanTavernContent(macros)
    expect(cleanedMacros).toContain('【深度思考要求')
    expect(cleanedMacros).toContain('剧情正文')
    expect(cleanedMacros).not.toContain('registerPart')
    expect(cleanedMacros.startsWith('前')).toBe(true)
    expect(cleanedMacros.endsWith('尾')).toBe(true)
  })

  it('非字符串 name/identifier 不再抛 TypeError，而是走默认命名', () => {
    const json = JSON.stringify({
      name: '脏数据预设',
      prompts: [
        { identifier: 'p1', name: 123, content: '第一块' },
        { identifier: 'p2', name: null, content: '第二块' }
      ]
    })
    const preset = parseTavernPreset(json, '脏数据预设')
    expect(preset.blocks).toHaveLength(2)
    expect(preset.blocks[0].name).toBe('123')
    expect(preset.blocks[1].name).toBe('p2')
  })

  it('解析带 UTF-8 BOM 的预设文件（与 AI 转换路径行为一致）', () => {
    const json = '\uFEFF' + JSON.stringify({
      name: 'BOM 预设',
      prompts: [{ identifier: 'main', name: '主提示', role: 'system', content: '写小说', enabled: true }]
    })
    const preset = parseTavernPreset(json)
    expect(preset.name).toBe('BOM 预设')
    expect(preset.blocks.length).toBeGreaterThan(0)
  })

  it('自动替换酒馆宏变量为小说语境', () => {
    const raw = `你是{{char}}，由{{user}}设定的助手。<world_info>\n<chat_history>\n请等待{{user}}的指令：<input>`
    const cleaned = cleanTavernContent(raw)
    expect(cleaned).toContain('你是叙述者，由作者设定的助手。')
    expect(cleaned).not.toContain('{{user}}')
    expect(cleaned).not.toContain('{{char}}')
    expect(cleaned).toContain('【设定库资料】')
    expect(cleaned).toContain('【会话历史】')
    expect(cleaned).toContain('【作者任务】')
  })

  it('智能过滤单人角色扮演专有提示语', () => {
    const raw = `
作为专业小说创作者，你需要深入刻画人物动机。
Wait for {{user}} to respond.
Do not act on behalf of {{user}}.
Never impersonate {{user}}.
You are in a roleplay session.
Stay in character at all times.
以沉浸式第三人称展开叙述。
`
    const cleaned = cleanTavernContent(raw)
    expect(cleaned).toContain('作为专业小说创作者，你需要深入刻画人物动机。')
    expect(cleaned).toContain('以沉浸式第三人称展开叙述。')
    expect(cleaned).not.toContain('Wait for')
    expect(cleaned).not.toContain('Do not act on behalf')
    expect(cleaned).not.toContain('Never impersonate')
    expect(cleaned).not.toContain('roleplay session')
    expect(cleaned).not.toContain('Stay in character')
  })

  it('自动识别并绑定资料插槽 marker', () => {
    expect(detectBlockMarker({ identifier: 'world_info', name: 'World Info', content: '' })).toBe('marker.knowledge')
    expect(detectBlockMarker({ identifier: 'chat_history', name: 'Chat History', content: '' })).toBe('marker.history')
    expect(detectBlockMarker({ identifier: 'input_block', name: 'Author Input', content: '【本次写作任务】' })).toBe('marker.task')
    expect(detectBlockMarker({ identifier: 'custom', name: 'Main Style', content: '华丽文风' })).toBeUndefined()
  })

  it('正确解析标准 SillyTavern Preset JSON 并忠实保留源结构，不追加虚假插槽', () => {
    const tavernJson = JSON.stringify({
      name: '狐神抚酒馆预设',
      prompts: [
        {
          identifier: 'main_prompt',
          name: 'Main Prompt',
          content: 'You are {{char}} assisting {{user}} in novel writing.',
          role: 'system',
          injection_position: 'relative',
          injection_order: 10,
          enabled: true
        },
        {
          identifier: 'dialogue_style',
          name: 'Dialogue Style',
          content: 'Keep dialogue concise and authentic.',
          role: 'system',
          injection_position: 'in_chat',
          injection_depth: 2,
          injection_order: 20,
          enabled: true
        }
      ]
    })

    const parsed = parseTavernPreset(tavernJson)
    expect(parsed.name).toBe('狐神抚酒馆预设')
    // 严格保持源定义的 2 个 Block，不再被系统强行 push 虚假插槽
    expect(parsed.blocks).toHaveLength(2)

    // 验证清洗结果
    const mainBlock = parsed.blocks.find((b) => b.name === 'Main Prompt')
    expect(mainBlock).toBeDefined()
    expect(mainBlock?.content).toContain('叙述者')
    expect(mainBlock?.content).toContain('作者')
    expect(mainBlock?.role).toBe('system')
    expect(mainBlock?.position).toBe('relative')

    // 验证 in-chat 深度忠实保留
    const dialogueBlock = parsed.blocks.find((b) => b.name === 'Dialogue Style')
    expect(dialogueBlock).toBeDefined()
    expect(dialogueBlock?.position).toBe('in_chat')
    expect(dialogueBlock?.depth).toBe(2)

    // 验证不擅自增加作者未配置的虚拟插槽
    expect(parsed.blocks.some((b) => b.name === '设定库资料插槽')).toBe(false)
    expect(parsed.blocks.some((b) => b.name === '会话与正文历史插槽')).toBe(false)
    expect(parsed.blocks.some((b) => b.name === '作者任务与指令插槽')).toBe(false)
  })

  it('正确解析包含嵌套 character_id 的标准 SillyTavern prompt_order 及其启停开关与排序', () => {
    const stJson = JSON.stringify({
      name: '智脑高阶预设',
      prompts: [
        { identifier: 'main', name: 'Main Prompt', content: 'You are {{char}}.', role: 'system' },
        { identifier: 'worldInfoBefore', name: 'World Info (before)', content: '', system_prompt: true },
        { identifier: 'chatHistory', name: 'Chat History', content: '' },
        { identifier: 'nsfw', name: 'NSFW Filter', content: 'filter text', role: 'system' }
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'worldInfoBefore', enabled: true },
            { identifier: 'main', enabled: true },
            { identifier: 'nsfw', enabled: false },
            { identifier: 'chatHistory', enabled: true }
          ]
        }
      ]
    })

    const parsed = parseTavernPreset(stJson)
    expect(parsed.name).toBe('智脑高阶预设')

    const wiBlock = parsed.blocks.find((b) => b.name === 'World Info (before)')
    const mainBlock = parsed.blocks.find((b) => b.name === 'Main Prompt')
    const nsfwBlock = parsed.blocks.find((b) => b.name === 'NSFW Filter')
    const chatBlock = parsed.blocks.find((b) => b.name === 'Chat History')

    expect(wiBlock).toBeDefined()
    expect(mainBlock).toBeDefined()
    expect(nsfwBlock).toBeDefined()
    expect(chatBlock).toBeDefined()

    // 验证 prompt_order 顺序：worldInfoBefore 在 main 之前
    expect(wiBlock!.order).toBeLessThan(mainBlock!.order)
    expect(mainBlock!.order).toBeLessThan(nsfwBlock!.order)
    expect(nsfwBlock!.order).toBeLessThan(chatBlock!.order)

    // 验证启停状态正确继承
    expect(wiBlock!.enabled).toBe(true)
    expect(mainBlock!.enabled).toBe(true)
    expect(nsfwBlock!.enabled).toBe(false)
    expect(chatBlock!.enabled).toBe(true)

    // 验证插槽正确映射
    expect(wiBlock!.marker).toBe('marker.knowledge')
    expect(chatBlock!.marker).toBe('marker.history')
  })

  it('全面清洗中文与英文角色扮演禁令及带空格的宏', () => {
    const raw = `
{{ user }}要求你保持严谨。{{ char }}是叙述者。
严禁代替{{ user }}发言，请等待{{ user }}输入。
禁止替作者做决定，切勿代为推进剧情。
Don't speak for {{user}}.
Never impersonate {{user}}.
Avoid generating dialogue for user.
Stay in character at all times.
You are in a roleplay session with user.
`
    const cleaned = cleanTavernContent(raw)
    expect(cleaned).toContain('作者要求你保持严谨。叙述者是叙述者。')
    expect(cleaned).not.toContain('严禁代替')
    expect(cleaned).not.toContain('请等待')
    expect(cleaned).not.toContain('禁止替作者做决定')
    expect(cleaned).not.toContain('切勿代为推进剧情')
    expect(cleaned).not.toContain("Don't speak for")
    expect(cleaned).not.toContain('Never impersonate')
    expect(cleaned).not.toContain('Avoid generating dialogue')
    expect(cleaned).not.toContain('Stay in character')
    expect(cleaned).not.toContain('roleplay session')
  })

  it('当 Block 既有说明正文又绑定插槽时，正文得以保留且材料不会重复注入', () => {
    const preset: NovelPromptPreset = {
      id: 'p-dual',
      name: '说明文与插槽共存预设',
      blocks: [
        { id: 'b1', name: '设定说明与插槽', role: 'system', content: '【必须遵守以下设定库资料】', enabled: true, position: 'relative', depth: 0, order: 0, marker: 'marker.knowledge' },
        { id: 'b2', name: '次级设定插槽', role: 'user', content: '', enabled: true, position: 'relative', depth: 0, order: 1, marker: 'marker.knowledge' },
        { id: 'b-task', name: '任务插槽', role: 'user', content: '', enabled: true, position: 'relative', depth: 0, order: 2, marker: 'marker.task' }
      ],
      createdAt: 1,
      updatedAt: 1
    }

    const store = new PromptSettingsStore()
    store.save({ activePresetId: 'p-dual', presets: [preset] })
    const snap = store.snapshot()

    const messages = compilePromptMessages('continue', {
      instruction: '请续写',
      materials: {
        knowledge: [{ role: 'user', content: '设定正文：掌天瓶' }]
      }
    }, snap)

    const contents = messages.map((m) => m.content)
    // 静态说明文字得到保留
    expect(contents).toContain('【必须遵守以下设定库资料】')
    // 材料正文存在且仅注入一次（不重复）
    const occurrences = contents.filter((c) => c === '设定正文：掌天瓶')
    expect(occurrences).toHaveLength(1)
  })
})

describe('多预设库管理与装配编译', () => {
  it('多预设切换与持久化状态', () => {
    const store = new PromptSettingsStore()
    expect(store.getActivePreset()).toBeNull()

    const preset1: NovelPromptPreset = {
      id: 'p1',
      name: '纯爱日常',
      blocks: [
        { id: 'b1', name: '日常风格', role: 'system', content: '细腻温馨', enabled: true, position: 'relative', depth: 0, order: 0 }
      ],
      createdAt: 1,
      updatedAt: 1
    }
    const preset2: NovelPromptPreset = {
      id: 'p2',
      name: '硬核克苏鲁',
      blocks: [
        { id: 'b2', name: '克系风格', role: 'system', content: '不可名状与疯狂', enabled: true, position: 'relative', depth: 0, order: 0 }
      ],
      createdAt: 2,
      updatedAt: 2
    }

    const state1 = store.save({ activePresetId: 'p1', presets: [preset1, preset2] })
    expect(state1.store.activePresetId).toBe('p1')
    expect(store.getActivePreset()?.name).toBe('纯爱日常')

    const state2 = store.save({ activePresetId: 'p2', presets: [preset1, preset2] })
    expect(state2.store.activePresetId).toBe('p2')
    expect(store.getActivePreset()?.name).toBe('硬核克苏鲁')
  })

  it('创作任务使用活跃预设，分析任务使用严格结构化协议', () => {
    const customPreset: NovelPromptPreset = {
      id: 'p-custom',
      name: '创作预设',
      blocks: [
        { id: 'b-sys', name: '文风', role: 'system', content: '【古风仙侠文风】', enabled: true, position: 'relative', depth: 0, order: 1 }
      ],
      createdAt: 1,
      updatedAt: 1
    }
    const store = new PromptSettingsStore()
    store.save({ activePresetId: 'p-custom', presets: [customPreset] })
    const snap = store.snapshot()

    // 创作类任务（如 continue）包含预设内容
    const continueDefs = resolvePromptDefinitions('continue', snap)
    expect(continueDefs.some((d) => d.content?.includes('【古风仙侠文风】'))).toBe(true)

    // 分析类任务（如 knowledge, report）不包含预设内容，包含专属分析协议
    const knowledgeDefs = resolvePromptDefinitions('knowledge', snap)
    expect(knowledgeDefs.some((d) => d.content?.includes('【古风仙侠文风】'))).toBe(false)
    expect(knowledgeDefs.some((d) => d.content === ANALYSIS_PROTOCOLS.knowledge)).toBe(true)

    const reportDefs = resolvePromptDefinitions('report', snap)
    expect(reportDefs.some((d) => d.content?.includes('【古风仙侠文风】'))).toBe(false)
    expect(reportDefs.some((d) => d.content === ANALYSIS_PROTOCOLS.report)).toBe(true)
  })

  it('无预设或全关闭时，创作任务使用安全回退协议', () => {
    const store = new PromptSettingsStore()
    store.save(DEFAULT_PRESET_STORE)
    const snap = store.snapshot()

    const defs = resolvePromptDefinitions('continue', snap)
    expect(defs.some((d) => d.content === FALLBACK_CREATION_PROTOCOLS.continue)).toBe(true)
  })

  it('通用酒馆语法兼容：正确解析变量宏 (setvar/getvar)、注释清理与空 Block 处理', () => {
    const tavernJson = JSON.stringify({
      name: '动态变量测试预设',
      prompts: [
        {
          identifier: 'vars_init',
          name: '初始化',
          content: '{{setvar::style::日系轻小说}}{{// 这里是作者注释，应当被过滤}}{{trim}}',
          role: 'system',
          enabled: true
        },
        {
          identifier: 'override_inactive',
          name: '未启用的覆盖',
          content: '{{setvar::style::严肃文学}}',
          role: 'system',
          enabled: false
        },
        {
          identifier: 'rules_block',
          name: '创作规则',
          content: '文风要求：{{getvar::style}}。{{// 调试提示：注意段落节奏}}',
          role: 'system',
          enabled: true
        },
        {
          identifier: 'agentTask',
          name: 'Agent Task',
          content: '',
          role: 'user',
          enabled: true
        }
      ]
    })

    const parsed = parseTavernPreset(tavernJson)
    expect(parsed.name).toBe('动态变量测试预设')

    // 1. 初始化 Block 提取完 setvar 且过滤注释后，内容变为空字符串，保留但自动置为 disabled
    const initBlock = parsed.blocks.find((b) => b.name === '初始化')
    expect(initBlock).toBeDefined()
    expect(initBlock?.content).toBe('')
    expect(initBlock?.enabled).toBe(false)

    // 2. 创作规则 Block 成功展开变量且过滤了注释
    const rulesBlock = parsed.blocks.find((b) => b.name === '创作规则')
    expect(rulesBlock).toBeDefined()
    expect(rulesBlock?.content).toContain('文风要求：日系轻小说。')
    expect(rulesBlock?.content).not.toContain('{{getvar::style}}')
    expect(rulesBlock?.content).not.toContain('严肃文学') // 未启用的 setvar 不生效
    expect(rulesBlock?.content).not.toContain('调试提示') // 注释被过滤
    expect(rulesBlock?.enabled).toBe(true)

    // 3. agentTask 被精准识别为 marker.task，未重复追加任务插槽
    const taskBlock = parsed.blocks.find((b) => b.marker === 'marker.task')
    expect(taskBlock).toBeDefined()
    expect(taskBlock?.name).toBe('Agent Task')
    const taskBlocksCount = parsed.blocks.filter((b) => b.marker === 'marker.task').length
    expect(taskBlocksCount).toBe(1)
  })

  it('回归验证真实预设：Kemini_Dramatron_v3.1.json 成功展开变量并映射插槽', () => {
    const raw = readFileSync(new URL('./fixtures/tavern-presets/Kemini_Dramatron_v3.1.json', import.meta.url), 'utf8')
    const preset = parseTavernPreset(raw)
    expect(preset.blocks.length).toBeGreaterThanOrEqual(40)

    // 检查核心指令 Block（🎬ROLE AND GUIDE）中变量展开情况
    const guideBlock = preset.blocks.find((b) => b.name === '🎬ROLE AND GUIDE')
    expect(guideBlock).toBeDefined()
    expect(guideBlock?.content).toContain('使用日式视觉小说风格的文字进行创作') // writingstyle 展开
    expect(guideBlock?.content).toContain('避免过度文学化') // rule 展开
    expect(guideBlock?.content).not.toContain('{{getvar::writingstyle}}')
    expect(guideBlock?.content).not.toContain('{{getvar::rule}}')

    // 检查设定 Block（⚙️SETTING）中人称设置展开情况
    const settingBlock = preset.blocks.find((b) => b.name === '⚙️SETTING')
    expect(settingBlock).toBeDefined()
    expect(settingBlock?.content).toContain('忽略<Interaction_history>，必须以**第三人称**创作正文') // rencheng 展开
    expect(settingBlock?.content).not.toContain('{{getvar::rencheng}}')

    // 检查纯变量声明 Block（🔗）：Kemini 携带脚本，直通语义下展开后仅剩 {{trim}} 的
    // 块保持启用态（酒馆里它本就参与编译，求值为空不发消息）；静态路径不受影响
    const linkBlock = preset.blocks.find((b) => b.name === '🔗')
    expect(linkBlock).toBeDefined()
    expect(linkBlock?.content).toBe('')
    expect(linkBlock?.enabled).toBe(true)

    // 检查编译时空 Block 自动跳过，不输出空消息
    const store = new PromptSettingsStore()
    store.save({ activePresetId: preset.id, presets: [preset] })
    const snap = store.snapshot()
    const compiled = compilePromptMessages('continue', {
      instruction: '继续写下一段',
      materials: {
        knowledge: [{ role: 'user', content: '世界观资料' }],
        history: [{ role: 'user', content: '前文正文' }]
      }
    }, snap)

    expect(compiled.length).toBeGreaterThan(0)
    for (const msg of compiled) {
      expect(msg.content.trim().length).toBeGreaterThan(0)
    }
  })

  it('Post-History Instructions 严格排列在历史记录之后', () => {
    const preset: NovelPromptPreset = {
      id: 'p-post-hist',
      name: 'Post-History 测试预设',
      blocks: [
        { id: 'b1', name: 'Main Prompt', role: 'system', content: '【系统主提示】', enabled: true, position: 'relative', depth: 0, order: 0 },
        { id: 'b2', name: 'Chat History', role: 'user', content: '', enabled: true, position: 'relative', depth: 0, order: 1, marker: 'marker.history' },
        { id: 'b3', name: 'Post-History Instructions', role: 'system', content: '【必须在历史之后生效的强约束】', enabled: true, position: 'relative', depth: 0, order: 2 },
        { id: 'b4', name: 'Task', role: 'user', content: '', enabled: true, position: 'relative', depth: 0, order: 3, marker: 'marker.task' }
      ],
      createdAt: 1,
      updatedAt: 1
    }
    const store = new PromptSettingsStore()
    store.save({ activePresetId: 'p-post-hist', presets: [preset] })
    const snapshot = store.snapshot()

    const messages = compilePromptMessages('continue', {
      instruction: '请写第2章',
      materials: {
        history: [{ role: 'user', content: '第1章前文正文' }]
      }
    }, snapshot)

    const contents = messages.map((m) => m.content)
    const historyIndex = contents.indexOf('第1章前文正文')
    const postHistIndex = contents.indexOf('【必须在历史之后生效的强约束】')
    const taskIndex = contents.findIndex((c) => c.includes('请写第2章'))

    expect(historyIndex).toBeGreaterThan(0)
    expect(postHistIndex).toBeGreaterThan(historyIndex)
    expect(taskIndex).toBeGreaterThan(postHistIndex)
  })

  it('Kemini Dramatron 原生顺序保真：Agent Task (order 34) 排在 Chat History (order 35) 之前', () => {
    const raw = readFileSync(new URL('./fixtures/tavern-presets/Kemini_Dramatron_v3.1.json', import.meta.url), 'utf8')
    const preset = parseTavernPreset(raw)

    const taskBlock = preset.blocks.find((b) => b.marker === 'marker.task')
    const historyBlock = preset.blocks.find((b) => b.marker === 'marker.history')

    expect(taskBlock).toBeDefined()
    expect(historyBlock).toBeDefined()
    // 验证导入后的原生顺序不被系统逆转或强制移位
    expect(taskBlock!.order).toBeLessThan(historyBlock!.order)

    // 装配编译验证：Task 消息严格出现在 History 消息之前
    const store = new PromptSettingsStore()
    store.save({ activePresetId: preset.id, presets: [preset] })
    const snapshot = store.snapshot()

    const messages = compilePromptMessages('continue', {
      instruction: '执行 Kemini 风格任务',
      materials: {
        history: [{ role: 'user', content: '前情提要正文' }]
      }
    }, snapshot)

    const contents = messages.map((m) => m.content)
    const taskMsgIndex = contents.findIndex((c) => c.includes('执行 Kemini 风格任务'))
    const histMsgIndex = contents.indexOf('前情提要正文')

    expect(taskMsgIndex).toBeGreaterThan(0)
    expect(histMsgIndex).toBeGreaterThan(taskMsgIndex)
  })

  it('in_chat 深度与位置在装配时忠实保留，不被抹平为 relative 和 depth 0', () => {
    const preset: NovelPromptPreset = {
      id: 'p-inchat-fidelity',
      name: 'In-Chat 保真预设',
      blocks: [
        { id: 'b-hist', name: 'Chat History', role: 'user', content: '', enabled: true, position: 'relative', depth: 0, order: 1, marker: 'marker.history' },
        { id: 'b-tail', name: 'Tail Inject', role: 'system', content: '【末尾穿插提示】', enabled: true, position: 'in_chat', depth: 1, order: 2 }
      ],
      createdAt: 1,
      updatedAt: 1
    }
    const store = new PromptSettingsStore()
    store.save({ activePresetId: 'p-inchat-fidelity', presets: [preset] })
    const snapshot = store.snapshot()

    const defs = resolvePromptDefinitions('continue', snapshot)
    const tailDef = defs.find((d) => d.id === 'b-tail')
    expect(tailDef?.position).toBe('in_chat')
    expect(tailDef?.depth).toBe(1)

    const messages = compilePromptMessages('continue', {
      instruction: '续写',
      materials: {
        history: [
          { role: 'user', content: '消息1' },
          { role: 'assistant', content: '消息2' }
        ]
      }
    }, snapshot)

    const contents = messages.map((m) => m.content)
    // depth 1 应该穿插在倒数第1条消息之前（即 消息1 之后，消息2 之前）
    const msg1Index = contents.indexOf('消息1')
    const tailIndex = contents.indexOf('【末尾穿插提示】')
    const msg2Index = contents.indexOf('消息2')

    expect(tailIndex).toBe(msg1Index + 1)
    expect(msg2Index).toBe(tailIndex + 1)
  })

  it('回归验证 Meowssiah 1.9.12 预设：准确采用 character_id 100001 排序，转换长思考，识别任务插槽', () => {
    const raw = readFileSync(new URL('./fixtures/tavern-presets/Meowssiah_1.9.12.json', import.meta.url), 'utf8')
    const preset = parseTavernPreset(raw, 'Meowssiah 1.9.12')

    // 1. 验证 Prompt #50 (【别关】) 准确被识别为 marker.task，且处于正确序号位置，占位符内容清空且 role 为 user
    const taskBlock = preset.blocks.find((b) => b.name === '【别关】')
    expect(taskBlock).toBeDefined()
    expect(taskBlock?.marker).toBe('marker.task')
    expect(taskBlock?.content).toBe('')
    expect(taskBlock?.role).toBe('user')

    // 2. 验证 Prompt #51 (长思考) 宏已转换为思考指令，且保持启用
    const deepthinkBlock = preset.blocks.find((b) => b.name === '长思考')
    expect(deepthinkBlock).toBeDefined()
    expect(deepthinkBlock?.enabled).toBe(true)
    expect(deepthinkBlock?.content).toContain('深度思考要求')
    expect(deepthinkBlock?.content).not.toContain('<<<|catgodml|deepthink>>>')

    // 3. 验证 Prompt #45 (📏<game>标签（别关）) 清除了 catgodml 宏
    const gameBlock = preset.blocks.find((b) => b.name === '📏<game>标签（别关）')
    expect(gameBlock).toBeDefined()
    expect(gameBlock?.content).toContain('正文要用<game></game>标签包上')
    expect(gameBlock?.content).not.toContain('catgodml')

    // 4. 验证 Prompt #46 (📏行动选项) 正确清洗宏并保留 option 指令
    const optBlock = preset.blocks.find((b) => b.name === '📏行动选项')
    expect(optBlock).toBeDefined()
    expect(optBlock?.content).toContain('<options>')
    expect(optBlock?.content).not.toContain('catgodml')

    // 5. 验证 SPreset 配置被正确置为关闭
    const spresetBlock = preset.blocks.find((b) => b.name === 'SPreset配置')
    if (spresetBlock) {
      expect(spresetBlock.enabled).toBe(false)
    }

    // 6. 验证任务指令正确装配编译到 taskBlock 位置，且未产生冗余的系统级「【作者任务】」假消息
    const store = new PromptSettingsStore()
    store.save({ activePresetId: preset.id, presets: [preset] })
    const snapshot = store.snapshot()

    const messages = compilePromptMessages('continue', {
      instruction: '请描写韩立突破瓶颈的瞬间',
      materials: {
        knowledge: [{ role: 'user', content: '世界观：长春功第六层' }],
        history: [{ role: 'user', content: '前文正文：灵气汇聚' }]
      }
    }, snapshot)

    const contents = messages.map((m) => m.content)
    const taskMsgIndex = contents.findIndex((c) => c.includes('请描写韩立突破瓶颈的瞬间'))
    const thinkMsgIndex = contents.findIndex((c) => c.includes('深度思考要求'))

    expect(taskMsgIndex).toBeGreaterThan(0)
    expect(thinkMsgIndex).toBeGreaterThan(taskMsgIndex)
    expect(contents).not.toContain('【作者任务】')
  })
})
