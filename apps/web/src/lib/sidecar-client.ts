import {
  ApplySuggestionRequestSchema,
  AuditEntrySchema,
  ChapterDocSchema,
  ChapterMetaSchema,
  ChapterSuggestionSchema,
  ChatRequestSchema,
  ContextPreviewRequestSchema,
  ContextPreviewResponseSchema,
  CreateChapterRequestSchema,
  HealthResponseSchema,
  OutlineDocSchema,
  ProjectInfoSchema,
  UndoResultSchema,
  WikiDocSchema,
  parseSseEvent,
  type ApplySuggestionRequest,
  type AuditEntry,
  type ChapterDoc,
  type ChapterMeta,
  type ChapterSuggestion,
  type ChatRequest,
  type ContextPreviewRequest,
  type ContextPreviewResponse,
  type CreateChapterRequest,
  type HealthResponse,
  type OutlineDoc,
  type ProjectInfo,
  type SidecarBootstrap,
  type SseEvent,
  type UndoResult,
  type WikiDoc,
} from '@novel-agent/protocol';
import { z } from 'zod';

export class SidecarError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'SidecarError';
    this.status = status;
    this.body = body;
  }
}

const ApplySuggestionResponseSchema = z.object({
  suggestion: ChapterSuggestionSchema,
  chapter: ChapterDocSchema.optional(),
});

export type ApplySuggestionResult = z.infer<
  typeof ApplySuggestionResponseSchema
>;

export type ChatRequestInput = z.input<typeof ChatRequestSchema>;
export type ContextPreviewRequestInput = z.input<
  typeof ContextPreviewRequestSchema
>;

export interface SidecarClientOptions {
  fetchImpl?: typeof fetch;
}

/**
 * Typed HTTP + SSE client for the local Novel Agent Sidecar.
 * Attaches Bearer Token auth on all protected routes and validates responses via @novel-agent/protocol Zod schemas.
 */
