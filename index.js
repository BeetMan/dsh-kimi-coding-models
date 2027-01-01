/**
 * Keep this profile's `kimi-coding` LLM route in step with Kimi Coding's live
 * model catalog. The Settings panel and the agent tool call the same Host
 * operation; configuration is persisted through the profile's settings seam.
 */
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { REMOTE } from './remote.js'
import { limitsOf } from './kimi-limits.js'
import { appendSample, trendView } from './quota-trend.js'
import { AUTO_SYNC_TICK_MS, MAX_SYNC_INTERVAL_MINUTES, isAutoSyncDue } from './auto-sync.js'
import { applyModelSettings, applySyncPlanToConfig, createSyncPlan, isSyncConfirmationCurrent } from './sync-plan.js'
import { findInstallAnchor, installAnchorCandidates } from './install-anchor.js'

// Linked local bundles resolve modules from their real directory, not the
// profile's node_modules. Resolve only official runtime packages from the DSH
// installation so a fresh clone needs no dependency-install step. The Host
// process has no DSH_INSTALL_DIR (only shell-tool executions receive that
// overlay), so use the CLI entry point or the packaged Desktop paths as well.
const installCandidates = installAnchorCandidates()
const installAnchor = findInstallAnchor({ candidates: installCandidates })
if (installAnchor === undefined) throw new Error(
  `kimi-coding-models: could not locate the running DSH installation (tried: ${installCandidates.join(', ') || 'nothing'})`,
)
const hostRequire = createRequire(join(installAnchor, 'package.json'))
/** This plugin's own package version, for an honest client identification. */
let PLUGIN_VERSION = '0.0.0'
try {
  PLUGIN_VERSION = createRequire(import.meta.url)('./package.json').version ?? PLUGIN_VERSION
} catch {
  // Linked checkouts without a resolvable manifest keep the fallback.
}
const z = hostRequire('@deepseek-ai/schemastery')
// dsh-typert-protocol is ESM. Requiring it here would race the host's own
// parallel plugin imports (Node's ERR_REQUIRE_ESM_RACE_CONDITION on `dsh web`),
// so apply() awaits it instead and builds the service facade afterwards.

/** LLM provider route this plugin maintains. */
const PROVIDER = 'kimi-coding'
/** Configuration row that owns the route. */
const PI_AI_ENTRY = 'llm-pi-ai'
/** Default live catalog endpoint. */
const DEFAULT_ENDPOINT = 'https://api.kimi.com/coding/v1/models'
/** Default OpenAI-compatible base URL of the route. */
const DEFAULT_BASE_URL = 'https://api.kimi.com/coding/v1'
/** Default Kimi Coding subscription-quota endpoint. */
const DEFAULT_USAGE_ENDPOINT = 'https://api.kimi.com/coding/v1/usages'
/** Default credential reference holding the Kimi Coding API key. */
const DEFAULT_API_KEY_ENV = 'KIMI_CODING_API_KEY'
/** Output cap assumed when the listing discloses none; Kimi documents 131072 for K3. */
const DEFAULT_MAX_TOKENS = 131_072
/** Request modalities this harness can attach. */
const SUPPORTED_INPUTS = new Set(['text', 'image'])
/** Credential-reference grammar accepted by the Settings panel. */
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
/**
 * Announced Kimi Code retirements. While the live catalog still lists one of
 * these model ids it is "retiring soon"; once the catalog drops it, it is
 * delisted. Keep the ids and dated notice in sync with client.js.
 */
const RETIREMENT_NOTICE_URL = 'https://www.kimi.com/code/docs/en/kimi-code/models.html'
const RETIREMENTS = [
  {
    models: { 'kimi-for-coding': 'K2.8 Preview', 'kimi-for-coding-highspeed': 'K2.7 Code Highspeed' },
    notice: 'K2.8 Preview and K2.7 Code Highspeed will be retired from the Kimi Code Plan on '
      + '2027-01-12 at 20:00 (UTC+8). Please switch your sessions to K3.1 Pro, K3.2 Flash, or another available '
      + 'model in advance. Requests with a non-standard model ID may also fail with a request error instead of '
      + 'falling back to K2.8 Preview; enter an exact model ID from Model Overview rather than a model version '
      + 'name or a custom spelling.',
  },
  {
    models: { k3: 'K3', 'k3-256k': 'K3 256K' },
    notice: 'No retirement date has been announced. Switch to K3.1 Pro or K3.2 Flash in advance.',
  },
]

/**
 * HMR keeps the active reload transaction in an AsyncLocalStorage on its
 * service. A timer created while a plugin is hot-reloaded inherits that
 * context, and a configuration write started from it would be rejected as a
 * nested HMR transaction. Background syncs therefore run outside that context
 * whenever the service exposes it; without HMR they run unchanged.
 */
function hmrTransactionStorage(ctx) {
  const hmr = ctx.get('hmr')
  if (hmr === undefined || hmr === null) return undefined
  if (hmr.executing instanceof AsyncLocalStorage) return hmr.executing
  for (const value of Object.values(hmr)) {
    if (value instanceof AsyncLocalStorage) return value
  }
  return undefined
}

