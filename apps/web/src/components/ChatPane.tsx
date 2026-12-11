import { useEffect, useRef, useState } from 'react';
import * as Collapsible from '@radix-ui/react-collapsible';
import { motion } from 'motion/react';
import {
  BookMarked,
  Brain,
  Check,
  ChevronDown,
  Eye,
  FileDiff,
  FilePlus2,
  Library,
  PenLine,
  Quote,
  Search,
  Send,
  Sparkles,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ChapterSuggestion,
  ChatMode,
  ContextPreviewResponse,
  ModelProviderConfig,
  ToolCallRecord,
  WikiDoc,
  WriteContextOptions,
} from '@novel-agent/protocol';
import type { TextQuote } from '../lib/markdown';
import { ContextPreviewDialog } from './ContextPreviewDialog';

export interface UiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  mode?: ChatMode;
  appended?: boolean;
  reasoning?: string;
  toolCalls?: ToolCallRecord[];
  suggestions?: ChapterSuggestion[];
  error?: string;
  isStreaming?: boolean;
  createdAt?: string;
}

export interface ChatPaneProps {
  messages: UiChatMessage[];
  streaming: boolean;
  chatMode: ChatMode;
  writeContext: WriteContextOptions;
  wikiDocs: WikiDoc[];
  quotes: TextQuote[];
  composerFocusTick: number;
  activeChapterTitle: string | null;
  hasActiveChapter: boolean;
  modelConfig: ModelProviderConfig;
  onChatModeChange: (mode: ChatMode) => void;
  onWriteContextChange: (next: WriteContextOptions) => void;
  onRemoveQuote: (quoteId: string) => void;
  onClearQuotes: () => void;
  onSend: (text: string) => Promise<void>;
  onAbort: () => void;
  onPreviewContext?: (draftText: string) => Promise<ContextPreviewResponse>;
  onAppendToChapter: (messageId: string, content: string) => Promise<void>;
  onJumpToSuggestion: (suggestion: ChapterSuggestion) => void;
  onOpenSettings: () => void;
}

const TOOL_LABELS: Record<string, string> = {
  list_chapters: '查看章节目录',
  read_chapter: '读取章节正文',
  create_chapter: '新建章节',
  search_book: '全文检索',
  grep_book: '正则 / 文本搜索',
  list_docs: '列出设定文档',
  propose_chapter_edit: '生成改稿建议',
  read_doc: '读取大纲 / 设定',
  write_doc: '更新大纲 / 设定',
  patch_doc: '局部更新设定',
};

const MODE_SLIDER_SPRING = {
  type: 'spring' as const,
  stiffness: 460,
  damping: 36,
  mass: 0.75,
};

const CHAT_MODES: Array<{ value: ChatMode; label: string }> = [
  { value: 'agent', label: 'Agent' },
  { value: 'write', label: '写作' },
];

