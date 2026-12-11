import Database from 'better-sqlite3';
import {
  AuditEntrySchema,
  ChapterSuggestionSchema,
  type AuditEntry,
  type ChapterSuggestion,
  type ChatMessage,
} from '@novel-agent/protocol';

export type IndexedDocType = 'chapter' | 'outline' | 'wiki' | 'rules';

export interface IndexedDocument {
  docId: string;
  docType: IndexedDocType;
  path: string;
  title: string;
  content: string;
  updatedAt: string;
}

export interface SearchHit {
  docId: string;
  docType: IndexedDocType;
  path: string;
  title: string;
  snippet: string;
}

/**
 * Rebuildable SQLite storage located at `<projectRoot>/.novel/index.db`.
 * Owns FTS5 trigram full-text search (supporting Chinese), audit logs,
 * chapter suggestions, and persisted chat transcripts.
 */
export class IndexDb {
  private readonly db: Database.Database;
  private closed = false;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        doc_id TEXT PRIMARY KEY,
        doc_type TEXT NOT NULL,
        path TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
        doc_id UNINDEXED,
        doc_type UNINDEXED,
        path UNINDEXED,
        title,
        content,
        tokenize = 'trigram'
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        entry_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp
        ON audit_logs (timestamp DESC);

      CREATE TABLE IF NOT EXISTS suggestions (
        id TEXT PRIMARY KEY,
        chapter_id TEXT NOT NULL,
        suggestion_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        reasoning TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_session
        ON chat_messages (session_id, created_at ASC);
    `);
  }

  rebuildDocuments(docs: IndexedDocument[]): void {
    const clearDocs = this.db.prepare('DELETE FROM documents');
    const clearFts = this.db.prepare('DELETE FROM documents_fts');
    const insertDoc = this.db.prepare(
      `INSERT INTO documents (doc_id, doc_type, path, title, content, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = this.db.prepare(
      `INSERT INTO documents_fts (doc_id, doc_type, path, title, content)
       VALUES (?, ?, ?, ?, ?)`,
    );

    const tx = this.db.transaction((items: IndexedDocument[]) => {
      clearDocs.run();
      clearFts.run();
      for (const item of items) {
        insertDoc.run(
          item.docId,
          item.docType,
          item.path,
          item.title,
          item.content,
          item.updatedAt,
        );
        insertFts.run(item.docId, item.docType, item.path, item.title, item.content);
      }
    });

    tx(docs);
  }

  upsertDocument(doc: IndexedDocument): void {
    const tx = this.db.transaction((item: IndexedDocument) => {
      this.db
        .prepare(
          `INSERT INTO documents (doc_id, doc_type, path, title, content, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc_id) DO UPDATE SET
             doc_type = excluded.doc_type,
             path = excluded.path,
             title = excluded.title,
             content = excluded.content,
             updated_at = excluded.updated_at`,
        )
        .run(item.docId, item.docType, item.path, item.title, item.content, item.updatedAt);

      this.db.prepare('DELETE FROM documents_fts WHERE doc_id = ?').run(item.docId);
      this.db
        .prepare(
          `INSERT INTO documents_fts (doc_id, doc_type, path, title, content)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(item.docId, item.docType, item.path, item.title, item.content);
    });

    tx(doc);
  }

  deleteDocument(docId: string): void {
    const tx = this.db.transaction((id: string) => {
      this.db.prepare('DELETE FROM documents WHERE doc_id = ?').run(id);
      this.db.prepare('DELETE FROM documents_fts WHERE doc_id = ?').run(id);
    });
    tx(docId);
  }

  /**
   * Full-text search across chapters, outline, and wiki.
   * Splits whitespace-separated terms so multi-keyword queries match via AND:
   * - Terms >= 3 characters use SQLite FTS5 trigram MATCH.
   * - 1-2 character terms are matched via SQL LIKE fallback (trigram cannot index < 3 chars).
   */
  search(rawQuery: string, limit = 10): SearchHit[] {
    const query = rawQuery.trim();
    if (!query) {
      return [];
    }
    const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const terms = query.split(/\s+/).filter(Boolean);
    const ftsTerms = terms.filter((t) => Array.from(t).length >= 3);
    const shortTerms = terms.filter((t) => Array.from(t).length < 3);

    if (ftsTerms.length > 0) {
      const matchExpr = ftsTerms.map((t) => `"${t.replaceAll('"', '""')}"`).join(' AND ');
      const shortClauses = shortTerms
        .map(() => `(d.content LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\')`)
        .join(' AND ');
      const shortParams = shortTerms.flatMap((t) => {
        const pat = `%${escapeLike(t)}%`;
        return [pat, pat];
      });

      const sql =
        shortTerms.length > 0
          ? `SELECT
               documents_fts.doc_id AS docId,
               documents_fts.doc_type AS docType,
               documents_fts.path AS path,
               documents_fts.title AS title,
               snippet(documents_fts, 4, '【', '】', '...', 24) AS contentSnippet,
               snippet(documents_fts, 3, '【', '】', '...', 12) AS titleSnippet
             FROM documents_fts
             JOIN documents d ON d.doc_id = documents_fts.doc_id
             WHERE documents_fts MATCH ? AND ${shortClauses}
             ORDER BY bm25(documents_fts)
             LIMIT ?`
          : `SELECT
               doc_id AS docId,
               doc_type AS docType,
               path,
               title,
               snippet(documents_fts, 4, '【', '】', '...', 24) AS contentSnippet,
               snippet(documents_fts, 3, '【', '】', '...', 12) AS titleSnippet
             FROM documents_fts
             WHERE documents_fts MATCH ?
             ORDER BY bm25(documents_fts)
             LIMIT ?`;

      const rows = this.db
        .prepare(sql)
        .all(matchExpr, ...shortParams, clampedLimit) as Array<{
        docId: string;
        docType: IndexedDocType;
        path: string;
        title: string;
        contentSnippet: string | null;
        titleSnippet: string | null;
      }>;

      return rows.map((row) => ({
        docId: row.docId,
        docType: row.docType,
        path: row.path,
        title: row.title,
        snippet: row.contentSnippet || row.titleSnippet || '',
      }));
    }

    const clauses = shortTerms
      .map(() => `(content LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')`)
      .join(' AND ');
    const params = shortTerms.flatMap((t) => {
      const pat = `%${escapeLike(t)}%`;
      return [pat, pat];
    });
    const rows = this.db
      .prepare(
        `SELECT doc_id AS docId, doc_type AS docType, path, title, content
         FROM documents
         WHERE ${clauses}
         LIMIT ?`,
      )
      .all(...params, clampedLimit) as Array<{
      docId: string;
      docType: IndexedDocType;
      path: string;
      title: string;
      content: string;
    }>;

    const primaryTerm = shortTerms[0] ?? query;
    return rows.map((row) => ({
      docId: row.docId,
      docType: row.docType,
      path: row.path,
      title: row.title,
      snippet: buildExcerpt(row.content || row.title, primaryTerm),
    }));
  }

  insertAudit(entry: AuditEntry): void {
    const validated = AuditEntrySchema.parse(entry);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO audit_logs (id, timestamp, entry_json)
         VALUES (?, ?, ?)`,
      )
      .run(validated.id, validated.timestamp, JSON.stringify(validated));
  }

  listAudits(limit = 60): AuditEntry[] {
    const clampedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT entry_json AS entryJson
         FROM audit_logs
         ORDER BY timestamp DESC, rowid DESC
         LIMIT ?`,
      )
      .all(clampedLimit) as Array<{ entryJson: string }>;

    const result: AuditEntry[] = [];
    for (const row of rows) {
      const parsed = AuditEntrySchema.safeParse(JSON.parse(row.entryJson));
      if (parsed.success) {
        result.push(parsed.data);
      }
    }
    return result;
  }

  saveSuggestion(suggestion: ChapterSuggestion): void {
    const validated = ChapterSuggestionSchema.parse(suggestion);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO suggestions (id, chapter_id, suggestion_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        validated.id,
        validated.chapterId,
        JSON.stringify(validated),
        validated.createdAt ?? new Date().toISOString(),
      );
  }

  getSuggestion(id: string): ChapterSuggestion | null {
    const row = this.db
      .prepare('SELECT suggestion_json AS suggestionJson FROM suggestions WHERE id = ?')
      .get(id) as { suggestionJson: string } | undefined;
    if (!row) {
      return null;
    }
    return ChapterSuggestionSchema.parse(JSON.parse(row.suggestionJson));
  }

  saveChatMessages(sessionId: string, messages: ChatMessage[]): void {
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO chat_messages (id, session_id, role, content, reasoning, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const now = new Date().toISOString();
    const tx = this.db.transaction((items: ChatMessage[]) => {
      for (const msg of items) {
        insert.run(
          msg.id,
          sessionId,
          msg.role,
          msg.content,
          msg.reasoning ?? null,
          msg.createdAt ?? now,
        );
      }
    });
    tx(messages);
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function buildExcerpt(text: string, query: string): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) {
    return text.slice(0, 80);
  }
  const start = Math.max(0, idx - 24);
  const end = Math.min(text.length, idx + query.length + 24);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  const matched = text.slice(idx, idx + query.length);
  return `${prefix}${text.slice(start, idx)}【${matched}】${text.slice(idx + query.length, end)}${suffix}`;
}