/** Data-only fields; Settings serializes these schemas for the browser. */
const fields = {
  /** Live model listing to read. */
  endpoint: z.string().default(DEFAULT_ENDPOINT),
  /** Base URL to give the route when it declares none. */
  baseURL: z.string().default(DEFAULT_BASE_URL),
  /** Kimi Coding subscription-quota listing to read. */
  usageEndpoint: z.string().default(DEFAULT_USAGE_ENDPOINT),
  /** Credential reference holding the Kimi Coding API key, never the key itself. */
  apiKeyEnv: z.string().role('credential-ref').pattern(CREDENTIAL_REF_PATTERN).default(DEFAULT_API_KEY_ENV),
  /** Output cap for a model whose listing discloses none. */
  defaultMaxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_TOKENS),
  /** Run one background sync on the next plugin activation. */
  syncOnStart: z.boolean().default(false),
  /** Run a background sync at most once per this many minutes; 0 disables it. */
  syncIntervalMinutes: z.number().step(1).min(0).max(MAX_SYNC_INTERVAL_MINUTES).default(0),
  /** Show the quota pill while the conversation uses the kimi-coding route. */
  showChatQuota: z.boolean().default(true),
  /** Visual treatment of the chat quota pill. */
  chatQuotaStyle: z.union([
    z.const('badge'), z.const('plain'), z.const('bars'), z.const('rings'), z.const('donut'),
    z.const('ring'), z.const('bar'), z.const('dot'), z.const('spark'),
  ]).default('badge'),
  /** Draw the bordered pill around the chat quota indicator. */
  chatQuotaBorder: z.boolean().default(true),
  /** Kimi Code platform whose endpoint presets the Settings page offers. */
  platform: z.union([z.const('china'), z.const('global')]).default('china'),
  /** Model ids that survive synchronization even when the catalog drops them. */
  pinnedModels: z.array(z.string()).default([]),
}

/** Plain schema used for diagnostics and non-Loader callers. */
export const PlainConfig = z.object(fields)
/** Every field is live-editable on Settings → Kimi Coding. */
export const Config = z.object(Object.fromEntries(
  Object.entries(fields).map(([key, schema]) => [key, schema.volatile()]),
))

/** Services this plugin requires. */
export const inject = ['tools']

/** Read current values from Loader volatile references. */
function currentConfig(config) {
  return Object.fromEntries(Object.keys(fields).map(key => [key, config[key].get()]))
}

/** A positive integer, or undefined. */
function positiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** Request modalities this harness can attach, from one listing entry. */
function inputsOf(entry) {
  const declared = entry?.modalities?.input
  const inputs = Array.isArray(declared) ? declared.filter(input => SUPPORTED_INPUTS.has(input)) : []
  return inputs.length > 0 ? inputs : ['text']
}

/** Selectable reasoning efforts, from one listing entry's thinking metadata. */
function effortsOf(entry) {
  const valid = entry?.think_efforts?.valid_efforts
  if (!Array.isArray(valid)) return undefined
  const efforts = {}
  for (const effort of valid) {
    if (typeof effort === 'string' && effort.length > 0) efforts[effort] = effort
  }
  return Object.keys(efforts).length > 0 ? efforts : undefined
}

/** Normalize selector labels to a single, recognizable Kimi prefix. */
function kimiDisplayName(raw) {
  const name = String(raw).trim()
  return /^kimi(?:\s|[-_]|$)/i.test(name) ? name : `Kimi ${name}`
}

/** One live catalog entry reduced to the fields a route entry needs. */
function toLiveModel(entry) {
  const displayName = typeof entry.display_name === 'string' && entry.display_name.length > 0 ? entry.display_name : entry.id
  return {
    id: entry.id,
    name: kimiDisplayName(displayName),
    contextWindow: positiveInt(entry.context_length) ?? positiveInt(entry.limit?.context),
    maxTokens: positiveInt(entry.limit?.output) ?? positiveInt(entry.max_output_tokens),
    input: inputsOf(entry),
    efforts: effortsOf(entry),
  }
}

/** Resolve the API key: the credential store first, then the process environment. */
async function resolveApiKey(ctx, name) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(name)
      if (hit !== undefined && typeof hit.value === 'string' && hit.value.length > 0) return hit.value
    } catch {
      // An unusable reference falls through to the environment below.
    }
  }
  const ambient = process.env[name]
  return typeof ambient === 'string' && ambient.length > 0 ? ambient : undefined
}

/** Accept HTTPS endpoints and HTTP proxies on the loopback interface. */
function endpointUrl(value) {
  const url = URL.parse(value)
  if (url?.protocol === 'https:') return url
  if (url?.protocol === 'http:') {
    const host = url.hostname
    if (host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host)) return url
  }
  throw new Error('use an HTTPS endpoint or a loopback HTTP address')
}

/** Keep credentials and query parameters out of reports and diagnostics. */
function displayEndpoint(url) {
  return url.origin + url.pathname
}

