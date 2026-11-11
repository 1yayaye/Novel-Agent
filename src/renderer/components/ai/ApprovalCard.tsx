import React from 'react'
import { Button } from '@appica/ui-react/button'

export interface ApprovalCardProps {
  title: string
  description?: string
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void
  onCancel: () => void
  disabled?: boolean
}

export function ApprovalCard({
  title,
  description,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  disabled = false
}: ApprovalCardProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 min-w-0 max-w-full">
      <div className="min-w-0 flex-1">
        <h4
          className="text-[13px] font-semibold text-slate-800 dark:text-slate-100 break-words"
          title={title}
        >
          {title}
        </h4>
        {description && (
          <p
            className="text-[12px] text-slate-500 dark:text-slate-400 mt-0.5 break-words"
            title={description}
          >
            {description}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0 ml-auto">
        <Button
          variant="outline"
          size="sm"
          className="whitespace-nowrap"
          disabled={disabled}
          onClick={onCancel}
        >
          {cancelLabel}
        </Button>
        <Button
          variant="primary"
          size="sm"
          className="whitespace-nowrap"
          disabled={disabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  )
}
