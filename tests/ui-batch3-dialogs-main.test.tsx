/** @vitest-environment jsdom */
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearScrollSyncLock,
  createScrollSyncState,
  syncPanelScroll
} from '../src/renderer/utils/diffScrollSync'
import { decideScrollBehavior } from '../src/renderer/utils/chatScroll'
import { AcceptancePreviewDialog } from '../src/renderer/components/dialogs/AcceptancePreviewDialog'
import { BackupDialog } from '../src/renderer/components/dialogs/BackupDialog'
import { CandidateReviewDialog } from '../src/renderer/components/dialogs/CandidateReviewDialog'
import { ChatWorkbenchDialog } from '../src/renderer/components/dialogs/ChatWorkbenchDialog'
import { ConfirmActionDialog } from '../src/renderer/components/dialogs/ConfirmActionDialog'
import { ConnectionDialog } from '../src/renderer/components/dialogs/ConnectionDialog'
import { ConnectionEditDialog } from '../src/renderer/components/dialogs/ConnectionEditDialog'
import { ConsistencyIssuesDialog } from '../src/renderer/components/dialogs/ConsistencyIssuesDialog'
import { ContentTargetConfirmDialog } from '../src/renderer/components/dialogs/ContentTargetConfirmDialog'
import { ContextPreviewDialog } from '../src/renderer/components/dialogs/ContextPreviewDialog'
import { CreativeSettingsDialog } from '../src/renderer/components/dialogs/CreativeSettingsDialog'
import { ExportDialog } from '../src/renderer/components/dialogs/ExportDialog'
import { CreateSnapshotDialog } from '../src/renderer/components/dialogs/CreateSnapshotDialog'
import { DialogHost } from '../src/renderer/features/dialogs/DialogHost'
import { useProjectStore } from '../src/renderer/stores/useProjectStore'
import { useWorkbenchStore } from '../src/renderer/stores/useWorkbenchStore'
import { useTaskStore } from '../src/renderer/stores/useTaskStore'
import { useEditorStore } from '../src/renderer/stores/useEditorStore'
import type {
  AiFactSuggestion,
  ChapterHeader,
  ConsistencyIssue,
  KnowledgeEntry,
  ModelConnectionSummary,
  NovelPromptPreset
} from '../src/shared/project'

