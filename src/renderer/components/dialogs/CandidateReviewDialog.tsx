import { useState, useEffect, useCallback, useRef } from 'react'
import { AlertCircle, AlertTriangle, Check, Clock, Compass, FileText, History, MessageSquare, Pencil, RotateCcw, RotateCw, Save, Square, X } from 'lucide-react'
import { CandidateApplyResult, CandidateDetail, CandidateHunk, CandidateSummary, ChapterHeader, CandidateState } from '../../../shared/project'
import { IconButton } from '../common/IconButton'
import { errorText, formatDate } from '../../utils/formatters'
import { useEditorStore } from '../../stores/useEditorStore'
import { taskTypeLabel } from '../../utils/constants'
import { Dialog, DialogContent } from '@appica/ui-react/dialog'
import { Button } from '@appica/ui-react/button'
import { Textarea } from '@appica/ui-react/textarea'
import { StreamingText } from '../ai/StreamingText'
import { ApprovalCard } from '../ai/ApprovalCard'
import { useStreamThrottle } from '../../hooks/useStreamThrottle'
import {
  clearScrollSyncLock,
  computeProportionalScroll,
  createScrollSyncState,
  renderDeleteHunkPreview,
  syncPanelScroll
} from '../../utils/diffScrollSync'

export function CandidateReviewDialog({
  sessionId,
  chapters,
  initialCandidateId,
  isReadOnly,
  onClose,
  onApplied
}: {
  sessionId: string
  chapters: ChapterHeader[]
  initialCandidateId?: string
  isReadOnly: boolean
  onClose: () => void
  onApplied: (appliedResult: CandidateApplyResult) => void
}) {
  const [candidates, setCandidates] = useState<CandidateSummary[]>([])
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(initialCandidateId || null)
  const [candidateDetail, setCandidateDetail] = useState<CandidateDetail | null>(null)
  const [editingText, setEditingText] = useState('')
  const [isEditingDraft, setIsEditingDraft] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  const streaming = useStreamThrottle('')
  const [loading, setLoading] = useState(false)
  const [actionLoading, setActionLoading] = useState(false)
  const [error, setError] = useState('')

  const leftPanelRef = useRef<HTMLDivElement | null>(null)
  const rightPanelRef = useRef<HTMLDivElement | null>(null)
  const isSyncingScrollRef = useRef(false)
  const scrollSyncStateRef = useRef(createScrollSyncState())

  useEffect(() => {
    return () => clearScrollSyncLock(scrollSyncStateRef.current, isSyncingScrollRef)
  }, [])

  const handleLeftScroll = useCallback(() => {
    const left = leftPanelRef.current
    const right = rightPanelRef.current
    if (!left || !right) return

    syncPanelScroll({
      side: 'left',
      source: left,
      target: right,
      state: scrollSyncStateRef.current,
      isSyncingFlag: isSyncingScrollRef
    })
  }, [])

  const handleRightScroll = useCallback(() => {
    const left = leftPanelRef.current
    const right = rightPanelRef.current
    if (!left || !right) return

    syncPanelScroll({
      side: 'right',
      source: right,
      target: left,
      state: scrollSyncStateRef.current,
      isSyncingFlag: isSyncingScrollRef
    })
  }, [])

  const loadCandidates = useCallback(async () => {
    setLoading(true)
    try {
      const list = await window.novelAgent.candidate.list({ sessionId })
      setCandidates(list)
      if (list.length > 0 && !selectedCandidateId) {
        setSelectedCandidateId(list[0].id)
      }
    } catch (err) {
      setError(errorText(err, '加载候选列表失败'))
    } finally {
      setLoading(false)
    }
  }, [sessionId, selectedCandidateId])

  const loadCandidateDetail = useCallback(async (candidateId: string) => {
    try {
      const detail = await window.novelAgent.candidate.get({ sessionId, candidateId })
      setCandidateDetail(detail)
      setEditingText(detail.editedContent ?? detail.hunks.map((hunk) => hunk.candidateContent).join(''))
      if (detail.state === 'streaming') {
        setIsStreaming(true)
        streaming.update(detail.rawOutput)
      } else {
        setIsStreaming(false)
      }
    } catch (err) {
      setError(errorText(err, '获取候选详情失败'))
    }
  }, [sessionId])

  useEffect(() => {
    void loadCandidates()
  }, [loadCandidates])

  useEffect(() => {
    if (selectedCandidateId) {
      void loadCandidateDetail(selectedCandidateId)
    }
  }, [selectedCandidateId, loadCandidateDetail])

  // Streaming real-time updates
  useEffect(() => {
    const unsubDelta = window.novelAgent.candidate.onDelta?.((event) => {
      if (selectedCandidateId === event.candidateId || !selectedCandidateId) {
        if (!selectedCandidateId) setSelectedCandidateId(event.candidateId)
        setIsStreaming(true)
        streaming.update(event.fullText)
      }
    })
    const unsubDone = window.novelAgent.candidate.onDone?.((event) => {
      void loadCandidates()
      if (selectedCandidateId === event.candidateId || !selectedCandidateId) {
        streaming.flush()
        setIsStreaming(false)
        if (event.candidate) {
          setCandidateDetail(event.candidate)
          setEditingText(event.candidate.editedContent ?? event.candidate.hunks.map((hunk) => hunk.candidateContent).join(''))
        } else {
          void loadCandidateDetail(event.candidateId)
        }
      }
    })
    return () => {
      unsubDelta?.()
      unsubDone?.()
    }
  }, [selectedCandidateId, loadCandidates, loadCandidateDetail, streaming])

  const handleToggleHunk = async (hunk: CandidateHunk) => {
    if (!candidateDetail || isReadOnly || candidateDetail.state !== 'ready') return
    try {
      const updated = await window.novelAgent.candidate.stageHunk({
        sessionId,
        candidateId: candidateDetail.id,
        hunkPosition: hunk.position,
        selected: !hunk.selected,
        expectedVersion: candidateDetail.version
      })
      setCandidateDetail(updated)
    } catch (err) {
      setError(errorText(err, '切换差异块失败'))
    }
  }

  const handleUpdateText = async () => {
    if (!candidateDetail || isReadOnly) return
    setActionLoading(true)
    try {
      const updated = await window.novelAgent.candidate.updateText({
        sessionId,
        candidateId: candidateDetail.id,
        editedContent: editingText,
        expectedVersion: candidateDetail.version
      })
      setCandidateDetail(updated)
      setIsEditingDraft(false)
      void loadCandidates()
    } catch (err) {
      setError(errorText(err, '重算差异失败'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleRetain = async () => {
    if (!candidateDetail) return
    setActionLoading(true)
    try {
      const updated = await window.novelAgent.candidate.retain({
        sessionId,
        candidateId: candidateDetail.id,
        expectedVersion: candidateDetail.version
      })
      setCandidateDetail(updated)
      void loadCandidates()
    } catch (err) {
      setError(errorText(err, '保留草稿失败'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleReject = async () => {
    if (!candidateDetail) return
    setActionLoading(true)
    try {
      const updated = await window.novelAgent.candidate.reject({
        sessionId,
        candidateId: candidateDetail.id,
        expectedVersion: candidateDetail.version
      })
      setCandidateDetail(updated)
      void loadCandidates()
    } catch (err) {
      setError(errorText(err, '放弃候选失败'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleApply = async () => {
    if (!candidateDetail || isReadOnly) return
    const editor = useEditorStore.getState()
    if (editor.activeChapter?.id === candidateDetail.chapterId && editor.saveState !== 'saved') {
      setError('目标章节仍有未保存的编辑，请先保存正文，再重新生成并审阅候选。')
      return
    }
    const targetChap = chapters.find((c) => c.id === candidateDetail.chapterId)
    if (!targetChap) {
      setError('目标章节不存在')
      return
    }
    setActionLoading(true)
    try {
      const res = await window.novelAgent.candidate.apply({
        sessionId,
        candidateId: candidateDetail.id,
        expectedCandidateVersion: candidateDetail.version,
        expectedChapterVersion: targetChap.version
      })
      onApplied(res)
      onClose()
    } catch (err) {
      setError(errorText(err, '写回正文失败'))
      if (selectedCandidateId) void loadCandidateDetail(selectedCandidateId)
    } finally {
      setActionLoading(false)
    }
  }

  const handleCancelStreaming = async () => {
    if (!candidateDetail?.taskId) return
    try {
      await window.novelAgent.creation.cancel({
        sessionId,
        taskId: candidateDetail.taskId
      })
    } catch (err) {
      setError(errorText(err, '中止生成失败'))
    }
  }

  const targetChap = chapters.find((c) => c.id === candidateDetail?.chapterId)
  const isStale = candidateDetail?.state === 'stale' || (Boolean(targetChap) && targetChap?.version !== candidateDetail?.chapterVersion)

  const hunkStats = candidateDetail?.hunks
    ? {
        total: candidateDetail.hunks.filter((h) => h.hunkType !== 'equal').length,
        selected: candidateDetail.hunks.filter((h) => h.hunkType !== 'equal' && h.selected).length
      }
    : { total: 0, selected: 0 }

  // Keep computeProportionalScroll referenced for proportional diff scroll alignment
  void computeProportionalScroll

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        frame={false}
        className="candidate-dialog flex flex-col w-[90vw] max-w-[90vw] h-[90vh]"
        aria-label="差异审阅与写回"
        closeButton={false}
      >
        <header className="dialog-header px-6 pt-5 pb-3 border-b border-[#e5ddd3]">
          <div>
            <h2>差异审阅</h2>
            <p>
              逐块选择原文或 AI 候选文本，支持作者直接编辑与两级中文差异重算，单事务原子写回并创建永久快照
            </p>
          </div>
          <IconButton label="关闭" onClick={onClose}><X size={18} /></IconButton>
        </header>

        {/* Status Warning Bar */}
        {isStale && (
          <div className="shrink-0" style={{ background: '#fff7ed', borderBottom: '1px solid #fed7aa', color: '#c2410c', padding: '8px 16px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 500 }}>
            <AlertTriangle size={16} className="shrink-0" />
            <span>候选已过期：目标章节正文在生成后已被修改，禁止写回正文。请重新生成或比对。</span>
          </div>
        )}
        {candidateDetail?.state === 'failed' && (
          <div className="shrink-0" style={{ background: '#fef2f2', borderBottom: '1px solid #fecaca', color: '#991b1b', padding: '8px 16px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <AlertCircle size={16} className="shrink-0" />
            <span>生成失败：网络或协议异常，已保留已生成的文本内容（只读不可写回）。</span>
          </div>
        )}
        {candidateDetail?.state === 'cancelled' && (
          <div className="shrink-0" style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569', padding: '8px 16px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <Clock size={16} className="shrink-0" />
            <span>生成已中止：点击下方「保留草稿」可恢复并进入审阅写回流程。</span>
          </div>
        )}

        {error && <div className="dialog-error px-6"><p className="inline-error">{error}</p></div>}

        <div className="candidate-review-body">
          {/* Left History Sidebar */}
          <aside className="candidate-history-sidebar">
            <div style={{ padding: '10px 12px', borderBottom: '1px solid #e5e7eb', fontSize: 11, fontWeight: 'bold', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              候选版本列表 ({candidates.length})
            </div>
            <div className="candidate-history-list">
              {candidates.length === 0 ? (
                <p className="empty-hint" style={{ padding: 12 }}>暂无候选版本</p>
              ) : (
                candidates.map((c) => (
                  <button
                    type="button"
                    key={c.id}
                    className={`candidate-card ${c.id === selectedCandidateId ? 'active' : ''}`}
                    onClick={() => setSelectedCandidateId(c.id)}
                  >
                    <div className="candidate-card-header min-w-0">
                      <span className="text-xs font-semibold min-w-0 truncate text-[#2c2523]">
                        {c.taskType ? taskTypeLabel[c.taskType] || c.taskType : '正文候选'}
                      </span>
                      <span className={`candidate-badge ${c.state}`}>{c.state}</span>
                    </div>
                    <span className="block w-full min-w-0 truncate text-[11px] text-[#64748b]">
                      {c.previewExcerpt || '无正文'}
                    </span>
                    <span className="text-[10px] text-[#94a3b8]">
                      {formatDate(c.createdAt)} · v{c.version}
                    </span>
                  </button>
                ))
              )}
            </div>
          </aside>

          {/* Main Diff & Review Area */}
          <main className="candidate-split-view">
            {isStreaming ? (
              <div className="flex flex-1 min-h-0 flex-col p-5 overflow-hidden">
                <div className="streaming-banner flex-wrap">
                  <div className="flex items-center gap-2 min-w-0">
                    <RotateCw className="spin shrink-0" size={15} />
                    <span>AI 正在流式打字生成中... (已接收 {streaming.value.length} 字)</span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-auto px-2 py-1 text-xs text-[#b91c1c] shrink-0"
                    onClick={() => void handleCancelStreaming()}
                  >
                    <Square size={13} />中止生成
                  </Button>
                </div>
                <div className="streaming-typing-area mt-3">
                  <StreamingText text={streaming.value} />
                </div>
              </div>
            ) : !candidateDetail ? (
              <div className="empty-copy text-center py-28">
                <p>请选择一个候选版本查看差异</p>
              </div>
            ) : isEditingDraft ? (
              <div className="flex flex-1 min-h-0 flex-col p-5 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5 shrink-0">
                  <span className="text-[13px] font-semibold text-[#1f2937]">
                    编辑 AI 候选草稿（编辑后将重新计算两级差异，清除旧勾选）:
                  </span>
                  <div className="flex gap-2 shrink-0">
                    <Button type="button" size="sm" variant="ghost" onClick={() => setIsEditingDraft(false)}>取消</Button>
                    <Button type="button" size="sm" disabled={actionLoading || !editingText.trim()} onClick={() => void handleUpdateText()}>
                      <Check size={14} />重算差异
                    </Button>
                  </div>
                </div>
                <Textarea
                  value={editingText}
                  onChange={(e) => setEditingText(e.target.value)}
                  className="flex-1 min-h-0 w-full resize-none rounded border border-[#cbd5e1] p-3.5 font-serif text-[15px] leading-[1.8]"
                />
              </div>
            ) : (
              <>
                {/* Hunk stats & Edit action bar */}
                <div className="hunk-controls-bar">
                  <span>
                    差异块：共 <strong>{hunkStats.total}</strong> 处，已采纳 <strong>{hunkStats.selected}</strong> 处
                  </span>
                  <span className="text-[#94a3b8]">|</span>
                  <span className="text-[#64748b] text-[11px]">
                    提示：点击右侧候选差异块可切换采纳/恢复原文
                  </span>
                  <div className="ml-auto flex gap-2 shrink-0">
                    {candidateDetail.state === 'ready' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-auto px-2 py-1 text-xs"
                        onClick={() => setIsEditingDraft(true)}
                      >
                        <Pencil size={13} />编辑草稿
                      </Button>
                    )}
                  </div>
                </div>

                {/* Split Headers */}
                <div className="split-header">
                  <div className="split-col-header">
                    <span className="shrink-0 whitespace-nowrap">原文 (ORIGINAL TEXT)</span>
                    <span className="min-w-0 truncate font-normal text-[#94a3b8]">
                      {targetChap?.title || '目标章节'} (第 {candidateDetail.chapterVersion} 版)
                    </span>
                  </div>
                  <div className="split-col-header">
                    <span className="shrink-0 whitespace-nowrap">AI 候选 (AI CANDIDATE)</span>
                    <span className="min-w-0 truncate font-normal text-[#94a3b8]">
                      {candidateDetail.taskType ? taskTypeLabel[candidateDetail.taskType] : '生成内容'}
                    </span>
                  </div>
                </div>

                {/* Split Content Panels */}
                <div className="split-panels-container flex-1 min-h-0">
                  {/* Left: Original with red highlights */}
                  <div className="split-panel min-h-0 whitespace-pre-wrap break-words" ref={leftPanelRef} onScroll={handleLeftScroll}>
                    {candidateDetail.hunks.length === 0 ? (
                      <span>{candidateDetail.originalContent || '(原文为空)'}</span>
                    ) : (
                      candidateDetail.hunks.map((h) => {
                        if (h.hunkType === 'equal') {
                          return <span key={h.position}>{h.originalContent}</span>
                        }
                        if (h.hunkType === 'delete' || h.hunkType === 'replace') {
                          return (
                            <span
                              key={h.position}
                              className={`${h.selected ? 'diff-remove' : 'diff-unselected'} whitespace-pre-wrap break-words`}
                              title="原文内容"
                            >
                              {h.originalContent}
                            </span>
                          )
                        }
                        return null
                      })
                    )}
                  </div>

                  {/* Right: AI Candidate with green highlights and interactive toggling */}
                  <div className="split-panel min-h-0 whitespace-pre-wrap break-words" ref={rightPanelRef} onScroll={handleRightScroll}>
                    {candidateDetail.hunks.length === 0 ? (
                      <span>{candidateDetail.editedContent ?? '尚未形成可供审阅的正文差异。'}</span>
                    ) : (
                      candidateDetail.hunks.map((h) => {
                        if (h.hunkType === 'equal') {
                          return <span key={h.position}>{h.candidateContent}</span>
                        }
                        if (h.hunkType === 'insert' || h.hunkType === 'replace') {
                          return (
                            <span
                              key={h.position}
                              className={`hunk-interactive-item ${h.selected ? 'diff-add' : 'diff-unselected'} whitespace-pre-wrap break-words`}
                              onClick={() => void handleToggleHunk(h)}
                              title={h.selected ? '已采纳候选 (点击切回原文)' : '已保留原文 (点击采纳候选)'}
                            >
                              {h.selected ? h.candidateContent : h.originalContent}
                            </span>
                          )
                        }
                        if (h.hunkType === 'delete') {
                          const preview = renderDeleteHunkPreview(h)
                          return (
                            <span
                              key={h.position}
                              className={`${preview?.className || `hunk-interactive-item diff-remove ${h.selected ? 'diff-deleted-placeholder' : ''}`} max-w-full whitespace-pre-wrap break-words`}
                              onClick={() => void handleToggleHunk(h)}
                              title={h.selected ? '已删除该段 (点击恢复原文)' : '已保留原文 (点击执行删除)'}
                            >
                              {preview?.isBadge ? (
                                <span className="diff-deleted-badge max-w-full break-words">
                                  <RotateCcw size={11} className="inline mr-1 shrink-0 align-middle" />
                                  {preview.text || '[已删除段落 - 点击恢复]'}
                                </span>
                              ) : (
                                preview?.text || h.originalContent
                              )}
                            </span>
                          )
                        }
                        return null
                      })
                    )}
                  </div>
                </div>

                {/* Derived Cards: Commentary, Summary, Plot Options */}
                {(Boolean(candidateDetail.comment) || Boolean(candidateDetail.summary) || (Boolean(candidateDetail.plotOptions) && candidateDetail.plotOptions!.length > 0)) && (
                  <div className="candidate-derived-cards shrink-0 max-h-[28vh] overflow-y-auto border-t border-[#e5ddd3] p-4 bg-[#fdfbf7] flex flex-col gap-3">
                    {candidateDetail.comment && (
                      <div className="p-3.5 rounded-lg border border-[#f3d9da] bg-[#fff5f5] text-[#4a3b32]">
                        <div className="flex items-center gap-2 mb-1.5 font-semibold text-xs text-[#b91c1c]">
                          <MessageSquare size={14} />
                          <span>创作留言 / 批注</span>
                        </div>
                        <div className="text-xs whitespace-pre-wrap leading-relaxed text-[#5c3a21]">
                          {candidateDetail.comment}
                        </div>
                      </div>
                    )}

                    {candidateDetail.summary && (
                      <div className="p-3.5 rounded-lg border border-[#e2e8f0] bg-[#f8fafc] text-slate-700">
                        <div className="flex items-center gap-2 mb-1.5 font-semibold text-xs text-sky-600">
                          <FileText size={14} />
                          <span>剧情小结</span>
                        </div>
                        <div className="text-xs whitespace-pre-wrap leading-relaxed text-[#475569]">
                          {candidateDetail.summary}
                        </div>
                      </div>
                    )}

                    {candidateDetail.plotOptions && candidateDetail.plotOptions.length > 0 && (
                      <div className="p-3.5 rounded-lg border border-[#e5ddd3] bg-white text-slate-700">
                        <div className="flex items-center gap-2 mb-2 font-semibold text-xs text-violet-600">
                          <Compass size={14} />
                          <span>后续走向选项</span>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          {candidateDetail.plotOptions.map((opt, idx) => (
                            <div
                              key={idx}
                              className="text-xs px-2.5 py-1.5 rounded bg-[#f8f6f0] border border-[#eee7dc] text-[#443831] flex items-start gap-2"
                            >
                              <span className="font-mono text-[#a89984] text-[11px] select-none">{idx + 1}.</span>
                              <span className="leading-relaxed">{opt}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </main>
        </div>

        {/* Bottom Actions Footer */}
        <footer className="dialog-footer mt-0 px-6 py-3 flex-wrap justify-between gap-3 shrink-0">
          <div className="flex items-center gap-1.5 min-w-0 text-xs text-[#64748b]">
            <History size={15} className="shrink-0" />
            <span>写回正文前将自动在快照历史中创建永久快照</span>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2.5 shrink-0 max-w-full ml-auto">
            {candidateDetail?.state === 'cancelled' && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-xs text-[#2563eb]"
                disabled={actionLoading}
                onClick={() => void handleRetain()}
              >
                <Check size={14} />保留草稿为待审阅
              </Button>
            )}
            {candidateDetail?.state === 'ready' && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-xs"
                disabled={actionLoading}
                onClick={() => void handleReject()}
              >
                <X size={14} />放弃更改
              </Button>
            )}
            <div className="shrink-0 max-w-full">
              <ApprovalCard
                title="写回正文"
                confirmLabel={actionLoading ? '写回中...' : '写回正文'}
                cancelLabel="关闭"
                onConfirm={() => void handleApply()}
                onCancel={onClose}
                disabled={
                  isReadOnly ||
                  actionLoading ||
                  candidateDetail?.state !== 'ready' ||
                  isStale
                }
              />
            </div>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
