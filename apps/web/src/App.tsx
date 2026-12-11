import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MotionConfig } from 'motion/react';
import {
  Activity,
  BookOpen,
  FolderOpen,
  PanelLeft,
  PanelRight,
  Settings2,
} from 'lucide-react';
import type {
  ApplySuggestionRequest,
  AuditEntry,
  ChapterDoc,
  ChapterMeta,
  ChapterSuggestion,
  ChatMode,
  CreateChapterRequest,
  HealthResponse,
  ModelProviderConfig,
  OutlineDoc,
  ProjectInfo,
  SseEvent,
  WikiDoc,
  WriteContextOptions,
} from '@novel-agent/protocol';
import { getSidecarBootstrap } from './lib/bridge';
import { makeId } from './lib/id';
import { loadModelConfig } from './lib/model-config';
import { SidecarClient } from './lib/sidecar-client';
import { formatMessageWithQuotes, type TextQuote } from './lib/markdown';
import { LaunchScreen } from './components/LaunchScreen';
import { ChatPane, type UiChatMessage } from './components/ChatPane';
import {
  ManuscriptPane,
  type ActiveDocumentView,
  type ManuscriptEditorBridge,
} from './components/ManuscriptPane';
import { UndoCapsule, type DocUpdateNotice } from './components/UndoCapsule';
import { ModelSettingsDialog } from './components/ModelSettingsDialog';
import { AuditDrawer } from './components/AuditDrawer';

type LayoutMode = 'split' | 'focus-editor' | 'focus-chat';

function upsertChapterMeta(
  list: ChapterMeta[],
  next: ChapterMeta,
): ChapterMeta[] {
  const without = list.filter((item) => item.id !== next.id);
  return [...without, next].sort((a, b) => a.order - b.order);
}

