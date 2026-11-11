import type React from 'react'

export function HighlightedText({ text, highlightOffsets }: { text: string; highlightOffsets: Array<[number, number]> }) {
  if (!highlightOffsets || highlightOffsets.length === 0) {
    return <span>{text}</span>
  }

  const parts: React.ReactNode[] = []
  let lastIndex = 0

  highlightOffsets.forEach(([rawStart, rawEnd], idx) => {
    const start = Math.max(lastIndex, Math.min(rawStart, text.length))
    const end = Math.max(start, Math.min(rawEnd, text.length))
    if (start > lastIndex) {
      parts.push(text.slice(lastIndex, start))
    }
    if (end > start) {
      parts.push(
        <mark key={idx} className="search-highlight">
          {text.slice(start, end)}
        </mark>
      )
    }
    lastIndex = end
  })

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex))
  }

  return <span>{parts}</span>
}
