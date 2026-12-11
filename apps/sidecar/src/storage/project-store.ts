import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ChapterDocSchema,
  ChapterMetaSchema,
  ChapterSuggestionSchema,
  OutlineDocSchema,
  ProjectInfoSchema,
  UndoResultSchema,
  WikiDocSchema,
  type ApplySuggestionRequest,
  type AuditEntry,
  type ChapterDoc,
  type ChapterMeta,
  type ChapterSuggestion,
  type ChatMessage,
  type OutlineDoc,
  type ProjectInfo,
  type UndoResult,
  type WikiDoc,
} from '@novel-agent/protocol';
import { IndexDb, type IndexedDocument, type SearchHit } from './index-db.js';

export class PathSecurityError extends Error {
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'PathSecurityError';
  }
}

export class NotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

const NovelManifestSchema = ProjectInfoSchema.omit({ rootPath: true });
type NovelManifest = Omit<ProjectInfo, 'rootPath'>;

const SnapshotFileSchema = z.object({
  id: z.string().min(1),
  targetPath: z.string().min(1),
  createdAt: z.string().datetime(),
  existed: z.boolean(),
  previousContent: z.string(),
  reason: z.string().optional(),
  summary: z.string().optional(),
});
type SnapshotFile = z.infer<typeof SnapshotFileSchema>;

export interface WriteDocResult {
  targetPath: string;
  snapshotId: string;
  updatedAt: string;
  summary?: string;
}

export interface ApplySuggestionResult {
  suggestion: ChapterSuggestion;
  chapter: ChapterDoc;
}

/**
 * Deep module owning all file I/O, path sandboxing, layered write rules,
 * pre-write snapshots/undo, suggestions, and SQLite FTS5 indexing for a novel project.
 */
export class ProjectStore {
  readonly rootPath: string;
  private manifest: NovelManifest;
  private readonly indexDb: IndexDb;

  private constructor(rootPath: string, manifest: NovelManifest, indexDb: IndexDb) {
    this.rootPath = rootPath;
    this.manifest = manifest;
    this.indexDb = indexDb;
  }

  /**
   * Opens a novel project directory, initializing the standard layout from
   * `docs/architecture.md` if `novel.json` does not exist yet.
   */
  static open(rawDirPath: string): ProjectStore {
    const trimmed = rawDirPath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new PathSecurityError('Invalid project directory path.');
    }

    const resolvedDir = path.resolve(trimmed);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const canonicalRoot = fs.realpathSync(resolvedDir);

    fs.mkdirSync(path.join(canonicalRoot, 'chapters'), { recursive: true });
    fs.mkdirSync(path.join(canonicalRoot, 'wiki', 'characters'), { recursive: true });
    fs.mkdirSync(path.join(canonicalRoot, 'wiki', 'world'), { recursive: true });
    fs.mkdirSync(path.join(canonicalRoot, '.novel', 'snapshots'), { recursive: true });

    const outlineFile = path.join(canonicalRoot, 'outline.md');
    if (!fs.existsSync(outlineFile)) {
      fs.writeFileSync(outlineFile, '# 全书大纲\n\n', 'utf8');
    }

    const manifestFile = path.join(canonicalRoot, 'novel.json');
    let manifest: NovelManifest;
    if (fs.existsSync(manifestFile)) {
      const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as unknown;
      manifest = NovelManifestSchema.parse(raw);
    } else {
      manifest = initializeDefaultManifest(canonicalRoot);
      fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }

