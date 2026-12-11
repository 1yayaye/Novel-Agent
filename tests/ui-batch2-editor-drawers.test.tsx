/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorView } from '@codemirror/view'
import type { Chapter, KnowledgeEntry, TaskSummary } from '../src/shared/project'
import type { EditorPreferences } from '../src/renderer/types/editor'
import { EditorHost } from '../src/renderer/features/editor/EditorHost'
import { EditorHeader } from '../src/renderer/features/editor/EditorHeader'
import { EditorFloatingMenu } from '../src/renderer/features/editor/EditorFloatingMenu'
import { EmptyChapterState } from '../src/renderer/features/editor/EmptyChapterState'
import { EditorStatusBar } from '../src/renderer/features/editor/EditorStatusBar'
import { StreamingText } from '../src/renderer/components/ai/StreamingText'
import { TaskRows, normalizeProgressPercent } from '../src/renderer/components/ai/TaskRows'
import { PromptBar } from '../src/renderer/components/ai/PromptBar'
import { ThinkingState } from '../src/renderer/components/ai/ThinkingState'
import { SelectionActions } from '../src/renderer/components/ai/SelectionActions'
import { ApprovalCard } from '../src/renderer/components/ai/ApprovalCard'
import { DrawerHost } from '../src/renderer/features/drawer/DrawerHost'
import { InspectorDrawer } from '../src/renderer/features/drawer/InspectorDrawer'
import { OutlineDrawer } from '../src/renderer/features/drawer/OutlineDrawer'
import { KnowledgeDrawer } from '../src/renderer/features/drawer/KnowledgeDrawer'
import { StoryBeatsDrawer } from '../src/renderer/features/drawer/StoryBeatsDrawer'
import { TaskCenterDrawer } from '../src/renderer/features/drawer/TaskCenterDrawer'
import { useEditorStore } from '../src/renderer/stores/useEditorStore'
import { useProjectStore } from '../src/renderer/stores/useProjectStore'
import { useTaskStore } from '../src/renderer/stores/useTaskStore'
import { useWorkbenchStore } from '../src/renderer/stores/useWorkbenchStore'

if (typeof Range.prototype.getClientRects !== 'function') {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
}

const SESSION_ID = '00000000-0000-4000-8000-000000000010'
const CHAPTER_ID = '00000000-0000-4000-8000-000000000011'

const baseChapter: Chapter = {
  id: CHAPTER_ID,
  title: '第一章 风雪夜归人',
  position: 0,
  content: '　　夜雪纷纷扬扬。\n\n\n  古刹灯火微明。',
  version: 1,
  createdAt: 1,
  updatedAt: 1
}

const basePrefs: EditorPreferences = {
  theme: 'light',
  fontSize: 18,
  fontFamily: 'serif',
  contentWidth: 'normal',
  indentParagraphs: true,
  highlightLine: true
}

const originalChrome = (window as { chrome?: unknown }).chrome
const originalNovelAgent = (window as { novelAgent?: unknown }).novelAgent

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (originalChrome === undefined) {
    delete (window as { chrome?: unknown }).chrome
  } else {
    ;(window as { chrome?: unknown }).chrome = originalChrome
  }
  if (originalNovelAgent === undefined) {
    delete (window as { novelAgent?: unknown }).novelAgent
  } else {
    ;(window as { novelAgent?: unknown }).novelAgent = originalNovelAgent
  }
  useEditorStore.setState({
    activeChapter: null,
    content: '',
    saveState: 'saved',
    wordCount: 0,
    selection: null,
    isReadOnly: false
  })
  useProjectStore.setState({
    project: null,
    chapters: [],
    selectedChapterId: null
  })
  useTaskStore.setState({
    tasks: [],
    activeTaskId: null
  })
  useWorkbenchStore.setState({
    activeDrawer: null,
    activeDialog: null,
    dialogPayload: null,
    isZenMode: false
  })
})

