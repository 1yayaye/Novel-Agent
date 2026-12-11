// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  encodeSseEvent,
  type ChapterMeta,
  type ContextPreviewResponse,
  type SseEvent,
} from '@novel-agent/protocol';
import { App } from '../App';
import { formatMessageWithQuotes } from '../lib/markdown';

const originalFetch = globalThis.fetch;
const originalElementFromPoint = document.elementFromPoint;
const originalRangeGetClientRects = Range.prototype.getClientRects;
const originalRangeGetBoundingClientRect =
  Range.prototype.getBoundingClientRect;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  document.elementFromPoint = originalElementFromPoint;
  Range.prototype.getClientRects = originalRangeGetClientRects;
  Range.prototype.getBoundingClientRect = originalRangeGetBoundingClientRect;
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

function setDomSelectionInEditor(targetSubstring: string) {
  const editorEl = document.querySelector('.ProseMirror');
  if (!editorEl) throw new Error('ProseMirror editor element not found');

  const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
  let textNode: Text | null = null;
  let offset = -1;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const idx = (node.nodeValue ?? '').indexOf(targetSubstring);
    if (idx !== -1) {
      textNode = node;
      offset = idx;
      break;
    }
  }
  if (!textNode || offset === -1) {
    throw new Error(`Text "${targetSubstring}" not found inside ProseMirror`);
  }

  (editorEl as HTMLElement).focus();
  fireEvent.focus(editorEl);

  const range = document.createRange();
  range.setStart(textNode, offset);
  range.setEnd(textNode, offset + targetSubstring.length);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);

  // Trigger ProseMirror DOM selection sync
  document.dispatchEvent(new Event('selectionchange'));
  return editorEl;
}

function dragSelectTextInEditor(targetSubstring: string) {
  const editorEl = document.querySelector('.ProseMirror');
  if (!editorEl) throw new Error('ProseMirror editor element not found');
  fireEvent.mouseDown(editorEl);
  setDomSelectionInEditor(targetSubstring);
  return editorEl;
}

describe('formatMessageWithQuotes', () => {
  it('formats single and multi-line quotes cleanly while preserving verbatim text', () => {
    const formatted = formatMessageWithQuotes('请帮我润色这两处细节', [
      {
        id: 'q1',
        chapterId: '001-chapter',
        chapterTitle: '第一章 雨落青石巷',
        text: '十月的雨总是在钟声敲过九下之后落下来。\n屋檐垂下的水线泛着冷白的光。',
      },
    ]);

    expect(formatted).toBe(
      '引用自「第一章 雨落青石巷」（`001-chapter`）：\n> 十月的雨总是在钟声敲过九下之后落下来。\n> 屋檐垂下的水线泛着冷白的光。\n\n请帮我润色这两处细节',
    );
  });
});

