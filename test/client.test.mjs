import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import React from 'react'
import { act, create } from 'react-test-renderer'
import { createSyncPlan } from '../sync-plan.js'

let client
globalThis.window = { __ModuleLoader__: { load: mod => { client = mod.factory(createRequire(import.meta.url)) } } }
await import('../client.js')
delete globalThis.window

// Mount the section registered with DSH, with a local config form and catalog.
async function mountSettings(t, ids, liveIds, locale = 'en') {
  const models = ids.map(id => ({ id, name: id }))
  const live = liveIds.map(id => ({ id, name: id }))
  let snapshot = {
    status: 'ready', writable: true, revision: 1,
    value: { endpoint: 'https://a.example/models', pinnedModels: [ids[0]] },
  }
  const listeners = new Set()
  const form = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async mutate(changes) {
      const value = { ...snapshot.value }
      for (const change of changes) value[change.path[0]] = change.value
      snapshot = { ...snapshot, value, revision: snapshot.revision + 1 }
      for (const listener of listeners) listener()
      return true
    },
  }
  let section, labels
  const ctx = {
    effect: fn => fn(),
    inject: (_, fn) => fn(ctx),
    locale: { register: (_, dict) => { labels = dict[locale] } },
    configForms: { get: () => form, whileServed: (_, fn) => fn() },
    remote: { $mount() {} },
    slots: {
      inject: (_, fn) => fn(),
      register: (slot, component) => { if (slot.name === 'settings.section') section = component },
    },
  }
  client.apply(ctx)
  const check = t.mock.fn(async () => ({
    ...createSyncPlan(live, { models }, ids, snapshot.value),
    live, served: ids, endpoint: snapshot.value.endpoint, checkedAt: new Date().toISOString(), applied: false,
  }))
  const sync = t.mock.fn(async () => ({ ...await check.mock.calls.at(-1).result, applied: true }))
  let app
  await act(async () => {
    app = create(React.createElement(section, {
      form, check, sync, t: key => labels[key], models: async () => ({ models }), usage: async () => null,
    }))
  })
  t.after(() => act(() => app.unmount()))
  const button = key => app.root.findAllByType('button').find(node => node.children.includes(labels[key]))
  return {
    check, sync, button, root: app.root,
    change: (field, value) => act(async () => { await form.mutate([{ path: [field], value }]) }),
    click: key => act(async () => { button(key).props.onClick() }),
    tab: id => act(async () => { app.root.findByProps({ id: 'kimi-tab-' + id }).props.onClick() }),
    badges: key => app.root.findAllByType('span').filter(node => node.children.includes(labels[key])),
  }
}

test('a delisted model stays delisted across tabs without another catalog read', async t => {
  const ui = await mountSettings(t, ['kimi-for-coding', 'local'], ['k3.1-pro'])
  await ui.click('check')
  await ui.click('sync')
  assert.ok(ui.button('confirmSync'))
  await ui.tab('models')
  assert.equal(ui.badges('unavailableBadge').length, 2)
  await ui.tab('overview')
  assert.equal(ui.button('sync').props.disabled, false)
  await ui.tab('models')
  assert.equal(ui.badges('unavailableBadge').length, 2)
  assert.equal(ui.badges('retiringBadge').length, 0)
  assert.equal(ui.check.mock.callCount(), 1)
  await ui.tab('overview')
  await ui.click('sync')
  assert.equal(ui.sync.mock.callCount(), 0)
  await ui.click('confirmSync')
  assert.equal(ui.sync.mock.calls[0].arguments[0], (await ui.check.mock.calls[0].result).syncToken)
})

test('a failed recheck keeps the last comparison and its stale warning across tabs', async t => {
  const ui = await mountSettings(t, ['k3'], ['k3.1-pro'])
  await ui.click('check')
  ui.check.mock.mockImplementationOnce(async () => { throw new Error('catalog unavailable') })
  await ui.click('check')
  await ui.tab('models')
  assert.equal(ui.badges('unavailableBadge').length, 1)
  await ui.tab('overview')
  assert.match(ui.root.findByProps({ role: 'alert' }).children[0], /catalog unavailable/)
  assert.ok(ui.root.findAllByType('p').some(node => /out of date/.test(node.children[0])))
})

