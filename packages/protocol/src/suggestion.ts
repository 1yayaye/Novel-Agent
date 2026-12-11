import { z } from 'zod';

export const SuggestionStatusSchema = z.enum(['pending', 'accepted', 'rejected']);
export type SuggestionStatus = z.infer<typeof SuggestionStatusSchema>;

/**
 * Structured chapter revision proposed by the Agent.
 * Chapters are never overwritten directly; the author reviews these inline.
 */
export const ChapterSuggestionSchema = z.object({
  id: z.string().min(1),
  chapterId: z.string().min(1),
  originalText: z.string(),
  proposedText: z.string(),
  rationale: z.string(),
  status: SuggestionStatusSchema,
  createdAt: z.string().datetime().optional(),
});
export type ChapterSuggestion = z.infer<typeof ChapterSuggestionSchema>;

export const ApplySuggestionRequestSchema = z.object({
  suggestionId: z.string().min(1),
  chapterId: z.string().min(1),
  decision: z.enum(['accept', 'reject']),
});
export type ApplySuggestionRequest = z.infer<typeof ApplySuggestionRequestSchema>;
