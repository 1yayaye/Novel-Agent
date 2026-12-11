import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Collapsible from '@radix-ui/react-collapsible';
import { motion } from 'motion/react';
import {
  ChevronDown,
  Eye,
  FileText,
  Library,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import type {
  ContextPreviewResponse,
  ContextPreviewSection,
  ContextPreviewSectionKind,
} from '@novel-agent/protocol';

export interface ContextPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preview: ContextPreviewResponse | null;
  loading: boolean;
  error: string | null;
  hasDraft: boolean;
  streaming: boolean;
  onRefresh: () => void;
  onConfirmSend: () => void;
}

const PANEL_SPRING = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};

const SECTION_KIND_META: Record<
  ContextPreviewSectionKind,
  { label: string; badgeClass: string }
> = {
  system: {
    label: '系统指令',
    badgeClass: 'bg-[#EEF1F5] text-[#546175]',
  },
  rules: {
    label: '写作规则',
    badgeClass: 'bg-[#FFF5E5] text-[#B26A00]',
  },
  outline: {
    label: '全书大纲',
    badgeClass: 'bg-[#E8F0FE] text-[#2B5CE6]',
  },
  wiki: {
    label: '设定卡',
    badgeClass: 'bg-[#E6F5EF] text-[#157F5E]',
  },
  'prev-chapter': {
    label: '上章衔接',
    badgeClass: 'bg-[#EEF1F5] text-[#18202C]',
  },
  chapter: {
    label: '当前正文',
    badgeClass: 'bg-[#E8F0FE] text-[#18202C]',
  },
};

