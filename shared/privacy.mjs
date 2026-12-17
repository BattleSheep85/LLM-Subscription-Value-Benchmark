// Private data patterns. One list, used in two places:
//
//   scrub(text)        removes every match from free text before it is stored (bench side).
//   findPrivate(text)  reports every match in a text (the result validator).
//
// Both are built from PRIVATE_PATTERNS below, so they cannot drift apart. Whatever the
// validator reports, scrub removes. Text that went through scrub never fails the validator.
//
// Limits, stated plainly. A pattern is not a proof. A program can print a user name in a
// form that no pattern here knows, for example a bare name with no path around it. The list
// covers the forms that were seen in review or that are likely in error text: e-mail
// addresses, home folders, credentials and long ids.
//
// This file imports nothing, so the validator, the site build and the bench can all use it.

// One part of a home path after the folder that holds the homes. A profile name can hold
// spaces ("First Last"), so a space does not end it. The name ends at the next path
// separator, quote or bracket, at a few punctuation marks, or at the end of the line. Text
// after a path that has no such end mark is removed with it: the scrub loses some words
// and never leaves half a name.
const NAME = '[^\\\\/"\'`<>|:*?,;()\\[\\]{}\\r\\n]+'

// A prefix that starts a credential must not sit inside a longer word or id
// ("plan-sk-example-one" is not a key).
const START = '(?<![A-Za-z0-9_-])'

/**
 * @typedef {object} PrivatePattern
 * @property {string} id
 * @property {'email'|'home'|'credential'|'id'} kind
 * @property {string} why    what the validator says
 * @property {string} mask   what scrub writes in its place
 * @property {RegExp} re     global, so that scrub replaces every match
 */

/** @type {readonly PrivatePattern[]} */
export const PRIVATE_PATTERNS = Object.freeze([
  {
    id: 'email',
    kind: 'email',
    why: 'looks like an e-mail address',
    mask: '<email>',
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
  },
  {
    // C:\Users\name, C:\\Users\\name (escaped in JSON or in debug output), C:/Users/name,
    // \Users\name without a drive letter, and \home\name (a share of another system).
    id: 'windows_home',
    kind: 'home',
    why: 'looks like a Windows home path',
    mask: '<home>',
    re: new RegExp(`(?:[A-Za-z]:[\\\\/]+|(?<!\\\\)\\\\+)(?:Users|home)[\\\\/]+${NAME}`, 'gi'),
  },
  {
    // /home/name and /Users/name, also below another folder (/mnt/c/Users/name).
    id: 'posix_home',
    kind: 'home',
    why: 'looks like a home directory path',
    mask: '<home>',
    re: new RegExp(`(?<!/)/+(?:home|Users)/+${NAME}`, 'gi'),
  },
  {
    // The home of the administrator account. "/rootfs" and "/var/root" are other things.
    id: 'root_home',
    kind: 'home',
    why: 'looks like a home directory path',
    mask: '<home>',
    re: /(?<![A-Za-z0-9_.-])\/root(?![A-Za-z0-9_.-])/g,
  },
  {
    // Three base64url parts joined by dots. Checked before the other credentials, because
    // a token of this shape can follow the word "Bearer".
    id: 'jwt',
    kind: 'credential',
    why: 'looks like a JWT',
    mask: '<secret>',
    re: new RegExp(`${START}eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_.-]+`, 'g'),
  },
  {
    // Key and token shapes of common services: API keys that start with "sk-", source
    // hosting tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_), OAuth access tokens
    // (ya29.) and refresh tokens (1//0), browser API keys (AIza), cloud access key ids
    // (AKIA, ASIA), chat workspace tokens (xoxb- and its relatives), and anything after
    // the word "Bearer".
    id: 'credential',
    kind: 'credential',
    why: 'looks like a credential',
    mask: '<secret>',
    re: new RegExp(
      `${START}(?:` +
        [
          'sk-[A-Za-z0-9_-]{8,}',
          'gh[pousr]_[A-Za-z0-9]{4,}',
          'github_pat_[A-Za-z0-9_]{4,}',
          'ya29\\.[A-Za-z0-9_.-]{4,}',
          '1//0[A-Za-z0-9_-]{8,}',
          'AIza[0-9A-Za-z_-]{20,}',
          '(?:AKIA|ASIA)[0-9A-Z]{16}',
          'xox[abeprs]-[A-Za-z0-9-]{8,}',
          '[Bb]earer\\s+[A-Za-z0-9._~+/=-]{16,}',
        ].join('|') +
        ')',
      'g',
    ),
  },
  {
    // Session, account and organization ids are often UUIDs.
    id: 'uuid',
    kind: 'id',
    why: 'looks like an account or session id',
    mask: '<id>',
    re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  },
  {
    // Organization ids of the form org-<letters and digits>. A digit or a capital letter
    // must be in it, so that a plain word ("org-administrators") is left alone.
    id: 'org_id',
    kind: 'id',
    why: 'looks like an account or session id',
    mask: '<id>',
    re: new RegExp(`${START}org-(?=[a-z]*[0-9A-Z])[A-Za-z0-9]{12,}`, 'g'),
  },
])

function matches(p, text) {
  p.re.lastIndex = 0
  const hit = p.re.test(text)
  p.re.lastIndex = 0
  return hit
}

/**
 * Reasons why a text looks like private data. Empty when no pattern matches.
 *
 * @param {string} text
 * @param {{skipKinds?: string[]}} [opts]  pattern kinds to leave out. The validator leaves
 *        out "id" for the few fields whose value the owner of the account chooses.
 * @returns {string[]}
 */
export function findPrivate(text, { skipKinds = [] } = {}) {
  const s = String(text)
  const out = []
  for (const p of PRIVATE_PATTERNS) {
    if (skipKinds.includes(p.kind)) continue
    if (matches(p, s) && !out.includes(p.why)) out.push(p.why)
  }
  return out
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A home folder of this machine as a pattern: every separator matches any run of "\" or
// "/", and letter case is ignored. Returns null for a path that names no folder ("/",
// "C:\") or is too short to be safe to replace everywhere.
function homeLiteral(home) {
  const h = String(home ?? '')
  const rooted = /^[\\/]/.test(h)
  const parts = h.split(/[\\/]+/).filter(Boolean)
  const folders = rooted ? parts.length : parts.length - 1 // "C:" is a drive, not a folder
  if (folders < 1 || parts.join('').length < 3) return null
  const lead = rooted ? '[\\\\/]+' : ''
  return new RegExp(`${lead}${parts.map(escapeRe).join('[\\\\/]+')}(?![A-Za-z0-9_.-])`, 'gi')
}

/**
 * Remove private data from free text.
 *
 * @param {string} text
 * @param {{homes?: string[]}} [opts]  home folders of this machine. They are removed first
 *        and as a whole, so a home outside the usual places ("/home/corp/name",
 *        "D:\Profiles\name") leaves no name behind. Only the bench passes them.
 * @returns {string}  text for which findPrivate() returns nothing
 */
export function scrub(text, { homes = [] } = {}) {
  let s = String(text)
  for (const h of homes) {
    const re = homeLiteral(h)
    if (re) s = s.replace(re, '<home>')
  }
  // A mask can in theory join its neighbours into a new match. So repeat until nothing
  // changes, and give up on the text when it does not settle.
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    for (const p of PRIVATE_PATTERNS) {
      p.re.lastIndex = 0
      const next = s.replace(p.re, p.mask)
      if (next !== s) {
        changed = true
        s = next
      }
    }
    if (!changed) return s
  }
  return findPrivate(s).length ? '<scrubbed>' : s
}
