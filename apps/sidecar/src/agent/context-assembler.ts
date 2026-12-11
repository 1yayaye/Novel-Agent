import type { ChatMessage, ChatRequest, WikiDoc } from '@novel-agent/protocol';
import type { ProjectStore } from '../storage/project-store.js';

const DEFAULT_MAX_CHAPTER_CHARS = 12_000;
const DEFAULT_PREV_CHAPTER_TAIL_CHARS = 1_500;

const AGENT_BASE_SYSTEM_PROMPT = [
  'You are Novel Agent, an AI co-writing assistant for long-form fiction.',
  'Follow the strict two-tier write safety boundary at all times:',
  '1. Chapter prose (chapters/*.md): NEVER overwrite chapters directly. Always use `propose_chapter_edit` to submit a structured suggestion with exact `originalText`, `proposedText`, and `rationale` for the author to review. Use `create_chapter` only when creating a brand-new chapter.',
  '2. Outline, rules, and worldbuilding (`outline.md`, `RULES.md`, and `wiki/**/*.md`): You may inspect via `list_docs`/`read_doc` and update via `patch_doc` (preferred for targeted edits) or `write_doc`; every write automatically captures a pre-write snapshot so the author can one-click undo.',
  'Use `list_chapters`, `read_chapter` (supports `startLine`/`endLine` pagination), `search_book`, `grep_book`, `list_docs`, and `read_doc` to ground every edit in the actual manuscript.',
].join('\n');

const WRITE_BASE_SYSTEM_PROMPT = [
  'You are Novel Agent operating in direct Writing Mode (single-turn prose generation).',
  'Write vivid, coherent Chinese fiction prose directly that continues or fulfills the author instruction based on the assembled manuscript context below.',
  'Respect all rules in RULES.md, stay faithful to character settings and outline continuity, and output clean story prose without tool-call narration or meta commentary unless explicitly asked.',
].join('\n');

export interface AssembledPrompt {
  system: string;
  /** Transparent message list for AuditEntry (includes assembled system/context + user messages; never contains API keys). */
  auditMessages: ChatMessage[];
}

/**
 * Deep module responsible for assembling runtime prompts:
 * - Auto-injects project `RULES.md` in both `agent` and `write` modes.
 * - In `write` mode, deterministically builds ordered context:
 *   1) RULES.md
 *   2) outline.md (unless `includeOutline === false`)
 *   3) wiki docs (explicit `wikiPaths` or auto-matched against active chapter + user prompt)
 *   4) previous chapter tail (~1,500 chars, unless `includePrevChapterTail === false`) + active chapter tail
 */
export class ContextAssembler {
  static assembleAgentPrompt(req: ChatRequest, store: ProjectStore): AssembledPrompt {
    const sections: string[] = [AGENT_BASE_SYSTEM_PROMPT];

    const rules = store.getRules();
    if (rules) {
      sections.push(`## Project Rules (RULES.md)\n\n${rules}`);
    }

    if (req.activeChapterId) {
      sections.push(`Active chapter currently open in editor: ${req.activeChapterId}`);
    }

    const system = sections.join('\n\n');
    return {
      system,
      auditMessages: buildAuditMessages(system, req.messages),
    };
  }

