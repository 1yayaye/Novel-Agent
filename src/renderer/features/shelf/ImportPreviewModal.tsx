import React, { useState, useRef } from 'react'
import { ArrowDown, ArrowUp, Merge, Split, X, AlertTriangle } from 'lucide-react'
import type { ImportPreviewResult, OpenProjectResult } from '../../../shared/project'
import { errorText } from '../../utils/formatters'
import { count } from '../../../shared/text-counter'
import { getChapterNumber } from '../../utils/chapter-numbering'
import { Button } from '@appica/ui-react/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@appica/ui-react/dialog'
import { Input } from '@appica/ui-react/input'
import { Textarea } from '@appica/ui-react/textarea'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@appica/ui-react/select'

type PreviewChapter = { id: string; title: string; content: string }

const ENCODING_LABELS: Record<NonNullable<ImportPreviewResult>['encoding'], string> = {
  utf8: 'UTF-8',
  utf16le: 'UTF-16 LE',
  utf16be: 'UTF-16 BE',
  gb18030: 'GB18030'
}

export function ImportPreviewModal({
  preview,
  onClose,
  onImported
}: {
  preview: NonNullable<ImportPreviewResult>
  onClose: () => void
  onImported: (opened: OpenProjectResult) => void
}) {
  const [title, setTitle] = useState(preview.suggestedTitle)
  const [chapters, setChapters] = useState<PreviewChapter[]>(() =>
    preview.chapters.map((chapter, index) => ({
      id: `chap-${index}-${Math.random().toString(36).slice(2, 9)}`,
      ...chapter
    }))
  )
  const [encoding, setEncoding] = useState(preview.encoding)
  const [confidence, setConfidence] = useState(preview.confidence)
  const [characterCount, setCharacterCount] = useState(preview.characterCount)
  const [pendingEncoding, setPendingEncoding] = useState<typeof encoding>()
  const [error, setError] = useState('')
  const [selected, setSelected] = useState(0)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const current = chapters[selected] ?? { id: 'fallback', title: '正文', content: '' }
  const currentChapterNumber = getChapterNumber(chapters, selected)

  const replace = (item: PreviewChapter) =>
    setChapters((items) => items.map((old, index) => (index === selected ? item : old)))

  const move = (direction: -1 | 1) => {
    const target = selected + direction
    if (target < 0 || target >= chapters.length) return
    setChapters((items) => {
      const next = [...items]
      ;[next[selected], next[target]] = [next[target], next[selected]]
      return next
    })
    setSelected(target)
  }

  const split = () => {
    const offset = textarea.current?.selectionStart ?? current.content.length
    if (
      offset <= 0 ||
      offset >= current.content.length ||
      (/[\uD800-\uDBFF]/.test(current.content[offset - 1]) &&
        /[\uDC00-\uDFFF]/.test(current.content[offset]))
    )
      return
    const newId = `chap-split-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    setChapters((items) => [
      ...items.slice(0, selected),
      { ...current, content: current.content.slice(0, offset) },
      { id: newId, title: '新章节', content: current.content.slice(offset) },
      ...items.slice(selected + 1)
    ])
    setSelected(selected + 1)
  }

  const merge = () => {
    const next = chapters[selected + 1]
    if (!next) return
    replace({
      ...current,
      content: `${current.content}${
        current.content.endsWith('\n') || next.content.startsWith('\n') ? '' : '\n\n'
      }${next.content}`
    })
    setChapters((items) => items.filter((_, index) => index !== selected + 1))
  }

  const changeEncoding = async () => {
    if (!pendingEncoding) return
    try {
      const reset = await window.novelAgent.project.previewImport({
        source: preview.source,
        encoding: pendingEncoding
      })
      if (reset) {
        setEncoding(reset.encoding)
        setConfidence(reset.confidence)
        setCharacterCount(reset.characterCount)
        setTitle(reset.suggestedTitle)
        setChapters(
          reset.chapters.map((ch, index) => ({
            id: `chap-${index}-${Math.random().toString(36).slice(2, 9)}`,
            ...ch
          }))
        )
        setSelected(0)
      }
      setPendingEncoding(undefined)
      setError('')
    } catch (err) {
      setError(errorText(err, '无法按所选编码解析原文'))
    }
  }

  const finish = async () => {
    try {
      const finalTitle = title.trim() || preview.suggestedTitle || '未命名作品'
      const finalChapters = chapters.map((chapter, index) => ({
        title:
          chapter.title.trim() ||
          (getChapterNumber(chapters, index) === undefined
            ? '正文'
            : `第 ${getChapterNumber(chapters, index)} 章`),
        content: chapter.content
      }))
      const imported = await window.novelAgent.project.import({
        source: preview.source,
        encoding,
        title: finalTitle,
        chapters: finalChapters
      })
      if (imported) onImported(await window.novelAgent.project.open({ path: imported.path }))
    } catch (err) {
      setError(errorText(err, '导入失败，请检查文件与保存位置'))
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        frame={false}
        closeButton={false}
        className="flex flex-col w-[min(92vw,960px)] h-[88vh] overflow-hidden"
        aria-label="导入小说原文预览"
      >
        {/* Header */}
        <DialogHeader className="flex-row flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-[#e5ddd3] bg-[#faf8f5] shrink-0">
          <div className="min-w-0">
            <DialogTitle className="text-lg font-bold text-[#2c2523] font-serif">导入预览</DialogTitle>
            <DialogDescription className="text-xs text-[#7d6b59]">
              确认章节划分与正文排版无误后创建本地工程。
            </DialogDescription>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="flex items-center gap-2 text-xs text-[#7d6b59]">
              <span className="shrink-0 whitespace-nowrap">文件编码:</span>
              <Select
                value={pendingEncoding ?? encoding}
                items={ENCODING_LABELS}
                onValueChange={(val) => setPendingEncoding(val as typeof encoding)}
                size="sm"
              >
                <SelectTrigger className="w-28 h-7 text-xs bg-[#efe6da] shrink-0">
                  <SelectValue placeholder="选择编码" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="utf8">UTF-8</SelectItem>
                  <SelectItem value="utf16le">UTF-16 LE</SelectItem>
                  <SelectItem value="utf16be">UTF-16 BE</SelectItem>
                  <SelectItem value="gb18030">GB18030</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onClose}
              className="p-1.5 text-[#7d6b59] hover:bg-[#efe6da] rounded-lg transition-colors shrink-0"
              aria-label="关闭预览"
            >
              <X size={18} />
            </Button>
          </div>
        </DialogHeader>

        {pendingEncoding && (
          <div className="px-6 py-2 bg-amber-50 border-b border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 shrink-0">
            <span className="flex items-center gap-1.5 min-w-0">
              <AlertTriangle size={14} className="shrink-0" />
              <span>切换编码将根据新编码重新解析源文件，重置当前的章节调整。</span>
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <Button size="sm" variant="ghost" onClick={() => setPendingEncoding(undefined)}>
                取消
              </Button>
              <Button size="sm" onClick={() => void changeEncoding()}>
                重新解析
              </Button>
            </div>
          </div>
        )}

        {/* Project Meta info */}
        <div className="px-6 py-3 border-b border-[#e5ddd3] bg-[#f5efe6]/50 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 flex-1 min-w-[220px] max-w-md">
            <span className="text-xs font-medium text-[#7d6b59] shrink-0 whitespace-nowrap">作品名称:</span>
            <Input
              inputSize="sm"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-label="作品名称"
              placeholder="请输入小说作品名称"
              className="flex-1 min-w-0 h-8 bg-[#faf8f5] border border-[#dacdbe] rounded-lg px-3 py-1 text-xs text-[#2c2523] focus:outline-none focus:ring-2 focus:ring-[#2d6a4f]/30"
            />
          </div>
          <div className="flex items-center gap-2 text-xs text-[#7d6b59] min-w-0 max-w-full">
            <span className="font-mono text-[11px] max-w-xs truncate min-w-0" title={preview.source}>
              原文：{preview.source}
            </span>
            {confidence === 'low' && (
              <span className="text-amber-600 font-medium bg-amber-100 px-2 py-0.5 rounded-full text-[10px] shrink-0 whitespace-nowrap">
                编码置信度低
              </span>
            )}
          </div>
        </div>

        {/* Body Split View */}
        <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
          {/* Chapter list */}
          <div className="w-64 lg:w-72 shrink-0 min-h-0 min-w-0 border-r border-[#e5ddd3] flex flex-col bg-[#faf8f5]">
            <div className="p-3 border-b border-[#e5ddd3] text-xs font-semibold text-[#7d6b59] flex items-center justify-between shrink-0">
              <span>识别章节 ({chapters.length})</span>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
              {chapters.map((chapter, index) => {
                const chapterNumber = getChapterNumber(chapters, index)
                const titlePlaceholder = chapterNumber === undefined ? '前置内容' : `第 ${chapterNumber} 章`
                const isCurrent = index === selected
                return (
                  <div
                    key={chapter.id}
                    onClick={() => setSelected(index)}
                    className={`flex items-center gap-2 px-2.5 py-1.5 rounded-xl text-xs cursor-pointer transition-colors ${
                      isCurrent
                        ? 'bg-[#2d6a4f] text-white'
                        : 'hover:bg-[#efe6da] text-[#2c2523]'
                    }`}
                  >
                    <span className="text-[10px] opacity-70 w-5 text-center font-mono shrink-0">
                      {chapterNumber ?? ''}
                    </span>
                    <Input
                      inputSize="sm"
                      value={chapter.title}
                      placeholder={titlePlaceholder}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) =>
                        setChapters((items) =>
                          items.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, title: e.target.value } : item
                          )
                        )
                      }
                      className={`h-7 flex-1 min-w-0 bg-transparent border-none px-1.5 py-0 text-xs shadow-none focus-visible:ring-1 focus-visible:bg-white focus-visible:text-[#2c2523] ${
                        isCurrent ? 'text-white placeholder:text-white/60' : 'text-[#2c2523] placeholder:text-[#baa997]'
                      }`}
                    />
                  </div>
                )
              })}
            </div>
          </div>

          {/* Chapter preview and editing */}
          <div className="flex-1 flex flex-col min-h-0 min-w-0 bg-white">
            <div className="px-4 py-2.5 border-b border-[#e5ddd3] flex flex-wrap items-center justify-between gap-2 bg-[#faf8f5] shrink-0">
              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                <span className="text-xs font-semibold text-[#2c2523] truncate min-w-0">
                  {current.title ||
                    (currentChapterNumber === undefined ? '前置内容' : `第 ${currentChapterNumber} 章`)}
                </span>
                <span className="text-[11px] text-[#7d6b59] bg-[#efe6da] px-2 py-0.5 rounded-full shrink-0 whitespace-nowrap">
                  {count(current.content).toLocaleString()} 字
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1 shrink-0">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => move(-1)}
                  disabled={selected === 0}
                  title="上移章节"
                  className="h-7 px-2 shrink-0 whitespace-nowrap"
                >
                  <ArrowUp size={14} />
                  <span className="text-[11px]">上移</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => move(1)}
                  disabled={selected === chapters.length - 1}
                  title="下移章节"
                  className="h-7 px-2 shrink-0 whitespace-nowrap"
                >
                  <ArrowDown size={14} />
                  <span className="text-[11px]">下移</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={split}
                  title="在当前光标处拆分章节"
                  className="h-7 px-2 shrink-0 whitespace-nowrap"
                >
                  <Split size={14} />
                  <span className="text-[11px]">光标处分章</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={merge}
                  disabled={selected >= chapters.length - 1}
                  title="与下一章合并"
                  className="h-7 px-2 shrink-0 whitespace-nowrap"
                >
                  <Merge size={14} />
                  <span className="text-[11px]">合并下一章</span>
                </Button>
              </div>
            </div>

            <Textarea
              ref={textarea}
              value={current.content}
              onChange={(e) => replace({ ...current, content: e.target.value })}
              className="flex-1 min-h-0 border-0 rounded-none p-6 text-sm leading-relaxed text-[#2c2523] resize-none outline-none focus-visible:ring-0 focus-visible:bg-transparent font-serif bg-transparent overflow-y-auto"
              placeholder="章节正文内容..."
            />
          </div>
        </div>

        {/* Footer */}
        <DialogFooter className="flex-row sm:justify-between flex-wrap items-center gap-3 px-6 py-4 border-t border-[#e5ddd3] bg-[#faf8f5] shrink-0">
          <div className="text-xs text-[#7d6b59] min-w-0">
            {error ? (
              <span className="text-red-600 break-words">{error}</span>
            ) : (
              <span>全书共 {characterCount.toLocaleString()} 字，已解析 {chapters.length} 章节</span>
            )}
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <Button variant="secondary" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button size="sm" onClick={() => void finish()} aria-label="确认导入">
              确认导入并开始写作
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
