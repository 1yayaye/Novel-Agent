import React, { useRef, useEffect, useCallback, useState } from 'react'
import { Compartment, EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap, highlightActiveLine, dropCursor } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, redo, undo } from '@codemirror/commands'
import { openSearchPanel, searchKeymap } from '@codemirror/search'
import type { Chapter } from '../../../shared/project'
import type { SaveState, EditorHandle, EditorPreferences, SelectionInfo } from '../../types/editor'
import { count } from '../../../shared/text-counter'
import { formatNovelParagraphs } from './novel-typesetting'
import { EditorHeader } from './EditorHeader'
import { EditorStatusBar } from './EditorStatusBar'
import { EditorFloatingMenu } from './EditorFloatingMenu'
import { useEditorStore } from '../../stores/useEditorStore'

const CONTENT_MAX_WIDTH: Record<EditorPreferences['contentWidth'], string> = {
  normal: '42rem',
  wide: '56rem',
  full: '72rem'
}

function buildAppearanceExtension(prefs: EditorPreferences) {
  const classes = [
    `font-${prefs.fontFamily}`,
    prefs.indentParagraphs ? 'indent-paragraphs' : ''
  ]
    .filter(Boolean)
    .join(' ')

  return [
    EditorView.editorAttributes.of({ class: classes }),
    EditorView.theme({
      '&': { width: '100%', height: '100%' },
      '.cm-scroller': { paddingInline: '2rem' },
      '.cm-content': {
        width: '100%',
        maxWidth: CONTENT_MAX_WIDTH[prefs.contentWidth] ?? '42rem',
        marginLeft: 'auto',
        marginRight: 'auto'
      }
    })
  ]
}

function computeSelectionRect(view: EditorView, from: number, to: number): SelectionInfo['rect'] {
  try {
    const fromCoords = view.coordsAtPos(from)
    const toCoords = view.coordsAtPos(to)
    if (!fromCoords) return null

    const rawTop = toCoords ? Math.min(fromCoords.top, toCoords.top) : fromCoords.top
    const rawBottom = toCoords ? Math.max(fromCoords.bottom, toCoords.bottom) : fromCoords.bottom
    const rawLeft = fromCoords.left
    const rawRight = toCoords ? toCoords.right : fromCoords.right

    const scrollerRect = view.scrollDOM.getBoundingClientRect()
    if (scrollerRect.height > 0) {
      if (rawBottom <= scrollerRect.top || rawTop >= scrollerRect.bottom) {
        return null
      }
      return {
        top: Math.max(rawTop, scrollerRect.top),
        left: rawLeft,
        right: rawRight,
        bottom: Math.min(rawBottom, scrollerRect.bottom)
      }
    }

    return {
      top: rawTop,
      left: rawLeft,
      right: rawRight,
      bottom: rawBottom
    }
  } catch {
    return null
  }
}

function rectsEqual(a: SelectionInfo['rect'], b: SelectionInfo['rect']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.top === b.top &&
    a.left === b.left &&
    a.right === b.right &&
    a.bottom === b.bottom
  )
}

export interface EditorHostProps {
  sessionId: string
  chapter: Chapter | null
  isReadOnly?: boolean
  preferences: EditorPreferences
  isZenMode: boolean
  onToggleZenMode: () => void
  onSaved: (chapter: Chapter) => void
  onPreferencesChange: (prefs: Partial<EditorPreferences>) => void
  setHandle?: (handle: EditorHandle | null) => void
  onUpdateChapterTitle?: (newTitle: string) => void
  onPolishSelection?: (text: string) => void
  onExpandSelection?: (text: string) => void
  onSummarizeSelection?: (text: string) => void
}

