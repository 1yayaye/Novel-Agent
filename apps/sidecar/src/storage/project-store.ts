import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ChapterDocSchema,
  ChapterMetaSchema,
  ChapterSuggestionSchema,
  DocEntrySchema,
  OutlineDocSchema,
  ProjectInfoSchema,
  UndoResultSchema,
  WikiDocSchema,
  countNovelWords,
  type ApplySuggestionRequest,
  type AuditEntry,
  type ChapterDoc,
  type ChapterMeta,
  type ChapterSuggestion,
  type ChatMessage,
  type CreateChapterRequest,
  type DocEntry,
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

export class InvalidPatternError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPatternError';
  }
}

export type GrepScope = 'all' | 'chapters' | 'wiki' | 'outline';

export interface GrepBookOptions {
  pattern: string;
  isRegex?: boolean;
  scope?: GrepScope;
  contextLines?: number;
  maxMatches?: number;
}

export interface GrepMatch {
  filePath: string;
  lineNumber: number;
  line: string;
  before: string[];
  after: string[];
}

export interface GrepBookResult {
  pattern: string;
  scope: GrepScope;
  matches: GrepMatch[];
  totalMatches: number;
  truncated: boolean;
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_GREP_PATTERN_LENGTH = 256;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const UNSAFE_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*{]/;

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
      atomicWriteFileSync(outlineFile, '# 全书大纲\n\n');
    }

    const manifestFile = path.join(canonicalRoot, 'novel.json');
    let manifest: NovelManifest;
    if (fs.existsSync(manifestFile)) {
      const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as unknown;
      manifest = NovelManifestSchema.parse(raw);
    } else {
      manifest = initializeDefaultManifest(canonicalRoot);
      atomicWriteFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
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

    atomicWriteFileSync(chapterPath, content);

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

  /**
   * Creates a new chapter file (`chapters/NNN-chapter.md`), updates `novel.json`,
   * and indexes it into FTS5.
   */
  createChapter(req: CreateChapterRequest): ChapterDoc {
    const title = req.title.trim();
    if (!title) {
      throw new InvalidPatternError('Chapter title must not be empty.');
    }

    const existingNums = this.manifest.chapters
      .map((c) => {
        const m = c.id.match(/^(\d+)-/);
        return m?.[1] ? Number.parseInt(m[1], 10) : 0;
      })
      .filter((n) => Number.isFinite(n));
    let nextNum = Math.max(this.manifest.chapters.length, ...existingNums) + 1;

    let id = '';
    let filename = '';
    let fullPath = '';
    while (true) {
      const padded = String(nextNum).padStart(3, '0');
      id = `${padded}-chapter`;
      filename = `${id}.md`;
      fullPath = this.resolveSafePath(path.posix.join('chapters', filename));
      const idTaken = this.manifest.chapters.some((c) => c.id === id || c.filename === filename);
      if (!idTaken && !fs.existsSync(fullPath)) {
        break;
      }
      nextNum += 1;
    }

    const content = req.content !== undefined ? req.content : `# ${title}\n\n`;
    atomicWriteFileSync(fullPath, content);

    const now = new Date().toISOString();
    const nextOrder =
      this.manifest.chapters.length > 0
        ? Math.max(...this.manifest.chapters.map((c) => c.order)) + 1
        : 0;
    const meta: ChapterMeta = ChapterMetaSchema.parse({
      id,
      title,
      filename,
      order: nextOrder,
      wordCount: countNovelWords(content),
      updatedAt: now,
    });

    this.manifest.chapters.push(meta);
    this.manifest.updatedAt = now;
    this.persistManifest();

    this.indexDb.upsertDocument({
      docId: `chapter:${meta.id}`,
      docType: 'chapter',
      path: path.posix.join('chapters', meta.filename),
      title: meta.title,
      content,
      updatedAt: now,
    });

    return ChapterDocSchema.parse({ meta, content });
  }

  /**
   * Returns project-level `RULES.md` contents if present and non-empty, or null.
   */
  getRules(): string | null {
    const rulesPath = this.resolveSafePath('RULES.md');
    if (!fs.existsSync(rulesPath)) {
      return null;
    }
    const content = fs.readFileSync(rulesPath, 'utf8').trim();
    return content.length > 0 ? content : null;
  }

  /**
   * Lists non-chapter project documents: `outline.md`, `RULES.md` (if present), and `wiki/*.md`.
   * Paths are project-relative so callers can pass them directly to read_doc / patch_doc / write_doc.
   */
  listDocs(): DocEntry[] {
    const entries: DocEntry[] = [];

    const outlinePath = this.resolveSafePath('outline.md');
    if (fs.existsSync(outlinePath)) {
      const content = fs.readFileSync(outlinePath, 'utf8');
      entries.push(
        DocEntrySchema.parse({
          path: 'outline.md',
          title: extractMarkdownTitle(content, '全书大纲'),
          wordCount: countNovelWords(content),
          kind: 'outline',
        }),
      );
    }

    const rulesPath = this.resolveSafePath('RULES.md');
    if (fs.existsSync(rulesPath)) {
      const content = fs.readFileSync(rulesPath, 'utf8');
      entries.push(
        DocEntrySchema.parse({
          path: 'RULES.md',
          title: extractMarkdownTitle(content, 'RULES'),
          wordCount: countNovelWords(content),
          kind: 'rules',
        }),
      );
    }

    for (const wiki of this.listWiki()) {
      entries.push(
        DocEntrySchema.parse({
          path: path.posix.join('wiki', wiki.path),
          title: wiki.title,
          wordCount: countNovelWords(wiki.content),
          kind: 'wiki',
        }),
      );
    }

    return entries;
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
   * Read an outline, rules, or wiki document (relative to project root, e.g. `outline.md`, `RULES.md`, or `wiki/characters/hero.md`).
   * Rejects path traversal and internal `.novel/` access.
   */
  readDoc(targetPath: string): { path: string; content: string; updatedAt: string } {
    const normalized = normalizeRelativeDocPath(targetPath);
    if (!isAllowedAgentDocPath(normalized)) {
      throw new PathSecurityError(
        `Access denied for read_doc path "${targetPath}". Only outline.md, RULES.md, and wiki/**/*.md are readable via read_doc.`,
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
   * Agent direct-write boundary: strictly restricted to `outline.md`, `RULES.md`, and `wiki/` Markdown files.
   * Captures a pre-write snapshot in `.novel/snapshots/` before modifying disk.
   */
  writeDoc(
    targetPath: string,
    content: string,
    summary?: string,
    reason = 'agent:write_doc',
  ): WriteDocResult {
    const normalized = normalizeRelativeDocPath(targetPath);
    if (!isAllowedAgentDocPath(normalized)) {
      throw new PathSecurityError(
        `Write denied for "${targetPath}". Agent write_doc is strictly restricted to outline.md, RULES.md, and wiki/**/*.md.`,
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
      reason,
      summary,
    });

    const snapshotPath = this.resolveSafePath(path.posix.join('.novel', 'snapshots', `${snapshotId}.json`));
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    atomicWriteFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);

    // Ensure target parent exists inside wiki/ (re-verify path safety after mkdir).
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const verifiedTarget = this.resolveSafePath(normalized);
    atomicWriteFileSync(verifiedTarget, content);

    this.indexSingleDoc(normalized, content, now);

    return {
      targetPath: normalized,
      snapshotId,
      updatedAt: now,
      summary,
    };
  }

  /**
   * Targeted exact-match patch for `outline.md`, `RULES.md`, and `wiki/` Markdown files.
   * Rejects missing or ambiguous (`>1` occurrences) `oldText` without modifying disk.
   * Captures a pre-write snapshot via `writeDoc` before applying.
   */
  patchDoc(
    targetPath: string,
    oldText: string,
    newText: string,
    summary?: string,
  ): WriteDocResult {
    const normalized = normalizeRelativeDocPath(targetPath);
    if (!isAllowedAgentDocPath(normalized)) {
      throw new PathSecurityError(
        `Patch denied for "${targetPath}". Agent patch_doc is strictly restricted to outline.md, RULES.md, and wiki/**/*.md.`,
      );
    }
    if (oldText.length === 0) {
      throw new ConflictError('patch_doc requires a non-empty oldText.');
    }

    const fullPath = this.resolveSafePath(normalized);
    if (!fs.existsSync(fullPath)) {
      throw new NotFoundError(`Document not found: ${normalized}`);
    }

    const currentContent = fs.readFileSync(fullPath, 'utf8');
    const firstIndex = currentContent.indexOf(oldText);
    if (firstIndex === -1) {
      throw new ConflictError(`oldText not found in ${normalized}.`);
    }
    const secondIndex = currentContent.indexOf(oldText, firstIndex + 1);
    if (secondIndex !== -1) {
      throw new ConflictError(
        `oldText matches multiple locations in ${normalized}; provide more surrounding context to disambiguate.`,
      );
    }

    const nextContent =
      currentContent.slice(0, firstIndex) +
      newText +
      currentContent.slice(firstIndex + oldText.length);

    return this.writeDoc(normalized, nextContent, summary, 'agent:patch_doc');
  }

  /**
   * Pure-Node line-oriented text/regex search over allowed project Markdown files.
   * Strictly excludes `.novel/` and verifies every path inside project root.
   */
  grepBook(options: GrepBookOptions): GrepBookResult {
    if (!options.pattern || options.pattern.length === 0) {
      throw new InvalidPatternError('grep_book pattern must not be empty.');
    }
    if (options.pattern.length > MAX_GREP_PATTERN_LENGTH) {
      throw new InvalidPatternError(
        `grep_book pattern exceeds maximum length of ${MAX_GREP_PATTERN_LENGTH} characters.`,
      );
    }

    const scope: GrepScope = options.scope ?? 'all';
    const contextLines = Math.max(0, Math.min(3, Math.floor(options.contextLines ?? 0)));
    const maxMatches = Math.max(1, Math.min(50, Math.floor(options.maxMatches ?? 30)));

    let matcher: (line: string) => boolean;
    if (options.isRegex) {
      if (UNSAFE_NESTED_QUANTIFIER_RE.test(options.pattern)) {
        throw new InvalidPatternError(
          `Regular expression "${options.pattern}" contains potentially unsafe nested quantifiers.`,
        );
      }
      let regex: RegExp;
      try {
        regex = new RegExp(options.pattern, 'u');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new InvalidPatternError(`Invalid regular expression "${options.pattern}": ${msg}`);
      }
      matcher = (line) => regex.test(line);
    } else {
      const needle = options.pattern;
      matcher = (line) => line.includes(needle);
    }

    const targetRelPaths: string[] = [];
    if (scope === 'all' || scope === 'chapters') {
      for (const meta of this.listChapters()) {
        targetRelPaths.push(path.posix.join('chapters', meta.filename));
      }
    }
    if (scope === 'all' || scope === 'outline') {
      targetRelPaths.push('outline.md');
    }
    if (scope === 'all' || scope === 'wiki') {
      for (const wiki of this.listWiki()) {
        targetRelPaths.push(path.posix.join('wiki', wiki.path));
      }
    }
    if (scope === 'all') {
      const rulesFull = this.resolveSafePath('RULES.md');
      if (fs.existsSync(rulesFull)) {
        targetRelPaths.push('RULES.md');
      }
    }

    const matches: GrepMatch[] = [];
    let totalMatches = 0;

    for (const relPath of targetRelPaths) {
      const fullPath = this.resolveSafePath(relPath);
      if (!fs.existsSync(fullPath)) {
        continue;
      }
      if (fs.statSync(fullPath).size > MAX_GREP_FILE_BYTES) {
        continue;
      }
      const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!matcher(line)) {
          continue;
        }
        totalMatches += 1;
        if (matches.length < maxMatches) {
          const beforeStart = Math.max(0, i - contextLines);
          const afterEnd = Math.min(lines.length, i + 1 + contextLines);
          matches.push({
            filePath: relPath,
            lineNumber: i + 1,
            line,
            before: contextLines > 0 ? lines.slice(beforeStart, i) : [],
            after: contextLines > 0 ? lines.slice(i + 1, afterEnd) : [],
          });
        }
      }
    }

    return {
      pattern: options.pattern,
      scope,
      matches,
      totalMatches,
      truncated: totalMatches > matches.length,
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
      atomicWriteFileSync(fullPath, snapshot.previousContent);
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
    // Verify chapter exists and non-empty originalText matches uniquely without mutating the file.
    const chapter = this.getChapter(input.chapterId);
    if (input.originalText.length > 0) {
      assertUniqueExcerpt(chapter.content, input.originalText, input.chapterId);
    }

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
      const matchIndex = assertUniqueExcerpt(chapter.content, existing.originalText, req.chapterId);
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

    const rulesPath = this.resolveSafePath('RULES.md');
    if (fs.existsSync(rulesPath)) {
      const rulesContent = fs.readFileSync(rulesPath, 'utf8');
      const rulesStat = fs.statSync(rulesPath);
      docs.push({
        docId: 'rules',
        docType: 'rules',
        path: 'RULES.md',
        title: extractMarkdownTitle(rulesContent, 'RULES'),
        content: rulesContent,
        updatedAt: rulesStat.mtime.toISOString(),
      });
    }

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

  isClosed(): boolean {
    return this.indexDb.isClosed();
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

    if (normalizedPath === 'RULES.md') {
      this.indexDb.upsertDocument({
        docId: 'rules',
        docType: 'rules',
        path: 'RULES.md',
        title: extractMarkdownTitle(content, 'RULES'),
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
    atomicWriteFileSync(manifestPath, `${JSON.stringify(this.manifest, null, 2)}\n`);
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
  if (normalizedPosixPath === 'outline.md' || normalizedPosixPath === 'RULES.md') {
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
  if (normalizedPosixPath === 'RULES.md') {
    return 'rules';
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
    atomicWriteFileSync(path.join(chaptersDir, filename), initialContent);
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

function atomicWriteFileSync(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // Ignore cleanup failure when propagating original write error.
    }
    throw err;
  }
}

function assertUniqueExcerpt(content: string, excerpt: string, chapterId: string): number {
  const firstIndex = content.indexOf(excerpt);
  if (firstIndex === -1) {
    throw new ConflictError(
      `originalText not found in chapter ${chapterId}. Provide exact text from the current chapter.`,
    );
  }
  const secondIndex = content.indexOf(excerpt, firstIndex + 1);
  if (secondIndex !== -1) {
    throw new ConflictError(
      `originalText matches multiple locations in chapter ${chapterId}; provide more surrounding context to disambiguate.`,
    );
  }
  return firstIndex;
}

function extractMarkdownTitle(content: string, fallback: string): string {
  const match = content.match(/^#\s+(.+)$/m);
  const heading = match?.[1]?.trim();
  return heading && heading.length > 0 ? heading : fallback;
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}
