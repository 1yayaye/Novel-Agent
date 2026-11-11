import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Compass,
  FileEdit,
  GitCompare,
  Layers,
  MessageSquare,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  StopCircle,
  Trash2,
  User,
  X
} from 'lucide-react'
import type {
  Chapter,
  ChapterHeader,
  ChapterOutline,
  ChatMessage,
  ChatMessageCitation,
  ChatSession,
  ChatSummary,
  ChatWorkflowStage,
  ChatWorkflowType,
  TaskType
} from '../../../shared/project'
import { toChapterHeader } from '../../../shared/project'
import { IconButton } from '../common/IconButton'
import { errorText, formatDate } from '../../utils/formatters'
import { getChapterNumber } from '../../utils/chapter-numbering'
import { Dialog, DialogContent } from '@appica/ui-react/dialog'
import { Button } from '@appica/ui-react/button'
import { Input } from '@appica/ui-react/input'
import { Textarea } from '@appica/ui-react/textarea'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@appica/ui-react/select'
import { StreamingText } from '../ai/StreamingText'
import { ThinkingState } from '../ai/ThinkingState'
import { PromptBar } from '../ai/PromptBar'
import { useStreamThrottle } from '../../hooks/useStreamThrottle'
import { useToast } from '../common/Toast'
import { isNearBottom, decideScrollBehavior, type ScrollActionType } from '../../utils/chatScroll'

const NEW_CHAPTER_OPTION = '__new_chapter__'

