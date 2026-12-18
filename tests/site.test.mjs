import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, copyFile, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  buildSite,
  loadData,
  isSampleData,
  renderMarkdown,
  renderIndex,
  findDisclosure,
  DISCLOSURE_FALLBACK,
  esc,
  safeUrl,
  fmt,
  fmtRange,
  isWideRange,
  WIDE_RANGE,
  TIER_VERDICTS,
  SURFACE_VERDICTS,
  SAMPLE_NOTE,
  SAMPLE_MARKER_FILE,
  historyOf,
} from '../scripts/build-site.mjs'
import { generateSampleData, samplePricing, samplePlans, SAMPLE_ACCOUNTS, truePpPerSuite } from '../scripts/make-sample-data.mjs'
import { summarize } from '../shared/analyze.mjs'
import { validateResult, validatePlans, validatePricing } from '../shared/schema.mjs'
import { FLAGS, flagInfo } from '../shared/flags.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEEKS = 10
const PAGES = ['index.html', 'methodology.html', 'audit.html']

async function tmp(prefix) {
  return mkdtemp(path.join(os.tmpdir(), `site-test-${prefix}-`))
}

const close = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b))
const plain = x => JSON.parse(JSON.stringify(x))

// ---------------------------------------------------------------------------------------
// Reading a built page

const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
/** The text of a piece of HTML, as a reader sees it. */
const text = html => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()

