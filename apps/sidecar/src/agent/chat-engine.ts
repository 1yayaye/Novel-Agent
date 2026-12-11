import crypto from 'node:crypto';
import { streamText, tool, type CoreMessage } from 'ai';
import { z } from 'zod';
import {
  AuditEntrySchema,
  type AuditEntry,
  type ChatRequest,
  type SseEvent,
  type TokenUsage,
  type ToolCallRecord,
} from '@novel-agent/protocol';
import type { GrepMatch, ProjectStore } from '../storage/project-store.js';
import type { SearchHit } from '../storage/index-db.js';
import { ContextAssembler } from './context-assembler.js';
import { resolveLanguageModel, type ModelResolver } from './model-factory.js';

export const MAX_TOOL_OUTPUT_CHARS = 12_000;

export interface ChatEngineOptions {
  modelResolver?: ModelResolver;
  maxToolOutputChars?: number;
}

/**
 * Orchestrates dual-mode Vercel AI SDK streaming (`agent` multi-step tools vs
 * `write` single-turn direct prose), SSE event emission, per-session abort control,
 * and transparent per-request audit logging.
 */
export class ChatEngine {
  private readonly modelResolver: ModelResolver;
  private readonly maxToolOutputChars: number;
  private readonly activeSessions = new Map<string, AbortController>();

  constructor(options: ChatEngineOptions = {}) {
    this.modelResolver = options.modelResolver ?? resolveLanguageModel;
    this.maxToolOutputChars = options.maxToolOutputChars ?? MAX_TOOL_OUTPUT_CHARS;
  }

  abort(sessionId: string): boolean {
    const controller = this.activeSessions.get(sessionId);
    if (!controller) {
      return false;
    }
    controller.abort(new Error('Generation aborted by user'));
    return true;
  }

  abortAll(reason = 'Project closed or switched'): number {
    let count = 0;
    for (const controller of this.activeSessions.values()) {
      controller.abort(new Error(reason));
      count += 1;
    }
    return count;
  }

  async runChat(
    req: ChatRequest,
    store: ProjectStore,
    emit: (event: SseEvent) => void,
    externalSignal?: AbortSignal,
  ): Promise<void> {
    const startedAt = Date.now();
    const previous = this.activeSessions.get(req.sessionId);
    if (previous) {
      previous.abort(new Error('Superseded by newer chat request'));
    }

    const controller = new AbortController();
    this.activeSessions.set(req.sessionId, controller);

    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason ?? new Error('Client disconnected'));
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const toolCallMap = new Map<string, ToolCallRecord>();
    const toolCalls: ToolCallRecord[] = [];
    let usage: TokenUsage | undefined;
    let finishReason: string | undefined;
    let errorMessage: string | undefined;
    let assistantText = '';
    let assistantReasoning = '';

    const scrubSecret = (raw: string): string => {
      const secret = req.modelConfig.apiKey;
      if (secret && secret.length > 0) {
        return raw.replaceAll(secret, '[REDACTED]');
      }
      return raw;
    };

    const mode = req.mode ?? 'agent';
    let auditMessages = req.messages;

