/** @vitest-environment jsdom */
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StartAnalysisDialog } from '../src/renderer/components/dialogs/StartAnalysisDialog'
import { SuggestionReviewDialog } from '../src/renderer/components/dialogs/SuggestionReviewDialog'
import { SynopsisDialog } from '../src/renderer/components/dialogs/SynopsisDialog'
import { SearchDialog } from '../src/renderer/components/dialogs/SearchDialog'
import { SnapshotPreviewDialog } from '../src/renderer/components/dialogs/SnapshotPreviewDialog'
import { LiteraryReportsDialog } from '../src/renderer/components/dialogs/LiteraryReportsDialog'
import { PresetConversionDialog } from '../src/renderer/components/dialogs/PresetConversionDialog'
import { PresetConversionReportDialog } from '../src/renderer/components/dialogs/PresetConversionReportDialog'
import { PresetConversionReportView } from '../src/renderer/components/dialogs/PresetConversionReportView'
import { BookSummaryDialog } from '../src/renderer/components/dialogs/BookSummaryDialog'
import { KnowledgeBaseDialog } from '../src/renderer/components/dialogs/KnowledgeBaseDialog'
import { OutlineEditorDialog } from '../src/renderer/components/dialogs/OutlineEditorDialog'
import { ModelLogDialog } from '../src/renderer/components/dialogs/ModelLogDialog'
import { SpotlightTour, type TourStep } from '../src/renderer/components/dialogs/SpotlightTour'
import type {
  ChapterHeader,
  ChapterSnapshotDetail,
  KnowledgeEntry,
  LiteraryReportDetail,
  ModelLogEntry,
  PresetConversionInspection,
  PresetConversionReport,
  ShimDiagnostic,
  TaskDetail
} from '../src/shared/project'

const SAMPLE_CHAPTERS: ChapterHeader[] = [
  { id: 'c1', title: '第一章 青牛镇', position: 0, version: 1, characterCount: 2200, createdAt: 1, updatedAt: 1 },
  { id: 'c2', title: '第二章 七玄门', position: 1, version: 1, characterCount: 2800, createdAt: 1, updatedAt: 1 }
]

