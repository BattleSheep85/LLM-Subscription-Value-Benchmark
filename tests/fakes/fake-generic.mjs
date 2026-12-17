#!/usr/bin/env node
// A stand-in for a vendor's command-line program, for tests of the command adapter.
// It sends nothing anywhere. Behaviour is chosen by the first argument and by
// environment variables:
//
//   version                  prints FAKE_VERSION_TEXT (default "fakecli version 2.4.1")
//   print                    prints FAKE_OUT as is (meter and billing outputs)
//   run [args...]            reads the prompt from stdin, or from the file after
//                            --prompt-file, and prints a JSON or JSON-lines report
//   counter                  prints {"used": <units run so far>, "limit": 1000} from the
//                            state file, for runner tests
//   series                   prints the next entry of FAKE_SERIES (entries split by "|"),
//                            one per call, and repeats the last one. The position is
//                            kept in the state file.
//
//   FAKE_EXIT                exit code (default 0)
//   FAKE_STDERR              text written to stderr
//   FAKE_RECORD              file that receives one JSON line per call: argv, prompt, cwd
//   FAKE_USAGE               JSON object printed as "usage" by `run`
//   FAKE_FORMAT              "json" (default) or "jsonl" for `run`
//   FAKE_MODEL               model reported by `run` (default: the --model argument)
//   FAKE_IS_ERROR            "1" makes `run` report is_error true
//   FAKE_STATE               state file shared between calls (`run` adds 1 to "units")

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const [mode, ...rest] = process.argv.slice(2)
const env = process.env
const exitCode = Number(env.FAKE_EXIT || 0)

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function argAfter(flag) {
  const i = rest.indexOf(flag)
  return i >= 0 ? rest[i + 1] : null
}

function record(extra) {
  if (!env.FAKE_RECORD) return
  appendFileSync(env.FAKE_RECORD, `${JSON.stringify({ mode, argv: rest, cwd: process.cwd(), ...extra })}\n`)
}

function loadState() {
  try {
    return JSON.parse(readFileSync(env.FAKE_STATE, 'utf8'))
  } catch {
    return { units: 0 }
  }
}

if (env.FAKE_STDERR) process.stderr.write(`${env.FAKE_STDERR}\n`)

if (mode === 'version') {
  record({})
  process.stdout.write(`${env.FAKE_VERSION_TEXT ?? 'fakecli version 2.4.1'}\n`)
} else if (mode === 'print') {
  record({})
  process.stdout.write(env.FAKE_OUT ?? '')
} else if (mode === 'counter') {
  const s = loadState()
  record({})
  process.stdout.write(`${JSON.stringify({ used: s.units * 7, limit: 1000, reset: 1_900_000_000 })}\n`)
} else if (mode === 'series') {
  const s = loadState()
  const entries = (env.FAKE_SERIES ?? '').split('|')
  const at = s.reads ?? 0
  record({})
  process.stdout.write(`${entries[Math.min(at, entries.length - 1)]}\n`)
  writeFileSync(env.FAKE_STATE, JSON.stringify({ ...s, reads: at + 1 }))
} else if (mode === 'run') {
  const file = argAfter('--prompt-file')
  const prompt = file ? readFileSync(file, 'utf8') : readStdin()
  record({ prompt, prompt_file: file })
  if (env.FAKE_STATE) {
    const s = loadState()
    s.units++
    writeFileSync(env.FAKE_STATE, JSON.stringify(s))
  }
  const model = env.FAKE_MODEL ?? argAfter('--model') ?? 'fake-model'
  const usage = env.FAKE_USAGE ? JSON.parse(env.FAKE_USAGE) : { input_tokens: 1200, cached_tokens: 200, output_tokens: 300, reasoning_tokens: 100 }
  const isError = env.FAKE_IS_ERROR === '1'
  if (env.FAKE_FORMAT === 'jsonl') {
    process.stdout.write('starting\n')
    process.stdout.write(`${JSON.stringify({ type: 'turn', model, usage: { input_tokens: 600, output_tokens: 100 } })}\n`)
    process.stdout.write(`${JSON.stringify({ type: 'turn', model, usage: { input_tokens: 400, output_tokens: 50 } })}\n`)
    process.stdout.write(`${JSON.stringify({ type: 'result', is_error: isError, num_turns: 2 })}\n`)
  } else {
    process.stdout.write(`${JSON.stringify({ model, usage, is_error: isError, num_turns: 3, total_cost_usd: 0.0123, plan: 'pro' })}\n`)
  }
} else {
  process.stderr.write(`unknown mode ${mode}\n`)
  process.exit(64)
}
process.exitCode = exitCode
