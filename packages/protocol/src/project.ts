import { z } from 'zod';

export const ChapterMetaSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  filename: z.string().min(1),
  order: z.number().int().nonnegative(),
  wordCount: z.number().int().nonnegative().default(0),
  updatedAt: z.string().datetime(),
});
export type ChapterMeta = z.infer<typeof ChapterMetaSchema>;

export const ProjectInfoSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  rootPath: z.string().min(1),
  author: z.string().optional(),
  description: z.string().optional(),
  chapters: z.array(ChapterMetaSchema),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProjectInfo = z.infer<typeof ProjectInfoSchema>;

export const ChapterDocSchema = z.object({
  meta: ChapterMetaSchema,
  content: z.string(),
});
export type ChapterDoc = z.infer<typeof ChapterDocSchema>;

export const OutlineDocSchema = z.object({
  content: z.string(),
  updatedAt: z.string().datetime(),
});
export type OutlineDoc = z.infer<typeof OutlineDocSchema>;

export const WikiDocSchema = z.object({
  /** Path relative to the project's wiki/ directory (e.g. "characters/hero.md"). */
  path: z.string().min(1),
  category: z.string().min(1),
  title: z.string().min(1),
  content: z.string(),
  updatedAt: z.string().datetime(),
});
export type WikiDoc = z.infer<typeof WikiDocSchema>;

export const DocKindSchema = z.enum(['outline', 'wiki', 'rules']);
export type DocKind = z.infer<typeof DocKindSchema>;

export const DocEntrySchema = z.object({
  path: z.string().min(1),
  title: z.string().min(1),
  wordCount: z.number().int().nonnegative(),
  kind: DocKindSchema,
});
export type DocEntry = z.infer<typeof DocEntrySchema>;

export const CreateChapterRequestSchema = z.object({
  title: z.string().min(1),
  content: z.string().optional(),
});
export type CreateChapterRequest = z.infer<typeof CreateChapterRequestSchema>;

export const SnapshotEntrySchema = z.object({
  id: z.string().min(1),
  /** Project-relative path snapshotted before an Agent direct write (e.g. "outline.md"). */
  targetPath: z.string().min(1),
  createdAt: z.string().datetime(),
  reason: z.string().optional(),
  summary: z.string().optional(),
});
export type SnapshotEntry = z.infer<typeof SnapshotEntrySchema>;

export const UndoResultSchema = z.object({
  snapshotId: z.string().min(1),
  targetPath: z.string().min(1),
  restoredContent: z.string(),
  restoredAt: z.string().datetime(),
});
export type UndoResult = z.infer<typeof UndoResultSchema>;

/**
 * Single source of truth for novel word counting across sidecar and web:
 * counts each CJK ideograph plus each non-CJK whitespace-delimited word (excluding bare Markdown `#` heading markers).
 */
export function countNovelWords(content: string): number {
  const cjk = content.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g)?.length ?? 0;
  const nonCjk = content
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && !/^#+$/.test(token)).length;
  return cjk + nonCjk;
}
