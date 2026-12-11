import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Collapsible from '@radix-ui/react-collapsible';
import { motion } from 'motion/react';
import {
  Activity,
  AlertCircle,
  ChevronDown,
  Clock,
  RefreshCw,
  Wrench,
  X,
} from 'lucide-react';
import type { AuditEntry } from '@novel-agent/protocol';

export interface AuditDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entries: AuditEntry[];
  loading: boolean;
  onRefresh: () => Promise<void>;
}

const DRAWER_SPRING = {
  type: 'spring' as const,
  stiffness: 400,
  damping: 36,
  mass: 0.85,
};

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

function AuditEntryCard({ entry }: { entry: AuditEntry }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <Collapsible.Root
      open={expanded}
      onOpenChange={setExpanded}
      className="rounded-lg border border-[#DCE2EC] bg-white"
    >
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[#F7F8FA]"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-[#EEF1F5] px-1.5 py-0.5 font-mono text-[11px] text-[#18202C]">
                {entry.provider}
              </span>
              <span className="truncate font-mono text-xs font-medium text-[#18202C]">
                {entry.model}
              </span>
              {entry.error && (
                <span className="inline-flex items-center gap-1 rounded bg-[#FCECEC] px-1.5 py-0.5 text-[11px] font-medium text-[#C23B3B]">
                  <AlertCircle className="h-3 w-3" />
                  异常
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-[11px] tabular-nums text-[#546175]">
              <span>{formatTime(entry.timestamp)}</span>
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3 w-3" />
                {Math.round(entry.latencyMs)} ms
              </span>
              {entry.usage && (
                <span>
                  Token {entry.usage.promptTokens} / {entry.usage.completionTokens} (总 {entry.usage.totalTokens})
                </span>
              )}
              {entry.toolCalls.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[#2B5CE6]">
                  <Wrench className="h-3 w-3" />
                  {entry.toolCalls.length} 次工具调用
                </span>
              )}
            </div>
          </div>

          <ChevronDown
            className={`mt-1 h-4 w-4 shrink-0 text-[#546175] transition-transform duration-150 ${
              expanded ? 'rotate-180' : ''
            }`}
          />
        </button>
      </Collapsible.Trigger>

      <Collapsible.Content className="border-t border-[#DCE2EC] bg-[#F7F8FA] px-4 py-3 text-xs">
        {entry.error && (
          <div className="mb-3 rounded border border-[#F5C2C2] bg-[#FCECEC] p-2.5 text-[#C23B3B]">
            <div className="font-medium">错误信息</div>
            <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px]">
              {entry.error}
            </pre>
          </div>
        )}

        <div className="space-y-3">
          <div>
            <div className="mb-1 font-medium text-[#18202C]">
              请求上下文（{entry.requestMessages.length} 条消息）
            </div>
            <div className="max-h-48 space-y-1.5 overflow-y-auto rounded border border-[#DCE2EC] bg-white p-2.5">
              {entry.requestMessages.map((msg) => (
                <div key={msg.id} className="border-b border-[#EEF1F5] pb-1.5 last:border-b-0 last:pb-0">
                  <span className="font-mono text-[11px] font-semibold text-[#2B5CE6]">
                    {msg.role}
                  </span>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[#18202C]">
                    {msg.content}
                  </p>
                </div>
              ))}
            </div>
          </div>

          {entry.toolCalls.length > 0 && (
            <div>
              <div className="mb-1 font-medium text-[#18202C]">工具调用明细</div>
              <div className="space-y-1.5">
                {entry.toolCalls.map((call) => (
                  <div
                    key={call.toolCallId}
                    className="rounded border border-[#DCE2EC] bg-white p-2.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[11px] font-semibold text-[#18202C]">
                        {call.toolName}
                      </span>
                      {call.isError && (
                        <span className="text-[11px] text-[#C23B3B]">执行报错</span>
                      )}
                    </div>
                    <pre className="mt-1 max-h-28 overflow-auto rounded bg-[#F7F8FA] p-1.5 font-mono text-[11px] text-[#546175]">
                      {JSON.stringify(call.args, null, 2)}
                    </pre>
                    {call.result !== undefined && (
                      <pre className="mt-1 max-h-28 overflow-auto rounded bg-[#EEF1F5] p-1.5 font-mono text-[11px] text-[#18202C]">
                        {typeof call.result === 'string'
                          ? call.result
                          : JSON.stringify(call.result, null, 2)}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

export function AuditDrawer({
  open,
  onOpenChange,
  entries,
  loading,
  onRefresh,
}: AuditDrawerProps) {
  useEffect(() => {
    if (open) {
      void onRefresh();
    }
  }, [open, onRefresh]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay asChild>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-40 bg-[#18202C]/25"
          />
        </Dialog.Overlay>

        <Dialog.Content asChild>
          <div className="fixed inset-y-0 right-0 z-50 flex max-w-full pl-10">
            {/* Animated wrapper only animates x + opacity */}
            <motion.div
              initial={{ opacity: 0, x: 36 }}
              animate={{ opacity: 1, x: 0 }}
              transition={DRAWER_SPRING}
              className="h-full w-screen max-w-xl"
            >
              {/* Static shadow isolated on non-animated inner surface */}
              <div className="flex h-full flex-col border-l border-[#DCE2EC] bg-[#F7F8FA] shadow-2xl">
                <div className="flex items-center justify-between border-b border-[#DCE2EC] bg-white px-5 py-4">
                  <div className="flex items-center gap-2.5">
                    <Activity className="h-4 w-4 text-[#2B5CE6]" />
                    <div>
                      <Dialog.Title className="text-sm font-semibold text-[#18202C]">
                        请求审计记录
                      </Dialog.Title>
                      <Dialog.Description className="text-xs text-[#546175]">
                        查看发送给模型的真实上下文、工具调用、Token 用量与耗时
                      </Dialog.Description>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void onRefresh()}
                      disabled={loading}
                      aria-label="刷新审计记录"
                      className="rounded-lg border border-[#DCE2EC] bg-white p-1.5 text-[#546175] transition-colors hover:bg-[#F7F8FA] disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                      />
                    </button>
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        aria-label="关闭审计面板"
                        className="rounded-lg p-1.5 text-[#546175] transition-colors hover:bg-[#EEF1F5] hover:text-[#18202C]"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </Dialog.Close>
                  </div>
                </div>

                <div className="flex-1 space-y-2.5 overflow-y-auto p-4">
                  {entries.length === 0 ? (
                    <div className="flex h-48 flex-col items-center justify-center rounded-lg border border-dashed border-[#C5CEDC] bg-white text-center">
                      <p className="text-sm font-medium text-[#18202C]">暂无审计记录</p>
                      <p className="mt-1 text-xs text-[#546175]">
                        向 Agent 发送对话后，每次模型调用都会实时出现在这里。
                      </p>
                    </div>
                  ) : (
                    entries.map((entry) => (
                      <AuditEntryCard key={entry.id} entry={entry} />
                    ))
                  )}
                </div>
              </div>
            </motion.div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
