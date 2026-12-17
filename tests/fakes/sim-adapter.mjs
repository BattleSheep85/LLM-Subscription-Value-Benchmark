// An in-process adapter with a simulated plan meter, for runner tests.
// The "plan" gives `usdPerPp` dollars of API-equivalent usage per meter point.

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
    localActive: opts.localActive ?? false,
    probeOk: opts.probeOk ?? true,
    unitCostTokens: opts.unitOutputTokens ?? 20_000,
  }
  const display = pp => Math.floor((pp + state.offset) / state.step) * state.step
  const usage = (model, out) => {
    const u = emptyUsage()
    u.input = 1000
    u.output = out
    return { [model]: u }
  }
  const price = (model, out) => {
    const p = SIM_PRICING.models.find(m => m.model === model).prices
    return (1000 * p.input + out * p.output) / 1e6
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
      state.foreign += state.foreignPerRead
      const weekly = state.startPp + state.foreign + state.usd / state.usdPerPp
      const session = (state.foreign + state.usd / state.usdPerPp) * state.sessionRatio
      return {
        ok: true,
        free: true,
        source: 'sim',
        overage: false,
        overage_enabled: state.overageEnabled,
        windows: [
          { id: 'session', kind: 'session', used_pp: display(session), step_pp: state.step, resets_at: '2030-01-01T05:00:00Z' },
          { id: 'weekly', kind: 'weekly', used_pp: display(weekly), step_pp: state.step, resets_at: '2030-01-07T00:00:00Z', primary: true },
        ],
      }
    },
    async runUnit({ cell }) {
      state.units++
      if (state.failUnits) return { ok: false, usage_by_model: {}, turns: null, reported_cost_usd: null, billing: state.billing, overage: false, error: 'simulated failure', duration_ms: 5 }
      const out = state.unitCostTokens
      state.usd += price(cell.model, out)
      return {
        ok: true,
        usage_by_model: usage(cell.model, out),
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
