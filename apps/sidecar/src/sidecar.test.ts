import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  AuditEntrySchema,
  ChapterDocSchema,
  ContextPreviewResponseSchema,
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

  it('supports POST /chapters and Agent create_chapter tool emitting chapter-created SSE', async () => {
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
                  toolCallId: 'call-create-ch',
                  toolName: 'create_chapter',
                  args: JSON.stringify({
                    title: '第三章 暗潮涌动',
                    content: '# 第三章 暗潮涌动\n\n夜雨落满青石巷。\n',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 40, completionTokens: 25 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已为你新建第三章。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 60, completionTokens: 12 },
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

    // HTTP POST /chapters creates 002-chapter.md
    const createRes = await fetch(`${srv.baseUrl}/chapters`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ title: '第二章 剑鸣青云', content: '# 第二章 剑鸣青云\n\n晨光破晓。\n' }),
    });
    expect(createRes.status).toBe(201);
    const createdDoc = ChapterDocSchema.parse(await createRes.json());
    expect(createdDoc.meta.id).toBe('002-chapter');
    expect(createdDoc.meta.filename).toBe('002-chapter.md');
    expect(fs.existsSync(path.join(projectDir, 'chapters', '002-chapter.md'))).toBe(true);
    expect(srv.getProjectStore()!.searchBook('剑鸣青云').length).toBeGreaterThanOrEqual(1);

    // Agent create_chapter tool creates 003-chapter.md and emits chapter-created SSE
    const chatRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-create-ch',
        mode: 'agent',
        messages: [{ id: 'm1', role: 'user', content: '新建第三章' }],
        modelConfig: { provider: 'openai-compatible', model: 'mock-gpt' },
      }),
    });
    expect(chatRes.status).toBe(200);
    const events = parseSseBody(await chatRes.text());
    const chCreatedEvt = events.find((e) => e.type === 'chapter-created');
    expect(chCreatedEvt).toBeDefined();
    if (!chCreatedEvt || chCreatedEvt.type !== 'chapter-created') {
      throw new Error('Expected chapter-created SSE event');
    }
    expect(chCreatedEvt.chapter.id).toBe('003-chapter');
    expect(chCreatedEvt.chapter.title).toBe('第三章 暗潮涌动');
    expect(fs.existsSync(path.join(projectDir, 'chapters', '003-chapter.md'))).toBe(true);
    expect(srv.getProjectStore()!.searchBook('暗潮涌动').length).toBeGreaterThanOrEqual(1);
  });

  it('supports grep_book (literal/regex/scope/excludes .novel), list_docs, patch_doc (with snapshot+undo & guards), and RULES.md injection', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    let capturedAgentSystem = '';
    let step = 0;
    const mockModel = new MockLanguageModelV1({
      doStream: async (options) => {
        step += 1;
        const sysMsg = options.prompt.find((p) => p.role === 'system');
        if (sysMsg && typeof sysMsg.content === 'string') {
          capturedAgentSystem = sysMsg.content;
        }
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-list-docs',
                  toolName: 'list_docs',
                  args: JSON.stringify({}),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-grep-ok',
                  toolName: 'grep_book',
                  args: JSON.stringify({
                    pattern: '霜月.{1,4}',
                    isRegex: true,
                    scope: 'all',
                    contextLines: 1,
                    maxMatches: 10,
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-grep-bad-regex',
                  toolName: 'grep_book',
                  args: JSON.stringify({
                    pattern: '[unclosed',
                    isRegex: true,
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-patch-ok',
                  toolName: 'patch_doc',
                  args: JSON.stringify({
                    path: 'outline.md',
                    oldText: '卷一：霜月初现',
                    newText: '卷一：霜月惊澜',
                    summary: '修订第一卷标题',
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-patch-ambiguous',
                  toolName: 'patch_doc',
                  args: JSON.stringify({
                    path: 'wiki/world/lore.md',
                    oldText: '灵气',
                    newText: '元气',
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-patch-missing',
                  toolName: 'patch_doc',
                  args: JSON.stringify({
                    path: 'outline.md',
                    oldText: '不存在的旧文本',
                    newText: '新文本',
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-patch-forbidden',
                  toolName: 'patch_doc',
                  args: JSON.stringify({
                    path: 'chapters/001-chapter.md',
                    oldText: '第一章',
                    newText: '非法改章',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 90, completionTokens: 80 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成文档巡检与定向补丁。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 120, completionTokens: 20 },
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
    store.saveChapter('001-chapter', '# 第一章\n\n第一行引子。\n林渊施展霜月剑诀。\n第三行收尾。\n');
    const originalOutline = '# 全书大纲\n\n卷一：霜月初现\n';
    store.writeDoc('outline.md', originalOutline);
    store.writeDoc('RULES.md', '# 写作铁律\n\n禁止使用现代网络流行语。\n');
    store.writeDoc('wiki/world/lore.md', '# 世界观\n\n天地灵气充沛，各地灵气分布不均。\n');

    // Place a secret marker inside .novel/ that grep_book MUST NEVER scan
    fs.writeFileSync(
      path.join(projectDir, '.novel', 'snapshots', 'internal-marker.json'),
      '{"note":"霜月机密内部快照"}',
      'utf8',
    );

    const chatRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-harness-1',
        mode: 'agent',
        messages: [{ id: 'm1', role: 'user', content: '检查文档并修订卷一标题' }],
        modelConfig: { provider: 'anthropic', model: 'mock-claude' },
      }),
    });
    expect(chatRes.status).toBe(200);
    const events = parseSseBody(await chatRes.text());

    // RULES.md automatically injected into agent system prompt
    expect(capturedAgentSystem).toContain('禁止使用现代网络流行语');

    // list_docs returns outline, RULES.md, and wiki
    const listDocsEvt = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-list-docs',
    );
    expect(listDocsEvt && listDocsEvt.type === 'tool-result').toBe(true);
    const docsList = (listDocsEvt as { result: { docs: Array<{ path: string; kind: string }> } })
      .result.docs;
    expect(docsList.map((d) => `${d.kind}:${d.path}`).sort()).toEqual([
      'outline:outline.md',
      'rules:RULES.md',
      'wiki:wiki/world/lore.md',
    ]);

    // grep_book matches chapters + outline with contextLines, and NEVER scans .novel/
    const grepOkEvt = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-grep-ok',
    );
    const grepPayload = (
      grepOkEvt as {
        result: {
          matches: Array<{ filePath: string; lineNumber: number; before: string[]; after: string[] }>;
          totalMatches: number;
          truncated: boolean;
        };
      }
    ).result;
    expect(grepPayload.totalMatches).toBeGreaterThanOrEqual(2);
    expect(grepPayload.matches.every((m) => !m.filePath.startsWith('.novel'))).toBe(true);
    const chMatch = grepPayload.matches.find((m) => m.filePath === 'chapters/001-chapter.md');
    expect(chMatch?.lineNumber).toBe(4);
    expect(chMatch?.before).toEqual(['第一行引子。']);
    expect(chMatch?.after).toEqual(['第三行收尾。']);

    // Invalid regex returns { isError: true }
    const grepBadEvt = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-grep-bad-regex',
    );
    expect(grepBadEvt?.type === 'tool-result' && grepBadEvt.isError).toBe(true);

    // patch_doc succeeded on outline.md and emitted doc-updated with snapshotId
    const docUpdated = events.find((e) => e.type === 'doc-updated' && e.targetPath === 'outline.md');
    expect(docUpdated).toBeDefined();
    expect(fs.readFileSync(path.join(projectDir, 'outline.md'), 'utf8')).toContain('卷一：霜月惊澜');

    // Ambiguous, missing, and forbidden chapter patch_doc all failed cleanly without touching disk
    for (const id of ['call-patch-ambiguous', 'call-patch-missing', 'call-patch-forbidden']) {
      const evt = events.find((e) => e.type === 'tool-result' && e.toolCallId === id);
      expect(evt?.type === 'tool-result' && evt.isError).toBe(true);
    }
    expect(fs.readFileSync(path.join(projectDir, 'wiki', 'world', 'lore.md'), 'utf8')).toContain(
      '天地灵气充沛',
    );
    expect(fs.readFileSync(path.join(projectDir, 'chapters', '001-chapter.md'), 'utf8')).toContain(
      '# 第一章',
    );

    // Undo patch_doc snapshot restores outline.md cleanly
    if (docUpdated && docUpdated.type === 'doc-updated') {
      const undoRes = await fetch(`${srv.baseUrl}/snapshots/${docUpdated.snapshotId}/undo`, {
        method: 'POST',
        headers: authHeaders(),
      });
      expect(undoRes.status).toBe(200);
      expect(fs.readFileSync(path.join(projectDir, 'outline.md'), 'utf8')).toBe(originalOutline);
    }
  });

  it('supports read_chapter startLine/endLine pagination and enforces character truncation guardrails', async () => {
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
                  toolCallId: 'call-read-range',
                  toolName: 'read_chapter',
                  args: JSON.stringify({ chapterId: '001-chapter', startLine: 2, endLine: 4 }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-read-long-ch',
                  toolName: 'read_chapter',
                  args: JSON.stringify({ chapterId: '001-chapter' }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-read-long-doc',
                  toolName: 'read_doc',
                  args: JSON.stringify({ path: 'outline.md' }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-grep-long',
                  toolName: 'grep_book',
                  args: JSON.stringify({ pattern: '长行标记', scope: 'chapters', maxMatches: 50 }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 40, completionTokens: 40 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '读取完毕。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 80, completionTokens: 8 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const srv = await startSidecarServer({
      token: TEST_TOKEN,
      port: 0,
      modelResolver: () => mockModel,
      maxToolOutputChars: 500,
    });
    servers.push(srv);

    await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectDir }),
    });

    const store = srv.getProjectStore()!;
    const manyLines = Array.from(
      { length: 40 },
      (_, idx) => `第${idx + 1}行：长行标记-${'甲乙丙丁戊己庚辛'.repeat(5)}`,
    ).join('\n');
    store.saveChapter('001-chapter', manyLines);
    store.writeDoc('outline.md', `# 超长大纲\n\n${'大纲正文内容。'.repeat(200)}`);

    const chatRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-truncate-1',
        mode: 'agent',
        messages: [{ id: 'm1', role: 'user', content: '分页读取章节' }],
        modelConfig: { provider: 'openai-compatible', model: 'mock-gpt' },
      }),
    });
    expect(chatRes.status).toBe(200);
    const events = parseSseBody(await chatRes.text());

    // Exact line range with 1-based numbering
    const rangeEvt = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-read-range',
    ) as { result: { content: string; totalLines: number; truncated: boolean; startLine: number; endLine: number } };
    expect(rangeEvt.result.totalLines).toBe(40);
    expect(rangeEvt.result.startLine).toBe(2);
    expect(rangeEvt.result.endLine).toBe(4);
    expect(rangeEvt.result.truncated).toBe(true);
    expect(rangeEvt.result.content).toContain('2| 第2行：');
    expect(rangeEvt.result.content).toContain('4| 第4行：');
    expect(rangeEvt.result.content).not.toContain('5| 第5行：');

    // Full chapter read truncated by guardrail with pagination hint
    const longChEvt = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-read-long-ch',
    ) as { result: { content: string; truncated: boolean; hint?: string } };
    expect(longChEvt.result.truncated).toBe(true);
    expect(longChEvt.result.content.length).toBeLessThanOrEqual(520);
    expect(longChEvt.result.hint).toContain('startLine=');

    // Long outline read_doc truncated with hint
    const longDocEvt = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-read-long-doc',
    ) as { result: { content: string; truncated: boolean; hint?: string } };
    expect(longDocEvt.result.truncated).toBe(true);
    expect(longDocEvt.result.content.length).toBeLessThanOrEqual(500);
    expect(longDocEvt.result.hint).toBeDefined();

    // Long grep_book truncated with hint
    const longGrepEvt = events.find(
      (e) => e.type === 'tool-result' && e.toolCallId === 'call-grep-long',
    ) as { result: { matches: unknown[]; totalMatches: number; truncated: boolean; hint?: string } };
    expect(longGrepEvt.result.totalMatches).toBe(40);
    expect(longGrepEvt.result.matches.length).toBeLessThan(40);
    expect(longGrepEvt.result.truncated).toBe(true);
    expect(longGrepEvt.result.hint).toBeDefined();
  });

  it('mode: "write" runs single-turn without tools, assembles ordered context (RULES, outline, wiki auto/pinned, prev tail, active cap), and logs transparent audit', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    const seenCalls: Array<{ system: string; toolCount: number }> = [];
    const mockModel = new MockLanguageModelV1({
      doStream: async (options) => {
        const sysMsg = options.prompt.find((p) => p.role === 'system');
        const systemText = sysMsg && typeof sysMsg.content === 'string' ? sysMsg.content : '';
        const toolCount =
          options.mode.type === 'regular' && Array.isArray(options.mode.tools)
            ? options.mode.tools.length
            : 0;
        seenCalls.push({ system: systemText, toolCount });

        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '林渊提剑跃上山崖，霜雪漫天飞舞。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 200, completionTokens: 20 },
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
    store.writeDoc('RULES.md', '# 创作规范\n\n文风冷峻克制，少用感叹号。\n');
    store.writeDoc('outline.md', '# 全书大纲\n\n第二章将迎来山崖决战。\n');
    store.writeDoc('wiki/characters/lin-yuan.md', '# 林渊（字寒衣）\n\n手持霜月剑的年轻剑修。\n');
    store.writeDoc('wiki/characters/unrelated.md', '# 墨离\n\n南疆药师，本章未出场。\n');

    store.saveChapter(
      '001-chapter',
      `# 第一章\n\n${'前置铺垫。'.repeat(400)}第一章结尾关键句：风雪将至。`,
    );
    store.createChapter({
      title: '第二章 山崖夜战',
      content: `# 第二章 山崖夜战\n\n${'寒风呼啸。'.repeat(50)}林渊踏上青石崖口。`,
    });

    // 1) Auto-match wiki + default outline + prev chapter tail + maxChapterChars cap
    const secretKey = 'sk-write-mode-secret-key';
    const writeRes1 = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-write-1',
        mode: 'write',
        activeChapterId: '002-chapter',
        writeContext: {
          maxChapterChars: 60,
        },
        messages: [{ id: 'w1', role: 'user', content: '续写林渊迎敌的下一段' }],
        modelConfig: {
          provider: 'openai-compatible',
          model: 'mock-writer',
          apiKey: secretKey,
        },
      }),
    });
    expect(writeRes1.status).toBe(200);
    const events1 = parseSseBody(await writeRes1.text());
    expect(events1.some((e) => e.type === 'tool-call')).toBe(false);
    expect(events1.some((e) => e.type === 'text-delta')).toBe(true);
    expect(events1.some((e) => e.type === 'done')).toBe(true);

    // Strictly single-turn with zero tools passed to model
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]!.toolCount).toBe(0);

    const sys1 = seenCalls[0]!.system;
    // Verify ordered context sections: RULES -> outline -> auto-matched wiki -> prev tail -> active chapter
    const idxRules = sys1.indexOf('文风冷峻克制');
    const idxOutline = sys1.indexOf('第二章将迎来山崖决战');
    const idxMatchedWiki = sys1.indexOf('手持霜月剑的年轻剑修');
    const idxPrevTail = sys1.indexOf('第一章结尾关键句：风雪将至');
    const idxActive = sys1.indexOf('林渊踏上青石崖口');
    expect(idxRules).toBeGreaterThan(-1);
    expect(idxOutline).toBeGreaterThan(idxRules);
    expect(idxMatchedWiki).toBeGreaterThan(idxOutline);
    expect(idxPrevTail).toBeGreaterThan(idxMatchedWiki);
    expect(idxActive).toBeGreaterThan(idxPrevTail);
    // Unrelated character card should NOT be auto-matched
    expect(sys1).not.toContain('南疆药师');
    // Active chapter was capped to maxChapterChars (truncated from head)
    expect(sys1).toContain('保留末尾 60 字');

    // Audit entry transparently includes assembled system/context message and leaks NO API key
    const auditRes = await fetch(`${srv.baseUrl}/audit`, { headers: authHeaders() });
    const audits = (await auditRes.json()) as unknown[];
    const latestAudit = AuditEntrySchema.parse(audits[0]);
    expect(latestAudit.requestMessages[0]?.role).toBe('system');
    expect(latestAudit.requestMessages[0]?.content).toContain('文风冷峻克制');
    expect(latestAudit.requestMessages[0]?.content).toContain('第二章将迎来山崖决战');
    expect(latestAudit.toolCalls).toEqual([]);
    expect(JSON.stringify(latestAudit)).not.toContain(secretKey);

    // 2) Explicit writeContext toggles: includeOutline=false, includePrevChapterTail=false, explicit wikiPaths
    const writeRes2 = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-write-2',
        mode: 'write',
        activeChapterId: '002-chapter',
        writeContext: {
          includeOutline: false,
          includePrevChapterTail: false,
          wikiPaths: ['characters/unrelated.md'],
        },
        messages: [{ id: 'w2', role: 'user', content: '插入一段墨离的远景描写' }],
        modelConfig: { provider: 'openai-compatible', model: 'mock-writer' },
      }),
    });
    expect(writeRes2.status).toBe(200);
    await writeRes2.text();

    expect(seenCalls).toHaveLength(2);
    const sys2 = seenCalls[1]!.system;
    expect(sys2).toContain('文风冷峻克制'); // RULES.md always injected
    expect(sys2).not.toContain('第二章将迎来山崖决战'); // outline excluded
    expect(sys2).not.toContain('第一章结尾关键句'); // prev tail excluded
    expect(sys2).toContain('南疆药师'); // explicitly pinned wiki included
    expect(sys2).not.toContain('手持霜月剑的年轻剑修'); // non-pinned wiki excluded
  });

  it('POST /context/preview enforces auth, previews write (auto & pinned wiki) and agent modes, and matches runChat systemPrompt identically', async () => {
    const projectDir = createTempDir();
    cleanupDirs.push(projectDir);

    const capturedSystems: string[] = [];
    const mockModel = new MockLanguageModelV1({
      doStream: async (options) => {
        const sysMsg = options.prompt.find((p) => p.role === 'system');
        capturedSystems.push(sysMsg && typeof sysMsg.content === 'string' ? sysMsg.content : '');
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '测试响应。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 50, completionTokens: 5 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const srv = await bootServer(mockModel);

    // Unauthenticated POST /context/preview -> 401
    const unauthPreview = await fetch(`${srv.baseUrl}/context/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'write', messages: [] }),
    });
    expect(unauthPreview.status).toBe(401);

    await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectDir }),
    });

    const store = srv.getProjectStore()!;
    store.writeDoc('RULES.md', '# 写作铁律\n\n保持古典白话质感。\n');
    store.writeDoc('outline.md', '# 大纲\n\n虎牢关大战在即。\n');
    store.writeDoc('wiki/characters/guan-yu.md', '# 关羽（字云长）\n\n手持青龙偃月刀。\n');
    store.writeDoc('wiki/characters/diao-chan.md', '# 貂蝉\n\n司徒王允义女。\n');
    store.saveChapter('001-chapter', '# 第一章\n\n桃园结义，誓同生死。\n');
    store.createChapter({
      title: '第二章 虎牢关前',
      content: '# 第二章 虎牢关前\n\n关羽策马而出，刀锋映雪。\n',
    });

    // 1) Write mode preview with auto-matched wiki + verify byte-for-byte identity with runChat
    const writeMessages = [{ id: 'p1', role: 'user' as const, content: '继续写关羽迎战' }];
    const previewWriteRes = await fetch(`${srv.baseUrl}/context/preview`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        mode: 'write',
        activeChapterId: '002-chapter',
        messages: writeMessages,
      }),
    });
    expect(previewWriteRes.status).toBe(200);
    const previewWrite = ContextPreviewResponseSchema.parse(await previewWriteRes.json());

    expect(previewWrite.mode).toBe('write');
    expect(previewWrite.matchedWikiPaths).toEqual(['wiki/characters/guan-yu.md']);
    expect(previewWrite.sections.map((s) => s.kind)).toEqual([
      'system',
      'rules',
      'outline',
      'wiki',
      'prev-chapter',
      'chapter',
    ]);
    expect(previewWrite.totalChars).toBe(
      previewWrite.systemPrompt.length + writeMessages[0]!.content.length,
    );
    expect(previewWrite.estimatedTokens).toBeGreaterThan(0);

    // Run actual POST /chat with identical parameters and assert identical systemPrompt
    const chatWriteRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-preview-parity-write',
        mode: 'write',
        activeChapterId: '002-chapter',
        messages: writeMessages,
        modelConfig: { provider: 'openai-compatible', model: 'mock-writer' },
      }),
    });
    expect(chatWriteRes.status).toBe(200);
    await chatWriteRes.text();
    expect(capturedSystems[0]).toBe(previewWrite.systemPrompt);

    // 2) Write mode preview with explicit wikiPaths + disabled outline & prev-chapter
    const previewPinnedRes = await fetch(`${srv.baseUrl}/context/preview`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        mode: 'write',
        activeChapterId: '002-chapter',
        writeContext: {
          includeOutline: false,
          includePrevChapterTail: false,
          wikiPaths: ['characters/diao-chan.md'],
        },
        messages: writeMessages,
      }),
    });
    expect(previewPinnedRes.status).toBe(200);
    const previewPinned = ContextPreviewResponseSchema.parse(await previewPinnedRes.json());
    expect(previewPinned.matchedWikiPaths).toEqual(['wiki/characters/diao-chan.md']);
    expect(previewPinned.sections.map((s) => s.kind)).toEqual(['system', 'rules', 'wiki', 'chapter']);

    // 3) Agent mode preview (includes RULES.md) + verify byte-for-byte identity with runChat
    const agentMessages = [{ id: 'a1', role: 'user' as const, content: '帮我检查本章设定冲突' }];
    const previewAgentRes = await fetch(`${srv.baseUrl}/context/preview`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        mode: 'agent',
        activeChapterId: '002-chapter',
        messages: agentMessages,
      }),
    });
    expect(previewAgentRes.status).toBe(200);
    const previewAgent = ContextPreviewResponseSchema.parse(await previewAgentRes.json());
    expect(previewAgent.mode).toBe('agent');
    expect(previewAgent.matchedWikiPaths).toEqual([]);
    expect(previewAgent.sections.some((s) => s.kind === 'rules' && s.path === 'RULES.md')).toBe(
      true,
    );
    expect(previewAgent.systemPrompt).toContain('保持古典白话质感');

    const chatAgentRes = await fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-preview-parity-agent',
        mode: 'agent',
        activeChapterId: '002-chapter',
        messages: agentMessages,
        modelConfig: { provider: 'openai-compatible', model: 'mock-agent' },
      }),
    });
    expect(chatAgentRes.status).toBe(200);
    await chatAgentRes.text();
    expect(capturedSystems[1]).toBe(previewAgent.systemPrompt);
  });

  it('enforces suggestion uniqueness, supports multi-keyword search_book, guards grep_book, and safely switches projects during active chat', async () => {
    const projectA = createTempDir();
    const projectB = createTempDir();
    cleanupDirs.push(projectA, projectB);

    const storeA = ProjectStore.open(projectA);
    try {
      storeA.saveChapter(
        '001-chapter',
        '# 第一章\n\n他说了一声好。接着他又说了一声好。\n林渊在青云山秘境中拔出霜月剑，一剑斩开寒雾。\n',
      );

      // 1) Suggestion uniqueness: rejects missing or ambiguous originalText
      expect(() =>
        storeA.createSuggestion({
          chapterId: '001-chapter',
          originalText: '不存在的句子',
          proposedText: '改写',
          rationale: '测试未命中',
        }),
      ).toThrow(/not found/i);

      expect(() =>
        storeA.createSuggestion({
          chapterId: '001-chapter',
          originalText: '说了一声好',
          proposedText: '点头应下',
          rationale: '测试歧义多命中',
        }),
      ).toThrow(/multiple locations/i);

      const uniqueSug = storeA.createSuggestion({
        chapterId: '001-chapter',
        originalText: '他说了一声好。',
        proposedText: '他低声应了一句。',
        rationale: '唯一命中',
      });
      expect(uniqueSug.status).toBe('pending');

      // 2) Multi-keyword space-separated search_book (3+ char & 2-char mix)
      const multiLong = storeA.searchBook('青云山秘境 霜月剑');
      expect(multiLong.length).toBe(1);
      expect(multiLong[0]?.docId).toBe('chapter:001-chapter');

      const mixedShort = storeA.searchBook('霜月剑 寒雾');
      expect(mixedShort.length).toBe(1);
      expect(mixedShort[0]?.docId).toBe('chapter:001-chapter');

      const multiShort = storeA.searchBook('林渊 寒雾');
      expect(multiShort.length).toBe(1);
      expect(multiShort[0]?.docId).toBe('chapter:001-chapter');

      // 3) grep_book guards overly long patterns & nested quantifier ReDoS
      expect(() => storeA.grepBook({ pattern: 'a'.repeat(300) })).toThrow(/maximum length/i);
      expect(() =>
        storeA.grepBook({ pattern: '(a+)+$', isRegex: true }),
      ).toThrow(/nested quantifiers/i);
    } finally {
      storeA.close();
    }

    // 4) Switching project while chat stream is in flight aborts chat cleanly without SqliteError
    const slowModel = new MockLanguageModelV1({
      doStream: async ({ abortSignal }) => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-delta', textDelta: '生成中...' });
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
        return { stream, rawCall: { rawPrompt: null, rawSettings: {} } };
      },
    });

    const srv = await bootServer(slowModel);
    await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectA }),
    });

    const inFlightChat = fetch(`${srv.baseUrl}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sessionId: 'sess-switch-project',
        assistantMessageId: 'assistant-shared-id',
        messages: [{ id: 'u1', role: 'user', content: '写一段长文' }],
        modelConfig: { provider: 'openai-compatible', model: 'mock-slow' },
      }),
    });

    await new Promise((r) => setTimeout(r, 60));

    const switchRes = await fetch(`${srv.baseUrl}/project/open`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: projectB }),
    });
    expect(switchRes.status).toBe(200);

    const chatRes = await inFlightChat;
    const events = parseSseBody(await chatRes.text());
    expect(events.some((e) => e.type === 'done' && e.finishReason === 'aborted')).toBe(true);
  });
});