async function readEndpoint(url, headers, signal) {
  const label = displayEndpoint(url)
  const deadline = AbortSignal.timeout(30_000)
  const requestSignal = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
  let response
  try {
    response = await fetch(url, { headers, signal: requestSignal })
  } catch {
    const reason = signal?.aborted ? 'cancelled' : deadline.aborted ? 'timed out after 30 seconds' : 'unreachable'
    throw new Error(`could not read ${label} (${reason})`)
  }
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? '; check the Kimi Coding API key' : ''
    throw new Error(`${label} answered ${response.status}${hint}`)
  }
  try {
    return await response.json()
  } catch {
    throw new Error(`${label} did not answer JSON`)
  }
}

/** Read the complete live catalog before planning any removals. */
async function fetchLiveModels(url, apiKey, signal) {
  const headers = { accept: 'application/json' }
  if (apiKey !== undefined) headers.authorization = `Bearer ${apiKey}`
  const body = await readEndpoint(url, headers, signal)
  if (!Array.isArray(body?.data)) throw new Error(`${displayEndpoint(url)} did not answer a model listing`)
  if (body.data.some(row => typeof row?.id !== 'string' || !row.id.trim())) {
    throw new Error(`${displayEndpoint(url)} returned a model without a valid id`)
  }
  return body.data.map(toLiveModel)
}

