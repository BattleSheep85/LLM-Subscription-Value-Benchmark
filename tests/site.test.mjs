import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, mkdir, copyFile, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSite, renderMarkdown, fmtRange, fmt } from '../scripts/build-site.mjs'
import { generateSampleData, samplePricing, SAMPLE_ACCOUNTS, trueUsdPerPp } from '../scripts/make-sample-data.mjs'
import { PERIODS_PER_MONTH } from '../shared/analyze.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEEKS = 6

async function tmp(prefix) {
  return mkdtemp(path.join(os.tmpdir(), `site-test-${prefix}-`))
}

const close = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b))

// The sample data set is made once and shared by the tests below.
let samplePromise = null
function sample() {
  if (!samplePromise) {
    samplePromise = (async () => {
      const dataDir = await tmp('data')
      const gen = await generateSampleData({ outDir: dataDir, weeks: WEEKS })
      const out = path.join(await tmp('out'), '_site')
      const built = await buildSite({ data: dataDir, out, sampleBanner: true, docs: path.join(REPO, 'docs'), now: new Date('2026-12-18T00:00:00Z') })
      const summary = JSON.parse(await readFile(path.join(out, 'data', 'summary.json'), 'utf8'))
      const index = await readFile(path.join(out, 'index.html'), 'utf8')
      return { dataDir, gen, out, built, summary, index }
    })()
  }
  return samplePromise
}

test('an empty data set builds and says that no runs exist yet', async () => {
  const dataDir = await tmp('empty')
  await copyFile(path.join(REPO, 'data', 'pricing.json'), path.join(dataDir, 'pricing.json'))
  await copyFile(path.join(REPO, 'data', 'plans.json'), path.join(dataDir, 'plans.json'))
  const out = path.join(await tmp('empty-out'), '_site')
  const r = await buildSite({ data: dataDir, out, docs: path.join(dataDir, 'no-docs') })
  assert.equal(r.summary.n_results, 0)
  const index = await readFile(path.join(out, 'index.html'), 'utf8')
  assert.match(index, /No runs exist yet/)
  assert.doesNotMatch(index, /Simulated data/)
  // Without the documents, the disclosure still appears in a general form.
  assert.match(index, /The harness was written with an AI model/)
  // Every claim in the plans file is listed as not measured.
  const claims = JSON.parse(await readFile(path.join(dataDir, 'plans.json'), 'utf8')).plans.flatMap(p => p.claims)
  assert.equal(r.summary.claims_not_measured.length, claims.length)
  if (claims.length) assert.match(index, /Not measured yet/)
  // Placeholder pages when the documents do not exist.
  assert.match(await readFile(path.join(out, 'methodology.html'), 'utf8'), /does not exist yet/)
  assert.match(await readFile(path.join(out, 'audit.html'), 'utf8'), /does not exist yet/)
  for (const f of ['summary.json', 'pricing.json', 'plans.json']) assert.ok(existsSync(path.join(out, 'data', f)), f)
  const summary = JSON.parse(await readFile(path.join(out, 'data', 'summary.json'), 'utf8'))
  assert.equal(summary.last_run_at, null)
  assert.deepEqual(summary.runs, [])
})

test('the sample generator refuses to write under data/', async () => {
  await assert.rejects(generateSampleData({ outDir: path.join(REPO, 'data', 'results', 'sim') }), /must not be written under data/)
  assert.ok(!existsSync(path.join(REPO, 'data', 'results', 'sim')))
})

