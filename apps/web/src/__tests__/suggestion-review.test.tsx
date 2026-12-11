// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ChapterDoc, ChapterSuggestion } from '@novel-agent/protocol';
import { ManuscriptPane } from '../components/ManuscriptPane';
import { SidecarClient } from '../lib/sidecar-client';

afterEach(() => {
  cleanup();
});

const CHAPTER: ChapterDoc = {
  meta: {
    id: '001-chapter',
    title: '第一章 雨落青石巷',
    filename: '001-chapter.md',
    order: 0,
    wordCount: 40,
    updatedAt: '2026-12-11T12:00:00.000Z',
  },
  content: '鞋底踩在积水里发出很轻的响声，像是有人在暗处跟着他。',
};

const SUGGESTION: ChapterSuggestion = {
  id: 'sug-101',
  chapterId: '001-chapter',
  originalText: '发出很轻的响声',
  proposedText: '带起细碎的水声',
  rationale: '增强听觉画面感',
  status: 'pending',
};

describe('Inline Suggestion review flow', () => {
  it('highlights originalText in TipTap and calls POST /suggestions/apply on accept', async () => {
    const user = userEvent.setup();
    const apiRequests: Array<{ url: string; method?: string; body?: string; auth: string | null }> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      apiRequests.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers.get('Authorization'),
      });
      return new Response(
        JSON.stringify({
          suggestion: { ...SUGGESTION, status: 'accepted' },
          chapter: {
            ...CHAPTER,
            content: CHAPTER.content.replace(
              SUGGESTION.originalText,
              SUGGESTION.proposedText,
            ),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new SidecarClient(
      { port: 4317, token: 'dev-token', baseUrl: 'http://127.0.0.1:4317' },
      { fetchImpl: fetchMock },
    );

    const onSaveChapter = vi.fn();

    render(
      <ManuscriptPane
        chapters={[CHAPTER.meta]}
        activeDoc={{ kind: 'chapter', id: CHAPTER.meta.id }}
        chapterDoc={CHAPTER}
        outline={null}
        wikiDocs={[]}
        suggestions={[SUGGESTION]}
        activeSuggestionId={SUGGESTION.id}
        savingChapter={false}
        onSelectDoc={vi.fn()}
        onSelectSuggestion={vi.fn()}
        onSaveChapter={onSaveChapter}
        onApplySuggestion={async (req) => {
          await client.applySuggestion(req);
        }}
      />,
    );

    expect(screen.getByText('增强听觉画面感')).toBeInTheDocument();
    expect(screen.getByText('带起细碎的水声')).toBeInTheDocument();

    // Verify ProseMirror inline decoration marks the originalText span
    const mark = document.querySelector('[data-suggestion-id="sug-101"]');
    expect(mark).not.toBeNull();
    expect(mark?.textContent).toBe('发出很轻的响声');

    await user.click(screen.getByRole('button', { name: '接受修改' }));

    expect(apiRequests).toHaveLength(1);
    expect(apiRequests[0]?.url).toBe('http://127.0.0.1:4317/suggestions/apply');
    expect(apiRequests[0]?.method).toBe('POST');
    expect(apiRequests[0]?.auth).toBe('Bearer dev-token');
    expect(JSON.parse(apiRequests[0]?.body ?? '{}')).toEqual({
      suggestionId: 'sug-101',
      chapterId: '001-chapter',
      decision: 'accept',
    });
    // Must not bypass /suggestions/apply via direct chapter PUT
    expect(onSaveChapter).not.toHaveBeenCalled();
  });

  it('calls POST /suggestions/apply with decision reject when rejected', async () => {
    const user = userEvent.setup();
    const bodies: unknown[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:4317/suggestions/apply');
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({ suggestion: { ...SUGGESTION, status: 'rejected' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new SidecarClient(
      { port: 4317, token: 'dev-token', baseUrl: 'http://127.0.0.1:4317' },
      { fetchImpl: fetchMock },
    );

    render(
      <ManuscriptPane
        chapters={[CHAPTER.meta]}
        activeDoc={{ kind: 'chapter', id: CHAPTER.meta.id }}
        chapterDoc={CHAPTER}
        outline={null}
        wikiDocs={[]}
        suggestions={[SUGGESTION]}
        activeSuggestionId={SUGGESTION.id}
        savingChapter={false}
        onSelectDoc={vi.fn()}
        onSelectSuggestion={vi.fn()}
        onSaveChapter={vi.fn()}
        onApplySuggestion={async (req) => {
          await client.applySuggestion(req);
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: '拒绝' }));

    expect(bodies).toEqual([
      {
        suggestionId: 'sug-101',
        chapterId: '001-chapter',
        decision: 'reject',
      },
    ]);
  });
});