export function EditorHost({
  sessionId,
  chapter,
  isReadOnly = false,
  preferences,
  isZenMode,
  onToggleZenMode,
  onSaved,
  onPreferencesChange,
  setHandle,
  onUpdateChapterTitle,
  onPolishSelection,
  onExpandSelection,
  onSummarizeSelection
}: EditorHostProps) {
  const editorContainerRef = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const appearanceCompartment = useRef(new Compartment())
  const preferencesRef = useRef(preferences)
  preferencesRef.current = preferences
  const version = useRef(chapter?.version ?? 1)
  const saved = useRef(chapter?.content ?? '')
  const timer = useRef<number | undefined>(undefined)
  const countTimer = useRef<number | undefined>(undefined)
  const writing = useRef<Promise<boolean> | null>(null)
  const queued = useRef(false)
  const blocked = useRef<SaveState | null>(null)
  const applying = useRef(false)
  const selectionInfoRef = useRef<SelectionInfo | null>(null)
  const menuDismissedRef = useRef(false)

  const [selectionInfo, setSelectionInfo] = useState<SelectionInfo | null>(null)
  const [docLength, setDocLength] = useState(() => count(chapter?.content ?? ''))
  const [saveState, setSaveState] = useState<SaveState>(() =>
    isReadOnly ? 'read_only' : 'saved'
  )

  const persist = useCallback((): Promise<boolean> => {
    if (!chapter || isReadOnly) {
      setSaveState('read_only')
      return Promise.resolve(false)
    }
    if (blocked.current) return Promise.resolve(false)
    if (writing.current) {
      queued.current = true
      return writing.current
    }
    writing.current = (async () => {
      do {
        queued.current = false
        const content = viewRef.current?.state.doc.toString() ?? saved.current
        if (content === saved.current) break
        setSaveState('saving')
        useEditorStore.setState({ saveState: 'saving' })
        try {
          const updated = await window.novelAgent.chapter.update({
            sessionId,
            chapterId: chapter.id,
            content,
            expectedVersion: version.current
          })
          version.current = updated.version
          saved.current = updated.content
          useEditorStore.setState({
            activeChapter: updated,
            saveState: 'saved',
            content: updated.content,
            wordCount: count(updated.content)
          })
          onSaved(updated)
        } catch (error: any) {
          blocked.current =
            error?.code === 'VERSION_CONFLICT' || error?.message?.includes('conflict')
              ? 'conflict'
              : 'error'
          setSaveState(blocked.current)
          useEditorStore.setState({ saveState: blocked.current })
          return false
        }
      } while (queued.current || viewRef.current?.state.doc.toString() !== saved.current)
      setSaveState('saved')
      useEditorStore.setState({ saveState: 'saved' })
      return true
    })().finally(() => {
      writing.current = null
    })
    return writing.current
  }, [chapter, isReadOnly, onSaved, sessionId])

  const formatDoc = useCallback(
    (formatter: (text: string) => string) => {
      const editor = viewRef.current
      if (!editor || isReadOnly) return
      const currentDoc = editor.state.doc.toString()
      const newDoc = formatter(currentDoc)
      if (newDoc === currentDoc) return
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: newDoc },
        selection: editor.state.selection
      })
      editor.focus()
    },
    [isReadOnly]
  )

  const wrapSelection = useCallback(
    (left: string, right: string) => {
      const editor = viewRef.current
      if (!editor || isReadOnly) return
      const sel = editor.state.selection.main
      const selectedText = editor.state.doc.sliceString(sel.from, sel.to)
      const wrapped = `${left}${selectedText}${right}`
      editor.dispatch({
        changes: { from: sel.from, to: sel.to, insert: wrapped },
        selection: {
          anchor: sel.from + left.length,
          head: sel.from + left.length + selectedText.length
        }
      })
      editor.focus()
    },
    [isReadOnly]
  )

  const persistRef = useRef(persist)
  const setHandleRef = useRef(setHandle)
  const formatDocRef = useRef(formatDoc)
  persistRef.current = persist
  setHandleRef.current = setHandle
  formatDocRef.current = formatDoc

  useEffect(() => {
    if (!chapter) {
      if (viewRef.current) {
        viewRef.current.destroy()
        viewRef.current = null
      }
      return
    }

    menuDismissedRef.current = false
    selectionInfoRef.current = null
    setSelectionInfo(null)
    setSaveState(isReadOnly ? 'read_only' : 'saved')
    version.current = chapter.version
    saved.current = chapter.content
    blocked.current = null
    const initialWords = count(chapter.content)
    window.clearTimeout(countTimer.current)
    setDocLength(initialWords)
    useEditorStore.setState({
      activeChapter: chapter,
      content: chapter.content,
      wordCount: initialWords,
      saveState: isReadOnly ? 'read_only' : 'saved',
      selection: null
    })

    const customShortcuts = Prec.highest(
      keymap.of([
        {
          key: 'Mod-s',
          run: (view) => {
            window.clearTimeout(timer.current)
            window.clearTimeout(countTimer.current)
            const currentDoc = view.state.doc.toString()
            const words = count(currentDoc)
            setDocLength(words)
            useEditorStore.setState({
              content: currentDoc,
              wordCount: words
            })
            void persistRef.current()
            return true
          }
        }
      ])
    )

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        window.clearTimeout(countTimer.current)
        countTimer.current = window.setTimeout(() => {
          if (viewRef.current) {
            const currentDoc = viewRef.current.state.doc.toString()
            const words = count(currentDoc)
            setDocLength(words)
            useEditorStore.setState({
              content: currentDoc,
              wordCount: words,
              saveState: blocked.current ?? (writing.current ? 'saving' : 'dirty')
            })
          }
        }, 300)
        if (!isReadOnly && !applying.current && !blocked.current) {
          setSaveState('dirty')
          useEditorStore.setState({ saveState: 'dirty' })
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => {
            void persistRef.current()
          }, 800)
        }
      }

      if (update.selectionSet || update.docChanged) {
        menuDismissedRef.current = false
        const sel = update.state.selection.main
        const doc = update.state.doc
        const line = doc.lineAt(sel.head)
        const lineNum = line.number
        const colNum = sel.head - line.from + 1
        const selText = sel.from !== sel.to ? doc.sliceString(sel.from, sel.to) : ''

        const rect =
          selText.trim() && update.view
            ? computeSelectionRect(update.view, sel.from, sel.to)
            : null

        const info: SelectionInfo | null =
          selText || rect
            ? {
                from: sel.from,
                to: sel.to,
                text: selText,
                line: lineNum,
                column: colNum,
                rect
              }
            : null

        selectionInfoRef.current = info
        setSelectionInfo(info)
        useEditorStore.setState({ selection: info })
      }
    })

    const extensions = [
      highlightActiveLine(),
      dropCursor(),
      history(),
      searchKeymap ? keymap.of(searchKeymap) : [],
      keymap.of(defaultKeymap),
      keymap.of(historyKeymap),
      customShortcuts,
      updateListener,
      EditorView.lineWrapping,
      appearanceCompartment.current.of(buildAppearanceExtension(preferencesRef.current))
    ]

    const state = EditorState.create({
      doc: chapter.content,
      extensions
    })

    const view = new EditorView({
      state,
      parent: host.current ?? undefined
    })

    viewRef.current = view

    let scrollRaf: number | null = null
    const syncSelectionRectOnScroll = () => {
      const current = selectionInfoRef.current
      if (!current || !current.text.trim() || menuDismissedRef.current) return
      const nextRect = computeSelectionRect(view, current.from, current.to)
      if (rectsEqual(current.rect, nextRect)) return
      const nextInfo: SelectionInfo = { ...current, rect: nextRect }
      selectionInfoRef.current = nextInfo
      setSelectionInfo(nextInfo)
      useEditorStore.setState({ selection: nextInfo })
    }
    const scheduleSelectionRectSync = () => {
      if (scrollRaf !== null) return
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = null
        syncSelectionRectOnScroll()
      })
    }
    view.scrollDOM.addEventListener('scroll', scheduleSelectionRectSync, { passive: true })
    window.addEventListener('resize', scheduleSelectionRectSync, { passive: true })

    const handle: EditorHandle = {
      flush: () => {
        window.clearTimeout(timer.current)
        return persistRef.current()
      },
      retry: () => {
        blocked.current = null
        return persistRef.current()
      },
      cursor: () => view.state.selection.main.head,
      command: (name) => {
        if (name === 'undo') undo(view)
        if (name === 'redo') redo(view)
        if (name === 'find') openSearchPanel(view)
      },
      reload: async () => {
        try {
          const latest = await window.novelAgent.chapter.get({
            sessionId,
            chapterId: chapter.id
          })
          applying.current = true
          version.current = latest.version
          saved.current = latest.content
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: latest.content }
          })
          blocked.current = null
          setSaveState('saved')
          setDocLength(count(latest.content))
        } finally {
          applying.current = false
        }
      },
      copy: async () => {
        const text = view.state.doc.toString()
        await navigator.clipboard.writeText(text)
      },
      selectRange: (offset, length = 0) => {
        const docLen = view.state.doc.length
        const anchor = Math.min(Math.max(0, offset), docLen)
        const head = Math.min(anchor + length, docLen)
        view.dispatch({
          selection: { anchor, head },
          scrollIntoView: true
        })
        view.focus()
      },
      formatDocument: (formatter) => formatDocRef.current(formatter),
      replaceSelection: (text) => {
        const sel = view.state.selection.main
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: text },
          selection: { anchor: sel.from, head: sel.from + text.length }
        })
        view.focus()
      },
      getSelectedText: () => {
        const sel = view.state.selection.main
        return sel.from !== sel.to ? view.state.doc.sliceString(sel.from, sel.to) : ''
      },
      getSelectionInfo: () =>
        selectionInfoRef.current ?? { from: 0, to: 0, text: '', line: 1, column: 1, rect: null }
    }

    setHandleRef.current?.(handle)

    return () => {
      window.clearTimeout(timer.current)
      window.clearTimeout(countTimer.current)
      if (scrollRaf !== null) window.cancelAnimationFrame(scrollRaf)
      view.scrollDOM.removeEventListener('scroll', scheduleSelectionRectSync)
      window.removeEventListener('resize', scheduleSelectionRectSync)
      view.destroy()
      viewRef.current = null
      setHandleRef.current?.(null)
    }
    // persist / setHandle / formatDoc stay in refs. Those callbacks are recreated
    // whenever the workbench re-renders, and this effect writes the editor store,
    // so listing them here rebuilds CodeMirror until React aborts the tree.
  }, [chapter?.id, isReadOnly, sessionId])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: appearanceCompartment.current.reconfigure(buildAppearanceExtension(preferences))
    })
  }, [preferences.fontFamily, preferences.indentParagraphs, preferences.contentWidth])

  return (
    <div
      data-tour="editor-area"
      className={`chapter-editor-container flex flex-col flex-1 h-full min-h-0 min-w-0 overflow-hidden bg-[#faf8f5] relative font-${preferences.fontFamily} theme-${preferences.theme}`}
    >
      {/* Editor Header */}
      <EditorHeader
        chapter={chapter}
        preferences={preferences}
        isZenMode={isZenMode}
        onToggleZenMode={onToggleZenMode}
        onUpdateTitle={(title) => onUpdateChapterTitle?.(title)}
        onFormatDocument={() =>
          formatDoc((text) =>
            formatNovelParagraphs(text, { indent: !preferences.indentParagraphs })
          )
        }
        onOpenFind={() => {
          if (viewRef.current) openSearchPanel(viewRef.current)
        }}
        onPreferencesChange={onPreferencesChange}
      />

      {/* CodeMirror Host Container */}
      <div ref={editorContainerRef} className="flex-1 min-h-0 min-w-0 relative">
        <div
          ref={host}
          className="h-full w-full min-h-0 min-w-0"
          style={{ fontSize: `${preferences.fontSize}px` }}
        />
      </div>

      {/* Floating Selection Menu for quick AI polish */}
      <EditorFloatingMenu
        selection={selectionInfo}
        containerRef={editorContainerRef}
        onPolish={onPolishSelection}
        onExpand={onExpandSelection}
        onSummarize={onSummarizeSelection}
        onWrapQuotes={(type) => {
          if (type === 'double') wrapSelection('“', '”')
          if (type === 'angle') wrapSelection('《', '》')
        }}
        onClose={() => {
          menuDismissedRef.current = true
          setSelectionInfo((prev) => {
            const next = prev ? { ...prev, rect: null } : null
            selectionInfoRef.current = next
            useEditorStore.setState({ selection: next })
            return next
          })
        }}
      />

      {/* Status Bar */}
      <EditorStatusBar
        theme={preferences.theme}
        totalWords={docLength}
        selection={selectionInfo}
        saveState={saveState}
        onForceSave={() => void persist()}
      />
    </div>
  )
}
