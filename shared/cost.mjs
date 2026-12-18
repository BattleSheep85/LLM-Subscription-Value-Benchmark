// Token usage normalization and API-equivalent cost.
//
// Every adapter converts its harness's token report into ONE vendor-neutral shape, and
// every vendor's cost is computed by this one function from one pricing table. No adapter
// is allowed to supply its own dollar figure for the published numbers. A harness-reported
// cost, where one exists, is stored next to ours only as a cross-check.
//
// Normalized usage for one model:
//   input           uncached input tokens, billed at the base input price
//   cache_read      input tokens served from the prompt cache
//   cache_write_5m  input tokens written to a short-lived cache (vendors that bill writes)
//   cache_write_1h  input tokens written to a long-lived cache (vendors that bill writes)
//   output          all output tokens billed at the output price, INCLUDING reasoning tokens
//   reasoning       the part of `output` that was reasoning, or null when not reported
//   requests        number of model requests, or null when not reported
//   max_prompt_tokens  largest single-request prompt (all input classes), or null
//
// Vendors disagree on what "input tokens" means. Some report cached tokens inside the
// input count and some report them apart. Some report reasoning inside output and some
// apart. Each adapter documents its mapping, and docs/AUDIT.md lists them side by side.

export const USAGE_KEYS = ['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output']

export function emptyUsage() {
  return { input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0, reasoning: null, requests: null, max_prompt_tokens: null }
}

/** Add usage `b` into `a` (both normalized). Returns `a`. */
export function addUsage(a, b) {
  for (const k of USAGE_KEYS) a[k] += b[k] || 0
  if (b.reasoning != null) a.reasoning = (a.reasoning ?? 0) + b.reasoning
  if (b.requests != null) a.requests = (a.requests ?? 0) + b.requests
  if (b.max_prompt_tokens != null) a.max_prompt_tokens = Math.max(a.max_prompt_tokens ?? 0, b.max_prompt_tokens)
  return a
}

/** Merge per-model usage maps. */
export function addUsageByModel(target, src) {
  for (const [model, u] of Object.entries(src || {})) {
    if (!target[model]) target[model] = emptyUsage()
    addUsage(target[model], u)
  }
  return target
}

export function totalTokens(u) {
  return USAGE_KEYS.reduce((n, k) => n + (u[k] || 0), 0)
}

/** Returns a list of problems with a normalized usage object (empty when valid). */
export function validateUsage(u) {
  const errs = []
  if (!u || typeof u !== 'object') return ['usage is not an object']
  for (const k of USAGE_KEYS) {
    if (!Number.isInteger(u[k]) || u[k] < 0) errs.push(`${k} must be a non-negative integer`)
  }
  for (const k of ['reasoning', 'requests', 'max_prompt_tokens']) {
    if (u[k] != null && (!Number.isInteger(u[k]) || u[k] < 0)) errs.push(`${k} must be null or a non-negative integer`)
  }
  if (u.reasoning != null && Number.isInteger(u.output) && u.reasoning > u.output) errs.push('reasoning exceeds output')
  return errs
}

function globToRegExp(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, 'i')
}

/**
 * Find the price entry for a model id as reported by a harness, on a given date.
 * Entries match by exact `model` or by any glob in `match`. When several entries match,
 * the most specific pattern wins, then the latest `effective_from` that is not after `date`.
 *
 * @param {object} pricing  parsed data/pricing.json
 * @param {string} vendor
 * @param {string} modelId
 * @param {string} date     ISO date or timestamp of the run
 */
export function findPrice(pricing, vendor, modelId, date) {
  const day = String(date).slice(0, 10)
  let best = null
  for (const e of pricing.models) {
    if (e.vendor !== vendor) continue
    const patterns = [e.model, ...(e.match || [])]
    let specificity = -1
    for (const p of patterns) {
      if (globToRegExp(p).test(modelId)) specificity = Math.max(specificity, p.replace(/[*?]/g, '').length)
    }
    if (specificity < 0) continue
    const from = e.effective_from || '0000-00-00'
    if (from > day) continue
    if (
      !best ||
      specificity > best.specificity ||
      (specificity === best.specificity && from > best.from)
    ) {
      best = { entry: e, specificity, from }
    }
  }
  return best ? best.entry : null
}