    try {
      store.saveChatMessages(req.sessionId, req.messages);

      const assembled = ContextAssembler.assemble(
        {
          mode,
          messages: req.messages,
          activeChapterId: req.activeChapterId,
          writeContext: req.writeContext,
        },
        store,
      );
      auditMessages = assembled.auditMessages;

      const model = this.modelResolver(req.modelConfig);
      const coreMessages = toCoreMessages(req.messages);

      const result =
        mode === 'write'
          ? streamText({
              model,
              system: assembled.system,
              messages: coreMessages,
              maxSteps: 1,
              temperature: req.modelConfig.temperature,
              maxTokens: req.modelConfig.maxTokens,
              abortSignal: controller.signal,
            })
          : streamText({
              model,
              system: assembled.system,
              messages: coreMessages,
              tools: buildAgentTools(store, emit, this.maxToolOutputChars),
              maxSteps: 8,
              temperature: req.modelConfig.temperature,
              maxTokens: req.modelConfig.maxTokens,
              abortSignal: controller.signal,
            });

      for await (const part of result.fullStream) {
        switch (part.type) {
          case 'text-delta': {
            assistantText += part.textDelta;
            emit({ type: 'text-delta', delta: part.textDelta });
            break;
          }
          case 'reasoning': {
            assistantReasoning += part.textDelta;
            emit({ type: 'reasoning-delta', delta: part.textDelta });
            break;
          }
          case 'tool-call': {
            const record: ToolCallRecord = {
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              args: part.args,
            };
            toolCallMap.set(part.toolCallId, record);
            toolCalls.push(record);
            emit({
              type: 'tool-call',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              args: part.args,
            });
            break;
          }
          case 'tool-result': {
            const isError = isErrorToolResult(part.result);
            const existing = toolCallMap.get(part.toolCallId);
            if (existing) {
              existing.result = part.result;
              if (isError) {
                existing.isError = true;
              }
            } else {
              toolCalls.push({
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                args: part.args,
                result: part.result,
                isError: isError || undefined,
              });
            }
            emit({
              type: 'tool-result',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              result: part.result,
              isError: isError || undefined,
            });
            break;
          }
          case 'finish': {
            finishReason = part.finishReason;
            usage = normalizeUsage(part.usage);
            break;
          }
          case 'error': {
            errorMessage = scrubSecret(formatError(part.error));
            break;
          }
          default:
            break;
        }
      }

      if (!store.isClosed() && (assistantText.length > 0 || assistantReasoning.length > 0)) {
        store.saveChatMessages(req.sessionId, [
          {
            id: req.assistantMessageId ?? crypto.randomUUID(),
            role: 'assistant',
            content: assistantText,
            reasoning: assistantReasoning || undefined,
            createdAt: new Date().toISOString(),
          },
        ]);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        finishReason = 'aborted';
        errorMessage = 'Aborted';
      } else {
        errorMessage = scrubSecret(formatError(err));
      }
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeSessions.get(req.sessionId) === controller) {
        this.activeSessions.delete(req.sessionId);
      }
    }

    const auditEntry: AuditEntry = AuditEntrySchema.parse({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      provider: req.modelConfig.provider,
      model: req.modelConfig.model,
      requestMessages: auditMessages,
      toolCalls,
      usage,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: errorMessage,
    });

    if (!store.isClosed()) {
      try {
        store.recordAudit(auditEntry);
      } catch (err) {
        if (!store.isClosed()) {
          process.stderr.write(`[sidecar] failed to record audit: ${formatError(err)}\n`);
        }
      }
    }
    emit({ type: 'audit-entry', entry: auditEntry });

    if (errorMessage && finishReason !== 'aborted') {
      emit({ type: 'error', code: 'MODEL_ERROR', message: errorMessage });
      return;
    }

    emit({
      type: 'done',
      finishReason: finishReason ?? (controller.signal.aborted ? 'aborted' : 'stop'),
      usage,
    });
  }
}

