/** @vitest-environment jsdom */
import React from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/renderer/App'
import { HighlightedText } from '../src/renderer/components/common/HighlightedText'
import { IconButton } from '../src/renderer/components/common/IconButton'
import { ToastProvider, useToast } from '../src/renderer/components/common/Toast'
import { isWinUiHost, WindowControls } from '../src/renderer/components/common/WindowControls'
import { useProjectStore } from '../src/renderer/stores/useProjectStore'

function setWebViewHost(present: boolean) {
  Object.defineProperty(window, 'chrome', {
    configurable: true,
    value: present ? { webview: {} } : undefined
  })
}

function setupMinimalBridge() {
  Object.defineProperty(window, 'novelAgent', {
    configurable: true,
    value: {
      project: {
        listRecent: vi.fn().mockResolvedValue([]),
        onOpenProjectRequested: vi.fn().mockReturnValue(() => {})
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
  setupMinimalBridge()
  setWebViewHost(false)
  useProjectStore.setState({
    project: null,
    recentProjects: [],
    chapters: [],
    selectedChapterId: null,
    error: null
  })
})

afterEach(() => {
  cleanup()
  setWebViewHost(false)
  vi.restoreAllMocks()
})

describe('Batch 1 UI Foundation: WinUI host chrome, Toast, HighlightedText, IconButton & CSS layering', () => {
  it('hides WindowControls inside WinUI WebView2 host while preserving browser mode', () => {
    expect(isWinUiHost()).toBe(false)
    const browserView = render(<WindowControls />)
    expect(browserView.container.querySelector('.window-controls')).toBeTruthy()
    expect(browserView.container.querySelectorAll('.win-btn')).toHaveLength(3)
    browserView.unmount()

    setWebViewHost(true)
    expect(isWinUiHost()).toBe(true)
    const winUiView = render(<WindowControls />)
    expect(winUiView.container.querySelector('.window-controls')).toBeNull()
  })

  it('hides redundant .drag-region titlebar on shelf in WinUI host while keeping 提示词设置 accessible', () => {
    setWebViewHost(false)
    const browserApp = render(<App />)
    expect(browserApp.container.querySelector('header.drag-region')).toBeTruthy()
    expect(browserApp.container.querySelector('.window-controls')).toBeTruthy()
    expect(screen.getByTitle('配置全局提示词模块')).toBeTruthy()
    browserApp.unmount()

    setWebViewHost(true)
    const winUiApp = render(<App />)
    expect(winUiApp.container.querySelector('header.drag-region')).toBeNull()
    expect(winUiApp.container.querySelector('.window-controls')).toBeNull()
    expect(winUiApp.container.textContent).not.toContain('by matsuri')
    expect(screen.getByTitle('配置全局提示词模块')).toBeTruthy()
  })

  it('anchors ToastContainer to top-right below TopBar and wraps long titles without pushing out close button', () => {
    function Trigger() {
      const { showToast } = useToast()
      return (
        <button
          type="button"
          onClick={() => showToast(`C:/very/long/${'segment_'.repeat(16)}file.novelproj`, 'success')}
        >
          trigger
        </button>
      )
    }

    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>
    )

    act(() => {
      screen.getByRole('button', { name: 'trigger' }).click()
    })

    const viewport = document.body.querySelector('[data-slot="toast-viewport"]')
    expect(viewport).toBeTruthy()
    expect(viewport?.getAttribute('data-position')).toBe('top-right')
    expect(viewport?.className).toContain('top-14')

    const title = document.body.querySelector('[data-slot="toast-title"]')
    expect(title?.innerHTML).toContain('break-all')
    expect(title?.innerHTML).toContain('min-w-0')
  })

  it('clamps HighlightedText offsets safely and uses .search-highlight', () => {
    const view = render(
      <HighlightedText
        text="江湖夜雨十年灯"
        highlightOffsets={[
          [2, 4],
          [3, 99]
        ]}
      />
    )
    const marks = view.container.querySelectorAll('mark.search-highlight')
    expect(marks).toHaveLength(2)
    expect(marks[0].textContent).toBe('夜雨')
    expect(marks[1].textContent).toBe('十年灯')
  })

  it('renders IconButton using size-8 (icon-sm) without h-10 px-5 default bloat', () => {
    const onClick = vi.fn()
    const view = render(
      <IconButton label="测试图标按钮" onClick={onClick}>
        <span>icon</span>
      </IconButton>
    )
    const btn = view.getByRole('button', { name: '测试图标按钮' })
    expect(btn.className).toContain('icon-button')
    expect(btn.className).toContain('size-8')
    expect(btn.className).not.toContain('h-10')
    expect(btn.className).not.toContain('px-5')
  })

  it('layers component rules cleanly and defines all missing UI classes in index.css and transitions.css', () => {
    const indexCss = readFileSync(resolve(__dirname, '../src/renderer/styles/index.css'), 'utf8')
    const transitionsCss = readFileSync(resolve(__dirname, '../src/renderer/styles/transitions.css'), 'utf8')

    // .light theme overrides --secondary away from cold blue
    expect(indexCss).toMatch(/:root,\s*\.light\s*\{[\s\S]*--secondary:\s*#efe6da;/m)

    // Dialog content does not force height: 100%
    expect(indexCss).not.toMatch(/\[data-slot="dialog-content"\]\s*\{[^}]*height:\s*100%/m)

    // transitions.css wraps component class selectors inside @layer components
    expect(transitionsCss).toContain('@layer components')
    const layerStart = transitionsCss.indexOf('@layer components')
    expect(transitionsCss.indexOf('.text-states-swap')).toBeGreaterThan(layerStart)

    // index.css puts app component classes in @layer components so Tailwind utilities win
    const cssLayerStart = indexCss.indexOf('@layer components')
    expect(cssLayerStart).toBeGreaterThan(-1)
    for (const selector of [
      '[data-slot="toast-title"]',
      '.dialog-footer',
      '.empty-chapter-container',
      '.icon-button',
      '.tab-chip',
      '.chat-input-box',
      '.chat-input-textarea',
      '.zen-window-controls',
      '.spotlight-tour-layer',
      '.spotlight-backdrop',
      '.spotlight-cutout',
      '.spotlight-tooltip-card',
      '.tour-dot',
      '.split-panels-container',
      '.split-panel',
      '.hunk-controls-bar',
      '.split-header',
      '.diff-remove',
      '.diff-add',
      '.entry-card',
      '.status-badge',
      '.rel-card',
      '.suggestion-card',
      '.detail-header',
      '.checkbox-field',
      '.chat-session-item',
      '.chat-avatar',
      '.chat-bubble',
      '.citation-chip',
      '.chat-header-bar',
      '.chat-summary-strip',
      '.chat-message-text',
      '.workflow-stepper-bar',
      '.global-synopsis-card',
      '.chapter-summary-card',
      '.workflow-guide-banner',
      '.workflow-guide-icon-badge',
      '.workflow-guide-steps',
      '.alert-banner.danger',
      '.search-highlight'
    ]) {
      expect(indexCss.indexOf(selector)).toBeGreaterThan(cssLayerStart)
    }

    expect(indexCss).toContain('grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);')
    expect(indexCss).toContain('overflow-wrap: anywhere;')
    expect(indexCss).not.toContain('position:absolute')
  })
})