/** A finite non-negative number from Kimi's string-or-number quota fields. */
function quotaNumber(value) {
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

/** Normalize one quota window without retaining account or wallet metadata. */
function quotaWindow(detail, usedRatio, fallbackResetAt, durationMinutes) {
  const ratio = quotaNumber(usedRatio)
  // Ratio-only payloads omit absolute counts. A 100-unit scale preserves the
  // reported percentage and lets the tool show the same consumption facts.
  const limit = quotaNumber(detail?.limit) ?? (ratio === undefined ? undefined : 100)
  if (limit === undefined) throw new Error('the quota response did not provide a usable limit')
  const remainingField = quotaNumber(detail?.remaining)
  const used = quotaNumber(detail?.used)
    ?? (ratio !== undefined ? ratio * limit
      : remainingField === undefined ? undefined : Math.max(0, limit - remainingField))
  if (used === undefined) throw new Error('the quota response did not provide usable consumption')
  const remaining = remainingField ?? Math.max(0, limit - used)
  const resetAt = detail?.resetTime ?? fallbackResetAt
  if (typeof resetAt !== 'string' || !Number.isFinite(Date.parse(resetAt))) {
    throw new Error('the quota response did not provide a usable reset time')
  }
  return {
    limit,
    used,
    remaining,
    usedPercent: ratio !== undefined ? ratio * 100 : limit > 0 ? used / limit * 100 : 0,
    resetAt,
    ...durationMinutes === undefined ? {} : { durationMinutes },
  }
}

/** Read Kimi Coding's subscription quota through its live usage endpoint. */
async function readUsage(ctx, config, signal) {
  const apiKey = await resolveApiKey(ctx, config.apiKeyEnv)
  const headers = { accept: 'application/json', 'user-agent': `dsh-kimi-coding-models/${PLUGIN_VERSION}` }
  if (apiKey !== undefined) headers.authorization = `Bearer ${apiKey}`
  const body = await readEndpoint(endpointUrl(config.usageEndpoint), headers, signal)
  // An inactive or expired subscription answers 200 with an empty object:
  // there is no quota to report, and inventing one would be wrong.
  if (body === null || typeof body !== 'object' || Array.isArray(body)
    || (body.limits === undefined && body.usage === undefined && body.usages === undefined)) {
    throw new Error('Kimi Coding returned no subscription quota; the subscription may be inactive or expired')
  }
  const rolling = Array.isArray(body?.limits)
    ? body.limits.find(item => item?.window?.duration === 300 && item?.window?.timeUnit === 'TIME_UNIT_MINUTE') ?? body.limits[0]
    : undefined
  const duration = quotaNumber(rolling?.window?.duration)
  const durationMinutes = duration === undefined ? 300
    : rolling?.window?.timeUnit === 'TIME_UNIT_HOUR' ? duration * 60 : duration
  const membership = body?.user?.membership?.level
  const weeklyRatio = quotaNumber(body?.usages?.limit_7d?.used_ratio)
  const monthlyRatio = quotaNumber(body?.usages?.limit_month_total?.used_ratio)
  // Kimi's newer plans have no weekly pool: `usage` is a fixed placeholder
  // and the real second window is the shared monthly allowance. Prefer a
  // usable limit_7d ratio; otherwise show limit_month_total when present.
  const weeklyKind = weeklyRatio === undefined && monthlyRatio !== undefined ? 'monthly' : 'weekly'
  return {
    checkedAt: new Date().toISOString(),
    rolling: quotaWindow(rolling?.detail, body?.usages?.limit_5h?.used_ratio, body?.usages?.limit_5h?.reset_time, durationMinutes),
    weeklyKind,
    weekly: weeklyKind === 'monthly'
      ? quotaWindow(undefined, monthlyRatio, body?.usages?.limit_month_total?.reset_time, 30 * 24 * 60)
      : quotaWindow(body?.usage, weeklyRatio, body?.usages?.limit_7d?.reset_time),
    ...typeof membership === 'string' && membership.length > 0 ? { membership } : {},
  }
}

/** Model ids the route currently advertises, empty when the route is absent. */
async function servedModelIds(ctx) {
  const llm = ctx.get('llm')
  if (llm === undefined) return []
  try {
    const models = await llm.listModels(PROVIDER)
    return models.map(model => model.id)
  } catch (error) {
    throw new Error(`could not list the models currently served by ${PROVIDER}`, { cause: error })
  }
}

/** The complete configured route, used to plan and guard one exact write. */
function configuredRoute(ctx) {
  const editor = ctx.get('configEditor')
  if (editor === undefined) return undefined
  const entry = editor.entries().find(item => item.options.id === PI_AI_ENTRY)
  return entry?.options.config?.providers?.[PROVIDER]
}

/** Write one planned route only if the current route still matches its snapshot. */
async function writeRoute(ctx, plan) {
  const editor = ctx.get('configEditor')
  if (editor === undefined) {
    throw new Error('this profile has no configuration editor, so the model list cannot be saved')
  }
  const entry = editor.entries().find(item => item.options.id === PI_AI_ENTRY)
  if (entry === undefined) {
    throw new Error(`this profile has no "${PI_AI_ENTRY}" entry to configure the ${PROVIDER} route on`)
  }
  await editor.edit(entry, current => applySyncPlanToConfig(current, plan))
}

/** One configured model reduced to the fields the Settings editor needs. */
function modelSummary(model) {
  const limits = limitsOf(model.id)
  return {
    id: model.id,
    ...typeof model.name === 'string' && model.name.length > 0 ? { name: model.name } : {},
    ...positiveInt(model.maxTokens) === undefined ? {} : { maxTokens: model.maxTokens },
    ...positiveInt(model.contextWindow) === undefined ? {} : { contextWindow: model.contextWindow },
    ...limits === undefined ? {} : {
      ...limits.contextWindow === undefined ? {} : { piContextWindow: limits.contextWindow },
      ...limits.maxTokens === undefined ? {} : { piMaxTokens: limits.maxTokens },
    },
  }
}

/** Configured route models as the Settings editor sees them. */
function configuredModels(ctx) {
  const route = configuredRoute(ctx)
  const models = Array.isArray(route?.models) ? route.models : []
  return {
    provider: PROVIDER,
    models: models
      .filter(model => model !== null && typeof model === 'object'
        && typeof model.id === 'string' && model.id.length > 0)
      .map(modelSummary),
  }
}

/** Set or clear explicit context and output limits on configured route entries. */
async function writeModelSettings(ctx, settings) {
  const editor = ctx.get('configEditor')
  if (editor === undefined) {
    throw new Error('this profile has no configuration editor, so model limits cannot be saved')
  }
  const entry = editor.entries().find(item => item.options.id === PI_AI_ENTRY)
  if (entry === undefined) {
    throw new Error(`this profile has no "${PI_AI_ENTRY}" entry to configure the ${PROVIDER} route on`)
  }
  await editor.edit(entry, (current) => {
    const providers = { ...(current?.providers ?? {}) }
    providers[PROVIDER] = applyModelSettings(providers[PROVIDER], settings)
    return { ...current, providers }
  })
  return configuredModels(ctx)
}

/** One check-and-optionally-write pass shared by the tool, UI, and startup sync. */
async function sync(ctx, config, apply, signal, options = {}) {
  const apiKey = await resolveApiKey(ctx, config.apiKeyEnv)
  const endpoint = endpointUrl(config.endpoint)
  const live = await fetchLiveModels(endpoint, apiKey, signal)
  const served = await servedModelIds(ctx)
  const route = configuredRoute(ctx)
  let plan = createSyncPlan(live, route, served, config)
  // A pin toggle during the catalog flight must not be lost: recompute the
  // plan from the live configuration. Confirmed UI writes then reject the old
  // confirmation token and ask for a fresh review; tool and background writes
  // apply the recomputed plan.
  if (apply) {
    const fresh = options.freshConfig?.() ?? config
    if (JSON.stringify(fresh.pinnedModels ?? []) !== JSON.stringify(config.pinnedModels ?? [])) {
      plan = createSyncPlan(live, configuredRoute(ctx), served, fresh)
    }
  }
  if (apply && live.length === 0 && plan.removed.length > 0 && !options.requireConfirmation) {
    throw new Error('the catalog is empty; review and confirm the removals in Settings → Kimi Coding')
  }
  const confirmationCurrent = !options.requireConfirmation
    || isSyncConfirmationCurrent(plan, options.confirmation)
  const staleConfirmation = Boolean(apply && plan.changed && !confirmationCurrent)
  const write = apply && plan.changed && confirmationCurrent
  if (write) {
    if (typeof route?.baseURL !== 'string') endpointUrl(config.baseURL)
    await writeRoute(ctx, plan)
  }
  return {
    provider: PROVIDER,
    endpoint: displayEndpoint(endpoint),
    checkedAt: new Date().toISOString(),
    live: live.map(model => ({ id: model.id, name: model.name })),
    served: write ? await servedModelIds(ctx) : served,
    added: plan.added,
    kept: plan.kept,
    removed: plan.removed,
    pinnedKept: plan.pinnedKept,
    applied: write,
    changed: plan.changed,
    syncToken: plan.syncToken,
    confirmationStale: staleConfirmation,
  }
}

/** Client-callable facade over the same operation the agent tool invokes. */
function defineTypertFacades(RemoteError, TypertRemoteService) {
  class KimiCodingModelsService extends TypertRemoteService {
    constructor(ctx, options) {
      super(ctx, 'kimiCodingModels')
      this.options = options
    }

    async read(signal) {
      try {
        return await this.options.operation(false, signal)
      } catch (error) {
        throw remoteFailure(error)
      }
    }

    async usage(force, signal) {
      try {
        return await this.options.usage(force, signal)
      } catch (error) {
        throw remoteFailure(error)
      }
    }

    async sync(apply, confirmation, signal) {
      try {
        return await this.options.operation(apply, signal, { requireConfirmation: true, confirmation })
      } catch (error) {
        throw remoteFailure(error)
      }
    }

    async models() {
      try {
        return this.options.models()
      } catch (error) {
        throw remoteFailure(error)
      }
    }

    async saveModels(input, signal) {
      try {
        return await this.options.saveModels(input.models)
      } catch (error) {
        throw remoteFailure(error)
      }
    }
  }

  /** Preserve the actionable reason in the Settings panel. */
  function remoteFailure(error) {
    if (error instanceof RemoteError) return error
    return new RemoteError(
      'kimi-coding-models/operation-failed',
      error instanceof Error ? error.message : String(error),
      {},
      { cause: error },
    )
  }

  return { KimiCodingModelsService, remoteFailure }
}

/** Model-facing report. */
function formatReport(value) {
  const lines = [
    `Kimi Coding catalog (${value.endpoint}): ${value.live.length} model(s).`,
    `Live: ${value.live.map(model => `${model.id} (${model.name})`).join(', ')}`,
    `Route ${value.provider} currently serves: ${value.served.length > 0 ? value.served.join(', ') : '(none)'}`,
  ]
  const notices = []
  for (const { models, notice } of RETIREMENTS) {
    const names = value.live.filter(model => Object.hasOwn(models, model.id))
      .map(model => `${model.id} (${models[model.id]})`)
    if (names.length > 0) notices.push(`Retiring soon: ${names.join(', ')}`, `Official notice: ${notice}`)
  }
  if (notices.length > 0) lines.push(...notices, `Notice source: ${RETIREMENT_NOTICE_URL}`)
  if (value.applied) {
    lines.push(value.added.length > 0
      ? `Added to the route: ${value.added.join(', ')}`
      : 'Wrote the live catalog into the route configuration.')
    lines.push('The model selector now offers every model above.')
    if (value.removed.length > 0) lines.push(`Dropped (no longer published): ${value.removed.join(', ')}`)
  } else {
    if (value.added.length > 0) lines.push(`Not served yet: ${value.added.join(', ')}`)
    if (value.removed.length > 0) lines.push(`Configured or served but no longer published: ${value.removed.join(', ')}`)
    if (value.live.length === 0 && value.removed.length > 0) {
      lines.push('Review and confirm the empty catalog in Settings → Kimi Coding to remove these models.')
    } else {
      lines.push(value.changed
        ? 'Nothing was written. Call again with apply: true to update the route.'
        : 'The route already matches the live catalog.')
    }
  }
  if (value.pinnedKept.length > 0) {
    lines.push(`Pinned but delisted (calls may fail; unpin and sync to remove): ${value.pinnedKept.join(', ')}`)
  }
  return lines.join('\n')
}

/** Shared output schema for one normalized quota window. */
const QUOTA_WINDOW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['limit', 'used', 'remaining', 'usedPercent', 'resetAt'],
  properties: {
    limit: { type: 'number' },
    used: { type: 'number' },
    remaining: { type: 'number' },
    usedPercent: { type: 'number' },
    resetAt: { type: 'string' },
    durationMinutes: { type: 'number' },
  },
}

