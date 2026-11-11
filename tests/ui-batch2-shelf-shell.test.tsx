/** @vitest-environment jsdom */
import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectShelf } from '../src/renderer/features/shelf/ProjectShelf'
import { ImportPreviewModal } from '../src/renderer/features/shelf/ImportPreviewModal'
import { TopBar } from '../src/renderer/features/workbench/TopBar'
import { NavRail } from '../src/renderer/features/workbench/NavRail'
import { ChapterTree } from '../src/renderer/features/workbench/ChapterTree'
import { ActionDock } from '../src/renderer/features/workbench/ActionDock'
import { WorkbenchLayout } from '../src/renderer/features/workbench/WorkbenchLayout'
import { WorkflowGuideBanner } from '../src/renderer/components/workbench/WorkflowGuideBanner'
import { useProjectStore } from '../src/renderer/stores/useProjectStore'
import { useWorkbenchStore } from '../src/renderer/stores/useWorkbenchStore'
import { useEditorStore } from '../src/renderer/stores/useEditorStore'
import type { ChapterHeader, ImportPreviewResult, OpenProjectResult, RecentProject } from '../src/shared/project'

function setWebViewHost(present: boolean) {
  Object.defineProperty(window, 'chrome', {
    configurable: true,
    value: present ? { webview: {} } : undefined
  })
}

function setupBridge() {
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
  Object.defineProperty(window, 'novelAgent', {
    configurable: true,
    value: {
      project: {
        previewImport: vi.fn(),
        import: vi.fn(),
        open: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined)
      },
      chapter: {
        get: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
        update: vi.fn(),
        rename: vi.fn(),
        delete: vi.fn(),
        reorder: vi.fn()
      },
      connection: {
        list: vi.fn().mockResolvedValue([])
      },
      synopsis: {
        get: vi.fn().mockResolvedValue(null)
      },
      report: {
        list: vi.fn().mockResolvedValue([])
      },
      task: {
        list: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockResolvedValue(null),
        onProgress: vi.fn().mockReturnValue(() => {})
      },
      window: {
        isMaximized: vi.fn().mockResolvedValue(false),
        onMaximizedChange: vi.fn().mockReturnValue(() => {}),
        minimize: vi.fn().mockResolvedValue(undefined),
        maximize: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined)
      }
    }
  })
}

beforeEach(() => {
  setupBridge()
  setWebViewHost(false)
  useProjectStore.setState({
    project: null,
    recentProjects: [],
    chapters: [],
    selectedChapterId: null,
    error: null
  })
  useWorkbenchStore.setState({
    activeDrawer: null,
    activeDialog: null,
    dialogPayload: null,
    isNavExpanded: false,
    isZenMode: false
  })
  useEditorStore.setState({
    activeChapter: null,
    content: '',
    wordCount: 0,
    saveState: 'saved'
  })
})

afterEach(() => {
  cleanup()
  setWebViewHost(false)
  vi.restoreAllMocks()
})

