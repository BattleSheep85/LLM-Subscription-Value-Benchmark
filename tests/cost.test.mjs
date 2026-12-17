import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { findPrice, costOfUsage, emptyUsage, addUsage, addUsageByModel, totalTokens, validateUsage, CACHE_WRITE_CONVENTIONS } from '../shared/cost.mjs'

const near = (a, b, msg = '') => assert.ok(Math.abs(a - b) <= 1e-12, `${a} != ${b} ${msg}`)

const row = (over = {}) => ({ vendor: 'v', model: 'm', prices: { input: 1, output: 2 }, source_url: 'https://example.invalid/p', retrieved: '2026-01-01', ...over })
const pricingOf = (...models) => ({ schema_version: 1, currency: 'USD', unit: 'per_million_tokens', models })
const usage = over => ({ ...emptyUsage(), ...over })

test('findPrice: the most specific pattern wins, whatever the row order', () => {
  const broad = row({ model: 'fam-wide', match: ['fam-*'], prices: { input: 1, output: 1 } })
  const narrow = row({ model: 'fam-pro', match: ['fam-pro*'], prices: { input: 9, output: 9 } })
  for (const p of [pricingOf(broad, narrow), pricingOf(narrow, broad)]) {
    assert.equal(findPrice(p, 'v', 'fam-pro-2026', '2026-06-01').model, 'fam-pro')
    assert.equal(findPrice(p, 'v', 'fam-lite', '2026-06-01').model, 'fam-wide')
  }
})

test('findPrice: an exact model id matches, case does not matter, other vendors are ignored', () => {
  const p = pricingOf(row({ model: 'Exact-1' }), row({ vendor: 'other', model: 'shared-name' }))
  assert.equal(findPrice(p, 'v', 'exact-1', '2026-01-01').model, 'Exact-1')
  assert.equal(findPrice(p, 'v', 'shared-name', '2026-01-01'), null)
  assert.equal(findPrice(p, 'v', 'exact-12', '2026-01-01'), null, 'no implicit prefix match')
  assert.equal(findPrice(p, 'v', 'exact', '2026-01-01'), null)
})

test('findPrice: the latest effective date not after the run date applies', () => {
  const old = row({ model: 'm', effective_from: '2026-01-01', prices: { input: 1, output: 1 } })
  const cut = row({ model: 'm', effective_from: '2026-07-01', prices: { input: 0.5, output: 0.5 } })
  const p = pricingOf(cut, old)
  assert.equal(findPrice(p, 'v', 'm', '2026-03-01T10:00:00Z').prices.input, 1)
  assert.equal(findPrice(p, 'v', 'm', '2026-07-01T00:00:00Z').prices.input, 0.5, 'the effective day itself counts')
  assert.equal(findPrice(p, 'v', 'm', '2026-12-31').prices.input, 0.5)
  assert.equal(findPrice(p, 'v', 'm', '2025-12-31'), null, 'no price before the first effective date')
})

test('findPrice: a row with no effective date applies from the start', () => {
  const p = pricingOf(row({ model: 'm' }), row({ model: 'm', effective_from: '2026-05-01', prices: { input: 3, output: 3 } }))
  assert.equal(findPrice(p, 'v', 'm', '2020-01-01').prices.input, 1)
  assert.equal(findPrice(p, 'v', 'm', '2026-05-02').prices.input, 3)
})

test('findPrice: specificity is decided before the effective date', () => {
  // A newer broad row does not override an older specific row.
  const specificOld = row({ model: 'fam-pro', match: ['fam-pro*'], effective_from: '2026-01-01', prices: { input: 5, output: 5 } })
  const broadNew = row({ model: 'fam', match: ['fam*'], effective_from: '2026-06-01', prices: { input: 1, output: 1 } })
  assert.equal(findPrice(pricingOf(broadNew, specificOld), 'v', 'fam-pro-x', '2026-09-01').model, 'fam-pro')
})