export class SidecarClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(bootstrap: SidecarBootstrap, options?: SidecarClientOptions) {
    this.baseUrl = bootstrap.baseUrl.replace(/\/+$/, '');
    this.token = bootstrap.token;
    this.fetchFn =
      options?.fetchImpl ??
      ((input, init) => globalThis.fetch(input, init));
  }

  get endpoint(): string {
    return this.baseUrl;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private async requestJson<T>(
    path: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    init?: RequestInit & { skipAuth?: boolean },
  ): Promise<T> {
    const { skipAuth, headers, ...rest } = init ?? {};
    const mergedHeaders: Record<string, string> = {
      ...(skipAuth ? {} : this.authHeaders()),
      ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
      ...(headers as Record<string, string> | undefined),
    };

    const response = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...rest,
      headers: mergedHeaders,
    });

    const rawText = await response.text();
    let parsed: unknown = undefined;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }
    }

    if (!response.ok) {
      const msg =
        typeof parsed === 'object' &&
        parsed !== null &&
        'error' in parsed &&
        typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : typeof parsed === 'object' &&
              parsed !== null &&
              'message' in parsed &&
              typeof (parsed as { message?: unknown }).message === 'string'
            ? (parsed as { message: string }).message
            : `Sidecar 请求失败 (${response.status})`;
      throw new SidecarError(msg, response.status, parsed);
    }

    return schema.parse(parsed);
  }

  async health(): Promise<HealthResponse> {
    return this.requestJson('/health', HealthResponseSchema, {
      method: 'GET',
      skipAuth: true,
    });
  }

  async openProject(path: string): Promise<ProjectInfo> {
    return this.requestJson('/project/open', ProjectInfoSchema, {
      method: 'POST',
      body: JSON.stringify({ path }),
    });
  }

  async listChapters(): Promise<ChapterMeta[]> {
    return this.requestJson('/chapters', z.array(ChapterMetaSchema), {
      method: 'GET',
    });
  }

  async createChapter(req: CreateChapterRequest): Promise<ChapterDoc> {
    const validatedReq = CreateChapterRequestSchema.parse(req);
    return this.requestJson('/chapters', ChapterDocSchema, {
      method: 'POST',
      body: JSON.stringify(validatedReq),
    });
  }

  async getChapter(id: string): Promise<ChapterDoc> {
    return this.requestJson(
      `/chapters/${encodeURIComponent(id)}`,
      ChapterDocSchema,
      { method: 'GET' },
    );
  }

  /** Author-only manual chapter save. AI suggestions never call this route directly. */
  async saveChapter(id: string, content: string): Promise<ChapterDoc> {
    return this.requestJson(
      `/chapters/${encodeURIComponent(id)}`,
      ChapterDocSchema,
      {
        method: 'PUT',
        body: JSON.stringify({ content }),
      },
    );
  }

  async getOutline(): Promise<OutlineDoc> {
    return this.requestJson('/outline', OutlineDocSchema, { method: 'GET' });
  }

  async listWiki(): Promise<WikiDoc[]> {
    return this.requestJson('/wiki', z.array(WikiDocSchema), { method: 'GET' });
  }

  async applySuggestion(
    req: ApplySuggestionRequest,
  ): Promise<ApplySuggestionResult> {
    const validatedReq = ApplySuggestionRequestSchema.parse(req);
    return this.requestJson(
      '/suggestions/apply',
      ApplySuggestionResponseSchema,
      {
        method: 'POST',
        body: JSON.stringify(validatedReq),
      },
    );
  }

  async undoSnapshot(snapshotId: string): Promise<UndoResult> {
    return this.requestJson(
      `/snapshots/${encodeURIComponent(snapshotId)}/undo`,
      UndoResultSchema,
      { method: 'POST' },
    );
  }

  async listAudit(): Promise<AuditEntry[]> {
    return this.requestJson('/audit', z.array(AuditEntrySchema), {
      method: 'GET',
    });
  }

  async previewContext(
    req: ContextPreviewRequestInput | ContextPreviewRequest,
  ): Promise<ContextPreviewResponse> {
    const validatedReq = ContextPreviewRequestSchema.parse(req);
    return this.requestJson(
      '/context/preview',
      ContextPreviewResponseSchema,
      {
        method: 'POST',
        body: JSON.stringify(validatedReq),
      },
    );
  }

  async abortChat(sessionId: string): Promise<void> {
    const response = await this.fetchFn(
      `${this.baseUrl}/chat/${encodeURIComponent(sessionId)}/abort`,
      {
        method: 'POST',
        headers: this.authHeaders(),
      },
    );
    if (!response.ok && response.status !== 404) {
      throw new SidecarError(
        `中断对话失败 (${response.status})`,
        response.status,
      );
    }
  }

  /**
   * Stream Agent chat completions via `POST /chat` SSE.
   * Parses every event frame through `@novel-agent/protocol`'s `parseSseEvent`.
   * Aborting `signal` cancels the stream and best-effort notifies `POST /chat/:sessionId/abort`.
   */
  async streamChat(
    req: ChatRequestInput | ChatRequest,
    onEvent: (event: SseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const validatedReq = ChatRequestSchema.parse(req);

    const onAbort = () => {
      void this.abortChat(validatedReq.sessionId).catch(() => {
        // Best-effort abort notification to sidecar
      });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw new DOMException('Aborted', 'AbortError');
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const response = await this.fetchFn(`${this.baseUrl}/chat`, {
        method: 'POST',
        headers: this.authHeaders({
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        }),
        body: JSON.stringify(validatedReq),
        signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new SidecarError(
          text || `对话请求失败 (${response.status})`,
          response.status,
          text,
        );
      }

      if (!response.body) {
        throw new SidecarError('Sidecar 未返回 SSE 事件流', 500);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let receivedTerminalEvent = false;

      const dispatchFrame = (rawFrame: string) => {
        const lines = rawFrame.split(/\r?\n/);
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length === 0) return;
        const payload = dataLines.join('\n').trim();
        if (!payload || payload === '[DONE]') return;
        const event = parseSseEvent(payload);
        if (event.type === 'done' || event.type === 'error') {
          receivedTerminalEvent = true;
        }
        onEvent(event);
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (frame.trim().length > 0) {
              dispatchFrame(frame);
            }
          }
        }

        // Flush remaining decoder bytes and any trailing frame without final blank line
        buffer += decoder.decode();
        if (buffer.trim().length > 0) {
          dispatchFrame(buffer);
        }

        if (!receivedTerminalEvent && !signal?.aborted) {
          throw new SidecarError('SSE 流意外中断，未收到结束信号。', 502);
        }
      } finally {
        reader.releaseLock();
      }
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }
}
