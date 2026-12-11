import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  AuditEntrySchema,
  ChapterDocSchema,
  HealthResponseSchema,
  ProjectInfoSchema,
  UndoResultSchema,
  parseSseEvent,
  type SseEvent,
} from '@novel-agent/protocol';
import {
  PathSecurityError,
  ProjectStore,
  startSidecarServer,
  type RunningSidecarServer,
} from './index.js';

const TEST_TOKEN = 'test-secret-token-123456';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'novel-sidecar-test-'));
}

function parseSseBody(rawBody: string): SseEvent[] {
  const events: SseEvent[] = [];
  const frames = rawBody.split('\n\n').filter((chunk) => chunk.trim().length > 0);
  for (const frame of frames) {
    const dataLine = frame
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (dataLine) {
      events.push(parseSseEvent(dataLine.slice('data: '.length)));
    }
  }
  return events;
}

describe('@novel-agent/sidecar', () => {
  const cleanupDirs: string[] = [];
  const servers: RunningSidecarServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.close();
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function bootServer(model?: MockLanguageModelV1): Promise<RunningSidecarServer> {
    const srv = await startSidecarServer({
      token: TEST_TOKEN,
      port: 0,
      modelResolver: model ? () => model : undefined,
    });
    servers.push(srv);
    return srv;
  }

  function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${TEST_TOKEN}`,
      ...extra,
    };
  }

  it('enforces Bearer token auth on all routes except GET /health and validates CORS allowlist', async () => {
    const srv = await bootServer();

    // GET /health is public
    const healthRes = await fetch(`${srv.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = HealthResponseSchema.parse(await healthRes.json());
    expect(health.status).toBe('ok');
    expect(health.projectPath).toBeNull();

    // Missing or invalid token -> 401
    for (const endpoint of ['/chapters', '/outline', '/wiki', '/audit']) {
      const unauth = await fetch(`${srv.baseUrl}${endpoint}`);
      expect(unauth.status).toBe(401);

      const wrong = await fetch(`${srv.baseUrl}${endpoint}`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(wrong.status).toBe(401);
    }

    // Allowed CORS origins
    for (const allowedOrigin of [
      'http://localhost:1420',
      'tauri://localhost',
      'http://tauri.localhost',
    ]) {
      const preflight = await fetch(`${srv.baseUrl}/chapters`, {
        method: 'OPTIONS',
        headers: { Origin: allowedOrigin },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(allowedOrigin);
    }

    // Disallowed CORS origin
    const badPreflight = await fetch(`${srv.baseUrl}/chapters`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(badPreflight.status).toBe(403);
    expect(badPreflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects path traversal and forbidden write targets across storage and HTTP API', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    const srv = await bootServer();

    const openRes = await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectDir }),
    });
    expect(openRes.status).toBe(200);
    const info = ProjectInfoSchema.parse(await openRes.json());
    expect(info.chapters.length).toBeGreaterThanOrEqual(1);

    // HTTP path traversal via URL-encoded ../
    const badChapterGet = await fetch(`${srv.baseUrl}/chapters/..%2Fnovel.json`, {
      headers: authHeaders(),
    });
    expect(badChapterGet.status).toBe(403);

    const badChapterPut = await fetch(`${srv.baseUrl}/chapters/..%2Foutline.md`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ content: 'hacked' }),
    });
    expect(badChapterPut.status).toBe(403);

    const badUndo = await fetch(`${srv.baseUrl}/snapshots/..%2F..%2Foutside/undo`, {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(badUndo.status).toBe(403);

    // Direct ProjectStore sandbox assertions
    const store = srv.getProjectStore()!;
    expect(() => store.resolveSafePath('../outside.md')).toThrow(PathSecurityError);
    expect(() => store.resolveSafePath('chapters/../../outside.md')).toThrow(PathSecurityError);
    expect(() => store.resolveSafePath('/etc/passwd')).toThrow(PathSecurityError);
    expect(() => store.resolveSafePath('C:\\Windows\\win.ini')).toThrow(PathSecurityError);

    // Agent write_doc MUST reject chapters, novel.json, .novel/*, and traversal
    expect(() => store.writeDoc('chapters/001-chapter.md', 'overwrite')).toThrow(PathSecurityError);
    expect(() => store.writeDoc('novel.json', '{}')).toThrow(PathSecurityError);
    expect(() => store.writeDoc('.novel/index.db', 'bad')).toThrow(PathSecurityError);
    expect(() => store.writeDoc('wiki/../chapters/001-chapter.md', 'bad')).toThrow(
      PathSecurityError,
    );
    expect(() => store.writeDoc('../escape.md', 'bad')).toThrow(PathSecurityError);
    expect(() => store.readDoc('.novel/index.db')).toThrow(PathSecurityError);
  });

  it('propose_chapter_edit emits suggestion without mutating file; apply supports reject and accept', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    let step = 0;
    const mockModel = new MockLanguageModelV1({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'reasoning', textDelta: '先检查第一章的描写节奏。' },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-prop-1',
                  toolName: 'propose_chapter_edit',
                  args: JSON.stringify({
                    chapterId: '001-chapter',
                    originalText: '冷风吹过山谷。',
                    proposedText: '凛冽的寒风卷着碎雪掠过寂静山谷。',
                    rationale: '增强环境氛围与画面层次感',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 120, completionTokens: 45 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已为你提交一条润色建议，请在画布中审阅。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 160, completionTokens: 25 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const srv = await bootServer(mockModel);

    // Open project and author-save initial chapter text
    await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectDir }),
    });

    const originalChapterText = '# 第一章\n\n冷风吹过山谷。少年握紧了手中的木剑。\n';
    const putRes = await fetch(`${srv.baseUrl}/chapters/001-chapter`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ content: originalChapterText }),
    });
    expect(putRes.status).toBe(200);

    // Run Agent chat with an ephemeral API key
    const secretApiKey = 'sk-ephemeral-must-never-be-persisted';
    const chatRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-suggest-1',
        activeChapterId: '001-chapter',
        messages: [{ id: 'm1', role: 'user', content: '帮我润色第一章开头' }],
        modelConfig: {
          provider: 'openai-compatible',
          model: 'mock-model',
          apiKey: secretApiKey,
        },
      }),
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get('content-type')).toContain('text/event-stream');

    const events = parseSseBody(await chatRes.text());
    expect(events.some((e) => e.type === 'reasoning-delta')).toBe(true);
    expect(events.some((e) => e.type === 'tool-call' && e.toolName === 'propose_chapter_edit')).toBe(
      true,
    );
    expect(events.some((e) => e.type === 'text-delta')).toBe(true);
    expect(events.some((e) => e.type === 'audit-entry')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);

    const suggestionEvt = events.find((e) => e.type === 'suggestion-created');
    expect(suggestionEvt).toBeDefined();
    if (!suggestionEvt || suggestionEvt.type !== 'suggestion-created') {
      throw new Error('Expected suggestion-created event');
    }

    // CRITICAL: Chapter file on disk MUST remain completely untouched after propose_chapter_edit
    const chapterFilePath = path.join(projectDir, 'chapters', '001-chapter.md');
    expect(fs.readFileSync(chapterFilePath, 'utf8')).toBe(originalChapterText);

    // Verify API key was NOT persisted in audit log or novel.json
    const auditRes = await fetch(`${srv.baseUrl}/audit`, { headers: authHeaders() });
    expect(auditRes.status).toBe(200);
    const audits = (await auditRes.json()) as unknown[];
    expect(audits.length).toBe(1);
    const firstAudit = AuditEntrySchema.parse(audits[0]);
    expect(firstAudit.toolCalls[0]?.toolName).toBe('propose_chapter_edit');
    expect(JSON.stringify(firstAudit)).not.toContain(secretApiKey);
    expect(fs.readFileSync(path.join(projectDir, 'novel.json'), 'utf8')).not.toContain(
      secretApiKey,
    );

    // Create a second suggestion to test reject leaves chapter untouched
    const rejectSuggestion = srv.getProjectStore()!.createSuggestion({
      chapterId: '001-chapter',
      originalText: '木剑',
      proposedText: '铁剑',
      rationale: '测试拒绝分支',
    });
    const rejectRes = await fetch(`${srv.baseUrl}/suggestions/apply`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        suggestionId: rejectSuggestion.id,
        chapterId: '001-chapter',
        decision: 'reject',
      }),
    });
    expect(rejectRes.status).toBe(200);
    expect(fs.readFileSync(chapterFilePath, 'utf8')).toBe(originalChapterText);

    // Accept the Agent's suggestion -> writes updated prose to chapter file
    const acceptRes = await fetch(`${srv.baseUrl}/suggestions/apply`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        suggestionId: suggestionEvt.suggestion.id,
        chapterId: '001-chapter',
        decision: 'accept',
      }),
    });
    expect(acceptRes.status).toBe(200);
    const expectedAfterAccept =
      '# 第一章\n\n凛冽的寒风卷着碎雪掠过寂静山谷。少年握紧了手中的木剑。\n';
    expect(fs.readFileSync(chapterFilePath, 'utf8')).toBe(expectedAfterAccept);

    const chapterGetRes = await fetch(`${srv.baseUrl}/chapters/001-chapter`, {
      headers: authHeaders(),
    });
    const chapterDoc = ChapterDocSchema.parse(await chapterGetRes.json());
    expect(chapterDoc.content).toBe(expectedAfterAccept);
  });

  it('write_doc snapshots before writing outline/wiki, rejects chapters, and undo restores prior content', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    let step = 0;
    const mockModel = new MockLanguageModelV1({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-write-outline',
                  toolName: 'write_doc',
                  args: JSON.stringify({
                    path: 'outline.md',
                    content: '# 全书大纲\n\n第一卷：霜月之夜\n',
                    summary: '补充第一卷大纲',
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-write-wiki',
                  toolName: 'write_doc',
                  args: JSON.stringify({
                    path: 'wiki/characters/lin-yuan.md',
                    content: '# 林渊\n\n青云山外门弟子，精通霜月剑诀。\n',
                    summary: '新建主角人物卡',
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-write-chapter-forbidden',
                  toolName: 'write_doc',
                  args: JSON.stringify({
                    path: 'chapters/001-chapter.md',
                    content: '试图非法覆盖正文',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 80, completionTokens: 60 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成大纲与人物卡更新。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 100, completionTokens: 15 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const srv = await bootServer(mockModel);

    await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectDir }),
    });

    const originalOutline = fs.readFileSync(path.join(projectDir, 'outline.md'), 'utf8');
    const originalChapter = fs.readFileSync(
      path.join(projectDir, 'chapters', '001-chapter.md'),
      'utf8',
    );

    const chatRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-write-doc-1',
        messages: [{ id: 'm1', role: 'user', content: '更新大纲并新建林渊人物卡' }],
        modelConfig: { provider: 'anthropic', model: 'mock-claude' },
      }),
    });
    expect(chatRes.status).toBe(200);
    const events = parseSseBody(await chatRes.text());

    const docUpdates = events.filter((e) => e.type === 'doc-updated');
    expect(docUpdates).toHaveLength(2);

    const outlineUpdate = docUpdates.find((e) => e.targetPath === 'outline.md');
    const wikiUpdate = docUpdates.find((e) => e.targetPath === 'wiki/characters/lin-yuan.md');
    expect(outlineUpdate).toBeDefined();
    expect(wikiUpdate).toBeDefined();

    // Forbidden chapter write MUST have returned an error tool result and NOT modified chapter
    const forbiddenResult = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-write-chapter-forbidden',
    );
    expect(forbiddenResult?.type === 'tool-result' && forbiddenResult.isError).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, 'chapters', '001-chapter.md'), 'utf8')).toBe(
      originalChapter,
    );

    // Snapshot files MUST exist on disk under .novel/snapshots/
    const outlineSnapshotFile = path.join(
      projectDir,
      '.novel',
      'snapshots',
      `${outlineUpdate!.snapshotId}.json`,
    );
    expect(fs.existsSync(outlineSnapshotFile)).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, 'outline.md'), 'utf8')).toContain('霜月之夜');

    // Undo outline.md -> restores exact original content
    const undoOutlineRes = await fetch(
      `${srv.baseUrl}/snapshots/${outlineUpdate!.snapshotId}/undo`,
      {
        method: 'POST',
        headers: authHeaders(),
      },
    );
    expect(undoOutlineRes.status).toBe(200);
    const undoOutline = UndoResultSchema.parse(await undoOutlineRes.json());
    expect(undoOutline.targetPath).toBe('outline.md');
    expect(undoOutline.restoredContent).toBe(originalOutline);
    expect(fs.readFileSync(path.join(projectDir, 'outline.md'), 'utf8')).toBe(originalOutline);

    // Undo newly created wiki file -> removes file
    const wikiPath = path.join(projectDir, 'wiki', 'characters', 'lin-yuan.md');
    expect(fs.existsSync(wikiPath)).toBe(true);

    const undoWikiRes = await fetch(`${srv.baseUrl}/snapshots/${wikiUpdate!.snapshotId}/undo`, {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(undoWikiRes.status).toBe(200);
    const undoWiki = UndoResultSchema.parse(await undoWikiRes.json());
    expect(undoWiki.targetPath).toBe('wiki/characters/lin-yuan.md');
    expect(undoWiki.restoredContent).toBe('');
    expect(fs.existsSync(wikiPath)).toBe(false);
  });

  it('supports SQLite FTS5 trigram Chinese full-text search across chapters, outline, and wiki', () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    const store = ProjectStore.open(projectDir);
    try {
      store.saveChapter(
        '001-chapter',
        '# 第一章 初入青云\n\n夜色沉沉，林渊在青云山秘境中悟出了失传已久的霜月剑诀，一剑斩断寒雾。\n',
      );
      store.writeDoc('outline.md', '# 全书大纲\n\n主线围绕星陨古镜与青云山秘境展开。\n');
      store.writeDoc(
        'wiki/characters/su-qing.md',
        '# 苏清\n\n性格冷静的剑修，随身佩戴玄铁断刃。\n',
      );

      // 3+ char Chinese phrase via FTS5 trigram index
      const swordHits = store.searchBook('霜月剑诀');
      expect(swordHits.length).toBeGreaterThanOrEqual(1);
      expect(swordHits[0]?.docType).toBe('chapter');
      expect(swordHits[0]?.snippet).toContain('霜月剑诀');

      // Cross-document Chinese search (chapter + outline)
      const mountainHits = store.searchBook('青云山秘境');
      expect(mountainHits.map((h) => h.docType).sort()).toEqual(['chapter', 'outline']);

      // 2-char Chinese name fallback
      const shortHits = store.searchBook('苏清');
      expect(shortHits.length).toBe(1);
      expect(shortHits[0]?.docType).toBe('wiki');
      expect(shortHits[0]?.path).toBe('wiki/characters/su-qing.md');
    } finally {
      store.close();
    }
  });

  it('aborts an in-flight generation via POST /chat/:sessionId/abort', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    const mockModel = new MockLanguageModelV1({
      doStream: async ({ abortSignal }) => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-delta', textDelta: '开始生成...' });
            const timer = setTimeout(() => {
              controller.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 10, completionTokens: 5 },
              });
              controller.close();
            }, 10_000);
            abortSignal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                controller.error(new Error('Aborted'));
              },
              { once: true },
            );
          },
        });
        return {
          stream,
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const srv = await bootServer(mockModel);

    await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectDir }),
    });

    const sessionId = 'sess-abort-1';
    const chatPromise = fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId,
        messages: [{ id: 'm1', role: 'user', content: '写一段很长的描写' }],
        modelConfig: { provider: 'google', model: 'mock-gemini' },
      }),
    });

    // Wait briefly for stream to start, then send abort
    await new Promise((r) => setTimeout(r, 80));
    const abortRes = await fetch(`${srv.baseUrl}/chat/${sessionId}/abort`, {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(abortRes.status).toBe(200);
    const abortBody = (await abortRes.json()) as { aborted: boolean; sessionId: string };
    expect(abortBody).toEqual({ aborted: true, sessionId });

    const chatRes = await chatPromise;
    const events = parseSseBody(await chatRes.text());
    expect(events.some((e) => e.type === 'text-delta')).toBe(true);
    expect(events.some((e) => e.type === 'audit-entry')).toBe(true);
    expect(events.some((e) => e.type === 'done' && e.finishReason === 'aborted')).toBe(true);
  });

  it('exposes GET /chapters, /outline, /wiki and runs list_chapters, read_chapter, search_book, read_doc tools', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    let step = 0;
    const mockModel = new MockLanguageModelV1({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-list',
                  toolName: 'list_chapters',
                  args: JSON.stringify({}),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-read-ch',
                  toolName: 'read_chapter',
                  args: JSON.stringify({ chapterId: '001-chapter' }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-search',
                  toolName: 'search_book',
                  args: JSON.stringify({ query: '星陨古镜' }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-read-doc',
                  toolName: 'read_doc',
                  args: JSON.stringify({ path: 'wiki/world/mirror.md' }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 50, completionTokens: 40 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '检索完成。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 90, completionTokens: 10 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const srv = await bootServer(mockModel);
    await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectDir }),
    });

    const store = srv.getProjectStore()!;
    store.writeDoc('wiki/world/mirror.md', '# 星陨古镜\n\n上古遗留的观测神器。\n');

    // Verify GET /chapters, GET /outline, GET /wiki
    const chaptersRes = await fetch(`${srv.baseUrl}/chapters`, { headers: authHeaders() });
    expect(chaptersRes.status).toBe(200);
    expect(((await chaptersRes.json()) as unknown[]).length).toBe(1);

    const outlineRes = await fetch(`${srv.baseUrl}/outline`, { headers: authHeaders() });
    expect(outlineRes.status).toBe(200);

    const wikiRes = await fetch(`${srv.baseUrl}/wiki`, { headers: authHeaders() });
    expect(wikiRes.status).toBe(200);
    const wikis = (await wikiRes.json()) as Array<{ path: string; category: string }>;
    expect(wikis.some((w) => w.path === 'world/mirror.md' && w.category === 'world')).toBe(true);

    // Run Agent chat invoking all read/search tools
    const chatRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-tools-1',
        messages: [{ id: 'm1', role: 'user', content: '查一下星陨古镜' }],
        modelConfig: { provider: 'openai-compatible', model: 'mock-gpt' },
      }),
    });
    expect(chatRes.status).toBe(200);
    const events = parseSseBody(await chatRes.text());

    const toolResults = events.filter((e) => e.type === 'tool-result');
    expect(toolResults.map((r) => r.toolName).sort()).toEqual([
      'list_chapters',
      'read_chapter',
      'read_doc',
      'search_book',
    ]);
    expect(toolResults.every((r) => !r.isError)).toBe(true);
  });
});