test('costOfUsage: plain arithmetic per million tokens, summed over models', () => {
  const p = pricingOf(row({ model: 'a', prices: { input: 3, output: 15, cache_read: 0.3 } }), row({ model: 'b', prices: { input: 1, output: 4 } }))
  const r = costOfUsage({ a: usage({ input: 1_000_000, output: 200_000, cache_read: 2_000_000 }), b: usage({ input: 500_000, output: 0 }) }, p, 'v', '2026-01-01')
  near(r.by_model.a.usd, 3 + 3 + 0.6)
  near(r.by_model.b.usd, 0.5)
  near(r.usd, 7.1)
  assert.equal(r.complete, true)
  assert.deepEqual(r.unpriced, [])
  assert.deepEqual(r.flags, [])
  assert.equal(r.convention, 'api_default')
})

test('costOfUsage: reasoning is inside output and is not billed twice', () => {
  const p = pricingOf(row({ model: 'a', prices: { input: 0, output: 10 } }))
  const r = costOfUsage({ a: usage({ output: 1_000_000, reasoning: 800_000 }) }, p, 'v', '2026-01-01')
  near(r.usd, 10)
})

test('costOfUsage: price tiers follow the largest single prompt', () => {
  const p = pricingOf(
    row({
      model: 't',
      prices: { input: 1, output: 2, cache_read: 0.1 },
      tiers: [
        { when: { max_prompt_tokens_over: 100_000 }, prices: { input: 2, output: 4 } },
        { when: { max_prompt_tokens_over: 500_000 }, prices: { input: 3 } },
      ],
    }),
  )
  const u = over => ({ t: usage({ input: 1_000_000, output: 1_000_000, cache_read: 1_000_000, ...over }) })
  near(costOfUsage(u({ max_prompt_tokens: 100_000 }), p, 'v', 'x').usd, 1 + 2 + 0.1, 'exactly at the limit stays in the base tier')
  near(costOfUsage(u({ max_prompt_tokens: 100_001 }), p, 'v', 'x').usd, 2 + 4 + 0.1, 'a tier replaces only the keys it lists')
  near(costOfUsage(u({ max_prompt_tokens: 600_000 }), p, 'v', 'x').usd, 3 + 4 + 0.1, 'tiers stack in order')
  const unknown = costOfUsage(u({ max_prompt_tokens: null }), p, 'v', 'x')
  near(unknown.usd, 1 + 2 + 0.1, 'unknown prompt size assumes the base tier')
  assert.ok(unknown.flags.includes('price_tier_assumed'))
  assert.equal(unknown.complete, true, 'an assumed tier is flagged but not incomplete')
})

test('costOfUsage: the two cache-write conventions', () => {
  const p = pricingOf(row({ model: 'c', prices: { input: 1, output: 1, cache_write_5m: 1.25, cache_write_1h: 2 }, api_default_cache_write: 'cache_write_5m' }))
  const u = { c: usage({ cache_write_5m: 1_000_000, cache_write_1h: 1_000_000 }) }
  near(costOfUsage(u, p, 'v', 'x').usd, 2.5, 'api_default prices both classes at the default write price')
  near(costOfUsage(u, p, 'v', 'x', { cacheWrites: 'as_reported' }).usd, 3.25)
  assert.deepEqual(CACHE_WRITE_CONVENTIONS, ['api_default', 'as_reported'])
  assert.throws(() => costOfUsage(u, p, 'v', 'x', { cacheWrites: 'cheapest' }), RangeError)
})

test('costOfUsage: without api_default_cache_write both conventions are equal', () => {
  const p = pricingOf(row({ model: 'c', prices: { input: 1, output: 1, cache_write_5m: 1.25, cache_write_1h: 2 } }))
  const u = { c: usage({ cache_write_5m: 1_000_000, cache_write_1h: 1_000_000 }) }
  near(costOfUsage(u, p, 'v', 'x').usd, 3.25)
  near(costOfUsage(u, p, 'v', 'x', { cacheWrites: 'as_reported' }).usd, 3.25)
})

