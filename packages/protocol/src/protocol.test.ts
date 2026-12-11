import { describe, expect, it } from 'vitest';
import {
  ApplySuggestionRequestSchema,
  AuditEntrySchema,
  ChapterDocSchema,
  ChapterSuggestionSchema,
  ChatModeSchema,
  ChatRequestSchema,
  ContextPreviewRequestSchema,
  ContextPreviewResponseSchema,
  ContextPreviewSectionSchema,
  CreateChapterRequestSchema,
  DocEntrySchema,
  HealthResponseSchema,
  ModelProviderConfigSchema,
  OutlineDocSchema,
  ProjectInfoSchema,
  SidecarBootstrapSchema,
  SidecarReadyLineSchema,
  SnapshotEntrySchema,
  SseEventSchema,
  UndoResultSchema,
  WikiDocSchema,
  WriteContextOptionsSchema,
  countNovelWords,
  encodeSseEvent,
  parseSseEvent,
  type SseEvent,
} from './index.js';

const NOW = '2026-12-11T14:00:00.000Z';

describe('handshake schemas', () => {
  it('validates sidecar bootstrap, ready line, and health response', () => {
    expect(
      SidecarReadyLineSchema.parse({ ready: true, port: 43123 }),
    ).toEqual({ ready: true, port: 43123 });

    expect(
      SidecarBootstrapSchema.parse({
        port: 43123,
        token: 'a'.repeat(64),
        baseUrl: 'http://127.0.0.1:43123',
      }),
    ).toMatchObject({ port: 43123 });

    expect(
      HealthResponseSchema.parse({
        status: 'ok',
        version: '0.1.0',
        uptimeMs: 120,
        projectPath: null,
      }),
    ).toMatchObject({ status: 'ok' });
  });

  it('rejects out-of-range port or invalid baseUrl', () => {
    expect(
      SidecarBootstrapSchema.safeParse({
        port: 70000,
        token: 'abc',
        baseUrl: 'http://127.0.0.1:70000',
      }).success,
    ).toBe(false);

    expect(
      SidecarBootstrapSchema.safeParse({
        port: 3000,
        token: 'abc',
        baseUrl: 'not-a-url',
      }).success,
    ).toBe(false);
  });
});