function SectionCard({ section }: { section: ContextPreviewSection }) {
  const [expanded, setExpanded] = useState(false);
  const meta = SECTION_KIND_META[section.kind];

  return (
    <Collapsible.Root
      open={expanded}
      onOpenChange={setExpanded}
      className="rounded-lg border border-[#DCE2EC] bg-white"
    >
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-[#F7F8FA]"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
            >
              {meta.label}
            </span>
            <span className="truncate text-xs font-medium text-[#18202C]">
              {section.label}
            </span>
            {section.path && (
              <span className="truncate font-mono text-[11px] text-[#7B8798]">
                {section.path}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[11px] tabular-nums text-[#546175]">
              {section.chars.toLocaleString()} 字
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 text-[#7B8798] transition-transform duration-150 ${
                expanded ? 'rotate-180' : ''
              }`}
            />
          </div>
        </button>
      </Collapsible.Trigger>

      <Collapsible.Content className="border-t border-[#EEF1F5] bg-[#F7F8FA] px-3.5 py-2.5">
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-serif text-xs leading-relaxed text-[#18202C]">
          {section.content}
        </pre>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

export function ContextPreviewDialog({
  open,
  onOpenChange,
  preview,
  loading,
  error,
  hasDraft,
  streaming,
  onRefresh,
  onConfirmSend,
}: ContextPreviewDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay asChild>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-40 bg-[#18202C]/35"
          />
        </Dialog.Overlay>

        <Dialog.Content asChild>
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            {/* Animated outer wrapper transforms opacity/y/scale only — no box-shadow or filter */}
            <motion.div
              initial={{ opacity: 0, y: 12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={PANEL_SPRING}
              className="w-full max-w-3xl"
            >
              {/* Static shadow isolated on non-animated inner surface */}
              <div className="flex max-h-[84vh] flex-col rounded-xl border border-[#DCE2EC] bg-[#F7F8FA] shadow-xl">
                <div className="flex items-center justify-between border-b border-[#DCE2EC] bg-white px-5 py-4 rounded-t-xl">
                  <div className="flex items-center gap-2.5">
                    <Eye className="h-4 w-4 text-[#2B5CE6]" />
                    <div>
                      <div className="flex items-center gap-2">
                        <Dialog.Title className="text-sm font-semibold text-[#18202C]">
                          发送前上下文预览
                        </Dialog.Title>
                        {preview && (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              preview.mode === 'write'
                                ? 'bg-[#E6F5EF] text-[#157F5E]'
                                : 'bg-[#E8F0FE] text-[#2B5CE6]'
                            }`}
                          >
                            {preview.mode === 'write' ? '写作模式' : 'Agent 模式'}
                          </span>
                        )}
                      </div>
                      <Dialog.Description className="mt-0.5 text-xs text-[#546175]">
                        核查本次发送给模型的真实拼装上下文、命中设定卡与消息体
                      </Dialog.Description>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onRefresh}
                      disabled={loading}
                      aria-label="刷新预览"
                      className="rounded-lg border border-[#DCE2EC] bg-white p-1.5 text-[#546175] transition-colors hover:bg-[#F7F8FA] disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                      />
                    </button>
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        aria-label="关闭预览"
                        className="rounded-lg p-1.5 text-[#546175] transition-colors hover:bg-[#EEF1F5] hover:text-[#18202C]"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </Dialog.Close>
                  </div>
                </div>

                <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
                  {loading && !preview && (
                    <div className="rounded-lg border border-[#DCE2EC] bg-white px-4 py-10 text-center text-xs text-[#546175]">
                      正在拼装预览上下文…
                    </div>
                  )}

                  {error && (
                    <div className="rounded-lg border border-[#F5C2C2] bg-[#FCECEC] px-4 py-3 text-xs text-[#C23B3B]">
                      预览加载失败：{error}
                    </div>
                  )}

                  {preview && (
                    <>
                      {/* Stats & matched wiki pills */}
                      <div className="rounded-lg border border-[#DCE2EC] bg-white px-4 py-3">
                        <div className="flex flex-wrap items-center gap-4 text-xs">
                          <span className="text-[#546175]">
                            总字符数{' '}
                            <strong className="font-mono font-semibold tabular-nums text-[#18202C]">
                              {preview.totalChars.toLocaleString()}
                            </strong>
                          </span>
                          <span className="text-[#546175]">
                            估算 Token{' '}
                            <strong className="font-mono font-semibold tabular-nums text-[#2B5CE6]">
                              ~{preview.estimatedTokens.toLocaleString()}
                            </strong>
                          </span>
                          <span className="text-[#546175]">
                            拼装分段{' '}
                            <strong className="font-mono font-semibold tabular-nums text-[#18202C]">
                              {preview.sections.length}
                            </strong>
                          </span>
                        </div>

                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-[#EEF1F5] pt-2.5">
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#546175]">
                            <Library className="h-3 w-3 text-[#157F5E]" />
                            命中设定：
                          </span>
                          {preview.matchedWikiPaths.length > 0 ? (
                            preview.matchedWikiPaths.map((wikiPath) => (
                              <span
                                key={wikiPath}
                                className="rounded-full border border-[#BFE6D6] bg-[#E6F5EF] px-2.5 py-0.5 font-mono text-[11px] text-[#157F5E]"
                              >
                                {wikiPath}
                              </span>
                            ))
                          ) : (
                            <span className="text-[11px] text-[#7B8798]">
                              无命中设定卡
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Context sections */}
                      <div>
                        <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[#18202C]">
                          <FileText className="h-3.5 w-3.5 text-[#546175]" />
                          上下文拼装分段（点击展开原文）
                        </div>
                        <div className="space-y-2">
                          {preview.sections.map((section) => (
                            <SectionCard key={section.id} section={section} />
                          ))}
                        </div>
                      </div>

                      {/* Final message list */}
                      <div>
                        <div className="mb-2 text-xs font-semibold text-[#18202C]">
                          最终消息列表（{preview.messages.length} 条）
                        </div>
                        <div className="space-y-1.5 rounded-lg border border-[#DCE2EC] bg-white p-3">
                          {preview.messages.length === 0 ? (
                            <p className="text-xs text-[#7B8798]">
                              暂无对话消息（输入框为空）
                            </p>
                          ) : (
                            preview.messages.map((msg) => (
                              <div
                                key={msg.id}
                                className="border-b border-[#EEF1F5] pb-2 last:border-b-0 last:pb-0"
                              >
                                <div className="flex items-center gap-2">
                                  <span className="rounded bg-[#EEF1F5] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#2B5CE6]">
                                    {msg.role}
                                  </span>
                                  {msg.id === 'draft-preview' && (
                                    <span className="rounded bg-[#FFF5E5] px-1.5 py-0.5 text-[10px] font-medium text-[#B26A00]">
                                      待发送草稿
                                    </span>
                                  )}
                                </div>
                                <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-[#18202C]">
                                  {msg.content}
                                </p>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>

                <div className="flex items-center justify-between border-t border-[#DCE2EC] bg-white px-5 py-3 rounded-b-xl">
                  <span className="text-xs text-[#7B8798]">
                    {hasDraft
                      ? '已包含当前输入框草稿，可直接确认发送'
                      : '当前输入框为空，仅预览静态上下文'}
                  </span>

                  <div className="flex items-center gap-2">
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        className="rounded-lg border border-[#DCE2EC] bg-white px-3.5 py-1.5 text-xs font-medium text-[#546175] transition-colors hover:bg-[#F7F8FA]"
                      >
                        关闭
                      </button>
                    </Dialog.Close>
                    <button
                      type="button"
                      disabled={!hasDraft || loading || streaming}
                      onClick={onConfirmSend}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#2B5CE6] px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#214BC4] disabled:opacity-45"
                    >
                      <Send className="h-3.5 w-3.5" />
                      确认发送
                    </button>
                  </div>
                </div>
              </div>
            </motion.div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
