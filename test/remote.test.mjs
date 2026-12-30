import test from 'node:test'
import assert from 'node:assert/strict'
import { parseModelsInput, parseModelsResult, parseUsageResult, REMOTE } from '../remote.js'

test('model list parsing keeps only normalized, non-secret fields', () => {
  const parsed = parseModelsResult({
    provider: 'kimi-coding',
    models: [
      { id: 'k3', name: 'Kimi K3', maxTokens: 131072, contextWindow: 1048576, apiKey: 'secret' },
      { id: 'k3.1-pro' },
    ],
  })
  assert.deepEqual(parsed, {
    provider: 'kimi-coding',
    models: [
      { id: 'k3', name: 'Kimi K3', maxTokens: 131072, contextWindow: 1048576 },
      { id: 'k3.1-pro' },
    ],
  })
  assert.throws(() => parseModelsResult({ provider: 'kimi-coding', models: [{ id: '' }] }), /model entry/)
  assert.throws(() => parseModelsResult({ provider: 'kimi-coding', models: [{ id: 'k3', maxTokens: 0 }] }), /maxTokens/)
})

test('model-limit edits accept positive integers and null but reject other values', () => {
  assert.deepEqual(parseModelsInput({ models: [
    { id: 'k3', contextWindow: 1048576, maxTokens: 1048576 },
    { id: 'k3.1-pro', maxTokens: null },
  ] }), {
    models: [
      { id: 'k3', contextWindow: 1048576, maxTokens: 1048576 },
      { id: 'k3.1-pro', maxTokens: null },
    ],
  })
  assert.throws(() => parseModelsInput({ models: [{ id: 'k3', maxTokens: 0 }] }), /model-limit value/)
  assert.throws(() => parseModelsInput({ models: [{ id: 'k3', contextWindow: 'big' }] }), /model-limit value/)
  assert.throws(() => parseModelsInput({ models: [{ maxTokens: 1 }] }), /model-limit entry/)
  assert.throws(() => parseModelsInput({ models: [{ id: 'k3' }] }), /model-limit entry/)
  assert.throws(() => parseModelsInput({}), /model-limit request/)
})

test('Remote descriptors expose the model list and cap-editing methods', () => {
  const methods = REMOTE.descriptors.map(descriptor => descriptor.method).sort()
  assert.deepEqual(methods, ['models', 'read', 'saveModels', 'sync', 'usage'])
})

test('quota result parsing keeps the second-window kind and defaults old hosts to weekly', () => {
  const window = { limit: 100, used: 10, remaining: 90, usedPercent: 10, resetAt: '2027-01-21T03:25:04Z' }
  const base = { checkedAt: '2026-12-30T03:25:04Z', rolling: window, weekly: window }
  assert.equal(parseUsageResult({ ...base, weeklyKind: 'monthly' }).weeklyKind, 'monthly')
  assert.equal(parseUsageResult({ ...base, weeklyKind: 'weekly' }).weeklyKind, 'weekly')
  assert.equal(parseUsageResult(base).weeklyKind, 'weekly')
  assert.throws(() => parseUsageResult({ ...base, weeklyKind: 'quarterly' }), /weeklyKind/)
})