describe('project & snapshot schemas', () => {
  it('validates project info, docs, snapshots, and undo results', () => {
    const chapterMeta = {
      id: '001-chapter',
      title: '第一章 雨夜',
      filename: '001-chapter.md',
      order: 1,
      wordCount: 3200,
      updatedAt: NOW,
    };

    const project = ProjectInfoSchema.parse({
      id: 'proj-1',
      title: '长夜纪事',
      rootPath: 'E:/novels/long-night',
      chapters: [chapterMeta],
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(project.chapters).toHaveLength(1);

    expect(
      ChapterDocSchema.parse({ meta: chapterMeta, content: '# 第一章\n\n正文' }).content,
    ).toContain('正文');
    expect(OutlineDocSchema.parse({ content: '# 大纲', updatedAt: NOW }).content).toBe('# 大纲');
    expect(
      WikiDocSchema.parse({
        path: 'characters/hero.md',
        category: 'characters',
        title: '主角',
        content: '设定',
        updatedAt: NOW,
      }).category,
    ).toBe('characters');

    expect(
      SnapshotEntrySchema.parse({
        id: 'snap-1',
        targetPath: 'outline.md',
        createdAt: NOW,
        summary: '更新第二卷大纲',
      }).id,
    ).toBe('snap-1');

    expect(
      UndoResultSchema.parse({
        snapshotId: 'snap-1',
        targetPath: 'outline.md',
        restoredContent: '# 旧大纲',
        restoredAt: NOW,
      }).restoredContent,
    ).toBe('# 旧大纲');
  });

  it('validates DocEntry and CreateChapterRequest', () => {
    for (const kind of ['outline', 'wiki', 'rules'] as const) {
      expect(
        DocEntrySchema.parse({
          path: kind === 'outline' ? 'outline.md' : `${kind}/doc.md`,
          title: '文档标题',
          wordCount: 512,
          kind,
        }).kind,
      ).toBe(kind);
    }

    expect(
      DocEntrySchema.safeParse({
        path: 'chapters/001.md',
        title: '非法类型',
        wordCount: 100,
        kind: 'chapter',
      }).success,
    ).toBe(false);

    expect(CreateChapterRequestSchema.parse({ title: '第十一回' })).toEqual({
      title: '第十一回',
    });
    expect(
      CreateChapterRequestSchema.parse({ title: '第十一回', content: '正文内容' }),
    ).toEqual({
      title: '第十一回',
      content: '正文内容',
    });
    expect(CreateChapterRequestSchema.safeParse({ title: '' }).success).toBe(false);
  });
});

describe('suggestion schemas', () => {
  it('validates ChapterSuggestion and ApplySuggestionRequest', () => {
    const suggestion = ChapterSuggestionSchema.parse({
      id: 'sug-1',
      chapterId: '001-chapter',
      originalText: '他走了。',
      proposedText: '他转身没入雨幕。',
      rationale: '增强画面感',
      status: 'pending',
    });
    expect(suggestion.status).toBe('pending');

    expect(
      ApplySuggestionRequestSchema.parse({
        suggestionId: 'sug-1',
        chapterId: '001-chapter',
        decision: 'accept',
      }).decision,
    ).toBe('accept');

    expect(
      ChapterSuggestionSchema.safeParse({
        ...suggestion,
        status: 'invalid-status',
      }).success,
    ).toBe(false);
  });
});

describe('model, chat, audit & SSE event schemas', () => {
  it('validates all three model providers and ChatRequest', () => {
    for (const provider of ['openai-compatible', 'anthropic', 'google'] as const) {
      expect(
        ModelProviderConfigSchema.parse({
          provider,
          model: 'test-model',
          baseUrl: 'https://api.example.com/v1',
        }).provider,
      ).toBe(provider);
    }

    const request = ChatRequestSchema.parse({
      sessionId: 'sess-1',
      messages: [{ id: 'm1', role: 'user', content: '润色这段对话' }],
      activeChapterId: '001-chapter',
      modelConfig: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
    });
    expect(request.messages).toHaveLength(1);
    expect(request.mode).toBe('agent');

    expect(ChatModeSchema.parse('write')).toBe('write');
    expect(ChatModeSchema.safeParse('invalid').success).toBe(false);

    const writeRequest = ChatRequestSchema.parse({
      sessionId: 'sess-2',
      messages: [{ id: 'm2', role: 'user', content: '续写下一段' }],
      activeChapterId: '002-chapter',
      modelConfig: { provider: 'google', model: 'gemini-2.5-pro' },
      mode: 'write',
      writeContext: {
        includeOutline: true,
        wikiPaths: ['wiki/characters/liu-bei.md'],
        includePrevChapterTail: true,
        maxChapterChars: 8000,
      },
    });
    expect(writeRequest.mode).toBe('write');
    expect(writeRequest.writeContext?.maxChapterChars).toBe(8000);

    expect(
      WriteContextOptionsSchema.safeParse({ maxChapterChars: 0 }).success,
    ).toBe(false);
    expect(
      WriteContextOptionsSchema.safeParse({ maxChapterChars: 12.5 }).success,
    ).toBe(false);
  });

  it('validates all SseEvent variants and round-trips encode/parse', () => {
    const auditEntry = AuditEntrySchema.parse({
      id: 'audit-1',
      timestamp: NOW,
      provider: 'google',
      model: 'gemini-2.5-pro',
      requestMessages: [{ id: 'm1', role: 'user', content: '你好' }],
      toolCalls: [
        {
          toolCallId: 'tc-1',
          toolName: 'read_outline',
          args: {},
          result: '# 大纲',
        },
      ],
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      latencyMs: 842,
    });

    const events: SseEvent[] = [
      { type: 'text-delta', delta: '你好' },
      { type: 'reasoning-delta', delta: '先检查大纲' },
      { type: 'tool-call', toolCallId: 'tc-1', toolName: 'read_outline', args: {} },
      { type: 'tool-result', toolCallId: 'tc-1', toolName: 'read_outline', result: '# 大纲' },
      {
        type: 'suggestion-created',
        suggestion: {
          id: 'sug-1',
          chapterId: '001-chapter',
          originalText: '旧',
          proposedText: '新',
          rationale: '更贴合人设',
          status: 'pending',
        },
      },
      {
        type: 'doc-updated',
        targetPath: 'outline.md',
        snapshotId: 'snap-1',
        summary: '补充第三章伏笔',
      },
      {
        type: 'chapter-created',
        chapter: {
          id: '011-chapter',
          title: '第十一回 新章',
          filename: '011-chapter.md',
          order: 11,
          wordCount: 0,
          updatedAt: NOW,
        },
      },
      { type: 'audit-entry', entry: auditEntry },
      {
        type: 'done',
        finishReason: 'stop',
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      },
      { type: 'error', code: 'UPSTREAM_ERROR', message: 'rate limited' },
    ];

    for (const event of events) {
      expect(SseEventSchema.parse(event)).toEqual(event);
      const frame = encodeSseEvent(event);
      expect(frame).toMatch(/^event: .+\ndata: \{.+\}\n\n$/);
      const dataLine = frame.split('\n')[1]?.replace(/^data: /, '') ?? '';
      expect(parseSseEvent(dataLine)).toEqual(event);
    }
  });

  it('rejects doc-updated without snapshotId', () => {
    expect(
      SseEventSchema.safeParse({
        type: 'doc-updated',
        targetPath: 'outline.md',
      }).success,
    ).toBe(false);
  });

  it('validates context preview request, sections, and response', () => {
    const defaultReq = ContextPreviewRequestSchema.parse({ messages: [] });
    expect(defaultReq.mode).toBe('write');
    expect(defaultReq.messages).toEqual([]);

    const fullReq = ContextPreviewRequestSchema.parse({
      mode: 'agent',
      messages: [{ id: 'm1', role: 'user', content: '续写本段' }],
      activeChapterId: '001-chapter',
      writeContext: { includeOutline: true, maxChapterChars: 6000 },
    });
    expect(fullReq.mode).toBe('agent');

    const kinds = ['rules', 'outline', 'wiki', 'prev-chapter', 'chapter', 'system'] as const;
    const sections = kinds.map((kind, i) =>
      ContextPreviewSectionSchema.parse({
        id: `sec-${i}`,
        label: `Section ${kind}`,
        kind,
        path: kind === 'system' ? undefined : `${kind}.md`,
        chars: 120,
        content: '预览内容',
      }),
    );
    expect(sections).toHaveLength(6);

    expect(
      ContextPreviewSectionSchema.safeParse({
        id: 'bad',
        label: 'Bad',
        kind: 'unknown',
        chars: 10,
        content: '',
      }).success,
    ).toBe(false);

    const preview = ContextPreviewResponseSchema.parse({
      mode: 'write',
      systemPrompt: '你是小说写作助手',
      sections,
      matchedWikiPaths: ['wiki/characters/liu-bei.md'],
      messages: [
        { id: 'sys', role: 'system', content: '你是小说写作助手' },
        { id: 'u1', role: 'user', content: '续写本段' },
      ],
      totalChars: 720,
      estimatedTokens: 360,
    });
    expect(preview.estimatedTokens).toBe(360);

    expect(
      ContextPreviewResponseSchema.safeParse({
        ...preview,
        estimatedTokens: -1,
      }).success,
    ).toBe(false);
  });

  it('counts mixed CJK and English novel words consistently and ignores bare # markers', () => {
    expect(countNovelWords('# 第一章 雨夜\n\n林砚推开门，hello world 123')).toBe(13);
    expect(countNovelWords('   \n\n  ')).toBe(0);
  });
});