describe('Batch 2: EditorHost, Header, FloatingMenu, EmptyState, StatusBar', () => {
  it('mounts a single .cm-editor without outer scroll deadzone and reconfigures indent/font dynamically', async () => {
    let editorHandle: any = null
    const { container, rerender, getByTitle } = render(
      <EditorHost
        sessionId={SESSION_ID}
        chapter={baseChapter}
        preferences={basePrefs}
        isZenMode={false}
        onToggleZenMode={() => {}}
        onSaved={() => {}}
        onPreferencesChange={() => {}}
        setHandle={(h) => {
          editorHandle = h
        }}
      />
    )

    await waitFor(() => {
      expect(container.querySelector('.cm-editor')).toBeTruthy()
    })

    // Exactly one CodeMirror .cm-editor root (no duplicate .cm-editor on host wrapper)
    expect(container.querySelectorAll('.cm-editor')).toHaveLength(1)
    const cmEditor = container.querySelector('.cm-editor')!
    expect(cmEditor.className).toContain('indent-paragraphs')
    expect(cmEditor.className).toContain('font-serif')

    // Host wrapper must not impose outer overflow-y-auto or max-w clamp
    const hostParent = cmEditor.parentElement!
    const outerWrapper = hostParent.parentElement!
    expect(hostParent.className).not.toContain('cm-editor')
    expect(hostParent.className).not.toContain('max-w-')
    expect(outerWrapper.className).not.toContain('overflow-y-auto')
    expect(outerWrapper.className).toContain('min-h-0')

    // One-click format with indentParagraphs=true omits literal \u3000\u3000 so CSS 2em isn't doubled
    fireEvent.click(getByTitle('一键正文智能排版 (两格缩进与清理冗余空行)'))
    await waitFor(() => {
      const content = useEditorStore.getState().content
      expect(content).toBe('夜雪纷纷扬扬。\n\n古刹灯火微明。')
    })

    // Reconfiguring preferences removes indent-paragraphs class cleanly without double \u3000 when formatted again
    rerender(
      <EditorHost
        sessionId={SESSION_ID}
        chapter={baseChapter}
        preferences={{ ...basePrefs, indentParagraphs: false, fontFamily: 'sans', contentWidth: 'wide' }}
        isZenMode={false}
        onToggleZenMode={() => {}}
        onSaved={() => {}}
        onPreferencesChange={() => {}}
        setHandle={(h) => {
          editorHandle = h
        }}
      />
    )

    expect(cmEditor.className).not.toContain('indent-paragraphs')
    expect(cmEditor.className).toContain('font-sans')

    fireEvent.click(getByTitle('一键正文智能排版 (两格缩进与清理冗余空行)'))
    await waitFor(() => {
      const content = useEditorStore.getState().content
      expect(content).toBe('　　夜雪纷纷扬扬。\n\n　　古刹灯火微明。')
    })
    expect(editorHandle).toBeTruthy()
  })

  it('tracks scroll on view.scrollDOM to hide and restore EditorFloatingMenu', async () => {
    let coordsTop = 220
    let coordsBottom = 244
    vi.spyOn(EditorView.prototype, 'coordsAtPos').mockImplementation(() => ({
      top: coordsTop,
      bottom: coordsBottom,
      left: 160,
      right: 260
    }))

    let editorHandle: any = null
    const { container, queryByText } = render(
      <EditorHost
        sessionId={SESSION_ID}
        chapter={baseChapter}
        preferences={basePrefs}
        isZenMode={false}
        onToggleZenMode={() => {}}
        onSaved={() => {}}
        onPreferencesChange={() => {}}
        setHandle={(h) => {
          editorHandle = h
        }}
        onPolishSelection={() => {}}
      />
    )

    await waitFor(() => {
      expect(container.querySelector('.cm-scroller')).toBeTruthy()
      expect(editorHandle).toBeTruthy()
    })

    const scroller = container.querySelector('.cm-scroller') as HTMLElement
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 500,
      left: 0,
      right: 800,
      width: 800,
      height: 400,
      x: 0,
      y: 100,
      toJSON: () => ({})
    })

    act(() => {
      editorHandle.selectRange(2, 4)
    })

    await waitFor(() => {
      expect(queryByText('润色')).toBeTruthy()
    })

    // Simulate selection scrolled above viewport top (bottom <= 100)
    coordsTop = 60
    coordsBottom = 84
    act(() => {
      fireEvent.scroll(scroller)
    })

    await waitFor(() => {
      expect(queryByText('润色')).toBeNull()
    })

    // Scroll selection back inside viewport
    coordsTop = 180
    coordsBottom = 204
    act(() => {
      fireEvent.scroll(scroller)
    })

    await waitFor(() => {
      expect(queryByText('润色')).toBeTruthy()
    })
  })

  it('truncates long titles in EditorHeader and gates zen window controls on WinUI host', () => {
    const { container, rerender, queryByTestId } = render(
      <EditorHeader
        chapter={{
          ...baseChapter,
          title: '这是一段非常非常长的章节标题用于验证超长文本不会挤压或覆盖右侧格式工具栏'
        }}
        preferences={basePrefs}
        isZenMode={true}
        onToggleZenMode={() => {}}
        onUpdateTitle={() => {}}
      />
    )

    const h1 = container.querySelector('h1')!
    expect(h1.className).toContain('truncate')
    expect(h1.className).toContain('min-w-0')
    expect(h1.className).toContain('flex-1')
    expect(h1.className).toContain('block')
    expect(h1.parentElement!.className).toContain('min-w-0')
    expect(queryByTestId('zen-window-controls')).toBeTruthy()

    // WinUI WebView2 host hides redundant inline window controls
    ;(window as { chrome?: unknown }).chrome = { webview: {} }
    rerender(
      <EditorHeader
        chapter={baseChapter}
        preferences={basePrefs}
        isZenMode={true}
        onToggleZenMode={() => {}}
        onUpdateTitle={() => {}}
      />
    )
    expect(queryByTestId('zen-window-controls')).toBeNull()
  })

  it('positions EditorFloatingMenu clearing TopBar + EditorHeader and clamping horizontally', () => {
    const { container, rerender } = render(
      <EditorFloatingMenu
        selection={{
          from: 0,
          to: 5,
          text: '选中文段',
          line: 1,
          column: 1,
          // At y=95 (< 104 TopBar+Header clearance, though > old 56px), menu flips BELOW
          rect: { top: 95, bottom: 119, left: 950, right: 1010 }
        }}
        onPolish={() => {}}
      />
    )

    const menuEl = container.firstElementChild as HTMLElement
    // Fallback bounds: bottom (119) + gap (8) = 127px instead of colliding into TopBar/Header
    expect(menuEl.style.top).toBe('127px')
    // Clamped to viewport right (1024 - 10 - 280 = 734)
    expect(menuEl.style.left).toBe('734px')

    // With middle-screen selection, menu stays above
    rerender(
      <EditorFloatingMenu
        selection={{
          from: 0,
          to: 5,
          text: '选中文段',
          line: 5,
          column: 1,
          rect: { top: 300, bottom: 324, left: 200, right: 260 }
        }}
        onPolish={() => {}}
      />
    )
    const menuAbove = container.firstElementChild as HTMLElement
    expect(menuAbove.style.top).toBe('252px') // 300 - 40 - 8
    expect(menuAbove.style.left).toBe('200px')
  })

  it('renders EmptyChapterState as scrollable without h-full lock and aligns EditorStatusBar button text size', () => {
    const empty = render(<EmptyChapterState onCreateChapter={() => {}} />)
    const root = empty.getByRole('region', { name: '空章节引导' })
    expect(root.className).not.toContain('h-full')
    expect(root.className).toContain('min-h-0')
    expect(root.className).toContain('overflow-y-auto')
    expect(root.className).toContain('pb-24')

    const status = render(
      <EditorStatusBar
        theme="light"
        totalWords={1200}
        selection={null}
        saveState="saved"
        onForceSave={() => {}}
      />
    )
    const saveBtn = status.getByRole('button', { name: '强制保存' })
    expect(saveBtn.className).toContain('text-xs')
    expect(saveBtn.className).toContain('whitespace-nowrap')
    expect(saveBtn.className).not.toContain('text-sm')
  })
})