const SAMPLE_REPORT: PresetConversionReport = {
  sourceFingerprint: 'fp-src-1',
  fileName: 'preset.json',
  referenceVersion: '2026-10-12.1',
  references: [],
  model: {
    connectionId: 'conn-1',
    connectionVersion: 1,
    name: 'DeepSeek V3',
    model: 'deepseek-chat'
  },
  createdAt: 1700000000000,
  convertedFingerprint: 'fp-conv-1',
  modified: false,
  compatibility: 'ai-adapted-static',
  items: [
    {
      sourceId: 'src-1',
      path: '$.extensions.very_long_namespace.scripts.alpha.beta[0]',
      name: '超长脚本规则',
      kind: 'script',
      disposition: 'adapted',
      reason: '已静态重写为创作规范说明',
      targetBlockIds: ['blk-1'],
      losses: ['动态运行时状态不可用']
    }
  ],
  warnings: [],
  usage: {
    promptTokens: 1000,
    completionTokens: 250,
    totalTokens: 1250,
    requests: 1,
    reportedRequests: 1
  }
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
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('Batch 3 Group B Dialogs layout, scroll & Select fixes', () => {
  it('StartAnalysisDialog unlocks w-150, uses 3-col button cards, flex-1 ScrollArea, and Select closed labels', async () => {
    vi.stubGlobal('novelAgent', {
      connection: {
        list: vi.fn().mockResolvedValue([
          {
            id: '00000000-0000-4000-8000-000000000001',
            name: '主力模型',
            model: 'gpt-4o',
            baseUrl: 'https://api.example.com/v1',
            confirmedContentTargetFingerprint: 'fp-1'
          }
        ])
      },
      preset: {
        list: vi.fn().mockResolvedValue([
          { id: 'preset-a', name: '古风长篇细纲预设', taskType: 'book_summary', instruction: '保持冷静叙事' }
        ])
      },
      analysis: { start: vi.fn() }
    })

    render(
      <StartAnalysisDialog
        sessionId="s1"
        chapters={SAMPLE_CHAPTERS}
        canUsePipelines={true}
        initialType="book_summary"
        isReadOnly={false}
        onClose={vi.fn()}
        onStarted={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('主力模型 (gpt-4o) - api.example.com')).toBeTruthy()
      expect(screen.getByText('古风长篇细纲预设')).toBeTruthy()
    })

    const popup = document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    expect(popup.className).toContain('w-[min(92vw,920px)]')
    expect(popup.className).toContain('max-w-[920px]')

    const header = document.body.querySelector('[data-slot="dialog-header"]') as HTMLElement
    expect(header.className).toContain('pe-12')

    const footer = document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement
    expect(footer.className).toContain('sm:justify-between')
    expect(footer.className).toContain('flex-wrap')
    expect(footer.className).toContain('shrink-0')

    const scrollRoot = document.body.querySelector('[data-slot="scroll-area"]') as HTMLElement
    expect(scrollRoot.className).toContain('flex-1')
    expect(scrollRoot.className).toContain('min-h-0')
    expect(scrollRoot.className).not.toContain('max-h-[60vh]')

    expect(document.body.querySelector('[data-slot="card-content"]')).toBeNull()
    expect(document.body.querySelector('.lg\\:grid-cols-5')).toBeNull()
    expect(document.body.querySelector('.lg\\:grid-cols-3')).toBeTruthy()
  })

  it('SuggestionReviewDialog, SynopsisDialog, SearchDialog, SnapshotPreviewDialog & LiteraryReportsDialog use fluid heights, header pe-12, and unclipped layouts', async () => {
    vi.stubGlobal('novelAgent', {
      knowledge: {
        listSuggestions: vi.fn().mockResolvedValue([
          {
            id: 'sug-1',
            sessionId: 's1',
            knowledgeKind: 'character',
            normalizedSubject: '韩立',
            predicate: '持有法宝',
            displayText: 'LongUnbrokenIdentifierWithoutSpaces_1234567890_abcdefghijklmnop',
            confidence: 0.92,
            state: 'pending',
            version: 1,
            evidences: [
              {
                chapterTitle: '第一章 青牛镇',
                chapterVersion: 1,
                startOffset: 0,
                endOffset: 10,
                excerpt: '小绿瓶静静躺在怀中。'
              }
            ]
          }
        ])
      },
      synopsis: {
        get: vi.fn().mockResolvedValue(null)
      },
      chapterSummary: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'cs-1',
            chapterId: 'c1',
            chapterTitle: '第一章 青牛镇',
            chapterVersion: 1,
            summary: '第一句摘要内容。\n第二句完整摘要应该直接全文展示而不是被三行强行截断。',
            state: 'current',
            createdAt: 1700000000000
          }
        ])
      },
      index: {
        getStatus: vi.fn().mockResolvedValue({ state: 'current', searchRevision: 3, vectorMeta: null })
      },
      search: { keyword: vi.fn().mockResolvedValue([]) },
      report: {
        list: vi.fn().mockResolvedValue([{ id: 'rep-1', state: 'current', createdAt: 1700000000000 }]),
        get: vi.fn().mockResolvedValue({
          id: 'rep-1',
          state: 'current',
          sections: [
            {
              id: 'sec-1',
              literaryReportId: 'rep-1',
              position: 0,
              sectionType: 'theme',
              conclusion: '修仙问道，慎独求存。',
              content: '全书围绕凡人逆天改命展开深度讨论。',
              evidences: [],
              annotations: [
                {
                  id: 'ann-1',
                  reportSectionId: 'sec-1',
                  content: 'VeryLongAnnotationToken_abcdefghijklmnopqrstuvwxyz_123456',
                  createdAt: 1700000000000,
                  updatedAt: 1700000000000
                }
              ]
            }
          ]
        } satisfies Partial<LiteraryReportDetail>)
      }
    })

    // 1. SuggestionReviewDialog
    const sView = render(<SuggestionReviewDialog sessionId="s1" isReadOnly={false} onClose={vi.fn()} />)
    await screen.findByText('韩立')
    const sugPopup = document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    expect(sugPopup.className).toContain('w-[min(92vw,920px)]')
    expect((document.body.querySelector('[data-slot="dialog-header"]') as HTMLElement).className).toContain('pe-12')
    expect((document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('sm:justify-between')
    const sugScroll = document.body.querySelector('[data-slot="scroll-area"]') as HTMLElement
    expect(sugScroll.className).toContain('flex-1')
    expect(sugScroll.className).toContain('min-h-0')
    expect(sugScroll.className).not.toContain('h-96')
    expect(document.body.querySelector('[data-slot="card-content"]')).toBeNull()
    sView.unmount()

    // 2. SynopsisDialog
    const synView = render(
      <SynopsisDialog sessionId="s1" chapters={SAMPLE_CHAPTERS} isReadOnly={false} onClose={vi.fn()} onLaunchNew={vi.fn()} />
    )
    const fullSummaryEl = await screen.findByText(/第二句完整摘要应该直接全文展示/)
    expect(fullSummaryEl.className).not.toContain('line-clamp-3')
    expect((document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement).className).toContain('w-[min(92vw,920px)]')
    const synScroll = document.body.querySelector('[data-slot="scroll-area"]') as HTMLElement
    expect(synScroll.className).toContain('flex-1')
    expect(synScroll.className).not.toContain('h-[480px]')
    expect((document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('sm:justify-between')
    synView.unmount()

    // 3. SearchDialog
    const searchView = render(<SearchDialog sessionId="s1" onClose={vi.fn()} onNavigate={vi.fn()} />)
    await screen.findByText('输入关键词检索作品')
    expect((document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement).className).toContain('w-[min(92vw,920px)]')
    const searchScroll = document.body.querySelector('[data-slot="scroll-area"]') as HTMLElement
    expect(searchScroll.className).toContain('flex-1')
    expect(searchScroll.className).not.toContain('h-96')
    expect((document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('sm:justify-between')
    searchView.unmount()

    // 4. SnapshotPreviewDialog
    const snapshot: ChapterSnapshotDetail = {
      id: 'snap-1',
      chapterId: 'c1',
      name: '自动快照',
      title: '第一章 青牛镇',
      content: '正文内容示例。',
      snapshotKind: 'manual',
      chapterVersion: 2,
      permanent: false,
      createdAt: 1700000000000
    }
    const snapView = render(<SnapshotPreviewDialog snapshot={snapshot} onClose={vi.fn()} onRestore={vi.fn()} />)
    const snapPopup = document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    expect(snapPopup.className).toContain('w-[min(90vw,720px)]')
    expect(snapPopup.className).toContain('h-[78vh]')
    expect(document.body.querySelector('.min-h-\\[260px\\]')).toBeNull()
    expect((document.body.querySelector('[data-slot="dialog-header"]') as HTMLElement).className).toContain('pe-12')
    expect((document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('shrink-0')
    snapView.unmount()

    // 5. LiteraryReportsDialog
    const repView = render(<LiteraryReportsDialog sessionId="s1" isReadOnly={false} onClose={vi.fn()} onLaunchNew={vi.fn()} />)
    await screen.findByText(/VeryLongAnnotationToken/)
    expect((document.body.querySelector('[data-slot="dialog-header"]') as HTMLElement).className).toContain('pe-12')
    expect((document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('sm:justify-between')
    expect(document.body.querySelectorAll('[data-slot="card-content"]')).toHaveLength(0)
    const reportScrolls = Array.from(document.body.querySelectorAll('[data-slot="scroll-area"]')) as HTMLElement[]
    expect(reportScrolls.length).toBeGreaterThanOrEqual(2)
    for (const sa of reportScrolls) {
      expect(sa.className).toContain('min-h-0')
    }
    repView.unmount()
  })

  it('PresetConversionReportView, PresetConversionReportDialog & PresetConversionDialog fix scroll chains, pe-12, and closed Select label', async () => {
    const view = render(<PresetConversionReportView report={SAMPLE_REPORT} />)
    const reportScroll = view.container.querySelector('[data-slot="scroll-area"]') as HTMLElement
    expect(reportScroll.className).toContain('flex-1')
    expect(reportScroll.className).toContain('min-h-0')
    expect(reportScroll.className).not.toContain('h-64')
    expect(reportScroll.className).not.toContain('sm:h-80')
    expect(view.container.querySelectorAll('[data-slot="card-content"]')).toHaveLength(0)
    view.unmount()

    const repDialog = render(
      <PresetConversionReportDialog open={true} onClose={vi.fn()} presetName="测试预设" report={SAMPLE_REPORT} />
    )
    expect((document.body.querySelector('[data-slot="dialog-header"]') as HTMLElement).className).toContain('pe-12')
    expect((document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('shrink-0')
    repDialog.unmount()

    const tavernInspection: PresetConversionInspection = {
      format: 'tavern',
      name: '酒馆测试',
      sourceFingerprint: 'fp-1',
      sourceCharacters: 1000,
      items: [
        { sourceId: 's1', path: '$.prompts[0]', name: '主设定', kind: 'prompt', characters: 200, enabled: true, order: 0 }
      ],
      referenceVersion: '2026-10-12.1',
      references: [],
      connection: {
        id: '00000000-0000-4000-8000-000000000099',
        version: 1,
        name: 'ConvConn',
        model: 'deepseek-chat'
      },
      estimatedSourceTokens: 300,
      initialAnalysisBatches: 1,
      warnings: []
    }
    vi.stubGlobal('novelAgent', {
      connection: {
        list: vi.fn().mockResolvedValue([
          { id: '00000000-0000-4000-8000-000000000099', name: 'ConvConn', model: 'deepseek-chat', kind: 'generation' }
        ])
      },
      prompt: {
        inspectPresetConversion: vi.fn().mockResolvedValue(tavernInspection),
        onPresetConversionProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const file = new File(['{}'], 'tavern.json', { type: 'application/json' })
    const convDialog = render(<PresetConversionDialog open={true} file={file} onClose={vi.fn()} onImportSuccess={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByText('ConvConn — deepseek-chat')).toBeTruthy()
    })
    expect((document.body.querySelector('[data-slot="dialog-header"]') as HTMLElement).className).toContain('pe-12')
    const convScroll = document.body.querySelector('[data-slot="scroll-area"]') as HTMLElement
    expect(convScroll.className).toContain('flex-1')
    expect(convScroll.className).toContain('min-h-0')
    expect(convScroll.className).not.toContain('p-2')
    expect((document.body.querySelector('[data-slot="dialog-footer"]') as HTMLElement).className).toContain('sm:justify-between')
    convDialog.unmount()
  })

  it('BookSummaryDialog removes pt/pb dead space and wraps OutlineComparisonModal in a real nested Dialog with bounded grid', async () => {
    const taskDetail: TaskDetail = {
      id: 'task-1',
      type: 'book_summary',
      state: 'completed',
      cancelRequested: false,
      createdAt: 1,
      updatedAt: 2,
      completedAt: 2,
      scopeJson: '{}',
      steps: [{ id: 'st-1', taskId: 'task-1', state: 'completed', attemptCount: 1, position: 0, createdAt: 1, updatedAt: 1 }],
      bookSummary: {
        protocolVersion: 1,
        resultState: 'current',
        sources: [{ chapterId: 'c1', title: '第一章', version: 1, position: 0, charCount: 1000, hash: 'h1' }],
        totalChars: 1000,
        segmentSize: 50000,
        stageSize: 300000,
        stepPlan: [{ stepId: 'st-1', kind: 'outline', title: '全书大纲候选' }],
        artifacts: [
          {
            stepId: 'st-1',
            position: 0,
            kind: 'outline',
            title: '全书大纲候选',
            ranges: [{ chapterId: 'c1', startOffset: 0, endOffset: 1000 }],
            content: '候选大纲正文',
            notApplicable: false
          }
        ],
        outlineCandidate: '候选大纲正文'
      }
    }

    vi.stubGlobal('novelAgent', {
      task: {
        get: vi.fn().mockResolvedValue(taskDetail),
        onProgress: vi.fn().mockReturnValue(() => {})
      },
      outline: {
        getBookOutline: vi.fn().mockResolvedValue(null)
      }
    })

    render(<BookSummaryDialog sessionId="s1" taskId="task-1" isReadOnly={false} onClose={vi.fn()} />)
    const compareBtn = await screen.findByRole('button', { name: /比较并应用大纲/ })

    const outerPopup = document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    expect(outerPopup.className).toContain('[&>[data-slot=dialog-content]]:pt-0')
    expect(outerPopup.className).toContain('[&>[data-slot=dialog-content]]:pb-0')

    fireEvent.click(compareBtn)
    await screen.findByText('全书大纲双栏对比与应用')

    const dialogs = document.body.querySelectorAll('[role="dialog"]')
    expect(dialogs.length).toBeGreaterThanOrEqual(2)

    const comparisonPopup = Array.from(document.body.querySelectorAll('[data-slot="dialog-popup"]')).find((el) =>
      el.textContent?.includes('全书大纲双栏对比与应用')
    ) as HTMLElement
    expect(comparisonPopup).toBeTruthy()
    expect(comparisonPopup.className).toContain('[&>[data-slot=dialog-content]]:pt-0')
    expect(comparisonPopup.innerHTML).toContain('md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]')

    const comparisonFooter = comparisonPopup.querySelector('footer.dialog-footer') as HTMLElement
    expect(comparisonFooter.className).toContain('mt-0')
    expect(comparisonFooter.className).toContain('shrink-0')
  })

  it('KnowledgeBaseDialog renders semantic entry-card/tab-chip buttons and resolves Select labels for foreshadow & relationship tabs', async () => {
    const entriesByKind: Record<string, KnowledgeEntry[]> = {
      character: [
        {
          id: 'char-1',
          knowledgeKind: 'character',
          title: '韩立',
          aliases: ['韩老魔'],
          authorContent: '谨小慎微的散修',
          tags: ['主角'],
          state: 'active',
          version: 1,
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'char-2',
          knowledgeKind: 'character',
          title: '厉飞雨',
          aliases: [],
          authorContent: '七玄门挚友',
          tags: [],
          state: 'active',
          version: 1,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      foreshadow: [
        {
          id: 'fs-1',
          knowledgeKind: 'foreshadow',
          title: '掌天瓶来历',
          aliases: [],
          authorContent: '绿液催熟灵草',
          tags: [],
          foreshadowState: 'developing',
          state: 'active',
          version: 1,
          createdAt: 1,
          updatedAt: 1
        }
      ]
    }

    vi.stubGlobal('novelAgent', {
      knowledge: {
        list: vi.fn().mockImplementation(async ({ kind }: { kind: string }) => entriesByKind[kind] || [])
      },
      relationship: {
        list: vi.fn().mockResolvedValue([])
      }
    })

    render(<KnowledgeBaseDialog sessionId="s1" isReadOnly={false} onClose={vi.fn()} />)
    await screen.findAllByText('谨小慎微的散修')

    const entryCard = document.body.querySelector('button.entry-card') as HTMLButtonElement
    expect(entryCard).toBeTruthy()
    expect(entryCard.className).toContain('flex-col')
    expect(entryCard.className).toContain('whitespace-normal')
    expect(entryCard.className).not.toContain('h-10')
    expect(entryCard.className).not.toContain('px-5')

    const tabChip = document.body.querySelector('button.tab-chip') as HTMLButtonElement
    expect(tabChip).toBeTruthy()
    expect(tabChip.className).not.toContain('h-10')

    const footer = document.body.querySelector('footer.dialog-footer') as HTMLElement
    expect(footer.className).toContain('mt-0')

    // Switch to foreshadow tab and verify closed Select displays friendly label
    fireEvent.click(screen.getByRole('button', { name: '伏笔' }))
    await waitFor(() => {
      const sv = document.body.querySelector('[data-slot="select-value"]')
      expect(sv?.textContent).toBe('发展中 (developing)')
    })

    // Switch to relationship tab and verify character Select triggers display names instead of UUIDs
    fireEvent.click(screen.getByRole('button', { name: /人物关系图谱/ }))
    const createRelBtn = await screen.findByRole('button', { name: /新建人物关系/ })
    await waitFor(() => expect((createRelBtn as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(createRelBtn)

    await waitFor(() => {
      const selectTexts = Array.from(document.body.querySelectorAll('[data-slot="select-value"]')).map((el) => el.textContent)
      expect(selectTexts).toContain('韩立')
      expect(selectTexts).toContain('厉飞雨')
    })
  })

  it('OutlineEditorDialog unlocks w-150, wraps tab bar, uses bounded split grid, and resolves Select closed labels', async () => {
    vi.stubGlobal('novelAgent', {
      outline: {
        getBookOutline: vi.fn().mockResolvedValue(null),
        listVolumeOutlines: vi.fn().mockResolvedValue([
          { id: 'vol-1', title: '第一卷 七玄风云', content: '卷纲', state: 'draft', version: 1, position: 0 }
        ]),
        listChapterOutlines: vi.fn().mockResolvedValue([
          {
            id: 'co-1',
            chapterId: 'c1',
            volumeId: 'vol-1',
            content: '章纲内容',
            state: 'draft',
            version: 1,
            chapterVersion: 1,
            updatedAt: 1700000000000
          }
        ])
      },
      chapterSummary: { list: vi.fn().mockResolvedValue([]) },
      synopsis: { get: vi.fn().mockResolvedValue(null) }
    })

    render(<OutlineEditorDialog sessionId="s1" chapters={SAMPLE_CHAPTERS} isReadOnly={false} onClose={vi.fn()} />)
    const popup = document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    expect(popup.className).toContain('w-[min(92vw,980px)]')
    expect(popup.className).toContain('[&>[data-slot=dialog-content]]:pt-0')

    const chapterTab = screen.getByRole('button', { name: /章大纲/ })
    expect(chapterTab.className).toContain('tab-btn')
    expect(chapterTab.className).not.toContain('h-10')

    fireEvent.click(chapterTab)
    await waitFor(() => {
      expect(screen.getByText('1. 第一章 青牛镇')).toBeTruthy()
      expect(screen.getByText('第一卷 七玄风云')).toBeTruthy()
    })
  })

  it('ModelLogDialog fixes implicit pb-6, pe-12 header overlap, and auto-scrolls on shim stream events', async () => {
    let shimCallback: ((entry: ShimDiagnostic) => void) | null = null
    const initialModel: ModelLogEntry[] = [
      {
        id: 'm1',
        startedAt: 1700000000000,
        completedAt: null,
        state: 'pending',
        connectionName: 'Conn',
        connectionId: 'c1',
        model: 'gpt-4o',
        url: 'https://api.example.com',
        taskType: 'chat',
        taskId: null,
        attempt: 1,
        transport: 'stream',
        requestPayload: {},
        response: null
      }
    ]
    vi.stubGlobal('novelAgent', {
      diagnostics: {
        getModelLogs: vi.fn().mockResolvedValue({ entries: initialModel }),
        getModelLog: vi.fn().mockResolvedValue({ entry: null }),
        clearModelLogs: vi.fn().mockResolvedValue({ success: true }),
        onModelLog: vi.fn().mockReturnValue(() => {}),
        getShimDiagnostics: vi.fn().mockResolvedValue({
          entries: [{ kind: 'unimplemented-api', detail: 'initial shim entry', at: 1700000000000 }]
        }),
        clearShimDiagnostics: vi.fn().mockResolvedValue({ success: true }),
        onShimLog: vi.fn().mockImplementation((cb: (entry: ShimDiagnostic) => void) => {
          shimCallback = cb
          return () => { shimCallback = null }
        })
      },
      tavern: { retryScriptFetch: vi.fn().mockResolvedValue({ ok: true }) }
    })

    render(<ModelLogDialog onClose={vi.fn()} />)
    await screen.findByText(/Chat Completion request:/)

    const popup = document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement
    expect(popup.className).toContain('[&>[data-slot=dialog-content]]:pb-0')
    expect((document.body.querySelector('[data-slot="dialog-header"]') as HTMLElement).className).toContain('pe-12')

    fireEvent.click(screen.getByRole('button', { name: /兼容层诊断/ }))
    await screen.findByText(/initial shim entry/)

    const viewport = document.body.querySelector('[data-slot="scroll-area-viewport"]') as HTMLDivElement
    expect(viewport).toBeTruthy()
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 480 })
    viewport.scrollTop = 0

    await act(async () => {
      shimCallback?.({ kind: 'rewrite-timeout', detail: 'late shim event', at: Date.now() })
    })

    await screen.findByText(/late shim event/)
    expect(viewport.scrollTop).toBe(480)
  })

  it('SpotlightTour portals into document.body, drops Button h-10 bloat, and subtracts viewport left/top from cutout width/height', () => {
    const target = document.createElement('div')
    target.setAttribute('data-tour', 'clipped-target')
    target.getBoundingClientRect = () => ({
      top: 100,
      left: 700,
      right: 920,
      bottom: 300,
      width: 220,
      height: 200,
      x: 700,
      y: 100,
      toJSON: () => ({})
    })
    document.body.appendChild(target)
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 })

    const steps: TourStep[] = [
      {
        id: 'step-1',
        targetSelector: '[data-tour="clipped-target"]',
        title: '引导标题',
        content: '第一行说明内容',
        icon: <span>i</span>,
        placement: 'bottom'
      }
    ]

    const { container, unmount } = render(<SpotlightTour isOpen={true} steps={steps} onClose={vi.fn()} />)

    // Portal renders inside document.body, NOT inside inline workbench container
    expect(container.querySelector('.spotlight-tour-layer')).toBeNull()
    const portalLayer = document.body.querySelector('.spotlight-tour-layer') as HTMLElement
    expect(portalLayer).toBeTruthy()

    const cutout = portalLayer.querySelector('.spotlight-cutout') as HTMLElement
    // left = 700 - 6 = 694; right = min(800, 920 + 6) = 800; width = 800 - 694 = 106 (not clipped off-screen!)
    expect(cutout.style.left).toBe('694px')
    expect(cutout.style.width).toBe('106px')

    for (const selector of ['.tour-close-btn', '.tour-dot', '.tour-btn']) {
      const btn = portalLayer.querySelector(selector) as HTMLElement
      expect(btn.tagName).toBe('BUTTON')
      expect(btn.className).not.toContain('h-10')
      expect(btn.className).not.toContain('px-5')
    }

    unmount()
    target.remove()
  })
})
