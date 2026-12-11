// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UndoCapsule } from '../components/UndoCapsule';
import { SidecarClient } from '../lib/sidecar-client';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('UndoCapsule', () => {
  it('calls POST /snapshots/:id/undo with Bearer token when Undo is clicked', async () => {
    const user = userEvent.setup();
    const requests: Array<{ url: string; method?: string; auth: string | null }> = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        method: init?.method,
        auth: headers.get('Authorization'),
      });
      return new Response(
        JSON.stringify({
          snapshotId: 'snap-99',
          targetPath: 'outline.md',
          restoredContent: '# 原始大纲',
          restoredAt: '2026-12-11T12:05:00.000Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new SidecarClient(
      { port: 4317, token: 'dev-token', baseUrl: 'http://127.0.0.1:4317' },
      { fetchImpl: fetchMock },
    );
    const onDismiss = vi.fn();

    render(
      <UndoCapsule
        notice={{
          snapshotId: 'snap-99',
          targetPath: 'outline.md',
          summary: '补充了第二卷伏笔',
        }}
        onUndo={async (id) => {
          const result = await client.undoSnapshot(id);
          expect(result.restoredContent).toBe('# 原始大纲');
        }}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText('outline.md')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '撤销' }));

    expect(requests).toEqual([
      {
        url: 'http://127.0.0.1:4317/snapshots/snap-99/undo',
        method: 'POST',
        auth: 'Bearer dev-token',
      },
    ]);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('automatically dismisses after the configured timeout', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();

    render(
      <UndoCapsule
        notice={{
          snapshotId: 'snap-auto',
          targetPath: 'wiki/characters/hero.md',
        }}
        onUndo={vi.fn()}
        onDismiss={onDismiss}
        autoHideMs={5000}
      />,
    );

    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