test('saving a different endpoint invalidates the comparison before returning to Models', async t => {
  const ui = await mountSettings(t, ['kimi-for-coding'], ['k3.1-pro'])
  await ui.click('check')
  await ui.tab('settings')
  await act(async () => {
    ui.root.findByProps({ id: 'kimi-coding-endpoint' }).props.onChange({ target: { value: 'https://b.example/models' } })
  })
  await ui.click('save')
  await ui.tab('models')
  assert.equal(ui.badges('unavailableBadge').length, 0)
  assert.equal(ui.badges('retiringBadge').length, 1)
  assert.equal(ui.root.findAllByProps({ title: 'k3.1-pro' }).length, 0)
  await ui.tab('overview')
  assert.equal(ui.button('sync').props.disabled, true)
  assert.equal(ui.check.mock.callCount(), 1)
})

test('changing credentials cancels the previous catalog read and ignores its late response', async t => {
  const ui = await mountSettings(t, ['k3'], ['k3.1-pro'])
  await ui.click('check')
  const previous = await ui.check.mock.calls[0].result
  const pending = Promise.withResolvers()
  ui.check.mock.mockImplementationOnce(() => pending.promise)
  await ui.click('check')
  const [signal] = ui.check.mock.calls[1].arguments
  await ui.change('apiKeyEnv', 'OTHER_KEY')
  assert.equal(signal.aborted, true)
  await act(async () => { pending.resolve(previous) })
  assert.equal(ui.button('sync').props.disabled, true)
  await ui.tab('models')
  assert.equal(ui.badges('unavailableBadge').length, 0)
})

test('unpinning preserves the catalog status but discards the old removal plan', async t => {
  const ui = await mountSettings(t, ['k3'], ['k3.1-pro'])
  await ui.click('check')
  await ui.tab('models')
  await act(async () => { ui.root.findByProps({ 'aria-pressed': true }).props.onClick() })
  assert.equal(ui.badges('unavailableBadge').length, 1)
  await ui.tab('overview')
  assert.equal(ui.button('sync').props.disabled, true)
  await ui.click('check')
  await ui.click('sync')
  assert.ok(ui.button('confirmSync'))
})

test('K3 badges use an undated notice and give way to delisted status', async t => {
  const ui = await mountSettings(t, ['k3', 'k3-256k', 'k3.2-flash'], ['k3-256k', 'k3.2-flash'], 'zh')
  await ui.tab('models')
  const badges = ui.badges('retiringBadge')
  assert.equal(badges.length, 2)
  for (const badge of badges) assert.match(badge.props.title, /未公布/)
  await ui.tab('overview')
  await ui.click('check')
  const notice = ui.root.find(node => node.type === 'div' && node.props.role === 'status')
  assert.match(notice.findByType('strong').children[0], /k3-256k \(K3 256K\)/)
  assert.doesNotMatch(notice.findByType('span').children[0], /2027-01-12|K2\./)
  await ui.tab('models')
  assert.equal(ui.badges('unavailableBadge').length, 1)
  // The model table and the catalog comparison both mark the surviving K3.
  assert.equal(ui.badges('retiringBadge').length, 2)
})

test('mixed catalogs keep the K2 retirement date off both K3 tooltips', async t => {
  const ids = ['kimi-for-coding', 'k3', 'k3-256k', 'k3.1-pro']
  const ui = await mountSettings(t, ids, ids)
  await ui.tab('models')
  const titles = ui.badges('retiringBadge').map(node => node.props.title)
  assert.equal(titles.length, 3)
  assert.match(titles[0], /2027-01-12/)
  for (const title of titles.slice(1)) {
    assert.match(title, /no retirement date/i)
    assert.doesNotMatch(title, /2027-01-12/)
  }
})
