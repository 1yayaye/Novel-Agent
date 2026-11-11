import React from 'react'
import { CheckCircle2, Eye, Loader2, Pause, Play, RotateCw, StopCircle, XCircle } from 'lucide-react'
import { Button } from '@appica/ui-react/button'

export interface TaskItem {
  id: string
  title: string
  state: string
  progress?: number
  stage?: string
  message?: string
  onCancel?: () => void
  onPause?: () => void
  onResume?: () => void
  onRetry?: () => void
  onViewDetails?: () => void
}

export function normalizeProgressPercent(progress: number): number {
  if (!Number.isFinite(progress)) return 0
  const pct = progress > 0 && progress <= 1 ? progress * 100 : progress
  return Math.min(100, Math.max(0, Math.round(pct)))
}

export function TaskRows({ items }: { items: TaskItem[] }) {
  const getBadge = (state: string) => {
    switch (state) {
      case 'completed':
      case 'done':
        return (
          <span className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
            <CheckCircle2 size={11} />
            <span>已完成</span>
          </span>
        )
      case 'running':
        return (
          <span className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
            <Loader2 size={11} className="animate-spin" />
            <span>执行中</span>
          </span>
        )
      case 'queued':
        return (
          <span className="inline-flex items-center shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            排队中
          </span>
        )
      case 'failed':
      case 'cancelled':
        return (
          <span className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-medium bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
            <XCircle size={11} />
            <span>{state === 'cancelled' ? '已取消' : '失败'}</span>
          </span>
        )
      case 'interrupted':
        return (
          <span className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-medium bg-orange-50 text-orange-700 dark:bg-orange-950/50 dark:text-orange-300">
            <XCircle size={11} />
            <span>已中断</span>
          </span>
        )
      default:
        return (
          <span className="inline-flex items-center shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {state}
          </span>
        )
    }
  }

  return (
    <div className="flex flex-col gap-2.5 w-full min-w-0">
      {items.map((item) => {
        const progressPercent =
          item.progress !== undefined ? normalizeProgressPercent(item.progress) : undefined
        return (
          <div
            key={item.id}
            className="p-3.5 border border-[#e5ddd3] dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl space-y-2 shadow-sm min-w-0"
          >
            <div className="flex items-center justify-between gap-2 min-w-0">
              <span
                className={`min-w-0 flex-1 text-xs font-bold text-[#2c2523] dark:text-slate-100 truncate font-serif ${item.onViewDetails ? 'cursor-pointer hover:text-[#2d6a4f]' : ''}`}
                onClick={item.onViewDetails}
                title={item.onViewDetails ? '点击查看成果与步骤' : item.title}
              >
                {item.title}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                {getBadge(item.state)}
                {item.onViewDetails && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={item.onViewDetails}
                    className="p-1 text-[#2d6a4f] hover:bg-[#e8f3ee] rounded transition-colors h-6 px-1.5 text-[11px] font-medium flex items-center gap-1 w-auto shrink-0 whitespace-nowrap"
                    title="查看任务详情与成果"
                    aria-label="查看任务详情与成果"
                  >
                    <Eye size={12} />
                    <span>成果</span>
                  </Button>
                )}
                {item.state === 'running' && item.onCancel && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={item.onCancel}
                    className="p-1 text-red-500 hover:text-red-700 hover:bg-red-50 rounded transition-colors h-6 w-6 shrink-0"
                    title="取消正在执行的任务"
                    aria-label="取消任务"
                  >
                    <StopCircle size={13} />
                  </Button>
                )}
                {(item.state === 'running' || item.state === 'queued') && item.onPause && (
                  <Button variant="ghost" size="icon-sm" onClick={item.onPause} className="p-1 text-[#7d6b59] hover:bg-[#f5efe6] rounded transition-colors h-6 w-6 shrink-0" title="暂停任务" aria-label="暂停任务">
                    <Pause size={13} />
                  </Button>
                )}
                {item.state === 'interrupted' && item.onResume && (
                  <Button variant="ghost" size="icon-sm" onClick={item.onResume} className="p-1 text-[#2d6a4f] hover:bg-emerald-50 rounded transition-colors h-6 w-6 shrink-0" title="恢复任务" aria-label="恢复任务">
                    <Play size={13} />
                  </Button>
                )}
                {item.state === 'failed' && item.onRetry && (
                  <Button variant="ghost" size="icon-sm" onClick={item.onRetry} className="p-1 text-[#b45309] hover:bg-orange-50 rounded transition-colors h-6 w-6 shrink-0" title="重试失败步骤" aria-label="重试失败步骤">
                    <RotateCw size={13} />
                  </Button>
                )}
              </div>
            </div>

            {item.state === 'running' && progressPercent !== undefined && (
              <div className="space-y-1 min-w-0">
                <div className="w-full bg-[#efe6da] dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
                  <div
                    className="bg-[#2d6a4f] h-full rounded-full transition-all duration-300"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 min-w-0 text-[10px] text-[#7d6b59] dark:text-slate-400">
                  <span className="min-w-0 truncate">{item.stage || '正在处理中...'}</span>
                  <span className="shrink-0 whitespace-nowrap tabular-nums">{progressPercent}%</span>
                </div>
              </div>
            )}

            {item.message && (
              <p className="text-[11px] text-[#7d6b59] dark:text-slate-400 leading-relaxed bg-[#f5efe6] dark:bg-slate-800/60 p-2 rounded-lg break-words whitespace-pre-wrap">
                {item.message}
              </p>
            )}
          </div>
        )
      })}
    </div>
  )
}