describe('Batch 2 Shelf & Workbench Shell Fixes (Issue #3)', () => {
  describe('ProjectShelf layout & semantic cards', () => {
    it('avoids items-center on overflow-y-auto main in empty state and uses my-auto on inner section', () => {
      const onStartImport = vi.fn()
      const onChooseOpen = vi.fn()
      const { container } = render(
        <ProjectShelf
          recentProjects={[]}
          error={null}
          onOpenProject={vi.fn()}
          onChooseOpen={onChooseOpen}
          onStartImport={onStartImport}
        />
      )

      const main = container.querySelector('main')
      const section = container.querySelector('main > section')
      expect(main).toBeTruthy()
      expect(main?.className).toContain('overflow-y-auto')
      expect(main?.className).toContain('min-h-0')
      expect(main?.className).not.toContain('items-center')
      expect(section?.className).toContain('my-auto')

      fireEvent.click(screen.getByRole('button', { name: '导入作品' }))
      fireEvent.click(screen.getByRole('button', { name: '打开本地工程 (.novelproj)' }))
      expect(onStartImport).toHaveBeenCalledTimes(1)
      expect(onChooseOpen).toHaveBeenCalledTimes(1)
    })

    it('keeps max-w-7xl mx-auto inside main and uses semantic button cards without Card inset clipping', () => {
      const recentProjects: RecentProject[] = [
        {
          path: 'C:/books/long/path/demo.novelproj',
          title: '雪中悍刀行测试卷',
          lastOpenedAt: Date.now() - 3 * 60 * 1000,
          isAvailable: true,
          sourcePath: 'C:/sources/demo.txt'
        }
      ]
      const onOpenProject = vi.fn()
      const { container } = render(
        <ProjectShelf
          recentProjects={recentProjects}
          error={null}
          onOpenProject={onOpenProject}
          onChooseOpen={vi.fn()}
          onStartImport={vi.fn()}
        />
      )

      const main = container.querySelector('main')
      expect(main?.className).toContain('overflow-y-auto')
      expect(main?.className).not.toContain('max-w-7xl')
      expect(main?.className).not.toContain('mx-auto')

      const inner = main?.firstElementChild as HTMLElement | null
      expect(inner?.className).toContain('max-w-7xl')
      expect(inner?.className).toContain('mx-auto')

      expect(container.querySelector('[data-slot="card-content"]')).toBeNull()
      const cardBtn = container.querySelector('article button[type="button"]') as HTMLButtonElement | null
      expect(cardBtn).toBeTruthy()
      expect(cardBtn?.className).toContain('justify-between')
      expect(cardBtn?.className).toContain('min-h-48')

      fireEvent.click(cardBtn!)
      expect(onOpenProject).toHaveBeenCalledWith('C:/books/long/path/demo.novelproj')
    })
  })

  describe('ImportPreviewModal sizing, labels, and split-pane layout', () => {
    it('renders DialogHeader/DialogFooter, unlocked width, human-readable encoding label, and compact inputs', () => {
      const preview: NonNullable<ImportPreviewResult> = {
        source: 'C:/imports/novel-very-long-file-name.txt',
        suggestedTitle: '沧海横流',
        encoding: 'utf8',
        confidence: 'high',
        characterCount: 4095,
        chapters: [
          { title: '第一章 风起', content: 'A'.repeat(4095) },
          { title: '第二章 云涌', content: '第二章正文内容。' }
        ]
      }

      render(<ImportPreviewModal preview={preview} onClose={vi.fn()} onImported={vi.fn()} />)

      const popup = document.body.querySelector('[data-slot="dialog-popup"]') as HTMLElement | null
      expect(popup).toBeTruthy()
      expect(popup?.className).toContain('w-[min(92vw,960px)]')
      expect(popup?.className).not.toContain('w-150')

      const header = document.body.querySelector('[data-slot="dialog-header"]')
      const footer = document.body.querySelector('[data-slot="dialog-footer"]')
      expect(header).toBeTruthy()
      expect(header?.className).toContain('shrink-0')
      expect(footer).toBeTruthy()
      expect(footer?.className).toContain('shrink-0')
      expect(footer?.className).toContain('sm:justify-between')

      // Closed SelectValue shows human-readable label rather than raw 'utf8'
      const selectValue = document.body.querySelector('[data-slot="select-value"]')
      expect(selectValue?.textContent).toBe('UTF-8')

      // Title input & chapter list inputs use compact h-8 / h-7 height rather than h-10
      const titleInput = screen.getByLabelText('作品名称') as HTMLInputElement
      expect(titleInput.className).toContain('h-8')
      expect(titleInput.className).not.toContain('h-10')

      const chapterInput = screen.getByDisplayValue('第一章 风起') as HTMLInputElement
      expect(chapterInput.className).toContain('h-7')
      expect(chapterInput.className).not.toContain('h-10')

      // Word count badge & toolbar actions stay single-line without wrapping digits
      const wordBadge = screen.getByText('4,095 字')
      expect(wordBadge.className).toContain('shrink-0')
      expect(wordBadge.className).toContain('whitespace-nowrap')

      const mergeBtn = screen.getByTitle('与下一章合并')
      expect(mergeBtn.className).toContain('shrink-0')
      expect(mergeBtn.className).toContain('whitespace-nowrap')
      expect(mergeBtn.parentElement?.className).toContain('flex-wrap')

      // Merging chapters updates chapter list cleanly
      fireEvent.click(mergeBtn)
      expect(screen.getByText('识别章节 (1)')).toBeTruthy()
    })
  })

  describe('TopBar WinUI chrome gating & overflow guards', () => {
    it('shows .drag-region and WindowControls in browser mode, and omits them in WinUI host mode while keeping actions', () => {
      const openDialogSpy = vi.fn()
      useWorkbenchStore.setState({ openDialog: openDialogSpy } as any)
      useProjectStore.setState({
        project: {
          sessionId: 'sess-1',
          mode: 'read_write',
          integrity: 'ok',
          taskRoutes: [],
          capabilities: { analysisPipelines: true, analysisExport: true, taskControls: true },
          metadata: {
            projectId: '00000000-0000-0000-0000-000000000001',
            path: 'C:/tmp/test.novelproj',
            title: '一个非常非常长的小说标题测试溢出与截断行为',
            description: '',
            version: 1,
            schemaVersion: 5,
            updatedAt: 1,
            searchIndexState: 'current'
          }
        }
      })

      setWebViewHost(false)
      const browserView = render(
        <TopBar
          onReturnToShelf={vi.fn()}
          activeTaskProgress={{ title: '生成全书长摘要任务标题测试', progress: 0.42 }}
          defaultConnection={{ name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }}
        />
      )
      const browserHeader = browserView.container.querySelector('header')
      expect(browserHeader?.className).toContain('drag-region')
      expect(browserView.container.querySelector('.window-controls')).toBeTruthy()
      browserView.unmount()

      setWebViewHost(true)
      const winUiView = render(
        <TopBar
          onReturnToShelf={vi.fn()}
          activeTaskProgress={{ title: '生成全书长摘要任务标题测试', progress: 0.42 }}
          defaultConnection={{ name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }}
        />
      )
      const winHeader = winUiView.container.querySelector('header')
      expect(winHeader?.className).not.toContain('drag-region')
      expect(winUiView.container.querySelector('.window-controls')).toBeNull()

      const leftGroup = winHeader?.firstElementChild as HTMLElement | null
      const rightGroup = winHeader?.lastElementChild as HTMLElement | null
      expect(leftGroup?.className).toContain('min-w-0')
      expect(leftGroup?.className).toContain('flex-1')
      expect(rightGroup?.className).toContain('shrink-0')

      fireEvent.click(screen.getByRole('button', { name: '导出作品文档' }))
      fireEvent.click(screen.getByRole('button', { name: '工作台向导' }))
      expect(openDialogSpy).toHaveBeenCalledWith('export')
      expect(openDialogSpy).toHaveBeenCalledWith('tour')
    })
  })

  describe('NavRail shrink/scroll & expanded label alignment', () => {
    it('adds shrink-0 and min-h-0 in collapsed mode and left-aligns labels in expanded mode', () => {
      const collapsed = render(
        <NavRail
          activeDialog={null}
          isExpanded={false}
          onToggleExpanded={vi.fn()}
          onSelectAction={vi.fn()}
        />
      )
      const aside = collapsed.container.querySelector('aside')
      expect(aside?.className).toContain('shrink-0')
      expect(aside?.className).toContain('min-h-0')
      expect(aside?.querySelector('.nav-rail-header')?.className).toContain('shrink-0')
      expect(aside?.querySelector('.nav-rail-footer')?.className).toContain('shrink-0')
      expect(aside?.querySelector('.overflow-y-auto')?.className).toContain('min-h-0')
      expect(collapsed.getByText('模型')).toBeTruthy()
      collapsed.unmount()

      const expanded = render(
        <NavRail
          activeDialog="outline"
          isExpanded={true}
          onToggleExpanded={vi.fn()}
          onSelectAction={vi.fn()}
        />
      )
      const writeBtn = expanded.getByRole('button', { name: '正文写作' })
      expect(writeBtn.className).toContain('justify-start')
      expect(writeBtn.className).toContain('text-left')
    })
  })

  describe('ChapterTree compact inputs & jitter-free action trigger', () => {
    const chapters: ChapterHeader[] = [
      { id: 'c1', title: '第一章 初入江湖', position: 0, version: 1, characterCount: 1200, createdAt: 1, updatedAt: 1 },
      { id: 'c2', title: '第二章 剑鸣', position: 1, version: 1, characterCount: 2500, createdAt: 2, updatedAt: 2 }
    ]

    it('uses compact input heights and opacity-based row action button without layout jumps', () => {
      const { container } = render(
        <ChapterTree
          chapters={chapters}
          selectedChapterId="c1"
          onSelectChapter={vi.fn()}
          onCreateChapter={vi.fn()}
          onRenameChapter={vi.fn()}
          onDeleteChapter={vi.fn()}
        />
      )

      const searchInput = screen.getByPlaceholderText('搜索章节...')
      expect(searchInput.className).toContain('h-7')
      expect(searchInput.className).not.toContain('h-10')

      const actionButtons = screen.getAllByRole('button', { name: '章节操作' })
      expect(actionButtons).toHaveLength(2)
      expect(actionButtons[0].className).toContain('opacity-0')
      expect(actionButtons[0].className).toContain('group-hover:opacity-100')
      expect(actionButtons[0].className).toContain('group-focus-within:opacity-100')
      expect(actionButtons[0].className).not.toContain('hidden')
      expect(screen.getByText('1200').className).toContain('group-has-data-popup-open:opacity-0')
      expect(container.querySelector('.overflow-y-auto')?.className).toContain('min-h-0')
    })
  })

  describe('WorkbenchLayout container & ActionDock width constraints', () => {
    it('places @container/main on main, removes SynopsisDialog dead trigger, and keeps ActionDock container-responsive', async () => {
      const openDialogSpy = vi.fn()
      useWorkbenchStore.setState({ openDialog: openDialogSpy } as any)

      const project: OpenProjectResult = {
        sessionId: 'sess-wb',
        mode: 'read_write',
        integrity: 'ok',
        taskRoutes: [],
        capabilities: { analysisPipelines: true, analysisExport: true, taskControls: true },
        metadata: {
          projectId: '00000000-0000-0000-0000-000000000002',
          path: 'C:/tmp/test.novelproj',
          title: '山河纪',
          description: '',
          version: 1,
          schemaVersion: 5,
          updatedAt: 1,
          searchIndexState: 'current'
        }
      }

      let rendered!: ReturnType<typeof render>
      await act(async () => {
        rendered = render(<WorkbenchLayout project={project} initialChapters={[]} />)
      })

      const main = rendered.container.querySelector('main')
      expect(main?.className).toContain('@container/main')
      expect(main?.className).toContain('min-h-0')

      // Compatibility anchor stays hidden aria-hidden and routes to outline rather than dead synopsis dialog
      const compatOutlineBtn = rendered.container.querySelector('button[aria-label="全书大纲"]') as HTMLButtonElement | null
      expect(compatOutlineBtn).toBeTruthy()
      fireEvent.click(compatOutlineBtn!)
      expect(openDialogSpy).toHaveBeenCalledWith('outline')
      expect(openDialogSpy).not.toHaveBeenCalledWith('synopsis')

      // ActionDock constraints & container-query labels
      const dockOuter = rendered.container.querySelector('[data-tour="ai-actions"]')
      expect(dockOuter?.className).toContain('bottom-14')
      const dockPill = dockOuter?.firstElementChild as HTMLElement | null
      expect(dockPill?.className).toContain('max-w-[calc(100%-1.5rem)]')
      expect(dockPill?.className).not.toContain('w-max')

      const labelSpan = screen.getByText('故事节拍')
      expect(labelSpan.className).toContain('@[700px]/main:inline')
      expect(labelSpan.className).not.toContain('sm:inline')
      expect(dockPill?.textContent).toContain('0 字')

      // Standalone ActionDock render keeps zen toggle interactive
      rendered.unmount()
      const toggleZen = vi.fn()
      const standalone = render(<ActionDock isZenMode={false} onToggleZenMode={toggleZen} />)
      fireEvent.click(standalone.getByRole('button', { name: '沉浸模式' }))
      expect(toggleZen).toHaveBeenCalledTimes(1)
    })
  })

  describe('WorkflowGuideBanner badge & compact button overrides', () => {
    it('prevents vertical char-by-char wrapping of 未初始化 and overrides default h-10 px-5 Button sizing', () => {
      render(
        <WorkflowGuideBanner
          totalChapters={12}
          hasValidSummary={false}
          reportCount={0}
          onStartKnowledgeAnalysis={vi.fn()}
          onStartReportAnalysis={vi.fn()}
        />
      )

      const initBadge = screen.getByText('未初始化')
      expect(initBadge.className).toContain('shrink-0')
      expect(initBadge.className).toContain('whitespace-nowrap')

      const primaryBtn = screen.getByTitle('逐章提取剧情摘要、人物世界观设定，并自动生成全书宏观大纲草稿')
      expect(primaryBtn.className).toContain('h-auto')
      expect(primaryBtn.className).toContain('py-1.5')
      expect(primaryBtn.className).toContain('shrink-0')
      expect(primaryBtn.className).not.toContain('h-10')
      expect(primaryBtn.className).not.toContain('px-5')

      const subBtn = screen.getByTitle('生成六大维度文学分析报告（视角、语言文风、叙事节奏等）')
      expect(subBtn.className).toContain('h-auto')
      expect(subBtn.className).not.toContain('h-10')

      const dismissBtn = screen.getByRole('button', { name: '关闭提示' })
      expect(dismissBtn.className).toContain('size-7')
      expect(dismissBtn.className).not.toContain('h-10')
      expect(dismissBtn.parentElement?.className).toContain('flex-wrap')
    })
  })
})