describe('Manuscript selection quote (+) to ChatPane chips', () => {
  it('shows floating + on text selection, expands collapsed chat pane, displays/removes quote chips, and injects verbatim quote into preview & chat send', async () => {
    const user = userEvent.setup();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    document.elementFromPoint = vi.fn(() => null);
    Range.prototype.getClientRects = vi.fn(
      () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList,
    );
    Range.prototype.getBoundingClientRect = vi.fn(
      () =>
        ({
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    const ch1Meta: ChapterMeta = {
      id: '001-chapter',
      title: '第一章 雨落青石巷',
      filename: '001-chapter.md',
      order: 0,
      wordCount: 38,
      updatedAt: '2026-12-12T00:00:00.000Z',
    };

    const previewBodies: Array<Record<string, unknown>> = [];
    const chatBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            version: '0.1.0',
            uptimeMs: 60,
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
            content: '# 大纲',
            updatedAt: '2026-12-12T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/wiki')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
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
            content:
              '十月的雨总是在钟声敲过九下之后落下来。林砚合上怀表，抬头看了一眼旧钟楼。',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/context/preview') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        previewBodies.push(body);
        const payload: ContextPreviewResponse = {
          mode: 'agent',
          systemPrompt: '系统提示',
          sections: [],
          matchedWikiPaths: [],
          messages: (body.messages as ContextPreviewResponse['messages']) ?? [],
          totalChars: 120,
          estimatedTokens: 45,
        };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/chat') && method === 'POST') {
        chatBodies.push(
          JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        );
        return makeSseResponse([
          { type: 'text-delta', delta: '收到引用，已为你分析。' },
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

    // Wait for TipTap to render chapter prose
    await waitFor(() => {
      expect(document.querySelector('.ProseMirror')?.textContent).toContain(
        '林砚合上怀表',
      );
    });

    // Collapse left chat pane into editor focus mode (kept mounted via hidden so drafts survive)
    await user.click(screen.getByRole('button', { name: /专注写作/ }));
    expect(screen.getByLabelText('对话输入框')).not.toBeVisible();

    // Drag-select while mouse is held down: floating "+" MUST NOT appear yet
    await act(async () => {
      dragSelectTextInEditor('林砚合上怀表，抬头看了一眼旧钟楼。');
    });
    expect(
      screen.queryByRole('button', { name: '引用到对话' }),
    ).not.toBeInTheDocument();

    // Release mouse button: floating "+" now appears
    await act(async () => {
      fireEvent.mouseUp(window);
    });

    const quoteBtn = await screen.findByRole('button', { name: '引用到对话' });
    await user.click(quoteBtn);

    // Wait for AnimatePresence exit of the first floating button
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: '引用到对话' }),
      ).not.toBeInTheDocument();
    });

    // Chat pane automatically expands, displays quote chip, and focuses composer
    const composer = await screen.findByLabelText('对话输入框');
    expect(composer).toHaveFocus();

    const quoteArea = screen.getByLabelText('已引用正文片段');
    expect(within(quoteArea).getByText('第一章 雨落青石巷')).toBeInTheDocument();
    expect(
      within(quoteArea).getByText('林砚合上怀表，抬头看了一眼旧钟楼。'),
    ).toBeInTheDocument();
    expect(within(quoteArea).getByText('17字')).toBeInTheDocument();

    // Select a second passage (drag + release), verify multi-quote & removal
    await act(async () => {
      dragSelectTextInEditor('十月的雨总是在钟声敲过九下之后落下来。');
    });
    expect(
      screen.queryByRole('button', { name: '引用到对话' }),
    ).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.mouseUp(window);
    });
    const quoteBtn2 = await screen.findByRole('button', { name: '引用到对话' });
    await user.click(quoteBtn2);

    const removeButtons = within(
      screen.getByLabelText('已引用正文片段'),
    ).getAllByRole('button', { name: /移除引用/ });
    expect(removeButtons).toHaveLength(2);

    // Remove the second quote, keep the first
    await user.click(removeButtons[1]!);
    expect(
      within(screen.getByLabelText('已引用正文片段')).getAllByRole('button', {
        name: /移除引用/,
      }),
    ).toHaveLength(1);

    // Type user instruction and click 「预览上下文」
    await user.type(composer, '帮我增强这句的悬疑氛围');
    await user.click(screen.getByRole('button', { name: '预览上下文' }));

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => {
      expect(previewBodies).toHaveLength(1);
    });

    const previewMsgs = previewBodies[0]?.messages as Array<{ content: string }>;
    expect(previewMsgs[0]?.content).toContain(
      '引用自「第一章 雨落青石巷」（`001-chapter`）：',
    );
    expect(previewMsgs[0]?.content).toContain(
      '> 林砚合上怀表，抬头看了一眼旧钟楼。',
    );
    expect(previewMsgs[0]?.content).toContain('帮我增强这句的悬疑氛围');

    // Click 「确认发送」 -> sends composed message via POST /chat and clears quote chips
    await user.click(within(dialog).getByRole('button', { name: '确认发送' }));

    await waitFor(() => {
      expect(chatBodies).toHaveLength(1);
    });
    const sentMsgs = chatBodies[0]?.messages as Array<{ content: string }>;
    expect(sentMsgs[0]?.content).toContain(
      '> 林砚合上怀表，抬头看了一眼旧钟楼。',
    );
    expect(sentMsgs[0]?.content).toContain('帮我增强这句的悬疑氛围');

    await screen.findByText('收到引用，已为你分析。');
    expect(screen.queryByLabelText('已引用正文片段')).not.toBeInTheDocument();
  });
});
