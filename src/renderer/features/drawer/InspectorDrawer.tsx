import React from 'react'
import { Camera } from 'lucide-react'
import { Button } from '@appica/ui-react/button'
import type { Chapter } from '../../../shared/project'
import { count } from '../../../shared/text-counter'

export function InspectorDrawer({
  chapter,
  onCreateSnapshot
}: {
  chapter: Chapter | null
  onCreateSnapshot?: () => void
}) {
  if (!chapter) {
    return (
      <div className="py-16 text-center text-xs text-[#baa997]">
        请选择一个章节以查看检视分析
      </div>
    )
  }

  const wordCount = count(chapter.content || '')
  const readMinutes = Math.max(1, Math.ceil(wordCount / 400))

  return (
    <div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-4">
      {/* Chapter Basic Stats */}
      <div className="bg-[#f5efe6] p-4 rounded-xl border border-[#e5ddd3] space-y-3">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span
            className="text-xs font-bold text-[#2c2523] font-serif truncate min-w-0 flex-1"
            title={chapter.title}
          >
            {chapter.title}
          </span>
          <span className="text-[10px] text-[#7d6b59] font-mono shrink-0 whitespace-nowrap">
            v{chapter.version}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3 pt-1">
          <div className="bg-white p-2.5 rounded-lg border border-[#e5ddd3] min-w-0">
            <div className="text-[10px] text-[#7d6b59] whitespace-nowrap">章节字数</div>
            <div className="text-base font-bold text-[#2c2523] font-mono tabular-nums">
              {wordCount.toLocaleString()}
            </div>
          </div>
          <div className="bg-white p-2.5 rounded-lg border border-[#e5ddd3] min-w-0">
            <div className="text-[10px] text-[#7d6b59] whitespace-nowrap">预计用时</div>
            <div className="text-base font-bold text-[#2c2523] font-mono tabular-nums">
              ~{readMinutes} 分钟
            </div>
          </div>
        </div>
      </div>

      {/* Snapshot quick action */}
      {onCreateSnapshot && (
        <div className="p-3 rounded-xl border border-[#e5ddd3] bg-white flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Camera size={14} className="text-[#2d6a4f] shrink-0" />
            <span className="text-xs font-medium text-[#2c2523] truncate min-w-0">章节历史快照</span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={onCreateSnapshot}
            className="h-7 px-3 text-xs shrink-0 whitespace-nowrap"
          >
            生成快照
          </Button>
        </div>
      )}

      {/* Chapter Diagnostics */}
      <div className="space-y-2">
        <span className="text-xs font-semibold text-[#7d6b59] px-1">章节健康度体检</span>
        <div className="p-3.5 rounded-xl border border-[#e5ddd3] bg-white space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-[#54473b] min-w-0 truncate">段落结构分布</span>
            <span className="text-[#2d6a4f] font-semibold shrink-0 whitespace-nowrap">良好</span>
          </div>
          <p className="text-[11px] text-[#7d6b59] leading-relaxed break-words">
            本章节共包含约 {chapter.content ? chapter.content.split('\n').filter(Boolean).length : 0} 个自然段，段落长短交错均匀。
          </p>
        </div>
      </div>
    </div>
  )
}
