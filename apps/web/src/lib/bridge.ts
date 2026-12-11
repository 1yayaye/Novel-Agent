import {
  SidecarBootstrapSchema,
  type SidecarBootstrap,
} from '@novel-agent/protocol';

const DEV_BOOTSTRAP: SidecarBootstrap = {
  port: 4317,
  token: 'dev-token',
  baseUrl: 'http://127.0.0.1:4317',
};

const SESSION_SECRET_PREFIX = 'novel-agent:secret:';

/** Detect whether the frontend is hosted inside a Tauri 2 WebView. */
export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

async function invokeTauri<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

/**
 * Resolve Sidecar connection parameters.
 * In Tauri: queries `get_sidecar_bootstrap` IPC command.
 * In browser dev mode: falls back to local dev sidecar (127.0.0.1:4317 / dev-token).
 */
export async function getSidecarBootstrap(): Promise<SidecarBootstrap> {
  if (isTauriRuntime()) {
    const raw = await invokeTauri<unknown>('get_sidecar_bootstrap');
    return SidecarBootstrapSchema.parse(raw);
  }
  return DEV_BOOTSTRAP;
}

/**
 * Open a native folder picker dialog in Tauri.
 * Returns null in plain browser mode (caller should offer a path input).
 */
export async function pickProjectFolder(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const selected = await invokeTauri<string | null>('pick_project_folder');
  return selected ?? null;
}

/**
 * Retrieve a secret value.
 * In Tauri: reads from OS credential manager / DPAPI (`secret_get`).
 * In browser dev mode: reads from ephemeral `sessionStorage` (never `localStorage`).
 */
export async function getSecret(key: string): Promise<string | null> {
  if (isTauriRuntime()) {
    const value = await invokeTauri<string | null>('secret_get', { key });
    return value ?? null;
  }
  if (typeof window === 'undefined' || !window.sessionStorage) {
    return null;
  }
  return window.sessionStorage.getItem(`${SESSION_SECRET_PREFIX}${key}`);
}

/**
 * Persist a secret value without writing plaintext to disk in browser mode.
 */
export async function setSecret(key: string, value: string): Promise<void> {
  const trimmed = value.trim();
  if (!trimmed) {
    await deleteSecret(key);
    return;
  }
  if (isTauriRuntime()) {
    await invokeTauri<void>('secret_set', { key, value: trimmed });
    return;
  }
  if (typeof window !== 'undefined' && window.sessionStorage) {
    window.sessionStorage.setItem(`${SESSION_SECRET_PREFIX}${key}`, trimmed);
  }
}

export async function deleteSecret(key: string): Promise<void> {
  if (isTauriRuntime()) {
    await invokeTauri<void>('secret_delete', { key });
    return;
  }
  if (typeof window !== 'undefined' && window.sessionStorage) {
    window.sessionStorage.removeItem(`${SESSION_SECRET_PREFIX}${key}`);
  }
}