describe('Batch 2: AI Components', () => {
  it('preserves line breaks in StreamingText and normalizes 0-1 vs 0-100 progress in TaskRows', () => {
    const { container } = render(<StreamingText text={'第一段\n\n第二段'} />)
    expect(container.firstElementChild!.className).toContain('whitespace-pre-wrap')
    expect(container.firstElementChild!.className).toContain('break-words')

    expect(normalizeProgressPercent(0.25)).toBe(25)
    expect(normalizeProgressPercent(1)).toBe(100)
    expect(normalizeProgressPercent(65)).toBe(65)
    expect(normalizeProgressPercent(100)).toBe(100)
    expect(normalizeProgressPercent(150)).toBe(100)

    const { getAllByText, container: rowsContainer } = render(
      <TaskRows
        items={[
          { id: 't1', title: '全文总结任务', state: 'running', progress: 100, stage: '汇总' },
          { id: 't2', title: '关系提取任务', state: 'running', progress: 0.42, stage: '解析' },
          {
            id: 't3',
            title: '失败任务',
            state: 'failed',
            message: 'LongUnbrokenErrorTokenWithoutSpacesRepeatedMultipleTimes'
          }
        ]}
      />
    )
    expect(getAllByText('100%')).toHaveLength(1)
    expect(rowsContainer.textContent).toContain('42%')
    expect(rowsContainer.textContent).not.toContain('10000%')
    const errorPara = rowsContainer.querySelector('p')!
    expect(errorPara.className).toContain('break-words')
  })

  it('caps PromptBar resize, truncates ThinkingState, wraps SelectionActions and ApprovalCard cleanly', () => {
    const { container, getByPlaceholderText, getByRole } = render(
      <div>
        <PromptBar value="测试问题" onChange={() => {}} onSubmit={() => {}} />
        <ThinkingState label="正在深度推理章节人物动机与伏笔..." />
        <SelectionActions>
          <button type="button">润色</button>
          <button type="button">扩写</button>
        </SelectionActions>
        <ApprovalCard
          title="写回正文"
          description="确认将候选结果写入当前章节"
          confirmLabel="写回正文"
          cancelLabel="关闭"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      </div>
    )

    const textarea = getByPlaceholderText(/输入问题/)
    expect(textarea.className).toContain('max-h-[40vh]')
    expect(textarea.className).toContain('resize-y')
    expect(textarea.className).toContain('border-0')

    const sendBtn = getByRole('button', { name: '发送' })
    expect(sendBtn.className).toContain('h-9')
    expect(sendBtn.className).toContain('shrink-0')
    expect(sendBtn.className).toContain('whitespace-nowrap')

    const thinking = getByRole('status')
    expect(thinking.className).toContain('truncate')
    expect(thinking.className).toContain('min-w-0')
    expect(thinking.getAttribute('title')).toBe('正在深度推理章节人物动机与伏笔...')

    const selWrap = container.querySelector('.flex-wrap.rounded-2xl')!
    expect(selWrap).toBeTruthy()
    expect(selWrap.className).not.toContain('overflow-hidden')

    const approvalTitle = container.querySelector('h4')!
    expect(approvalTitle.getAttribute('title')).toBe('写回正文')
    expect(approvalTitle.className).toContain('break-words')
    expect(approvalTitle.className).not.toContain('truncate')
  })
})

