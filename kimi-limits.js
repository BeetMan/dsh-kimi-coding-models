/**
 * Kimi Coding model limits snapshot from @earendil-works/pi-ai 1.6.0, plus
 * models released since: for those the context window comes from the live
 * listing and the output cap is Kimi's documented `max_completion_tokens`
 * default (131072).
 *
 * The live listing discloses no output cap, and the pi-ai build bundled with
 * the running DSH may predate a model or carry an older cap. These values are
 * used only when neither the listing nor an existing route entry supplies one;
 * a per-model setting in Settings always wins, and existing entries keep their
 * configured capacities.
 *
 * The output cap stamps Kimi's documented `max_completion_tokens` default
 * (131072 for the K3 family), never the window ceiling: DSH compaction must
 * reserve part of the context window for messages, so a cap equal to the
 * context window would leave no usable budget and model switching would fail.
 */
const LIMITS = Object.freeze({
  'k3': { contextWindow: 1_048_576, maxTokens: 131_072 },
  'k3-256k': { contextWindow: 262_144, maxTokens: 131_072 },
  'k3.1-pro': { contextWindow: 1_048_576, maxTokens: 131_072 },
  'k3.1-pro-highspeed': { contextWindow: 1_048_576, maxTokens: 131_072 },
  'k3.2-flash': { contextWindow: 1_048_576, maxTokens: 131_072 },
  'kimi-for-coding': { contextWindow: 1_048_576, maxTokens: 32_768 },
  'kimi-for-coding-highspeed': { contextWindow: 262_144, maxTokens: 32_768 },
})

/** Known limits for one model id, or undefined for an unknown model. */
export function limitsOf(id) {
  return Object.hasOwn(LIMITS, id) ? LIMITS[id] : undefined
}
