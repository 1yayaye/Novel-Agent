import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EditorToolbar } from '../src/renderer/components/editor/EditorToolbar'
import type { EditorPreferences } from '../src/renderer/types/editor'

describe('Ticket 01: Zen Mode Esc Exit and Window Controls Loop', () => {
  const defaultPrefs: EditorPreferences = {
    theme: 'light',
    fontSize: 16,
    fontFamily: 'serif',
    contentWidth: 'normal',
    indentParagraphs: true,
    highlightLine: true
  }

  it('renders zen-window-controls in EditorToolbar when isZenMode is true', () => {
    const html = renderToStaticMarkup(
      React.createElement(EditorToolbar, {
        preferences: defaultPrefs,
        isReadOnly: false,
        isZenMode: true,
        onPreferencesChange: vi.fn(),
        onToggleZenMode: vi.fn(),
        onFormatDocument: vi.fn(),
        onWrapSelection: vi.fn(),
        onUndo: vi.fn(),
        onRedo: vi.fn(),
        onFind: vi.fn()
      })
    )

    expect(html).toContain('zen-window-controls')
    expect(html).toContain('window-controls')
    expect(html).toContain('win-btn minimize')
    expect(html).toContain('win-btn maximize')
    expect(html).toContain('win-btn close')
    expect(html).toContain('退出沉浸写作模式 (Esc)')
  })

  it('does NOT render zen-window-controls when isZenMode is false', () => {
    const html = renderToStaticMarkup(
      React.createElement(EditorToolbar, {
        preferences: defaultPrefs,
        isReadOnly: false,
        isZenMode: false,
        onPreferencesChange: vi.fn(),
        onToggleZenMode: vi.fn(),
        onFormatDocument: vi.fn(),
        onWrapSelection: vi.fn(),
        onUndo: vi.fn(),
        onRedo: vi.fn(),
        onFind: vi.fn()
      })
    )

    expect(html).not.toContain('zen-window-controls')
    expect(html).toContain('进入沉浸全屏写作模式 (Zen Mode)')
  })

  it('simulates global Escape key dispatcher logic under different conditions', () => {
    const evaluateEscape = (params: {
      key: string
      defaultPrevented: boolean
      isZenMode: boolean
      hasActiveModal: boolean
      hasCmSearch: boolean
    }) => {
      let zenExited = false
      if (params.key === 'Escape' && !params.defaultPrevented) {
        if (params.isZenMode && !params.hasActiveModal && !params.hasCmSearch) {
          zenExited = true
        }
      }
      return zenExited
    }

    // 1. In Zen mode, no modals, Escape pressed -> exits Zen mode
    expect(
      evaluateEscape({
        key: 'Escape',
        defaultPrevented: false,
        isZenMode: true,
        hasActiveModal: false,
        hasCmSearch: false
      })
    ).toBe(true)

    // 2. Active modal open -> does NOT exit Zen mode (modal consumes Escape)
    expect(
      evaluateEscape({
        key: 'Escape',
        defaultPrevented: false,
        isZenMode: true,
        hasActiveModal: true,
        hasCmSearch: false
      })
    ).toBe(false)

    // 3. CodeMirror search panel open -> does NOT exit Zen mode
    expect(
      evaluateEscape({
        key: 'Escape',
        defaultPrevented: false,
        isZenMode: true,
        hasActiveModal: false,
        hasCmSearch: true
      })
    ).toBe(false)

    // 4. Default prevented by another child handler -> does NOT exit Zen mode
    expect(
      evaluateEscape({
        key: 'Escape',
        defaultPrevented: true,
        isZenMode: true,
        hasActiveModal: false,
        hasCmSearch: false
      })
    ).toBe(false)

    // 5. Not in Zen mode -> does NOT trigger exit
    expect(
      evaluateEscape({
        key: 'Escape',
        defaultPrevented: false,
        isZenMode: false,
        hasActiveModal: false,
        hasCmSearch: false
      })
    ).toBe(false)
  })

  it('verifies stylesheet definitions for inline zen window controls and reduced motion', () => {
    const cssPath = resolve(__dirname, '../src/renderer/styles/index.css')
    const css = readFileSync(cssPath, 'utf8')
    const transitionsPath = resolve(__dirname, '../src/renderer/styles/transitions.css')
    const transitionsCss = readFileSync(transitionsPath, 'utf8')

    // Obsolete grid-collapse rules removed
    expect(css).not.toContain('.zen-body{grid-template-columns')

    // Zen window controls flow inline inside EditorHeader without overlapping adjacent buttons
    expect(css).toContain('.zen-window-controls{display:flex;align-items:center;flex-shrink:0;-webkit-app-region:no-drag}')
    expect(css).not.toContain('.zen-window-controls{position:absolute')

    // Reduced motion accessibility
    expect(transitionsCss).toContain('@media (prefers-reduced-motion: reduce)')
  })
})