describe('Batch 2: Drawers & Contract Alignment', () => {
  it('aligns OutlineDrawer with BookSynopsisSchema.summary without Card bg masking', async () => {
    const getSynopsis = vi.fn().mockResolvedValue({
      id: 'syn-1',
      summary: '全书主线：少年剑修踏破九重天幕。',
      sourceVersionsJson: '{}',
      state: 'current',
      analysisTaskId: 'task-syn-1',
      createdAt: 1
    })
    ;(window as any).novelAgent = {
      synopsis: { get: getSynopsis }
    }

    useProjectStore.setState({
      project: {
        sessionId: SESSION_ID,
        mode: 'read_write',
        metadata: {
          id: 'proj-1',
          title: '雪中剑歌行之超长书名测试',
          path: '/tmp/proj',
          createdAt: 1,
          updatedAt: 1
        }
      } as any,
      chapters: [
        { id: 'c1', title: '第一章 启程', position: 0, version: 1, characterCount: 1200, createdAt: 1, updatedAt: 1 },
        { id: 'c2', title: '第二章 逢敌', position: 1, version: 1, characterCount: 950, createdAt: 1, updatedAt: 1 }
      ],
      selectedChapterId: 'c1'
    })

    const onSelect = vi.fn()
    const { container, getByText } = render(<OutlineDrawer onSelectChapter={onSelect} />)

    await waitFor(() => {
      expect(getByText('全书主线：少年剑修踏破九重天幕。')).toBeTruthy()
    })

    // No Card [data-slot="card-content"] masking bg-[#efe6da]
    expect(container.querySelector('[data-slot="card-content"]')).toBeNull()
    const selectedChapterBtn = getByText('第一章 启程').closest('button')!
    expect(selectedChapterBtn.className).toContain('bg-[#efe6da]')
    fireEvent.click(getByText('第二章 逢敌').closest('button')!)
    expect(onSelect).toHaveBeenCalledWith('c2')
  })

  it('aligns KnowledgeDrawer with KnowledgeEntrySchema (knowledgeKind, title, authorContent) and removes line-clamp-3', async () => {
    const entries: KnowledgeEntry[] = [
      {
        id: 'k-1',
        knowledgeKind: 'character',
        title: '林深',
        aliases: ['青衫剑客', 'VERYLONGUNBROKENALIASTOKENWITHOUTSPACES'],
        authorContent: '出身青城山，擅长古剑术。\n第三行。\n第四行完整展示不截断。',
        tags: ['主角'],
        version: 1,
        state: 'active',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'k-2',
        knowledgeKind: 'foreshadow',
        title: '断剑残铭',
        aliases: [],
        authorContent: '剑柄内刻有北境古篆，暗示前代宗门秘辛。',
        tags: ['伏笔'],
        version: 1,
        state: 'active',
        createdAt: 1,
        updatedAt: 1
      }
    ]
    ;(window as any).novelAgent = {
      knowledge: { list: vi.fn().mockResolvedValue(entries) }
    }
    useProjectStore.setState({
      project: { sessionId: SESSION_ID } as any
    })

    const { container, getByRole, getByText, queryByText } = render(<KnowledgeDrawer />)

    await waitFor(() => {
      expect(getByText('林深')).toBeTruthy()
    })
    expect(getByText(/第四行完整展示不截断/)).toBeTruthy()
    expect(container.innerHTML).not.toContain('line-clamp-3')
    expect(container.querySelector('[data-slot="card-content"]')).toBeNull()

    // Filter to foreshadow kind ('伏笔')
    fireEvent.click(getByRole('button', { name: '伏笔' }))
    expect(queryByText('林深')).toBeNull()
    expect(getByText('断剑残铭')).toBeTruthy()
  })

  it('aligns TaskCenterDrawer with TaskSummarySchema (errorMessage, type title) and renders DrawerHost/Inspector/Beats cleanly', async () => {
    const summaries: TaskSummary[] = [
      {
        id: 'task-sum-1',
        type: 'book_summary',
        scopeJson: '{}',
        state: 'failed',
        cancelRequested: false,
        errorMessage: '模型接口超时，请检查网络连接',
        createdAt: 100,
        updatedAt: 200
      }
    ]
    ;(window as any).novelAgent = {
      task: { list: vi.fn().mockResolvedValue(summaries) },
      synopsis: { get: vi.fn().mockResolvedValue(null) },
      knowledge: { list: vi.fn().mockResolvedValue([]) }
    }
    useProjectStore.setState({
      project: {
        sessionId: SESSION_ID,
        metadata: { title: '测试书名' }
      } as any
    })
    useWorkbenchStore.setState({ activeDrawer: 'tasks' })

    const { container, getByText } = render(<DrawerHost currentChapter={baseChapter} />)

    const aside = container.querySelector('aside[data-tour="inspector"]')!
    expect(aside.className).toContain('xl:w-96')
    expect(aside.className).toContain('max-w-full')

    await waitFor(() => {
      expect(getByText('全书总结')).toBeTruthy()
      expect(getByText('模型接口超时，请检查网络连接')).toBeTruthy()
    })

    // InspectorDrawer renders clean flex rows without Card masking
    const inspector = render(<InspectorDrawer chapter={baseChapter} onCreateSnapshot={() => {}} />)
    expect(inspector.container.querySelector('[data-slot="card-content"]')).toBeNull()
    expect(inspector.container.firstElementChild!.className).toContain('overflow-y-auto')

    // StoryBeatsDrawer uses semantic button cards without Card masking
    const beats = render(<StoryBeatsDrawer chapterTitle="第一章" />)
    expect(beats.container.querySelector('[data-slot="card-content"]')).toBeNull()
    const beatBtn = beats.getByText('冲突升级与初次试探').closest('button')!
    fireEvent.click(beatBtn)
    expect(beatBtn.className).toContain('bg-white/60')
  })
})
