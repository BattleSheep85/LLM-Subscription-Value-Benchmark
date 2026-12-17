#!/usr/bin/env node
// A stand-in for the `claude` command line, for adapter tests. It never contacts a service.
//
// It reads a scenario from the JSON file named by FAKE_CLAUDE_STATE and appends one JSON
// line per call to the file named by FAKE_CLAUDE_LOG (arguments, stdin, chosen environment
// variables), so tests can check what the adapter passed.
//
// Event shapes follow a stream captured from Claude Code 2.1.351 with `-p --output-format
// stream-json --verbose`, and the SDK type definitions for `usage_report` and `get_usage`.
// All ids here are made up.

import { readFileSync, appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
const scenario = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_STATE, 'utf8'))
const WATCHED_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'MAX_THINKING_TOKENS', 'ENABLE_CLAUDEAI_MCP_SERVERS',
  'CLAUDE_CONFIG_DIR', 'KEEP_ME',
]

let counter = 0
const id = prefix => `${prefix}_fake${String(++counter).padStart(4, '0')}`
const out = o => process.stdout.write(`${JSON.stringify(o)}\n`)
const argAfter = flag => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}
const SESSION = 'fake-session'

function log(stdin) {
  if (!process.env.FAKE_CLAUDE_LOG) return
  const env = {}
  for (const k of WATCHED_ENV) if (k in process.env) env[k] = process.env[k]
  appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args, stdin, env, cwd: process.cwd() })}\n`)
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function init(model) {
  const e = {
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    session_id: SESSION,
    tools: [],
    mcp_servers: [],
    model,
    permissionMode: 'default',
    slash_commands: [],
    apiKeySource: scenario.apiKeySource ?? 'none',
    claude_code_version: scenario.version ?? '2.1.351',
    output_style: 'default',
  }
  if (scenario.omitApiKeySource) delete e.apiKeySource
  const effort = argAfter('--effort')
  if (effort && scenario.reportEffort !== false) e.effort = effort
  return e
}

function assistant(model, msgId, usage, text) {
  return {
    type: 'assistant',
    message: { model, id: msgId, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: null, usage },
    parent_tool_use_id: null,
    session_id: SESSION,
  }
}

function apiUsage({ input = 2, cacheRead = 0, w5 = 0, w1 = 0, output = 4 }) {
  return {
    input_tokens: input,
    cache_creation_input_tokens: w5 + w1,
    cache_read_input_tokens: cacheRead,
    cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 },
    output_tokens: output,
    service_tier: 'standard',
  }
}

function modelUsageEntry({ input = 0, cacheRead = 0, w5 = 0, w1 = 0, output = 0, thinking = 0, split = true }) {
  const u = {
    inputTokens: input,
    outputTokens: output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: w5 + w1 + (split === 'short' ? 100 : 0),
    webSearchRequests: 0,
    costUSD: 0.001,
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    thinkingTokens: thinking,
  }
  if (split) {
    u.cacheCreationEphemeral5mInputTokens = w5
    u.cacheCreationEphemeral1hInputTokens = w1
  }
  return u
}

function result(modelUsage, { isError = false, subtype = 'success', turns = 1 } = {}) {
  return {
    type: 'result',
    subtype,
    is_error: isError,
    duration_ms: 1200,
    num_turns: turns,
    result: isError ? 'Something failed' : 'OK',
    session_id: SESSION,
    total_cost_usd: 0.00057,
    usage: { input_tokens: 2, output_tokens: 4 },
    modelUsage,
    permission_denials: [],
  }
}

function rateLimitEvent() {
  if (!scenario.rateLimit) return
  out({ type: 'rate_limit_event', rate_limit_info: scenario.rateLimit, uuid: 'fake-uuid-rle', session_id: SESSION })
}

// --version
if (args[0] === '--version') {
  log('')
  if (scenario.versionFails) {
    process.stderr.write('fake failure\n')
    process.exit(2)
  }
  process.stdout.write(`${scenario.version ?? '2.1.351'} (Claude Code)\n`)
  process.exit(0)
}

// auth status
if (args[0] === 'auth' && args[1] === 'status') {
  log('')
  if (scenario.auth === 'not-json') process.stdout.write('Logged in.\n')
  else process.stdout.write(`${JSON.stringify(scenario.auth ?? { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })}\n`)
  process.exit(0)
}

const model = argAfter('--model') ?? 'claude-sonnet-5-5'

// Stream-json input: answer the get_usage control request.
if (args.includes('--input-format')) {
  let buf = ''
  const seen = []
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      seen.push(line)
      const req = JSON.parse(line)
      if (req.type === 'control_request' && req.request?.subtype === 'get_usage') {
        if (scenario.usageResponse === undefined) continue // no answer; the test closes stdin
        out({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response: scenario.usageResponse } })
      }
    }
  })
  process.stdin.on('end', () => {
    log(seen.join('\n'))
    process.exit(0)
  })
} else {
  const prompt = readStdin()
  log(prompt)
  if (prompt.trim() === '/usage') {
    out(init(model))
    const msg = assistant('<synthetic>', id('msg'), apiUsage({ input: 0, output: 0 }), 'Session cost and plan usage')
    if (scenario.usageReport) {
      if (scenario.usageReportOnMessage) msg.message.usage_report = scenario.usageReport
      else msg.usage_report = scenario.usageReport
    }
    out(msg)
    out(result({}))
    process.exit(0)
  }
  if (prompt === 'Reply with the single word OK.') {
    out(init(model))
    const u = apiUsage({ input: 2, cacheRead: 649, w1: 2830, output: 4 })
    out(assistant(model, id('msg'), u, 'OK'))
    rateLimitEvent()
    out(result({ [model]: modelUsageEntry({ input: 2, cacheRead: 649, w1: 2830, output: 4 }) }))
    process.exit(0)
  }
  // A workload unit: two model requests, the first one printed twice (two content blocks).
  out(init(model))
  const u = scenario.unit ?? {}
  const m1 = id('msg')
  const first = apiUsage({ input: 10, cacheRead: 5000, w5: 0, w1: 2000, output: 300 })
  out(assistant(model, m1, first, 'Looking at the code.'))
  out(assistant(model, m1, first, 'Reading src/inventory.mjs.'))
  out(assistant(model, id('msg'), apiUsage({ input: 20, cacheRead: 12000, w5: 100, w1: 400, output: 700 }), 'Done.'))
  if (u.subagentModel) out(assistant(u.subagentModel, id('msg'), apiUsage({ input: 5, output: 50 }), 'Sub-task done.'))
  rateLimitEvent()
  const mu = { [model]: modelUsageEntry({ input: 30, cacheRead: 17000, w5: 100, w1: 2400, output: 1000, thinking: u.thinking ?? 600, split: u.split ?? true }) }
  if (u.subagentModel) mu[u.subagentModel] = modelUsageEntry({ input: 5, output: 50 })
  out(result(mu, { isError: !!u.isError, subtype: u.isError ? 'error_during_execution' : 'success', turns: 3 }))
  if (u.stderr) process.stderr.write(u.stderr)
  process.exit(u.exitCode ?? 0)
}
