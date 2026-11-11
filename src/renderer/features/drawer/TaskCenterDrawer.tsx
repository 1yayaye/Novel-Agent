import React, { useEffect, useState } from 'react'
import { ListOrdered, Trash2 } from 'lucide-react'
import { Button } from '@appica/ui-react/button'
import type { TaskSummary } from '../../../shared/project'
import { TaskRows } from '../../components/ai/TaskRows'
import { useTaskStore } from '../../stores/useTaskStore'
import { useProjectStore } from '../../stores/useProjectStore'
import { useWorkbenchStore } from '../../stores/useWorkbenchStore'
import { taskTypeLabel } from '../../utils/constants'

export function TaskCenterDrawer() {
  const { project } = useProjectStore()
  const { openDialog } = useWorkbenchStore()
  const { tasks, setTasks, updateTask, clearCompleted } = useTaskStore()
  const canTaskControls = Boolean(project?.capabilities?.taskControls)
  const [isEmptyStateRevealed, setIsEmptyStateRevealed] = useState(false)

  useEffect(() => {
    if (tasks.length > 0) {
      setIsEmptyStateRevealed(false)
      return
    }
    const frame = window.requestAnimationFrame(() => setIsEmptyStateRevealed(true))
    return () => window.cancelAnimationFrame(frame)
  }, [tasks.length])

  useEffect(() => {
    if (!project) return
    let active = true
    window.novelAgent.task
      .list({ sessionId: project.sessionId })
      .then((list: TaskSummary[]) => {
        if (active && Array.isArray(list)) {
          const existingById = new Map(
            useTaskStore.getState().tasks.map((item) => [item.id, item])
          )
          setTasks(
            list.map((t) => {
              const existing = existingById.get(t.id)
              return {
                id: t.id,
                type: t.type || 'task',
                title: existing?.title || taskTypeLabel[t.type] || t.type || '后台任务',
                progress: t.state === 'completed' ? 1 : (existing?.progress ?? 0),
                status: t.state || 'running',
                stage: existing?.stage || '',
                message: t.errorMessage || '',
                createdAt: t.createdAt || Date.now()
              }
            })
          )
        }
      })
      .catch(() => {})

    return () => {
      active = false
    }
  }, [project?.sessionId, setTasks])

  const handleCancelTask = async (taskId: string) => {
    if (!project) return
    try {
      await window.novelAgent.analysis?.cancel?.({
        sessionId: project.sessionId,
        taskId
      })
      updateTask(taskId, { status: 'cancelled' })
    } catch {}
  }

  const handlePauseTask = async (taskId: string) => {
    if (!project) return
    try {
      await window.novelAgent.analysis.pause({ sessionId: project.sessionId, taskId })
      updateTask(taskId, { status: 'interrupted', message: '' })
    } catch {}
  }

  const handleResumeTask = async (taskId: string) => {
    if (!project) return
    try {
      await window.novelAgent.analysis.resume({ sessionId: project.sessionId, taskId })
      updateTask(taskId, { status: 'queued', message: '' })
    } catch {}
  }

  const handleRetryTask = async (taskId: string) => {
    if (!project) return
    try {
      await window.novelAgent.task.retry({ sessionId: project.sessionId, taskId })
      updateTask(taskId, { status: 'queued', message: '' })
    } catch {}
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full space-y-4">
      <div className="flex items-center justify-between gap-2 shrink-0 min-w-0">
        <span className="text-xs font-semibold text-[#7d6b59] truncate min-w-0">
          当前任务队列 ({tasks.length})
        </span>
        {tasks.some((t) => t.status !== 'running') && (
          <Button
            size="sm"
            variant="ghost"
            onClick={clearCompleted}
            className="h-7 px-2 text-xs text-[#7d6b59] gap-1 shrink-0 whitespace-nowrap"
          >
            <Trash2 size={12} />
            <span>清理已结束</span>
          </Button>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-1">
        {tasks.length === 0 ? (
          <div className={`py-16 text-center text-xs text-[#baa997] space-y-1 skeleton-reveal task-empty-state ${isEmptyStateRevealed ? 'is-revealed' : ''}`}>
            <div className="skeleton-reveal-skeleton" aria-hidden="true" />
            <div className="skeleton-reveal-content">
              <ListOrdered size={24} className="mx-auto mb-2 opacity-50" />
              <div>暂无后台运行任务</div>
              <div className="text-[11px] text-[#baa997]/80">AI 创作或全文分析进行时会在此处实时显示进度</div>
            </div>
          </div>
        ) : (
          <TaskRows
            items={tasks.map((task) => ({
              id: task.id,
              title: task.title,
              state: task.status,
              progress: task.progress,
              stage: task.stage,
              message: task.message,
              onCancel: () => void handleCancelTask(task.id),
              onPause: canTaskControls ? () => void handlePauseTask(task.id) : undefined,
              onResume: canTaskControls ? () => void handleResumeTask(task.id) : undefined,
              onRetry: canTaskControls ? () => void handleRetryTask(task.id) : undefined,
              onViewDetails: task.type === 'book_summary' ? () => openDialog('book_summary', { taskId: task.id }) : undefined
            }))}
          />
        )}
      </div>
    </div>
  )
}
