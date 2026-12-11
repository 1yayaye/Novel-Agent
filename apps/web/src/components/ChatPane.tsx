import { useEffect, useRef, useState } from 'react';
import * as Collapsible from '@radix-ui/react-collapsible';
import {
  Brain,
  ChevronDown,
  FileDiff,
  Search,
  Send,
  Square,
  Wrench,
} from 'lucide-react';
import type {
  ChapterSuggestion,
  ModelProviderConfig,
  ToolCallRecord,
} from '@novel-agent/protocol';

export interface UiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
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
  activeChapterTitle: string | null;
  modelConfig: ModelProviderConfig;
  onSend: (text: string) => Promise<void>;
  onAbort: () => void;
  onJumpToSuggestion: (suggestion: ChapterSuggestion) => void;
  onOpenSettings: () => void;
}

const TOOL_LABELS: Record<string, string> = {
  list_chapters: '查看章节目录',
  read_chapter: '读取章节正文',
  search_book: '全文检索',
  propose_chapter_edit: '生成改稿建议',
  read_doc: '读取大纲 / 设定',
  write_doc: '更新大纲 / 设定',
};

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
  const isSearch = call.toolName === 'search_book';
  const done = call.result !== undefined;

  const argsSummary = (() => {
    if (!call.args || typeof call.args !== 'object') return '';
    const record = call.args as Record<string, unknown>;
    if (typeof record.query === 'string') return `「${record.query}」`;
    if (typeof record.chapterId === 'string') return record.chapterId;
    if (typeof record.path === 'string') return record.path;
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
  activeChapterTitle,
  modelConfig,
  onSend,
  onAbort,
  onJumpToSuggestion,
  onOpenSettings,
}: ChatPaneProps) {
  const [draft, setDraft] = useState('');
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streaming]);

  const submit = async () => {
    const text = draft.trim();
    if (!text || streaming) return;
    setDraft('');
    await onSend(text);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <section
      aria-label="Agent 协创对话"
      className="flex h-full min-h-0 flex-col border-r border-[#DCE2EC] bg-[#F7F8FA]"
    >
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-5">
        {messages.length === 0 ? (
          <div className="mx-auto mt-10 max-w-sm rounded-xl border border-dashed border-[#C5CEDC] bg-white p-5 text-center">
            <p className="text-sm font-medium text-[#18202C]">开始与编辑助手协创</p>
            <p className="mt-1.5 text-xs leading-relaxed text-[#546175]">
              你可以让助手润色段落、检索前文伏笔、检查人物设定或调整大纲。对正文的任何修改都会以内联建议呈现在右侧画布中，等待你确认。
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
        <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[#546175]">
          <span className="truncate">
            {activeChapterTitle
              ? `当前章节：${activeChapterTitle}`
              : '未选中章节'}
          </span>
          <button
            type="button"
            onClick={onOpenSettings}
            className="shrink-0 rounded bg-[#EEF1F5] px-2 py-0.5 font-mono text-[11px] text-[#18202C] transition-colors hover:bg-[#DCE2EC]"
          >
            {modelConfig.provider} / {modelConfig.model}
          </button>
        </div>

        <div className="rounded-xl border border-[#DCE2EC] bg-[#F7F8FA] p-2 focus-within:border-[#2B5CE6] focus-within:bg-white">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={3}
            placeholder="输入写作指令，如「帮我润色第一段雨夜的氛围」或「更新大纲第二卷冲突」…"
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
                disabled={!draft.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#2B5CE6] px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#214BC4] disabled:opacity-45"
              >
                <Send className="h-3.5 w-3.5" />
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
