import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { ModelLogEntry, ShimDiagnostic } from '../../../shared/project.js'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription
} from '@appica/ui-react/dialog'
import { Button } from '@appica/ui-react/button'
import { ScrollArea } from '@appica/ui-react/scroll-area'
import { Terminal, Copy, Check, Trash2, RefreshCw } from 'lucide-react'

export interface ModelLogDialogProps {
  onClose: () => void
}

// 把单条模型通信记录渲染成酒馆控制台风格的终端文本块；复制全部也复用同一格式。
function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function formatDuration(ms: number | null): string {
  if (ms === null) return '-'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function safeJson(payload: unknown): string {
  try {
    return JSON.stringify(payload, null, 2)
  } catch {
    return String(payload)
  }
}

function prettyArguments(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

function formatEntry(entry: ModelLogEntry): string {
  const meta = ['POST chat', entry.model, entry.connectionName]
  if (entry.taskType) meta.push(`taskType=${entry.taskType}`)
  meta.push(`attempt ${entry.attempt}`, entry.transport)

  const lines: string[] = [
    `[${formatTime(entry.startedAt)}] ▶ ${meta.join(' · ')}`,
    'Chat Completion request:',
    safeJson(entry.requestPayload)
  ]

  if (entry.state === 'pending') {
    lines.push(entry.transport === 'stream' ? 'Streaming request in progress' : 'Request in progress')
    return lines.join('\n')
  }

  const response = entry.response
  if (!response) return lines.join('\n')

  if (response.text) {
    lines.push('Response:', response.text)
  }
  if (response.toolCalls && response.toolCalls.length > 0) {
    lines.push('Tool calls:')
    for (const call of response.toolCalls) {
      lines.push(`→ ${call.name}(${prettyArguments(call.arguments)})`)
    }
  }
  if (response.error) {
    lines.push(`failed (${response.error.code}): ${response.error.message}`)
  } else {
    const parts = [`${response.httpStatus ?? '-'}`, formatDuration(response.durationMs)]
    if (response.finishReason) parts.push(`finish_reason=${response.finishReason}`)
    if (response.usage) {
      parts.push(`prompt ${response.usage.promptTokens} / completion ${response.usage.completionTokens} / total ${response.usage.totalTokens} tokens`)
    }
    lines.push(`finished (${parts.join(' · ')})`)
  }
  return lines.join('\n')
}

// 兼容层诊断条目的单行呈现；kind 直接进终端行，与面板终端风格一致。
function formatShimEntry(entry: ShimDiagnostic): string {
  return `[${formatTime(entry.at)}] ${entry.kind}: ${entry.detail}`
}

export function ModelLogDialog({ onClose }: ModelLogDialogProps) {
  const [stream, setStream] = useState<'model' | 'shim'>('model')
  const [entries, setEntries] = useState<ModelLogEntry[]>([])
  const [shimEntries, setShimEntries] = useState<ShimDiagnostic[]>([])
  const [autoScroll, setAutoScroll] = useState(true)
  const [copied, setCopied] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const viewportRef = useRef<HTMLDivElement | null>(null)

  const upsertEntry = (entry: ModelLogEntry) => {
    setEntries((prev) => {
      const index = prev.findIndex((item) => item.id === entry.id)
      if (index === -1) {
        return [...prev, entry].sort((a, b) => a.startedAt - b.startedAt)
      }
      const next = [...prev]
      next[index] = entry
      return next
    })
  }

  // 打开时拉全量并订阅实时事件；事件只带摘要，按 id 拉取完整条目后原位更新或按时间序追加。
  // 兼容层诊断流（票据 T6）：同一面板的第二数据流，拉取失败时可触发重试。
  useEffect(() => {
    let active = true
    void window.novelAgent.diagnostics.getModelLogs().then((res) => {
      if (active) setEntries(res.entries)
    })
    void window.novelAgent.diagnostics.getShimDiagnostics().then((res) => {
      if (active) setShimEntries(res.entries)
    })
    const unsubscribeModel = window.novelAgent.diagnostics.onModelLog((summary) => {
      void window.novelAgent.diagnostics.getModelLog({ id: summary.id }).then((res) => {
        if (active && res.entry) upsertEntry(res.entry)
      })
    })
    const unsubscribeShim = window.novelAgent.diagnostics.onShimLog((entry) => {
      if (active) setShimEntries((prev) => [...prev, entry])
    })
    return () => {
      active = false
      unsubscribeModel()
      unsubscribeShim()
    }
  }, [])

  // 自动滚动：仅当开关开启时把视口拽到底部，切流或任一流追加条目都会触发。
  useEffect(() => {
    if (autoScroll && viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight
    }
  }, [entries, shimEntries, stream, autoScroll])

  const handleClear = async () => {
    await window.novelAgent.diagnostics.clearModelLogs()
    setEntries([])
  }

  const handleCopyAll = () => {
    void navigator.clipboard.writeText(entries.map(formatEntry).join('\n\n'))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleRetryScriptFetch = async () => {
    setRetrying(true)
    try {
      await window.novelAgent.tavern.retryScriptFetch()
    } finally {
      setRetrying(false)
    }
  }

  const hasFetchFailures = useMemo(
    () => shimEntries.some((entry) => entry.kind === 'script-fetch-failed'),
    [shimEntries]
  )

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        frame={false}
        closeLabel="关闭"
        className="flex flex-col w-[92vw] max-w-5xl h-[88vh] overflow-hidden bg-[#faf8f5] text-[#2c2523] border border-[#dacdbe] rounded-2xl shadow-2xl [&>[data-slot=dialog-content]]:pb-0"
      >
        <DialogHeader className="px-5 py-3.5 pe-12 border-b border-[#e5ddd3] bg-[#f7f2ea]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-3">
                <DialogTitle className="text-base font-bold text-[#2c2523] flex items-center gap-2">
                  <Terminal size={16} className="text-[#2d6a4f] shrink-0" />
                  <span>诊断日志</span>
                </DialogTitle>
                <div className="flex items-center rounded-lg border border-[#dacdbe] bg-white p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setStream('model')}
                    className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                      stream === 'model' ? 'bg-[#2d6a4f] text-white shadow-xs' : 'text-[#54473b] hover:bg-[#f7f2ea]'
                    }`}
                  >
                    模型通信（{entries.length}）
                  </button>
                  <button
                    type="button"
                    onClick={() => setStream('shim')}
                    className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                      stream === 'shim' ? 'bg-[#2d6a4f] text-white shadow-xs' : 'text-[#54473b] hover:bg-[#f7f2ea]'
                    }`}
                  >
                    兼容层诊断（{shimEntries.length}）
                  </button>
                </div>
              </div>
              <DialogDescription className="text-xs text-[#7d6b59] mt-0.5">
                {stream === 'model'
                  ? '按时间序查看每次模型请求的完整请求体与返回，本地保留最近 60 条。'
                  : '酒馆运行时兼容层的运行事件：未实现 API、远程脚本拉取失败、改写超时等；拉取失败可在此重试。'}
              </DialogDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {stream === 'model' ? (
                <>
                  <label className="flex items-center gap-1.5 text-xs text-[#54473b] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={autoScroll}
                      onChange={(e) => setAutoScroll(e.target.checked)}
                      className="h-4 w-4 accent-[#2d6a4f]"
                    />
                    <span>自动滚动</span>
                  </label>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleCopyAll}
                    disabled={entries.length === 0}
                    className="text-xs border-[#dacdbe]"
                  >
                    {copied ? <Check size={13} className="mr-1.5 text-[#2d6a4f]" /> : <Copy size={13} className="mr-1.5" />}
                    {copied ? '已复制' : '复制全部'}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleClear()}
                    disabled={entries.length === 0}
                    className="text-xs border-red-200 text-red-700 hover:bg-red-50"
                  >
                    <Trash2 size={13} className="mr-1.5" />
                    清空
                  </Button>
                </>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleRetryScriptFetch()}
                  disabled={!hasFetchFailures || retrying}
                  className="text-xs border-[#dacdbe]"
                >
                  <RefreshCw size={13} className={`mr-1.5 ${retrying ? 'animate-spin' : ''}`} />
                  重试拉取
                </Button>
              )}
            </div>
          </div>
        </DialogHeader>

        <div className="flex-1 min-h-0 p-4 overflow-hidden">
          {stream === 'model' ? (
            entries.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center gap-2 text-center">
                <Terminal size={28} className="text-[#c9bba7]" />
                <p className="text-xs font-medium text-[#54473b]">暂无记录</p>
                <p className="text-[11px] text-[#7d6b59] max-w-md leading-relaxed">
                  暂无记录；向模型发送任意任务后这里会显示完整请求与返回（本地保留最近 60 条，重启后仍可查看）。
                </p>
              </div>
            ) : (
              <ScrollArea className="h-full rounded-xl border border-[#e5ddd3] bg-[#2b2622]" viewportProps={{ ref: viewportRef }}>
                <div className="p-4 space-y-4">
                  {entries.map((entry) => (
                    <pre
                      key={entry.id}
                      className="font-mono text-xs leading-relaxed text-[#d8cfc2] whitespace-pre-wrap break-words"
                    >
                      {formatEntry(entry)}
                    </pre>
                  ))}
                </div>
              </ScrollArea>
            )
          ) : shimEntries.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center gap-2 text-center">
              <Terminal size={28} className="text-[#c9bba7]" />
              <p className="text-xs font-medium text-[#54473b]">暂无兼容层诊断</p>
              <p className="text-[11px] text-[#7d6b59] max-w-md leading-relaxed">
                启用带脚本的预设后，兼容层的未实现 API 调用、远程脚本拉取失败等事件会出现在这里。
              </p>
            </div>
          ) : (
            <ScrollArea className="h-full rounded-xl border border-[#e5ddd3] bg-[#2b2622]" viewportProps={{ ref: viewportRef }}>
              <div className="p-4 space-y-3">
                {shimEntries.map((entry, index) => (
                  <pre
                    key={`${entry.at}-${index}`}
                    className={`font-mono text-xs leading-relaxed whitespace-pre-wrap break-words ${
                      entry.kind === 'script-fetch-failed' || entry.kind === 'rewrite-timeout'
                        ? 'text-[#e8b47a]'
                        : entry.kind === 'unimplemented-api'
                        ? 'text-[#d8cfc2]'
                        : 'text-[#9a8f80]'
                    }`}
                  >
                    {formatShimEntry(entry)}
                  </pre>
                ))}
              </div>
            </ScrollArea>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