function buildAgentTools(
  store: ProjectStore,
  emit: (event: SseEvent) => void,
  maxToolOutputChars: number,
) {
  return {
    list_chapters: tool({
      description: 'List all chapters in the novel project in reading order with metadata.',
      parameters: z.object({}),
      execute: async () => {
        return { chapters: store.listChapters() };
      },
    }),

    read_chapter: tool({
      description:
        'Read a chapter with 1-based line numbers. Supports optional startLine/endLine pagination for long chapters.',
      parameters: z.object({
        chapterId: z.string().min(1).describe('Chapter ID from list_chapters'),
        startLine: z.number().int().min(1).optional().describe('1-based starting line number (inclusive)'),
        endLine: z.number().int().min(1).optional().describe('1-based ending line number (inclusive)'),
      }),
      execute: async ({ chapterId, startLine, endLine }) => {
        try {
          const doc = store.getChapter(chapterId);
          return formatNumberedChapterSlice(doc, startLine, endLine, maxToolOutputChars);
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    create_chapter: tool({
      description:
        'Create a brand-new chapter file (chapters/NNN-chapter.md), register it in novel.json, and notify the UI.',
      parameters: z.object({
        title: z.string().min(1).describe('Title of the new chapter'),
        content: z.string().optional().describe('Optional initial Markdown content'),
      }),
      execute: async ({ title, content }) => {
        try {
          const created = store.createChapter({ title, content });
          emit({ type: 'chapter-created', chapter: created.meta });
          return { chapter: created.meta };
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    search_book: tool({
      description:
        'Full-text search (SQLite FTS5) across chapters, outline, rules, and wiki notes. Supports Chinese and English.',
      parameters: z.object({
        query: z.string().min(1).describe('Search keywords or phrase'),
        limit: z.number().int().min(1).max(30).optional().describe('Max number of results'),
      }),
      execute: async ({ query, limit }) => {
        try {
          const hits = store.searchBook(query, limit ?? 10);
          return truncateSearchHits(query, hits, maxToolOutputChars);
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    grep_book: tool({
      description:
        'Exact substring or regex line search across project Markdown files (never scans .novel/). Returns line numbers and optional context lines.',
      parameters: z.object({
        pattern: z.string().min(1).describe('Literal substring or regex pattern to match'),
        isRegex: z.boolean().optional().describe('Treat pattern as a regular expression when true'),
        scope: z
          .enum(['all', 'chapters', 'wiki', 'outline'])
          .optional()
          .describe('Restrict scan scope (default: all)'),
        contextLines: z
          .number()
          .int()
          .min(0)
          .max(3)
          .optional()
          .describe('Number of surrounding context lines before/after each match (0..3)'),
        maxMatches: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum matches returned (1..50)'),
      }),
      execute: async ({ pattern, isRegex, scope, contextLines, maxMatches }) => {
        try {
          const raw = store.grepBook({ pattern, isRegex, scope, contextLines, maxMatches });
          return truncateGrepResult(raw, maxToolOutputChars);
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    list_docs: tool({
      description:
        'List all non-chapter project documents: outline.md, RULES.md (if present), and wiki/**/*.md with title, wordCount, and kind.',
      parameters: z.object({}),
      execute: async () => {
        return { docs: store.listDocs() };
      },
    }),

    propose_chapter_edit: tool({
      description:
        'Propose a revision to a chapter. NEVER writes to disk directly; produces a structured ChapterSuggestion for inline author approval.',
      parameters: z.object({
        chapterId: z.string().min(1).describe('Target chapter ID'),
        originalText: z
          .string()
          .describe('Exact excerpt in the chapter to replace (empty string to append)'),
        proposedText: z.string().describe('Proposed replacement text'),
        rationale: z.string().min(1).describe('Concise explanation of why this edit improves the prose'),
      }),
      execute: async ({ chapterId, originalText, proposedText, rationale }) => {
        try {
          const suggestion = store.createSuggestion({
            chapterId,
            originalText,
            proposedText,
            rationale,
          });
          emit({ type: 'suggestion-created', suggestion });
          return { suggestion };
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    read_doc: tool({
      description:
        'Read outline.md, RULES.md, or a wiki Markdown file (e.g. "outline.md", "RULES.md", or "wiki/characters/hero.md").',
      parameters: z.object({
        path: z.string().min(1).describe('Project-relative path: outline.md, RULES.md, or wiki/**/*.md'),
      }),
      execute: async ({ path: targetPath }) => {
        try {
          const doc = store.readDoc(targetPath);
          return truncateDocContent(doc, maxToolOutputChars);
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    patch_doc: tool({
      description:
        'Targeted exact-match edit on outline.md, RULES.md, or wiki/**/*.md (NEVER chapters/). Fails if oldText is missing or ambiguous; snapshots before writing.',
      parameters: z.object({
        path: z.string().min(1).describe('Project-relative path: outline.md, RULES.md, or wiki/**/*.md'),
        oldText: z.string().min(1).describe('Exact unique text snippet to replace'),
        newText: z.string().describe('Replacement text'),
        summary: z.string().optional().describe('Short summary of the change for the Undo pill'),
      }),
      execute: async ({ path: targetPath, oldText, newText, summary }) => {
        try {
          const written = store.patchDoc(targetPath, oldText, newText, summary);
          emit({
            type: 'doc-updated',
            targetPath: written.targetPath,
            snapshotId: written.snapshotId,
            summary: written.summary,
          });
          return {
            ok: true,
            targetPath: written.targetPath,
            snapshotId: written.snapshotId,
            updatedAt: written.updatedAt,
          };
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    write_doc: tool({
      description:
        'Write outline.md, RULES.md, or a wiki Markdown document (wiki/**/*.md ONLY). Automatically creates a pre-write snapshot for one-click undo.',
      parameters: z.object({
        path: z.string().min(1).describe('Project-relative path: outline.md, RULES.md, or wiki/**/*.md'),
        content: z.string().describe('Full Markdown content to write'),
        summary: z.string().optional().describe('Short summary of the change for the Undo pill'),
      }),
      execute: async ({ path: targetPath, content, summary }) => {
        try {
          const written = store.writeDoc(targetPath, content, summary);
          emit({
            type: 'doc-updated',
            targetPath: written.targetPath,
            snapshotId: written.snapshotId,
            summary: written.summary,
          });
          return {
            ok: true,
            targetPath: written.targetPath,
            snapshotId: written.snapshotId,
            updatedAt: written.updatedAt,
          };
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),
  };
}

function formatNumberedChapterSlice(
  doc: ReturnType<ProjectStore['getChapter']>,
  startLine: number | undefined,
  endLine: number | undefined,
  maxChars: number,
) {
  const lines = doc.content.split(/\r?\n/);
  const totalLines = lines.length;
  const effectiveStart = Math.max(1, Math.min(totalLines, startLine ?? 1));
  const requestedEnd = Math.max(effectiveStart, Math.min(totalLines, endLine ?? totalLines));

  const outLines: string[] = [];
  let charCount = 0;
  let lastLineIncluded = effectiveStart - 1;
  let charTruncated = false;

  for (let lineNo = effectiveStart; lineNo <= requestedEnd; lineNo++) {
    const formatted = `${lineNo}| ${lines[lineNo - 1] ?? ''}`;
    const addition = outLines.length === 0 ? formatted.length : formatted.length + 1;

    if (charCount + addition > maxChars) {
      if (outLines.length === 0) {
        const remaining = Math.max(1, maxChars);
        outLines.push(`${formatted.slice(0, remaining)}...`);
        lastLineIncluded = lineNo;
      }
      charTruncated = true;
      break;
    }

    outLines.push(formatted);
    charCount += addition;
    lastLineIncluded = lineNo;
  }

  const hasMoreAfter = lastLineIncluded < totalLines;
  const truncated = charTruncated || hasMoreAfter;
  const nextStart = Math.min(totalLines, lastLineIncluded + 1);
  const hint = charTruncated
    ? `输出已按 ${maxChars} 字上限截断（当前第 ${effectiveStart}-${lastLineIncluded} 行，共 ${totalLines} 行）。请传 startLine=${nextStart} 分页继续读取。`
    : hasMoreAfter
      ? `当前返回第 ${effectiveStart}-${lastLineIncluded} 行，共 ${totalLines} 行。可传 startLine=${nextStart} 继续读取后续内容。`
      : undefined;

  return {
    meta: doc.meta,
    content: outLines.join('\n'),
    startLine: effectiveStart,
    endLine: lastLineIncluded,
    totalLines,
    truncated,
    ...(hint ? { hint } : {}),
  };
}

function truncateDocContent(
  doc: { path: string; content: string; updatedAt: string },
  maxChars: number,
) {
  const totalChars = doc.content.length;
  if (totalChars <= maxChars) {
    return {
      ...doc,
      totalChars,
      truncated: false,
    };
  }
  return {
    path: doc.path,
    content: doc.content.slice(0, maxChars),
    updatedAt: doc.updatedAt,
    totalChars,
    truncated: true,
    hint: `文档过长（共 ${totalChars} 字），已截断为前 ${maxChars} 字。如需定位具体片段请使用 grep_book。`,
  };
}

function truncateSearchHits(query: string, hits: SearchHit[], maxChars: number) {
  const kept: SearchHit[] = [];
  let charCount = 0;
  let truncated = false;

  for (const hit of hits) {
    const serializedLen = JSON.stringify(hit).length;
    if (kept.length > 0 && charCount + serializedLen > maxChars) {
      truncated = true;
      break;
    }
    if (kept.length === 0 && serializedLen > maxChars) {
      kept.push({
        ...hit,
        snippet: hit.snippet.slice(0, Math.max(200, maxChars - 200)),
      });
      truncated = hits.length > 1 || hit.snippet.length > maxChars;
      break;
    }
    kept.push(hit);
    charCount += serializedLen;
  }

  return {
    query,
    hits: kept,
    totalHits: hits.length,
    truncated,
    ...(truncated
      ? { hint: `检索结果已按 ${maxChars} 字上限截断，请缩小关键词或降低 limit 分页检索。` }
      : {}),
  };
}

function truncateGrepResult(
  raw: ReturnType<ProjectStore['grepBook']>,
  maxChars: number,
) {
  const kept: GrepMatch[] = [];
  let charCount = 0;
  let charTruncated = false;

  for (const match of raw.matches) {
    const serializedLen = JSON.stringify(match).length;
    if (kept.length > 0 && charCount + serializedLen > maxChars) {
      charTruncated = true;
      break;
    }
    if (kept.length === 0 && serializedLen > maxChars) {
      kept.push({
        ...match,
        line: match.line.slice(0, Math.max(200, maxChars - 300)),
        before: [],
        after: [],
      });
      charTruncated = true;
      break;
    }
    kept.push(match);
    charCount += serializedLen;
  }

  const truncated = raw.truncated || charTruncated;
  return {
    pattern: raw.pattern,
    scope: raw.scope,
    matches: kept,
    totalMatches: raw.totalMatches,
    truncated,
    ...(truncated
      ? {
          hint: `命中结果已截断（展示 ${kept.length}/${raw.totalMatches} 条），请缩小 scope、减少 contextLines 或调整 maxMatches 分页查看。`,
        }
      : {}),
  };
}

function toCoreMessages(messages: ChatRequest['messages']): CoreMessage[] {
  return messages.map((msg) => {
    if (msg.role === 'system' || msg.role === 'user' || msg.role === 'assistant') {
      return { role: msg.role, content: msg.content };
    }
    return { role: 'assistant', content: msg.content };
  });
}

function normalizeUsage(
  raw: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | undefined,
): TokenUsage | undefined {
  if (!raw) {
    return undefined;
  }
  const promptTokens = toNonNegativeInt(raw.promptTokens);
  const completionTokens = toNonNegativeInt(raw.completionTokens);
  const totalTokens = toNonNegativeInt(raw.totalTokens ?? promptTokens + completionTokens);
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return undefined;
  }
  return { promptTokens, completionTokens, totalTokens };
}

function toNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function isErrorToolResult(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'isError' in value &&
    (value as { isError?: unknown }).isError === true
  );
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
