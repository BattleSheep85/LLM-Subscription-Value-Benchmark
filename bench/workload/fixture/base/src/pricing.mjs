// Price rules: rounding, percentage discounts and bulk tiers.

/** Round an amount to whole cents. */
export function roundCents(amount) {
  return Math.round((amount + Number.EPSILON) * 100) / 100
}

/** Apply a percentage discount (0 to 100) to a price. */
export function applyDiscount(price, percent) {
  if (percent < 0 || percent > 100) throw new Error('percent must be between 0 and 100')
  return roundCents(price * (1 - percent / 100))
}

/**
 * Price for a quantity under bulk tiers.
 *
 * Each tier is `{ minQuantity, percentOff }`. The tier with the highest minQuantity that
 * the order reaches applies to the whole order. An order of exactly minQuantity units
 * reaches the tier.
 *
 * @param {number} unitPrice
 * @param {number} quantity
 * @param {{minQuantity: number, percentOff: number}[]} tiers
 */
export function bulkPrice(unitPrice, quantity, tiers = []) {
  if (!Number.isInteger(quantity) || quantity < 0) throw new Error('quantity must be a non-negative integer')
  let percentOff = 0
  let best = -1
  for (const tier of tiers) {
    if (quantity >= tier.minQuantity && tier.minQuantity > best) {
      best = tier.minQuantity
      percentOff = tier.percentOff
    }
  }
  return roundCents(applyDiscount(unitPrice, percentOff) * quantity)
}
