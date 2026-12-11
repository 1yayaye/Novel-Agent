import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV1 } from 'ai';
import type { ModelProviderConfig } from '@novel-agent/protocol';

export type ModelResolver = (config: ModelProviderConfig) => LanguageModelV1;

/**
 * Resolves a Vercel AI SDK LanguageModel from per-request `ModelProviderConfig`.
 * API keys are used transiently in memory for the single request and are never persisted.
 */
export function resolveLanguageModel(config: ModelProviderConfig): LanguageModelV1 {
  switch (config.provider) {
    case 'openai-compatible': {
      const provider = createOpenAICompatible({
        name: 'openai-compatible',
        baseURL: config.baseUrl ?? 'https://api.openai.com/v1',
        apiKey: config.apiKey ?? '',
      });
      return provider.chatModel(config.model);
    }
    case 'anthropic': {
      const provider = createAnthropic({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
      });
      return provider(config.model);
    }
    case 'google': {
      const provider = createGoogleGenerativeAI({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
      });
      return provider(config.model);
    }
  }
}
