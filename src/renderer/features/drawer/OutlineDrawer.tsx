import React, { useEffect, useState } from 'react'
import { Compass, ChevronRight } from 'lucide-react'
import type { BookSynopsis } from '../../../shared/project'
import { useProjectStore } from '../../stores/useProjectStore'

export function OutlineDrawer({
  onSelectChapter
}: {
  onSelectChapter?: (id: string) => void
}) {
  const { project, chapters, selectedChapterId } = useProjectStore()
  const [synopsis, setSynopsis] = useState<string>('')
  const [isLoading, setIsLoading] = useState(false)

  useEffect(() => {
    if (!project) {
      setSynopsis('')
      setIsLoading(false)
      return
    }
    let active = true
    setIsLoading(true)
    window.novelAgent.synopsis
      .get({ sessionId: project.sessionId })
      .then((res: BookSynopsis | null) => {
        if (active) {
          setSynopsis(res?.summary ?? '')
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setIsLoading(false)
      })

    return () => {
      active = false
    }
  }, [project?.sessionId])

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full space-y-4">
      {/* Novel Synopsis Card */}
      <div className="bg-[#f5efe6] p-4 rounded-xl border border-[#e5ddd3] space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span className="text-xs font-semibold text-[#2c2523] flex items-center gap-1.5 shrink-0 whitespace-nowrap">
            <Compass size={15} className="text-[#2d6a4f] shrink-0" />
            <span>全书核心梗概</span>
          </span>
          <span
            className="text-[11px] text-[#7d6b59] truncate min-w-0"
            title={project?.metadata.title}
          >
            {project?.metadata.title}
          </span>
        </div>
        <p className="text-xs text-[#54473b] leading-relaxed whitespace-pre-wrap break-words max-h-36 overflow-y-auto">
          {synopsis ||
            (isLoading
              ? '正在加载全书核心梗概...'
              : '尚未生成全书大纲梗概。可通过主菜单的“大纲与故事脉络”一键提炼。')}
        </p>
      </div>

      {/* Chapter Outlines Tree */}
      <div className="space-y-2 flex-1 min-h-0 overflow-y-auto pr-1">
        <div className="text-xs font-semibold text-[#7d6b59] px-1">
          章节脉络列表 ({chapters.length})
        </div>

        {chapters.map((chapter, index) => {
          const isSelected = chapter.id === selectedChapterId
          const displayTitle = chapter.title || `第 ${index + 1} 章`
          return (
            <button
              key={chapter.id}
              type="button"
              onClick={() => onSelectChapter?.(chapter.id)}
              className={`w-full text-left p-3 rounded-xl border cursor-pointer transition-all hover:border-[#dacdbe] ${
                isSelected ? 'bg-[#efe6da] border-[#2d6a4f]' : 'bg-white border-[#e5ddd3]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span className="text-[11px] font-mono text-[#877d74] w-5 shrink-0 text-center tabular-nums">
                    {index + 1}
                  </span>
                  <span
                    className="text-xs font-medium text-[#2c2523] truncate min-w-0"
                    title={displayTitle}
                  >
                    {displayTitle}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap text-[#877d74]">
                  {chapter.characterCount ? (
                    <span className="text-[10px] font-mono tabular-nums">
                      {chapter.characterCount}字
                    </span>
                  ) : null}
                  <ChevronRight size={13} />
                </div>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}
