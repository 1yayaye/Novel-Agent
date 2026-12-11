import React from 'react'
import { Send, StopCircle } from 'lucide-react'
import { Button } from '@appica/ui-react/button'

export interface PromptBarProps {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  disabled?: boolean
  placeholder?: string
  isStreaming?: boolean
  onCancel?: () => void
}

export function PromptBar({
  value,
  onChange,
  onSubmit,
  disabled = false,
  placeholder = '输入问题... (Enter 发送，Shift+Enter 换行)',
  isStreaming = false,
  onCancel
}: PromptBarProps) {
  return (
    <div className="chat-input-box relative flex items-end gap-2 p-2 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900 shadow-sm transition-all focus-within:border-[#2d6a4f] focus-within:ring-2 focus-within:ring-[#2d6a4f]/15 dark:focus-within:border-slate-500">
      <textarea
        className="chat-input-textarea appearance-none min-w-0 flex-1 w-full min-h-[44px] max-h-[40vh] resize-y border-0 bg-transparent p-1.5 text-[13px] leading-relaxed text-slate-800 dark:text-slate-100 shadow-none outline-none focus:outline-none focus:ring-0 placeholder:text-slate-400"
        placeholder={placeholder}
        value={value}
        disabled={disabled || isStreaming}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            if (!disabled && !isStreaming && value.trim()) {
              onSubmit()
            }
          }
        }}
      />
      {isStreaming ? (
        <Button
          variant="destructive"
          size="sm"
          className="h-9 px-3.5 rounded-lg shrink-0 whitespace-nowrap inline-flex items-center gap-1.5"
          onClick={onCancel}
        >
          <StopCircle size={15} />
          <span>停止生成</span>
        </Button>
      ) : (
        <Button
          variant="primary"
          size="sm"
          className="h-9 px-3.5 rounded-lg shrink-0 whitespace-nowrap inline-flex items-center gap-1.5"
          disabled={disabled || !value.trim()}
          onClick={onSubmit}
        >
          <Send size={15} />
          <span>发送</span>
        </Button>
      )}
    </div>
  )
}
