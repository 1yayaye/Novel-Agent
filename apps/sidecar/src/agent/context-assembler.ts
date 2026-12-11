import {
  ContextPreviewResponseSchema,
  ContextPreviewSectionSchema,
  type ChatMessage,
  type ChatMode,
  type ContextPreviewResponse,
  type ContextPreviewSection,
  type WikiDoc,
  type WriteContextOptions,
} from '@novel-agent/protocol';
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

export interface AssembleContextInput {
  mode: ChatMode;
  messages: ChatMessage[];
  activeChapterId?: string;
  writeContext?: WriteContextOptions;
}

export interface AssembledContext {
  /** Validated preview payload shared identically by POST /context/preview and ChatEngine.runChat. */
  preview: ContextPreviewResponse;
  /** Exact system prompt sent to streamText. */
  system: string;
  /** Transparent message list for AuditEntry (includes assembled system/context + user messages; never contains API keys). */
  auditMessages: ChatMessage[];
}

/**
 * Single source of truth for runtime prompt assembly across both `POST /context/preview`
 * and `ChatEngine.runChat`:
 * - Auto-injects project `RULES.md` in both `agent` and `write` modes.
 * - In `write` mode, deterministically builds ordered sections:
 *   1) system instructions
 *   2) RULES.md
 *   3) outline.md (unless `includeOutline === false`)
 *   4) wiki docs (explicit `wikiPaths` or auto-matched against active chapter + user prompt)
 *   5) previous chapter tail (~1,500 chars, unless `includePrevChapterTail === false`)
 *   6) active chapter tail (`maxChapterChars ?? 12000`)
 */
export class ContextAssembler {
  static assemble(input: AssembleContextInput, store: ProjectStore): AssembledContext {
    return input.mode === 'write'
      ? assembleWriteContext(input, store)
      : assembleAgentContext(input, store);
  }
}

function assembleAgentContext(
  input: AssembleContextInput,
  store: ProjectStore,
): AssembledContext {
  const sections: ContextPreviewSection[] = [
    makeSection({
      id: 'system-base',
      label: 'Agent 系统指令',
      kind: 'system',
      content: AGENT_BASE_SYSTEM_PROMPT,
    }),
  ];

  const rules = store.getRules();
  if (rules) {
    sections.push(
      makeSection({
        id: 'rules',
        label: '创作规则（RULES.md）',
        kind: 'rules',
        path: 'RULES.md',
        content: `## Project Rules (RULES.md)\n\n${rules}`,
      }),
    );
  }

  if (input.activeChapterId) {
    const activeMeta = store.listChapters().find((c) => c.id === input.activeChapterId);
    sections.push(
      makeSection({
        id: 'active-chapter-ref',
        label: activeMeta ? `当前打开章节：${activeMeta.title}` : `当前打开章节：${input.activeChapterId}`,
        kind: 'system',
        path: activeMeta ? `chapters/${activeMeta.filename}` : undefined,
        content: `Active chapter currently open in editor: ${input.activeChapterId}`,
      }),
    );
  }

  return finalizeAssembledContext('agent', sections, [], input.messages);
}