test('costOfUsage: a vendor with no cache-write price bills writes as input', () => {
  const p = pricingOf(row({ model: 'n', prices: { input: 2, output: 8, cache_read: 0.5 } }))
  const u = { n: usage({ cache_write_5m: 1_000_000, cache_write_1h: 500_000 }) }
  for (const cacheWrites of CACHE_WRITE_CONVENTIONS) {
    const r = costOfUsage(u, p, 'v', 'x', { cacheWrites })
    near(r.usd, 3)
    assert.equal(r.complete, true)
  }
})

test('costOfUsage: an unpriced model is never guessed', () => {
  const p = pricingOf(row({ model: 'known' }))
  const r = costOfUsage({ known: usage({ input: 1_000_000 }), mystery: usage({ input: 1_000_000, output: 1_000_000 }) }, p, 'v', 'x')
  near(r.usd, 1, 'only the priced model is summed')
  assert.equal(r.by_model.mystery.usd, null)
  assert.equal(r.by_model.mystery.price_model, null)
  assert.deepEqual(r.unpriced, ['mystery'])
  assert.equal(r.complete, false)
  // A similar name from another vendor does not count either.
  const q = pricingOf(row({ vendor: 'elsewhere', model: 'mystery' }))
  assert.deepEqual(costOfUsage({ mystery: usage({ input: 1 }) }, q, 'v', 'x').unpriced, ['mystery'])
})

test('costOfUsage: an unpriced model with zero tokens does not make the cost incomplete', () => {
  const r = costOfUsage({ ghost: usage({}) }, pricingOf(row()), 'v', 'x')
  assert.equal(r.complete, true)
  assert.deepEqual(r.unpriced, [])
})

test('costOfUsage: a missing price key is flagged and makes the cost incomplete', () => {
  const p = pricingOf(row({ model: 'k', prices: { input: 1, output: 1 } }))
  const r = costOfUsage({ k: usage({ input: 1_000_000, cache_read: 1_000_000 }) }, p, 'v', 'x')
  near(r.usd, 1)
  assert.ok(r.flags.includes('missing_price:cache_read'))
  assert.equal(r.complete, false)
})

test('costOfUsage: empty or missing usage costs nothing', () => {
  for (const u of [{}, null, undefined]) {
    const r = costOfUsage(u, pricingOf(row()), 'v', 'x')
    assert.equal(r.usd, 0)
    assert.equal(r.complete, true)
  }
})

test('costOfUsage on the real pricing table: one sample per vendor row is finite and positive', () => {
  const pricing = JSON.parse(readFileSync(new URL('../data/pricing.json', import.meta.url), 'utf8'))
  for (const m of pricing.models) {
    const r = costOfUsage({ [m.model]: usage({ input: 1000, output: 1000, max_prompt_tokens: 1000 }) }, pricing, m.vendor, m.retrieved)
    assert.equal(r.complete, true, m.model)
    assert.ok(r.usd > 0 && Number.isFinite(r.usd), m.model)
    assert.equal(r.by_model[m.model].price_model, m.model)
  }
})

test('usage helpers add, total and validate', () => {
  const a = usage({ input: 1, output: 5, reasoning: 2, requests: 1, max_prompt_tokens: 10 })
  addUsage(a, usage({ input: 2, cache_read: 3, output: 1, max_prompt_tokens: 7 }))
  assert.deepEqual(a, { input: 3, cache_read: 3, cache_write_5m: 0, cache_write_1h: 0, output: 6, reasoning: 2, requests: 1, max_prompt_tokens: 10 })
  assert.equal(totalTokens(a), 12)
  const t = addUsageByModel({}, { m: usage({ input: 1 }) })
  addUsageByModel(t, { m: usage({ input: 2 }), n: usage({ output: 4 }) })
  assert.equal(t.m.input, 3)
  assert.equal(t.n.output, 4)
  assert.deepEqual(validateUsage(emptyUsage()), [])
  assert.ok(validateUsage(usage({ input: -1 })).length)
  assert.ok(validateUsage(usage({ input: 1.5 })).length)
  assert.ok(validateUsage(usage({ output: 1, reasoning: 2 })).includes('reasoning exceeds output'))
  assert.ok(validateUsage(usage({ requests: -2 })).length)
  assert.deepEqual(validateUsage(null), ['usage is not an object'])
})