vi.mock('../src/renderer/components/editor/ProseEditor.js', () => ({
  ProseEditor: ({ value, onChange, readOnly }: any) => (
    <textarea
      aria-label="作品规则正文"
      value={value}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}))

const sessionId = '00000000-0000-4000-8000-000000000010'
const chapterId = '00000000-0000-4000-8000-000000000020'
const connId = '00000000-0000-4000-8000-000000000030'
const entryId = '00000000-0000-4000-8000-000000000040'
const presetId = '00000000-0000-4000-8000-000000000050'
const chatSessionId = '00000000-0000-4000-8000-000000000060'

const sampleChapter: ChapterHeader = {
  id: chapterId,
  title: '第一章 云起',
  position: 0,
  version: 1,
  characterCount: 1200,
  createdAt: 1000,
  updatedAt: 2000
}

const sampleConnection: ModelConnectionSummary = {
  id: connId,
  name: 'DeepSeek 主力模型',
  kind: 'generation',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  isLocalService: false,
  hasSecret: true,
  contextWindow: 64000,
  maxOutputTokens: 4096,
  safetyMarginRatio: 0.1,
  tokenEstimationRatio: 1.3,
  batchSize: 16,
  capabilities: { streaming: true, jsonSchema: true, temperature: true, usage: true },
  reasoningEffort: 'high',
  confirmedContentTargetFingerprint: 'abc123fingerprint',
  confirmedAt: 1500,
  version: 1,
  createdAt: 1000,
  updatedAt: 2000
}

const sampleEntry: KnowledgeEntry = {
  id: entryId,
  knowledgeKind: 'character',
  title: '韩立',
  authorContent: '性格沉稳谨慎，七玄门弟子。',
  aliases: [],
  tags: [],
  state: 'active',
  version: 2,
  createdAt: 1000,
  updatedAt: 2000
}

const sampleSuggestion: AiFactSuggestion = {
  id: 'sug-1',
  knowledgeKind: 'character',
  normalizedSubject: '韩立',
  predicate: 'obtain',
  valueJson: '"神秘小绿瓶"',
  displayText: '获得神秘小绿瓶。',
  state: 'pending',
  analysisTaskId: 'task-k-1',
  version: 1,
  evidences: [],
  createdAt: 1000
}

const sampleIssue: ConsistencyIssue = {
  id: 'issue-1',
  chapterId,
  chapterVersion: 1,
  issueType: 'timeline_contradiction',
  severity: 'high',
  state: 'open',
  description: '年份矛盾：第一章提及三年前入谷，第三章却写成五年前。',
  analysisTaskId: 'task-a-1',
  evidences: [
    {
      id: 'ev-1',
      ownerType: 'consistency_issue',
      ownerId: 'issue-1',
      chapterId,
      chapterVersion: 1,
      startOffset: 10,
      endOffset: 18,
      excerpt: '五年前拜入七玄门',
      state: 'valid',
      createdAt: 1000
    }
  ],
  version: 1,
  createdAt: 1000
}

const samplePreset: NovelPromptPreset = {
  id: presetId,
  name: '仙侠定制预设',
  description: '测试预设',
  blocks: [
    {
      id: 'blk-1',
      name: '系统创作设定',
      role: 'system',
      content: '保持冷峻文风',
      enabled: true,
      position: 'relative',
      depth: 0,
      order: 0,
      marker: 'marker.knowledge'
    }
  ],
  createdAt: 1000,
  updatedAt: 2000
}

function createNovelAgentMock(overrides: Record<string, any> = {}) {
  const base = {
    knowledge: {
      list: vi.fn().mockResolvedValue([sampleEntry]),
      previewSuggestionAcceptance: vi.fn().mockResolvedValue({
        suggestion: sampleSuggestion,
        targetEntry: sampleEntry,
        targetExpectedVersion: sampleEntry.version,
        draft: {
          title: sampleEntry.title,
          kind: sampleEntry.knowledgeKind,
          authorContent: `${sampleEntry.authorContent}\n获得神秘小绿瓶。`
        }
      }),
      acceptSuggestion: vi.fn().mockResolvedValue(sampleEntry),
      search: vi.fn().mockResolvedValue([])
    },
    backup: {
      list: vi.fn().mockResolvedValue([
        {
          id: 'backup-very-long-identifier-20261111-sqlite-consistent-snapshot',
          path: 'C:/tmp/backup-1.db',
          sizeBytes: 102400,
          createdAt: 1700000000000,
          tag: 'manual'
        }
      ]),
      create: vi.fn(),
      restore: vi.fn(),
      openLocation: vi.fn()
    },
    consistencyIssue: {
      list: vi.fn().mockResolvedValue([sampleIssue]),
      review: vi.fn().mockResolvedValue(sampleIssue)
    },
    connection: {
      list: vi.fn().mockResolvedValue([sampleConnection]),
      test: vi.fn().mockResolvedValue({ success: true, latencyMs: 42 }),
      delete: vi.fn(),
      confirmContentTarget: vi.fn().mockResolvedValue(sampleConnection)
    },
    taskRoute: {
      set: vi.fn().mockResolvedValue([])
    },
    diagnostics: {
      getLogState: vi.fn().mockResolvedValue({ detailedLoggingEnabled: false, logFilePath: null }),
      setDetailedLogging: vi.fn().mockResolvedValue({ detailedLoggingEnabled: false, logFilePath: null }),
      clearDetailedLogs: vi.fn().mockResolvedValue(undefined)
    },
    project: {
      export: vi.fn().mockResolvedValue({ savedPath: 'C:/exports/novel.txt' })
    },
    export: {
      run: vi.fn().mockResolvedValue({ outputPath: 'C:/exports/novel.txt' })
    },
    context: {
      preview: vi.fn().mockResolvedValue({
        id: 'pkg-1',
        taskType: 'continue',
        target: { chapterId },
        connectionId: connId,
        configurationFingerprint: 'fp-1234567890abcdef',
        promptSnapshot: {
          activePreset: null,
          definitionFingerprint: 'def-fp',
          fingerprint: 'snap-fp',
          budget: {
            connectionId: connId,
            connectionVersion: 1,
            contextWindow: 64000,
            maxOutputTokens: 4096,
            safetyMarginRatio: 0.1,
            tokenEstimationRatio: 1.3
          }
        },
        messages: [{ role: 'user', content: '请续写' }],
        items: [],
        excludedItems: [],
        estimatedInputTokens: 120,
        availableInputTokens: 50000,
        warnings: []
      }),
      get: vi.fn().mockResolvedValue(null)
    },
    prompt: {
      getPresetStore: vi.fn().mockResolvedValue({
        store: { activePresetId: presetId, presets: [samplePreset], scriptExecutionEnabled: false },
        warnings: []
      }),
      savePresetStore: vi.fn().mockImplementation(async (store) => ({ store, warnings: [] })),
      getBundle: vi.fn().mockResolvedValue({
        rules: { content: '## 第一条\n严禁跳脱', version: 1 },
        presets: [
          {
            id: 'inst-1',
            taskType: 'continue',
            name: '默认续写指令',
            instruction: '延续前文节奏。',
            version: 1,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        styleSamples: [
          { id: 'sty-1', name: '古风 sample', tags: ['古典'], content: '长风破浪。', version: 1, createdAt: 1, updatedAt: 1 }
        ]
      })
    },
    preset: {
      list: vi.fn().mockResolvedValue([
        {
          id: 'inst-1',
          taskType: 'continue',
          name: '默认续写指令',
          instruction: '延续前文节奏。',
          version: 1,
          createdAt: 1,
          updatedAt: 1
        }
      ])
    },
    styleSample: { list: vi.fn().mockResolvedValue([]) },
    candidate: {
      list: vi.fn().mockResolvedValue([
        {
          id: 'cand-1',
          taskId: 't-1',
          chapterId,
          chapterVersion: 1,
          version: 1,
          state: 'ready',
          taskType: 'continue',
          createdAt: 1000,
          updatedAt: 2000,
          previewExcerpt: '一段很长很长的候选文本预览摘要用于测试纵向堆叠与文本截断行为'
        }
      ]),
      get: vi.fn().mockResolvedValue({
        id: 'cand-1',
        taskId: 't-1',
        chapterId,
        chapterVersion: 1,
        originalContent: '原文内容',
        rawOutput: '候选内容',
        version: 1,
        state: 'ready',
        taskType: 'continue',
        hunks: [
          {
            id: 'h-1',
            candidateId: 'cand-1',
            position: 0,
            hunkType: 'replace',
            originalContent: '原文内容',
            candidateContent: '候选内容',
            selected: true
          }
        ],
        createdAt: 1000,
        updatedAt: 2000
      }),
      apply: vi.fn().mockResolvedValue({ chapter: { ...sampleChapter, version: 2 } }),
      onDelta: vi.fn().mockReturnValue(() => {}),
      onDone: vi.fn().mockReturnValue(() => {})
    },
    chapter: {
      list: vi.fn().mockResolvedValue([sampleChapter])
    },
    task: {
      list: vi.fn().mockResolvedValue([
        {
          id: 't-done',
          type: 'continue',
          state: 'completed',
          createdAt: 1000
        }
      ])
    },
    chat: {
      list: vi.fn().mockResolvedValue([
        {
          id: chatSessionId,
          title: '剧情推演会话',
          workflowType: 'creation_workflow',
          targetChapterId: chapterId,
          stage: 'direction',
          version: 1,
          createdAt: 1000,
          updatedAt: 2000
        }
      ]),
      listMessages: vi.fn().mockResolvedValue([
        {
          id: 'msg-1',
          chatSessionId,
          role: 'assistant',
          state: 'completed',
          content: '历史消息内容第一条。',
          createdAt: 1000
        }
      ]),
      getSummary: vi.fn().mockResolvedValue(null),
      onDelta: vi.fn().mockReturnValue(() => {}),
      onDone: vi.fn().mockReturnValue(() => {}),
      send: vi.fn().mockResolvedValue(undefined)
    },
    outline: {
      getLatestChapterOutline: vi.fn().mockResolvedValue(null),
      getGlobal: vi.fn().mockResolvedValue({ content: '', version: 1 }),
      getBookOutline: vi.fn().mockResolvedValue({ content: '', version: 1 }),
      listVolumes: vi.fn().mockResolvedValue([])
    },
    ...overrides
  }
  return base
}

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: vi.fn()
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  })
  useProjectStore.setState({ project: null, chapters: [], selectedChapterId: null })
  useWorkbenchStore.setState({ activeDialog: null, dialogPayload: null })
  useEditorStore.getState().loadChapter(null)
  useTaskStore.setState({ tasks: [], activeTaskId: null })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Batch 3 DialogHost & Main Dialogs fixes', () => {
  it('diffScrollSync suppresses programmatic echo across RAF ticks without dropping continuous active scrolling', () => {
    let nextRafId = 1
    const rafMap = new Map<number, FrameRequestCallback>()
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++
      rafMap.set(id, cb)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafMap.delete(id)
    })

    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)

    const left = { scrollTop: 300, scrollHeight: 1500, clientHeight: 500 }
    const right = { scrollTop: 0, scrollHeight: 2500, clientHeight: 500 }
    const state = createScrollSyncState()

    // Active left scroll drives right proportionally: 300/1000 * 2000 = 600
    expect(syncPanelScroll({ side: 'left', source: left, target: right, state })).toBe(true)
    expect(right.scrollTop).toBe(600)

    // Programmatic echo on right must be blocked
    expect(syncPanelScroll({ side: 'right', source: right, target: left, state })).toBe(false)

    // First RAF tick only clears half of double-RAF — echo on right is STILL blocked within cooldown window
    now = 1010
    const firstId = Array.from(rafMap.keys())[0]
    const firstCb = rafMap.get(firstId)
    rafMap.delete(firstId)
    firstCb?.(now)
    expect(syncPanelScroll({ side: 'right', source: right, target: left, state })).toBe(false)

    // Continuous fast active scroll on same side ('left') MUST NOT be dropped while lock is held
    left.scrollTop = 500
    expect(syncPanelScroll({ side: 'left', source: left, target: right, state })).toBe(true)
    expect(right.scrollTop).toBe(1000)

    // After cooldown expires and double-RAF frames finish, opposite side can lead again
    now = 1200
    while (rafMap.size > 0) {
      const id = Array.from(rafMap.keys())[0]
      const cb = rafMap.get(id)
      rafMap.delete(id)
      cb?.(now)
    }
    expect(syncPanelScroll({ side: 'right', source: right, target: left, state })).toBe(true)

    clearScrollSyncLock(state)
    expect(state.activeSide).toBeNull()
  })

  it('uses auto immediate scroll for user_send so smooth scroll never hijacks later scroll position', () => {
    expect(decideScrollBehavior('user_send', false)).toEqual({
      shouldScroll: true,
      behavior: 'auto',
      force: true
    })
  })

  it('unlocks DialogContent w-150 widths and fixes DialogFooter sm:justify-between / ExportDialog nesting', async () => {
    Object.defineProperty(window, 'novelAgent', { configurable: true, value: createNovelAgentMock() })

    render(<ConsistencyIssuesDialog sessionId={sessionId} chapters={[sampleChapter]} isReadOnly={false} onClose={vi.fn()} onNavigateChapter={vi.fn()} />)
    await screen.findByText(/年份矛盾：第一章提及三年前入谷/)
    let popup = document.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    let footer = document.querySelector('[data-slot="dialog-footer"]') as HTMLElement
    expect(popup.className).toContain('w-[min(92vw,896px)]')
    expect(footer.className).toContain('sm:justify-between')
    expect(footer.className).toContain('shrink-0')
    expect(document.querySelector('.h-\\[460px\\]')).toBeNull()
    expect(document.querySelector('[data-slot="card-content"]')).toBeNull()
    cleanup()

    render(<ConnectionEditDialog connection={sampleConnection} onClose={vi.fn()} onSaved={vi.fn()} />)
    popup = document.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    footer = document.querySelector('[data-slot="dialog-footer"]') as HTMLElement
    expect(popup.className).toContain('w-[min(92vw,896px)]')
    expect(footer.className).toContain('sm:justify-between')
    expect(document.querySelector('.h-\\[480px\\]')).toBeNull()
    expect(document.querySelector('[data-slot="card-content"]')).toBeNull()
    cleanup()

    render(<BackupDialog sessionId={sessionId} isReadOnly={false} onClose={vi.fn()} onRestored={vi.fn()} />)
    await screen.findByText(/backup-very-long-identifier/)
    popup = document.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    footer = document.querySelector('[data-slot="dialog-footer"]') as HTMLElement
    expect(popup.className).toContain('w-[min(92vw,672px)]')
    expect(footer.className).toContain('sm:justify-between')
    expect(document.querySelector('.h-64')).toBeNull()
    cleanup()

    render(<AcceptancePreviewDialog sessionId={sessionId} suggestion={sampleSuggestion} onClose={vi.fn()} onAccepted={vi.fn()} />)
    popup = document.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    footer = document.querySelector('[data-slot="dialog-footer"]') as HTMLElement
    expect(popup.className).toContain('w-[min(92vw,672px)]')
    expect(popup.className).toContain('max-h-[85vh]')
    expect(footer.className).not.toContain('pr-1')
    cleanup()

    render(<ExportDialog sessionId={sessionId} chapters={[sampleChapter]} canExportAnalysis={false} onClose={vi.fn()} />)
    popup = document.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    expect(popup.className).toContain('w-[min(92vw,576px)]')
    expect(popup.className).toContain('max-h-[85vh]')
    fireEvent.click(screen.getByRole('button', { name: '选择位置并导出' }))
    await screen.findByText('导出成功！')
    const contentSlot = document.querySelector('[data-slot="dialog-content"]') as HTMLElement
    const footers = contentSlot.querySelectorAll('[data-slot="dialog-footer"]')
    expect(footers).toHaveLength(1)
    expect(footers[0].parentElement).toBe(contentSlot)
    cleanup()

    render(<ConfirmActionDialog isOpen title="危险操作" message="确认?" onConfirm={vi.fn()} onCancel={vi.fn()} />)
    expect((document.querySelector('[data-slot="alert-dialog-popup"]') as HTMLElement).className).toContain('max-h-[85vh]')
    expect((document.querySelector('[data-slot="alert-dialog-footer"]') as HTMLElement).className).toContain('shrink-0')
    cleanup()

    render(<ContentTargetConfirmDialog connection={sampleConnection} onClose={vi.fn()} onConfirmed={vi.fn()} />)
    expect((document.querySelector('[data-slot="dialog-popup"]') as HTMLElement).className).toContain('max-h-[85vh]')
    expect(document.querySelector('[data-slot="card-content"]')).toBeNull()
    cleanup()

    render(<CreateSnapshotDialog error="" onCancel={vi.fn()} onConfirm={vi.fn()} />)
    expect((document.querySelector('[data-slot="dialog-popup"]') as HTMLElement).className).toContain('max-h-[85vh]')
    expect((document.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('shrink-0')
  })

  it('displays human-readable labels on closed Select triggers across all main dialogs', async () => {
    Object.defineProperty(window, 'novelAgent', { configurable: true, value: createNovelAgentMock() })

    // 1. AcceptancePreviewDialog: kind select shows "人物", target merge select shows entry label
    render(<AcceptancePreviewDialog sessionId={sessionId} suggestion={sampleSuggestion} onClose={vi.fn()} onAccepted={vi.fn()} />)
    await waitFor(() => expect((window as any).novelAgent.knowledge.list).toHaveBeenCalled())
    const mergeCheckbox = screen.getAllByRole('checkbox')[1]
    fireEvent.click(mergeCheckbox)
    expect(await screen.findByText('[人物] 韩立 (v2)')).toBeTruthy()
    expect(screen.queryByText(entryId)).toBeNull()
    expect(screen.getByText('人物')).toBeTruthy()
    cleanup()

    // 2. ConnectionDialog TaskRoutes tab shows connection name+model rather than raw connId
    render(
      <ConnectionDialog
        sessionId={sessionId}
        initialRoutes={[{ taskType: 'continue', connectionId: connId, resolution: 'configured' } as any]}
        isReadOnly={false}
        canUsePipelines={false}
        onClose={vi.fn()}
        onRoutesChanged={vi.fn()}
      />
    )
    fireEvent.click(await screen.findByRole('tab', { name: /任务路由/ }))
    expect((await screen.findAllByText('DeepSeek 主力模型 (deepseek-chat)')).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(connId)).toBeNull()
    cleanup()

    // 3. ConnectionEditDialog shows friendly labels for kind & reasoningEffort
    render(<ConnectionEditDialog connection={sampleConnection} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(screen.getByText('生成模型 (LLM)')).toBeTruthy()
    expect(screen.getByText('high (高思考预算 / 深度推理)')).toBeTruthy()
    cleanup()

    // 4. ContextPreviewDialog shows friendly labels on taskType, preset, creativity
    render(<ContextPreviewDialog sessionId={sessionId} chapters={[sampleChapter]} initialTaskType="continue" onClose={vi.fn()} />)
    await waitFor(() => expect((window as any).novelAgent.connection.list).toHaveBeenCalled())
    expect(screen.getByText('正文续写 (continue)')).toBeTruthy()
    expect(screen.getByText('(不使用预设)')).toBeTruthy()
    expect(screen.getByText('适度拓展')).toBeTruthy()
    expect(screen.getByText('DeepSeek 主力模型 (deepseek-chat)')).toBeTruthy()
    expect(document.querySelector('[data-slot="card-content"]')).toBeNull()
    cleanup()

    // 5. CreativeSettingsDialog: active preset & block role/position/marker selects show labels, header pe-12, tabs data-active
    render(<CreativeSettingsDialog sessionId={sessionId} onClose={vi.fn()} onPreview={vi.fn()} />)
    await screen.findByText('仙侠定制预设')
    const header = document.querySelector('[data-slot="dialog-header"]') as HTMLElement
    expect(header.className).toContain('pe-12')
    const tabTrigger = screen.getByRole('tab', { name: /预设与提示词/ })
    expect(tabTrigger.className).toContain('data-active:')
    expect(tabTrigger.className).not.toContain('data-[state=active]')
    expect(screen.getByText('System (系统)')).toBeTruthy()
    expect(screen.getByText('标准相对顺序')).toBeTruthy()
    expect(screen.getAllByText('设定库资料插槽 (知识库)').length).toBeGreaterThanOrEqual(1)
    expect(document.querySelector('[data-slot="card-content"]')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: '全书创作规则' }))
    const editorTextarea = await screen.findByLabelText('作品规则正文')
    expect((editorTextarea.parentElement as HTMLElement).className).toContain('min-h-[120px]')

    fireEvent.click(screen.getByRole('tab', { name: /指令预设库/ }))
    const presetSectionTitle = await screen.findByText('指令预设')
    expect(presetSectionTitle.className).toContain('whitespace-nowrap')
    expect(presetSectionTitle.className).toContain('shrink-0')
    expect(screen.getByText('全部任务类型')).toBeTruthy()
    expect(screen.getByText('正文续写')).toBeTruthy()
  })

  it('uses native buttons for CandidateReviewDialog cards & ChatWorkbenchDialog tab chips and preserves scroll on onDone', async () => {
    let onDoneHandler: ((payload: any) => void) | undefined
    const mock = createNovelAgentMock({
      chat: {
        list: vi.fn().mockResolvedValue([
          {
            id: chatSessionId,
            title: '剧情推演会话',
            workflowType: 'creation_workflow',
            targetChapterId: chapterId,
            stage: 'direction',
            version: 1,
            createdAt: 1000,
            updatedAt: 2000
          }
        ]),
        listMessages: vi.fn().mockResolvedValue([
          {
            id: 'msg-1',
            chatSessionId,
            role: 'assistant',
            state: 'completed',
            content: '历史消息内容第一条。',
            createdAt: 1000
          }
        ]),
        getSummary: vi.fn().mockResolvedValue(null),
        onDelta: vi.fn().mockReturnValue(() => {}),
        onDone: vi.fn().mockImplementation((cb: (payload: any) => void) => {
          onDoneHandler = cb
          return () => {}
        }),
        send: vi.fn().mockResolvedValue(undefined)
      }
    })
    Object.defineProperty(window, 'novelAgent', { configurable: true, value: mock })

    // CandidateReviewDialog: .candidate-card is native button without @appica Button h-10 px-5
    render(
      <CandidateReviewDialog
        sessionId={sessionId}
        chapters={[sampleChapter]}
        initialCandidateId="cand-1"
        isReadOnly={false}
        onClose={vi.fn()}
        onApplied={vi.fn()}
      />
    )
    const candidateCard = await waitFor(() => {
      const el = document.querySelector('.candidate-card') as HTMLButtonElement | null
      expect(el).toBeTruthy()
      return el!
    })
    expect(candidateCard.tagName).toBe('BUTTON')
    expect(candidateCard.className).not.toContain('h-10')
    expect(candidateCard.className).not.toContain('px-5')
    const footerEl = document.querySelector('footer.dialog-footer') as HTMLElement
    expect(footerEl.className).toContain('mt-0')
    expect(footerEl.className).toContain('shrink-0')
    cleanup()

    // ChatWorkbenchDialog: tab-chip native button, chapter Select shows friendly label, onDone preserves scrolled-up position
    render(
      <ChatWorkbenchDialog
        sessionId={sessionId}
        chapters={[sampleChapter]}
        isReadOnly={false}
        onClose={vi.fn()}
      />
    )
    await screen.findByText('历史消息内容第一条。')
    const scrollContainer = document.querySelector('.chat-messages-container') as HTMLElement
    Object.defineProperty(scrollContainer, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(scrollContainer, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scrollContainer, 'scrollTop', { configurable: true, writable: true, value: 120 })
    fireEvent.scroll(scrollContainer)

    const scrollToSpy = vi.mocked(scrollContainer.scrollTo)
    scrollToSpy.mockClear()

    await act(async () => {
      onDoneHandler?.({ chatSessionId })
    })
    // Wait for listMessages refresh after onDone
    await waitFor(() => expect(mock.chat.listMessages).toHaveBeenCalledTimes(2))
    // User had scrolled up (120 of 800 max) -> must NOT hijack scroll back to bottom
    expect(scrollToSpy).not.toHaveBeenCalled()
    expect(scrollContainer.scrollTop).toBe(120)

    // Verify new session tab-chips & chapter Select label
    fireEvent.click(screen.getByRole('button', { name: '新建' }))
    const tabChips = Array.from(document.querySelectorAll('.tab-chip'))
    expect(tabChips.length).toBe(2)
    expect(tabChips[0].className).not.toContain('h-10')
    expect(screen.getByText('第 1 章: 第一章 云起')).toBeTruthy()
  })

  it('connects SpotlightTour onStepChange in DialogHost to open and switch tour scene dialogs and normalizes completed task progress to 1', async () => {
    const mock = createNovelAgentMock()
    Object.defineProperty(window, 'novelAgent', { configurable: true, value: mock })

    useProjectStore.setState({
      project: { sessionId, mode: 'read_write', taskRoutes: [], capabilities: {} } as any,
      chapters: [sampleChapter],
      selectedChapterId: chapterId
    })
    useWorkbenchStore.getState().openDialog('tour')

    render(<DialogHost />)

    // Step 1 ('connection-scene') opens ConnectionDialog automatically
    await waitFor(() => expect(document.querySelector('.connection-dialog')).toBeTruthy())

    // Advance to Step 2 ('chapter-scene', sceneDialog: null) closes ConnectionDialog while keeping SpotlightTour active
    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    await waitFor(() => expect(document.querySelector('.connection-dialog')).toBeNull())
    expect(screen.getByText(/步骤 2 \/ 9/)).toBeTruthy()

    // Jump to Step 4 ('context-scene') opens ContextPreviewDialog automatically
    fireEvent.click(screen.getByTitle('跳转至第 4 步'))
    await waitFor(() => expect(document.querySelector('.context-preview-dialog')).toBeTruthy())

    // Closing tour closes scene dialog too
    fireEvent.click(screen.getByRole('button', { name: '跳过引导' }))
    await waitFor(() => expect(document.querySelector('.context-preview-dialog')).toBeNull())
    expect(useWorkbenchStore.getState().activeDialog).toBeNull()

    // Verify completed tasks refreshed from DialogHost use 0..1 scale (`1`, not `100`)
    useWorkbenchStore.getState().openDialog('candidate', { candidateId: 'cand-1' })
    await screen.findByText('原文内容')
    const writeBackBtn = screen.getByRole('button', { name: '写回正文' })
    await act(async () => {
      fireEvent.click(writeBackBtn)
    })
    await waitFor(() => {
      const doneTask = useTaskStore.getState().tasks.find((t) => t.id === 't-done')
      expect(doneTask?.progress).toBe(1)
    })
  })
})
