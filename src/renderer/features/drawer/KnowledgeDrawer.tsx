import React, { useEffect, useState } from 'react'
import { User, Globe, Clock, Sparkles, Search } from 'lucide-react'
import { Badge } from '@appica/ui-react/badge'
import { Input } from '@appica/ui-react/input'
import type { KnowledgeEntry, KnowledgeKind } from '../../../shared/project'
import { knowledgeKindLabel } from '../../utils/constants'
import { useProjectStore } from '../../stores/useProjectStore'

type KnowledgeFilter = 'all' | KnowledgeKind

const FILTER_OPTIONS: readonly KnowledgeFilter[] = [
  'all',
  'character',
  'world',
  'timeline',
  'foreshadow'
]

function getKindIcon(kind: KnowledgeKind) {
  switch (kind) {
    case 'character':
      return <User size={13} />
    case 'world':
      return <Globe size={13} />
    case 'timeline':
      return <Clock size={13} />
    case 'foreshadow':
      return <Sparkles size={13} />
  }
}

export function KnowledgeDrawer() {
  const { project } = useProjectStore()
  const [entries, setEntries] = useState<KnowledgeEntry[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [filterKind, setFilterKind] = useState<KnowledgeFilter>('all')

  useEffect(() => {
    if (!project) {
      setEntries([])
      return
    }
    let active = true
    window.novelAgent.knowledge
      .list({ sessionId: project.sessionId })
      .then((res: KnowledgeEntry[]) => {
        if (active && Array.isArray(res)) {
          setEntries(res)
        }
      })
      .catch(() => {})

    return () => {
      active = false
    }
  }, [project?.sessionId])

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const filteredEntries = entries.filter((entry) => {
    const matchesQuery =
      !normalizedQuery ||
      entry.title.toLowerCase().includes(normalizedQuery) ||
      entry.authorContent.toLowerCase().includes(normalizedQuery) ||
      entry.aliases.some((alias) => alias.toLowerCase().includes(normalizedQuery)) ||
      entry.tags.some((tag) => tag.toLowerCase().includes(normalizedQuery))
    const matchesKind = filterKind === 'all' || entry.knowledgeKind === filterKind
    return matchesQuery && matchesKind
  })

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full space-y-3">
      {/* Search & Filter */}
      <div className="space-y-2 shrink-0">
        <div className="relative">
          <Search
            size={13}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#baa997] z-10 pointer-events-none"
          />
          <Input
            inputSize="sm"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索角色、世界观、时间线或伏笔..."
            className="w-full h-8 pl-7 pr-3 py-1 text-xs bg-[#efe6da]/60 border border-[#dacdbe] rounded-xl text-[#2c2523] placeholder:text-[#baa997] focus:outline-none focus:ring-1 focus:ring-[#2d6a4f]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {FILTER_OPTIONS.map((kind) => {
            const active = filterKind === kind
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={active}
                onClick={() => setFilterKind(kind)}
                className={`h-6 px-2.5 rounded-full text-[11px] font-medium shrink-0 whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#2d6a4f] text-white'
                    : 'bg-[#efe6da] text-[#7d6b59] hover:bg-[#e5ddd3] hover:text-[#2c2523]'
                }`}
              >
                {kind === 'all' ? '全部' : knowledgeKindLabel[kind]}
              </button>
            )
          })}
        </div>
      </div>

      {/* Entry Cards List */}
      <div className="flex-1 min-h-0 overflow-y-auto space-y-2.5 pr-1">
        {filteredEntries.length === 0 ? (
          <div className="py-12 text-center text-xs text-[#baa997]">
            {normalizedQuery ? '未找到匹配设定' : '知识库暂无条目，可先提取全书设定'}
          </div>
        ) : (
          filteredEntries.map((item) => (
            <div
              key={item.id}
              className="p-3.5 rounded-xl border border-[#e5ddd3] bg-white space-y-1.5 min-w-0"
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <div className="w-6 h-6 shrink-0 rounded-md bg-[#f5efe6] text-[#b45309] flex items-center justify-center">
                    {getKindIcon(item.knowledgeKind)}
                  </div>
                  <span
                    className="text-xs font-bold text-[#2c2523] font-serif truncate min-w-0"
                    title={item.title}
                  >
                    {item.title}
                  </span>
                </div>
                <Badge
                  variant="secondary"
                  size="sm"
                  className="text-[10px] shrink-0 whitespace-nowrap"
                >
                  {knowledgeKindLabel[item.knowledgeKind] ?? item.knowledgeKind}
                </Badge>
              </div>

              {item.authorContent && (
                <p className="text-xs text-[#54473b] leading-relaxed whitespace-pre-wrap break-words">
                  {item.authorContent}
                </p>
              )}

              {item.aliases.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-1">
                  {item.aliases.map((alias) => (
                    <span
                      key={alias}
                      className="text-[10px] text-[#7d6b59] bg-[#f5efe6] px-1.5 py-0.5 rounded break-all max-w-full"
                    >
                      {alias}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