function ReasoningDisclosure({
  reasoning,
  isStreaming,
}: {
  reasoning: string;
  isStreaming?: boolean;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className="mb-2.5 rounded-lg border border-[#DCE2EC] bg-[#F7F8FA]"
    >
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="flex w-full items-center justify-between px-3 py-2 text-left text-xs text-[#546175] transition-colors hover:text-[#18202C]"
        >
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Brain className="h-3.5 w-3.5 text-[#2B5CE6]" />
            {isStreaming ? '思考中…' : '思考过程'}
          </span>
          <ChevronDown
            className={`h-3.5 w-3.5 transition-transform duration-150 ${
              open ? 'rotate-180' : ''
            }`}
          />
        </button>
      </Collapsible.Trigger>
      <Collapsible.Content className="border-t border-[#DCE2EC] px-3 py-2.5 text-xs leading-relaxed text-[#546175]">
        <div className="whitespace-pre-wrap">{reasoning}</div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

function ToolCallCard({ call }: { call: ToolCallRecord }) {
  const [open, setOpen] = useState(false);
  const label = TOOL_LABELS[call.toolName] ?? call.toolName;
  const isSearch =
    call.toolName === 'search_book' || call.toolName === 'grep_book';
  const done = call.result !== undefined;

  const argsSummary = (() => {
    if (!call.args || typeof call.args !== 'object') return '';
    const record = call.args as Record<string, unknown>;
    if (typeof record.query === 'string') return `「${record.query}」`;
    if (typeof record.pattern === 'string') return `/${record.pattern}/`;
    if (typeof record.chapterId === 'string') return record.chapterId;
    if (typeof record.path === 'string') return record.path;
    if (typeof record.title === 'string') return record.title;
    return '';
  })();

  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className="rounded-lg border border-[#DCE2EC] bg-white"
    >
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[#F7F8FA]"
        >
          <span className="flex min-w-0 items-center gap-2">
            {isSearch ? (
              <Search className="h-3.5 w-3.5 shrink-0 text-[#2B5CE6]" />
            ) : (
              <Wrench className="h-3.5 w-3.5 shrink-0 text-[#546175]" />
            )}
            <span className="font-medium text-[#18202C]">{label}</span>
            {argsSummary && (
              <span className="truncate font-mono text-[11px] text-[#546175]">
                {argsSummary}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                call.isError
                  ? 'bg-[#C23B3B]'
                  : done
                    ? 'bg-[#157F5E]'
                    : 'bg-[#2B5CE6]'
              }`}
            />
            <ChevronDown
              className={`h-3.5 w-3.5 text-[#7B8798] transition-transform duration-150 ${
                open ? 'rotate-180' : ''
              }`}
            />
          </span>
        </button>
      </Collapsible.Trigger>
      <Collapsible.Content className="border-t border-[#EEF1F5] bg-[#F7F8FA] px-3 py-2 text-[11px]">
        <div className="font-mono text-[#546175]">
          <div className="mb-1 font-sans font-medium text-[#18202C]">参数</div>
          <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-white p-2">
            {JSON.stringify(call.args, null, 2)}
          </pre>
        </div>
        {done && (
          <div className="mt-2 font-mono text-[#18202C]">
            <div className="mb-1 font-sans font-medium text-[#18202C]">
              {call.isError ? '错误输出' : '返回结果'}
            </div>
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded bg-white p-2">
              {typeof call.result === 'string'
                ? call.result
                : JSON.stringify(call.result, null, 2)}
            </pre>
          </div>
        )}
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

export function ChatPane({
  messages,
  streaming,
  chatMode,
  writeContext,
  wikiDocs,
  quotes,
  composerFocusTick,
  activeChapterTitle,
  hasActiveChapter,
  modelConfig,
  onChatModeChange,
  onWriteContextChange,
  onRemoveQuote,
  onClearQuotes,
  onSend,
  onAbort,
  onPreviewContext,
  onAppendToChapter,
  onJumpToSuggestion,
  onOpenSettings,
}: ChatPaneProps) {
  const [draft, setDraft] = useState('');
  const [wikiPickerOpen, setWikiPickerOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] =
    useState<ContextPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [appendingId, setAppendingId] = useState<string | null>(null);
  const [appendErrorId, setAppendErrorId] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewReqSeqRef = useRef(0);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streaming]);

  useEffect(() => {
    if (composerFocusTick > 0) {
      textareaRef.current?.focus();
    }
  }, [composerFocusTick]);

  const canSend = draft.trim().length > 0 || quotes.length > 0;

  const submit = async () => {
    const text = draft.trim();
    if ((!text && quotes.length === 0) || streaming) return;
    setDraft('');
    await onSend(text);
  };

  const fetchPreview = async (draftSnapshot: string) => {
    if (!onPreviewContext) return;
    const seq = ++previewReqSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await onPreviewContext(draftSnapshot);
      if (seq !== previewReqSeqRef.current) return;
      setPreviewData(res);
    } catch (err) {
      if (seq !== previewReqSeqRef.current) return;
      setPreviewError(
        err instanceof Error ? err.message : '无法加载上下文预览。',
      );
    } finally {
      if (seq === previewReqSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const handleOpenPreview = () => {
    setPreviewOpen(true);
    setPreviewData(null);
    void fetchPreview(draft);
  };

  const handlePreviewOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      previewReqSeqRef.current += 1;
      setPreviewLoading(false);
    }
    setPreviewOpen(nextOpen);
  };

  const handleConfirmSendFromPreview = () => {
    setPreviewOpen(false);
    void submit();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const handleAppend = async (msg: UiChatMessage) => {
    if (!hasActiveChapter || appendingId || msg.appended) return;
    setAppendingId(msg.id);
    setAppendErrorId(null);
    try {
      await onAppendToChapter(msg.id, msg.content);
    } catch (err) {
      setAppendErrorId({
        id: msg.id,
        message: err instanceof Error ? err.message : '追加到正文失败，请重试。',
      });
    } finally {
      setAppendingId(null);
    }
  };

  const includeOutline = writeContext.includeOutline !== false;
  const pinnedWikiPaths = writeContext.wikiPaths ?? [];

  const toggleOutline = () => {
    onWriteContextChange({
      ...writeContext,
      includeOutline: !includeOutline,
    });
  };

  const toggleWikiPath = (wikiPath: string) => {
    const exists = pinnedWikiPaths.includes(wikiPath);
    const nextPaths = exists
      ? pinnedWikiPaths.filter((p) => p !== wikiPath)
      : [...pinnedWikiPaths, wikiPath];
    onWriteContextChange({
      ...writeContext,
      wikiPaths: nextPaths.length > 0 ? nextPaths : undefined,
    });
  };

  const clearPinnedWikis = () => {
    onWriteContextChange({
      ...writeContext,
      wikiPaths: undefined,
    });
  };

  return (
    <section
      aria-label="Agent 协创对话"
      className="flex h-full min-h-0 flex-col border-r border-[#DCE2EC] bg-[#F7F8FA]"
    >
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-5">
        {messages.length === 0 ? (
          <div className="mx-auto mt-10 max-w-sm rounded-xl border border-dashed border-[#C5CEDC] bg-white p-5 text-center">
            <p className="text-sm font-medium text-[#18202C]">
              {chatMode === 'write' ? '写作直出模式就绪' : '开始与编辑助手协创'}
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-[#546175]">
              {chatMode === 'write'
                ? '单轮拼装大纲、设定与当前章上下文直接生成正文片段，完成后可一键追加到当前章节末尾。'
                : '你可以让助手润色段落、检索前文伏笔、检查人物设定或调整大纲。对正文的任何修改都会以内联建议呈现在右侧画布中，等待你确认。'}
            </p>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={
                msg.role === 'user' ? 'flex justify-end' : 'flex justify-start'
              }
            >
              {msg.role === 'user' ? (
                <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-[#18202C] px-4 py-2.5 text-sm leading-relaxed text-white">
                  <div className="whitespace-pre-wrap">{msg.content}</div>
                </div>
              ) : (
                <div className="w-full max-w-full rounded-xl border border-[#DCE2EC] bg-white px-4 py-3.5 text-sm text-[#18202C]">
                  {msg.reasoning && (
                    <ReasoningDisclosure
                      reasoning={msg.reasoning}
                      isStreaming={msg.isStreaming && !msg.content}
                    />
                  )}

                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="mb-3 space-y-1.5">
                      {msg.toolCalls.map((call) => (
                        <ToolCallCard key={call.toolCallId} call={call} />
                      ))}
                    </div>
                  )}

                  {msg.content ? (
                    <div className="whitespace-pre-wrap leading-relaxed text-[#18202C]">
                      {msg.content}
                    </div>
                  ) : msg.isStreaming ? (
                    <div className="text-xs text-[#7B8798]">正在生成回复…</div>
                  ) : null}

                  {msg.mode === 'write' &&
                    !msg.isStreaming &&
                    msg.content.trim().length > 0 && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#EEF1F5] pt-2.5">
                        <span className="text-[11px] text-[#7B8798]">
                          {msg.appended
                            ? '已追加到当前章节末尾'
                            : hasActiveChapter
                              ? '确认无误后可追加至当前章节'
                              : '打开章节后可追加正文'}
                        </span>

                        <button
                          type="button"
                          disabled={
                            !hasActiveChapter ||
                            appendingId === msg.id ||
                            msg.appended
                          }
                          onClick={() => void handleAppend(msg)}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed ${
                            msg.appended
                              ? 'border border-[#BFE6D6] bg-[#E6F5EF] text-[#157F5E]'
                              : 'border border-[#DCE2EC] bg-[#F7F8FA] text-[#18202C] hover:border-[#2B5CE6] hover:bg-[#E8F0FE] hover:text-[#2B5CE6] disabled:opacity-45'
                          }`}
                        >
                          {msg.appended ? (
                            <>
                              <Check className="h-3.5 w-3.5" />
                              已追加到当前章
                            </>
                          ) : (
                            <>
                              <FilePlus2 className="h-3.5 w-3.5" />
                              {appendingId === msg.id
                                ? '追加中…'
                                : '追加到当前章'}
                            </>
                          )}
                        </button>
                      </div>
                    )}

                  {appendErrorId?.id === msg.id && (
                    <div className="mt-2 rounded-lg bg-[#FCECEC] px-3 py-1.5 text-xs text-[#C23B3B]">
                      {appendErrorId.message}
                    </div>
                  )}

                  {msg.suggestions && msg.suggestions.length > 0 && (
                    <div className="mt-3 space-y-1.5 border-t border-[#EEF1F5] pt-2.5">
                      {msg.suggestions.map((suggestion) => (
                        <button
                          key={suggestion.id}
                          type="button"
                          onClick={() => onJumpToSuggestion(suggestion)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg border border-[#C6DAFF] bg-[#E8F0FE] px-3 py-2 text-left text-xs text-[#18202C] transition-colors hover:bg-[#DCE8FD]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <FileDiff className="h-3.5 w-3.5 shrink-0 text-[#2B5CE6]" />
                            <span className="truncate font-medium">
                              正文改稿建议：{suggestion.rationale}
                            </span>
                          </span>
                          <span className="shrink-0 font-medium text-[#2B5CE6]">
                            在画布中审阅
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {msg.error && (
                    <div className="mt-2.5 rounded-lg bg-[#FCECEC] px-3 py-2 text-xs text-[#C23B3B]">
                      {msg.error}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </div>

      <div className="border-t border-[#DCE2EC] bg-white p-3.5">
        {/* Dual-mode segmented switch + preview + model badge */}
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex shrink-0 items-center gap-1.5">
            <div
              role="radiogroup"
              aria-label="对话模式"
              className="inline-flex shrink-0 items-center rounded-lg border border-[#DCE2EC] bg-[#EEF1F5] p-0.5"
            >
              {CHAT_MODES.map((item) => {
                const active = chatMode === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onChatModeChange(item.value)}
                    className={`relative z-0 inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'text-[#18202C]'
                        : 'text-[#546175] hover:text-[#18202C]'
                    }`}
                  >
                    {active && (
                      <motion.span
                        layoutId="chat-mode-slider"
                        transition={MODE_SLIDER_SPRING}
                        className="absolute inset-0 -z-10 rounded-md border border-[#DCE2EC] bg-white"
                      />
                    )}
                    {item.value === 'agent' ? (
                      <Sparkles className="h-3 w-3 shrink-0 text-[#2B5CE6]" />
                    ) : (
                      <PenLine className="h-3 w-3 shrink-0 text-[#157F5E]" />
                    )}
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>

            {onPreviewContext && (
              <button
                type="button"
                onClick={handleOpenPreview}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[#DCE2EC] bg-white px-2 py-1 text-[11px] font-medium text-[#546175] transition-colors hover:border-[#2B5CE6] hover:text-[#2B5CE6]"
              >
                <Eye className="h-3 w-3 shrink-0" />
                <span>预览上下文</span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={onOpenSettings}
            title={`${modelConfig.provider} / ${modelConfig.model}`}
            className="min-w-0 max-w-full truncate rounded bg-[#EEF1F5] px-2 py-0.5 font-mono text-[11px] text-[#18202C] transition-colors hover:bg-[#DCE2EC]"
          >
            {modelConfig.provider} / {modelConfig.model}
          </button>
        </div>

        {/* Lightweight write-mode context bar */}
        {chatMode === 'write' && (
          <div
            aria-label="写作上下文设置"
            className="mb-2 rounded-lg border border-[#DCE2EC] bg-[#F7F8FA] px-2.5 py-2 text-[11px]"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-pressed={includeOutline}
                onClick={toggleOutline}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 font-medium transition-colors ${
                  includeOutline
                    ? 'border-[#C6DAFF] bg-[#E8F0FE] text-[#2B5CE6]'
                    : 'border-[#DCE2EC] bg-white text-[#7B8798] hover:text-[#18202C]'
                }`}
              >
                <BookMarked className="h-3 w-3" />
                <span>大纲：{includeOutline ? '开' : '关'}</span>
              </button>

              <button
                type="button"
                aria-expanded={wikiPickerOpen}
                onClick={() => setWikiPickerOpen((prev) => !prev)}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 font-medium transition-colors ${
                  pinnedWikiPaths.length > 0
                    ? 'border-[#BFE6D6] bg-[#E6F5EF] text-[#157F5E]'
                    : 'border-[#DCE2EC] bg-white text-[#546175] hover:text-[#18202C]'
                }`}
              >
                <Library className="h-3 w-3" />
                <span>
                  {pinnedWikiPaths.length > 0
                    ? `已钉选 ${pinnedWikiPaths.length} 项设定`
                    : '设定：自动匹配当前章'}
                </span>
                {wikiDocs.length > 0 && (
                  <ChevronDown
                    className={`h-3 w-3 transition-transform duration-150 ${
                      wikiPickerOpen ? 'rotate-180' : ''
                    }`}
                  />
                )}
              </button>
            </div>

            {wikiPickerOpen && (
              <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-[#DCE2EC] pt-2">
                <button
                  type="button"
                  onClick={clearPinnedWikis}
                  className={`rounded-md px-2 py-0.5 transition-colors ${
                    pinnedWikiPaths.length === 0
                      ? 'bg-[#18202C] text-white'
                      : 'bg-white text-[#546175] hover:bg-[#EEF1F5]'
                  }`}
                >
                  自动匹配当前章
                </button>
                {wikiDocs.map((doc) => {
                  const pinned = pinnedWikiPaths.includes(doc.path);
                  return (
                    <button
                      key={doc.path}
                      type="button"
                      aria-pressed={pinned}
                      onClick={() => toggleWikiPath(doc.path)}
                      className={`rounded-md border px-2 py-0.5 transition-colors ${
                        pinned
                          ? 'border-[#157F5E] bg-[#E6F5EF] font-medium text-[#157F5E]'
                          : 'border-[#DCE2EC] bg-white text-[#546175] hover:text-[#18202C]'
                      }`}
                    >
                      {doc.title}
                    </button>
                  );
                })}
                {wikiDocs.length === 0 && (
                  <span className="text-[#7B8798]">当前项目暂无设定卡</span>
                )}
              </div>
            )}
          </div>
        )}

        <div className="mb-1.5 flex items-center justify-between text-[11px] text-[#546175]">
          <span className="truncate">
            {activeChapterTitle
              ? `当前章节：${activeChapterTitle}`
              : '未选中章节'}
          </span>
        </div>

        {/* Attached manuscript quote chips */}
        {quotes.length > 0 && (
          <div
            aria-label="已引用正文片段"
            className="mb-2 flex flex-wrap items-center gap-1.5"
          >
            {quotes.map((quote) => (
              <span
                key={quote.id}
                title={quote.text}
                className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[#C6DAFF] bg-[#E8F0FE] py-1 pl-2 pr-1 text-[11px] text-[#18202C]"
              >
                <Quote className="h-3 w-3 shrink-0 text-[#2B5CE6]" />
                <span className="shrink-0 font-medium text-[#2B5CE6]">
                  {quote.chapterTitle}
                </span>
                <span className="max-w-[160px] truncate font-serif text-[#18202C]">
                  {quote.text}
                </span>
                <span className="shrink-0 tabular-nums text-[#546175]">
                  {quote.text.length}字
                </span>
                <button
                  type="button"
                  onClick={() => onRemoveQuote(quote.id)}
                  aria-label={`移除引用：${quote.chapterTitle}`}
                  className="rounded p-0.5 text-[#546175] transition-colors hover:bg-[#D2E3FC] hover:text-[#18202C]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}

            {quotes.length > 1 && (
              <button
                type="button"
                onClick={onClearQuotes}
                className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-[#546175] transition-colors hover:bg-[#EEF1F5] hover:text-[#18202C]"
              >
                清空引用
              </button>
            )}
          </div>
        )}

        <div className="rounded-xl border border-[#DCE2EC] bg-[#F7F8FA] p-2 focus-within:border-[#2B5CE6] focus-within:bg-white">
          <textarea
            ref={textareaRef}
            aria-label="对话输入框"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={3}
            placeholder={
              chatMode === 'write'
                ? '输入本段写作指引，如「续写林砚推开木门后的场景，约 600 字」…'
                : '输入写作指令，如「帮我润色第一段雨夜的氛围」或「更新大纲第二卷冲突」…'
            }
            className="w-full resize-none bg-transparent px-1.5 py-1 text-sm text-[#18202C] placeholder:text-[#7B8798] focus:outline-none"
          />

          <div className="mt-1.5 flex items-center justify-between px-1">
            <span className="text-[11px] text-[#7B8798]">
              Enter 发送 / Shift+Enter 换行
            </span>

            {streaming ? (
              <button
                type="button"
                onClick={onAbort}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#C23B3B] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#A62E2E]"
              >
                <Square className="h-3 w-3 fill-current" />
                停止生成
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!canSend}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2B5CE6] px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#214BC4] disabled:opacity-45"
              >
                <Send className="h-3.5 w-3.5" />
                发送
              </button>
            )}
          </div>
        </div>
      </div>

      {onPreviewContext && (
        <ContextPreviewDialog
          open={previewOpen}
          onOpenChange={handlePreviewOpenChange}
          preview={previewData}
          loading={previewLoading}
          error={previewError}
          hasDraft={canSend}
          streaming={streaming}
          onRefresh={() => void fetchPreview(draft)}
          onConfirmSend={handleConfirmSendFromPreview}
        />
      )}
    </section>
  );
}
