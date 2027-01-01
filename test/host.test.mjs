import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'

test('Host catalog and quota operations', { skip: !process.env.DSH_INSTALL_DIR && !process.resourcesPath }, async t => {
  // Quota history must not touch the developer's real home directory.
  const testHome = await mkdtemp(join(os.tmpdir(), 'kimi-quota-test-'))
  const homeMock = t.mock.method(os, 'homedir', () => testHome)
  syncBuiltinESMExports()
  t.after(async () => {
    homeMock.mock.restore()
    syncBuiltinESMExports()
    await rm(testHome, { recursive: true, force: true })
  })
  const mod = await import('../index.js').catch((error) => {
    // The desktop shell exports process.resourcesPath but plain Node cannot
    // require through the packed asar anchor; treat that as unavailable.
    if (/could not locate the running DSH installation/.test(String(error?.message ?? error))) return undefined
    throw error
  })
  if (mod === undefined) {
    t.skip('the running DSH installation anchor is unavailable to plain Node in this environment')
    return
  }
  const { apply } = mod
  const tools = new Map()
  let operations
  let profile = { providers: { 'kimi-coding': { models: [{ id: 'local', maxTokens: 8192 }] } } }
  const config = {
    endpoint: 'https://proxy.example/models?token=catalog-secret',
    usageEndpoint: 'https://proxy.example/quota?token=quota-secret',
    baseURL: 'https://proxy.example/v1',
    apiKeyEnv: 'KIMI_CODING_API_KEY',
    defaultMaxTokens: 131072,
    syncOnStart: false,
    syncIntervalMinutes: 0,
    platform: 'china',
    pinnedModels: [],
    showChatQuota: true,
    chatQuotaStyle: 'badge',
    chatQuotaBorder: true,
  }
  const editor = {
    entries: () => [{ options: { id: 'llm-pi-ai', config: profile } }],
    edit: async (_, update) => { profile = update(profile) },
  }
  const services = { configEditor: editor, credentials: { resolve: async () => ({ value: 'test-key' }) } }
  await apply({
    get: name => services[name],
    tools: { register: tool => tools.set(tool.name, tool) },
    plugin: (_, options) => { operations = options },
    inject() {},
    effect() {},
  }, Object.fromEntries(Object.keys(config).map(key => [key, { get: () => config[key] }])))

  let listing = []
  let quotaBody
  const quotaPayload = (rollingUsed, weeklyUsed, rollingReset, weeklyReset) => ({
    limits: [{
      window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
      detail: { limit: 100, used: rollingUsed, remaining: 100 - rollingUsed, resetTime: rollingReset },
    }],
    usage: { limit: 100, used: weeklyUsed, remaining: 100 - weeklyUsed, resetTime: weeklyReset },
    usages: {
      limit_5h: { used_ratio: rollingUsed / 100, reset_time: rollingReset },
      limit_7d: { used_ratio: weeklyUsed / 100, reset_time: weeklyReset },
    },
  })
  const request = t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    assert.equal(headers.authorization, 'Bearer test-key')
    if (url.pathname === '/quota') {
      if (quotaBody === undefined) return new Response(null, { status: 403 })
      return Response.json(quotaBody)
    }
    assert.equal(url.searchParams.get('token'), 'catalog-secret')
    return Response.json({ data: listing })
  })
  const catalog = args => tools.get('kimi_coding_models').execute(args, {})
  const usage = args => tools.get('kimi_coding_usage').execute(args ?? {}, {})
  // Resolve only after the selected call reaches fetch, before starting its competitor.
  const holdNextQuotaRead = async (args) => {
    const entered = Promise.withResolvers()
    const response = Promise.withResolvers()
    request.mock.mockImplementationOnce(() => {
      entered.resolve()
      return response.promise
    })
    const result = usage(args)
    await Promise.race([entered.promise, result.then(() => assert.fail('expected an upstream quota request'))])
    return { result, respond: body => response.resolve(Response.json(body)) }
  }
  const initial = profile

  const cancelled = AbortSignal.abort(new Error('quota read cancelled'))
  for (const force of [false, true]) {
    await assert.rejects(tools.get('kimi_coding_usage').execute({ force }, { signal: cancelled }), /quota read cancelled/)
  }
  assert.equal(request.mock.callCount(), 0)

  for (const address of ['http://192.168.1.20', 'http://127.0.0.1.example', 'file:///tmp/catalog']) {
    const endpoints = { ...config }
    config.endpoint = config.usageEndpoint = address
    await assert.rejects(catalog({}), /HTTPS/)
    await assert.rejects(usage(), /HTTPS/)
    Object.assign(config, endpoints)
  }
  assert.equal(request.mock.callCount(), 0)

  for (const host of ['localhost', '127.0.0.2', '[::1]']) {
    config.endpoint = `http://${host}/models?token=catalog-secret`
    assert.equal((await catalog({})).endpoint, `http://${host}/models`)
  }
  await assert.rejects(usage(), { message: 'https://proxy.example/quota answered 403; check the Kimi Coding API key' })
  // An expired subscription answers 200 with an empty object.
  quotaBody = {}
  await assert.rejects(usage(), /no subscription quota; the subscription may be inactive or expired/)
  quotaBody = undefined

  listing = [{ id: 'new' }, {}]
  await assert.rejects(catalog({ apply: true }), /valid id/)
  assert.equal(profile, initial)
  listing = []
  await assert.rejects(catalog({ apply: true }), /confirm the removals/)
  assert.equal(profile, initial)
  const preview = await catalog({})
  const ui = confirmation => operations.operation(true, undefined, { requireConfirmation: true, confirmation })
  assert.equal((await ui(undefined)).applied, false)
  assert.equal((await ui(preview.syncToken)).applied, true)
  assert.deepEqual(profile.providers['kimi-coding'].models, [])

  listing = [{ id: 'new' }]
  const previousBase = config.baseURL
  profile = initial
  config.baseURL = 'http://proxy.example'
  await assert.rejects(catalog({ apply: true }), /HTTPS/)
  assert.equal(profile, initial)
  config.baseURL = previousBase

  const pending = Promise.withResolvers()
  request.mock.mockImplementationOnce(() => pending.promise)
  const check = catalog({})
  await assert.rejects(ui(preview.syncToken), /already in progress/)
  pending.resolve(Response.json({ data: listing }))
  await check
  assert.equal((await catalog({ apply: true })).applied, true)

  // A stale plain read that finishes after a forced refresh must not evict it.
  {
    const R = '2026-11-24T12:00:00.000Z'
    const RW = '2026-11-28T12:00:00.000Z'
    quotaBody = quotaPayload(31, 10, R, RW)
    const pendingA = Promise.withResolvers()
    request.mock.mockImplementationOnce(() => pendingA.promise)
    const A = usage({})
    quotaBody = quotaPayload(42, 10, R, RW)
    const B = await usage({ force: true })
    assert.equal(B.rolling.used, 42)
    pendingA.resolve(Response.json(quotaPayload(31, 10, R, RW)))
    const aValue = await A
    assert.equal(aValue.rolling.used, 31)
    const C = await usage({})
    assert.equal(C.rolling.used, 42)
    assert.equal(C.checkedAt, B.checkedAt)
    assert.equal(C.trend.rolling.at(-1), 42)
  }

  const historyDir = join(testHome, '.dsh', 'kimi-coding-quota-history')
  const files = await readdir(historyDir)
  assert.equal(files.length, 1)
  const readHistory = async () => JSON.parse(await readFile(join(historyDir, files[0]), 'utf8')).samples

  // A newer accepted response advances the high-water mark even when the
  // sampling interval keeps it off disk; a slower earlier request is dropped.
  {
    const R = '2026-11-24T12:00:00.000Z'
    const RW = '2026-11-28T12:00:00.000Z'
    const realNow = Date.now() + 60_000
    t.mock.timers.enable({ apis: ['Date'], now: realNow })
    try {
      quotaBody = quotaPayload(10, 10, R, RW)
      await usage({ force: true })
      t.mock.timers.tick(40_000)
      const old = await holdNextQuotaRead({ force: true })
      quotaBody = quotaPayload(42, 10, R, RW)
      await usage({ force: true })
      t.mock.timers.tick(6_000)
      old.respond(quotaPayload(31, 10, R, RW))
      assert.equal((await old.result).rolling.used, 31)
      assert.deepEqual((await readHistory()).map(sample => sample.rollingPercent), [42, 10])
      const after = await usage({})
      assert.equal(after.rolling.used, 42)
      assert.equal(after.trend.rolling.at(-1), 42)
    } finally {
      t.mock.timers.reset()
    }
  }

  // A stale response from context A cannot evict A's accepted value even
  // after context B borrowed the single cache slot.
  {
    const R = '2026-11-24T12:00:00.000Z'
    const RW = '2026-11-28T12:00:00.000Z'
    const quotaUrl = config.usageEndpoint
    config.usageEndpoint = `${quotaUrl}&account=A`
    const A = await holdNextQuotaRead({})
    quotaBody = quotaPayload(43, 10, R, RW)
    const refreshed = await usage({ force: true })
    assert.equal(refreshed.rolling.used, 43)
    config.usageEndpoint = `${quotaUrl}&account=B`
    quotaBody = quotaPayload(8, 10, R, RW)
    await usage({ force: true })
    A.respond(quotaPayload(32, 10, R, RW))
    assert.equal((await A.result).rolling.used, 32)
    config.usageEndpoint = `${quotaUrl}&account=A`
    quotaBody = quotaPayload(47, 10, R, RW)
    const before = request.mock.callCount()
    const backOnA = await usage({})
    assert.equal(backOnA.rolling.used, 47)
    assert.equal(request.mock.callCount(), before + 1)
    config.usageEndpoint = quotaUrl
  }

  // A Host restart re-imports the module: persisted history is kept, request
  // sequences restart at zero, and the first due reading updates everything.
  {
    const R = '2026-11-24T12:00:00.000Z'
    const RW = '2026-11-28T12:00:00.000Z'
    const restarted = await import(`../index.js?restart=${Date.now()}`)
    const restartedTools = new Map()
    await restarted.apply({
      get: name => services[name],
      tools: { register: tool => restartedTools.set(tool.name, tool) },
      plugin() {},
      inject() {},
      effect() {},
    }, Object.fromEntries(Object.keys(config).map(key => [key, { get: () => config[key] }])))
    // Later than every sample the earlier blocks wrote for this context.
    const realNow = Date.now() + 120_000
    t.mock.timers.enable({ apis: ['Date'], now: realNow })
    try {
      quotaBody = quotaPayload(60, 10, R, RW)
      const afterRestart = await restartedTools.get('kimi_coding_usage').execute({ force: true }, {})
      assert.equal(afterRestart.rolling.used, 60)
      assert.equal(afterRestart.trend.rolling.at(-1), 60)
      assert.deepEqual((await readHistory()).map(sample => sample.rollingPercent), [42, 10, 60])
    } finally {
      t.mock.timers.reset()
    }
  }

  const quota = await usage({ force: true })
  assert.equal(quota.weeklyKind, 'weekly')
  for (const [hours, duration] of [[1 / 120, 'less than a minute'], [1 / 60, '~1 min'], [1 / 3, '~20 min'], [1, '~1h']]) {
    const trend = { rollingHoursToExhaustion: hours, weeklyHoursToExhaustion: hours }
    const [report] = tools.get('kimi_coding_usage').output.render({}, { ...quota, trend })
    for (const label of ['5-hour', '7-day']) {
      assert.ok(report.text.includes(`the ${label} window fills in ${duration}.`))
    }
  }

  // New plans expose only 5-hour and monthly ratios. Their legacy `usage`
  // block is a placeholder and must not be shown as a 7-day window.
  {
    const R = '2026-12-30T04:25:03Z'
    const RM = '2027-01-21T03:25:04Z'
    quotaBody = {
      usage: { limit: '100', remaining: '100', resetTime: '2027-01-01T03:25:04.299191Z' },
      limits: [{
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '15', remaining: '85', resetTime: '2026-12-30T04:25:04.299191Z' },
      }],
      usages: {
        limit_5h: { used_ratio: 0.1486, reset_time: R },
        limit_month_total: { used_ratio: 0.0246, reset_time: RM },
        limit_month_code: { used_ratio: 0.0238, reset_time: RM },
      },
    }
    const monthly = await usage({ force: true })
    assert.equal(monthly.weeklyKind, 'monthly')
    assert.ok(Math.abs(monthly.rolling.usedPercent - 14.86) < 1e-9)
    assert.equal(monthly.weekly.limit, 100)
    assert.equal(monthly.weekly.used, 2.46)
    assert.equal(monthly.weekly.remaining, 97.54)
    assert.equal(monthly.weekly.usedPercent, 2.46)
    assert.equal(monthly.weekly.resetAt, RM)
    assert.equal(monthly.weekly.durationMinutes, 43200)
    const [report] = tools.get('kimi_coding_usage').output.render({}, {
      ...monthly,
      trend: {
        rolling: [], weekly: [],
        rollingHoursToExhaustion: null, weeklyHoursToExhaustion: 2,
      },
    })
    assert.match(report.text, /monthly quota: 2\.5% used, 97\.54\/100 remaining; resets 2027-01-21T03:25:04Z/)
    assert.match(report.text, /monthly window fills in ~2h/)
    assert.doesNotMatch(report.text, /7-day/)
  }

  // A remaining-only legacy usage block still resolves consumption.
  {
    const R = '2026-12-30T04:25:03Z'
    const RW = '2027-01-01T03:25:04.299191Z'
    quotaBody = {
      usage: { limit: '100', remaining: '100', resetTime: RW },
      usages: { limit_5h: { used_ratio: 0.1, reset_time: R } },
    }
    const remainingOnly = await usage({ force: true })
    assert.equal(remainingOnly.weeklyKind, 'weekly')
    assert.equal(remainingOnly.weekly.used, 0)
    assert.equal(remainingOnly.weekly.remaining, 100)
    assert.equal(remainingOnly.weekly.usedPercent, 0)
    assert.equal(remainingOnly.weekly.resetAt, RW)
    assert.equal(remainingOnly.rolling.limit, 100)
    assert.equal(remainingOnly.rolling.usedPercent, 10)
  }

  // Ratio-only payloads without limits[] or the legacy usage block also parse.
  {
    const R = '2026-12-30T04:25:03Z'
    const RM = '2027-01-21T03:25:04Z'
    quotaBody = {
      usages: {
        limit_5h: { used_ratio: 0.2, reset_time: R },
        limit_month_total: { used_ratio: 0.5, reset_time: RM },
      },
    }
    const ratioOnly = await usage({ force: true })
    assert.equal(ratioOnly.weeklyKind, 'monthly')
    assert.equal(ratioOnly.rolling.limit, 100)
    assert.equal(ratioOnly.rolling.used, 20)
    assert.equal(ratioOnly.rolling.remaining, 80)
    assert.equal(ratioOnly.rolling.durationMinutes, 300)
    assert.equal(ratioOnly.weekly.limit, 100)
    assert.equal(ratioOnly.weekly.used, 50)
    assert.equal(ratioOnly.weekly.remaining, 50)
    assert.equal(ratioOnly.weekly.resetAt, RM)
    assert.equal(ratioOnly.weekly.durationMinutes, 43200)
  }

  // A saved monthly reading and a forced refresh share the new series.
  {
    const R = '2026-12-30T04:25:03Z'
    const RM = '2027-01-21T03:25:04Z'
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 180_000 })
    try {
      quotaBody = quotaPayload(10, 85, R, '2027-01-01T03:25:04Z')
      await usage({ force: true })
      t.mock.timers.tick(60_000)
      quotaBody = {
        usages: {
          limit_5h: { used_ratio: 0.15, reset_time: R },
          limit_month_total: { used_ratio: 0.55, reset_time: RM },
        },
      }
      const monthly = await usage({ force: true })
      const [report] = tools.get('kimi_coding_usage').output.render({}, monthly)
      assert.match(report.text, /monthly quota: 55\.0% used, 45\/100 remaining;/)
      assert.deepEqual(monthly.trend.rolling.slice(-2), [10, 15])
      assert.deepEqual(monthly.trend.weekly, [55])
      assert.equal((await readHistory()).at(-1).weeklyKind, 'monthly')
      t.mock.timers.tick(10_000)
      quotaBody.usages.limit_month_total.used_ratio = 0.56
      const refreshed = await usage({ force: true })
      assert.deepEqual(refreshed.trend.weekly, [55, 56])
    } finally {
      t.mock.timers.reset()
    }
  }

  // A same-millisecond reading replaces the curve endpoint.
  {
    const R = '2026-11-24T12:00:00.000Z'
    const RW = '2026-11-28T12:00:00.000Z'
    t.mock.timers.enable({ apis: ['Date'], now: 1_795_470_000_000 })
    try {
      quotaBody = quotaPayload(80, 10, R, RW)
      const first = await usage({ force: true })
      assert.equal(first.trend.rolling.at(-1), 80)
      quotaBody = quotaPayload(4, 10, R, RW)
      const second = await usage({ force: true })
      assert.equal(second.rolling.used, 4)
      assert.equal(second.trend.rolling.at(-1), 4)
    } finally {
      t.mock.timers.reset()
    }
  }

  // A pin toggle during the catalog flight is honored by the write.
  listing = [{ id: 'k3' }]
  profile = initial
  config.pinnedModels = []
  const pendingPin = Promise.withResolvers()
  request.mock.mockImplementationOnce(() => pendingPin.promise)
  const pinnedSync = catalog({ apply: true })
  config.pinnedModels = ['local']
  pendingPin.resolve(Response.json({ data: listing }))
  const pinnedResult = await pinnedSync
  assert.equal(pinnedResult.applied, true)
  assert.deepEqual(pinnedResult.pinnedKept, ['local'])
  assert.deepEqual(profile.providers['kimi-coding'].models.map(model => model.id), ['k3', 'local'])
  const pinnedPreview = await catalog({})
  assert.equal(pinnedPreview.applied, false)
  const [report] = tools.get('kimi_coding_models').output.render({}, pinnedPreview)
  assert.match(report.text, /Pinned but delisted \(calls may fail; unpin and sync to remove\): local/)
  // A stale confirmation from before the pin change no longer writes.
  const staleAfterPin = await ui(pinnedResult.syncToken)
  assert.equal(staleAfterPin.confirmationStale, true)

  // Models on the published retirement schedule that are still listed by the
  // live catalog are reported as retiring soon with the official notice.
  listing = [{ id: 'kimi-for-coding' }, { id: 'kimi-for-coding-highspeed' }, { id: 'k3' }, { id: 'k3-256k' }]
  const retiringPreview = await catalog({})
  const [retiringReport] = tools.get('kimi_coding_models').output.render({}, retiringPreview)
  assert.match(retiringReport.text, /Retiring soon: kimi-for-coding \(K2\.8 Preview\), kimi-for-coding-highspeed \(K2\.7 Code Highspeed\)/)
  assert.match(retiringReport.text, /Official notice: .*2027-01-12 at 20:00 \(UTC\+8\)/)
  assert.match(retiringReport.text, /Retiring soon: k3 \(K3\), k3-256k \(K3 256K\)/)
  assert.match(retiringReport.text, /Notice source: https:\/\/www\.kimi\.com\/code\/docs\/en\/kimi-code\/models\.html/)

  // Once the catalog stops listing a pinned model, it is reported as delisted.
  profile = { providers: { 'kimi-coding': { models: [{ id: 'kimi-for-coding' }] } } }
  config.pinnedModels = ['kimi-for-coding']
  listing = [{ id: 'k3' }]
  const delistedPreview = await catalog({})
  assert.equal(delistedPreview.applied, false)
  assert.deepEqual(delistedPreview.pinnedKept, ['kimi-for-coding'])
  const [delistedReport] = tools.get('kimi_coding_models').output.render({}, delistedPreview)
  assert.doesNotMatch(delistedReport.text, /Retiring soon: kimi-for-coding/)
  assert.match(delistedReport.text, /Retiring soon: k3 \(K3\)/)
  assert.match(delistedReport.text, /no retirement date/i)
  assert.doesNotMatch(delistedReport.text, /2027-01-12|K2\.8/)
  assert.match(delistedReport.text, /Pinned but delisted \(calls may fail; unpin and sync to remove\): kimi-for-coding/)
})
