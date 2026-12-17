import type { ModelPricing } from "@atypica/foundry";

/** Token usage in USD per million tokens, as used for cost estimation. */
export type TokenPricing = ModelPricing;

/**
 * Published Anthropic list prices (USD per million tokens) used when the
 * runtime reports token usage without a cost (for example on the isolated
 * Vertex route, which does not report a price). Override a model with
 * `modelMetadata.<provider>[].pricing` in configuration.
 */
export const BUILTIN_PRICING: Readonly<Record<string, TokenPricing>> = {
  "claude-opus-5-5": { input: 4, output: 20, cache: { read: 0.2, write: 5 } },
  "claude-sonnet-5-5": { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache: { read: 0.01, write: 0.125 } },
};

/** Token counts for one model's usage. */
export interface PricingTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Looks up token pricing for a model id (provider-independent id match). */
export function pricingForModel(
  modelId: string,
  pricing?: Readonly<Record<string, TokenPricing>>,
): TokenPricing | undefined {
  const candidate = pricing?.[modelId] ?? BUILTIN_PRICING[modelId];
  if (candidate !== undefined) return candidate;
  const base = modelId.split("@")[0] ?? modelId;
  return pricing?.[base] ?? BUILTIN_PRICING[base];
}

/**
 * Estimates the USD cost of token usage from per-million-token prices.
 * Cache read/write tokens fall back to the input price when the price has no
 * cache entry.
 */
export function estimateTokenCost(pricing: TokenPricing, tokens: PricingTokens): number {
  const input = pricing.input;
  const output = pricing.output;
  const cacheRead = pricing.cache?.read ?? input;
  const cacheWrite = pricing.cache?.write ?? input;
  const usd =
    (tokens.inputTokens * input +
      tokens.outputTokens * output +
      tokens.cacheReadTokens * cacheRead +
      tokens.cacheWriteTokens * cacheWrite) /
    1_000_000;
  return usd > 0 ? usd : 0;
}
