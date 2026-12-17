// Acceptance check for the "feature" task. The harness copies this file into the work
// folder AFTER the agent has finished, so the agent never sees it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as report from '../src/report.mjs'

test('summarizeByCategory groups, counts, totals and sorts', () => {
  assert.equal(typeof report.summarizeByCategory, 'function')
  const items = [
    { sku: 'T2', name: 'Saw', category: 'tools', price: 12.5, quantity: 3 },
    { sku: 'F1', name: 'Bolt', category: 'fasteners', price: 0.35, quantity: 1200 },
    { sku: 'T1', name: 'Drill bit', category: 'tools', price: 4.99, quantity: 12 },
    { sku: 'A9', name: 'Glue', category: 'adhesives', price: 3.333, quantity: 3 },
  ]
  assert.deepEqual(report.summarizeByCategory(items), [
    { category: 'adhesives', count: 1, totalValue: 10 },
    { category: 'fasteners', count: 1, totalValue: 420 },
    { category: 'tools', count: 2, totalValue: 97.38 },
  ])
  assert.deepEqual(report.summarizeByCategory([]), [])
})
