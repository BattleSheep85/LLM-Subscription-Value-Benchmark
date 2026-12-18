// Inventory helpers: parse stock lines and decide what to reorder.

import { roundCents } from './pricing.mjs'

/**
 * Parse one stock line of the form "sku,name,category,price,quantity".
 * Returns null for blank lines and for lines that start with "#".
 */
export function parseItem(line) {
  const text = line.trim()
  if (text === '' || text.startsWith('#')) return null
  const parts = text.split(',').map(part => part.trim())
  if (parts.length !== 5) throw new Error(`expected 5 fields, got ${parts.length}: ${text}`)
  const [sku, name, category, priceText, quantityText] = parts
  const price = Number(priceText)
  const quantity = Number(quantityText)
  if (!Number.isFinite(price) || price < 0) throw new Error(`bad price for ${sku}`)
  if (!Number.isInteger(quantity) || quantity < 0) throw new Error(`bad quantity for ${sku}`)
  return { sku, name, category, price, quantity }
}

/** Parse a whole stock file. */
export function parseStock(text) {
  return text
    .split('\n')
    .map(parseItem)
    .filter(item => item !== null)
}

/** Total value of the stock on hand, rounded to cents. */
export function totalValue(items) {
  let sum = 0
  for (const item of items) sum += item.price * item.quantity
  return roundCents(sum)
}

/** Items whose quantity is at or below the threshold, lowest quantity first. */
export function lowStock(items, threshold) {
  return items
    .filter(item => item.quantity <= threshold)
    .sort((a, b) => a.quantity - b.quantity || a.sku.localeCompare(b.sku))
}

/**
 * How many units to order for one item.
 *
 * The target level is the expected demand during the lead time plus a safety stock.
 * Nothing is ordered while the quantity on hand is above the reorder point. When an
 * order is placed it tops the stock up to the target level, then rounds up to a whole
 * number of packs.
 *
 * @param {{quantity: number}} item
 * @param {{dailyDemand: number, leadTimeDays: number, safetyDays?: number, packSize?: number}} options
 */
export function reorderQuantity(item, options) {
  const { dailyDemand, leadTimeDays, safetyDays = 3, packSize = 1 } = options
  if (dailyDemand < 0 || leadTimeDays < 0 || safetyDays < 0) throw new Error('negative planning input')
  if (!Number.isInteger(packSize) || packSize < 1) throw new Error('packSize must be a positive integer')
  const safetyStock = Math.ceil(dailyDemand * safetyDays)
  const reorderPoint = Math.ceil(dailyDemand * leadTimeDays) + safetyStock
  if (item.quantity > reorderPoint) return 0
  const targetLevel = reorderPoint + Math.ceil(dailyDemand * leadTimeDays)
  const shortfall = targetLevel - item.quantity
  return Math.ceil(shortfall / packSize) * packSize
}
