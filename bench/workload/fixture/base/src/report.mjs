// Text reports for the stockroom.

import { totalValue } from './inventory.mjs'

function pad(text, width) {
  const value = String(text)
  return value.length >= width ? value.slice(0, width) : value + ' '.repeat(width - value.length)
}

function money(amount) {
  return amount.toFixed(2)
}

/** One fixed-width line for an item. */
export function formatRow(item) {
  return [pad(item.sku, 8), pad(item.name, 20), pad(item.category, 12), pad(money(item.price), 9), String(item.quantity)].join(' ').trimEnd()
}

/** A full report: header, one row per item sorted by sku, and a total line. */
export function formatReport(items) {
  const header = [pad('SKU', 8), pad('NAME', 20), pad('CATEGORY', 12), pad('PRICE', 9), 'QTY'].join(' ')
  const rows = [...items].sort((a, b) => a.sku.localeCompare(b.sku)).map(formatRow)
  const total = `TOTAL VALUE ${money(totalValue(items))}`
  return [header, ...rows, total].join('\n')
}