function exhaustionDuration(hours) {
  if (hours < 1 / 60) return 'less than a minute'
  if (hours < 1) return `~${Math.round(hours * 60)} min`
  return `~${Math.round(hours)}h`
}

/** Model-facing quota report. */
function formatUsageReport(value) {
  const format = (label, window) => `${label}: ${window.usedPercent.toFixed(1)}% used, `
    + `${Number(window.remaining.toFixed(2))}/${window.limit} remaining; resets ${window.resetAt}`
  const secondLabel = value.weeklyKind === 'monthly' ? 'monthly quota' : '7-day quota'
  const secondWindow = value.weeklyKind === 'monthly' ? 'monthly' : '7-day'
  const lines = [
    format('5-hour rolling quota', value.rolling),
    format(secondLabel, value.weekly),
    `Checked ${value.checkedAt}`,
  ]
  if (value.trend?.rollingHoursToExhaustion != null) {
    lines.push(`At the current pace the 5-hour window fills in ${exhaustionDuration(value.trend.rollingHoursToExhaustion)}.`)
  }
  if (value.trend?.weeklyHoursToExhaustion != null) {
    lines.push(`At the current pace the ${secondWindow} window fills in ${exhaustionDuration(value.trend.weeklyHoursToExhaustion)}.`)
  }
  if (value.membership !== undefined) lines.push(`Membership: ${value.membership}`)
  return lines.join('\n')
}

