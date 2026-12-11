import { z } from 'zod';

export const ModelProviderTypeSchema = z.enum([
  'openai-compatible',
  'anthropic',
  'google',
]);
export type ModelProviderType = z.infer<typeof ModelProviderTypeSchema>;

export const ModelProviderConfigSchema = z.object({
  provider: ModelProviderTypeSchema,
  model: z.string().min(1),
  apiKey: z.string().min(1).optional(),
  baseUrl: z.string().url().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
});
export type ModelProviderConfig = z.infer<typeof ModelProviderConfigSchema>;

export const TokenUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;