export function ChatWorkbenchDialog({
  sessionId,
  chapters = [],
  activeChapterId,
  isReadOnly,
  tourMode = false,
  onClose,
  onNavigateChapter,
  onInspectContext,
  onOpenOutlineEditor,
  onOpenCandidateReview,
  onOpenContextPreview,
  onChapterCreated,
  initialPrompt,
  initialTaskType,
  initialStage,
  initialWorkflowType,
  initialOutlineId,
  initialOutlineVersion
}: {
  sessionId: string
  chapters?: ChapterHeader[]
  activeChapterId?: string
  isReadOnly: boolean
  tourMode?: boolean
  onClose: () => void
  onNavigateChapter?: (chapterId: string, startOffset?: number, length?: number) => void
  initialPrompt?: string
  initialTaskType?: TaskType
  initialStage?: ChatWorkflowStage
  initialWorkflowType?: ChatWorkflowType
  initialOutlineId?: string
  initialOutlineVersion?: number
  onInspectContext?: (contextPackageId: string) => void
  onOpenOutlineEditor?: (chapterId?: string) => void
  onOpenCandidateReview?: (candidateId?: string) => void
  onOpenContextPreview?: (
    taskType?: TaskType,
    chapterId?: string,
    stage?: ChatWorkflowStage,
    outlineId?: string,
    outlineVersion?: number,
    chatSessionId?: string
  ) => void
  onChapterCreated?: (chapter: Chapter) => void
}) {
  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [summary, setSummary] = useState<ChatSummary | null>(null)
  const [inputContent, setInputContent] = useState(initialPrompt || '')

  useEffect(() => {
    if (initialPrompt) {
      setInputContent(initialPrompt)
    }
  }, [initialPrompt])
  const [loadingSessions, setLoadingSessions] = useState(true)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [actionLoading, setActionLoading] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  const streaming = useStreamThrottle('')
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null)
  const [isEditingSummary, setIsEditingSummary] = useState(false)
  const [summaryDraft, setSummaryDraft] = useState('')
  const [isCreatingSession, setIsCreatingSession] = useState(false)
  const [newSessionTitle, setNewSessionTitle] = useState('')
  const [newSessionWorkflowType, setNewSessionWorkflowType] = useState<ChatWorkflowType>('creation_workflow')
  const [newSessionChapterId, setNewSessionChapterId] = useState<string>(activeChapterId || chapters[0]?.id || '')
  const [isCreatingNewChapter, setIsCreatingNewChapter] = useState(chapters.length === 0)
  const [newChapterTitleDraft, setNewChapterTitleDraft] = useState(chapters.length === 0 ? '第一章' : '')
  const [localChapters, setLocalChapters] = useState<ChapterHeader[]>(chapters)
  const [hasCustomSessionTitle, setHasCustomSessionTitle] = useState(false)
  const [latestChapterOutline, setLatestChapterOutline] = useState<ChapterOutline | null>(null)
  const [showSummaryBox, setShowSummaryBox] = useState(true)
  const [error, setError] = useState('')
  const { showToast } = useToast()
  const messagesEndRef = useRef<HTMLDivElement | null>(null)
  const messagesContainerRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)

  const checkIsNearBottom = useCallback(() => {
    return isNearBottom(messagesContainerRef.current)
  }, [])

  const handleScroll = useCallback(() => {
    isNearBottomRef.current = checkIsNearBottom()
  }, [checkIsNearBottom])

  const triggerScroll = useCallback((action: ScrollActionType) => {
    const decision = decideScrollBehavior(action, isNearBottomRef.current)
    if (decision.shouldScroll) {
      const container = messagesContainerRef.current
      if (container) {
        container.scrollTo({ top: container.scrollHeight, behavior: decision.behavior })
      } else {
        messagesEndRef.current?.scrollIntoView({ behavior: decision.behavior })
      }
    }
  }, [])

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true)
    setError('')
    try {
      const list = await window.novelAgent.chat.list({ sessionId })
      setSessions(list)
      if (list.length > 0) {
        setSelectedSessionId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0].id))
      } else {
        setSelectedSessionId(null)
      }
    } catch (err) {
      setError(errorText(err, '加载问答会话失败'))
    } finally {
      setLoadingSessions(false)
    }
  }, [sessionId])

  const loadSessionDetails = useCallback(async (chatSessionId: string, options?: { preserveScroll?: boolean }) => {
    const preserveScroll = options?.preserveScroll ?? false
    if (!preserveScroll) {
      setLoadingMessages(true)
    }
    try {
      const [msgList, sum] = await Promise.all([
        window.novelAgent.chat.listMessages({ sessionId, chatSessionId }),
        window.novelAgent.chat.getSummary({ sessionId, chatSessionId })
      ])
      setMessages(msgList)
      setSummary(sum)
      if (sum) {
        setSummaryDraft(sum.content)
      }
      if (!preserveScroll) {
        isNearBottomRef.current = true
        window.setTimeout(() => triggerScroll('session_switch'), 0)
      } else if (isNearBottomRef.current) {
        window.setTimeout(() => triggerScroll('stream_delta'), 0)
      }
    } catch (err) {
      setError(errorText(err, '加载消息记录失败'))
    } finally {
      if (!preserveScroll) {
        setLoadingMessages(false)
      }
    }
  }, [sessionId, triggerScroll])

  useEffect(() => {
    void loadSessions()
  }, [loadSessions])

  useEffect(() => {
    if (selectedSessionId) {
      void loadSessionDetails(selectedSessionId)
    } else {
      setMessages([])
      setSummary(null)
    }
  }, [selectedSessionId, loadSessionDetails])

  useEffect(() => {
    if (isStreaming || streaming.value) {
      triggerScroll('stream_delta')
    }
  }, [streaming.value, isStreaming, triggerScroll])

  useEffect(() => {
    const unsubDelta = window.novelAgent.chat.onDelta?.((event) => {
      if (selectedSessionId === event.chatSessionId) {
        setIsStreaming(true)
        setStreamingMessageId(event.messageId)
        streaming.update(event.fullText)
      }
    })

    const unsubDone = window.novelAgent.chat.onDone?.((event) => {
      if (selectedSessionId === event.chatSessionId) {
        streaming.flush()
        setIsStreaming(false)
        setStreamingMessageId(null)
        void loadSessionDetails(selectedSessionId, { preserveScroll: true })
      }
    })

    return () => {
      unsubDelta?.()
      unsubDone?.()
    }
  }, [selectedSessionId, loadSessionDetails, streaming])

  // Load latest chapter outline when viewing a creation workflow session
  const loadOutlineForSession = useCallback(async (chapId: string) => {
    try {
      const outline = await window.novelAgent.outline.getLatestChapterOutline({ sessionId, chapterId: chapId })
      setLatestChapterOutline(outline)
    } catch {
      setLatestChapterOutline(null)
    }
  }, [sessionId])

  useEffect(() => {
    const currentSession = sessions.find((s) => s.id === selectedSessionId)
    if (currentSession?.workflowType === 'creation_workflow' && currentSession.targetChapterId) {
      void loadOutlineForSession(currentSession.targetChapterId)
    } else {
      setLatestChapterOutline(null)
    }
  }, [selectedSessionId, sessions, loadOutlineForSession])

  const lastChapterNumber = localChapters.length > 0 ? getChapterNumber(localChapters, localChapters.length - 1) : undefined
  const defaultNewChapterTitle = lastChapterNumber === undefined ? '第一章' : `第 ${lastChapterNumber + 1} 章`

  const enterNewChapterMode = () => {
    setIsCreatingNewChapter(true)
    setNewSessionChapterId('')
    setNewChapterTitleDraft(defaultNewChapterTitle)
    if (!hasCustomSessionTitle) setNewSessionTitle(`创作：${defaultNewChapterTitle}`)
  }

  const handleCreateSession = async () => {
    if (actionLoading) return
    setActionLoading(true)
    setError('')
    try {
      let targetChapId = newSessionChapterId
      let targetChapterTitle = localChapters.find((c) => c.id === targetChapId)?.title

      if (newSessionWorkflowType === 'creation_workflow' && isCreatingNewChapter) {
        const finalChapTitle = newChapterTitleDraft.trim() || defaultNewChapterTitle
        const createdChapter = await window.novelAgent.chapter.create({
          sessionId,
          title: finalChapTitle,
          content: ''
        })
        targetChapId = createdChapter.id
        targetChapterTitle = createdChapter.title
        setLocalChapters((prev) => [...prev, toChapterHeader(createdChapter)])
        setNewSessionChapterId(createdChapter.id)
        setIsCreatingNewChapter(false)
        onChapterCreated?.(createdChapter)
      }

      if (newSessionWorkflowType === 'creation_workflow' && !targetChapId) {
        throw new Error('请选择目标章节')
      }

      const title = newSessionTitle.trim() || (
        newSessionWorkflowType === 'creation_workflow'
          ? `创作：${targetChapterTitle || newChapterTitleDraft.trim() || defaultNewChapterTitle}`
          : '普通问答'
      )
      const created = await window.novelAgent.chat.create({
        sessionId,
        title,
        workflowType: newSessionWorkflowType,
        targetChapterId: newSessionWorkflowType === 'creation_workflow' ? targetChapId : undefined,
        stage: newSessionWorkflowType === 'creation_workflow' ? 'direction' : undefined
      })
      setIsCreatingSession(false)
      setIsCreatingNewChapter(false)
      setNewSessionTitle('')
      setNewChapterTitleDraft('')
      setHasCustomSessionTitle(false)
      await loadSessions()
      setSelectedSessionId(created.id)
    } catch (err) {
      setError(errorText(err, '创建会话失败'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleUpdateStage = async (
    nextStage: ChatWorkflowStage,
    outlineId?: string,
    outlineVersion?: number
  ) => {
    if (!selectedSessionId || isReadOnly) return
    const currentSession = sessions.find((s) => s.id === selectedSessionId)
    if (!currentSession) return

    setActionLoading(true)
    setError('')
    try {
      const updated = await window.novelAgent.chat.updateStage({
        sessionId,
        chatSessionId: selectedSessionId,
        stage: nextStage,
        targetChapterId: currentSession.targetChapterId || undefined,
        outlineId: outlineId !== undefined ? outlineId : (currentSession.outlineId || undefined),
        outlineVersion: outlineVersion !== undefined ? outlineVersion : (currentSession.outlineVersion || undefined),
        expectedVersion: currentSession.version
      })
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)))
      if (updated.targetChapterId) {
        await loadOutlineForSession(updated.targetChapterId)
      }
    } catch (err) {
      setError(errorText(err, '切换阶段失败'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleDeleteSession = async (chatSessionId: string, expectedVersion: number) => {
    try {
      await window.novelAgent.chat.delete({ sessionId, chatSessionId, expectedVersion })
      await loadSessions()
    } catch (err) {
      setError(errorText(err, '删除会话失败'))
    }
  }

  const handleConfirmOutlineAndEnterContent = async () => {
    if (actionLoading || isStreaming || isReadOnly) return
    if (!latestChapterOutline || latestChapterOutline.state === 'stale') {
      showToast('请先打开「编辑大纲」，保存并确认本章大纲。', 'warning')
      return
    }
    setActionLoading(true)
    setError('')
    try {
      const confirmed = latestChapterOutline.state === 'draft'
        ? await window.novelAgent.outline.confirmChapterOutline({ sessionId, outlineId: latestChapterOutline.id, expectedVersion: latestChapterOutline.version })
        : latestChapterOutline
      await handleUpdateStage('content', confirmed.id, confirmed.version)
    } catch (err) {
      setError(errorText(err, '确认章大纲失败，请重新打开大纲检查最新版本'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleSaveOutlineDraft = async (message: ChatMessage) => {
    const currentSession = sessions.find((session) => session.id === selectedSessionId)
    if (actionLoading || isStreaming || isReadOnly || currentSession?.stage !== 'chapter_outline' || !currentSession.targetChapterId || message.role !== 'assistant' || message.state !== 'completed' || !message.contextPackageId) return
    setActionLoading(true)
    setError('')
    try {
      const sourceContext = await window.novelAgent.context.get({ sessionId, contextPackageId: message.contextPackageId })
      if (sourceContext.stage !== 'chapter_outline' || sourceContext.workflowType !== 'creation_workflow' || sourceContext.target?.chapterId !== currentSession.targetChapterId) {
        setError('这条回复不是当前目标章节的章大纲，请在章大纲阶段生成本章规划后保存。')
        return
      }
      const existingDraft = latestChapterOutline?.chapterId === currentSession.targetChapterId && latestChapterOutline.state === 'draft' ? latestChapterOutline : null
      const saved = await window.novelAgent.outline.saveChapterOutline({ sessionId, chapterId: currentSession.targetChapterId, content: message.content, state: 'draft', outlineId: existingDraft?.id, expectedVersion: existingDraft?.version })
      setLatestChapterOutline(saved)
      showToast('章大纲已保存为草稿。请编辑检查后，由作者确认并进入正文阶段。', 'success')
    } catch (err) {
      setError(errorText(err, '保存章大纲草稿失败，请检查最新版本后重试'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleSendMessage = async () => {
    const text = inputContent.trim()
    if (!text || !selectedSessionId || isStreaming || isReadOnly) return

    setInputContent('')
    setIsStreaming(true)
    streaming.flush()
    isNearBottomRef.current = true
    triggerScroll('user_send')

    try {
      await window.novelAgent.chat.send({
        sessionId,
        chatSessionId: selectedSessionId,
        content: text
      })
    } catch (err) {
      setIsStreaming(false)
      setError(errorText(err, '发送消息失败'))
    }
  }

  const handleCancelChat = async () => {
    if (!selectedSessionId) return
    try {
      await window.novelAgent.chat.cancel({ sessionId, chatSessionId: selectedSessionId })
      setIsStreaming(false)
      streaming.flush()
      await loadSessionDetails(selectedSessionId, { preserveScroll: true })
    } catch (err) {
      setError(errorText(err, '取消生成失败'))
    }
  }

  const handleCompactSession = async () => {
    if (!selectedSessionId || actionLoading) return
    setActionLoading(true)
    setError('')
    try {
      const compacted = await window.novelAgent.chat.compact({ sessionId, chatSessionId: selectedSessionId })
      setSummary(compacted)
      setSummaryDraft(compacted.content)
      setShowSummaryBox(true)
    } catch (err) {
      setError(errorText(err, '压缩会话历史失败'))
    } finally {
      setActionLoading(false)
    }
  }

  const handleSaveSummary = async () => {
    if (!summary || !selectedSessionId) return
    setActionLoading(true)
    setError('')
    try {
      const updated = await window.novelAgent.chat.updateSummary({
        sessionId,
        summaryId: summary.id,
        content: summaryDraft,
        expectedVersion: summary.version
      })
      setSummary(updated)
      setIsEditingSummary(false)
    } catch (err) {
      setError(errorText(err, '更新摘要备忘失败'))
    } finally {
      setActionLoading(false)
    }
  }

  const currentSession = sessions.find((s) => s.id === selectedSessionId)
  const targetChapter = localChapters.find((c) => c.id === currentSession?.targetChapterId)
  const targetChapterIndex = targetChapter ? localChapters.indexOf(targetChapter) : -1
  const targetChapterNumber = targetChapterIndex >= 0 ? getChapterNumber(localChapters, targetChapterIndex) : undefined

  const STAGES: Array<{ id: ChatWorkflowStage; label: string; index: number }> = [
    { id: 'direction', label: '1. 方向确认', index: 1 },
    { id: 'chapter_outline', label: '2. 章大纲规划', index: 2 },
    { id: 'content', label: '3. 正文生成', index: 3 },
    { id: 'reviewed', label: '4. 审阅完成', index: 4 }
  ]

  const currentStageIndex = currentSession?.stage
    ? STAGES.findIndex((s) => s.id === currentSession.stage) + 1
    : 0

  const newSessionChapterItems = useMemo(
    () => ({
      [NEW_CHAPTER_OPTION]: '➕ 新建新一章...',
      ...Object.fromEntries(
        localChapters.map((c, index) => {
          const n = getChapterNumber(localChapters, index)
          return [c.id, `${n === undefined ? '' : `第 ${n} 章: `}${c.title}`]
        })
      )
    }),
    [localChapters]
  )

  return (
    <Dialog open modal={!tourMode} disablePointerDismissal={tourMode} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        frame={false}
        className="chat-dialog flex flex-col w-[90vw] max-w-[90vw] h-[90vh] overflow-hidden"
        aria-labelledby="chat-dialog-title"
        closeButton={false}
      >
        <div className="chat-layout">
          {/* Left Session Sidebar */}
          <aside className="chat-sidebar">
            <div className="chat-sidebar-header flex-wrap gap-2">
              <span id="chat-dialog-title" className="flex items-center gap-1.5 min-w-0 truncate">
                <MessageSquare size={16} className="shrink-0" />
                <span className="truncate">项目问答与创作</span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="h-auto px-2 py-1 text-xs shrink-0 whitespace-nowrap"
                disabled={isReadOnly}
                onClick={() => {
                  const empty = localChapters.length === 0
                  const chapterId = activeChapterId && localChapters.some((chapter) => chapter.id === activeChapterId)
                    ? activeChapterId
                    : localChapters[0]?.id || ''
                  const chapter = localChapters.find((item) => item.id === chapterId)
                  setIsCreatingSession(true)
                  setHasCustomSessionTitle(false)
                  setNewSessionChapterId(chapterId)
                  setIsCreatingNewChapter(newSessionWorkflowType === 'creation_workflow' && empty)
                  setNewChapterTitleDraft(empty ? defaultNewChapterTitle : '')
                  setNewSessionTitle(
                    newSessionWorkflowType === 'creation_workflow'
                      ? `创作：${empty ? defaultNewChapterTitle : chapter?.title || '章节'}`
                      : ''
                  )
                }}
              >
                <Plus size={14} />新建
              </Button>
            </div>

            {isCreatingSession && (
              <div className="flex flex-col gap-2 border-b border-[#e2e8f0] bg-[#f8fafc] px-3 py-2.5 shrink-0">
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    className={`tab-chip flex-1 justify-center text-[11px] whitespace-nowrap ${newSessionWorkflowType === 'creation_workflow' ? 'active' : ''}`}
                    onClick={() => {
                      setNewSessionWorkflowType('creation_workflow')
                      if (localChapters.length === 0) {
                        enterNewChapterMode()
                      } else if (!hasCustomSessionTitle) {
                        const chapter = localChapters.find((item) => item.id === newSessionChapterId)
                        if (chapter) setNewSessionTitle(`创作：${chapter.title}`)
                      }
                    }}
                  >
                    创作工作流
                  </button>
                  <button
                    type="button"
                    className={`tab-chip flex-1 justify-center text-[11px] whitespace-nowrap ${newSessionWorkflowType === 'free_chat' ? 'active' : ''}`}
                    onClick={() => {
                      setNewSessionWorkflowType('free_chat')
                      if (!hasCustomSessionTitle) setNewSessionTitle('')
                    }}
                  >
                    普通问答
                  </button>
                </div>

                {newSessionWorkflowType === 'creation_workflow' && (
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-1 mb-0.5">
                      <label className="text-[11px] text-[#64748b]">目标章节{isCreatingNewChapter ? ' (新建)' : ''}</label>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-auto px-1.5 py-0.5 text-[11px] whitespace-nowrap shrink-0"
                        disabled={localChapters.length === 0}
                        onClick={() => {
                          if (isCreatingNewChapter) {
                            const chapterId = newSessionChapterId || localChapters[0]?.id || ''
                            const chapter = localChapters.find((item) => item.id === chapterId)
                            setIsCreatingNewChapter(false)
                            setNewSessionChapterId(chapterId)
                            if (!hasCustomSessionTitle) setNewSessionTitle(chapter ? `创作：${chapter.title}` : '')
                          } else {
                            enterNewChapterMode()
                          }
                        }}
                      >
                        {isCreatingNewChapter ? '选择已有章节' : '+ 新建新一章'}
                      </Button>
                    </div>
                    {isCreatingNewChapter ? (
                      <Input
                        value={newChapterTitleDraft}
                        placeholder={defaultNewChapterTitle}
                        onChange={(e) => {
                          const value = e.target.value
                          setNewChapterTitleDraft(value)
                          if (!hasCustomSessionTitle) setNewSessionTitle(`创作：${value.trim() || defaultNewChapterTitle}`)
                        }}
                        className="w-full rounded border border-[#cbd5e1] bg-white px-1.5 py-1 text-xs"
                      />
                    ) : (
                      <Select
                        value={newSessionChapterId}
                        items={newSessionChapterItems}
                        onValueChange={(value) => {
                          if (!value) return
                          const valStr = String(value)
                          if (valStr === NEW_CHAPTER_OPTION) {
                            enterNewChapterMode()
                            return
                          }
                          setNewSessionChapterId(valStr)
                          if (!hasCustomSessionTitle) {
                            const chapter = localChapters.find((item) => item.id === valStr)
                            if (chapter) setNewSessionTitle(`创作：${chapter.title}`)
                          }
                        }}
                      >
                        <SelectTrigger className="w-full min-w-0 rounded border border-[#cbd5e1] bg-white px-2 py-1 text-xs">
                          <SelectValue placeholder="选择章节..." />
                        </SelectTrigger>
                        <SelectContent>
                          {localChapters.map((c, index) => {
                            const chapterNumber = getChapterNumber(localChapters, index)
                            return (
                              <SelectItem key={c.id} value={c.id}>
                                {chapterNumber === undefined ? '' : `第 ${chapterNumber} 章: `}{c.title}
                              </SelectItem>
                            )
                          })}
                          <SelectItem value={NEW_CHAPTER_OPTION}>➕ 新建新一章...</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                )}

                <Input
                  autoFocus
                  placeholder={newSessionWorkflowType === 'creation_workflow' ? '会话标题（默认：章节创作）' : '输入会话主题...'}
                  value={newSessionTitle}
                  onChange={(e) => {
                    const value = e.target.value
                    setNewSessionTitle(value)
                    setHasCustomSessionTitle(value.trim().length > 0)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreateSession()
                    if (e.key === 'Escape') setIsCreatingSession(false)
                  }}
                  className="w-full rounded border border-[#cbd5e1] bg-white px-2 py-1 text-xs"
                />
                <div className="flex justify-end gap-1.5">
                  <Button size="sm" variant="ghost" className="h-auto px-2 py-1 text-[11px]" onClick={() => setIsCreatingSession(false)}>取消</Button>
                  <Button size="sm" variant="primary" className="h-auto px-2.5 py-1 text-[11px]" disabled={actionLoading} onClick={() => void handleCreateSession()}>{actionLoading ? '创建中...' : '创建'}</Button>
                </div>
              </div>
            )}

            <div className="chat-sidebar-list">
              {loadingSessions ? (
                <div className="p-4 text-xs text-[#94a3b8]">正在加载会话...</div>
              ) : sessions.length === 0 ? (
                <div className="p-4 text-xs text-[#94a3b8] text-center">
                  暂无问答会话<br />点击上方新建开始创作
                </div>
              ) : (
                sessions.map((sess) => (
                  <div
                    key={sess.id}
                    className={`chat-session-item ${sess.id === selectedSessionId ? 'active' : ''}`}
                    onClick={() => {
                      if (!isStreaming) setSelectedSessionId(sess.id)
                    }}
                  >
                    <div className="chat-session-info">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {sess.workflowType === 'creation_workflow' ? (
                          <span className="shrink-0 whitespace-nowrap rounded-[3px] bg-[#dcfce7] px-1 py-px text-[10px] font-semibold text-[#166534]">
                            创作
                          </span>
                        ) : (
                          <span className="shrink-0 whitespace-nowrap rounded-[3px] bg-[#f1f5f9] px-1 py-px text-[10px] text-[#475569]">
                            问答
                          </span>
                        )}
                        <span className="chat-session-title truncate" title={sess.title}>{sess.title}</span>
                      </div>
                      <div className="flex items-center justify-between gap-1 mt-0.5 min-w-0">
                        <span className="chat-session-date truncate">{formatDate(sess.updatedAt)}</span>
                        {sess.stage && (
                          <span className="shrink-0 whitespace-nowrap text-[10px] font-medium text-[#059669]">
                            {sess.stage === 'direction' && '1.方向'}
                            {sess.stage === 'chapter_outline' && '2.大纲'}
                            {sess.stage === 'content' && '3.正文'}
                            {sess.stage === 'reviewed' && '4.完成'}
                          </span>
                        )}
                      </div>
                    </div>
                    <IconButton
                      label="删除会话"
                      onClick={() => void handleDeleteSession(sess.id, sess.version)}
                      disabled={isReadOnly || isStreaming}
                    >
                      <Trash2 size={13} />
                    </IconButton>
                  </div>
                ))
              )}
            </div>
          </aside>

          {/* Right Main Chat Area */}
          <main className="chat-main">
            <header className="chat-header-bar flex-wrap gap-2">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0 flex-1">
                <strong className="text-[15px] text-[#1e293b] truncate max-w-full" title={currentSession?.title}>
                  {currentSession ? currentSession.title : '请选择或创建会话'}
                </strong>
                {currentSession && (
                  <span className="text-[11px] text-[#94a3b8] min-w-0 truncate">
                    v{currentSession.version} · {messages.length} 条对话
                    {targetChapter && ` · 目标: ${targetChapterNumber === undefined ? targetChapter.title : `第${targetChapterNumber}章「${targetChapter.title}」`}`}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {currentSession && messages.length >= 6 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-auto px-2 py-1 text-xs text-[#b45309] whitespace-nowrap shrink-0"
                    disabled={actionLoading || isStreaming}
                    onClick={() => void handleCompactSession()}
                    title="压缩较早的历史对话生成滚动事实摘要"
                  >
                    <Sparkles size={13} />{actionLoading ? '压缩中...' : '压缩前期历史'}
                  </Button>
                )}
                <IconButton label="关闭问答" onClick={onClose}><X size={18} /></IconButton>
              </div>
            </header>

            {/* Creation Workflow Stage Stepper Bar */}
            {currentSession?.workflowType === 'creation_workflow' && (
              <div className="workflow-stepper-bar flex flex-wrap items-center justify-between gap-2 border-b border-[#e2e8f0] bg-[#f8fafc] px-5 py-2 shrink-0">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  {STAGES.map((st, idx) => {
                    const isActive = currentSession.stage === st.id
                    const isPassed = currentStageIndex > st.index
                    return (
                      <div key={st.id} className="flex items-center gap-1.5 shrink-0">
                        <div
                          className="flex items-center gap-1 rounded-xl px-2.5 py-0.5 text-xs whitespace-nowrap"
                          style={{
                            fontWeight: isActive ? 700 : 500,
                            background: isActive ? '#2d5a27' : isPassed ? '#e8efe5' : '#f1f5f9',
                            color: isActive ? '#ffffff' : isPassed ? '#2d5a27' : '#94a3b8',
                            border: isActive ? '1px solid #2d5a27' : '1px solid transparent'
                          }}
                        >
                          {isPassed ? <Check size={12} /> : <span>{st.index}</span>}
                          <span>{st.label.replace(/^\d+\.\s*/, '')}</span>
                        </div>
                        {idx < STAGES.length - 1 && (
                          <ChevronRight size={12} className="text-[#cbd5e1] shrink-0" />
                        )}
                      </div>
                    )
                  })}
                </div>

                {/* Stage Action Controls */}
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  {currentSession.stage === 'direction' && (
                    <Button
                      size="sm"
                      variant="primary"
                      className="h-auto px-2.5 py-1 text-xs whitespace-nowrap shrink-0"
                      disabled={actionLoading || isStreaming || isReadOnly}
                      onClick={() => void handleUpdateStage('chapter_outline')}
                      title="方向确认完毕，推进至章大纲规划阶段"
                    >
                      <span>推进至章大纲</span>
                      <ArrowRight size={13} />
                    </Button>
                  )}

                  {currentSession.stage === 'chapter_outline' && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-auto px-2 py-1 text-[11px] text-[#4b5563] whitespace-nowrap shrink-0"
                        disabled={actionLoading || isStreaming || isReadOnly}
                        onClick={() => void handleUpdateStage('direction')}
                      >
                        <RotateCcw size={12} />返回方向
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-auto px-2 py-1 text-xs text-[#059669] whitespace-nowrap shrink-0"
                        onClick={() => onOpenOutlineEditor?.(currentSession.targetChapterId || undefined)}
                        title="打开三层大纲编辑器"
                      >
                        <Compass size={13} />编辑大纲
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        className="h-auto px-2.5 py-1 text-xs whitespace-nowrap shrink-0"
                        disabled={actionLoading || isStreaming || isReadOnly}
                        onClick={() => void handleConfirmOutlineAndEnterContent()}
                      >
                        <Check size={13} />锁定大纲并进入正文
                      </Button>
                    </div>
                  )}

                  {currentSession.stage === 'content' && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-auto px-2 py-1 text-[11px] text-[#4b5563] whitespace-nowrap shrink-0"
                        disabled={actionLoading || isStreaming || isReadOnly}
                        onClick={() => void handleUpdateStage('chapter_outline')}
                      >
                        <RotateCcw size={12} />重修大纲
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-auto px-2 py-1 text-xs text-[#2563eb] whitespace-nowrap shrink-0"
                        onClick={() => onOpenCandidateReview?.()}
                      >
                        <GitCompare size={13} />差异审阅
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        className="h-auto px-2.5 py-1 text-xs whitespace-nowrap shrink-0"
                        disabled={actionLoading || isStreaming || isReadOnly}
                        onClick={() => {
                          onOpenContextPreview?.(
                            'continue',
                            currentSession.targetChapterId || undefined,
                            'content',
                            currentSession.outlineId || undefined,
                            currentSession.outlineVersion || undefined,
                            currentSession.id
                          )
                        }}
                      >
                        <Sparkles size={13} />生成正文候选
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-auto px-2 py-1 text-[11px] text-[#166534] whitespace-nowrap shrink-0"
                        disabled={actionLoading || isStreaming || isReadOnly}
                        onClick={() => void handleUpdateStage('reviewed')}
                      >
                        <Check size={12} />标记完成
                      </Button>
                    </div>
                  )}

                  {currentSession.stage === 'reviewed' && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="shrink-0 whitespace-nowrap rounded bg-[#dcfce7] px-2 py-0.5 text-[11px] font-semibold text-[#166534]">
                        ✓ 本章已审阅完成
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-auto px-2 py-1 text-[11px] text-[#2563eb] whitespace-nowrap shrink-0"
                        disabled={actionLoading || isStreaming || isReadOnly}
                        onClick={() => void handleUpdateStage('content')}
                      >
                        重新生成
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Rolling Summary Strip */}
            {summary && summary.content && (
              <div className="chat-summary-strip max-h-28 overflow-y-auto shrink-0">
                <div className="chat-summary-header flex-wrap gap-2">
                  <div className="flex items-center gap-1.5 cursor-pointer min-w-0 flex-wrap" onClick={() => setShowSummaryBox((prev) => !prev)}>
                    {showSummaryBox ? <ChevronUp size={14} className="shrink-0" /> : <ChevronDown size={14} className="shrink-0" />}
                    <span>会话滚动记忆与摘要 (v{summary.version})</span>
                    {summary.authorEdited && (
                      <span className="shrink-0 whitespace-nowrap rounded border border-[#fde68a] bg-[#fef3c7] px-1.5 py-px text-[11px] text-[#b45309]">
                        作者已修订保护
                      </span>
                    )}
                  </div>
                  {!isEditingSummary ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-auto px-2 py-0.5 text-[11px] text-[#92400e] shrink-0 whitespace-nowrap"
                      disabled={isReadOnly}
                      onClick={() => {
                        setSummaryDraft(summary.content)
                        setIsEditingSummary(true)
                      }}
                    >
                      <Pencil size={12} />编辑备忘
                    </Button>
                  ) : (
                    <div className="flex gap-1.5 shrink-0">
                      <Button size="sm" variant="ghost" className="h-auto px-2 py-0.5 text-[11px]" onClick={() => setIsEditingSummary(false)}>取消</Button>
                      <Button size="sm" variant="primary" className="h-auto px-2 py-0.5 text-[11px]" onClick={() => void handleSaveSummary()}>保存修订</Button>
                    </div>
                  )}
                </div>

                {showSummaryBox && (
                  isEditingSummary ? (
                    <Textarea
                      value={summaryDraft}
                      onChange={(e) => setSummaryDraft(e.target.value)}
                      className="mt-1.5 w-full min-h-20 rounded border border-[#fde68a] bg-white p-2 font-mono text-xs"
                    />
                  ) : (
                    <div className="chat-summary-content whitespace-pre-wrap break-words">
                      {summary.content}
                    </div>
                  )
                )}
              </div>
            )}

            {error && (
              <div className="shrink-0 border-b border-[#fecaca] bg-[#fef2f2] px-5 py-1.5 text-xs text-[#b91c1c] break-words">
                {error}
              </div>
            )}

            {/* Message List */}
            <div className="chat-messages-container" ref={messagesContainerRef} onScroll={handleScroll}>
              {loadingMessages ? (
                <div className="p-10 text-center text-[#94a3b8] text-[13px]">
                  正在加载对话记录...
                </div>
              ) : !selectedSessionId ? (
                <div className="p-14 text-center text-[#94a3b8]">
                  <MessageSquare size={36} className="mx-auto mb-3 opacity-40" />
                  <p>请在左侧选择一个会话或新建会话开始提问</p>
                </div>
              ) : messages.length === 0 && !isStreaming ? (
                <div className="p-14 text-center text-[#94a3b8]">
                  <Bot size={36} className="mx-auto mb-3 opacity-40 text-[#059669]" />
                  <h3>{currentSession?.workflowType === 'creation_workflow' ? '与 AI 协作规划当前章节' : '向 AI 助手提问小说内容'}</h3>
                  <p className="text-[13px] mt-1">
                    {currentSession?.workflowType === 'creation_workflow' ? '先确认方向，再规划章大纲；确认大纲后生成正文候选，由作者审阅并写回。' : '系统会装配正文片段、设定库与作者规则，区分已有事实与创作建议并提供引用来源。'}
                  </p>
                </div>
              ) : (
                <>
                  {messages.map((msg) => (
                    <div key={msg.id} className={`chat-message-row ${msg.role}`}>
                      <div className={`chat-avatar ${msg.role}`}>
                        {msg.role === 'user' ? <User size={16} /> : <Bot size={16} />}
                      </div>
                      <div className={`chat-bubble ${msg.role}`}>
                        <div className="chat-message-text whitespace-pre-wrap break-words">
                          {msg.content}
                          {msg.state === 'streaming' && msg.id === streamingMessageId && (
                            <StreamingText text={streaming.value.slice(msg.content.length)} />
                          )}
                        </div>

                        {/* Citations list */}
                        {msg.role === 'assistant' && msg.citations && msg.citations.length > 0 && (
                          <div className="chat-citations-list">
                            <span className="text-[11px] text-[#64748b] mr-0.5">参考来源:</span>
                            {msg.citations.map((c) => (
                              <span
                                key={`${c.citationNumber}-${c.sourceId}`}
                                className="citation-chip"
                                title={c.excerpt ? `「${c.excerpt}」` : c.title}
                                onClick={() => {
                                  if (c.sourceType === 'chapter_chunk' || c.sourceType === 'retrieved_chunk') {
                                    onNavigateChapter?.(c.sourceId)
                                  }
                                }}
                              >
                                <span>[{c.citationNumber}] {c.title}</span>
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="chat-message-meta">
                          <span>{formatDate(msg.createdAt)}</span>
                          <div className="flex flex-wrap items-center gap-2">
                            {currentSession?.workflowType === 'creation_workflow' && currentSession.stage === 'chapter_outline' && msg.role === 'assistant' && msg.state === 'completed' && msg.contextPackageId && (
                              <Button size="sm" variant="ghost" className="h-auto p-0 text-[11px] text-[#059669] whitespace-nowrap" disabled={actionLoading || isStreaming || isReadOnly} onClick={() => void handleSaveOutlineDraft(msg)} title="将当前章大纲回复保存为草稿，待作者编辑与确认"><FileEdit size={11} />保存为章大纲草稿</Button>
                            )}
                            {msg.tokenCount && (
                              <span>~{msg.tokenCount} tokens</span>
                            )}
                            {msg.contextPackageId && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-auto p-0 text-[11px] text-[#2563eb] whitespace-nowrap"
                                onClick={() => onInspectContext?.(msg.contextPackageId!)}
                                title="查看本次问答装配的不可变上下文证据包"
                              >
                                <Layers size={11} />装配证据
                              </Button>
                            )}
                            {msg.state === 'cancelled' && (
                              <span className="text-[#94a3b8]">[已取消]</span>
                            )}
                            {msg.state === 'failed' && (
                              <span className="text-[#ef4444]">[生成失败]</span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}

                  {/* Temporary Streaming Bubble if not in list yet */}
                  {isStreaming && !messages.some((m) => m.state === 'streaming') && (
                    <div className="chat-message-row assistant">
                      <div className="chat-avatar assistant">
                        <Bot size={16} />
                      </div>
                      <div className="chat-bubble assistant">
                        <div className="chat-message-text whitespace-pre-wrap break-words">
                          <StreamingText text={streaming.value} />
                        </div>
                        <div className="chat-message-meta">
                          <ThinkingState label="正在生成" />
                        </div>
                      </div>
                    </div>
                  )}
                  <div ref={messagesEndRef} />
                </>
              )}
            </div>

            {/* Input Footer */}
            <footer className="chat-input-area">
              <PromptBar
                value={inputContent}
                onChange={setInputContent}
                onSubmit={() => void handleSendMessage()}
                disabled={isReadOnly || !selectedSessionId}
                placeholder={
                  isReadOnly
                    ? '项目处于只读模式'
                    : !selectedSessionId
                    ? '请先选择或新建一个会话'
                    : currentSession?.workflowType === 'creation_workflow'
                    ? currentSession.stage === 'direction'
                      ? '描述本章核心事件、冲突与希望增加的信息…'
                      : currentSession.stage === 'chapter_outline'
                      ? '规划或修订本章目标、场景节拍、人物动机与连续性…'
                      : '讨论正文创作要求；点击「生成正文候选」进入审阅流程…'
                    : '输入问题，如剧情逻辑、角色设定、前文细节... (Enter 发送，Shift+Enter 换行)'
                }
                isStreaming={isStreaming}
                onCancel={() => void handleCancelChat()}
              />
            </footer>
          </main>
        </div>
      </DialogContent>
    </Dialog>
  )
}