/**
 * Pick the price row for one model's usage. Vendors that price by prompt length list
 * extra tiers: { when: { max_prompt_tokens_over: N }, prices: {...} }.
 */
function pricesFor(entry, usage) {
  let prices = entry.prices
  let tierAssumed = false
  let tierApplied = false
  if (Array.isArray(entry.tiers) && entry.tiers.length) {
    if (usage.max_prompt_tokens == null) {
      tierAssumed = true // the harness did not report request sizes: base tier assumed, and flagged
    } else {
      for (const t of entry.tiers) {
        if (usage.max_prompt_tokens > t.when.max_prompt_tokens_over) {
          prices = { ...prices, ...t.prices }
          // The unit reports only its largest request, so the higher tier prices the whole
          // unit. That can overstate the cost, and it is flagged for that reason.
          tierApplied = true
        }
      }
    }
  }
  return { prices, tierAssumed, tierApplied }
}

/**
 * Cache-write pricing conventions.
 *
 *   'api_default'  (headline) Cache writes are priced at the rate an API customer gets by
 *                  default, named by the price entry's `api_default_cache_write` key. Some
 *                  harnesses request a longer-lived, more expensive cache on the
 *                  subscription lane than the same harness requests with an API key.
 *                  Pricing those tokens at the longer-lived rate would credit the plan with
 *                  dollars an API customer would not have paid, so the headline does not.
 *   'as_reported'  Every token class is priced exactly as the harness reported it.
 *
 * Both figures are published. For vendors that do not bill cache writes the two are equal.
 */
export const CACHE_WRITE_CONVENTIONS = ['api_default', 'as_reported']

/**
 * API-equivalent cost of normalized usage, at list price, in the pricing table's currency.
 *
 * A model with no price entry is never guessed: its cost is null, it is listed in
 * `unpriced`, and `usd` covers only the priced models with `complete` set to false.
 *
 * @param {Record<string, object>} usageByModel
 * @param {object} pricing
 * @param {string} vendor
 * @param {string} date
 * @param {{cacheWrites?: 'api_default'|'as_reported'}} [opts]
 */
export function costOfUsage(usageByModel, pricing, vendor, date, opts = {}) {
  const convention = opts.cacheWrites ?? 'api_default'
  if (!CACHE_WRITE_CONVENTIONS.includes(convention)) throw new RangeError(`unknown cache write convention: ${convention}`)
  let usd = 0
  const byModel = {}
  const unpriced = []
  const flags = new Set()
  for (const [modelId, u] of Object.entries(usageByModel || {})) {
    const entry = findPrice(pricing, vendor, modelId, date)
    if (!entry) {
      if (totalTokens(u) > 0) unpriced.push(modelId)
      byModel[modelId] = { usd: null, price_model: null }
      continue
    }
    const { prices, tierAssumed, tierApplied } = pricesFor(entry, u)
    if (tierAssumed) flags.add('price_tier_assumed')
    if (tierApplied) flags.add('long_prompt_tier_whole_unit')
    let c = 0
    for (const k of USAGE_KEYS) {
      const n = u[k] || 0
      if (!n) continue
      let priceKey = k
      if (k.startsWith('cache_write') && convention === 'api_default' && entry.api_default_cache_write) {
        priceKey = entry.api_default_cache_write
      }
      // A vendor with no separate cache-write price bills those tokens as ordinary input.
      const p = prices[priceKey] ?? (k.startsWith('cache_write') ? prices.input : undefined)
      if (p == null) {
        flags.add(`missing_price:${k}`)
        continue
      }
      c += (n * p) / 1e6
    }
    byModel[modelId] = { usd: c, price_model: entry.model }
    usd += c
  }
  const missing = [...flags].some(f => f.startsWith('missing_price'))
  return { usd, by_model: byModel, unpriced, complete: unpriced.length === 0 && !missing, flags: [...flags], convention }
}
