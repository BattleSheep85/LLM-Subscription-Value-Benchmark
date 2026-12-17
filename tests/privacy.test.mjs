// Private data patterns: one list for the scrub and for the validator.
//
// Every sample below is made up. The checks that matter:
//   - each form that the review found is removed by scrub and reported by findPrivate,
//   - for any text, findPrivate(scrub(text)) is empty (the two cannot drift apart),
//   - ordinary text stays as it is.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRIVATE_PATTERNS, findPrivate, scrub } from '../shared/privacy.mjs'
import { scrub as benchScrub } from '../bench/adapters/common.mjs'
import { findPrivateData } from '../shared/schema.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// [text, a part that must be gone after the scrub]
const PRIVATE = [
  // e-mail
  ['login as jane.doe@example.com failed', 'jane.doe'],
  ['user a_b+tag@mail.example.co.uk', 'a_b+tag'],
  // Windows homes: single, doubled, forward slashes, a space in the profile name, no drive
  ['ENOENT C:\\Users\\jane\\AppData\\x.json', 'jane'],
  ['ENOENT C:\\\\Users\\\\jane\\\\AppData', 'jane'],
  ['open C:/Users/jane/AppData/x', 'jane'],
  ['open "C:\\Users\\Jane Doe\\AppData\\x"', 'Doe'],
  ['open C:\\Users\\Jane Doe\\AppData\\x', 'Doe'],
  ['open d:\\users\\jane', 'jane'],
  ['at \\Users\\jane\\x', 'jane'],
  ['share \\\\host\\home\\jane\\x', 'jane'],
  // POSIX homes
  ['cannot read /home/jane/.config/tool/auth.json', 'jane'],
  ['cannot read /Users/jane/Library/x', 'jane'],
  ['cannot read /Users/Jane Doe/Library/x', 'Doe'],
  ['cannot read /mnt/c/Users/jane/x', 'jane'],
  ['cannot read //home//jane/x', 'jane'],
  ['config at /root/.config/tool', '/root'],
  ['cwd is /root', '/root'],
  // credentials
  ['key sk-abcdefgh12345678 was refused', 'abcdefgh12345678'],
  ['token ghp_abcd1234efgh5678', 'abcd1234efgh5678'],
  ['token ghs_abcd1234efgh5678', 'abcd1234efgh5678'],
  ['token ghu_abcd1234efgh5678', 'abcd1234efgh5678'],
  ['token ghr_abcd1234efgh5678', 'abcd1234efgh5678'],
  ['token gho_abcd1234efgh5678', 'abcd1234efgh5678'],
  ['token github_pat_11ABCDEFG0abcdefgh', '11ABCDEFG0abcdefgh'],
  ['access ya29.a0AbCdEfGhIjKl', 'a0AbCdEfGhIjKl'],
  ['refresh 1//0abcdefghIJKLMNOP-qr', 'abcdefghIJKLMNOP'],
  ['browser key AIzaSyA1234567890abcdefghijklmnopqrstu', 'SyA1234567890'],
  ['cloud key AKIAIOSFODNN7EXAMPLE', 'IOSFODNN7EXAMPLE'],
  ['cloud key ASIAIOSFODNN7EXAMPLE', 'IOSFODNN7EXAMPLE'],
  ['chat token xoxb-1234567890-abcdefghij', '1234567890-abcdefghij'],
  ['chat token xoxp-1234567890-abcdefghij', '1234567890-abcdefghij'],
  ['header Authorization: Bearer abcdefghijklmnop1234', 'abcdefghijklmnop1234'],
  ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', 'eyJzdWIiOiJ4In0'],
  // ids
  ['session 123e4567-e89b-12d3-a456-426614174000 ended', '123e4567'],
  ['session 123E4567-E89B-12D3-A456-426614174000 ended', '123E4567'],
  ['organization org-AbCdEfGhIjKlMnOpQrStUvWx', 'AbCdEfGhIjKlMnOp'],
  ['organization org-abcdefghijkl7mnop', 'abcdefghijkl7'],
]

// Text that is not private. It must pass both functions unchanged.
const PLAIN = [
  'the meter moved 2 points in 14 minutes',
  'model m-one at effort high, plan vendor/plan-a',
  'sk-short',
  'plan-sk-enterprise-1 is a label',
  'task-based budget, org-chart, reorg-plan, org-administrators, org-internationalization',
  'mounted /rootfs and /var/root on the device',
  'exit code 1 (ENOENT), 3 of 5 tasks passed',
  'window weekly:all shows 85% used',
  '2026-01-05T03:17:00Z',
  'version 1.2.3+abcdef012345',
  'package @scope/name not found',
]

test('each private form is reported by findPrivate and removed by scrub', () => {
  for (const [text, gone] of PRIVATE) {
    assert.notDeepEqual(findPrivate(text), [], `not reported: ${text}`)
    const clean = scrub(text)
    assert.ok(!clean.includes(gone), `not removed: ${text} -> ${clean}`)
    assert.deepEqual(findPrivate(clean), [], `scrubbed text still reported: ${text} -> ${clean}`)
  }
})

test('ordinary text passes both functions unchanged', () => {
  for (const text of PLAIN) {
    assert.deepEqual(findPrivate(text), [], text)
    assert.equal(scrub(text), text)
  }
})

