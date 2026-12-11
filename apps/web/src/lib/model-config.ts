import {
  ModelProviderConfigSchema,
  type ModelProviderConfig,
  type ModelProviderType,
} from '@novel-agent/protocol';
import { deleteSecret, getSecret, setSecret } from './bridge';

const MODEL_PREFS_STORAGE_KEY = 'novel-agent:model-prefs:v1';

export interface ProviderMeta {
  label: string;
  defaultModel: string;
  defaultBaseUrl: string;
  baseUrlPlaceholder: string;
  requiresBaseUrl: boolean;
}

export const PROVIDER_META: Record<ModelProviderType, ProviderMeta> = {
  'openai-compatible': {
    label: 'OpenAI 兼容接口',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1',
    baseUrlPlaceholder: 'https://api.openai.com/v1',
    requiresBaseUrl: false,
  },
  anthropic: {
    label: 'Anthropic Claude',
    defaultModel: 'claude-3-7-sonnet-20250219',
    defaultBaseUrl: '',
    baseUrlPlaceholder: '可选，留空使用官方端点',
    requiresBaseUrl: false,
  },
  google: {
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    defaultBaseUrl: '',
    baseUrlPlaceholder: '可选，留空使用官方端点',
    requiresBaseUrl: false,
  },
};

export function secretKeyForProvider(provider: ModelProviderType): string {
  return `model-api-key:${provider}`;
}

interface StoredModelPrefs {
  provider: ModelProviderType;
  model: string;
  baseUrl?: string;
}

const DEFAULT_PREFS: StoredModelPrefs = {
  provider: 'openai-compatible',
  model: PROVIDER_META['openai-compatible'].defaultModel,
  baseUrl: PROVIDER_META['openai-compatible'].defaultBaseUrl,
};

function readNonSecretPrefs(): StoredModelPrefs {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_PREFS;
  }
  try {
    const raw = window.localStorage.getItem(MODEL_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<StoredModelPrefs>;
    const provider: ModelProviderType =
      parsed.provider && parsed.provider in PROVIDER_META
        ? parsed.provider
        : DEFAULT_PREFS.provider;
    const model =
      typeof parsed.model === 'string' && parsed.model.trim().length > 0
        ? parsed.model.trim()
        : PROVIDER_META[provider].defaultModel;
    const baseUrl =
      typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim().length > 0
        ? parsed.baseUrl.trim()
        : undefined;
    return { provider, model, baseUrl };
  } catch {
    return DEFAULT_PREFS;
  }
}

/**
 * Load non-secret provider preferences plus the API key from the secure bridge.
 * API keys are never persisted to localStorage.
 */
export async function loadModelConfig(): Promise<ModelProviderConfig> {
  const prefs = readNonSecretPrefs();
  const apiKey = await getSecret(secretKeyForProvider(prefs.provider));
  return {
    provider: prefs.provider,
    model: prefs.model,
    ...(prefs.baseUrl ? { baseUrl: prefs.baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

export async function loadProviderApiKey(
  provider: ModelProviderType,
): Promise<string> {
  return (await getSecret(secretKeyForProvider(provider))) ?? '';
}

/**
 * Persist non-secret preferences to localStorage and API key strictly through the secret store.
 */
export async function saveModelConfig(
  config: ModelProviderConfig,
): Promise<ModelProviderConfig> {
  const normalized: ModelProviderConfig = {
    provider: config.provider,
    model: config.model.trim() || PROVIDER_META[config.provider].defaultModel,
    ...(config.baseUrl?.trim() ? { baseUrl: config.baseUrl.trim() } : {}),
    ...(config.apiKey?.trim() ? { apiKey: config.apiKey.trim() } : {}),
  };

  // Validate against shared protocol schema before saving
  const validated = ModelProviderConfigSchema.parse(normalized);

  if (typeof window !== 'undefined' && window.localStorage) {
    const nonSecret: StoredModelPrefs = {
      provider: validated.provider,
      model: validated.model,
      ...(validated.baseUrl ? { baseUrl: validated.baseUrl } : {}),
    };
    window.localStorage.setItem(
      MODEL_PREFS_STORAGE_KEY,
      JSON.stringify(nonSecret),
    );
  }

  const secretKey = secretKeyForProvider(validated.provider);
  if (validated.apiKey) {
    await setSecret(secretKey, validated.apiKey);
  } else {
    await deleteSecret(secretKey);
  }

  return validated;
}