    const indexDb = new IndexDb(path.join(canonicalRoot, '.novel', 'index.db'));
    const store = new ProjectStore(canonicalRoot, manifest, indexDb);
    store.rebuildSearchIndex();
    return store;
  }

  getProjectInfo(): ProjectInfo {
    return ProjectInfoSchema.parse({
      ...this.manifest,
      rootPath: this.rootPath,
      chapters: this.listChapters(),
    });
  }

  listChapters(): ChapterMeta[] {
    return [...this.manifest.chapters].sort((a, b) => a.order - b.order);
  }

  getChapter(chapterId: string): ChapterDoc {
    assertSafeId(chapterId, 'chapterId');
    const meta = this.manifest.chapters.find((c) => c.id === chapterId);
    if (!meta) {
      throw new NotFoundError(`Chapter not found: ${chapterId}`);
    }
    const chapterPath = this.resolveSafePath(path.posix.join('chapters', meta.filename));
    if (!fs.existsSync(chapterPath)) {
      throw new NotFoundError(`Chapter file missing: ${meta.filename}`);
    }
    const content = fs.readFileSync(chapterPath, 'utf8');
    return ChapterDocSchema.parse({ meta, content });
  }

  /**
   * Direct chapter write reserved strictly for author edits (PUT /chapters/:id)
   * and author-approved Suggestion acceptance. Agent tools never call this.
   */
  saveChapter(chapterId: string, content: string): ChapterDoc {
    assertSafeId(chapterId, 'chapterId');
    const idx = this.manifest.chapters.findIndex((c) => c.id === chapterId);
    if (idx === -1) {
      throw new NotFoundError(`Chapter not found: ${chapterId}`);
    }
    const existing = this.manifest.chapters[idx]!;
    const chapterPath = this.resolveSafePath(path.posix.join('chapters', existing.filename));

    fs.writeFileSync(chapterPath, content, 'utf8');

    const now = new Date().toISOString();
    const updatedMeta: ChapterMeta = ChapterMetaSchema.parse({
      ...existing,
      wordCount: countNovelWords(content),
      updatedAt: now,
    });
    this.manifest.chapters[idx] = updatedMeta;
    this.manifest.updatedAt = now;
    this.persistManifest();

    this.indexDb.upsertDocument({
      docId: `chapter:${updatedMeta.id}`,
      docType: 'chapter',
      path: path.posix.join('chapters', updatedMeta.filename),
      title: updatedMeta.title,
      content,
      updatedAt: now,
    });

    return ChapterDocSchema.parse({ meta: updatedMeta, content });
  }

  getOutline(): OutlineDoc {
    const outlinePath = this.resolveSafePath('outline.md');
    if (!fs.existsSync(outlinePath)) {
      const now = new Date().toISOString();
      return OutlineDocSchema.parse({ content: '', updatedAt: now });
    }
    const content = fs.readFileSync(outlinePath, 'utf8');
    const stat = fs.statSync(outlinePath);
    return OutlineDocSchema.parse({
      content,
      updatedAt: stat.mtime.toISOString(),
    });
  }

  listWiki(): WikiDoc[] {
    const wikiRoot = this.resolveSafePath('wiki');
    if (!fs.existsSync(wikiRoot)) {
      return [];
    }
    const docs: WikiDoc[] = [];
    const walk = (dir: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        // Verify every discovered file remains inside canonical root (blocks symlink escapes).
        const relFromRoot = toPosixPath(path.relative(this.rootPath, full));
        this.resolveSafePath(relFromRoot);

        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const relFromWiki = toPosixPath(path.relative(wikiRoot, full));
          const segments = relFromWiki.split('/');
          const category = segments.length > 1 ? segments[0]! : 'general';
          const content = fs.readFileSync(full, 'utf8');
          const stat = fs.statSync(full);
          const title = extractMarkdownTitle(content, path.basename(entry.name, '.md'));
          docs.push(
            WikiDocSchema.parse({
              path: relFromWiki,
              category,
              title,
              content,
              updatedAt: stat.mtime.toISOString(),
            }),
          );
        }
      }
    };
    walk(wikiRoot);
    return docs.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Read an outline or wiki document (relative to project root, e.g. `outline.md` or `wiki/characters/hero.md`).
   * Rejects path traversal and internal `.novel/` access.
   */
  readDoc(targetPath: string): { path: string; content: string; updatedAt: string } {
    const normalized = normalizeRelativeDocPath(targetPath);
    if (!isAllowedAgentDocPath(normalized)) {
      throw new PathSecurityError(
        `Access denied for read_doc path "${targetPath}". Only outline.md and wiki/**/*.md are readable via read_doc.`,
      );
    }
    const fullPath = this.resolveSafePath(normalized);
    if (!fs.existsSync(fullPath)) {
      throw new NotFoundError(`Document not found: ${normalized}`);
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    const stat = fs.statSync(fullPath);
    return {
      path: normalized,
      content,
      updatedAt: stat.mtime.toISOString(),
    };
  }

  /**
   * Agent direct-write boundary: strictly restricted to `outline.md` and `wiki/` Markdown files.
   * Captures a pre-write snapshot in `.novel/snapshots/` before modifying disk.
   */
  writeDoc(targetPath: string, content: string, summary?: string): WriteDocResult {
    const normalized = normalizeRelativeDocPath(targetPath);
    if (!isAllowedAgentDocPath(normalized)) {
      throw new PathSecurityError(
        `Write denied for "${targetPath}". Agent write_doc is strictly restricted to outline.md and wiki/**/*.md.`,
      );
    }

    const fullPath = this.resolveSafePath(normalized);
    const existed = fs.existsSync(fullPath);
    const previousContent = existed ? fs.readFileSync(fullPath, 'utf8') : '';

    const snapshotId = crypto.randomUUID();
    const now = new Date().toISOString();
    const snapshot: SnapshotFile = SnapshotFileSchema.parse({
      id: snapshotId,
      targetPath: normalized,
      createdAt: now,
      existed,
      previousContent,
      reason: 'agent:write_doc',
      summary,
    });

    const snapshotPath = this.resolveSafePath(path.posix.join('.novel', 'snapshots', `${snapshotId}.json`));
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');

    // Ensure target parent exists inside wiki/ (re-verify path safety after mkdir).
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const verifiedTarget = this.resolveSafePath(normalized);
    fs.writeFileSync(verifiedTarget, content, 'utf8');

    this.indexSingleDoc(normalized, content, now);

    return {
      targetPath: normalized,
      snapshotId,
      updatedAt: now,
      summary,
    };
  }

  undoSnapshot(snapshotId: string): UndoResult {
    assertSafeId(snapshotId, 'snapshotId');
    const snapshotPath = this.resolveSafePath(path.posix.join('.novel', 'snapshots', `${snapshotId}.json`));
    if (!fs.existsSync(snapshotPath)) {
      throw new NotFoundError(`Snapshot not found: ${snapshotId}`);
    }

    const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as unknown;
    const snapshot = SnapshotFileSchema.parse(raw);

    const normalized = normalizeRelativeDocPath(snapshot.targetPath);
    if (!isAllowedAgentDocPath(normalized)) {
      throw new PathSecurityError(`Snapshot target path is not allowed: ${snapshot.targetPath}`);
    }

    const fullPath = this.resolveSafePath(normalized);
    const restoredAt = new Date().toISOString();

    if (snapshot.existed) {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, snapshot.previousContent, 'utf8');
      this.indexSingleDoc(normalized, snapshot.previousContent, restoredAt);
    } else {
      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { force: true });
      }
      this.indexDb.deleteDocument(docIdForPath(normalized));
    }

    return UndoResultSchema.parse({
      snapshotId: snapshot.id,
      targetPath: normalized,
      restoredContent: snapshot.existed ? snapshot.previousContent : '',
      restoredAt,
    });
  }

  /**
   * Creates a structured ChapterSuggestion without modifying the chapter file.
   */
  createSuggestion(input: {
    chapterId: string;
    originalText: string;
    proposedText: string;
    rationale: string;
  }): ChapterSuggestion {
    // Verify chapter exists without mutating it.
    this.getChapter(input.chapterId);

    const suggestion = ChapterSuggestionSchema.parse({
      id: crypto.randomUUID(),
      chapterId: input.chapterId,
      originalText: input.originalText,
      proposedText: input.proposedText,
      rationale: input.rationale,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    this.indexDb.saveSuggestion(suggestion);
    return suggestion;
  }

  applySuggestion(req: ApplySuggestionRequest): ApplySuggestionResult {
    assertSafeId(req.suggestionId, 'suggestionId');
    assertSafeId(req.chapterId, 'chapterId');

    const existing = this.indexDb.getSuggestion(req.suggestionId);
    if (!existing) {
      throw new NotFoundError(`Suggestion not found: ${req.suggestionId}`);
    }
    if (existing.chapterId !== req.chapterId) {
      throw new ConflictError(
        `Suggestion ${req.suggestionId} belongs to chapter ${existing.chapterId}, not ${req.chapterId}.`,
      );
    }
    if (existing.status !== 'pending') {
      throw new ConflictError(`Suggestion ${req.suggestionId} is already ${existing.status}.`);
    }

    if (req.decision === 'reject') {
      const rejected: ChapterSuggestion = ChapterSuggestionSchema.parse({
        ...existing,
        status: 'rejected',
      });
      this.indexDb.saveSuggestion(rejected);
      const chapter = this.getChapter(req.chapterId);
      return { suggestion: rejected, chapter };
    }

    const chapter = this.getChapter(req.chapterId);
    let nextContent: string;
    if (existing.originalText.length === 0) {
      nextContent = chapter.content + existing.proposedText;
    } else {
      const matchIndex = chapter.content.indexOf(existing.originalText);
      if (matchIndex === -1) {
        throw new ConflictError(
          'Cannot apply suggestion: originalText no longer matches current chapter content.',
        );
      }
      // Slice-based replacement avoids String.prototype.replace `$` pattern surprises.
      nextContent =
        chapter.content.slice(0, matchIndex) +
        existing.proposedText +
        chapter.content.slice(matchIndex + existing.originalText.length);
    }

    const updatedChapter = this.saveChapter(req.chapterId, nextContent);
    const accepted: ChapterSuggestion = ChapterSuggestionSchema.parse({
      ...existing,
      status: 'accepted',
    });
    this.indexDb.saveSuggestion(accepted);

    return { suggestion: accepted, chapter: updatedChapter };
  }

  searchBook(query: string, limit = 10): SearchHit[] {
    return this.indexDb.search(query, limit);
  }

  recordAudit(entry: AuditEntry): void {
    this.indexDb.insertAudit(entry);
  }

  listAudits(limit = 60): AuditEntry[] {
    return this.indexDb.listAudits(limit);
  }

  saveChatMessages(sessionId: string, messages: ChatMessage[]): void {
    this.indexDb.saveChatMessages(sessionId, messages);
  }

  rebuildSearchIndex(): void {
    const docs: IndexedDocument[] = [];

    for (const meta of this.listChapters()) {
      const chapterPath = this.resolveSafePath(path.posix.join('chapters', meta.filename));
      if (!fs.existsSync(chapterPath)) {
        continue;
      }
      const content = fs.readFileSync(chapterPath, 'utf8');
      docs.push({
        docId: `chapter:${meta.id}`,
        docType: 'chapter',
        path: path.posix.join('chapters', meta.filename),
        title: meta.title,
        content,
        updatedAt: meta.updatedAt,
      });
    }

    const outline = this.getOutline();
    docs.push({
      docId: 'outline',
      docType: 'outline',
      path: 'outline.md',
      title: '全书大纲',
      content: outline.content,
      updatedAt: outline.updatedAt,
    });

    for (const wiki of this.listWiki()) {
      docs.push({
        docId: `wiki:${wiki.path}`,
        docType: 'wiki',
        path: path.posix.join('wiki', wiki.path),
        title: wiki.title,
        content: wiki.content,
        updatedAt: wiki.updatedAt,
      });
    }

    this.indexDb.rebuildDocuments(docs);
  }

  /**
   * Resolves a project-relative path and guarantees it cannot escape `this.rootPath`,
   * including via `..`, absolute/UNC/drive paths, null bytes, or symlinks.
   */
  resolveSafePath(relativePath: string): string {
    if (!relativePath || relativePath.includes('\0')) {
      throw new PathSecurityError('Invalid empty or null-byte path.');
    }
    if (
      path.isAbsolute(relativePath) ||
      path.win32.isAbsolute(relativePath) ||
      /^[A-Za-z]:/.test(relativePath) ||
      relativePath.startsWith('\\\\')
    ) {
      throw new PathSecurityError(`Absolute path is forbidden: ${relativePath}`);
    }

    const resolved = path.resolve(this.rootPath, relativePath);
    assertWithinRoot(this.rootPath, resolved, relativePath);

    // Also guard against symlink escapes on the target or its closest existing ancestor.
    let probe = resolved;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) {
        break;
      }
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      assertWithinRoot(this.rootPath, realProbe, relativePath);
    }

    return resolved;
  }

  close(): void {
    this.indexDb.close();
  }

  private indexSingleDoc(normalizedPath: string, content: string, updatedAt: string): void {
    if (normalizedPath === 'outline.md') {
      this.indexDb.upsertDocument({
        docId: 'outline',
        docType: 'outline',
        path: 'outline.md',
        title: extractMarkdownTitle(content, '全书大纲'),
        content,
        updatedAt,
      });
      return;
    }

    if (normalizedPath.startsWith('wiki/')) {
      const wikiRel = normalizedPath.slice('wiki/'.length);
      this.indexDb.upsertDocument({
        docId: `wiki:${wikiRel}`,
        docType: 'wiki',
        path: normalizedPath,
        title: extractMarkdownTitle(content, path.posix.basename(wikiRel, '.md')),
        content,
        updatedAt,
      });
    }
  }

  private persistManifest(): void {
    const manifestPath = this.resolveSafePath('novel.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(this.manifest, null, 2)}\n`, 'utf8');
  }
}