test('the scrub and the validator cannot drift: scrubbed text never fails the check', () => {
  // Every pair of samples joined in several ways, plus the samples inside JSON text (which
  // doubles the backslashes) and inside quotes.
  const joins = [' ', '\n', ': ', '"', "'", ' at ', '/', '\\', '']
  const texts = PRIVATE.map(p => p[0])
  let n = 0
  for (const a of texts) {
    for (const b of texts) {
      for (const j of joins) {
        const t = `${a}${j}${b}`
        assert.deepEqual(findPrivate(scrub(t)), [], t)
        n++
      }
    }
    for (const t of [JSON.stringify({ message: a }), JSON.stringify(JSON.stringify(a)), `'${a}'`, `(${a})`, a.toUpperCase(), a.toLowerCase()]) {
      assert.deepEqual(findPrivate(scrub(t)), [], t)
      n++
    }
  }
  assert.ok(n > 10000)
})

test('scrub of scrubbed text changes nothing', () => {
  for (const [text] of PRIVATE) {
    const once = scrub(text)
    assert.equal(scrub(once), once)
  }
})

test('the masks say what was removed', () => {
  assert.equal(scrub('mail jane@example.com now'), 'mail <email> now')
  assert.equal(scrub('open /home/jane/x.txt'), 'open <home>/x.txt')
  assert.equal(scrub('open C:\\Users\\jane\\x.txt'), 'open <home>\\x.txt')
  assert.equal(scrub('key sk-abcdefgh12345678.'), 'key <secret>.')
  assert.equal(scrub('id 123e4567-e89b-12d3-a456-426614174000.'), 'id <id>.')
})

test('scrub removes a home folder of this machine that sits outside the usual places', () => {
  // A home below another folder: the general pattern alone would leave the name behind.
  const corp = scrub('cannot read /data/homes/jane.doe/.tool/auth.json', { homes: ['/data/homes/jane.doe'] })
  assert.equal(corp, 'cannot read <home>/.tool/auth.json')
  const win = scrub('open D:\\Profiles\\Jane Doe\\x and d:/profiles/jane doe/y and D:\\\\Profiles\\\\Jane Doe\\\\z', { homes: ['D:\\Profiles\\Jane Doe'] })
  assert.ok(!/jane/i.test(win), win)
  // A longer folder name that starts with the home is another folder.
  assert.equal(scrub('/data/homes/jane.doe2/x', { homes: ['/data/homes/jane.doe'] }), '/data/homes/jane.doe2/x')
  // A home that names no folder is not used as a pattern.
  assert.equal(scrub('a / b and C:\\ too', { homes: ['/', 'C:\\', ''] }), 'a / b and C:\\ too')
})

test('findPrivate can leave out one kind, and only that kind', () => {
  const uuid = '123e4567-e89b-12d3-a456-426614174000'
  assert.deepEqual(findPrivate(uuid, { skipKinds: ['id'] }), [])
  assert.notDeepEqual(findPrivate(`${uuid} jane@example.com`, { skipKinds: ['id'] }), [])
  assert.notDeepEqual(findPrivate(uuid), [])
})

test('every pattern is global, has a mask that no pattern matches, and a known kind', () => {
  for (const p of PRIVATE_PATTERNS) {
    assert.ok(p.re.global, p.id)
    assert.ok(['email', 'home', 'credential', 'id'].includes(p.kind), p.id)
    assert.deepEqual(findPrivate(p.mask), [], p.id)
    assert.ok(typeof p.why === 'string' && p.why.length > 5, p.id)
  }
})

test('a long text with many near matches is handled in linear time', () => {
  const long = `${'/home/'.repeat(20000)} ${'a@'.repeat(20000)} ${'\\\\'.repeat(20000)} ${'sk-'.repeat(20000)} ${'1-'.repeat(40000)} org-${'a'.repeat(60000)} ${'org-'.repeat(20000)}`
  const t0 = Date.now()
  const out = scrub(long)
  findPrivate(long)
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`)
  assert.deepEqual(findPrivate(out), [])
})

test('the bench scrub and the result validator use the shared list', async () => {
  // The bench scrub also removes the home folder of the user who runs it.
  for (const [text, gone] of PRIVATE) {
    const clean = benchScrub(text)
    assert.ok(!clean.includes(gone), `${text} -> ${clean}`)
    assert.deepEqual(findPrivateData({ status_detail: clean }), [], `${text} -> ${clean}`)
    assert.notDeepEqual(findPrivateData({ status_detail: text }), [], text)
  }
  // No second pattern list is left in the two users of the module.
  const common = await readFile(path.join(ROOT, 'bench', 'adapters', 'common.mjs'), 'utf8')
  const schema = await readFile(path.join(ROOT, 'shared', 'schema.mjs'), 'utf8')
  assert.match(common, /from '\.\.\/\.\.\/shared\/privacy\.mjs'/)
  assert.match(schema, /from '\.\/privacy\.mjs'/)
  assert.ok(!/PRIVATE_PATTERNS\s*=/.test(schema), 'shared/schema.mjs must not keep its own pattern list')
  // shared/ must not depend on bench/.
  const privacy = await readFile(path.join(ROOT, 'shared', 'privacy.mjs'), 'utf8')
  assert.ok(!/^\s*import\s/m.test(privacy), 'shared/privacy.mjs imports nothing')
})
