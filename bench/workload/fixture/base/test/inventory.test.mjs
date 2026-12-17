import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseItem, parseStock, totalValue, lowStock, reorderQuantity } from '../src/inventory.mjs'

test('parseItem reads the five fields', () => {
  assert.deepEqual(parseItem('A100, Hex bolt M8 , fasteners, 0.35, 1200'), {
    sku: 'A100',
    name: 'Hex bolt M8',
    category: 'fasteners',
    price: 0.35,
    quantity: 1200,
  })
})

test('parseItem skips blanks and comments, rejects bad lines', () => {
  assert.equal(parseItem('   '), null)
  assert.equal(parseItem('# header'), null)
  assert.throws(() => parseItem('A1,only,three'))
  assert.throws(() => parseItem('A1,name,cat,abc,3'))
  assert.throws(() => parseItem('A1,name,cat,1.5,2.5'))
})

test('parseStock and totalValue', () => {
  const items = parseStock('# stock\nA1,Washer,fasteners,0.10,300\n\nB2,Drill bit,tools,4.99,12\n')
  assert.equal(items.length, 2)
  assert.equal(totalValue(items), 89.88)
})

test('lowStock sorts by quantity then sku', () => {
  const items = [
    { sku: 'C', quantity: 5 },
    { sku: 'A', quantity: 2 },
    { sku: 'B', quantity: 2 },
    { sku: 'D', quantity: 50 },
  ]
  assert.deepEqual(lowStock(items, 5).map(item => item.sku), ['A', 'B', 'C'])
})

test('reorderQuantity orders nothing above the reorder point', () => {
  assert.equal(reorderQuantity({ quantity: 100 }, { dailyDemand: 4, leadTimeDays: 5 }), 0)
})

test('reorderQuantity tops up to the target level in whole packs', () => {
  // reorder point = 20 + 12 = 32, target = 52, shortfall = 42, packs of 12 -> 48
  assert.equal(reorderQuantity({ quantity: 10 }, { dailyDemand: 4, leadTimeDays: 5, packSize: 12 }), 48)
  assert.equal(reorderQuantity({ quantity: 32 }, { dailyDemand: 4, leadTimeDays: 5 }), 20)
  assert.throws(() => reorderQuantity({ quantity: 1 }, { dailyDemand: 1, leadTimeDays: 1, packSize: 0 }))
})
