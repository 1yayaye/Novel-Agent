// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  encodeSseEvent,
  type ChapterDoc,
  type ChapterMeta,
  type SseEvent,
} from '@novel-agent/protocol';
import {
  findTextRangeInDoc,
  markdownToHtml,
  proseMirrorToMarkdown,
} from '../lib/markdown';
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

describe('Markdown round-trip fidelity & editor resilience', () => {
  it('preserves hard breaks, inline marks, and bullet lists across TipTap round-trip', () => {
    const source = [
      '# 第一章 雨夜',
      '第一行台词\n第二行台词，带有**加粗**与*斜体*。',
      '- 线索一\n- 线索二',
    ].join('\n\n');

    const editor = new Editor({
      extensions: [StarterKit],
      content: markdownToHtml(source),
    });

    try {
      const roundTripped = proseMirrorToMarkdown(editor.state.doc);
      expect(roundTripped).toBe(source);

      const range = findTextRangeInDoc(editor.state.doc, '第一行台词\n第二行台词');
      expect(range).not.toBeNull();
    } finally {
      editor.destroy();
    }
  });

  it('preserves unsaved composer draft across focus mode toggle and discards stale chapter loads on rapid switch', async () => {
    const user = userEvent.setup();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();

    const ch1Meta: ChapterMeta = {
      id: '001-chapter',
      title: '第一章 起点',
      filename: '001-chapter.md',
      order: 0,
      wordCount: 10,
      updatedAt: '2026-12-12T00:00:00.000Z',
    };
    const ch2Meta: ChapterMeta = {
      id: '002-chapter',
      title: '第二章 转折',
      filename: '002-chapter.md',
      order: 1,
      wordCount: 12,
      updatedAt: '2026-12-12T00:00:00.000Z',
    };

    const slowCh1: { resolve: ((res: Response) => void) | null } = {
      resolve: null,
    };
    let ch1FetchCount = 0;

    globalThis.fetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({ status: 'ok', version: '0.1.0', uptimeMs: 10, projectPath: null }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/project/open') && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'proj-race',
            title: '竞态测试书',
            rootPath: 'E:\\novels\\race',
            chapters: [ch1Meta, ch2Meta],
            createdAt: '2026-12-12T00:00:00.000Z',
            updatedAt: '2026-12-12T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/outline')) {
        return new Response(
          JSON.stringify({ content: '# 大纲', updatedAt: '2026-12-12T00:00:00.000Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/wiki') || url.endsWith('/audit')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/chapters/001-chapter') && method === 'GET') {
        ch1FetchCount += 1;
        const doc: ChapterDoc = { meta: ch1Meta, content: '第一章正文内容' };
        if (ch1FetchCount === 1) {
          return new Response(JSON.stringify(doc), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Second fetch of ch1 is artificially delayed to simulate out-of-order response
        return new Promise<Response>((resolve) => {
          slowCh1.resolve = resolve;
        });
      }
      if (url.endsWith('/chapters/002-chapter') && method === 'GET') {
        const doc: ChapterDoc = { meta: ch2Meta, content: '第二章全新正文' };
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/chat') && method === 'POST') {
        return makeSseResponse([{ type: 'done', finishReason: 'stop' }]);
      }
      return new Response('not found', { status: 404 });
    });

    render(<App />);

    const pathInput = await screen.findByLabelText(/小说项目文件夹路径/);
    await user.type(pathInput, 'E:\\novels\\race');
    await user.click(screen.getByRole('button', { name: '打开项目' }));
    await screen.findByRole('heading', { name: '竞态测试书' });

    // 1) Focus mode toggle keeps ChatPane mounted so draft survives
    const composer = screen.getByLabelText('对话输入框') as HTMLTextAreaElement;
    await user.type(composer, '未发送的写作草稿');
    await user.click(screen.getByRole('button', { name: /专注写作/ }));
    await user.click(screen.getByRole('button', { name: /显示对话/ }));
    expect(
      (screen.getByLabelText('对话输入框') as HTMLTextAreaElement).value,
    ).toBe('未发送的写作草稿');

    // 2) Rapidly click ch1 (slow) then ch2 (fast): stale ch1 response must NOT clobber ch2
    await user.click(screen.getByRole('button', { name: /第一章 起点/ }));
    await user.click(screen.getByRole('button', { name: /第二章 转折/ }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '第二章 转折' })).toBeInTheDocument();
    });

    // Now resolve the stale ch1 response
    slowCh1.resolve?.(
      new Response(
        JSON.stringify({ meta: ch1Meta, content: '第一章正文内容' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole('heading', { name: '第二章 转折' })).toBeInTheDocument();
  });
});
