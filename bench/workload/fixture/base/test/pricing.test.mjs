import { test } from 'node:test'
import assert from 'node:assert/strict'
import { roundCents, applyDiscount, bulkPrice } from '../src/pricing.mjs'

test('roundCents rounds half up at the cent', () => {
  assert.equal(roundCents(1.005), 1.01)
  assert.equal(roundCents(2.344), 2.34)
})

test('applyDiscount', () => {
  assert.equal(applyDiscount(80, 25), 60)
  assert.equal(applyDiscount(19.99, 0), 19.99)
  assert.throws(() => applyDiscount(10, 120))
})

const tiers = [
  { minQuantity: 10, percentOff: 5 },
  { minQuantity: 50, percentOff: 12 },
  { minQuantity: 200, percentOff: 20 },
]

test('bulkPrice without tiers is unit price times quantity', () => {
  assert.equal(bulkPrice(2.5, 4), 10)
})

test('bulkPrice picks the highest tier the order reaches', () => {
  assert.equal(bulkPrice(2, 9, tiers), 18)
  assert.equal(bulkPrice(2, 60, tiers), 105.6)
  assert.equal(bulkPrice(2, 500, tiers), 800)
})

test('bulkPrice applies a tier at exactly its minimum quantity', () => {
  assert.equal(bulkPrice(2, 10, tiers), 19)
  assert.equal(bulkPrice(2, 50, tiers), 88)
  assert.equal(bulkPrice(2, 200, tiers), 320)
})
