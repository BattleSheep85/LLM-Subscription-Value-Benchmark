// Helpers that every adapter shares: the meter step rule and the model substitution rule.

import test from 'node:test'
import assert from 'node:assert/strict'
import { stepTracker, meterValue, sameModel, mainModel, substitutedModel, makeWindow } from '../bench/adapters/common.mjs'

const usage = (output, extra = {}) => ({ input: 100, output, cache_read: 0, cache_write: 0, requests: 1, ...extra })

test('stepTracker: the step belongs to the source and only gets finer during a run', () => {
  const step = stepTracker()
  assert.equal(step('report', 13), 1)
  assert.equal(step('report', 13.2), 0.1)
  // A whole number from a one-decimal source keeps the one-decimal step.
  assert.equal(step('report', 14), 0.1)
  assert.equal(step('report', 14.25), 0.01)
  assert.equal(step('report', 15), 0.01)
  // Another source has its own step.
  assert.equal(step('event', 15), 1)
  // Float noise is not a decimal place.
  const other = stepTracker()
  assert.equal(other('s', 12.000000000001), 1)
  assert.equal(other('s', 0.1 + 0.2), 0.1)
})

test('stepTracker: a documented or configured step replaces the rule', () => {
  assert.equal(stepTracker({ documented: 1 })('s', 12.4), 1)
  assert.equal(stepTracker({ documented: 1, configured: 0.5 })('s', 12.4), 0.5)
  assert.equal(stepTracker({ configured: 0 })('s', 12.4), 0.1)
})

test('meterValue and makeWindow remove float noise without rounding to whole percent', () => {
  assert.equal(meterValue(12.4), 12.4)
  assert.equal(meterValue((1 - 0.873) * 100), 12.7)
  const w = makeWindow({ id: 'weekly', kind: 'weekly', used_pp: 16.1, step_pp: 0.1 + 1e-17 })
  assert.equal(w.step_pp, 0.1)
  assert.equal(w.used_pp, 16.1)
})

test('sameModel: only a date, version or bracket suffix counts as the same model', () => {
  assert.ok(sameModel('some-model-5', 'some-model-5'))
  assert.ok(sameModel('Some-Model-5', 'some-model-5-20261001'))
  assert.ok(sameModel('some-model-5', 'some-model-5-2026-10-01'))
  assert.ok(!sameModel('some-model-5', 'some-model-5-2026-10'))
  assert.ok(sameModel('some-model-5[1m]', 'some-model-5'))
  assert.ok(sameModel('some-model-5', 'some-model-5@2'))
  assert.ok(!sameModel('some-model-5', 'some-model-5-mini'))
  assert.ok(!sameModel('some-model-5', 'some-model-55'))
  assert.ok(!sameModel('some-model-5', ''))
  assert.ok(!sameModel(null, null))
})

test('substitutedModel: the model with most output tokens must be the requested one', () => {
  assert.equal(mainModel({ a: usage(10), b: usage(500) }), 'b')
  assert.equal(mainModel({}), null)
  // A small helper model next to the requested one is fine.
  assert.equal(substitutedModel('big-1', { 'big-1': usage(900), 'small-1': usage(40) }), null)
  // The unit ran on another model.
  assert.equal(substitutedModel('big-1', { 'small-1': usage(900) }), 'small-1')
  assert.equal(substitutedModel('big-1', { 'big-1': usage(10), 'small-1': usage(900) }), 'small-1')
  // An alias that the harness resolved itself.
  assert.equal(substitutedModel('big', { 'big-1-20261001': usage(900) }, ['big-1']), null)
  assert.equal(substitutedModel('big', { 'big-1-20261001': usage(900) }), 'big-1-20261001')
  // No model reported: nothing to compare.
  assert.equal(substitutedModel('big-1', {}), null)
})