test('simulated pages carry the banner and load nothing from another host', async () => {
  const { out } = await sample()
  for (const f of ['index.html', 'methodology.html', 'audit.html']) {
    const html = await readFile(path.join(out, f), 'utf8')
    assert.match(html, /Simulated data/, f)
    // No script, style sheet, image or font from another origin.
    assert.doesNotMatch(html, /<(script|link|img|iframe|source)[^>]+(src|href)="(https?:)?\/\//i, f)
    assert.match(html, /Content-Security-Policy/)
  }
  const css = await readFile(path.join(out, 'styles.css'), 'utf8')
  assert.doesNotMatch(css, /url\(\s*['"]?(https?:)?\/\//i)
  assert.doesNotMatch(css, /@import/)
})

test('summary numbers match values computed from the raw files', async () => {
  const { summary, gen, dataDir } = await sample()
  assert.equal(summary.simulated, true)
  assert.equal(summary.n_results, gen.files.length)
  assert.equal(summary.runs.length, gen.files.length)
  assert.equal(summary.n_invalid, 0)

  // Cost of each run, priced here straight from the token counts.
  const prices = samplePricing().models
  for (const file of gen.files) {
    const r = JSON.parse(await readFile(file, 'utf8'))
    let usd = 0
    for (const e of r.events) {
      if (e.type !== 'unit' || !e.usage_by_model) continue
      for (const [model, u] of Object.entries(e.usage_by_model)) {
        const p = prices.find(m => m.vendor === r.account.vendor && m.model === model)
        if (!p) continue
        usd += (u.input * p.prices.input + u.cache_read * (p.prices.cache_read ?? p.prices.input) + u.output * p.prices.output) / 1e6
      }
    }
    const row = summary.runs.find(x => x.run_id === r.run_id)
    assert.ok(row, r.run_id)
    assert.ok(close(row.cost_usd, usd), `${r.run_id}: ${row.cost_usd} vs ${usd}`)
    assert.equal(row.file, path.relative(path.join(dataDir, 'results'), file).split(path.sep).join('/'))
  }

  // The true cost per point lies inside each command-line series' latest range.
  for (const acct of SAMPLE_ACCOUNTS) {
    const row = summary.plans.find(p => p.account_id === acct.id && p.surface === 'cli')
    assert.ok(row, acct.id)
    if (acct.unpricedModel) {
      assert.equal(row.cost_complete, false)
      assert.ok(row.unpriced_models.includes(acct.unpricedModel))
      assert.equal(row.plan_known, false)
      assert.ok(row.flags.includes('no_price_entry'))
      continue
    }
    const truth = trueUsdPerPp(acct, WEEKS - 1)
    assert.ok(row.usd_per_pp.lo <= truth + 1e-9, `${acct.id}: floor ${row.usd_per_pp.lo} above truth ${truth}`)
    assert.ok(row.usd_per_pp.hi == null || row.usd_per_pp.hi >= truth - 1e-9, `${acct.id}: ceiling ${row.usd_per_pp.hi} below truth ${truth}`)
    // Monthly value and multiple follow from the cost per point.
    const per = PERIODS_PER_MONTH.weekly
    assert.ok(close(row.value.latest_monthly_usd.lo, row.usd_per_pp.lo * 100 * per))
    assert.ok(close(row.value.latest_multiple.lo, (row.usd_per_pp.lo * 100 * per) / row.price_usd_month))
    if (row.pooled && row.pooled.usd_per_pp != null) {
      assert.ok(close(row.value.pooled_monthly_usd, row.pooled.usd_per_pp * 100 * per))
      // The pooled estimate is close to the truth when the allowance did not change.
      if (!acct.change) assert.ok(Math.abs(row.pooled.usd_per_pp / truth - 1) < 0.15, `${acct.id}: pooled ${row.pooled.usd_per_pp} vs ${truth}`)
    }
  }
  // A plan with only a floor says so.
  const max = summary.plans.find(p => p.account_id === 'alpha-max' && p.surface === 'cli')
  assert.equal(max.usd_per_pp.hi, null)
  assert.ok(max.flags.includes('floor_only'))
  // The silent allowance change shows up as runs that disagree.
  const pro = summary.plans.find(p => p.account_id === 'beta-pro' && p.surface === 'cli')
  assert.ok(pro.flags.includes('runs_disagree'))
})

test('tier checks bracket the true ratios and unmeasured claims are listed', async () => {
  const { summary } = await sample()
  const byId = id => SAMPLE_ACCOUNTS.find(a => a.id === id)
  const last = WEEKS - 1
  const check = (planId, kind, trueRatio) => {
    const t = summary.tier_checks.find(x => x.plan_id === planId && x.window_kind === kind)
    assert.ok(t, `${planId} ${kind}`)
    assert.ok(t.latest, `${planId} ${kind} has a range`)
    assert.ok(t.latest.lo <= trueRatio + 1e-9, `${planId} ${kind}: ${t.latest.lo} > ${trueRatio}`)
    assert.ok(t.latest.hi == null || t.latest.hi >= trueRatio - 1e-9, `${planId} ${kind}: ${t.latest.hi} < ${trueRatio}`)
    return t
  }
  const betaRatio = trueUsdPerPp(byId('beta-pro'), last) / trueUsdPerPp(byId('beta-standard'), last)
  const beta = check('sim-beta/pro', 'weekly', betaRatio)
  assert.equal(beta.verdict, 'below_claim')
  // The session window moves at a fixed multiple of the weekly one, so the ratio is the same.
  check('sim-alpha/plus', 'session', trueUsdPerPp(byId('alpha-plus'), last) / trueUsdPerPp(byId('alpha-basic'), last))
  check('sim-alpha/plus', 'weekly', trueUsdPerPp(byId('alpha-plus'), last) / trueUsdPerPp(byId('alpha-basic'), last))
  // A claim on a plan with no runs is "not measured yet".
  const nm = summary.claims_not_measured.find(c => c.plan_id === 'sim-alpha/team')
  assert.ok(nm)
  assert.match(nm.reason, /no usable runs/)
})

test('the page lists skipped runs, desktop rows and links to every raw file', async () => {
  const { summary, index, out } = await sample()
  const statuses = new Set(summary.runs.map(r => r.status))
  for (const s of ['skipped_not_idle', 'skipped_auth', 'skipped_near_limit']) assert.ok(statuses.has(s), s)
  assert.match(index, /Skipped: account not idle/)
  assert.match(index, /Skipped: login or billing problem/)
  // Desktop row directly after the command-line row of the same account.
  const i = summary.plans.findIndex(p => p.account_id === 'alpha-basic' && p.surface === 'cli')
  assert.equal(summary.plans[i + 1].account_id, 'alpha-basic')
  assert.equal(summary.plans[i + 1].surface, 'desktop')
  assert.ok(summary.runs.some(r => r.kind === 'desktop_bracket'))
  // Every run links to a copied raw file.
  for (const r of summary.runs) {
    assert.ok(existsSync(path.join(out, ...r.links.local.split('/'))), r.links.local)
    assert.ok(index.includes(`href="${r.links.local}"`), r.links.local)
  }
  // Unpriced and unknown plans say so instead of showing a number.
  assert.match(index, /no price entry/)
  assert.match(index, /not priced: no price entry for <code>sim-mystery<\/code>/)
  // Weekly history for each series.
  const w = summary.weekly.find(x => x.account_id === 'beta-pro' && x.surface === 'cli')
  assert.equal(w.points.length, WEEKS)
  // Disclosure and links.
  assert.match(index, /written with Claude/)
  assert.match(index, /href="methodology.html"/)
  assert.match(index, /href="audit.html"/)
  // Tables are in the HTML itself, so they work without JavaScript.
  for (const id of ['plans-table', 'tiers-table', 'suites-table', 'runs-table']) assert.match(index, new RegExp(`<table id="${id}"`))
})

test('an invalid result file is skipped and listed, and --strict fails the build', async () => {
  const { dataDir, gen } = await sample()
  const copy = await tmp('bad')
  await copyFile(path.join(dataDir, 'pricing.json'), path.join(copy, 'pricing.json'))
  await copyFile(path.join(dataDir, 'plans.json'), path.join(copy, 'plans.json'))
  await mkdir(path.join(copy, 'results', 'x'), { recursive: true })
  const good = JSON.parse(await readFile(gen.files[0], 'utf8'))
  await writeFile(path.join(copy, 'results', 'x', 'good.json'), JSON.stringify({ ...good, status_detail: '<img src=x onerror=alert(1)>' }))
  await writeFile(path.join(copy, 'results', 'x', 'broken.json'), '{ not json')
  await writeFile(path.join(copy, 'results', 'x', 'private.json'), JSON.stringify({ ...good, run_id: 'abcdef-2', notes: 'mail me at someone@example.com' }))
  const out = path.join(await tmp('bad-out'), '_site')
  const r = await buildSite({ data: copy, out })
  assert.equal(r.summary.n_results, 1)
  assert.deepEqual(r.invalid.map(f => f.file).sort(), ['x/broken.json', 'x/private.json'])
  const index = await readFile(path.join(out, 'index.html'), 'utf8')
  assert.match(index, /Files that failed validation/)
  assert.match(index, /x\/broken\.json/)
  // Text from a result file is escaped.
  assert.doesNotMatch(index, /<img src=x/)
  assert.match(index, /&lt;img src=x/)
  // The private file is not copied to the site.
  assert.ok(!existsSync(path.join(out, 'data', 'results', 'x', 'private.json')))
  await assert.rejects(buildSite({ data: copy, out, strict: true }), /failed validation/)
})

test('the build will not delete a folder it did not make', async () => {
  const { dataDir } = await sample()
  const out = await tmp('foreign')
  await writeFile(path.join(out, 'keep.txt'), 'mine')
  await assert.rejects(buildSite({ data: dataDir, out }), /not empty/)
  assert.deepEqual(await readdir(out), ['keep.txt'])
  await rm(out, { recursive: true, force: true })
})

test('the Markdown renderer handles the subset the documents use and escapes HTML', () => {
  const md = [
    '# Title',
    '',
    'Text with `code`, **bold**, a [link](https://example.org/x) and a <script>bad()</script> tag.',
    '',
    '- one',
    '- two',
    '  - nested',
    '',
    '1. first',
    '2. second',
    '',
    '    indented code',
    '',
    '```',
    'fenced <code>',
    '```',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    'See [the method](METHODOLOGY.md#tier-checks) and [a file](../bench/runner.mjs).',
  ].join('\n')
  const html = renderMarkdown(md, { repo: 'owner/name' })
  assert.match(html, /<h1 id="title">Title<\/h1>/)
  assert.match(html, /<code>code<\/code>/)
  assert.match(html, /<strong>bold<\/strong>/)
  assert.match(html, /<a href="https:\/\/example.org\/x">link<\/a>/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /&lt;script&gt;/)
  assert.match(html, /<ul><li>one<\/li><li>two<ul><li>nested<\/li><\/ul><\/li><\/ul>/)
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/)
  assert.match(html, /<pre><code>indented code<\/code><\/pre>/)
  assert.match(html, /<pre><code>fenced &lt;code&gt;<\/code><\/pre>/)
  assert.match(html, /<th scope="col">a<\/th>/)
  assert.match(html, /href="methodology.html#tier-checks"/)
  assert.match(html, /href="https:\/\/github.com\/owner\/name\/blob\/HEAD\/bench\/runner.mjs"/)
  // Without a repository, a relative link becomes plain text.
  assert.doesNotMatch(renderMarkdown('[a file](../bench/runner.mjs)'), /<a /)
  // Other schemes are dropped.
  assert.doesNotMatch(renderMarkdown('[x](javascript:alert(1))'), /href/)
})

test('ranges say "at least" when only a floor is known', () => {
  assert.equal(fmtRange(1.234, 2.5, fmt.usd), '$1.23 to $2.50')
  assert.equal(fmtRange(1.234, null, fmt.usd), 'at least $1.23')
  assert.equal(fmtRange(null, null, fmt.usd), 'not measured')
  assert.equal(fmtRange(0, 3, fmt.ratio), 'at most 3.00x')
  assert.equal(fmt.claim(5), '5x')
  assert.equal(fmt.claim(1.25), '1.25x')
})
