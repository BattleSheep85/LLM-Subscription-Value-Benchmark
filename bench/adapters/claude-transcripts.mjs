// Token usage of Claude Code sessions, read from the local session transcripts.
//
// Used only for the desktop comparison: the desktop app's Code tab cannot be driven from a
// script, but it writes the same transcript files as the command line. The benchmark reads
// the transcripts of sessions that ran in its own work folder and nothing else.

import os from 'node:os'
import path from 'node:path'
import { readdir, stat, readFile } from 'node:fs/promises'
import { emptyUsage } from '../../shared/cost.mjs'

const norm = p => {
  const r = path.resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/** Sum usage over transcript lines. Each request appears on several lines with one message id. */
export function usageFromTranscript(lines) {
  const byId = new Map()
  for (const line of lines) {
    const m = line?.message
    if (line?.type !== 'assistant' || !m?.id || !m.usage || !m.model || m.model === '<synthetic>') continue
    const u = m.usage
    const prev = byId.get(m.id)
    // Later lines of one message carry the final output count: keep the largest.
    if (!prev || (u.output_tokens ?? 0) >= (prev.usage.output_tokens ?? 0)) byId.set(m.id, { model: m.model, usage: u })
  }
  const byModel = {}
  for (const { model, usage: u } of byId.values()) {
    const n = (byModel[model] ??= emptyUsage())
    const int = v => (Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0)
    const w5 = int(u.cache_creation?.ephemeral_5m_input_tokens)
    const w1 = int(u.cache_creation?.ephemeral_1h_input_tokens)
    const wAll = int(u.cache_creation_input_tokens)
    n.input += int(u.input_tokens)
    n.cache_read += int(u.cache_read_input_tokens)
    n.cache_write_1h += w1
    n.cache_write_5m += w5 + Math.max(0, wAll - w5 - w1)
    const outTok = int(u.output_tokens)
    n.output += outTok
    // Reasoning/thinking tokens are a subset of output_tokens in Claude API usage; record
    // them in `reasoning` (clamped to output) without adding them to `output` again.
    const thinkRaw = u.thinking_tokens ?? u.reasoning_tokens
    if (Number.isFinite(thinkRaw)) n.reasoning = (n.reasoning ?? 0) + Math.min(int(thinkRaw), outTok)
    n.requests = (n.requests ?? 0) + 1
    const prompt = int(u.input_tokens) + int(u.cache_read_input_tokens) + wAll
    n.max_prompt_tokens = Math.max(n.max_prompt_tokens ?? 0, prompt)
  }
  return { byModel, requests: byId.size }
}

/**
 * Sessions that ran in `cwd` and wrote to their transcript at or after `sinceMs`.
 * @returns {Promise<{found: boolean, sessions: number, lastActivityMs: number|null, usage_by_model: object|null, requests: number}>}
 */
export async function sessionsInFolder(configDir, cwd, sinceMs) {
  const root = path.join(configDir || path.join(os.homedir(), '.claude'), 'projects')
  const want = norm(cwd)
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return { found: false, sessions: 0, lastActivityMs: null, usage_by_model: null, requests: 0 }
  }
  const lines = []
  let sessions = 0
  let last = null
  for (const p of projects) {
    if (!p.isDirectory()) continue
    let files
    try {
      files = await readdir(path.join(root, p.name))
    } catch {
      continue
    }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue
      const full = path.join(root, p.name, f)
      let st
      try {
        st = await stat(full)
      } catch {
        continue
      }
      if (st.mtimeMs < sinceMs || st.size > 200 * 1024 * 1024) continue
      const parsed = []
      let inFolder = false
      for (const raw of (await readFile(full, 'utf8')).split('\n')) {
        if (!raw.startsWith('{')) continue
        try {
          const o = JSON.parse(raw)
          if (typeof o.cwd === 'string' && norm(o.cwd) === want) inFolder = true
          parsed.push(o)
        } catch {
          /* a line still being written */
        }
      }
      if (!inFolder) continue
      sessions++
      last = Math.max(last ?? 0, st.mtimeMs)
      lines.push(...parsed)
    }
  }
  if (!sessions) return { found: false, sessions: 0, lastActivityMs: null, usage_by_model: null, requests: 0 }
  const { byModel, requests } = usageFromTranscript(lines)
  return { found: true, sessions, lastActivityMs: last, usage_by_model: byModel, requests }
}