/** Normalize the tool's optional per-model limit edits. */
function normalizedModelSettings(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('models must be an array of { id, contextWindow?, maxTokens? } entries')
  return value.map((setting) => {
    if (setting === null || typeof setting !== 'object' || typeof setting.id !== 'string' || setting.id.length === 0) {
      throw new Error('each model entry needs the model id')
    }
    const model = { id: setting.id }
    for (const field of ['contextWindow', 'maxTokens']) {
      if (setting[field] === undefined) continue
      if (setting[field] === null) {
        model[field] = null
        continue
      }
      if (!Number.isInteger(setting[field]) || setting[field] <= 0) {
        throw new Error(`the ${field} for ${setting.id} must be a positive whole number or null`)
      }
      model[field] = setting[field]
    }
    if (!Object.hasOwn(model, 'contextWindow') && !Object.hasOwn(model, 'maxTokens')) {
      throw new Error(`the entry for ${setting.id} sets no limit`)
    }
    return model
  })
}

/** Model-facing report of the configured models and their explicit limits. */
function formatModelsReport(value) {
  if (value.models.length === 0) return `The ${value.provider} route currently lists no models.`
  const lines = [`${value.provider} route: ${value.models.length} model(s).`]
  for (const model of value.models) {
    const context = model.contextWindow === undefined ? 'inherits the catalog context' : `context ${model.contextWindow}`
    const output = model.maxTokens === undefined ? 'inherits the catalog output cap' : `max output ${model.maxTokens}`
    lines.push(`- ${model.name ?? model.id} (${model.id}): ${context}; ${output}`)
  }
  return lines.join('\n')
}