  static assembleWritePrompt(req: ChatRequest, store: ProjectStore): AssembledPrompt {
    const opts = req.writeContext;
    const sections: string[] = [WRITE_BASE_SYSTEM_PROMPT];

    // 1) RULES.md (always injected when present)
    const rules = store.getRules();
    if (rules) {
      sections.push(`## 创作规则（RULES.md）\n\n${rules}`);
    }

    // 2) outline.md (included by default unless explicitly false)
    if (opts?.includeOutline !== false) {
      const outline = store.getOutline();
      if (outline.content.trim().length > 0) {
        sections.push(`## 全书大纲（outline.md）\n\n${outline.content.trim()}`);
      }
    }

    // Resolve active & previous chapters upfront so wiki auto-matching can inspect active chapter
    const chapters = store.listChapters();
    const activeIndex = req.activeChapterId
      ? chapters.findIndex((c) => c.id === req.activeChapterId)
      : -1;
    const activeChapter = activeIndex >= 0 ? store.getChapter(chapters[activeIndex]!.id) : null;
    const prevChapter =
      activeIndex > 0 && opts?.includePrevChapterTail !== false
        ? store.getChapter(chapters[activeIndex - 1]!.id)
        : null;

    // 3) wiki/**/*.md (explicit wikiPaths OR auto-matched)
    const wikiDocs = selectWikiDocs(store, opts?.wikiPaths, activeChapter?.content ?? '', req.messages);
    if (wikiDocs.length > 0) {
      const renderedWiki = wikiDocs
        .map((doc) => `### ${doc.title}（wiki/${doc.path}）\n\n${doc.content.trim()}`)
        .join('\n\n---\n\n');
      sections.push(`## 相关设定卡（wiki）\n\n${renderedWiki}`);
    }

    // 4) Previous chapter tail (~1,500 chars) + current chapter tail (default 12,000 chars)
    if (prevChapter && prevChapter.content.trim().length > 0) {
      const tail = sliceTail(prevChapter.content.trim(), DEFAULT_PREV_CHAPTER_TAIL_CHARS);
      sections.push(`## 上一章尾部衔接（${prevChapter.meta.title}）\n\n${tail}`);
    }

    if (activeChapter && activeChapter.content.trim().length > 0) {
      const maxChars = opts?.maxChapterChars ?? DEFAULT_MAX_CHAPTER_CHARS;
      const chapterBody = sliceTail(activeChapter.content.trim(), maxChars);
      sections.push(`## 当前章节正文（${activeChapter.meta.title}）\n\n${chapterBody}`);
    }

    const system = sections.join('\n\n');
    return {
      system,
      auditMessages: buildAuditMessages(system, req.messages),
    };
  }
}

function selectWikiDocs(
  store: ProjectStore,
  explicitPaths: string[] | undefined,
  activeChapterContent: string,
  messages: ChatMessage[],
): WikiDoc[] {
  const allWiki = store.listWiki();
  if (allWiki.length === 0) {
    return [];
  }

  if (explicitPaths && explicitPaths.length > 0) {
    const normalizedTargets = new Set(
      explicitPaths.map((raw) => {
        const posix = raw.replaceAll('\\', '/').replace(/^\.\//, '');
        return posix.startsWith('wiki/') ? posix.slice('wiki/'.length) : posix;
      }),
    );
    return allWiki.filter((doc) => normalizedTargets.has(doc.path));
  }

  // Auto-match by title, primary name before punctuation, or filename stem
  const latestUserText = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const corpus = `${activeChapterContent}\n${latestUserText}`.toLowerCase();
  if (!corpus.trim()) {
    return [];
  }

  return allWiki.filter((doc) => {
    const keys = extractMatchKeys(doc);
    return keys.some((key) => corpus.includes(key));
  });
}

function extractMatchKeys(doc: WikiDoc): string[] {
  const keys = new Set<string>();
  const addKey = (raw: string): void => {
    const cleaned = raw.trim().toLowerCase();
    if (Array.from(cleaned).length >= 2) {
      keys.add(cleaned);
    }
  };

  addKey(doc.title);

  // Split out primary name before parenthetical / subtitle delimiters, e.g. "刘备（字玄德）" -> "刘备"
  const primary = doc.title.split(/[（(：:—\-|｜]/)[0];
  if (primary) {
    addKey(primary);
  }

  // Also capture courtesy name / alias inside parentheses like "（字玄德）" -> "玄德"
  const courtesyMatch = doc.title.match(/[（(]字([^）)，,、\s]{1,4})/);
  if (courtesyMatch?.[1]) {
    addKey(courtesyMatch[1]);
  }

  // Filename stem (e.g. "lin-yuan" or "霜月剑诀")
  const filename = doc.path.split('/').pop() ?? '';
  const stem = filename.endsWith('.md') ? filename.slice(0, -3) : filename;
  if (stem && stem !== 'setting' && stem !== 'index' && stem !== 'readme') {
    addKey(stem);
  }

  return [...keys];
}

function sliceTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `...(前文已截断，保留末尾 ${maxChars} 字)...\n\n${text.slice(-maxChars)}`;
}

function buildAuditMessages(systemPrompt: string, userMessages: ChatMessage[]): ChatMessage[] {
  return [
    {
      id: 'assembled-system',
      role: 'system',
      content: systemPrompt,
    },
    ...userMessages,
  ];
}
