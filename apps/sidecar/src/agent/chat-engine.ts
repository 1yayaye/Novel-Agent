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
import type { ProjectStore } from '../storage/project-store.js';
import { resolveLanguageModel, type ModelResolver } from './model-factory.js';

export interface ChatEngineOptions {
  modelResolver?: ModelResolver;
}

const SYSTEM_PROMPT = [
  'You are Novel Agent, an AI co-writing assistant for long-form fiction.',
  'Follow the strict two-tier write safety boundary at all times:',
  '1. Chapter prose (chapters/*.md): NEVER overwrite chapters directly. Always use `propose_chapter_edit` to submit a structured suggestion with exact `originalText`, `proposedText`, and `rationale` for the author to review.',
  '2. Outline and worldbuilding (`outline.md` and `wiki/**/*.md`): You may read via `read_doc` and update directly via `write_doc`; every write automatically captures a pre-write snapshot so the author can one-click undo.',
  'Use `list_chapters`, `read_chapter`, `search_book`, and `read_doc` to ground every suggestion in the actual manuscript.',
].join('\n');

/**
 * Orchestrates multi-step Vercel AI SDK tool execution, SSE event emission,
 * per-session abort control, and per-request audit logging.
 */
export class ChatEngine {
  private readonly modelResolver: ModelResolver;
  private readonly activeSessions = new Map<string, AbortController>();

  constructor(options: ChatEngineOptions = {}) {
    this.modelResolver = options.modelResolver ?? resolveLanguageModel;
  }

  abort(sessionId: string): boolean {
    const controller = this.activeSessions.get(sessionId);
    if (!controller) {
      return false;
    }
    controller.abort(new Error('Generation aborted by user'));
    return true;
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

    try {
      store.saveChatMessages(req.sessionId, req.messages);

      const model = this.modelResolver(req.modelConfig);
      const tools = buildAgentTools(store, emit);
      const systemPrompt = req.activeChapterId
        ? `${SYSTEM_PROMPT}\n\nActive chapter currently open in editor: ${req.activeChapterId}`
        : SYSTEM_PROMPT;

      const result = streamText({
        model,
        system: systemPrompt,
        messages: toCoreMessages(req.messages),
        tools,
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

      if (assistantText.length > 0 || assistantReasoning.length > 0) {
        store.saveChatMessages(req.sessionId, [
          {
            id: crypto.randomUUID(),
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
      requestMessages: req.messages,
      toolCalls,
      usage,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: errorMessage,
    });

    store.recordAudit(auditEntry);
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

function buildAgentTools(store: ProjectStore, emit: (event: SseEvent) => void) {
  return {
    list_chapters: tool({
      description: 'List all chapters in the novel project in reading order with metadata.',
      parameters: z.object({}),
      execute: async () => {
        return { chapters: store.listChapters() };
      },
    }),

    read_chapter: tool({
      description: 'Read the full Markdown content and metadata of a chapter by its chapterId.',
      parameters: z.object({
        chapterId: z.string().min(1).describe('Chapter ID from list_chapters'),
      }),
      execute: async ({ chapterId }) => {
        try {
          return store.getChapter(chapterId);
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    search_book: tool({
      description:
        'Full-text search (SQLite FTS5) across chapters, outline, and wiki notes. Supports Chinese and English.',
      parameters: z.object({
        query: z.string().min(1).describe('Search keywords or phrase'),
        limit: z.number().int().min(1).max(30).optional().describe('Max number of results'),
      }),
      execute: async ({ query, limit }) => {
        try {
          const hits = store.searchBook(query, limit ?? 10);
          return { query, hits };
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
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
      description: 'Read outline.md or a wiki Markdown file (e.g. "outline.md" or "wiki/characters/hero.md").',
      parameters: z.object({
        path: z.string().min(1).describe('Project-relative path: outline.md or wiki/**/*.md'),
      }),
      execute: async ({ path: targetPath }) => {
        try {
          return store.readDoc(targetPath);
        } catch (err) {
          return { isError: true, error: formatError(err) };
        }
      },
    }),

    write_doc: tool({
      description:
        'Write outline.md or a wiki Markdown document (wiki/**/*.md ONLY). Automatically creates a pre-write snapshot for one-click undo.',
      parameters: z.object({
        path: z.string().min(1).describe('Project-relative path: outline.md or wiki/**/*.md'),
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
