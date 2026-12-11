import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarReadyLineSchema } from '@novel-agent/protocol';
import { startSidecarServer, type RunningSidecarServer } from './http/server.js';

export { startSidecarServer, type RunningSidecarServer } from './http/server.js';
export {
  ProjectStore,
  PathSecurityError,
  NotFoundError,
  ConflictError,
  InvalidPatternError,
  type GrepBookOptions,
  type GrepBookResult,
  type GrepMatch,
  type GrepScope,
} from './storage/project-store.js';
export { IndexDb, type SearchHit } from './storage/index-db.js';
export { ChatEngine, MAX_TOOL_OUTPUT_CHARS } from './agent/chat-engine.js';
export {
  ContextAssembler,
  estimateMixedTokens,
  type AssembleContextInput,
  type AssembledContext,
} from './agent/context-assembler.js';
export { resolveLanguageModel, type ModelResolver } from './agent/model-factory.js';

/**
 * Starts the sidecar from `NOVEL_SIDECAR_TOKEN` (required) and `NOVEL_SIDECAR_PORT` (optional, default 0),
 * emits the single-line JSON readiness handshake to stdout, and routes all diagnostics to stderr.
 */
export async function startSidecarFromEnv(): Promise<RunningSidecarServer> {
  const token = process.env.NOVEL_SIDECAR_TOKEN?.trim();
  if (!token) {
    process.stderr.write(
      '[sidecar] fatal: NOVEL_SIDECAR_TOKEN environment variable is required.\n',
    );
    process.exit(1);
  }

  const rawPort = process.env.NOVEL_SIDECAR_PORT?.trim();
  let port = 0;
  if (rawPort && rawPort.length > 0) {
    const parsed = Number(rawPort);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      process.stderr.write(
        `[sidecar] fatal: invalid NOVEL_SIDECAR_PORT "${rawPort}". Expected integer 0..65535.\n`,
      );
      process.exit(1);
    }
    port = parsed;
  }

  const running = await startSidecarServer({ token, port });
  const readyLine = SidecarReadyLineSchema.parse({
    ready: true,
    port: running.port,
  });

  // Handshake protocol: stdout first line MUST be the validated SidecarReadyLine JSON.
  process.stdout.write(`${JSON.stringify(readyLine)}\n`);
  process.stderr.write(`[sidecar] listening on ${running.baseUrl}\n`);

  const shutdown = (signal: string): void => {
    process.stderr.write(`[sidecar] received ${signal}, shutting down...\n`);
    void running.close().finally(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  return running;
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  startSidecarFromEnv().catch((err: unknown) => {
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[sidecar] failed to start: ${message}\n`);
    process.exit(1);
  });
}