function assertWithinRoot(canonicalRoot: string, candidate: string, originalInput: string): void {
  const rel = path.relative(canonicalRoot, candidate);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new PathSecurityError(`Path escapes project root: ${originalInput}`);
  }
}

export function assertSafeId(value: string, label: string): void {
  if (!value || value === '.' || value === '..' || !SAFE_ID_PATTERN.test(value)) {
    throw new PathSecurityError(`Invalid ${label}: ${value}`);
  }
}

function normalizeRelativeDocPath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new PathSecurityError('Invalid empty or null-byte document path.');
  }
  if (
    path.isAbsolute(rawPath) ||
    path.win32.isAbsolute(rawPath) ||
    /^[A-Za-z]:/.test(rawPath) ||
    rawPath.startsWith('\\\\')
  ) {
    throw new PathSecurityError(`Absolute path is forbidden: ${rawPath}`);
  }

  const unified = rawPath.replaceAll('\\', '/');
  const rawSegments = unified.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    throw new PathSecurityError(`Path traversal is forbidden: ${rawPath}`);
  }

  const normalized = path.posix.normalize(unified).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new PathSecurityError(`Invalid relative path: ${rawPath}`);
  }
  return normalized;
}

function isAllowedAgentDocPath(normalizedPosixPath: string): boolean {
  if (normalizedPosixPath === 'outline.md') {
    return true;
  }
  if (!normalizedPosixPath.startsWith('wiki/') || !normalizedPosixPath.endsWith('.md')) {
    return false;
  }
  const rest = normalizedPosixPath.slice('wiki/'.length);
  const basename = path.posix.basename(rest, '.md');
  return rest.length > 3 && basename.length > 0 && !rest.split('/').some((seg) => !seg || seg === '.' || seg === '..');
}