function assembleWriteContext(
  input: AssembleContextInput,
  store: ProjectStore,
): AssembledContext {
  const opts = input.writeContext;
  const sections: ContextPreviewSection[] = [
    makeSection({
      id: 'system-base',
      label: '写作模式系统指令',
      kind: 'system',
      content: WRITE_BASE_SYSTEM_PROMPT,
    }),
  ];

  // 1) RULES.md (always injected when present)
  const rules = store.getRules();
  if (rules) {
    sections.push(
      makeSection({
        id: 'rules',
        label: '创作规则（RULES.md）',
        kind: 'rules',
        path: 'RULES.md',
        content: `## 创作规则（RULES.md）\n\n${rules}`,
      }),
    );
  }

  // 2) outline.md (included by default unless explicitly false)
  if (opts?.includeOutline !== false) {
    const outline = store.getOutline();
    if (outline.content.trim().length > 0) {
      sections.push(
        makeSection({
          id: 'outline',
          label: '全书大纲（outline.md）',
          kind: 'outline',
          path: 'outline.md',
          content: `## 全书大纲（outline.md）\n\n${outline.content.trim()}`,
        }),
      );
    }
  }

  // Resolve active & previous chapters upfront so wiki auto-matching can inspect active chapter
  const chapters = store.listChapters();
  const activeIndex = input.activeChapterId
    ? chapters.findIndex((c) => c.id === input.activeChapterId)
    : -1;
  const activeChapter = activeIndex >= 0 ? store.getChapter(chapters[activeIndex]!.id) : null;
  const prevChapter =
    activeIndex > 0 && opts?.includePrevChapterTail !== false
      ? store.getChapter(chapters[activeIndex - 1]!.id)
      : null;

  // 3) wiki/**/*.md (explicit wikiPaths OR auto-matched)
  const wikiDocs = selectWikiDocs(
    store,
    opts?.wikiPaths,
    activeChapter?.content ?? '',
    input.messages,
  );
  const matchedWikiPaths: string[] = [];
  for (const doc of wikiDocs) {
    const fullRelPath = `wiki/${doc.path}`;
    matchedWikiPaths.push(fullRelPath);
    sections.push(
      makeSection({
        id: `wiki:${doc.path}`,
        label: `设定卡：${doc.title}`,
        kind: 'wiki',
        path: fullRelPath,
        content: `## 相关设定卡：${doc.title}（${fullRelPath}）\n\n${doc.content.trim()}`,
      }),
    );
  }

  // 4) Previous chapter tail (~1,500 chars) + current chapter tail (default 12,000 chars)
  if (prevChapter && prevChapter.content.trim().length > 0) {
    const tail = sliceTail(prevChapter.content.trim(), DEFAULT_PREV_CHAPTER_TAIL_CHARS);
    sections.push(
      makeSection({
        id: 'prev-chapter',
        label: `上一章尾部衔接：${prevChapter.meta.title}`,
        kind: 'prev-chapter',
        path: `chapters/${prevChapter.meta.filename}`,
        content: `## 上一章尾部衔接（${prevChapter.meta.title}）\n\n${tail}`,
      }),
    );
  }

  if (activeChapter && activeChapter.content.trim().length > 0) {
    const maxChars = opts?.maxChapterChars ?? DEFAULT_MAX_CHAPTER_CHARS;
    const chapterBody = sliceTail(activeChapter.content.trim(), maxChars);
    sections.push(
      makeSection({
        id: 'active-chapter',
        label: `当前章节正文：${activeChapter.meta.title}`,
        kind: 'chapter',
        path: `chapters/${activeChapter.meta.filename}`,
        content: `## 当前章节正文（${activeChapter.meta.title}）\n\n${chapterBody}`,
      }),
    );
  }

  return finalizeAssembledContext('write', sections, matchedWikiPaths, input.messages);
}

function finalizeAssembledContext(
  mode: ChatMode,
  sections: ContextPreviewSection[],
  matchedWikiPaths: string[],
  messages: ChatMessage[],
): AssembledContext {
  const systemPrompt = sections.map((s) => s.content).join('\n\n');
  const messageChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  const totalChars = systemPrompt.length + messageChars;
  const estimatedTokens =
    estimateMixedTokens(systemPrompt) +
    messages.reduce((sum, m) => sum + estimateMixedTokens(m.content), 0);

  const preview = ContextPreviewResponseSchema.parse({
    mode,
    systemPrompt,
    sections,
    matchedWikiPaths,
    messages,
    totalChars,
    estimatedTokens,
  });

  return {
    preview,
    system: systemPrompt,
    auditMessages: buildAuditMessages(systemPrompt, messages),
  };
}

function makeSection(input: {
  id: string;
  label: string;
  kind: ContextPreviewSection['kind'];
  path?: string;
  content: string;
}): ContextPreviewSection {
  return ContextPreviewSectionSchema.parse({
    id: input.id,
    label: input.label,
    kind: input.kind,
    path: input.path,
    chars: input.content.length,
    content: input.content,
  });
}

/**
 * Estimates tokens for mixed Chinese/English prose:
 * CJK ideographs & fullwidth punctuation ~0.65 tokens/char; ASCII/other ~0.25 tokens/char.
 */
export function estimateMixedTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isCjk =
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xff00 && code <= 0xffef);
    if (isCjk) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.ceil(cjkCount * 0.65 + otherCount * 0.25);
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

  const primary = doc.title.split(/[（(：:—\-|｜]/)[0];
  if (primary) {
    addKey(primary);
  }

  const courtesyMatch = doc.title.match(/[（(]字([^）)，,、\s]{1,4})/);
  if (courtesyMatch?.[1]) {
    addKey(courtesyMatch[1]);
  }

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