const TAG = /<\/?([A-Za-z][A-Za-z0-9]*)((?:\s+[^\s"'<>=/]+(?:\s*=\s*"[^"<>]*")?)*)\s*\/?>/g
const ALLOWED_TAGS = new Set(
  'html head meta title link script body a div header nav main footer section article h1 h2 h3 h4 h5 h6 p span dl dt dd ul ol li table caption thead tbody tr th td details summary figure figcaption svg g line rect circle path text code pre q strong em blockquote hr'.split(' '),
)
const ALLOWED_ATTRS = new Set(
  'class id href src rel lang charset name content http-equiv role aria-label aria-labelledby aria-hidden aria-current scope data-label data-i data-x data-tip title viewbox x y x1 x2 y1 y2 cx cy r d width height text-anchor'.split(' '),
)

/**
 * Check a page as a browser would read it. Every "<" in it must open a tag of the
 * expected kind, with attributes of the expected kind and with quoted values. Text from a
 * data file that broke out of its place would show up here as a tag or an attribute that
 * the build never writes.
 * @returns {{tags: {name: string, attrs: Record<string, string>}[]}}
 */
function checkMarkup(html, label) {
  const body = html.replace(/^<!doctype html>\s*/i, '')
  const rest = body.replace(TAG, '')
  assert.ok(!rest.includes('<'), `${label}: a "<" that is not part of a known tag, near "${rest.slice(Math.max(0, rest.indexOf('<') - 40), rest.indexOf('<') + 60)}"`)
  const tags = []
  for (const m of body.matchAll(TAG)) {
    const name = m[1].toLowerCase()
    assert.ok(ALLOWED_TAGS.has(name), `${label}: unexpected tag <${m[1]}>`)
    const attrs = {}
    for (const a of m[2].matchAll(/\s+([^\s"'<>=/]+)(?:\s*=\s*"([^"<>]*)")?/g)) {
      const key = a[1].toLowerCase()
      assert.ok(ALLOWED_ATTRS.has(key), `${label}: unexpected attribute ${a[1]} on <${m[1]}>`)
      assert.ok(!key.startsWith('on') && key !== 'style', `${label}: inline handler or style on <${m[1]}>`)
      attrs[key] = decode(a[2] ?? '')
    }
    if (!m[0].startsWith('</')) tags.push({ name, attrs })
  }
  // One script, loaded from the site itself. No inline script and no inline style.
  const scripts = tags.filter(t => t.name === 'script')
  assert.deepEqual(scripts.map(t => t.attrs.src), ['app.js'], `${label}: scripts`)
  assert.ok(!/<script[^>]*>[^<]/i.test(html), `${label}: inline script`)
  assert.deepEqual(tags.filter(t => t.name === 'link').map(t => t.attrs.href), ['styles.css'], `${label}: style sheets`)
  return { tags }
}

const LOCAL_LINK = /^(?:(?:index|methodology|audit)\.html(?:#[A-Za-z0-9_.:-]*)?|#[A-Za-z0-9_.:-]+|data\/(?:summary|pricing|plans)\.json|data\/results\/[A-Za-z0-9%_.~!*'()/-]+\.json)$/

/** Every link of a page is a link to the site itself or a clean https link. */
function checkLinks(tags, label, { allowHosts = null } = {}) {
  const hrefs = tags.filter(t => t.name === 'a').map(t => t.attrs.href)
  for (const href of hrefs) {
    assert.equal(typeof href, 'string', `${label}: a link with no href`)
    if (LOCAL_LINK.test(href)) continue
    assert.match(href, /^(https|http|mailto):/, `${label}: link "${href}"`)
    assert.doesNotMatch(href, /["'<>\s`]/, `${label}: link "${href}" holds a character that must be encoded`)
    if (allowHosts && /^https?:/.test(href)) assert.ok(allowHosts.includes(new URL(href).host), `${label}: link to ${href}`)
  }
  return hrefs
}

/** One series block of a section: from its heading to the end of the article. */
function seriesBlock(index, prefix, id) {
  const start = index.indexOf(`id="${prefix}-${id}"`)
  assert.ok(start >= 0, `block ${prefix}-${id}`)
  return index.slice(start, index.indexOf('</article>', start))
}

/** The table row of one model in a block: the first row that names it. */
function rowOf(block, model) {
  const row = block.split('<tr>').find(r => r.includes(`<span class="model">${esc(model)}</span>`))
  assert.ok(row, `row of ${model}`)
  return text(row.split('</tr>')[0])
}

function section(index, id) {
  const start = index.indexOf(`<section id="${id}"`)
  assert.ok(start >= 0, `section ${id}`)
  return index.slice(start, index.indexOf('</section>', start))
}

// ---------------------------------------------------------------------------------------
// The sample data set is made once and shared by the tests below.

let samplePromise = null
function sample() {
  if (!samplePromise) {
    samplePromise = (async () => {
      const dataDir = await tmp('data')
      const gen = await generateSampleData({ outDir: dataDir, weeks: WEEKS })
      const out = path.join(await tmp('out'), '_site')
      // No sample flag: the build must find out by itself that the data is sample data.
      const built = await buildSite({ data: dataDir, out, docs: path.join(REPO, 'docs'), repo: 'owner/name', now: new Date('2026-12-18T00:00:00Z') })
      const summary = JSON.parse(await readFile(path.join(out, 'data', 'summary.json'), 'utf8'))
      const index = await readFile(path.join(out, 'index.html'), 'utf8')
      const raw = await Promise.all(gen.files.map(async f => JSON.parse(await readFile(f, 'utf8'))))
      return { dataDir, gen, out, built, summary, index, raw }
    })()
  }
  return samplePromise
}

const seriesOf = (summary, account, surface = 'cli') => {
  const x = summary.series.find(s => s.account_id === account && s.surface === surface)
  assert.ok(x, `series ${account} ${surface}`)
  return x
}
const cellOf = (x, model) => {
  const c = x.cells.find(k => k.model === model)
  assert.ok(c, `cell ${model}`)
  return c
}
const mainOf = c => c.windows[c.main_window_id]

// ---------------------------------------------------------------------------------------

test('an empty data set builds, says that no run exists and still explains the method', async () => {
  const dataDir = await tmp('empty')
  await copyFile(path.join(REPO, 'data', 'pricing.json'), path.join(dataDir, 'pricing.json'))
  await copyFile(path.join(REPO, 'data', 'plans.json'), path.join(dataDir, 'plans.json'))
  const out = path.join(await tmp('empty-out'), '_site')
  const r = await buildSite({ data: dataDir, out, docs: path.join(dataDir, 'no-docs'), repo: 'owner/name' })
  assert.equal(r.summary.n_results, 0)
  assert.equal(r.summary.sample, false)
  const index = await readFile(path.join(out, 'index.html'), 'utf8')
  assert.match(index, /No published run exists yet/)
  assert.doesNotMatch(index, /sample-banner/)
  // The method, the reading guide and the whole list of flags are there with no run.
  for (const id of ['about', 'method', 'usage', 'tiers', 'surfaces', 'value', 'history', 'runs', 'guide', 'flags']) assert.match(index, new RegExp(`<section id="${id}"`), id)
  assert.match(text(section(index, 'method')), /A run repeats the suite with one model at one effort setting/)
  assert.match(text(section(index, 'guide')), /central 95% range/)
  const flagList = section(index, 'flags')
  for (const f of FLAGS) {
    assert.ok(flagList.includes(`id="flag-${f.id}"`), f.id)
    assert.ok(text(flagList).includes(f.text), f.id)
  }
  // Without the documents, the statement of who wrote the harness has a general form.
  assert.ok(index.includes(esc(DISCLOSURE_FALLBACK)))
  // Every claim in the plans file is listed as not measured, with its source.
  const plans = JSON.parse(await readFile(path.join(dataDir, 'plans.json'), 'utf8')).plans
  const claims = plans.flatMap(p => p.claims.filter(c => c.relative_to !== p.id))
  assert.equal(r.summary.claims_not_measured.length, claims.length)
  if (claims.length) {
    assert.match(index, /Claims with no measurement yet/)
    assert.ok(r.summary.claims_not_measured.every(c => c.reason === 'no usable run on either plan'))
    for (const c of claims) assert.ok(index.includes(`href="${esc(safeUrl(c.source_url))}"`), c.source_url)
  }
  // The page says which vendors the data files cover (finding N15).
  const pricing = JSON.parse(await readFile(path.join(dataDir, 'pricing.json'), 'utf8'))
  assert.deepEqual(r.summary.coverage.price_vendors, [...new Set(pricing.models.map(m => m.vendor))].sort())
  assert.deepEqual(r.summary.coverage.plan_vendors, [...new Set(plans.map(p => p.vendor))].sort())
  assert.match(text(section(index, 'about')), /A vendor that is not in a list has no row there because nobody has entered one yet/)
  // Placeholder pages when the documents do not exist.
  assert.match(await readFile(path.join(out, 'methodology.html'), 'utf8'), /does not exist yet/)
  assert.match(await readFile(path.join(out, 'audit.html'), 'utf8'), /does not exist yet/)
  for (const f of ['summary.json', 'pricing.json', 'plans.json']) assert.ok(existsSync(path.join(out, 'data', f)), f)
  const summary = JSON.parse(await readFile(path.join(out, 'data', 'summary.json'), 'utf8'))
  assert.equal(summary.last_run_at, null)
  assert.deepEqual(summary.runs, [])
  assert.deepEqual(summary.series, [])
  for (const f of PAGES) {
    const { tags } = checkMarkup(await readFile(path.join(out, f), 'utf8'), f)
    checkLinks(tags, f)
  }
})

test('the build commands of the workflows work on the data folder of the repository', async () => {
  const out = path.join(await tmp('cli'), '_site')
  for (const extra of [['--repo', 'owner/name'], []]) {
    const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'build-site.mjs'), '--out', out, '--strict', ...extra], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /Built .* from \d+ result file/)
    assert.ok(existsSync(path.join(out, 'index.html')))
  }
  const bad = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'build-site.mjs'), '--out', out, '--repo', 'not a repo'], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /--repo must look like owner\/name/)
})

test('sample results stay out of the data folder of the repository', async () => {
  await assert.rejects(generateSampleData({ outDir: path.join(REPO, 'data', 'results', 'sim') }), /must not be written under data/)
  assert.ok(!existsSync(path.join(REPO, 'data', 'results', 'sim')))
  assert.ok(!existsSync(path.join(REPO, 'data', SAMPLE_MARKER_FILE)))
  const data = await loadData(path.join(REPO, 'data'))
  assert.equal(await isSampleData(path.join(REPO, 'data'), data.results), false)
  for (const r of data.results) assert.ok(!String(r.result.notes ?? '').includes(SAMPLE_NOTE), r.file)
})

test('a page built from sample data carries the sample banner with no flag (finding E7)', async () => {
  const { out, summary, dataDir, raw } = await sample()
  assert.equal(summary.sample, true)
  for (const f of PAGES) {
    const html = await readFile(path.join(out, f), 'utf8')
    assert.match(html, /<div class="sample-banner" role="note">/, f)
    assert.match(text(html), /Sample data Every vendor, plan, model, price and result on this page is invented\./, f)
  }
  // Each of the two signs is enough: the marker file, and the note in a result.
  assert.ok(existsSync(path.join(dataDir, SAMPLE_MARKER_FILE)))
  assert.ok(raw.every(r => r.notes.startsWith(SAMPLE_NOTE)))
  const noMarker = await tmp('nomarker')
  await writeFile(path.join(noMarker, 'pricing.json'), JSON.stringify(samplePricing()))
  await writeFile(path.join(noMarker, 'plans.json'), JSON.stringify(samplePlans()))
  await mkdir(path.join(noMarker, 'results'))
  // One skipped run on its own: a series with no usable run.
  const skipped = raw.find(r => r.status === 'skipped_auth')
  await writeFile(path.join(noMarker, 'results', 'one.json'), JSON.stringify(skipped))
  const out2 = path.join(await tmp('nomarker-out'), '_site')
  const r = await buildSite({ data: noMarker, out: out2, strict: true })
  assert.equal(r.summary.sample, true)
  const index = await readFile(path.join(out2, 'index.html'), 'utf8')
  assert.match(index, /sample-banner/)
  assert.match(text(index), /No usable run yet\. 1 run of this series was skipped, failed or not billed to the plan\./)
  // A sample file is not in the repository, so its row has no link there.
  assert.equal(r.summary.runs[0].links.repo, null)
  // The flag still forces the banner on data that carries no sign.
  const plainDir = await tmp('plain')
  await writeFile(path.join(plainDir, 'pricing.json'), JSON.stringify(samplePricing()))
  await writeFile(path.join(plainDir, 'plans.json'), JSON.stringify(samplePlans()))
  const out3 = path.join(await tmp('plain-out'), '_site')
  assert.equal((await buildSite({ data: plainDir, out: out3 })).summary.sample, false)
  assert.equal((await buildSite({ data: plainDir, out: out3, sampleBanner: true })).summary.sample, true)
})

test('the pages load nothing from another host and hold no inline script, style or handler', async () => {
  const { out } = await sample()
  for (const f of PAGES) {
    const html = await readFile(path.join(out, f), 'utf8')
    const { tags } = checkMarkup(html, f)
    const csp = tags.find(t => t.name === 'meta' && t.attrs['http-equiv'] === 'Content-Security-Policy')
    assert.ok(csp, `${f}: policy`)
    // No source but the site itself, so no remote file and no inline handler can run.
    assert.match(csp.attrs.content, /default-src 'none'/)
    assert.match(csp.attrs.content, /script-src 'self'(;|$)/)
    assert.match(csp.attrs.content, /style-src 'self'(;|$)/)
    assert.match(csp.attrs.content, /connect-src 'none'/)
    assert.doesNotMatch(csp.attrs.content, /unsafe|https?:|\*|data:/)
    const hrefs = checkLinks(tags, f)
    // Links to other hosts are plain links for the reader. Nothing else points away.
    assert.ok(hrefs.length > 3, f)
    for (const t of tags) if (t.name !== 'a') for (const v of Object.values(t.attrs)) assert.doesNotMatch(v, /^(https?:)?\/\//, `${f}: <${t.name}> points at another host`)
  }
  const css = await readFile(path.join(out, 'styles.css'), 'utf8')
  assert.doesNotMatch(css, /url\(/i)
  assert.doesNotMatch(css, /@import/)
  const js = await readFile(path.join(out, 'app.js'), 'utf8')
  assert.doesNotMatch(js, /fetch\(|XMLHttpRequest|WebSocket|sendBeacon|import\(|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|https?:\/\/(?!www\.w3\.org\/2000\/svg)/)
})

test('the sample data set has a known truth and holds every case the page must show', async () => {
  const { summary, raw, gen } = await sample()
  assert.equal(raw.length, gen.files.length)
  for (const r of raw) assert.deepEqual(validateResult(r), [], r.run_id)
  assert.deepEqual(validatePricing(samplePricing()), [])
  assert.deepEqual(validatePlans(samplePlans()), [])
  // Invented names only.
  for (const r of raw) assert.match(r.account.vendor, /^sample-[a-c]$/)
  // Runs with flags, runs that were skipped, a partial run and a failed run.
  const statuses = new Set(raw.map(r => r.status))
  for (const s of ['ok', 'partial', 'error', 'skipped_not_idle', 'skipped_near_limit', 'skipped_auth']) assert.ok(statuses.has(s), s)
  const flags = new Set(summary.runs.flatMap(r => r.flags.map(f => f.split(':')[0])))
  for (const f of ['overage_in_use', 'idle_gate_saw_movement', 'billing_unconfirmed', 'inconsistent', 'unit_failed', 'unpriced_model', 'cost_incomplete']) assert.ok(flags.has(f), f)
  assert.deepEqual(summary.unknown_flags, [])
  // Two plans of one vendor with a claim, checked on two kinds of window.
  const tiers = summary.tier_checks.filter(t => t.plan_id === 'sample-a/plus' && t.base_plan_id === 'sample-a/basic')
  assert.deepEqual([...new Set(tiers.map(t => t.window_kind))].sort(), ['session', 'weekly'])
  // A vendor with no price row, and a plan with no plan row.
  assert.deepEqual(summary.coverage.measured_without_price_rows, ['sample-c'])
  assert.deepEqual(summary.coverage.plans_without_row, ['sample-c/team'])
  assert.equal(cellOf(seriesOf(summary, 'c-one'), 'c-max').suite.usd, null)
  assert.equal(seriesOf(summary, 'c-team').plan_known, false)
  // A change of rate, found at the right week and of about the right size.
  const changed = mainOf(cellOf(seriesOf(summary, 'b-standard'), 'b-small'))
  assert.equal(changed.rate_changed, true)
  const acct = id => SAMPLE_ACCOUNTS.find(a => a.id === id)
  const changeWeek = Math.round((Date.parse(changed.change.since) - Date.parse(gen.start)) / (7 * 86_400_000))
  assert.equal(changeWeek, acct('b-standard').change.fromWeek)
  assert.ok(changed.change.ratio.lo <= 1.5 && 1.5 <= changed.change.ratio.hi, JSON.stringify(changed.change.ratio))
  // A cell with an upper bound only, and a cell that is not in the latest run.
  assert.equal(mainOf(cellOf(seriesOf(summary, 'a-plus'), 'a-small')).status, 'upper_only')
  const stale = cellOf(seriesOf(summary, 'b-standard'), 'b-large')
  assert.equal(stale.in_latest_run, false)
  assert.ok(mainOf(stale).predates_change)
  // A desktop series with a surface check against the command line of the same account.
  assert.equal(seriesOf(summary, 'a-basic', 'desktop').suite_tasks.length, 1)
  assert.ok(summary.surface_checks.some(c => c.account_id === 'a-basic' && c.surface === 'desktop' && c.ratio))
  // Windows that all carry a scope still give a main window (finding N4).
  assert.equal(seriesOf(summary, 'c-one').main_window.scope, 'group a')

  // The truth lies inside the range of every pooled figure on a main window.
  for (const a of SAMPLE_ACCOUNTS) {
    const x = seriesOf(summary, a.id)
    for (const c of x.cells) {
      const w = mainOf(c)
      const lastWeek = Math.round((Date.parse(c.last_run_at) - Date.parse(gen.start)) / (7 * 86_400_000))
      const truth = truePpPerSuite(a, c.model, lastWeek)
      if (w.status === 'estimate') assert.ok(w.pp_per_suite.lo <= truth && truth <= w.pp_per_suite.hi, `${a.id} ${c.model}: ${truth} not in ${JSON.stringify(w.pp_per_suite)}`)
      else assert.ok(w.pp_per_suite_max >= truth, `${a.id} ${c.model}: upper bound ${w.pp_per_suite_max} below ${truth}`)
    }
  }
})

test('every figure of the summary is the figure that summarize() gives for the raw files', async () => {
  const { summary, raw, dataDir, gen } = await sample()
  assert.equal(summary.n_results, gen.files.length)
  assert.equal(summary.runs.length, gen.files.length)
  assert.equal(summary.n_invalid, 0)
  const s = summarize(raw, samplePricing(), samplePlans())
  assert.equal(summary.n_series, s.series.length)
  for (const x of s.series) {
    const mine = summary.series.find(k => k.key === x.key)
    assert.ok(mine, x.key)
    assert.equal(mine.latest_run_id, x.latest_run_id)
    assert.deepEqual(mine.pool_run_ids, x.pool_run_ids)
    assert.deepEqual(mine.main_window, plain(x.main_window))
    assert.deepEqual(mine.multiple_range, plain(x.multiple_range))
    assert.equal(mine.cells.length, x.cells.length)
    for (const c of x.cells) assert.deepEqual(mine.cells.find(k => k.model === c.model && k.effort === c.effort), plain(c), `${x.key} ${c.model}`)
    // One history point for each run that holds the cell on its main window.
    for (const h of mine.history) {
      const holders = x.runs.filter(a => a.cells.some(k => k.model === h.model && (k.effort ?? null) === h.effort && k.windows[h.window_id]))
      assert.deepEqual(h.points.map(p => p.run_id), holders.map(a => a.run_id))
      const w = mine.cells.find(k => k.model === h.model).windows[h.window_id]
      assert.deepEqual(h.points.filter(p => p.role === 'pooled').map(p => p.run_id), w.run_ids)
    }
  }
  const strip = t => {
    const { plan_name, base_plan_name, claim_window_kind, ...rest } = t
    return rest
  }
  const byJson = (a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  assert.deepEqual(summary.tier_checks.map(strip).sort(byJson), plain(s.tier_checks).sort(byJson))
  assert.deepEqual(summary.surface_checks.map(strip).sort(byJson), plain(s.surface_checks).sort(byJson))

  // The API list price of each run, priced here straight from the token counts.
  const prices = samplePricing().models
  for (const [i, r] of raw.entries()) {
    let usd = 0
    let complete = true
    for (const e of r.events) {
      if (e.type !== 'unit') continue
      if (!e.usage_by_model) {
        complete = false
        continue
      }
      for (const [model, u] of Object.entries(e.usage_by_model)) {
        const p = prices.find(m => m.vendor === r.account.vendor && m.model === model)
        if (!p) complete = false
        else usd += (u.input * p.prices.input + u.cache_read * (p.prices.cache_read ?? p.prices.input) + u.output * p.prices.output) / 1e6
      }
    }
    const row = summary.runs.find(x => x.run_id === r.run_id)
    assert.ok(row, r.run_id)
    if (complete) assert.ok(close(row.api_list_usd, usd), `${r.run_id}: ${row.api_list_usd} vs ${usd}`)
    else assert.equal(row.api_list_usd, null, r.run_id)
    assert.equal(row.file, path.relative(path.join(dataDir, 'results'), gen.files[i]).split(path.sep).join('/'))
  }
})

test('the series are in order of vendor, plan price and account, and nothing ranks vendors', async () => {
  const { summary, index } = await sample()
  assert.deepEqual(
    summary.series.map(x => `${x.account_id}/${x.surface}`),
    ['a-basic/cli', 'a-basic/desktop', 'a-plus/cli', 'b-standard/cli', 'c-one/cli', 'c-team/cli'],
  )
  // The same order in every section that lists series.
  for (const prefix of ['usage', 'value', 'history']) {
    const at = summary.series.map(x => index.indexOf(`id="${prefix}-${x.id}"`))
    assert.ok(at.every(i => i >= 0), prefix)
    assert.deepEqual([...at].sort((a, b) => a - b), at, prefix)
  }
  const words = text(index)
  assert.doesNotMatch(words, /\b(winner|wins|best|worst|leader|beats|cheapest)\b/i)
  assert.match(words, /The order is not a ranking\./)
  // The statement about the multiple stands in the section that shows it.
  const value = text(section(index, 'value'))
  assert.match(value, /The multiple is relative to each vendor's own API list prices\. A vendor with high API prices looks better by it\./)
  assert.match(value, /uses no API price and does not have that property/)
  for (const x of summary.series.filter(k => k.cells.some(c => c.suite.usd != null))) assert.ok(text(seriesBlock(index, 'value', x.id)).includes(`Relative to the API list prices of ${x.vendor}`), x.id)
  // The page has no table that sorts, and no chart that puts two vendors on one axis.
  assert.doesNotMatch(index, /aria-sort|class="sort"/)
})

test('figures on the page are the figures of the summary, each with its range', async () => {
  const { summary, index } = await sample()
  // 1 to 4: one row of the usage table, figure by figure.
  const basic = seriesOf(summary, 'a-basic')
  const large = cellOf(basic, 'a-large')
  const w = mainOf(large)
  assert.equal(w.status, 'estimate')
  const row = rowOf(seriesBlock(index, 'usage', basic.id), 'a-large')
  const use = fmtRange(w.pp_per_suite, fmt.pct)
  assert.match(use, /^\d[\d.]*% \(\d[\d.]*% to \d[\d.]*%\)$/)
  assert.ok(row.includes(`${use} of the weekly window`), row)
  assert.ok(row.includes(fmtRange(w.value.suites_per_window, fmt.num)), row)
  assert.ok(row.includes(fmtRange(w.value.suites_per_month, fmt.num)), row)
  assert.ok(row.includes(fmtRange(w.value.suites_per_plan_usd, fmt.num)), row)
  assert.ok(row.includes(`${w.n_runs} of ${large.n_runs}`), row)
  assert.ok(row.includes(fmt.date(large.last_run_at)), row)
  // 5 to 7: the value table of the same cell.
  const value = rowOf(seriesBlock(index, 'value', basic.id), 'a-large')
  assert.ok(value.includes(`${fmt.usd(large.suite.usd)} mean of ${large.suite.n_suites} suites`), value)
  assert.ok(value.includes(fmtRange(w.value.monthly_usd, fmt.usd)), value)
  assert.ok(value.includes(fmtRange(w.value.multiple, fmt.ratio)), value)
  assert.match(fmtRange(w.value.multiple, fmt.ratio), /x \(.*x to .*x\)$/)
  // 8: a tier check. 9: a surface check.
  const tier = summary.tier_checks.find(t => t.plan_id === 'sample-a/plus' && t.window_kind === 'weekly' && t.model === 'a-large')
  assert.ok(text(section(index, 'tiers')).includes(`weekly window a-large effort high ${fmtRange(tier.ratio, fmt.ratio)} ${tier.n_runs[0]}, ${tier.n_runs[1]}`))
  const surface = summary.surface_checks.find(c => c.window_kind === 'session' && c.ratio)
  assert.ok(text(section(index, 'surfaces')).includes(fmtRange(surface.ratio, fmt.ratio)))
  // 10: the pooled figure in the caption of a chart.
  assert.ok(text(seriesBlock(index, 'history', basic.id)).includes(`weekly window. Pooled: ${use}, from ${w.n_runs} runs.`))
  // The counts at the top of the page.
  const about = text(section(index, 'about'))
  assert.ok(about.includes(`Result files ${summary.n_results}`))
  assert.ok(about.includes(`Usable runs ${summary.n_usable}`))
  assert.ok(about.includes(`Plan series ${summary.n_series}`))
  assert.ok(about.includes(`Built ${fmt.time(summary.generated_at)}`))
  assert.equal(fmt.time(summary.generated_at), '2026-12-18 00:00 UTC')
})

test('an upper bound shows as "at most" and "at least", and a missing price as "no price row"', async () => {
  const { summary, index } = await sample()
  const plus = seriesOf(summary, 'a-plus')
  const small = cellOf(plus, 'a-small')
  const w = mainOf(small)
  assert.equal(w.pp_per_suite, null)
  const row = rowOf(seriesBlock(index, 'usage', plus.id), 'a-small')
  assert.ok(row.includes(`at most ${fmt.pct(w.pp_per_suite_max)} of the weekly window`), row)
  assert.ok(row.includes(`at least ${fmt.num(w.value.suites_per_window.lo)}`), row)
  assert.ok(row.includes(`at least ${fmt.num(w.value.suites_per_month.lo)}`), row)
  assert.ok(row.includes(`at least ${fmt.num(w.value.suites_per_plan_usd.lo)}`), row)
  assert.match(row, /Upper bound only/)
  // No point value anywhere in the row: no figure with a range in brackets.
  assert.doesNotMatch(row, /\d \(\d/)
  const value = rowOf(seriesBlock(index, 'value', plus.id), 'a-small')
  assert.ok(value.includes(`at least ${fmt.usd(w.value.monthly_usd.lo)}`), value)
  assert.ok(value.includes(`at least ${fmt.ratio(w.value.multiple.lo)}`), value)

  // A model with no price row: the words, and never a zero.
  const one = seriesOf(summary, 'c-one')
  const priced = rowOf(seriesBlock(index, 'value', one.id), 'c-max')
  assert.match(priced, /^c-max effort not set no price row no price row no price row \d/)
  assert.doesNotMatch(text(index), /\$0(?![\d.,])|\$0\.0+(?!\d)|(?<![\d.,])0(\.0+)?x\b/)
  assert.ok(text(seriesBlock(index, 'value', one.id)).includes('holds no price row for the models of this series'))
  // A plan with no plan row: no figure against its price.
  const team = seriesOf(summary, 'c-team')
  assert.match(rowOf(seriesBlock(index, 'usage', team.id), 'c-max'), /no plan row/)
  assert.match(text(seriesBlock(index, 'usage', team.id)), /plan price: no plan row/)
})

test('a wide range shows with no point value', async () => {
  const { summary, index } = await sample()
  let seen = 0
  for (const x of summary.series) {
    for (const c of x.cells) {
      for (const [id, w] of Object.entries(c.windows)) {
        if (w.status !== 'estimate' || !w.pp_per_suite || !(w.rel_half_width > WIDE_RANGE)) continue
        seen++
        const block = text(seriesBlock(index, 'usage', x.id))
        const range = `${fmt.pct(w.pp_per_suite.lo)} to ${fmt.pct(w.pp_per_suite.hi)}`
        assert.ok(block.includes(`${range} of the`), `${x.id} ${c.model} ${id}: ${range}`)
        assert.ok(!block.includes(`${fmt.pct(w.pp_per_suite.median)} (${range})`), `${x.id} ${c.model} ${id}`)
      }
    }
  }
  assert.ok(seen > 0, 'the sample holds a wide range')
  assert.match(text(index), /Wide range No point value is shown/)
  assert.equal(fmtRange({ lo: 1, median: 2, hi: 5 }, fmt.num), '1.00 to 5.00')
  assert.equal(isWideRange({ lo: 1, median: 2, hi: 3 }), false)
})

test('the notes of a figure name what a reader must know', async () => {
  const { summary, index } = await sample()
  const std = seriesOf(summary, 'b-standard')
  const small = rowOf(seriesBlock(index, 'usage', std.id), 'b-small')
  const w = mainOf(cellOf(std, 'b-small'))
  assert.ok(small.includes(`Rate changed since ${fmt.date(w.change.since)}`), small)
  assert.ok(small.includes(`The new rate is ${fmtRange(w.change.ratio, fmt.num)} times the earlier one.`), small)
  assert.ok(small.includes(`Earlier figure: ${fmtRange(w.change.earlier_pp_per_suite, fmt.pct)}.`), small)
  assert.match(small, /Runs from before are left out\./)
  assert.match(small, /Runs left out/)
  const large = rowOf(seriesBlock(index, 'usage', std.id), 'b-large')
  assert.match(large, /Not in the latest run The last run with this model started on \d{4}-\d\d-\d\d\./)
  assert.ok(large.includes(`Figure predates a rate change of ${fmt.date(mainOf(cellOf(std, 'b-large')).predates_change)}`), large)
  // Wherever a change is shown, the page says what a change in one run can also be.
  const usage = text(section(index, 'usage'))
  const NOTE = 'A run that differs can also be usage from outside the benchmark during that run. The next run with a narrow range for this model settles it.'
  assert.ok(usage.includes(`A weaker sign is a possible change. ${NOTE.replace('this model', 'that model')}`))
  // Every possible change on the page carries that statement, and a clear change does not.
  // The sample may hold no possible change, so one is added to a copy: the clear change of
  // b-small, marked as possible.
  const copy = plain(summary)
  const marked = mainOf(cellOf(seriesOf(copy, 'b-standard'), 'b-small'))
  marked.change.clear = false
  marked.rate_changed = false
  marked.possible_change = true
  const template = await readFile(path.join(REPO, 'site', 'template.html'), 'utf8')
  const withPossible = renderIndex(copy, template)
  const notes = section(withPossible, 'usage').split('<li>').filter(li => /Possible change since/.test(li)).map(li => text(li.split('</li>')[0]))
  const possible = copy.series.flatMap(x => x.cells.flatMap(c => Object.values(c.windows))).filter(w => w.possible_change)
  assert.ok(possible.length > 0)
  assert.equal(notes.length, possible.length)
  for (const n of notes) assert.ok(n.endsWith(NOTE), n)
  assert.ok(!small.includes(NOTE), 'a clear change')
  assert.match(text(section(index, 'guide')), /the data cannot tell a change of allowance from usage outside the benchmark during that run/)
  // A series whose suite is not the full suite says so.
  const desk = seriesOf(summary, 'a-basic', 'desktop')
  assert.match(text(seriesBlock(index, 'usage', desk.id)), /One suite of this series holds 1 task: feature \./)
  // The other windows of a cell are on the page, behind a control.
  assert.match(seriesBlock(index, 'usage', std.id), /<details class="more"><summary>Other windows of this series \(2\)<\/summary>/)
  assert.match(text(seriesBlock(index, 'usage', seriesOf(summary, 'c-one').id)), /weekly window, scope group a/)
})

test('a change that the series has not confirmed and a late display are noted', async () => {
  const { summary } = await sample()
  const template = await readFile(path.join(REPO, 'site', 'template.html'), 'utf8')
  const copy = plain(summary)
  const x = seriesOf(copy, 'a-basic')
  const c = cellOf(x, 'a-large')
  const w = mainOf(c)
  assert.equal(w.pending_change, null)
  assert.equal(w.lag_allowed, false)
  const before = rowOf(seriesBlock(renderIndex(copy, template), 'usage', x.id), 'a-large')
  assert.doesNotMatch(before, /Figure from before a possible change|Display trails the work/)
  w.pending_change = '2026-11-02T03:00:00Z'
  w.lag_allowed = true
  const index = renderIndex(copy, template)
  const row = rowOf(seriesBlock(index, 'usage', x.id), 'a-large')
  assert.match(row, /Figure from before a possible change of 2026-11-02 The models of this plan together show a possible change of rate on this window from that date\. The runs since then give this model no useful range, so this figure is from the runs before it\. A run that differs can also be usage from outside the benchmark during that run\./)
  assert.match(row, /Display trails the work In a run of this series the display rose with no task between two readings, so the range allows for a late display\./)
  // The chart of the model names it a possible change, not a rate change.
  const chart = seriesBlock(index, 'history', x.id).split('<figure class="chart-card">')[1]
  assert.match(chart, /<text class="ref-label"[^>]*>possible change<\/text>/)
  // Where the series has confirmed the change and the model has no run since, one note says so.
  const std = seriesOf(summary, 'b-standard')
  const large = mainOf(cellOf(std, 'b-large'))
  assert.ok(large.predates_change)
  const stdRow = rowOf(seriesBlock(renderIndex(summary, template), 'usage', std.id), 'b-large')
  assert.match(stdRow, /Figure predates a rate change/)
  assert.doesNotMatch(stdRow, /Figure from before a possible change/)
  checkMarkup(index, 'index.html')
})

test('a change that one model alone shows is noted, and its later runs are named', async () => {
  const { summary, dataDir } = await sample()
  const template = await readFile(path.join(REPO, 'site', 'template.html'), 'utf8')
  const copy = plain(summary)
  const x = seriesOf(copy, 'a-basic')
  const w = mainOf(cellOf(x, 'a-large'))
  assert.equal(w.lone_change, null)
  assert.doesNotMatch(rowOf(seriesBlock(renderIndex(copy, template), 'usage', x.id), 'a-large'), /Figure from before 2/)
  w.lone_change = '2026-11-02T03:00:00Z'
  const index = renderIndex(copy, template)
  const row = rowOf(seriesBlock(index, 'usage', x.id), 'a-large')
  assert.match(row, /Figure from before 2026-11-02 The runs of this model since then show a higher rate, and the models of this plan together favour no change at that time or later\./)
  const chart = seriesBlock(index, 'history', x.id).split('<figure class="chart-card">')[1]
  assert.match(chart, /<text class="ref-label"[^>]*>possible change<\/text>/)
  checkMarkup(index, 'index.html')
  // In the history of the model, the runs since that point are named as not in the figure.
  const data = await loadData(dataDir)
  const raw = summarize(data.results.map(r => r.result), data.pricing, data.plans).series.find(s => s.account_id === 'a-basic' && s.surface === 'cli')
  const cell = raw.cells.find(c => c.model === 'a-large')
  const rw = cell.windows[cell.main_window_id]
  const held = raw.runs.filter(a => a.cells.some(k => k.model === cell.model))
  const last = held[held.length - 1]
  rw.lone_change = last.started_at
  rw.run_ids = rw.run_ids.filter(id => id !== last.run_id)
  rw.spare_run_ids = rw.spare_run_ids.filter(id => id !== last.run_id)
  rw.dropped_run_ids = rw.dropped_run_ids.filter(id => id !== last.run_id)
  const points = historyOf(raw, cell).points
  assert.equal(points[points.length - 1].role, 'after')
  assert.ok(points.slice(0, -1).every(p => p.role !== 'after'))
})

test('every verdict has a plain sentence, and the page prints it', async () => {
  const { summary, index } = await sample()
  // The verdicts that the analysis can give, read from its source.
  const src = await readFile(path.join(REPO, 'shared', 'analyze.mjs'), 'utf8')
  const tierStart = src.indexOf('const tierChecks = []')
  const surfaceStart = src.indexOf('const surfaceChecks = []')
  assert.ok(tierStart > 0 && surfaceStart > tierStart)
  const verdicts = part => [...new Set([...part.matchAll(/verdict(?:: | = )(?:[^'\n]*\? )?'([a-z_]+)'(?: : '([a-z_]+)')?/g)].flatMap(m => [m[1], m[2]].filter(Boolean)))].sort()
  const tier = verdicts(src.slice(tierStart, surfaceStart))
  const surface = verdicts(src.slice(surfaceStart))
  assert.equal(tier.length, 10, tier.join(' '))
  assert.equal(surface.length, 8, surface.join(' '))
  assert.deepEqual(Object.keys(TIER_VERDICTS).sort(), tier)
  assert.deepEqual(Object.keys(SURFACE_VERDICTS).sort(), surface)
  for (const v of [...Object.values(TIER_VERDICTS), ...Object.values(SURFACE_VERDICTS)]) {
    assert.equal(v.length, 3)
    assert.match(v[2], /^[A-Z].*\.$/)
  }
  const tiers = text(section(index, 'tiers'))
  for (const t of summary.tier_checks) assert.ok(tiers.includes(`${TIER_VERDICTS[t.verdict][1]} ${TIER_VERDICTS[t.verdict][2]}`), t.verdict)
  assert.ok(new Set(summary.tier_checks.map(t => t.verdict)).size >= 3, 'the sample shows several verdicts')
  const surfaces = text(section(index, 'surfaces'))
  for (const c of summary.surface_checks) assert.ok(surfaces.includes(`${SURFACE_VERDICTS[c.verdict][1]} ${SURFACE_VERDICTS[c.verdict][2]}`), c.verdict)
  assert.match(surfaces, /Without a token report from the other surface, only large differences resolve: about a factor of two or more\./)
  // The claim is quoted with its source, and the runs and the days apart are given.
  assert.match(tiers, /Claim: 5x the usage of Sample A Basic \(weekly window\)\. The vendor's words: 5x the weekly usage of Basic \(invented quote\) \( source \)\./)
  assert.match(tiers, /The latest runs of the two plans are (\d+ days? apart|on the same day)\./)
  assert.ok(section(index, 'tiers').includes('href="https://example.invalid/sample"'))
  // A claim on a plan with no run is listed as not measured.
  const open = summary.claims_not_measured.find(c => c.plan_id === 'sample-a/max')
  assert.equal(open.reason, 'no usable run on this plan')
  assert.match(tiers, /Sample A Max sample-a Claim: 20x the usage of Sample A Basic .* Not measured: no usable run on this plan\./)
})

test('each model of each series has a chart of its runs with a table view', async () => {
  const { summary, index } = await sample()
  const history = section(index, 'history')
  const charts = history.split('<figure class="chart-card">').slice(1)
  const cells = summary.series.flatMap(x => x.history.filter(h => h.points.length).map(h => ({ x, h })))
  assert.equal(charts.length, cells.length)
  cells.forEach(({ x, h }, i) => {
    const chart = charts[i]
    assert.match(chart, /<svg class="history" viewBox="0 0 \d+ \d+" role="img" aria-label="[^"]+">/, `${x.id} ${h.model}`)
    // One mark and one hover area for each run, and one table row.
    assert.equal(chart.split('<g class="pt ').length - 1, h.points.length, `${x.id} ${h.model}: marks`)
    assert.equal(chart.split('<rect class="hit"').length - 1, h.points.length, `${x.id} ${h.model}: hit areas`)
    const tableView = chart.slice(chart.indexOf('<details class="table-view">'))
    assert.ok(tableView.length > 30, `${x.id} ${h.model}: table view`)
    assert.equal(tableView.split('<tr>').length - 2, h.points.length, `${x.id} ${h.model}: rows`)
    for (const p of h.points) assert.ok(tableView.includes(`<code>${p.run_id}</code>`), p.run_id)
    // The pooled range is drawn when the cell has one.
    const w = x.cells.find(c => c.model === h.model).windows[h.window_id]
    if (w.pp_per_suite || w.pp_per_suite_max) assert.match(chart, /<rect class="band"/, `${x.id} ${h.model}: band`)
  })
  // The change of rate is marked in words, not by a color alone.
  const std = seriesOf(summary, 'b-standard')
  assert.match(seriesBlock(index, 'history', std.id), /<line class="ref"[^>]*\/>\s*<text class="ref-label"[^>]*>rate change<\/text>/)
  // The key names every kind of mark.
  assert.equal(history.split('<svg class="history key-glyph"').length - 1, 8)
  for (const words of ['a run in the pooled figure', 'a run that is not in the pooled figure', 'a wide range', 'an upper bound only', 'a run with no estimate', 'the pooled range', 'the range before a change', 'a rate change or a possible change, named in the chart']) assert.ok(text(history).includes(words), words)
  // The tooltip text of a run sits in an attribute, as a list of strings.
  const tip = decode(history.match(/data-tip="([^"]*)"/)[1])
  const lines = JSON.parse(tip)
  assert.ok(Array.isArray(lines) && lines.length === 3 && lines.every(l => typeof l === 'string'))
  assert.match(lines[0], /^\d{4}-\d\d-\d\d, /)
})

test('every run is listed with its status, its flags by label and a link to its file', async () => {
  const { summary, index, out } = await sample()
  const runs = section(index, 'runs')
  const rows = runs.split('<tr>').slice(2)
  assert.equal(rows.length, summary.runs.length)
  summary.runs.forEach((r, i) => {
    const row = text(rows[i])
    assert.ok(row.startsWith(fmt.time(r.started_at)), `${r.run_id}: ${row.slice(0, 40)}`)
    assert.ok(existsSync(path.join(out, ...r.links.local.split('/'))), r.links.local)
    assert.ok(rows[i].includes(`href="${r.links.local}"`), r.links.local)
    assert.ok(row.includes(r.run_id), r.run_id)
    if (r.status_detail) assert.ok(row.includes(r.status_detail), r.run_id)
    for (const f of r.flags) {
      const info = flagInfo(f)
      assert.equal(info.known, true, f)
      assert.ok(row.includes(info.suffix ? `${info.label} (${info.suffix})` : info.label), `${r.run_id}: ${f}`)
      assert.ok(rows[i].includes(`href="#flag-${info.id}"`), f)
    }
    assert.ok(row.includes(` ${r.n_units} ${r.n_readings} JSON`), `${r.run_id}: ${row}`)
  })
  // Newest first.
  assert.deepEqual(summary.runs.map(r => r.started_at), summary.runs.map(r => r.started_at).sort().reverse())
  const words = text(runs)
  for (const w of ['Completed', 'Partial', 'Error', 'Skipped: the account was in use', 'Skipped: close to a limit', 'Skipped: login or billing check failed', 'desktop bracket', 'not pooled']) assert.ok(words.includes(w), w)
  // The statement of who wrote the harness, and the links of the first section.
  const docs = await Promise.all(['docs/METHODOLOGY.md', 'docs/AUDIT.md', 'README.md'].map(f => readFile(path.join(REPO, f), 'utf8')))
  const disclosure = findDisclosure(...docs)
  assert.notEqual(disclosure, DISCLOSURE_FALLBACK, 'the documents hold the statement')
  assert.equal(summary.disclosure, disclosure)
  assert.ok(text(index.slice(index.indexOf('<footer'))).includes(disclosure), 'the footer quotes it')
  const about = section(index, 'about')
  for (const href of ['methodology.html', 'audit.html', '#runs', 'data/summary.json', 'data/pricing.json', 'data/plans.json']) assert.ok(about.includes(`href="${href}"`), href)
})

// ---------------------------------------------------------------------------------------
// Text from data files cannot change the page

const HOSTILE = {
  status_detail: `"><img src=x onerror=alert(1)><script>alert(2)</script><!-- ' </textarea>`,
  notes: `</script><script>alert(3)</script> "onmouseover="alert(4) <svg onload=alert(5)> &lt;b&gt; &amp; {{main}}`,
  version: `1.0"><img src=x onerror=alert(6)>`,
  os: `"><b onx=1>os`,
  bench_version: `0.1"><script>alert(7)</script>`,
  scope: `g"><img src=x onerror=alert(8)><!--`,
  effort_effective: `high"><svg onload=alert(9)>`,
  cache_ttl: `</script><!--`,
  premium: `"><iframe src=javascript:alert(10)>`,
  plan_name: `Plan "><img src=x onerror=alert(11)>`,
  quote: `5x </script><script>alert(12)</script> "quoted" <!--`,
  url: `https://example.invalid/a"onmouseover="alert(13)"><script>alert(14)</script>?q=<b>#'x'`,
}

async function hostileData() {
  const { raw } = await sample()
  const dir = await tmp('hostile')
  const pricing = samplePricing()
  pricing.notes = HOSTILE.notes
  for (const m of pricing.models) {
    m.notes = HOSTILE.status_detail
    m.source_url = HOSTILE.url
  }
  const plans = samplePlans()
  plans.notes = HOSTILE.notes
  for (const p of plans.plans) {
    p.name = `${HOSTILE.plan_name} ${p.id.split('/')[1]}`
    p.notes = HOSTILE.status_detail
    p.source_url = HOSTILE.url
    for (const c of p.claims) {
      c.quote = HOSTILE.quote
      c.source_url = HOSTILE.url
      c.notes = HOSTILE.notes
    }
  }
  assert.deepEqual(validatePricing(pricing), [])
  assert.deepEqual(validatePlans(plans), [])
  await writeFile(path.join(dir, 'pricing.json'), JSON.stringify(pricing))
  await writeFile(path.join(dir, 'plans.json'), JSON.stringify(plans))
  // A folder name with markup in it, where the file system allows one.
  const folder = process.platform === 'win32' ? 'plain' : `a"><img src=x onerror=alert(15)>&amp;`
  await mkdir(path.join(dir, 'results', folder), { recursive: true })
  for (const r0 of raw) {
    const r = plain(r0)
    r.status_detail = HOSTILE.status_detail
    r.notes = HOSTILE.notes
    r.harness.version = HOSTILE.version
    r.harness.os = HOSTILE.os
    r.harness.bench_version = HOSTILE.bench_version
    for (const e of r.events) {
      if (e.type === 'meter') {
        e.note = HOSTILE.status_detail
        for (const w of e.windows) w.scope = HOSTILE.scope
      } else {
        e.effort_effective = HOSTILE.effort_effective
        e.error = HOSTILE.status_detail
        e.cache_ttl = HOSTILE.cache_ttl
        e.premium = HOSTILE.premium
      }
    }
    // The validator lets every one of these strings through.
    assert.deepEqual(validateResult(r), [], r.run_id)
    await writeFile(path.join(dir, 'results', folder, `${r.run_id}.json`), JSON.stringify(r))
  }
  return { dir, folder, n: raw.length }
}

test('hostile text in every free-text field of the data files stays text on the page', async () => {
  const { dir, folder, n } = await hostileData()
  const out = path.join(await tmp('hostile-out'), '_site')
  const built = await buildSite({ data: dir, out, repo: 'owner/name', strict: true, docs: path.join(dir, 'no-docs') })
  assert.equal(built.summary.n_results, n)
  assert.equal(built.summary.sample, false)
  const index = await readFile(path.join(out, 'index.html'), 'utf8')
  for (const f of PAGES) {
    const html = await readFile(path.join(out, f), 'utf8')
    // Only the tags and attributes that the build writes: nothing broke out of its place.
    const { tags } = checkMarkup(html, f)
    for (const name of ['img', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'style', 'base']) assert.ok(!tags.some(t => t.name === name), `${f}: <${name}>`)
    assert.equal(html.split('<script').length - 1, 1, `${f}: one script tag`)
    assert.ok(!html.includes('<!--'), `${f}: comment`)
    // The hostile text sits in the text of the page, in a label, in a tooltip or in a
    // link that is encoded. It is in no other attribute.
    for (const t of tags) {
      for (const [k, v] of Object.entries(t.attrs)) {
        if (/alert\(|onerror|onload|onmouseover/.test(v)) assert.ok(['aria-label', 'data-tip', 'data-label', 'href'].includes(k), `${f}: hostile text in ${k} of <${t.name}>`)
        if (k === 'href' || k === 'src') assert.doesNotMatch(v, /^\s*(javascript|data|vbscript):/i, `${f}: ${k}`)
      }
    }
    // Links: the site itself, the repository, and the source link in its encoded form.
    const hrefs = checkLinks(tags, f, { allowHosts: ['github.com', 'example.invalid'] })
    if (f === 'index.html') {
      const source = safeUrl(HOSTILE.url)
      assert.doesNotMatch(source, /["'<>\s`]/)
      assert.ok(hrefs.includes(source), 'the source link')
      assert.ok(hrefs.some(h => h.startsWith('https://github.com/owner/name/blob/HEAD/data/results/')), 'links to the repository')
      for (const h of hrefs.filter(x => x.includes('/data/results/') || x.startsWith('data/results/'))) assert.match(h, /data\/results\/[A-Za-z0-9%_.~!*'()-]+\/[A-Za-z0-9_.-]+\.json$/, h)
    }
  }
  // The text is on the page, escaped.
  assert.ok(index.includes(esc(HOSTILE.status_detail)), 'status detail')
  assert.ok(index.includes(esc(HOSTILE.notes)), 'notes')
  assert.ok(index.includes(esc(HOSTILE.version)), 'harness version')
  assert.ok(index.includes(esc(HOSTILE.os)), 'os')
  assert.ok(index.includes(esc(HOSTILE.bench_version)), 'bench version')
  assert.ok(index.includes(esc(HOSTILE.scope)), 'window scope')
  assert.ok(index.includes(esc(HOSTILE.plan_name)), 'plan name')
  assert.ok(index.includes(esc(HOSTILE.quote)), 'claim quote')
  // The folder name is on the page only as a part of a link, in its encoded form.
  assert.ok(index.includes(`href="data/results/${encodeURIComponent(folder)}/`), 'folder name')
  assert.ok(!index.includes(folder), 'folder name as it is')
  for (let k = 1; k <= 15; k++) assert.ok(!index.includes(`<script>alert(${k})`), `alert(${k})`)
  // The template is filled once: text from a file cannot name a slot of the template.
  assert.equal(index.split('<main id="main">').length - 1, 1)
  // The tooltip data of the charts is an attribute that holds JSON, and it still parses.
  const tips = [...index.matchAll(/data-tip="([^"]*)"/g)].map(m => JSON.parse(decode(m[1])))
  assert.ok(tips.length > 10)
  assert.ok(tips.some(t => t.some(line => line.includes(HOSTILE.scope))))
  // The raw files are copied as they are, and the summary is valid JSON.
  const summary = JSON.parse(await readFile(path.join(out, 'data', 'summary.json'), 'utf8'))
  assert.equal(summary.runs[0].status_detail, HOSTILE.status_detail)
  assert.ok(existsSync(path.join(out, 'data', 'results', folder, `${summary.runs[0].run_id}.json`)))
  assert.equal(safeUrl('javascript:alert(1)'), null)
  assert.equal(safeUrl('http://example.invalid/'), null)
  assert.equal(safeUrl('https://user:pw@example.invalid/'), null)
  assert.equal(esc(`<a href="x" onclick='y'>&`), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;')
})

test('an invalid result file is skipped and listed, and --strict fails the build', async () => {
  const { dataDir, gen } = await sample()
  const copy = await tmp('bad')
  await copyFile(path.join(dataDir, 'pricing.json'), path.join(copy, 'pricing.json'))
  await copyFile(path.join(dataDir, 'plans.json'), path.join(copy, 'plans.json'))
  await mkdir(path.join(copy, 'results', 'x'), { recursive: true })
  const good = JSON.parse(await readFile(gen.files[0], 'utf8'))
  await writeFile(path.join(copy, 'results', 'x', 'good.json'), JSON.stringify(good))
  await writeFile(path.join(copy, 'results', 'x', 'broken.json'), '{ not json')
  await writeFile(path.join(copy, 'results', 'x', 'private.json'), JSON.stringify({ ...good, run_id: 'abcdef-2', notes: 'mail me at someone@example.com' }))
  await writeFile(path.join(copy, 'results', 'x', 'again.json'), JSON.stringify(good))
  await writeFile(path.join(copy, 'results', 'x', 'markup.json'), JSON.stringify({ ...good, run_id: 'abcdef-3', '<img src=x onerror=alert(1)>': 1 }))
  const out = path.join(await tmp('bad-out'), '_site')
  const r = await buildSite({ data: copy, out })
  assert.equal(r.summary.n_results, 1)
  assert.deepEqual(r.invalid.map(f => f.file).sort(), ['x/broken.json', 'x/good.json', 'x/markup.json', 'x/private.json'])
  const index = await readFile(path.join(out, 'index.html'), 'utf8')
  const runs = text(section(index, 'runs'))
  assert.match(runs, /Files that failed validation/)
  assert.match(runs, /x\/broken\.json not valid JSON/)
  assert.match(runs, /x\/good\.json run_id .* is already used by x\/again\.json/)
  assert.match(runs, /x\/private\.json private data check, \$\.notes: looks like an e-mail address/)
  // The problem text quotes a key of the file. It is text on the page.
  assert.ok(index.includes('unknown key &quot;&lt;img src=x onerror=alert(1)&gt;&quot;'))
  checkMarkup(index, 'index.html')
  assert.match(text(section(index, 'about')), /Result files 1, and 4 that failed validation/)
  // A file that fails is not copied to the site.
  for (const f of ['private.json', 'broken.json', 'markup.json']) assert.ok(!existsSync(path.join(out, 'data', 'results', 'x', f)), f)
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
  // A link target with a quote in it cannot leave its attribute.
  assert.doesNotMatch(renderMarkdown('[x](https://example.org/"onclick="y)'), /"onclick=/)
})

test('the statement of who wrote the benchmark program is quoted from the documents', () => {
  assert.equal(findDisclosure(null, 'Intro.\nThe benchmark program was written with a model of one vendor. More.'), 'The benchmark program was written with a model of one vendor.')
  assert.equal(findDisclosure('No such sentence.', 'Text. A model of one vendor wrote the benchmark program for the owner. More.'), 'A model of one vendor wrote the benchmark program for the owner.')
  // The word harness means the program of a vendor on the site, so a sentence with it is
  // not taken.
  assert.equal(findDisclosure('The harness was written with a model of one vendor.'), DISCLOSURE_FALLBACK)
  assert.equal(findDisclosure(null, 'nothing'), DISCLOSURE_FALLBACK)
})

test('numbers, ranges and dates have one format', () => {
  assert.equal(fmt.pct(0.74512), '0.745%')
  assert.equal(fmt.pct(12.345), '12.3%')
  assert.equal(fmt.num(1724.4), '1,724')
  assert.equal(fmt.num(86.24), '86.2')
  assert.equal(fmt.ratio(4.628), '4.63x')
  assert.equal(fmt.usd(0.2724), '$0.272')
  assert.equal(fmt.usd(1.335), fmt.usd(1.335).match(/^\$1\.3\d$/)[0])
  assert.equal(fmt.usd(3606.6), '$3,607')
  assert.equal(fmt.price(20), '$20')
  assert.equal(fmt.price(12.5), '$12.50')
  assert.equal(fmt.claim(5), '5x')
  assert.equal(fmt.claim(1.25), '1.25x')
  assert.equal(fmt.date('2026-12-14T02:00:00Z'), '2026-12-14')
  assert.equal(fmt.time('2026-12-14T02:00:00Z'), '2026-12-14 02:00 UTC')
  assert.equal(fmt.usd(null), null)
  assert.equal(fmt.pct(NaN), null)
  // A figure always comes with its range.
  assert.equal(fmtRange({ lo: 1.98, median: 2.31, hi: 2.7 }, fmt.pct), '2.31% (1.98% to 2.70%)')
  assert.equal(fmtRange({ lo: 1.2, median: 2, hi: 4.9 }, fmt.pct), '1.20% to 4.90%')
  assert.equal(fmtRange({ lo: 1.2, median: 2, hi: 4.9 }, fmt.pct, { wide: false }), '2.00% (1.20% to 4.90%)')
  assert.equal(fmtRange({ lo: 12, median: null, hi: null }, fmt.num), 'at least 12.0')
  assert.equal(fmtRange({ lo: null, median: null, hi: 3 }, fmt.pct), 'at most 3.00%')
  assert.equal(fmtRange({ lo: null, median: null, hi: null }, fmt.usd), null)
  assert.equal(fmtRange(null, fmt.usd), null)
})

test('pooled caution flags, weight_sensitivity_unfit, and top-of-page disclosure are surfaced', async () => {
  const { summary } = await sample()
  const template = await readFile(path.join(REPO, 'site', 'template.html'), 'utf8')
  const copy = plain(summary)
  const x = seriesOf(copy, 'a-basic')
  const c = cellOf(x, 'a-large')
  const w = mainOf(c)
  c.weight_sensitivity_unfit = true
  // Tag one pooled run of a-large with user_rules_present (caution).
  const pooledRun = copy.runs.find(r => r.run_id === w.run_ids[0])
  pooledRun.flags = [...new Set([...pooledRun.flags, 'user_rules_present'])]
  const html = renderIndex(copy, template)
  // Disclosure appears near the top in About, not only in the footer.
  assert.ok(text(section(html, 'about')).includes(copy.disclosure), 'disclosure in About section')
  const row = rowOf(seriesBlock(html, 'usage', x.id), 'a-large')
  assert.match(row, /Token weights do not all fit/)
  assert.match(row, /User instruction files present/)
  checkMarkup(html, 'index.html')
})
