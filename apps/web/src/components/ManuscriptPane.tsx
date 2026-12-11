import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import { AnimatePresence, motion } from 'motion/react';
import {
  BookMarked,
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  Library,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Save,
  X,
} from 'lucide-react';
import {
  countNovelWords,
  type ApplySuggestionRequest,
  type ChapterDoc,
  type ChapterMeta,
  type ChapterSuggestion,
  type CreateChapterRequest,
  type OutlineDoc,
  type WikiDoc,
} from '@novel-agent/protocol';
import { makeId } from '../lib/id';
import {
  markdownToHtml,
  proseMirrorToMarkdown,
  type TextQuote,
} from '../lib/markdown';
import {
  SUGGESTION_PLUGIN_KEY,
  SuggestionHighlight,
} from './suggestion-extension';

export type ActiveDocumentView =
  | { kind: 'chapter'; id: string }
  | { kind: 'outline' }
  | { kind: 'wiki'; path: string };

export interface ManuscriptEditorBridge {
  getMarkdown: () => string | null;
  isDirty: () => boolean;
  flushSave: () => Promise<boolean>;
}

export interface ManuscriptPaneProps {
  chapters: ChapterMeta[];
  activeDoc: ActiveDocumentView;
  chapterDoc: ChapterDoc | null;
  outline: OutlineDoc | null;
  wikiDocs: WikiDoc[];
  suggestions: ChapterSuggestion[];
  activeSuggestionId: string | null;
  savingChapter: boolean;
  editorBridgeRef?: React.MutableRefObject<ManuscriptEditorBridge | null>;
  onSelectDoc: (doc: ActiveDocumentView) => void;
  onSelectSuggestion: (suggestionId: string | null) => void;
  onSaveChapter: (chapterId: string, content: string) => Promise<void>;
  onApplySuggestion: (req: ApplySuggestionRequest) => Promise<void>;
  onCreateChapter?: (req: CreateChapterRequest) => Promise<void>;
  onQuoteSelection?: (quote: TextQuote) => void;
}

const REVIEW_SPRING = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};

const QUOTE_BUTTON_SPRING = {
  type: 'spring' as const,
  stiffness: 480,
  damping: 32,
  mass: 0.7,
};

const KEYBOARD_SELECTION_DEBOUNCE_MS = 180;
const QUOTE_BUTTON_SIZE = 28;
const QUOTE_BUTTON_OFFSET_X = 20;
const QUOTE_BUTTON_EDGE_MARGIN = 12;

interface SelectionQuoteAnchor {
  text: string;
  top: number;
  left: number;
}

