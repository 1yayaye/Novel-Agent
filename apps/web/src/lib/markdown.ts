import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
export { countNovelWords } from '@novel-agent/protocol';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatInlineMarkdownToHtml(line: string): string {
  const escaped = escapeHtml(line);
  return escaped
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>')
    .replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
}

/**
 * Convert chapter UTF-8 Markdown into clean HTML for TipTap StarterKit.
 * Preserves paragraph breaks, soft line breaks (`<br>`), lists, blockquotes, and inline marks.
 */
export function markdownToHtml(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return '<p></p>';
  }

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let paragraphLines: string[] = [];
  let listType: 'ul' | 'ol' | null = null;
  let listItems: string[] = [];
  let quoteLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push(
      `<p>${paragraphLines.map(formatInlineMarkdownToHtml).join('<br>')}</p>`,
    );
    paragraphLines = [];
  };

  const flushList = () => {
    if (!listType || listItems.length === 0) return;
    const tag = listType;
    blocks.push(
      `<${tag}>${listItems.map((item) => `<li><p>${formatInlineMarkdownToHtml(item)}</p></li>`).join('')}</${tag}>`,
    );
    listType = null;
    listItems = [];
  };

  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    blocks.push(
      `<blockquote><p>${quoteLines.map(formatInlineMarkdownToHtml).join('<br>')}</p></blockquote>`,
    );
    quoteLines = [];
  };

  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') {
      flushAll();
      continue;
    }

    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1?.[1]) {
      flushAll();
      blocks.push(`<h1>${formatInlineMarkdownToHtml(h1[1])}</h1>`);
      continue;
    }

    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2?.[1]) {
      flushAll();
      blocks.push(`<h2>${formatInlineMarkdownToHtml(h2[1])}</h2>`);
      continue;
    }

    const h3 = /^###\s+(.+)$/.exec(line);
    if (h3?.[1]) {
      flushAll();
      blocks.push(`<h3>${formatInlineMarkdownToHtml(h3[1])}</h3>`);
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      flushAll();
      blocks.push('<hr>');
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flushParagraph();
      flushList();
      quoteLines.push(quote[1] ?? '');
      continue;
    }

    const ulItem = /^[-*]\s+(.+)$/.exec(line);
    if (ulItem?.[1]) {
      flushParagraph();
      flushQuote();
      if (listType && listType !== 'ul') {
        flushList();
      }
      listType = 'ul';
      listItems.push(ulItem[1]);
      continue;
    }

    const olItem = /^\d+\.\s+(.+)$/.exec(line);
    if (olItem?.[1]) {
      flushParagraph();
      flushQuote();
      if (listType && listType !== 'ol') {
        flushList();
      }
      listType = 'ol';
      listItems.push(olItem[1]);
      continue;
    }

    flushList();
    flushQuote();
    paragraphLines.push(line);
  }

  flushAll();
  return blocks.length > 0 ? blocks.join('') : '<p></p>';
}

function serializeInlineContent(node: ProseMirrorNode): string {
  let out = '';
  node.forEach((child) => {
    if (child.type.name === 'hardBreak') {
      out += '\n';
      return;
    }
    if (child.isText) {
      let text = child.text ?? '';
      for (const mark of child.marks) {
        if (mark.type.name === 'code') {
          text = `\`${text}\``;
        } else if (mark.type.name === 'bold') {
          text = `**${text}**`;
        } else if (mark.type.name === 'italic') {
          text = `*${text}*`;
        } else if (mark.type.name === 'strike') {
          text = `~~${text}~~`;
        }
      }
      out += text;
      return;
    }
    out += serializeInlineContent(child);
  });
  return out;
}

function serializeBlockNode(node: ProseMirrorNode): string {
  if (node.type.name === 'heading') {
    const level = Math.min(Math.max(Number(node.attrs.level) || 1, 1), 3);
    return `${'#'.repeat(level)} ${serializeInlineContent(node)}`;
  }
  if (node.type.name === 'blockquote') {
    const innerBlocks: string[] = [];
    node.forEach((child) => {
      innerBlocks.push(serializeBlockNode(child));
    });
    return innerBlocks
      .join('\n')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
  }
  if (node.type.name === 'bulletList') {
    const items: string[] = [];
    node.forEach((item) => {
      const inner: string[] = [];
      item.forEach((child) => inner.push(serializeBlockNode(child)));
      items.push(`- ${inner.join('\n')}`);
    });
    return items.join('\n');
  }
  if (node.type.name === 'orderedList') {
    const items: string[] = [];
    let idx = Number(node.attrs.start) || 1;
    node.forEach((item) => {
      const inner: string[] = [];
      item.forEach((child) => inner.push(serializeBlockNode(child)));
      items.push(`${idx}. ${inner.join('\n')}`);
      idx += 1;
    });
    return items.join('\n');
  }
  if (node.type.name === 'codeBlock') {
    return `\`\`\`\n${node.textContent}\n\`\`\``;
  }
  if (node.type.name === 'horizontalRule') {
    return '---';
  }
  return serializeInlineContent(node);
}

/**
 * Serialize a ProseMirror document back into clean chapter Markdown,
 * preserving hard breaks (`\n`), lists, blockquotes, and inline marks.
 */
export function proseMirrorToMarkdown(doc: ProseMirrorNode): string {
  const blocks: string[] = [];
  doc.forEach((node) => {
    blocks.push(serializeBlockNode(node));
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
    } else if (node.type.name === 'hardBreak') {
      segments.push({ text: '\n', docPos: pos });
      flat += '\n';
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
