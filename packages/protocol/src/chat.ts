import { z } from 'zod';
import {
  ModelProviderConfigSchema,
  ModelProviderTypeSchema,
  TokenUsageSchema,
} from './model.js';
import { ChapterMetaSchema } from './project.js';
import { ChapterSuggestionSchema } from './suggestion.js';

export const ChatRoleSchema = z.enum(['system', 'user', 'assistant', 'tool']);
export type ChatRole = z.infer<typeof ChatRoleSchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  role: ChatRoleSchema,
  content: z.string(),
  reasoning: z.string().optional(),
  createdAt: z.string().datetime().optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ToolCallRecordSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.unknown(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecordSchema>;

export const AuditEntrySchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().datetime(),
  provider: ModelProviderTypeSchema,
  model: z.string().min(1),
  requestMessages: z.array(ChatMessageSchema),
  toolCalls: z.array(ToolCallRecordSchema),
  usage: TokenUsageSchema.optional(),
  latencyMs: z.number().nonnegative(),
  error: z.string().optional(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const ChatModeSchema = z.enum(['agent', 'write']);
export type ChatMode = z.infer<typeof ChatModeSchema>;

export const WriteContextOptionsSchema = z.object({
  includeOutline: z.boolean().optional(),
  /** Explicit wiki paths to include; omitted lets the backend auto-match for the active chapter. */
  wikiPaths: z.array(z.string().min(1)).optional(),
  includePrevChapterTail: z.boolean().optional(),
  /** Positive integer character cap for chapter context; omitted uses backend default. */
  maxChapterChars: z.number().int().positive().optional(),
});
export type WriteContextOptions = z.infer<typeof WriteContextOptionsSchema>;

export const ChatRequestSchema = z.object({
  sessionId: z.string().min(1),
  messages: z.array(ChatMessageSchema).min(1),
  assistantMessageId: z.string().min(1).optional(),
  activeChapterId: z.string().min(1).optional(),
  modelConfig: ModelProviderConfigSchema,
  mode: ChatModeSchema.default('agent'),
  writeContext: WriteContextOptionsSchema.optional(),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const ContextPreviewSectionKindSchema = z.enum([
  'rules',
  'outline',
  'wiki',
  'prev-chapter',
  'chapter',
  'system',
]);
export type ContextPreviewSectionKind = z.infer<
  typeof ContextPreviewSectionKindSchema
>;

export const ContextPreviewSectionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: ContextPreviewSectionKindSchema,
  path: z.string().min(1).optional(),
  chars: z.number().int().nonnegative(),
  content: z.string(),
});
export type ContextPreviewSection = z.infer<typeof ContextPreviewSectionSchema>;

export const ContextPreviewRequestSchema = z.object({
  mode: ChatModeSchema.default('write'),
  messages: z.array(ChatMessageSchema),
  activeChapterId: z.string().min(1).optional(),
  writeContext: WriteContextOptionsSchema.optional(),
});
export type ContextPreviewRequest = z.infer<typeof ContextPreviewRequestSchema>;

export const ContextPreviewResponseSchema = z.object({
  mode: ChatModeSchema,
  systemPrompt: z.string(),
  sections: z.array(ContextPreviewSectionSchema),
  matchedWikiPaths: z.array(z.string()),
  messages: z.array(ChatMessageSchema),
  totalChars: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
});
export type ContextPreviewResponse = z.infer<
  typeof ContextPreviewResponseSchema
>;

export const SseEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text-delta'),
    delta: z.string(),
  }),
  z.object({
    type: z.literal('reasoning-delta'),
    delta: z.string(),
  }),
  z.object({
    type: z.literal('tool-call'),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    args: z.unknown(),
  }),
  z.object({
    type: z.literal('tool-result'),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    result: z.unknown(),
    isError: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('suggestion-created'),
    suggestion: ChapterSuggestionSchema,
  }),
  z.object({
    type: z.literal('doc-updated'),
    targetPath: z.string().min(1),
    snapshotId: z.string().min(1),
    summary: z.string().optional(),
  }),
  z.object({
    type: z.literal('chapter-created'),
    chapter: ChapterMetaSchema,
  }),
  z.object({
    type: z.literal('audit-entry'),
    entry: AuditEntrySchema,
  }),
  z.object({
    type: z.literal('done'),
    finishReason: z.string().optional(),
    usage: TokenUsageSchema.optional(),
  }),
  z.object({
    type: z.literal('error'),
    code: z.string().optional(),
    message: z.string().min(1),
  }),
]);
export type SseEvent = z.infer<typeof SseEventSchema>;

/** Serialize a validated SseEvent into a standard Server-Sent Events frame. */
export function encodeSseEvent(event: SseEvent): string {
  const validated = SseEventSchema.parse(event);
  return `event: ${validated.type}\ndata: ${JSON.stringify(validated)}\n\n`;
}

/** Parse a raw SSE `data:` JSON string into a validated SseEvent. */
export function parseSseEvent(rawJson: string): SseEvent {
  return SseEventSchema.parse(JSON.parse(rawJson));
}