export function ManuscriptPane({
  chapters,
  activeDoc,
  chapterDoc,
  outline,
  wikiDocs,
  suggestions,
  activeSuggestionId,
  savingChapter,
  editorBridgeRef,
  onSelectDoc,
  onSelectSuggestion,
  onSaveChapter,
  onApplySuggestion,
  onCreateChapter,
  onQuoteSelection,
}: ManuscriptPaneProps) {
  const [railOpen, setRailOpen] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [liveWordCount, setLiveWordCount] = useState(0);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [creatingChapter, setCreatingChapter] = useState(false);
  const [newChapterTitle, setNewChapterTitle] = useState('');
  const [submittingChapter, setSubmittingChapter] = useState(false);
  const [createChapterError, setCreateChapterError] = useState<string | null>(
    null,
  );
  const [selectionAnchor, setSelectionAnchor] =
    useState<SelectionQuoteAnchor | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const chapterMetaRef = useRef(chapterDoc?.meta ?? null);
  chapterMetaRef.current =
    activeDoc.kind === 'chapter' ? (chapterDoc?.meta ?? null) : null;
  const isPointerSelectingRef = useRef(false);
  const selectionDebounceRef = useRef<number | null>(null);
  const pointerReleaseRafRef = useRef<number | null>(null);
  const syncingRef = useRef(false);
  const loadedSignatureRef = useRef<string>('');

  const clearSelectionTimers = useCallback(() => {
    if (selectionDebounceRef.current !== null) {
      window.clearTimeout(selectionDebounceRef.current);
      selectionDebounceRef.current = null;
    }
    if (pointerReleaseRafRef.current !== null) {
      window.cancelAnimationFrame(pointerReleaseRafRef.current);
      pointerReleaseRafRef.current = null;
    }
  }, []);

  const computeSelectionAnchor = useCallback(
    (ed: Editor): SelectionQuoteAnchor | null => {
      if (ed.isDestroyed || !chapterMetaRef.current) return null;
      const { from, to, empty } = ed.state.selection;
      if (empty || from === to) return null;
      const text = ed.state.doc.textBetween(from, to, '\n\n').trim();
      if (!text) return null;

      const container = scrollContainerRef.current;
      let top = 16;
      let left = 16;
      if (container) {
        try {
          // Associate with the character before `to` (`side = -1`) so multi-line or wrapped selections
          // stay anchored to the exact end of the last selected line.
          const coords = ed.view.coordsAtPos(to, -1);
          const rect = container.getBoundingClientRect();
          if (
            Number.isFinite(coords.top) &&
            Number.isFinite(coords.bottom) &&
            Number.isFinite(coords.right) &&
            rect.width > 0
          ) {
            const lineCenterY = (coords.top + coords.bottom) / 2;
            const rawTop =
              lineCenterY -
              rect.top +
              container.scrollTop -
              QUOTE_BUTTON_SIZE / 2;
            const rawLeft =
              coords.right -
              rect.left +
              container.scrollLeft +
              QUOTE_BUTTON_OFFSET_X;
            const maxLeft = Math.max(
              8,
              container.clientWidth -
                QUOTE_BUTTON_SIZE -
                QUOTE_BUTTON_EDGE_MARGIN,
            );
            top = Math.max(8, rawTop);
            left = Math.min(Math.max(8, rawLeft), maxLeft);
          }
        } catch {
          // jsdom or unmounted view fallback
          top = 16;
          left = 16;
        }
      }
      return { text, top, left };
    },
    [],
  );

  const chapterPendingSuggestions = useMemo(() => {
    if (activeDoc.kind !== 'chapter') return [];
    return suggestions.filter(
      (s) => s.chapterId === activeDoc.id && s.status === 'pending',
    );
  }, [activeDoc, suggestions]);

  const activeSuggestion = useMemo(() => {
    if (chapterPendingSuggestions.length === 0) return null;
    return (
      chapterPendingSuggestions.find((s) => s.id === activeSuggestionId) ??
      chapterPendingSuggestions[0] ??
      null
    );
  }, [chapterPendingSuggestions, activeSuggestionId]);

  const activeSuggestionIndex = activeSuggestion
    ? chapterPendingSuggestions.findIndex((s) => s.id === activeSuggestion.id)
    : -1;

  const editor = useEditor({
    extensions: [
      StarterKit,
      Placeholder.configure({
        placeholder: '在此撰写正文…',
      }),
      SuggestionHighlight.configure({
        onSelectSuggestion: (id) => onSelectSuggestion(id),
      }),
    ],
    content: '<p></p>',
    onUpdate({ editor: ed }) {
      if (syncingRef.current) return;
      setDirty(true);
      setSaveError(null);
      setLiveWordCount(countNovelWords(proseMirrorToMarkdown(ed.state.doc)));
    },
    onSelectionUpdate({ editor: ed }) {
      clearSelectionTimers();

      // Suppress floating "+" while the user is actively dragging a pointer selection
      if (isPointerSelectingRef.current) {
        setSelectionAnchor(null);
        return;
      }

      if (!chapterMetaRef.current || ed.state.selection.empty) {
        setSelectionAnchor(null);
        return;
      }

      // Keyboard-driven selections (Shift+Arrow, Ctrl+A) settle briefly before popping in
      selectionDebounceRef.current = window.setTimeout(() => {
        selectionDebounceRef.current = null;
        if (isPointerSelectingRef.current) return;
        setSelectionAnchor(computeSelectionAnchor(ed));
      }, KEYBOARD_SELECTION_DEBOUNCE_MS);
    },
    onBlur() {
      clearSelectionTimers();
      setSelectionAnchor(null);
    },
  });

  // Reveal the floating "+" only after pointer release (drag-select, double/triple-click)
  useEffect(() => {
    const handlePointerEnd = () => {
      if (!isPointerSelectingRef.current) return;
      isPointerSelectingRef.current = false;
      clearSelectionTimers();
      if (!editor || editor.isDestroyed) return;

      const immediate = computeSelectionAnchor(editor);
      if (immediate) {
        setSelectionAnchor(immediate);
        return;
      }
      // Double/triple-click may finalize ProseMirror selection on the next frame
      pointerReleaseRafRef.current = window.requestAnimationFrame(() => {
        pointerReleaseRafRef.current = null;
        if (isPointerSelectingRef.current || editor.isDestroyed) return;
        setSelectionAnchor(computeSelectionAnchor(editor));
      });
    };

    window.addEventListener('mouseup', handlePointerEnd);
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
    return () => {
      window.removeEventListener('mouseup', handlePointerEnd);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
    };
  }, [editor, clearSelectionTimers, computeSelectionAnchor]);

  useEffect(() => {
    return () => {
      clearSelectionTimers();
    };
  }, [clearSelectionTimers]);

  const handleEditorPointerDown = () => {
    isPointerSelectingRef.current = true;
    clearSelectionTimers();
    setSelectionAnchor(null);
  };

  // Sync external chapter document loads (initial load, chapter switch, or post-suggestion reload).
  // Skips setContent when the editor already matches the saved chapter content so Ctrl+S preserves cursor & undo stack.
  useEffect(() => {
    if (!editor || !chapterDoc || activeDoc.kind !== 'chapter') return;
    if (chapterDoc.meta.id !== activeDoc.id) return;
    const signature = `${chapterDoc.meta.id}::${chapterDoc.meta.updatedAt}::${chapterDoc.content}`;
    if (loadedSignatureRef.current === signature) return;

    const sameChapter = loadedSignatureRef.current.startsWith(
      `${chapterDoc.meta.id}::`,
    );
    if (sameChapter && proseMirrorToMarkdown(editor.state.doc) === chapterDoc.content) {
      loadedSignatureRef.current = signature;
      setDirty(false);
      setSaveError(null);
      setLiveWordCount(countNovelWords(chapterDoc.content));
      return;
    }

    syncingRef.current = true;
    editor.commands.setContent(markdownToHtml(chapterDoc.content), false);
    loadedSignatureRef.current = signature;
    setDirty(false);
    setSaveError(null);
    setLiveWordCount(countNovelWords(chapterDoc.content));
    setSelectionAnchor(null);
    syncingRef.current = false;
  }, [editor, chapterDoc, activeDoc]);

  useEffect(() => {
    if (activeDoc.kind !== 'chapter') {
      setSelectionAnchor(null);
    }
  }, [activeDoc]);

  // Push pending suggestions into ProseMirror decorations without altering chapter text
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const tr = editor.state.tr.setMeta(SUGGESTION_PLUGIN_KEY, {
      suggestions: chapterPendingSuggestions,
      activeSuggestionId: activeSuggestion?.id ?? null,
    });
    editor.view.dispatch(tr);
  }, [editor, chapterPendingSuggestions, activeSuggestion?.id]);

  const saveCurrentChapter = useCallback(async (): Promise<boolean> => {
    if (
      !editor ||
      !chapterDoc ||
      activeDoc.kind !== 'chapter' ||
      chapterDoc.meta.id !== activeDoc.id
    ) {
      return false;
    }
    setSaveError(null);
    try {
      const markdown = proseMirrorToMarkdown(editor.state.doc);
      await onSaveChapter(chapterDoc.meta.id, markdown);
      setDirty(false);
      return true;
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存失败，请重试');
      return false;
    }
  }, [activeDoc, chapterDoc, editor, onSaveChapter]);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    if (!editorBridgeRef) return;
    editorBridgeRef.current = {
      getMarkdown: () =>
        editor &&
        !editor.isDestroyed &&
        activeDoc.kind === 'chapter' &&
        chapterDoc?.meta.id === activeDoc.id
          ? proseMirrorToMarkdown(editor.state.doc)
          : null,
      isDirty: () => dirtyRef.current,
      flushSave: async () => {
        if (!dirtyRef.current) return true;
        return saveCurrentChapter();
      },
    };
    return () => {
      editorBridgeRef.current = null;
    };
  }, [activeDoc, chapterDoc, editor, editorBridgeRef, saveCurrentChapter]);

  // Cmd/Ctrl+S shortcut to save current chapter
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (activeDoc.kind !== 'chapter' || !chapterDoc || !editor) return;
        e.preventDefault();
        void saveCurrentChapter();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeDoc, chapterDoc, editor, saveCurrentChapter]);

  const handleQuoteSelectionClick = () => {
    if (!selectionAnchor || !chapterDoc || !onQuoteSelection) return;
    onQuoteSelection({
      id: makeId('quote'),
      chapterId: chapterDoc.meta.id,
      chapterTitle: chapterDoc.meta.title,
      text: selectionAnchor.text,
    });
    setSelectionAnchor(null);
  };

  const handleManualSave = async () => {
    await saveCurrentChapter();
  };

  const handleCreateChapterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newChapterTitle.trim();
    if (!title || !onCreateChapter || submittingChapter) return;
    setSubmittingChapter(true);
    setCreateChapterError(null);
    try {
      await onCreateChapter({ title });
      setNewChapterTitle('');
      setCreatingChapter(false);
    } catch (err) {
      setCreateChapterError(
        err instanceof Error ? err.message : '新建章节失败，请重试。',
      );
    } finally {
      setSubmittingChapter(false);
    }
  };

  const handleDecision = async (
    suggestion: ChapterSuggestion,
    decision: 'accept' | 'reject',
  ) => {
    if (applyingId) return;
    setApplyingId(suggestion.id);
    setApplyError(null);
    try {
      await onApplySuggestion({
        suggestionId: suggestion.id,
        chapterId: suggestion.chapterId,
        decision,
      });
    } catch (err) {
      setApplyError(
        err instanceof Error ? err.message : '处理改稿建议失败，请重试。',
      );
    } finally {
      setApplyingId(null);
    }
  };

  const pendingCountByChapter = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of suggestions) {
      if (s.status !== 'pending') continue;
      counts.set(s.chapterId, (counts.get(s.chapterId) ?? 0) + 1);
    }
    return counts;
  }, [suggestions]);

  const activeWikiDoc =
    activeDoc.kind === 'wiki'
      ? wikiDocs.find((w) => w.path === activeDoc.path) ?? null
      : null;

  return (
    <section
      aria-label="正文画布与章节列表"
      className="flex h-full min-h-0 flex-1 bg-white"
    >
      {railOpen && (
        <aside className="flex w-56 shrink-0 flex-col border-r border-[#DCE2EC] bg-[#F7F8FA]">
          <div className="flex h-11 items-center justify-between border-b border-[#DCE2EC] px-3">
            <span className="text-xs font-semibold text-[#18202C]">章节与资料</span>
            <button
              type="button"
              onClick={() => setRailOpen(false)}
              aria-label="收起章节列表"
              className="rounded p-1 text-[#546175] transition-colors hover:bg-[#EEF1F5] hover:text-[#18202C]"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2">
            <div className="flex items-center justify-between px-2 py-1">
              <span className="text-[11px] font-medium text-[#7B8798]">
                正文卷章
              </span>
              {onCreateChapter && (
                <button
                  type="button"
                  onClick={() => {
                    setCreatingChapter((prev) => !prev);
                    setCreateChapterError(null);
                  }}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-[#2B5CE6] transition-colors hover:bg-[#E8F0FE]"
                >
                  <Plus className="h-3 w-3" />
                  新建章节
                </button>
              )}
            </div>

            {creatingChapter && onCreateChapter && (
              <form
                onSubmit={(e) => void handleCreateChapterSubmit(e)}
                className="mb-2 space-y-1.5 rounded-lg border border-[#DCE2EC] bg-white p-2"
              >
                <input
                  type="text"
                  autoFocus
                  value={newChapterTitle}
                  onChange={(e) => setNewChapterTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setCreatingChapter(false);
                      setNewChapterTitle('');
                      setCreateChapterError(null);
                    }
                  }}
                  placeholder="输入章节标题…"
                  aria-label="新章节标题"
                  className="w-full rounded border border-[#DCE2EC] bg-[#F7F8FA] px-2 py-1 text-xs text-[#18202C] placeholder:text-[#7B8798] focus:border-[#2B5CE6] focus:bg-white focus:outline-none"
                />
                {createChapterError && (
                  <p className="text-[11px] text-[#C23B3B]">
                    {createChapterError}
                  </p>
                )}
                <div className="flex items-center justify-end gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingChapter(false);
                      setNewChapterTitle('');
                      setCreateChapterError(null);
                    }}
                    className="rounded px-2 py-0.5 text-[11px] text-[#546175] transition-colors hover:bg-[#EEF1F5]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={!newChapterTitle.trim() || submittingChapter}
                    className="rounded bg-[#2B5CE6] px-2 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-[#214BC4] disabled:opacity-45"
                  >
                    {submittingChapter ? '创建中…' : '创建'}
                  </button>
                </div>
              </form>
            )}
            <ul className="space-y-0.5">
              {chapters.map((ch) => {
                const isActive =
                  activeDoc.kind === 'chapter' && activeDoc.id === ch.id;
                const pendingCount = pendingCountByChapter.get(ch.id) ?? 0;
                return (
                  <li key={ch.id}>
                    <button
                      type="button"
                      onClick={() => onSelectDoc({ kind: 'chapter', id: ch.id })}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                        isActive
                          ? 'bg-[#E8F0FE] font-medium text-[#18202C]'
                          : 'text-[#546175] hover:bg-[#EEF1F5] hover:text-[#18202C]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <FileText className="h-3.5 w-3.5 shrink-0 text-[#2B5CE6]" />
                        <span className="truncate">{ch.title}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {pendingCount > 0 && (
                          <span
                            title={`${pendingCount} 条待审阅改稿建议`}
                            className="rounded-full bg-[#2B5CE6] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white"
                          >
                            {pendingCount}
                          </span>
                        )}
                        <span className="text-[11px] tabular-nums text-[#7B8798]">
                          {ch.wordCount}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className="mt-4 px-2 py-1 text-[11px] font-medium text-[#7B8798]">
              大纲与世界观
            </div>
            <ul className="space-y-0.5">
              <li>
                <button
                  type="button"
                  onClick={() => onSelectDoc({ kind: 'outline' })}
                  className={`flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                    activeDoc.kind === 'outline'
                      ? 'bg-[#E8F0FE] font-medium text-[#18202C]'
                      : 'text-[#546175] hover:bg-[#EEF1F5] hover:text-[#18202C]'
                  }`}
                >
                  <BookMarked className="h-3.5 w-3.5 shrink-0 text-[#157F5E]" />
                  <span className="truncate">全书大纲 (outline.md)</span>
                </button>
              </li>
              {wikiDocs.map((doc) => {
                const isActive =
                  activeDoc.kind === 'wiki' && activeDoc.path === doc.path;
                return (
                  <li key={doc.path}>
                    <button
                      type="button"
                      onClick={() => onSelectDoc({ kind: 'wiki', path: doc.path })}
                      className={`flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                        isActive
                          ? 'bg-[#E8F0FE] font-medium text-[#18202C]'
                          : 'text-[#546175] hover:bg-[#EEF1F5] hover:text-[#18202C]'
                      }`}
                    >
                      <Library className="h-3.5 w-3.5 shrink-0 text-[#546175]" />
                      <span className="truncate">{doc.title}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>
      )}

      <div className="flex min-w-0 flex-1 flex-col bg-white">
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[#DCE2EC] px-4">
          <div className="flex min-w-0 items-center gap-2">
            {!railOpen && (
              <button
                type="button"
                onClick={() => setRailOpen(true)}
                aria-label="展开章节列表"
                className="rounded p-1 text-[#546175] transition-colors hover:bg-[#EEF1F5] hover:text-[#18202C]"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}

            <h2 className="truncate text-sm font-semibold text-[#18202C]">
              {activeDoc.kind === 'chapter'
                ? chapterDoc?.meta.title ?? '选择章节'
                : activeDoc.kind === 'outline'
                  ? '全书大纲'
                  : activeWikiDoc?.title ?? '设定文档'}
            </h2>

            {activeDoc.kind === 'chapter' && chapterDoc && (
              <span className="text-xs tabular-nums text-[#7B8798]">
                {liveWordCount} 字
              </span>
            )}
          </div>

          {activeDoc.kind === 'chapter' && chapterDoc && (
            <div className="flex items-center gap-2">
              {saveError ? (
                <span role="alert" className="text-xs text-[#C23B3B]">
                  {saveError}
                </span>
              ) : (
                <span className="text-xs text-[#7B8798]">
                  {savingChapter ? '保存中…' : dirty ? '有未保存更改' : '已保存'}
                </span>
              )}
              <button
                type="button"
                onClick={() => void handleManualSave()}
                disabled={!dirty || savingChapter}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DCE2EC] bg-white px-2.5 py-1 text-xs font-medium text-[#18202C] transition-colors hover:bg-[#F7F8FA] disabled:opacity-45"
              >
                <Save className="h-3.5 w-3.5 text-[#546175]" />
                保存
              </button>
            </div>
          )}
        </div>

        {/* Inline Suggestion review surface (only for pending chapter suggestions) */}
        <AnimatePresence>
          {activeDoc.kind === 'chapter' && activeSuggestion && (
            <motion.div
              key={activeSuggestion.id}
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={REVIEW_SPRING}
              className="shrink-0 border-b border-[#C6DAFF] bg-[#F4F8FF] px-6 py-3.5"
            >
              <div
                role="region"
                aria-label="内联改稿建议"
                className="mx-auto max-w-3xl space-y-2.5"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-[#2B5CE6] px-2 py-0.5 text-[11px] font-medium text-white">
                      AI 改稿建议
                    </span>
                    <span className="text-xs font-medium text-[#18202C]">
                      {activeSuggestion.rationale}
                    </span>
                  </div>

                  {chapterPendingSuggestions.length > 1 && (
                    <div className="flex items-center gap-1 text-xs tabular-nums text-[#546175]">
                      <button
                        type="button"
                        aria-label="上一条建议"
                        onClick={() => {
                          const prevIdx =
                            (activeSuggestionIndex -
                              1 +
                              chapterPendingSuggestions.length) %
                            chapterPendingSuggestions.length;
                          onSelectSuggestion(
                            chapterPendingSuggestions[prevIdx]?.id ?? null,
                          );
                        }}
                        className="rounded p-1 transition-colors hover:bg-[#E8F0FE]"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <span>
                        {activeSuggestionIndex + 1} / {chapterPendingSuggestions.length}
                      </span>
                      <button
                        type="button"
                        aria-label="下一条建议"
                        onClick={() => {
                          const nextIdx =
                            (activeSuggestionIndex + 1) %
                            chapterPendingSuggestions.length;
                          onSelectSuggestion(
                            chapterPendingSuggestions[nextIdx]?.id ?? null,
                          );
                        }}
                        className="rounded p-1 transition-colors hover:bg-[#E8F0FE]"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-[#F2C6C6] bg-[#FFF8F8] px-3 py-2 text-xs">
                    <div className="mb-1 text-[11px] font-medium text-[#C23B3B]">
                      原文片段
                    </div>
                    <p className="font-serif leading-relaxed text-[#546175] line-through">
                      {activeSuggestion.originalText}
                    </p>
                  </div>
                  <div className="rounded-lg border border-[#BFE6D6] bg-[#F2FBF7] px-3 py-2 text-xs">
                    <div className="mb-1 text-[11px] font-medium text-[#157F5E]">
                      建议修改为
                    </div>
                    <p className="font-serif leading-relaxed text-[#18202C]">
                      {activeSuggestion.proposedText}
                    </p>
                  </div>
                </div>

                {applyError && (
                  <p className="text-xs text-[#C23B3B]">{applyError}</p>
                )}

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={applyingId !== null}
                    onClick={() => void handleDecision(activeSuggestion, 'reject')}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#DCE2EC] bg-white px-3 py-1.5 text-xs font-medium text-[#546175] transition-colors hover:bg-[#FCECEC] hover:text-[#C23B3B] disabled:opacity-50"
                  >
                    <X className="h-3.5 w-3.5" />
                    拒绝
                  </button>
                  <button
                    type="button"
                    disabled={applyingId !== null}
                    onClick={() => void handleDecision(activeSuggestion, 'accept')}
                    className="inline-flex items-center gap-1 rounded-lg bg-[#157F5E] px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#116B4F] disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {applyingId === activeSuggestion.id ? '应用中…' : '接受修改'}
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Main document surface */}
        <div
          ref={scrollContainerRef}
          onPointerDown={handleEditorPointerDown}
          onMouseDown={handleEditorPointerDown}
          className="relative flex-1 overflow-y-auto px-8 py-8"
        >
          {/* Floating selection quote "+" button — animated outer layer touches opacity/scale/y only */}
          <AnimatePresence>
            {activeDoc.kind === 'chapter' &&
              chapterDoc &&
              onQuoteSelection &&
              selectionAnchor && (
                <motion.div
                  key="selection-quote-btn"
                  initial={{ opacity: 0, scale: 0.88, y: 4 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.9, y: 2 }}
                  transition={QUOTE_BUTTON_SPRING}
                  style={{
                    top: selectionAnchor.top,
                    left: selectionAnchor.left,
                  }}
                  className="absolute z-30"
                >
                  {/* Static shadow isolated on non-animated inner button */}
                  <button
                    type="button"
                    title="引用到对话"
                    aria-label="引用到对话"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                    }}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                    }}
                    onClick={handleQuoteSelectionClick}
                    className="flex h-7 w-7 items-center justify-center rounded-full border border-[#C6DAFF] bg-white text-[#2B5CE6] shadow-md transition-colors hover:border-[#2B5CE6] hover:bg-[#2B5CE6] hover:text-white"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </motion.div>
              )}
          </AnimatePresence>

          <div className="mx-auto max-w-[66ch]">
            {activeDoc.kind === 'chapter' ? (
              chapterDoc ? (
                <div className="manuscript-editor">
                  <EditorContent editor={editor} />
                </div>
              ) : (
                <div className="py-16 text-center text-sm text-[#7B8798]">
                  请从左侧选择一个章节开始写作。
                </div>
              )
            ) : activeDoc.kind === 'outline' ? (
              <article className="font-serif text-base leading-[1.9] text-[#18202C]">
                <div className="mb-4 rounded-lg bg-[#F7F8FA] px-3.5 py-2 font-sans text-xs text-[#546175]">
                  大纲由 Agent 协助维护，每次更新前自动保存快照，可在底部胶囊一键回滚。
                </div>
                <div className="whitespace-pre-wrap">
                  {outline?.content || '（大纲尚为空）'}
                </div>
              </article>
            ) : (
              <article className="font-serif text-base leading-[1.9] text-[#18202C]">
                <div className="mb-4 rounded-lg bg-[#F7F8FA] px-3.5 py-2 font-sans text-xs text-[#546175]">
                  路径：<code className="font-mono">wiki/{activeWikiDoc?.path}</code>
                </div>
                <div className="whitespace-pre-wrap">
                  {activeWikiDoc?.content || '（设定文档为空）'}
                </div>
              </article>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
