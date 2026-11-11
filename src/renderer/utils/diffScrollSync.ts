import type { CandidateHunk } from '../../shared/project'

export function computeProportionalScroll(params: {
  sourceScrollTop: number
  sourceScrollHeight: number
  sourceClientHeight: number
  targetScrollHeight: number
  targetClientHeight: number
}): number {
  const sourceMax = params.sourceScrollHeight - params.sourceClientHeight
  if (sourceMax <= 0) return 0
  const ratio = params.sourceScrollTop / sourceMax

  const targetMax = params.targetScrollHeight - params.targetClientHeight
  if (targetMax <= 0) return 0
  return Math.round(ratio * targetMax)
}

export function renderDeleteHunkPreview(hunk: CandidateHunk) {
  if (hunk.hunkType !== 'delete') return null
  return {
    isBadge: hunk.selected,
    className: `hunk-interactive-item diff-remove ${hunk.selected ? 'diff-deleted-placeholder' : ''}`.trim(),
    text: hunk.selected ? '[已删除段落 - 点击恢复]' : hunk.originalContent
  }
}

export type ScrollSyncSide = 'left' | 'right'

export interface ScrollSyncState {
  activeSide: ScrollSyncSide | null
  lockUntil: number
  rafId: number | null
}

const DEFAULT_SYNC_COOLDOWN_MS = 120

export function createScrollSyncState(): ScrollSyncState {
  return { activeSide: null, lockUntil: 0, rafId: null }
}

export function clearScrollSyncLock(
  state: ScrollSyncState,
  isSyncingFlag?: { current: boolean }
): void {
  if (state.rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(state.rafId)
  }
  state.rafId = null
  state.activeSide = null
  state.lockUntil = 0
  if (isSyncingFlag) isSyncingFlag.current = false
}

/**
 * Synchronizes scrollTop from `source` to `target` without feedback oscillation
 * or dropping fast consecutive wheel frames on the active side.
 */
export function syncPanelScroll(params: {
  side: ScrollSyncSide
  source: { scrollTop: number; scrollHeight: number; clientHeight: number }
  target: { scrollTop: number; scrollHeight: number; clientHeight: number }
  state: ScrollSyncState
  isSyncingFlag?: { current: boolean }
  now?: number
  cooldownMs?: number
}): boolean {
  const { side, source, target, state, isSyncingFlag, now = performance.now(), cooldownMs = DEFAULT_SYNC_COOLDOWN_MS } = params

  if (state.activeSide !== null && state.activeSide !== side && now < state.lockUntil) {
    return false
  }

  state.activeSide = side
  state.lockUntil = now + cooldownMs
  if (isSyncingFlag) isSyncingFlag.current = true

  target.scrollTop = computeProportionalScroll({
    sourceScrollTop: source.scrollTop,
    sourceScrollHeight: source.scrollHeight,
    sourceClientHeight: source.clientHeight,
    targetScrollHeight: target.scrollHeight,
    targetClientHeight: target.clientHeight
  })

  if (state.rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(state.rafId)
    state.rafId = null
  }

  if (typeof requestAnimationFrame === 'function') {
    state.rafId = requestAnimationFrame(() => {
      state.rafId = requestAnimationFrame(() => {
        state.rafId = null
        state.activeSide = null
        state.lockUntil = 0
        if (isSyncingFlag) isSyncingFlag.current = false
      })
    })
  } else {
    state.activeSide = null
    state.lockUntil = 0
    if (isSyncingFlag) isSyncingFlag.current = false
  }

  return true
}
