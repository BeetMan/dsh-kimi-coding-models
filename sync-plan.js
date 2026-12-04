import { createHash } from 'node:crypto'
import { limitsOf } from './kimi-limits.js'

const DEFAULT_CONTEXT_WINDOW = 1_048_576
const KIMI_COMPAT = {
  supportsStrictMode: false,
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: 'max_tokens',
  thinkingFormat: 'openai',
  requiresReasoningContentOnAssistantMessages: true,
}

/** Positive whole number, or undefined for anything else. */
function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * An output cap that still leaves DSH compaction a message budget.
 *
 * DSH reserves a model's completion cap inside its context window, so a cap at
 * or above the window leaves nothing for messages and model switching fails
 * with "reserves ... leaving no message budget". Kimi's documented
 * `max_completion_tokens` default is the intended fallback, never the ceiling.
 */
function usableOutputCap(contextWindow, maxTokens, fallbackMaxTokens) {
  const context = positiveInt(contextWindow)
  const cap = positiveInt(maxTokens)
  if (context === undefined) return cap ?? positiveInt(fallbackMaxTokens)
  if (cap !== undefined && cap < context) return cap
  const fallback = positiveInt(fallbackMaxTokens)
  return fallback !== undefined && fallback < context ? fallback : undefined
}

/** Repair a preserved entry whose explicit output cap consumes the whole context. */
function repairOutputCap(entry, liveModel, config) {
  if (!Object.hasOwn(entry, 'maxTokens')) return false
  const limits = limitsOf(liveModel.id)
  const contextWindow = positiveInt(entry.contextWindow)
    ?? positiveInt(liveModel.contextWindow)
    ?? limits?.contextWindow
    ?? DEFAULT_CONTEXT_WINDOW
  const maxTokens = usableOutputCap(contextWindow, entry.maxTokens, limits?.maxTokens ?? config.defaultMaxTokens)
  if (maxTokens === entry.maxTokens) return false
  if (maxTokens === undefined) delete entry.maxTokens
  else entry.maxTokens = maxTokens
  return true
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

/** Stable fingerprint for one route snapshot or synchronization plan. */
export function syncValueFingerprint(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

/** Whether a Settings confirmation belongs to this exact synchronization plan. */
export function isSyncConfirmationCurrent(plan, confirmation) {
  return typeof confirmation === 'string' && confirmation.length > 0 && confirmation === plan.syncToken
}

/** Apply a plan only to the exact configuration snapshot it was created from. */
export function applySyncPlanToConfig(current, plan) {
  const currentRoute = current?.providers?.['kimi-coding']
  if (syncValueFingerprint(currentRoute ?? null) !== plan.expectedRouteFingerprint) {
    throw new Error('the kimi-coding route changed during synchronization; check again before writing')
  }
  const next = structuredClone(current ?? {})
  const providers = { ...(next.providers ?? {}) }
  providers['kimi-coding'] = structuredClone(plan.route)
  next.providers = providers
  return next
}

/**
 * Set or clear per-model context and output limits on one route snapshot.
 * A null field removes that explicit value so the entry inherits its catalog
 * default again; every other configured field is preserved.
 */
export function applyModelSettings(route, settings) {
  if (route === null || typeof route !== 'object' || !Array.isArray(route.models)) {
    throw new Error('this profile has no kimi-coding model list to edit')
  }
  const next = structuredClone(route)
  const byId = new Map()
  for (const model of next.models) {
    if (model !== null && typeof model === 'object' && typeof model.id === 'string') byId.set(model.id, model)
  }
  for (const setting of settings) {
    const model = byId.get(setting.id)
    if (model === undefined) throw new Error(`the kimi-coding route does not list ${setting.id}`)
    for (const field of ['contextWindow', 'maxTokens']) {
      if (setting[field] === undefined) continue
      if (setting[field] === null) delete model[field]
      else model[field] = setting[field]
    }
    // DSH compaction reserves the output cap inside the context window; a cap
    // that fills the window makes the model unusable, so refuse to store it.
    const contextWindow = positiveInt(model.contextWindow) ?? limitsOf(setting.id)?.contextWindow
    const maxTokens = positiveInt(model.maxTokens)
    if (maxTokens !== undefined && contextWindow !== undefined && maxTokens >= contextWindow) {
      throw new Error(`the output cap for ${setting.id} must stay below its ${contextWindow}-token context window`)
    }
  }
  return next
}

/**
 * Build the complete next route and report every entry that writing it removes.
 * Configured-but-not-served entries are included in `removed`: they are just as
 * affected by replacing the configured model list as entries in the live route.
 */
export function createSyncPlan(live, currentRoute, served, config) {
  const existing = Array.isArray(currentRoute?.models) ? currentRoute.models : undefined
  const written = new Map()
  for (const entry of existing ?? []) {
    if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') written.set(entry.id, entry)
  }
  const servedSet = new Set(served)
  const pinned = new Set(Array.isArray(config.pinnedModels) ? config.pinnedModels : [])
  let repaired = false
  const models = live.map((model) => {
    const kept = written.get(model.id)
    if (kept !== undefined) {
      const next = typeof kept.name === 'string' && kept.name !== model.name ? { ...kept, name: model.name } : { ...kept }
      if (repairOutputCap(next, model, config)) repaired = true
      return next
    }
    if (servedSet.has(model.id)) return { id: model.id }
    const limits = limitsOf(model.id)
    const contextWindow = model.contextWindow ?? limits?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    const entry = {
      id: model.id,
      name: model.name,
      contextWindow,
      maxTokens: usableOutputCap(contextWindow, model.maxTokens ?? limits?.maxTokens, config.defaultMaxTokens),
      input: model.input,
      compat: { ...KIMI_COMPAT },
    }
    if (entry.maxTokens === undefined) delete entry.maxTokens
    if (model.efforts !== undefined) entry.reasoningEfforts = model.efforts
    return entry
  })
  const liveIds = new Set(live.map(model => model.id))
  const configuredIds = [...written.keys()]
  const currentIds = [...new Set([...configuredIds, ...served])]
  // Pinned models survive a full sync even when the catalog no longer lists
  // them: configured entries keep their fields, served-only ones drop to a
  // bare entry, and neither is reported as removed.
  const pinnedKept = []
  for (const id of currentIds) {
    if (!pinned.has(id) || liveIds.has(id)) continue
    const kept = written.get(id)
    models.push(kept !== undefined ? kept : { id })
    pinnedKept.push(id)
  }
  const added = live.filter(model => !servedSet.has(model.id)).map(model => model.id)
  const kept = live.filter(model => servedSet.has(model.id)).map(model => model.id)
  const removed = currentIds.filter(id => !liveIds.has(id) && !pinned.has(id))
  const unchanged = existing !== undefined
    && existing.length === models.length
    && existing.every((entry, index) => entry?.id === models[index]?.id && entry?.name === models[index]?.name)
  const changed = added.length > 0 || removed.length > 0 || repaired || (existing !== undefined && !unchanged)
  const route = structuredClone({
    ...(currentRoute ?? {}),
    apiKeyEnv: typeof currentRoute?.apiKeyEnv === 'string' ? currentRoute.apiKeyEnv : config.apiKeyEnv,
    api: typeof currentRoute?.api === 'string' ? currentRoute.api : 'openai-completions',
    baseURL: typeof currentRoute?.baseURL === 'string' ? currentRoute.baseURL : config.baseURL,
    models,
  })
  const expectedRouteFingerprint = syncValueFingerprint(currentRoute ?? null)
  return {
    added,
    kept,
    removed,
    pinnedKept,
    changed,
    route,
    expectedRouteFingerprint,
    syncToken: syncValueFingerprint({
      expectedRouteFingerprint,
      endpoint: config.endpoint,
      credentialRef: config.apiKeyEnv,
      pinned: [...pinned].sort(),
      served: [...served].sort(),
      route,
    }),
  }
}