function docIdForPath(normalizedPosixPath: string): string {
  if (normalizedPosixPath === 'outline.md') {
    return 'outline';
  }
  return `wiki:${normalizedPosixPath.slice('wiki/'.length)}`;
}

function initializeDefaultManifest(canonicalRoot: string): NovelManifest {
  const now = new Date().toISOString();
  const chaptersDir = path.join(canonicalRoot, 'chapters');
  const existingMdFiles = fs
    .readdirSync(chaptersDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const chapters: ChapterMeta[] = [];

  if (existingMdFiles.length === 0) {
    const filename = '001-chapter.md';
    const initialContent = '# 第一章\n\n';
    fs.writeFileSync(path.join(chaptersDir, filename), initialContent, 'utf8');
    chapters.push({
      id: '001-chapter',
      title: '第一章',
      filename,
      order: 0,
      wordCount: countNovelWords(initialContent),
      updatedAt: now,
    });
  } else {
    existingMdFiles.forEach((filename, index) => {
      const content = fs.readFileSync(path.join(chaptersDir, filename), 'utf8');
      const stem = path.basename(filename, '.md');
      chapters.push({
        id: stem,
        title: extractMarkdownTitle(content, stem),
        filename,
        order: index,
        wordCount: countNovelWords(content),
        updatedAt: now,
      });
    });
  }

  return NovelManifestSchema.parse({
    id: crypto.randomUUID(),
    title: path.basename(canonicalRoot) || '未命名小说',
    chapters,
    createdAt: now,
    updatedAt: now,
  });
}

function countNovelWords(content: string): number {
  return content.replace(/\s+/g, '').length;
}

function extractMarkdownTitle(content: string, fallback: string): string {
  const match = content.match(/^#\s+(.+)$/m);
  const heading = match?.[1]?.trim();
  return heading && heading.length > 0 ? heading : fallback;
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}
