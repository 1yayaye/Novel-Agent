import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Convert chapter UTF-8 Markdown into clean HTML for TipTap StarterKit.
 * Keeps paragraph breaks intact so inline suggestion text matching stays accurate.
 */
export function markdownToHtml(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return '<p></p>';
  }

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push(`<p>${paragraphLines.map(escapeHtml).join('<br>')}</p>`);
    paragraphLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') {
      flushParagraph();
      continue;
    }

    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1?.[1]) {
      flushParagraph();
      blocks.push(`<h1>${escapeHtml(h1[1])}</h1>`);
      continue;
    }

    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2?.[1]) {
      flushParagraph();
      blocks.push(`<h2>${escapeHtml(h2[1])}</h2>`);
      continue;
    }

    const h3 = /^###\s+(.+)$/.exec(line);
    if (h3?.[1]) {
      flushParagraph();
      blocks.push(`<h3>${escapeHtml(h3[1])}</h3>`);
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      flushParagraph();
      blocks.push('<hr>');
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flushParagraph();
      blocks.push(`<blockquote><p>${escapeHtml(quote[1] ?? '')}</p></blockquote>`);
      continue;
    }

    paragraphLines.push(line);
  }

  flushParagraph();
  return blocks.length > 0 ? blocks.join('') : '<p></p>';
}

/**
 * Serialize a ProseMirror document back into clean chapter Markdown.
 */
export function proseMirrorToMarkdown(doc: ProseMirrorNode): string {
  const blocks: string[] = [];

  doc.forEach((node) => {
    if (node.type.name === 'heading') {
      const level = Math.min(Math.max(Number(node.attrs.level) || 1, 1), 3);
      blocks.push(`${'#'.repeat(level)} ${node.textContent}`);
    } else if (node.type.name === 'blockquote') {
      blocks.push(`> ${node.textContent}`);
    } else if (node.type.name === 'horizontalRule') {
      blocks.push('---');
    } else {
      blocks.push(node.textContent);
    }
  });

  return blocks.join('\n\n');
}

export interface TextRange {
  from: number;
  to: number;
}

/**
 * Find the ProseMirror document positions (`from`, `to`) matching `needle`.
 * Works across single text nodes as well as multi-paragraph passages.
 */
export function findTextRangeInDoc(
  doc: ProseMirrorNode,
  needle: string,
): TextRange | null {
  const target = needle.trim();
  if (!target) return null;

  interface Segment {
    text: string;
    docPos: number;
  }

  const segments: Segment[] = [];
  let flat = '';

  doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      segments.push({ text: node.text, docPos: pos });
      flat += node.text;
    } else if (node.isBlock && flat.length > 0 && !flat.endsWith('\n')) {
      segments.push({ text: '\n', docPos: pos });
      flat += '\n';
    }
    return true;
  });

  const normalizedTarget = target.replace(/\r\n/g, '\n');
  let startIndex = flat.indexOf(normalizedTarget);

  // Fallback: collapse double newlines in target to single newline to match ProseMirror block boundaries
  let matchLength = normalizedTarget.length;
  if (startIndex === -1 && normalizedTarget.includes('\n\n')) {
    const compactTarget = normalizedTarget.replace(/\n{2,}/g, '\n');
    startIndex = flat.indexOf(compactTarget);
    matchLength = compactTarget.length;
  }

  if (startIndex === -1) return null;

  const endIndex = startIndex + matchLength;

  const flatToDocPos = (flatOffset: number, isEnd: boolean): number | null => {
    let cursor = 0;
    for (const seg of segments) {
      const segEnd = cursor + seg.text.length;
      if (
        (!isEnd && flatOffset >= cursor && flatOffset < segEnd) ||
        (isEnd && flatOffset > cursor && flatOffset <= segEnd)
      ) {
        return seg.docPos + (flatOffset - cursor);
      }
      cursor = segEnd;
    }
    return null;
  };

  const from = flatToDocPos(startIndex, false);
  const to = flatToDocPos(endIndex, true);
  if (from === null || to === null || from >= to) return null;
  return { from, to };
}

/** Count CJK characters + non-CJK words cleanly for chapter word counts. */
export function countManuscriptWords(text: string): number {
  const cjk = text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g)?.length ?? 0;
  const nonCjk = text
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return cjk + nonCjk;
}

export interface TextQuote {
  id: string;
  chapterId: string;
  chapterTitle: string;
  text: string;
}

/**
 * Format attached manuscript excerpts as structured Markdown blockquotes
 * ahead of the user's instruction, preserving exact original text verbatim.
 */
export function formatMessageWithQuotes(
  userText: string,
  quotes: TextQuote[],
): string {
  const trimmedInstruction = userText.trim();
  if (quotes.length === 0) {
    return trimmedInstruction;
  }

  const quoteBlocks = quotes.map((q) => {
    const quotedLines = q.text
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    return `引用自「${q.chapterTitle}」（\`${q.chapterId}\`）：\n${quotedLines}`;
  });

  const prefix = quoteBlocks.join('\n\n');
  return trimmedInstruction ? `${prefix}\n\n${trimmedInstruction}` : prefix;
}
