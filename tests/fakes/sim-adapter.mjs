// An in-process adapter with a simulated plan meter, for runner tests.
// By default the "plan" gives `usdPerPp` dollars of API-equivalent usage per meter point.
// With `rates` the meter charges each model its own points per work unit instead, with no
// relation to any price table: that is the case the analysis must handle for every vendor.

import { emptyUsage } from '../../shared/cost.mjs'

export const SIM_PRICING = {
  schema_version: 1,
  currency: 'USD',
  unit: 'per_million_tokens',
  models: [
    { vendor: 'simvendor', model: 'sim-small', prices: { input: 1, output: 5, cache_read: 0.1 }, source_url: 'https://example.invalid/pricing', retrieved: '2026-01-01' },
    { vendor: 'simvendor', model: 'sim-large', prices: { input: 10, output: 50, cache_read: 1 }, source_url: 'https://example.invalid/pricing', retrieved: '2026-01-01' },
  ],
}

export function createSimAdapter(opts = {}) {
  const state = {
    usd: 0, // own usage so far
    foreign: opts.foreignPp ?? 0, // meter points used by something else
    offset: opts.offsetPp ?? 0.37,
    usdPerPp: opts.usdPerPp ?? 0.5,
    sessionRatio: opts.sessionRatio ?? 8, // session window moves this many times faster
    step: opts.step ?? 1,
    startPp: opts.startPp ?? 10,
    reads: 0,
    units: 0,
    billing: opts.billing ?? 'subscription',
    overageAfterUnits: opts.overageAfterUnits ?? Infinity,
    overageEnabled: opts.overageEnabled ?? null,
    failUnits: opts.failUnits ?? false,
    foreignPerRead: opts.foreignPerRead ?? 0,
    foreignAtRead: opts.foreignAtRead ?? null, // { read: n, pp: x }: one jump from outside
    localActive: opts.localActive ?? false,
    probeOk: opts.probeOk ?? true,
    unitCostTokens: opts.unitOutputTokens ?? 20_000,
    taskTokens: opts.taskTokens ?? null, // { task: output tokens }
    jitter: opts.jitter ?? 0, // relative spread of the size of a unit
    rates: opts.rates ?? null, // { model: weekly points per work unit }
    pp: 0, // own weekly points so far (the truth behind the display)
    visible: [], // { at, pp }: when each unit's usage reaches the display
    lagSeconds: opts.lagSeconds ?? 0,
    freezeAfterUnits: opts.freezeAfterUnits ?? Infinity,
    frozenPp: null,
    noTokens: opts.noTokens ?? false,
    windows: opts.windows ?? 'both', // 'both' | 'scoped' | 'count'
    modelIdSuffix: opts.modelIdSuffix ?? '',
    // A paid meter probe: each reading first sends a small request that adds this many own
    // weekly points (null: readings are free). The display shows it at once.
    probePp: opts.probePp ?? null,
    probeBilling: opts.probeBilling ?? null, // billing of the probe (default: state.billing)
    declaredStep: opts.declaredStep ?? null, // the step a reading declares (default: step)
  }
  const now = opts.now ?? (() => new Date(0))
  let seed = opts.seed ?? 1
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const display = pp => Math.floor((pp + state.offset) / state.step + 1e-9) * state.step
  const usage = (model, out) => {
    const u = emptyUsage()
    u.input = 1000
    u.output = out
    return { [model + state.modelIdSuffix]: u }
  }
  const price = (model, out) => {
    const p = SIM_PRICING.models.find(m => m.model === model)?.prices
    return p ? (1000 * p.input + out * p.output) / 1e6 : 0
  }
  // Own points that the display shows at this moment.
  const shown = () => {
    if (state.frozenPp != null) return state.frozenPp
    const t = now().getTime()
    return state.visible.reduce((s, v) => (v.at <= t ? s + v.pp : s), 0)
  }
  return {
    id: 'sim',
    vendor: 'simvendor',
    surface: 'cli',
    state,
    envScrubbed: true,
    async probe() {
      return state.probeOk
        ? { ok: true, version: '1.2.3', billing: state.billing, problems: [], info: {} }
        : { ok: false, version: null, billing: 'unknown', problems: ['not logged in'], info: {} }
    },
    async localActivity() {
      return { active: state.localActive, minutes_since_last: state.localActive ? 1 : null }
    },
    async readMeter() {
      state.reads++
      let probeUnit = null
      if (state.probePp != null) {
        state.pp += state.probePp
        state.visible.push({ at: now().getTime(), pp: state.probePp })
        probeUnit = { cell: { model: 'sim-small', effort: null }, task: 'meter_probe', ok: true, usage_by_model: usage('sim-small', 4), billing: state.probeBilling ?? state.billing, duration_ms: 10 }
      }
      state.foreign += state.foreignPerRead
      if (state.foreignAtRead && state.reads === state.foreignAtRead.read) state.foreign += state.foreignAtRead.pp
      const own = shown()
      const weekly = state.startPp + state.foreign + own
      const session = (state.foreign + own) * state.sessionRatio
      const declared = state.declaredStep ?? state.step
      const session5h = { id: 'session', kind: 'session', used_pp: display(session), step_pp: declared, resets_at: '2030-01-01T05:00:00Z' }
      const week = { id: 'weekly', kind: 'weekly', used_pp: display(weekly), step_pp: declared, resets_at: '2030-01-07T00:00:00Z', primary: true }
      let windows = [session5h, week]
      if (state.windows === 'scoped') windows = [{ ...week, id: 'weekly-group-a', scope: 'group a', primary: null }, { id: 'weekly-group-b', kind: 'weekly', scope: 'group b', used_pp: display(3), step_pp: state.step, resets_at: '2030-01-07T00:00:00Z' }]
      if (state.windows === 'count') windows = [{ id: 'requests', kind: 'other', unit: 'count', used_pp: Math.floor(weekly * 10), step_pp: 1 }]
      if (probeUnit) return { ok: true, free: false, source: 'sim', overage: false, overage_enabled: state.overageEnabled, windows, probeUnit }
      return { ok: true, free: true, source: 'sim', overage: false, overage_enabled: state.overageEnabled, windows }
    },
    async runUnit({ cell, prompt }) {
      state.units++
      if (state.failUnits) return { ok: false, usage_by_model: {}, turns: null, reported_cost_usd: null, billing: state.billing, overage: false, error: 'simulated failure', duration_ms: 5 }
      const task = String(prompt ?? '').replace(/^do /, '')
      const base = state.taskTokens?.[task] ?? state.unitCostTokens
      const out = Math.max(1, Math.round(base * (1 + (rnd() - 0.5) * 2 * state.jitter)))
      const usd = price(cell.model, out)
      state.usd += usd
      // One work unit is a million weighted tokens: input 1, output 5.
      const work = (1000 + 5 * out) / 1e6
      const pp = state.rates ? (state.rates[cell.model] ?? 0) * work : usd / state.usdPerPp
      if (state.units === state.freezeAfterUnits + 1) state.frozenPp = state.pp
      state.pp += pp
      state.visible.push({ at: now().getTime() + state.lagSeconds * 1000, pp })
      return {
        ok: true,
        usage_by_model: state.noTokens ? {} : usage(cell.model, out),
        turns: 3,
        reported_cost_usd: price(cell.model, out),
        billing: state.billing,
        overage: state.units > state.overageAfterUnits,
        effort_effective: cell.effort,
        duration_ms: 1000,
      }
    },
  }
}

export const simWorkload = {
  SUITE: ['explain', 'bugfix', 'feature'],
  getTask: id => ({ id, prompt: `do ${id}`, profile: id === 'explain' ? 'read' : 'edit' }),
  prepareFixture: async (id, dir) => ({ dir, before: {} }),
  checkTask: async () => ({ task_ok: true, reason: null }),
}

/** A clock that advances only when the runner sleeps. */
export function fakeClock(startIso = '2026-12-20T03:00:00Z') {
  let t = Date.parse(startIso)
  return {
    now: () => new Date(t),
    sleep: async ms => {
      t += ms
    },
    tick: ms => {
      t += ms
    },
  }
}
