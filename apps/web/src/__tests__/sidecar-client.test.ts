import { describe, expect, it, vi } from 'vitest';
import {
  encodeSseEvent,
  type ChatRequest,
  type SseEvent,
} from '@novel-agent/protocol';
import { SidecarClient } from '../lib/sidecar-client';

const BOOTSTRAP = {
  port: 4317,
  token: 'test-secret-token',
  baseUrl: 'http://127.0.0.1:4317',
};

const SAMPLE_CHAT_REQ: ChatRequest = {
  sessionId: 'sess-01',
  messages: [{ id: 'm1', role: 'user', content: '帮我润色第一段' }],
  activeChapterId: '001-chapter',
  mode: 'agent',
  modelConfig: {
    provider: 'openai-compatible',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test',
  },
};

describe('SidecarClient', () => {
  it('attaches Bearer token and validates JSON responses with protocol schemas', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer test-secret-token');

      if (url.endsWith('/chapters')) {
        return new Response(
          JSON.stringify([
            {
              id: '001-chapter',
              title: '第一章',
              filename: '001-chapter.md',
              order: 0,
              wordCount: 120,
              updatedAt: '2026-12-11T12:00:00.000Z',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const client = new SidecarClient(BOOTSTRAP, { fetchImpl: fetchMock });
    const chapters = await client.listChapters();
    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.title).toBe('第一章');
  });

  it('parses chunked SSE frames split mid-payload via protocol parseSseEvent', async () => {
    const events: SseEvent[] = [
      { type: 'reasoning-delta', delta: '先检查上下文' },
      {
        type: 'tool-call',
        toolCallId: 'tc-1',
        toolName: 'search_book',
        args: { query: '雨夜' },
      },
      {
        type: 'tool-result',
        toolCallId: 'tc-1',
        toolName: 'search_book',
        result: [{ path: 'chapters/001.md', snippet: '十月的雨' }],
      },
      {
        type: 'suggestion-created',
        suggestion: {
          id: 'sug-1',
          chapterId: '001-chapter',
          originalText: '很轻的响声',
          proposedText: '细碎水声',
          rationale: '画面更具体',
          status: 'pending',
        },
      },
      {
        type: 'doc-updated',
        targetPath: 'outline.md',
        snapshotId: 'snap-42',
        summary: '更新大纲',
      },
      {
        type: 'chapter-created',
        chapter: {
          id: '002-chapter',
          title: '第二章',
          filename: '002-chapter.md',
          order: 1,
          wordCount: 0,
          updatedAt: '2026-12-11T12:00:00.000Z',
        },
      },
      { type: 'text-delta', delta: '已生成改稿建议。' },
      { type: 'done', finishReason: 'stop' },
    ];

    const fullPayload = events.map((e) => encodeSseEvent(e)).join('');
    const encoder = new TextEncoder();
    const bytes = encoder.encode(fullPayload);

    // Split bytes awkwardly (every 17 bytes) to verify incremental UTF-8 & frame buffering
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 17) {
          controller.enqueue(bytes.slice(offset, offset + 17));
        }
        controller.close();
      },
    });

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:4317/chat');
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer test-secret-token');
      expect(headers.get('Accept')).toBe('text/event-stream');
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const client = new SidecarClient(BOOTSTRAP, { fetchImpl: fetchMock });
    const received: SseEvent[] = [];
    await client.streamChat(SAMPLE_CHAT_REQ, (ev) => received.push(ev));

    expect(received).toEqual(events);
  });

  it('aborts an in-flight SSE stream and notifies POST /chat/:sessionId/abort', async () => {
    const abortCalls: Array<{ url: string; auth: string | null }> = [];
    const controller = new AbortController();

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/chat/sess-01/abort')) {
        abortCalls.push({ url, auth: headers.get('Authorization') });
        return new Response(JSON.stringify({ aborted: true }), { status: 200 });
      }

      const encoder = new TextEncoder();
      const firstFrame = encoder.encode(
        encodeSseEvent({ type: 'text-delta', delta: '半句' }),
      );

      const stream = new ReadableStream<Uint8Array>({
        start(streamCtrl) {
          streamCtrl.enqueue(firstFrame);
          init?.signal?.addEventListener('abort', () => {
            streamCtrl.error(new DOMException('Aborted', 'AbortError'));
          });
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const client = new SidecarClient(BOOTSTRAP, { fetchImpl: fetchMock });
    const received: SseEvent[] = [];

    await expect(
      client.streamChat(
        SAMPLE_CHAT_REQ,
        (ev) => {
          received.push(ev);
          controller.abort();
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(received).toEqual([{ type: 'text-delta', delta: '半句' }]);
    expect(abortCalls).toEqual([
      {
        url: 'http://127.0.0.1:4317/chat/sess-01/abort',
        auth: 'Bearer test-secret-token',
      },
    ]);
  });

  it('calls POST /chapters via createChapter with Bearer auth', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:4317/chapters');
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer test-secret-token');
      expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({
        title: '第二章 新起点',
      });
      return new Response(
        JSON.stringify({
          meta: {
            id: '002-chapter',
            title: '第二章 新起点',
            filename: '002-chapter.md',
            order: 1,
            wordCount: 0,
            updatedAt: '2026-12-12T00:45:00.000Z',
          },
          content: '# 第二章 新起点\n',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new SidecarClient(BOOTSTRAP, { fetchImpl: fetchMock });
    const created = await client.createChapter({ title: '第二章 新起点' });
    expect(created.meta.id).toBe('002-chapter');
    expect(created.content).toContain('第二章 新起点');
  });

  it('throws SidecarError when SSE stream ends prematurely without done or error frame', async () => {
    const encoder = new TextEncoder();
    const partialFrame = encoder.encode(
      encodeSseEvent({ type: 'text-delta', delta: '截断的正文' }),
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(partialFrame);
        controller.close();
      },
    });

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const client = new SidecarClient(BOOTSTRAP, { fetchImpl: fetchMock });
    const received: SseEvent[] = [];
    await expect(
      client.streamChat(SAMPLE_CHAT_REQ, (ev) => received.push(ev)),
    ).rejects.toThrow(/SSE 流意外中断/);
    expect(received).toEqual([{ type: 'text-delta', delta: '截断的正文' }]);
  });

  it('calls POST /context/preview with Bearer auth and validates response', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:4317/context/preview');
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer test-secret-token');
      expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({
        mode: 'write',
        messages: [{ id: 'draft-preview', role: 'user', content: '续写一段' }],
        activeChapterId: '001-chapter',
        writeContext: { includeOutline: true },
      });
      return new Response(
        JSON.stringify({
          mode: 'write',
          systemPrompt: '写作系统提示',
          sections: [
            {
              id: 'sec-outline',
              label: '全书大纲',
              kind: 'outline',
              path: 'outline.md',
              chars: 120,
              content: '# 大纲内容',
            },
          ],
          matchedWikiPaths: ['characters/lin-yan.md'],
          messages: [{ id: 'draft-preview', role: 'user', content: '续写一段' }],
          totalChars: 124,
          estimatedTokens: 86,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new SidecarClient(BOOTSTRAP, { fetchImpl: fetchMock });
    const preview = await client.previewContext({
      mode: 'write',
      messages: [{ id: 'draft-preview', role: 'user', content: '续写一段' }],
      activeChapterId: '001-chapter',
      writeContext: { includeOutline: true },
    });
    expect(preview.estimatedTokens).toBe(86);
    expect(preview.matchedWikiPaths).toEqual(['characters/lin-yan.md']);
  });
});
