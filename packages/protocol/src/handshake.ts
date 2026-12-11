import { z } from 'zod';

/**
 * First-line JSON emitted on Sidecar stdout once bound to 127.0.0.1.
 * Read by the Tauri host to assemble SidecarBootstrap.
 */
export const SidecarReadyLineSchema = z.object({
  ready: z.literal(true),
  port: z.number().int().min(1).max(65535),
});
export type SidecarReadyLine = z.infer<typeof SidecarReadyLineSchema>;

/** Connection parameters handed from Tauri IPC to the WebView. */
export const SidecarBootstrapSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1),
  baseUrl: z.string().url(),
});
export type SidecarBootstrap = z.infer<typeof SidecarBootstrapSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  version: z.string().min(1),
  uptimeMs: z.number().nonnegative(),
  projectPath: z.string().nullable().optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
