import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import {
  ApplySuggestionRequestSchema,
  ChatRequestSchema,
  ContextPreviewRequestSchema,
  CreateChapterRequestSchema,
  HealthResponseSchema,
  encodeSseEvent,
  type SseEvent,
} from '@novel-agent/protocol';
import { ChatEngine } from '../agent/chat-engine.js';
import { ContextAssembler } from '../agent/context-assembler.js';
import type { ModelResolver } from '../agent/model-factory.js';
import {
  ConflictError,
  InvalidPatternError,
  NotFoundError,
  PathSecurityError,
  ProjectStore,
} from '../storage/project-store.js';

const SIDECAR_VERSION = '0.1.0';
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const ALLOWED_CORS_ORIGINS = new Set([
  'http://localhost:1420',
  'tauri://localhost',
  'http://tauri.localhost',
]);

const OpenProjectRequestSchema = z.object({
  path: z.string().min(1),
});

const SaveChapterRequestSchema = z.object({
  content: z.string(),
});

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface SidecarServerOptions {
  token: string;
  port?: number;
  modelResolver?: ModelResolver;
  maxToolOutputChars?: number;
}

export interface RunningSidecarServer {
  port: number;
  baseUrl: string;
  server: http.Server;
  getProjectStore: () => ProjectStore | null;
  close: () => Promise<void>;
}

/**
 * Creates and starts the local loopback (127.0.0.1) HTTP + SSE sidecar server.
 * Enforces Bearer Token auth on all routes except `GET /health` and strict CORS origin allowlisting.
 */
