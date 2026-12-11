// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  encodeSseEvent,
  type ChapterMeta,
  type ContextPreviewResponse,
  type SseEvent,
} from '@novel-agent/protocol';
import { App } from '../App';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function makeSseResponse(events: SseEvent[]): Response {
  const encoder = new TextEncoder();
  const payload = events.map((e) => encodeSseEvent(e)).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('ContextPreviewDialog integration', () => {
  it('calls POST /context/preview, renders sections/wiki pills/stats, and sends on confirm', async () => {
    const user = userEvent.setup();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();

    const ch1Meta: ChapterMeta = {
      id: '001-chapter',
      title: '第一章 雨落青石巷',
      filename: '001-chapter.md',
      order: 0,
      wordCount: 20,
      updatedAt: '2026-12-12T00:00:00.000Z',
    };

    const previewRequests: Array<{
      auth: string | null;
      body: Record<string, unknown>;
    }> = [];
    const chatRequests: Array<Record<string, unknown>> = [];

    globalThis.fetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);

      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            version: '0.1.0',
            uptimeMs: 50,
            projectPath: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/project/open') && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'proj-1',
            title: '雨夜钟楼记',
            rootPath: 'E:\\novels\\rain',
            chapters: [ch1Meta],
            createdAt: '2026-12-12T00:00:00.000Z',
            updatedAt: '2026-12-12T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/outline')) {
        return new Response(
          JSON.stringify({
            content: '# 全书大纲',
            updatedAt: '2026-12-12T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/wiki')) {
        return new Response(
          JSON.stringify([
            {
              path: 'characters/lin-yan.md',
              category: 'characters',
              title: '林砚（主角）',
              content: '# 林砚',
              updatedAt: '2026-12-12T00:00:00.000Z',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/audit')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/chapters/001-chapter') && method === 'GET') {
        return new Response(
          JSON.stringify({
            meta: ch1Meta,
            content: '十月的雨总是在钟声之后落下。',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/context/preview') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        previewRequests.push({
          auth: headers.get('Authorization'),
          body,
        });

        const payload: ContextPreviewResponse = {
          mode: (body.mode as 'agent' | 'write') ?? 'write',
          systemPrompt: '拼装后的系统提示',
          sections: [
            {
              id: 'sec-rules',
              label: '项目写作规范',
              kind: 'rules',
              path: 'RULES.md',
              chars: 210,
              content: '保持克制冷静的叙事语调。',
            },
            {
              id: 'sec-outline',
              label: '全书大纲',
              kind: 'outline',
              path: 'outline.md',
              chars: 640,
              content: '# 第一卷 失声的齿轮',
            },
            {
              id: 'sec-wiki-1',
              label: '林砚（主角）',
              kind: 'wiki',
              path: 'characters/lin-yan.md',
              chars: 320,
              content: '前任调查记者，对机械声响极其敏感。',
            },
          ],
          matchedWikiPaths: ['characters/lin-yan.md'],
          messages: (body.messages as ContextPreviewResponse['messages']) ?? [],
          totalChars: 1280,
          estimatedTokens: 742,
        };

        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/chat') && method === 'POST') {
        chatRequests.push(
          JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        );
        return makeSseResponse([
          { type: 'text-delta', delta: '雨幕垂落在钟楼的石阶上。' },
          { type: 'done', finishReason: 'stop' },
        ]);
      }

      return new Response('not found', { status: 404 });
    });

    render(<App />);

    // Open project
    const pathInput = await screen.findByLabelText(/小说项目文件夹路径/);
    await user.type(pathInput, 'E:\\novels\\rain');
    await user.click(screen.getByRole('button', { name: '打开项目' }));
    await screen.findByRole('heading', { name: '雨夜钟楼记' });

    // Switch to Write mode and type draft
    await user.click(screen.getByRole('radio', { name: '写作' }));
    const composer = screen.getByLabelText('对话输入框');
    await user.type(composer, '续写林砚推开木门的场景');

    // Click 「预览上下文」
    await user.click(screen.getByRole('button', { name: '预览上下文' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('发送前上下文预览')).toBeInTheDocument();
    expect(within(dialog).getByText('写作模式')).toBeInTheDocument();
    expect(within(dialog).getByText('1,280')).toBeInTheDocument();
    expect(within(dialog).getByText('~742')).toBeInTheDocument();
    expect(
      within(dialog).getAllByText('characters/lin-yan.md').length,
    ).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByText('项目写作规范')).toBeInTheDocument();
    expect(within(dialog).getByText('RULES.md')).toBeInTheDocument();
    expect(within(dialog).getByText('待发送草稿')).toBeInTheDocument();

    // Expand a section to inspect its content
    await user.click(
      within(dialog).getByRole('button', { name: /项目写作规范/ }),
    );
    expect(
      within(dialog).getByText('保持克制冷静的叙事语调。'),
    ).toBeInTheDocument();

    expect(previewRequests).toHaveLength(1);
    expect(previewRequests[0]?.auth).toBe('Bearer dev-token');
    expect(previewRequests[0]?.body).toEqual({
      mode: 'write',
      activeChapterId: '001-chapter',
      writeContext: { includeOutline: true },
      messages: [
        {
          id: 'draft-preview',
          role: 'user',
          content: '续写林砚推开木门的场景',
        },
      ],
    });

    // Click 「确认发送」 -> closes dialog and calls POST /chat
    await user.click(within(dialog).getByRole('button', { name: '确认发送' }));

    await waitFor(() => {
      expect(chatRequests).toHaveLength(1);
    });
    expect(chatRequests[0]?.mode).toBe('write');
    expect(await screen.findByText('雨幕垂落在钟楼的石阶上。')).toBeInTheDocument();
  });
});
