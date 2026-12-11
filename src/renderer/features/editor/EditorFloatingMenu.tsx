import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Sparkles, Wand2, Scissors, X } from 'lucide-react'
import { Button } from '@appica/ui-react/button'
import type { SelectionInfo } from '../../types/editor'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

// Clears TopBar (44px) + EditorHeader (~52px) + 8px gap when no container rect is available.
const FALLBACK_TOP_CLEARANCE = 104
const VIEWPORT_PADDING = 10
const MENU_GAP = 8

export interface EditorFloatingMenuProps {
  selection: SelectionInfo | null
  containerRef?: React.RefObject<HTMLElement | null>
  onPolish?: (selectedText: string) => void
  onExpand?: (selectedText: string) => void
  onSummarize?: (selectedText: string) => void
  onWrapQuotes?: (type: 'double' | 'single' | 'angle') => void
  onClose?: () => void
}

export function EditorFloatingMenu({
  selection,
  containerRef,
  onPolish,
  onExpand,
  onSummarize,
  onWrapQuotes,
  onClose
}: EditorFloatingMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuSize, setMenuSize] = useState({ width: 280, height: 40 })

  useIsomorphicLayoutEffect(() => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      setMenuSize((prev) =>
        Math.abs(prev.width - rect.width) > 0.5 || Math.abs(prev.height - rect.height) > 0.5
          ? { width: rect.width, height: rect.height }
          : prev
      )
    }
  }, [
    selection?.text,
    Boolean(onPolish),
    Boolean(onExpand),
    Boolean(onSummarize),
    Boolean(onWrapQuotes),
    Boolean(onClose)
  ])

  if (!selection || !selection.text.trim() || !selection.rect) {
    return null
  }

  const viewportWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
  const viewportHeight = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 768
  const containerRect = containerRef?.current?.getBoundingClientRect()
  const hasContainerBounds = Boolean(containerRect && containerRect.width > 0 && containerRect.height > 0)

  const minTop = hasContainerBounds ? containerRect!.top + MENU_GAP : FALLBACK_TOP_CLEARANCE
  const maxBottom = hasContainerBounds
    ? Math.min(viewportHeight - VIEWPORT_PADDING, containerRect!.bottom - MENU_GAP)
    : viewportHeight - VIEWPORT_PADDING
  const minLeft = hasContainerBounds ? Math.max(VIEWPORT_PADDING, containerRect!.left + MENU_GAP) : VIEWPORT_PADDING
  const maxRight = hasContainerBounds
    ? Math.min(viewportWidth - VIEWPORT_PADDING, containerRect!.right - MENU_GAP)
    : viewportWidth - VIEWPORT_PADDING

  const aboveTop = selection.rect.top - menuSize.height - MENU_GAP
  const maxAllowedTop = Math.max(minTop, maxBottom - menuSize.height)
  const top =
    aboveTop >= minTop
      ? Math.min(maxAllowedTop, aboveTop)
      : Math.min(maxAllowedTop, Math.max(minTop, selection.rect.bottom + MENU_GAP))

  const maxAllowedLeft = Math.max(minLeft, maxRight - menuSize.width)
  const left = Math.max(minLeft, Math.min(maxAllowedLeft, selection.rect.left))

  return (
    <div
      ref={menuRef}
      onMouseDown={(e) => e.preventDefault()}
      style={{ top: `${top}px`, left: `${left}px` }}
      className="fixed z-50 flex flex-wrap max-w-[calc(100vw-20px)] items-center gap-1 p-1 bg-[#faf8f5]/95 backdrop-blur-md border border-[#e5ddd3] shadow-lg rounded-xl select-none animate-in fade-in zoom-in-95 duration-150"
    >
      {onPolish && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onPolish(selection.text)}
          className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#2d6a4f] hover:bg-[#e8f3ee] rounded-lg transition-colors h-auto"
          title="润色修辞与文学造句"
        >
          <Sparkles size={13} />
          <span>润色</span>
        </Button>
      )}

      {onExpand && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onExpand(selection.text)}
          className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#b45309] hover:bg-[#fef3c7] rounded-lg transition-colors h-auto"
          title="细节扩写与氛围渲染"
        >
          <Wand2 size={13} />
          <span>扩写</span>
        </Button>
      )}

      {onSummarize && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onSummarize(selection.text)}
          className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#54473b] hover:bg-[#efe6da] rounded-lg transition-colors h-auto"
          title="精简冗余字词"
        >
          <Scissors size={13} />
          <span>精简</span>
        </Button>
      )}

      {onWrapQuotes && (
        <>
          <div className="h-4 w-px bg-[#e5ddd3] mx-0.5" />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onWrapQuotes('double')}
            className="px-2 py-1 text-xs text-[#54473b] hover:bg-[#efe6da] rounded-lg transition-colors font-serif font-bold h-auto"
            title="添加双引号 “ ”"
          >
            “”
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onWrapQuotes('angle')}
            className="px-2 py-1 text-xs text-[#54473b] hover:bg-[#efe6da] rounded-lg transition-colors font-serif font-bold h-auto"
            title="添加书名号 《 》"
          >
            《》
          </Button>
        </>
      )}

      {onClose && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          className="p-1 text-[#baa997] hover:text-[#54473b] hover:bg-[#efe6da] rounded-lg transition-colors"
          title="关闭"
          aria-label="关闭"
        >
          <X size={12} />
        </Button>
      )}
    </div>
  )
}
