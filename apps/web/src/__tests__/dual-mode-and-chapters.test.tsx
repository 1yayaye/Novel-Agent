// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  encodeSseEvent,
  type ChapterDoc,
  type ChapterMeta,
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

describe('Dual-mode chat, append to chapter, and chapter creation', () => {
  it('sends mode=agent vs mode=write+writeContext, appends write output via PUT /chapters/:id, and updates sidebar on chapter-created SSE + manual create', async () => {
    const user = userEvent.setup();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();

    const ch1Meta: ChapterMeta = {
      id: '001-chapter',
      title: '第一章 雨落青石巷',
      filename: '001-chapter.md',
      order: 0,
      wordCount: 16,
      updatedAt: '2026-12-12T00:00:00.000Z',
    };
    let ch1Content = '十月的雨总是在钟声之后落下。';

    const chatBodies: Array<Record<string, unknown>> = [];
    const putChapterRequests: Array<{
      url: string;
      auth: string | null;
      body: { content: string };
    }> = [];
    const createChapterBodies: Array<Record<string, unknown>> = [];
    let chatTurn = 0;

    globalThis.fetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);

      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            version: '0.1.0',
            uptimeMs: 100,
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
            content: '# 全书大纲\n第一卷开篇',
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
        const doc: ChapterDoc = { meta: ch1Meta, content: ch1Content };
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/chapters/001-chapter') && method === 'PUT') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          content: string;
        };
        putChapterRequests.push({
          url,
          auth: headers.get('Authorization'),
          body: parsed,
        });
        ch1Content = parsed.content;
        const updated: ChapterDoc = {
          meta: {
            ...ch1Meta,
            wordCount: ch1Content.length,
            updatedAt: '2026-12-12T00:10:00.000Z',
          },
          content: ch1Content,
        };
        return new Response(JSON.stringify(updated), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/chapters') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          title: string;
        };
        createChapterBodies.push(parsed);
        const createdDoc: ChapterDoc = {
          meta: {
            id: '003-chapter',
            title: parsed.title,
            filename: '003-chapter.md',
            order: 2,
            wordCount: 0,
            updatedAt: '2026-12-12T00:12:00.000Z',
          },
          content: `# ${parsed.title}\n`,
        };
        return new Response(JSON.stringify(createdDoc), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/chat') && method === 'POST') {
        chatTurn += 1;
        chatBodies.push(
          JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        );

        if (chatTurn === 1) {
          // Turn 1: Agent mode creates a chapter via SSE chapter-created event
          return makeSseResponse([
            {
              type: 'chapter-created',
              chapter: {
                id: '002-chapter',
                title: '第二章 停摆的钟针',
                filename: '002-chapter.md',
                order: 1,
                wordCount: 0,
                updatedAt: '2026-12-12T00:05:00.000Z',
              },
            },
            { type: 'text-delta', delta: '已为你新建第二章。' },
            { type: 'done', finishReason: 'stop' },
          ]);
        }

        // Turn 2: Write mode generates prose directly
        return makeSseResponse([
          {
            type: 'text-delta',
            delta: '林砚推开漆皮剥落的木门，冷雨顺着帽檐滑落。',
          },
          { type: 'done', finishReason: 'stop' },
        ]);
      }

      return new Response('not found', { status: 404 });
    });

    render(<App />);

    // Open project from LaunchScreen
    const pathInput = await screen.findByLabelText(/小说项目文件夹路径/);
    await user.type(pathInput, 'E:\\novels\\rain');
    await user.click(screen.getByRole('button', { name: '打开项目' }));

    await screen.findByRole('heading', { name: '雨夜钟楼记' });

    // 1. Default Agent mode sends mode='agent' and handles chapter-created SSE
    const composer = screen.getByLabelText('对话输入框');
    await user.type(composer, '帮我新建第二章');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await screen.findByText('已为你新建第二章。');
    expect(chatBodies[0]?.mode).toBe('agent');
    expect(chatBodies[0]?.writeContext).toBeUndefined();

    // Sidebar automatically shows the new chapter from chapter-created SSE event
    expect(
      await screen.findByRole('button', { name: /第二章 停摆的钟针/ }),
    ).toBeInTheDocument();

    // 2. Switch to Write mode, adjust context bar (toggle outline off & pin wiki), and send
    await user.click(screen.getByRole('radio', { name: '写作' }));
    expect(screen.getByRole('button', { name: '大纲：开' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /设定：自动匹配当前章/ }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '大纲：开' }));
    expect(screen.getByRole('button', { name: '大纲：关' })).toBeInTheDocument();

    const contextBar = screen.getByLabelText('写作上下文设置');
    await user.click(
      within(contextBar).getByRole('button', { name: /设定：自动匹配当前章/ }),
    );
    await user.click(
      within(contextBar).getByRole('button', { name: '林砚（主角）' }),
    );

    await user.type(composer, '续写推门场景');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await screen.findByText('林砚推开漆皮剥落的木门，冷雨顺着帽檐滑落。');
    expect(chatBodies[1]?.mode).toBe('write');
    expect(chatBodies[1]?.writeContext).toEqual({
      includeOutline: false,
      wikiPaths: ['characters/lin-yan.md'],
    });

    // 3. Click 「追加到当前章」 -> calls PUT /chapters/001-chapter preserving existing text
    const appendBtn = screen.getByRole('button', { name: '追加到当前章' });
    await user.click(appendBtn);

    await waitFor(() => {
      expect(putChapterRequests).toHaveLength(1);
    });
    expect(putChapterRequests[0]).toEqual({
      url: 'http://127.0.0.1:4317/chapters/001-chapter',
      auth: 'Bearer dev-token',
      body: {
        content:
          '十月的雨总是在钟声之后落下。\n\n林砚推开漆皮剥落的木门，冷雨顺着帽檐滑落。',
      },
    });
    expect(
      await screen.findByRole('button', { name: '已追加到当前章' }),
    ).toBeDisabled();

    // 4. Create chapter via "+ 新建章节" button in chapter rail
    await user.click(screen.getByRole('button', { name: '新建章节' }));
    const titleInput = screen.getByLabelText('新章节标题');
    await user.type(titleInput, '第三章 夜雾深处');
    await user.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(createChapterBodies).toEqual([{ title: '第三章 夜雾深处' }]);
    });
    expect(
      await screen.findByRole('button', { name: /第三章 夜雾深处/ }),
    ).toBeInTheDocument();
  });
});