export function App() {
  const [client, setClient] = useState<SidecarClient | null>(null);
  const [sidecarUrl, setSidecarUrl] = useState('http://127.0.0.1:4317');
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(true);

  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [openingProject, setOpeningProject] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  const [chapters, setChapters] = useState<ChapterMeta[]>([]);
  const [activeDoc, setActiveDoc] = useState<ActiveDocumentView>({
    kind: 'outline',
  });
  const [chapterDoc, setChapterDoc] = useState<ChapterDoc | null>(null);
  const [outline, setOutline] = useState<OutlineDoc | null>(null);
  const [wikiDocs, setWikiDocs] = useState<WikiDoc[]>([]);
  const [savingChapter, setSavingChapter] = useState(false);

  const [messages, setMessages] = useState<UiChatMessage[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [chatMode, setChatMode] = useState<ChatMode>('agent');
  const [writeContext, setWriteContext] = useState<WriteContextOptions>({
    includeOutline: true,
  });
  const [quotes, setQuotes] = useState<TextQuote[]>([]);
  const [composerFocusTick, setComposerFocusTick] = useState(0);
  const [suggestions, setSuggestions] = useState<ChapterSuggestion[]>([]);
  const [activeSuggestionId, setActiveSuggestionId] = useState<string | null>(
    null,
  );
  const [docUpdateNotice, setDocUpdateNotice] =
    useState<DocUpdateNotice | null>(null);

  const [modelConfig, setModelConfig] = useState<ModelProviderConfig>({
    provider: 'openai-compatible',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('split');

  const sessionIdRef = useRef<string>(makeId('session'));
  const abortControllerRef = useRef<AbortController | null>(null);
  const editorBridgeRef = useRef<ManuscriptEditorBridge | null>(null);
  const chapterReqSeqRef = useRef(0);
  const activeDocRef = useRef<ActiveDocumentView>(activeDoc);
  activeDocRef.current = activeDoc;

  const refreshHealth = useCallback(async (targetClient: SidecarClient) => {
    setCheckingHealth(true);
    setHealthError(null);
    try {
      const res = await targetClient.health();
      setHealth(res);
    } catch (err) {
      setHealth(null);
      setHealthError(err instanceof Error ? err.message : '连接失败');
    } finally {
      setCheckingHealth(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const [bootstrap, loadedModel] = await Promise.all([
        getSidecarBootstrap(),
        loadModelConfig(),
      ]);
      if (!active) return;
      const sidecar = new SidecarClient(bootstrap);
      setClient(sidecar);
      setSidecarUrl(bootstrap.baseUrl);
      setModelConfig(loadedModel);
      await refreshHealth(sidecar);
    })();
    return () => {
      active = false;
    };
  }, [refreshHealth]);

  const loadChapterById = useCallback(
    async (id: string) => {
      if (!client) return;
      const seq = ++chapterReqSeqRef.current;
      try {
        const doc = await client.getChapter(id);
        if (seq !== chapterReqSeqRef.current) return;
        setChapterDoc(doc);
      } catch {
        // Ignore stale or failed chapter loads without throwing unhandled rejections.
      }
    },
    [client],
  );

  const refreshReferenceDocs = useCallback(async () => {
    if (!client) return;
    const [nextOutline, nextWiki] = await Promise.all([
      client.getOutline().catch(() => null),
      client.listWiki().catch(() => []),
    ]);
    if (nextOutline) setOutline(nextOutline);
    setWikiDocs(nextWiki);
  }, [client]);

  const handleAbortChat = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setStreaming(false);
  }, []);

  const handleOpenProject = useCallback(
    async (path: string) => {
      if (!client) return;
      handleAbortChat();
      chapterReqSeqRef.current += 1;
      setOpeningProject(true);
      setOpenError(null);
      try {
        const info = await client.openProject(path);
        setProject(info);
        setChapters(info.chapters);
        setMessages([]);
        setQuotes([]);
        setSuggestions([]);
        setActiveSuggestionId(null);
        setDocUpdateNotice(null);
        sessionIdRef.current = makeId('session');

        const [nextOutline, nextWiki, nextAudit] = await Promise.all([
          client.getOutline().catch(() => null),
          client.listWiki().catch(() => []),
          client.listAudit().catch(() => []),
        ]);
        setOutline(nextOutline);
        setWikiDocs(nextWiki);
        setAuditEntries(nextAudit);

        const firstChapter = info.chapters[0];
        if (firstChapter) {
          setActiveDoc({ kind: 'chapter', id: firstChapter.id });
          const seq = ++chapterReqSeqRef.current;
          const doc = await client.getChapter(firstChapter.id);
          if (seq === chapterReqSeqRef.current) {
            setChapterDoc(doc);
          }
        } else {
          setActiveDoc({ kind: 'outline' });
          setChapterDoc(null);
        }
      } catch (err) {
        setOpenError(
          err instanceof Error ? err.message : '无法打开该项目文件夹。',
        );
      } finally {
        setOpeningProject(false);
      }
    },
    [client, handleAbortChat],
  );

  const handleSelectDoc = useCallback(
    (doc: ActiveDocumentView) => {
      void (async () => {
        if (editorBridgeRef.current?.isDirty()) {
          await editorBridgeRef.current.flushSave();
        }
        setActiveDoc(doc);
        if (doc.kind === 'chapter') {
          await loadChapterById(doc.id);
        }
      })();
    },
    [loadChapterById],
  );

  const handleSaveChapter = useCallback(
    async (chapterId: string, content: string) => {
      if (!client) return;
      setSavingChapter(true);
      try {
        const updated = await client.saveChapter(chapterId, content);
        if (
          activeDocRef.current.kind === 'chapter' &&
          activeDocRef.current.id === chapterId
        ) {
          setChapterDoc(updated);
        }
        setChapters((prev) =>
          prev.map((ch) => (ch.id === chapterId ? updated.meta : ch)),
        );
      } finally {
        setSavingChapter(false);
      }
    },
    [client],
  );

  const handleCreateChapter = useCallback(
    async (req: CreateChapterRequest) => {
      if (!client) return;
      if (editorBridgeRef.current?.isDirty()) {
        await editorBridgeRef.current.flushSave();
      }
      const created = await client.createChapter(req);
      chapterReqSeqRef.current += 1;
      setChapters((prev) => upsertChapterMeta(prev, created.meta));
      setActiveDoc({ kind: 'chapter', id: created.meta.id });
      setChapterDoc(created);
    },
    [client],
  );

  const handleAppendToChapter = useCallback(
    async (messageId: string, addition: string) => {
      if (!client || activeDoc.kind !== 'chapter' || !chapterDoc) return;
      const liveContent =
        editorBridgeRef.current?.getMarkdown() ?? chapterDoc.content;
      const existing = liveContent.trimEnd();
      const nextContent = existing
        ? `${existing}\n\n${addition.trim()}`
        : addition.trim();
      await handleSaveChapter(chapterDoc.meta.id, nextContent);
      setMessages((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, appended: true } : m)),
      );
    },
    [activeDoc.kind, chapterDoc, client, handleSaveChapter],
  );

  const handleApplySuggestion = useCallback(
    async (req: ApplySuggestionRequest) => {
      if (!client) return;
      if (
        req.decision === 'accept' &&
        activeDocRef.current.kind === 'chapter' &&
        activeDocRef.current.id === req.chapterId &&
        editorBridgeRef.current?.isDirty()
      ) {
        const flushed = await editorBridgeRef.current.flushSave();
        if (!flushed) {
          throw new Error('请先保存当前未保存修改，再应用改稿建议。');
        }
      }

      const res = await client.applySuggestion(req);
      setSuggestions((prev) =>
        prev.map((s) =>
          s.id === req.suggestionId
            ? {
                ...s,
                status: req.decision === 'accept' ? 'accepted' : 'rejected',
              }
            : s,
        ),
      );

      if (req.decision === 'accept' && res.chapter) {
        if (
          activeDocRef.current.kind === 'chapter' &&
          activeDocRef.current.id === res.chapter.meta.id
        ) {
          setChapterDoc(res.chapter);
        }
        setChapters((prev) =>
          prev.map((c) =>
            c.id === res.chapter!.meta.id ? res.chapter!.meta : c,
          ),
        );
      }
    },
    [client],
  );

  const handleUndoSnapshot = useCallback(
    async (snapshotId: string) => {
      if (!client) return;
      const result = await client.undoSnapshot(snapshotId);
      if (result.targetPath === 'outline.md') {
        setOutline({
          content: result.restoredContent,
          updatedAt: result.restoredAt,
        });
      } else {
        await refreshReferenceDocs();
      }
    },
    [client, refreshReferenceDocs],
  );

  const handleRefreshAudit = useCallback(async () => {
    if (!client) return;
    setAuditLoading(true);
    try {
      const list = await client.listAudit();
      setAuditEntries(list);
    } finally {
      setAuditLoading(false);
    }
  }, [client]);

  const handleAddQuote = useCallback((quote: TextQuote) => {
    setQuotes((prev) => {
      if (
        prev.some(
          (item) =>
            item.chapterId === quote.chapterId && item.text === quote.text,
        )
      ) {
        return prev;
      }
      return [...prev, quote];
    });
    setLayoutMode((prev) => (prev === 'focus-editor' ? 'split' : prev));
    setComposerFocusTick((n) => n + 1);
  }, []);

  const handleRemoveQuote = useCallback((quoteId: string) => {
    setQuotes((prev) => prev.filter((item) => item.id !== quoteId));
  }, []);

  const handleClearQuotes = useCallback(() => {
    setQuotes([]);
  }, []);

  const handlePreviewContext = useCallback(
    async (draftText: string) => {
      if (!client) {
        throw new Error('Sidecar 客户端尚未就绪。');
      }
      const composedDraft = formatMessageWithQuotes(draftText, quotes);
      const previewMessages = [
        ...messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          createdAt: m.createdAt,
        })),
        ...(composedDraft
          ? [
              {
                id: 'draft-preview',
                role: 'user' as const,
                content: composedDraft,
              },
            ]
          : []),
      ];

      return client.previewContext({
        mode: chatMode,
        messages: previewMessages,
        ...(activeDoc.kind === 'chapter'
          ? { activeChapterId: activeDoc.id }
          : {}),
        ...(chatMode === 'write' ? { writeContext } : {}),
      });
    },
    [activeDoc, chatMode, client, messages, quotes, writeContext],
  );

  const handleSendChat = useCallback(
    async (text: string) => {
      const composedContent = formatMessageWithQuotes(text, quotes);
      if (!composedContent) return;

      const userMsg: UiChatMessage = {
        id: makeId('user'),
        role: 'user',
        content: composedContent,
        createdAt: new Date().toISOString(),
      };
      setQuotes([]);
      const assistantId = makeId('assistant');
      const assistantStub: UiChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        mode: chatMode,
        reasoning: '',
        toolCalls: [],
        suggestions: [],
        isStreaming: true,
        createdAt: new Date().toISOString(),
      };

      const historyPayload = [...messages, userMsg].map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
      }));

      setMessages((prev) => [...prev, userMsg, assistantStub]);

      if (!client) return;
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      setStreaming(true);

      const handleEvent = (event: SseEvent) => {
        switch (event.type) {
          case 'text-delta':
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, content: m.content + event.delta }
                  : m,
              ),
            );
            break;

          case 'reasoning-delta':
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, reasoning: (m.reasoning ?? '') + event.delta }
                  : m,
              ),
            );
            break;

          case 'tool-call':
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      toolCalls: [
                        ...(m.toolCalls ?? []),
                        {
                          toolCallId: event.toolCallId,
                          toolName: event.toolName,
                          args: event.args,
                        },
                      ],
                    }
                  : m,
              ),
            );
            break;

          case 'tool-result':
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      toolCalls: (m.toolCalls ?? []).map((call) =>
                        call.toolCallId === event.toolCallId
                          ? {
                              ...call,
                              result: event.result,
                              isError: event.isError,
                            }
                          : call,
                      ),
                    }
                  : m,
              ),
            );
            break;

          case 'suggestion-created':
            // Never write directly to chapter content; stage for inline review.
            setSuggestions((prev) => [...prev, event.suggestion]);
            setActiveSuggestionId(event.suggestion.id);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      suggestions: [...(m.suggestions ?? []), event.suggestion],
                    }
                  : m,
              ),
            );
            break;

          case 'doc-updated':
            setDocUpdateNotice({
              snapshotId: event.snapshotId,
              targetPath: event.targetPath,
              summary: event.summary,
            });
            void refreshReferenceDocs();
            break;

          case 'chapter-created':
            setChapters((prev) => upsertChapterMeta(prev, event.chapter));
            break;

          case 'audit-entry':
            setAuditEntries((prev) => [
              event.entry,
              ...prev.filter((item) => item.id !== event.entry.id),
            ]);
            break;

          case 'error':
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, error: event.message, isStreaming: false }
                  : m,
              ),
            );
            break;

          case 'done':
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, isStreaming: false } : m,
              ),
            );
            break;
        }
      };

      try {
        await client.streamChat(
          {
            sessionId: sessionIdRef.current,
            messages: historyPayload,
            assistantMessageId: assistantId,
            ...(activeDoc.kind === 'chapter'
              ? { activeChapterId: activeDoc.id }
              : {}),
            modelConfig,
            mode: chatMode,
            ...(chatMode === 'write' ? { writeContext } : {}),
          },
          handleEvent,
          controller.signal,
        );
      } catch (err) {
        const isAbort =
          err instanceof DOMException && err.name === 'AbortError';
        if (!isAbort) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    error:
                      err instanceof Error ? err.message : '流式生成失败。',
                    isStreaming: false,
                  }
                : m,
            ),
          );
        }
      } finally {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId ? { ...m, isStreaming: false } : m,
          ),
        );
        setStreaming(false);
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [
      activeDoc,
      chatMode,
      client,
      messages,
      modelConfig,
      quotes,
      refreshReferenceDocs,
      writeContext,
    ],
  );

  const handleJumpToSuggestion = useCallback(
    (suggestion: ChapterSuggestion) => {
      setActiveSuggestionId(suggestion.id);
      if (
        activeDoc.kind !== 'chapter' ||
        activeDoc.id !== suggestion.chapterId
      ) {
        handleSelectDoc({ kind: 'chapter', id: suggestion.chapterId });
      }
      if (layoutMode === 'focus-chat') {
        setLayoutMode('split');
      }
    },
    [activeDoc, handleSelectDoc, layoutMode],
  );

  const activeChapterTitle = useMemo(() => {
    if (activeDoc.kind !== 'chapter') return null;
    return chapters.find((c) => c.id === activeDoc.id)?.title ?? null;
  }, [activeDoc, chapters]);

  const toggleChatPane = () => {
    setLayoutMode((prev) => (prev === 'focus-editor' ? 'split' : 'focus-editor'));
  };

  const toggleEditorPane = () => {
    setLayoutMode((prev) => (prev === 'focus-chat' ? 'split' : 'focus-chat'));
  };

  return (
    <MotionConfig reducedMotion="user">
      {!project ? (
        <LaunchScreen
          sidecarUrl={sidecarUrl}
          health={health}
          healthError={healthError}
          checkingHealth={checkingHealth}
          opening={openingProject}
          openError={openError}
          onRetryHealth={async () => {
            if (client) await refreshHealth(client);
          }}
          onOpenProject={handleOpenProject}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : (
        <div className="flex h-screen flex-col overflow-hidden bg-[#F7F8FA] text-[#18202C]">
          {/* Slim top studio bar */}
          <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#DCE2EC] bg-white px-4">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  handleAbortChat();
                  setProject(null);
                }}
                title="返回项目选择页"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#18202C] text-white transition-colors hover:bg-[#2B5CE6]"
              >
                <BookOpen className="h-3.5 w-3.5" />
              </button>
              <div className="min-w-0">
                <h1 className="truncate text-sm font-semibold text-[#18202C]">
                  {project.title}
                </h1>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              {/* Pane collapse / focus controls */}
              <div className="mr-1 flex items-center rounded-lg border border-[#DCE2EC] bg-[#F7F8FA] p-0.5">
                <button
                  type="button"
                  onClick={toggleChatPane}
                  aria-pressed={layoutMode === 'focus-editor'}
                  title={
                    layoutMode === 'focus-editor'
                      ? '恢复对话栏'
                      : '折叠对话栏（专注写作）'
                  }
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                    layoutMode === 'focus-editor'
                      ? 'bg-white text-[#2B5CE6]'
                      : 'text-[#546175] hover:text-[#18202C]'
                  }`}
                >
                  <PanelLeft className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">
                    {layoutMode === 'focus-editor' ? '显示对话' : '专注写作'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={toggleEditorPane}
                  aria-pressed={layoutMode === 'focus-chat'}
                  title={
                    layoutMode === 'focus-chat'
                      ? '恢复正文画布'
                      : '折叠正文画布（专注对话）'
                  }
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                    layoutMode === 'focus-chat'
                      ? 'bg-white text-[#2B5CE6]'
                      : 'text-[#546175] hover:text-[#18202C]'
                  }`}
                >
                  <PanelRight className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">
                    {layoutMode === 'focus-chat' ? '显示正文' : '专注对话'}
                  </span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => setAuditOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DCE2EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#18202C] transition-colors hover:bg-[#F7F8FA]"
              >
                <Activity className="h-3.5 w-3.5 text-[#2B5CE6]" />
                <span>审计</span>
                {auditEntries.length > 0 && (
                  <span className="rounded bg-[#EEF1F5] px-1 font-mono text-[10px] tabular-nums text-[#546175]">
                    {auditEntries.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#DCE2EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#18202C] transition-colors hover:bg-[#F7F8FA]"
              >
                <Settings2 className="h-3.5 w-3.5 text-[#546175]" />
                <span>模型</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  handleAbortChat();
                  setProject(null);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[#DCE2EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#546175] transition-colors hover:bg-[#F7F8FA] hover:text-[#18202C]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span className="hidden md:inline">切换项目</span>
              </button>
            </div>
          </header>

          {/* Dual-pane workspace — keep both panes mounted across focus modes so unsaved edits & drafts survive */}
          <main className="flex min-h-0 flex-1 overflow-hidden">
            <div
              hidden={layoutMode === 'focus-editor'}
              className={
                layoutMode === 'focus-editor'
                  ? 'hidden'
                  : layoutMode === 'focus-chat'
                    ? 'mx-auto h-full w-full max-w-3xl'
                    : 'h-full w-[38%] min-w-[340px] max-w-[520px] shrink-0'
              }
            >
              <ChatPane
                messages={messages}
                streaming={streaming}
                chatMode={chatMode}
                writeContext={writeContext}
                wikiDocs={wikiDocs}
                quotes={quotes}
                composerFocusTick={composerFocusTick}
                activeChapterTitle={activeChapterTitle}
                hasActiveChapter={activeDoc.kind === 'chapter' && chapterDoc !== null}
                modelConfig={modelConfig}
                onChatModeChange={setChatMode}
                onWriteContextChange={setWriteContext}
                onRemoveQuote={handleRemoveQuote}
                onClearQuotes={handleClearQuotes}
                onSend={handleSendChat}
                onAbort={handleAbortChat}
                onPreviewContext={handlePreviewContext}
                onAppendToChapter={handleAppendToChapter}
                onJumpToSuggestion={handleJumpToSuggestion}
                onOpenSettings={() => setSettingsOpen(true)}
              />
            </div>

            <div
              hidden={layoutMode === 'focus-chat'}
              className={
                layoutMode === 'focus-chat' ? 'hidden' : 'min-w-0 flex-1'
              }
            >
              <ManuscriptPane
                chapters={chapters}
                activeDoc={activeDoc}
                chapterDoc={chapterDoc}
                outline={outline}
                wikiDocs={wikiDocs}
                suggestions={suggestions}
                activeSuggestionId={activeSuggestionId}
                savingChapter={savingChapter}
                editorBridgeRef={editorBridgeRef}
                onSelectDoc={handleSelectDoc}
                onSelectSuggestion={setActiveSuggestionId}
                onSaveChapter={handleSaveChapter}
                onApplySuggestion={handleApplySuggestion}
                onCreateChapter={handleCreateChapter}
                onQuoteSelection={handleAddQuote}
              />
            </div>
          </main>

          <UndoCapsule
            notice={docUpdateNotice}
            onUndo={handleUndoSnapshot}
            onDismiss={() => setDocUpdateNotice(null)}
          />
        </div>
      )}

      <ModelSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        config={modelConfig}
        onSave={setModelConfig}
      />

      <AuditDrawer
        open={auditOpen}
        onOpenChange={setAuditOpen}
        entries={auditEntries}
        loading={auditLoading}
        onRefresh={handleRefreshAudit}
      />
    </MotionConfig>
  );
}
