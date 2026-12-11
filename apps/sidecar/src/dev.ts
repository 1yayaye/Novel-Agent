import { startSidecarFromEnv } from './index.js';

process.env.NOVEL_SIDECAR_TOKEN ||= 'dev-token';
process.env.NOVEL_SIDECAR_PORT ||= '4317';

startSidecarFromEnv().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[sidecar:dev] failed to start: ${message}\n`);
  process.exit(1);
});