export async function startSidecarServer(
  options: SidecarServerOptions,
): Promise<RunningSidecarServer> {
  if (!options.token || !options.token.trim()) {
    throw new Error('Sidecar token must be a non-empty string.');
  }

  const expectedTokenBuf = Buffer.from(options.token, 'utf8');
  const startedAt = Date.now();
  const chatEngine = new ChatEngine({
    modelResolver: options.modelResolver,
    maxToolOutputChars: options.maxToolOutputChars,
  });
  let projectStore: ProjectStore | null = null;

  const requireStore = (): ProjectStore => {
    if (!projectStore) {
      throw new HttpError(400, 'No novel project is currently open. Call POST /project/open first.');
    }
    return projectStore;
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendError(res, err);
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const origin = req.headers.origin;
    applyCorsHeaders(res, origin);

    if (method === 'OPTIONS') {
      if (origin && !ALLOWED_CORS_ORIGINS.has(origin)) {
        sendJson(res, 403, { error: 'Origin not allowed' });
        return;
      }
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      const payload = HealthResponseSchema.parse({
        status: 'ok',
        version: SIDECAR_VERSION,
        uptimeMs: Math.max(0, Date.now() - startedAt),
        projectPath: projectStore?.rootPath ?? null,
      });
      sendJson(res, 200, payload);
      return;
    }

    if (!isAuthorized(req.headers.authorization, expectedTokenBuf)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    // POST /project/open
    if (method === 'POST' && pathname === '/project/open') {
      const body = OpenProjectRequestSchema.parse(await readJsonBody(req));
      const nextStore = ProjectStore.open(body.path);
      chatEngine.abortAll('Project switched');
      if (projectStore) {
        projectStore.close();
      }
      projectStore = nextStore;
      sendJson(res, 200, nextStore.getProjectInfo());
      return;
    }

    // GET /chapters | POST /chapters
    if (pathname === '/chapters') {
      if (method === 'GET') {
        const store = requireStore();
        sendJson(res, 200, store.listChapters());
        return;
      }
      if (method === 'POST') {
        const store = requireStore();
        const body = CreateChapterRequestSchema.parse(await readJsonBody(req));
        const created = store.createChapter(body);
        sendJson(res, 201, created);
        return;
      }
    }

    // GET /chapters/:id | PUT /chapters/:id
    if (pathname.startsWith('/chapters/')) {
      const rawId = pathname.slice('/chapters/'.length);
      if (rawId.length > 0 && !rawId.includes('/')) {
        const chapterId = decodePathParam(rawId);
        const store = requireStore();

        if (method === 'GET') {
          sendJson(res, 200, store.getChapter(chapterId));
          return;
        }
        if (method === 'PUT') {
          const body = SaveChapterRequestSchema.parse(await readJsonBody(req));
          sendJson(res, 200, store.saveChapter(chapterId, body.content));
          return;
        }
      }
    }

    // GET /outline
    if (method === 'GET' && pathname === '/outline') {
      const store = requireStore();
      sendJson(res, 200, store.getOutline());
      return;
    }

    // GET /wiki
    if (method === 'GET' && pathname === '/wiki') {
      const store = requireStore();
      sendJson(res, 200, store.listWiki());
      return;
    }

    // POST /context/preview
    if (method === 'POST' && pathname === '/context/preview') {
      const store = requireStore();
      const body = ContextPreviewRequestSchema.parse(await readJsonBody(req));
      const assembled = ContextAssembler.assemble(body, store);
      sendJson(res, 200, assembled.preview);
      return;
    }

    // POST /chat
    if (method === 'POST' && pathname === '/chat') {
      const store = requireStore();
      const chatReq = ChatRequestSchema.parse(await readJsonBody(req));

      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      const disconnectAbort = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          disconnectAbort.abort(new Error('SSE connection closed'));
        }
      });

      const emit = (event: SseEvent): void => {
        if (res.writableEnded || res.destroyed) {
          return;
        }
        res.write(encodeSseEvent(event));
      };

      await chatEngine.runChat(chatReq, store, emit, disconnectAbort.signal);
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }

    // POST /chat/:sessionId/abort
    if (method === 'POST' && pathname.startsWith('/chat/') && pathname.endsWith('/abort')) {
      const rawSessionId = pathname.slice('/chat/'.length, -'/abort'.length);
      if (rawSessionId.length > 0 && !rawSessionId.includes('/')) {
        const sessionId = decodePathParam(rawSessionId);
        const aborted = chatEngine.abort(sessionId);
        sendJson(res, 200, { aborted, sessionId });
        return;
      }
    }

    // POST /suggestions/apply
    if (method === 'POST' && pathname === '/suggestions/apply') {
      const store = requireStore();
      const body = ApplySuggestionRequestSchema.parse(await readJsonBody(req));
      const result = store.applySuggestion(body);
      sendJson(res, 200, result);
      return;
    }

    // POST /snapshots/:id/undo
    if (method === 'POST' && pathname.startsWith('/snapshots/') && pathname.endsWith('/undo')) {
      const rawSnapshotId = pathname.slice('/snapshots/'.length, -'/undo'.length);
      if (rawSnapshotId.length > 0 && !rawSnapshotId.includes('/')) {
        const snapshotId = decodePathParam(rawSnapshotId);
        const store = requireStore();
        const result = store.undoSnapshot(snapshotId);
        sendJson(res, 200, result);
        return;
      }
    }

    // GET /audit
    if (method === 'GET' && pathname === '/audit') {
      const store = requireStore();
      sendJson(res, 200, store.listAudits(60));
      return;
    }

    sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  };

  const listenPort = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, '127.0.0.1');
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve bound loopback TCP address.');
  }

  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    server,
    getProjectStore: () => projectStore,
    close: async () => {
      chatEngine.abortAll('Sidecar shutting down');
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (projectStore) {
        projectStore.close();
        projectStore = null;
      }
    },
  };
}

function applyCorsHeaders(res: ServerResponse, origin: string | undefined): void {
  if (origin && ALLOWED_CORS_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  }
}

function isAuthorized(authHeader: string | undefined, expectedTokenBuf: Buffer): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length);
  const providedBuf = Buffer.from(provided, 'utf8');
  if (providedBuf.length !== expectedTokenBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedTokenBuf);
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'Malformed URL path parameter.');
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    throw new HttpError(400, 'Expected non-empty JSON request body.');
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, 'Invalid JSON request body.');
  }
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
  res.end(body);
}

function isZodError(err: unknown): err is Error & { issues: unknown[] } {
  return (
    err instanceof Error &&
    err.name === 'ZodError' &&
    'issues' in err &&
    Array.isArray((err as { issues?: unknown }).issues)
  );
}

function sendError(res: ServerResponse, err: unknown): void {
  if (isZodError(err)) {
    sendJson(res, 400, {
      error: 'Validation failed',
      issues: err.issues,
    });
    return;
  }
  if (
    err instanceof PathSecurityError ||
    err instanceof NotFoundError ||
    err instanceof ConflictError ||
    err instanceof InvalidPatternError ||
    err instanceof HttpError
  ) {
    sendJson(res, err.statusCode, { error: err.message });
    return;
  }

  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[sidecar] unhandled error: ${message}\n`);
  sendJson(res, 500, { error: 'Internal server error' });
}