/** Register the Remote service, model-sync and quota tools, Settings policy, startup sync, and interval sync. */
export async function apply(ctx, config) {
  // Await the ESM-only protocol package: a top-level require() loses the race
  // against the host's parallel plugin imports when several bundles start.
  const { RemoteError, TypertRemoteService } = await import(
    pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-typert-protocol')).href,
  )
  const { KimiCodingModelsService } = defineTypertFacades(RemoteError, TypertRemoteService)
  const current = () => currentConfig(config)
  const transaction = hmrTransactionStorage(ctx)
  const outsideTransaction = operation => transaction === undefined ? operation() : transaction.exit(operation)
  const warn = message => ctx.logger?.('kimi-coding-models')?.warn?.(message)
  const info = message => ctx.logger?.('kimi-coding-models')?.info?.(message)
  // The UI, the agent tool, the startup sync, and the interval scheduler share
  // one in-flight flag so a background write never races a foreground one.
  let syncing = false
  const runSync = async (apply, signal, options) => {
    if (syncing) throw new Error('a Kimi Coding catalog check or sync is already in progress')
    syncing = true
    try {
      return await sync(ctx, current(), apply, signal, { ...options, freshConfig: current })
    } finally {
      syncing = false
    }
  }
  const operation = (apply, signal, options) => runSync(apply, signal, options)
  // Short-TTL cache so agent loops and the per-minute pill refresh share one
  // upstream read; callers pass force for an explicit refresh. Plain reads in
  // the same context also share one in-flight request. The cached value
  // carries the trend computed from the current reading, so cache hits look
  // exactly like the first response. A caller's cancellation never aborts the
  // shared request; forced reads honor their own signal.
  let usageCache
  let usageInflight
  const historyDir = join(homedir(), '.dsh', 'kimi-coding-quota-history')
  /** Per-context parsed files, so Host processes never share one writable state. */
  const historyFiles = new Map()
  /** Monotonic request order, meaningful only inside this Host instance. */
  let usageSeq = 0
  /** Highest accepted sequence per context key; never persisted. */
  const lastAccepted = new Map()
  /** Isolate history per profile, quota endpoint (including its query), and credential reference. */
  const contextIdOf = (cfg) => {
    let profileHome = process.env.DSH_PROFILE_DIR
    try {
      profileHome ??= ctx.get('profileContext')?.dir
    } catch {
      // Service lookup stays best-effort; the fallback still isolates by endpoint.
    }
    return createHash('sha256')
      .update(JSON.stringify([profileHome ?? 'default', String(cfg.usageEndpoint), cfg.apiKeyEnv]))
      .digest('hex').slice(0, 16)
  }
  const historyPath = contextId => join(historyDir, `${contextId}.json`)
  const loadHistoryFile = async (contextId) => {
    if (!historyFiles.has(contextId)) {
      try {
        const parsed = JSON.parse(await readFile(historyPath(contextId), 'utf8'))
        historyFiles.set(contextId, {
          samples: parsed?.version === 2 && Array.isArray(parsed?.samples) ? parsed.samples : [],
          // Request sequences do not survive a restart; a fresh Host starts at zero.
          lastSeq: 0,
        })
      } catch {
        historyFiles.set(contextId, { samples: [], lastSeq: 0 })
      }
    }
    return historyFiles.get(contextId)
  }
  /**
   * Record one accepted response. Every accepted response advances the
   * context high-water mark — even when the sampling interval keeps it off
   * disk — so a slower, earlier-initiated request cannot land afterwards.
   * Returns whether the sample was appended to disk.
   */
  const recordSample = async (contextId, sample, seq, due) => {
    try {
      const file = await loadHistoryFile(contextId)
      if (seq <= file.lastSeq) return false
      file.lastSeq = seq
      if (!due) return false
      file.samples = appendSample(file.samples, sample, sample.t)
      await mkdir(historyDir, { recursive: true })
      await writeFile(historyPath(contextId), JSON.stringify({ version: 2, samples: file.samples }), 'utf8')
      return true
    } catch {
      // History is advisory; it must never break a quota read.
      return false
    }
  }
  const readQuota = async (cfg, signal, seq) => {
    const value = await readUsage(ctx, cfg, signal)
    const contextId = contextIdOf(cfg)
    const now = Date.parse(value.checkedAt)
    const current = {
      t: now,
      rollingPercent: value.rolling.usedPercent,
      weeklyKind: value.weeklyKind,
      weeklyPercent: value.weekly.usedPercent,
      rollingResetAt: value.rolling.resetAt,
      weeklyResetAt: value.weekly.resetAt,
    }
    const disk = (await loadHistoryFile(contextId)).samples
    let view = disk
    if (Number.isFinite(now)) {
      const last = disk.at(-1)
      const appended = await recordSample(contextId, current, seq,
        last === undefined || now - last.t >= 45_000)
      if (appended) {
        view = (await loadHistoryFile(contextId)).samples
      } else if (last !== undefined && last.t === now) {
        // Same-millisecond reading: replace the curve endpoint with it.
        view = [...disk.slice(0, -1), current]
      } else {
        // Keep the on-disk cadence, but never let the returned curve lag a
        // fresh reading: overlay the current point between disk samples.
        view = [...disk, current]
      }
    }
    const trend = trendView(view)
    return trend === undefined ? value : { ...value, trend }
  }
  /** Wait on a shared promise but end promptly when this caller is cancelled. */
  const awaitFor = (promise, signal) => {
    if (signal === undefined) return promise
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('cancelled'))
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }
  const usage = async (force, signal) => {
    signal?.throwIfAborted()
    const cfg = current()
    const key = JSON.stringify([cfg.usageEndpoint, cfg.apiKeyEnv])
    if (!force) {
      if (usageCache?.key === key && Date.now() - usageCache.at < 60_000) return usageCache.value
      if (usageInflight?.key === key) return awaitFor(usageInflight.promise, signal)
    }
    const seq = ++usageSeq
    const promise = readQuota(cfg, force ? signal : undefined, seq)
      .then((value) => {
        // Acceptance follows initiation order per context: a late answer from
        // an earlier request never evicts a fresher one, even after another
        // context borrowed the single cache slot.
        const accepted = lastAccepted.get(key) ?? 0
        if (seq > accepted) {
          lastAccepted.set(key, seq)
          usageCache = { key, at: Date.now(), value }
        }
        return value
      })
      .finally(() => {
        if (usageInflight?.promise === promise) usageInflight = undefined
      })
    if (!force) usageInflight = { key, promise }
    return awaitFor(promise, signal)
  }

  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: REMOTE.package,
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: REMOTE.descriptors,
    }), 'kimi-coding-models: remote descriptors')
  })
  ctx.plugin(KimiCodingModelsService, {
    operation,
    usage,
    models: () => configuredModels(ctx),
    saveModels: settings => writeModelSettings(ctx, settings),
  })
  ctx.inject(['settings'], (scope) => {
    scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber), 'kimi-coding-models: custom settings page')
  })

  ctx.tools.register({
    name: 'kimi_coding_models',
    description: "Read Kimi Coding's live model catalog and compare it with this profile's kimi-coding route. "
      + 'With apply, write every published model into the route configuration so model selectors offer it. '
      + 'Returns the live catalog, the models the route currently serves, and what changed. '
      + 'Live models announced for retirement are reported as retiring soon with the official notice. '
      + 'Pinned entries missing from the live catalog are reported in pinnedKept as delisted and may fail when called.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        apply: {
          type: 'boolean',
          description: 'Write the live catalog into the profile configuration. Omit to only report the difference.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['provider', 'endpoint', 'checkedAt', 'live', 'served', 'added', 'kept', 'removed', 'pinnedKept', 'applied', 'changed', 'syncToken', 'confirmationStale'],
        properties: {
          provider: { type: 'string' },
          endpoint: { type: 'string' },
          checkedAt: { type: 'string' },
          live: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'name'],
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
              },
            },
          },
          served: { type: 'array', items: { type: 'string' } },
          added: { type: 'array', items: { type: 'string' } },
          kept: { type: 'array', items: { type: 'string' } },
          removed: { type: 'array', items: { type: 'string' } },
          pinnedKept: { type: 'array', items: { type: 'string' } },
          applied: { type: 'boolean' },
          changed: { type: 'boolean' },
          syncToken: { type: 'string' },
          confirmationStale: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatReport(value) }],
      presentationMeta: (_args, value) => value,
    },
    timeoutMs: 60_000,
    execute: async (args, exec) => operation(args?.apply === true, exec.signal),
  })

  ctx.tools.register({
    name: 'kimi_coding_usage',
    description: "Read the current Kimi Coding subscription quota: the 5-hour rolling window and the plan's "
      + '7-day or monthly quota, including used percentage, reset times, and trend. Results are cached for '
      + '60 seconds; pass force to bypass. This is read-only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        force: {
          type: 'boolean',
          description: 'Skip the 60-second cache and read the quota endpoint again.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['checkedAt', 'rolling', 'weekly', 'weeklyKind'],
        properties: {
          checkedAt: { type: 'string' },
          rolling: QUOTA_WINDOW_SCHEMA,
          weekly: QUOTA_WINDOW_SCHEMA,
          weeklyKind: { type: 'string', enum: ['weekly', 'monthly'] },
          membership: { type: 'string' },
          trend: {
            type: 'object',
            additionalProperties: false,
            required: ['rolling', 'weekly', 'rollingHoursToExhaustion', 'weeklyHoursToExhaustion'],
            properties: {
              rolling: { type: 'array', items: { type: 'number' } },
              weekly: { type: 'array', items: { type: 'number' } },
              rollingHoursToExhaustion: { oneOf: [{ type: 'number' }, { type: 'null' }] },
              weeklyHoursToExhaustion: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatUsageReport(value) }],
      presentationMeta: (_args, value) => value,
    },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => usage(args?.force === true, exec.signal),
  })

  ctx.tools.register({
    name: 'kimi_coding_model_settings',
    description: "List the models configured on this profile's kimi-coding route with their explicit context window "
      + 'and output cap, or set those limits per model. Setting writes the route configuration; a null field restores '
      + 'catalog inheritance.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        models: {
          type: 'array',
          description: 'Per-model limits to write. Omit to only list the route models.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id'],
            properties: {
              id: { type: 'string' },
              contextWindow: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
              maxTokens: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['provider', 'models'],
        properties: {
          provider: { type: 'string' },
          models: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id'],
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                contextWindow: { type: 'integer' },
                maxTokens: { type: 'integer' },
                piContextWindow: { type: 'integer' },
                piMaxTokens: { type: 'integer' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatModelsReport(value) }],
      presentationMeta: (_args, value) => value,
    },
    timeoutMs: 30_000,
    execute: async (args) => {
      const models = normalizedModelSettings(args?.models)
      return models === undefined ? configuredModels(ctx) : writeModelSettings(ctx, models)
    },
  })

  // The credential seam mounts after plugin activation. Reading the catalog
  // before it settles sends an unauthenticated request and fails with 401 on
  // every boot, so gate the startup sync on the credentials service instead of
  // running it at apply time.
  ctx.inject(['credentials'], (credentialsScope) => {
    credentialsScope.effect(() => {
      if (!current().syncOnStart) return undefined
      let active = true
      void outsideTransaction(() => runSync(true, undefined)).catch((error) => {
        if (!active) return
        warn(`startup sync failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      return () => { active = false }
    }, 'kimi-coding-models: startup sync')
  })

  // Interval synchronization reads the live configuration on every tick, so a
  // saved interval takes effect without reloading the plugin. The tick is one
  // minute; the configured interval decides when a sync is actually due, and
  // the first enabled tick runs one immediately.
  // DSH 0.4 moved the timer service to the std namespace.
  ctx.inject(['std:timer'], (timerScope) => {
    timerScope.effect(() => {
      let lastAttemptAt = 0
      const tick = () => {
        const minutes = current().syncIntervalMinutes
        if (!isAutoSyncDue(Date.now(), lastAttemptAt, minutes)) return
        if (syncing) return
        lastAttemptAt = Date.now()
        void outsideTransaction(() => runSync(true, undefined)).then((result) => {
          if (result.applied) {
            info(`interval sync updated the ${PROVIDER} route (${result.added.length} added, ${result.removed.length} removed)`)
          }
        }).catch((error) => {
          warn(`interval sync failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }
      return timerScope.interval(tick, AUTO_SYNC_TICK_MS)
    }, 'kimi-coding-models: interval sync')
  })
}
