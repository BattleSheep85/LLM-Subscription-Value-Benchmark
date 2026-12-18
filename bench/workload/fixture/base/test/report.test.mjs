import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatRow, formatReport } from '../src/report.mjs'

const items = [
  { sku: 'B200', name: 'Drill bit 6mm', category: 'tools', price: 4.99, quantity: 12 },
  { sku: 'A100', name: 'Hex bolt M8', category: 'fasteners', price: 0.35, quantity: 1200 },
]

test('formatRow is fixed width', () => {
  assert.equal(formatRow(items[0]), 'B200     Drill bit 6mm        tools        4.99      12')
})

test('formatReport sorts by sku and adds a total', () => {
  const lines = formatReport(items).split('\n')
  assert.equal(lines.length, 4)
  assert.ok(lines[0].startsWith('SKU'))
  assert.ok(lines[1].startsWith('A100'))
  assert.ok(lines[2].startsWith('B200'))
  assert.equal(lines[3], 'TOTAL VALUE 479.88')
})
