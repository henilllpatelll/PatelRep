// D3.8 CI-1 — an AWAITED operation deadline must be able to settle its operation when NO unrelated referenced handle remains. SIMULATED (fake Telegram, in-memory ledger, no network).
//
// ORIGINAL FAILURE (protected Linux CI, Node 22): eight suites were CANCELLED ("Promise resolution is still pending but the event loop has already resolved"). Four modules awaited a hung operation behind
// `const t = setTimeout(deadline); t.unref?.()`. An unreferenced timer does not keep the event loop alive and a Promise that never settles is not a handle either, so when the hang was the last work left the
// loop ended with the await still pending. Node 24's test runner happened to keep another handle alive, which hid the defect on the developer workstation. It is a source defect on EVERY Node major
// (shown here in a bare child process, no test runner): the regression below therefore runs each deadline in its OWN `node` process and fails if that process exits before the deadline settles.
//
// A Promise timeout does not cancel the operation behind it (the maintenance scenario shows the underlying job still outstanding): only the AWAIT is released.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url)); const V3 = path.resolve(HERE, '..'); const CHILD = path.join(HERE, 'd38-liveness-child.mjs')
const runChild = (scenario, timeoutMs = 90_000) => new Promise((resolve) => {
  let out = ''; let err = ''; let killed = false
  const c = spawn(process.execPath, [CHILD, scenario], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  const k = setTimeout(() => { killed = true; c.kill() }, timeoutMs)
  c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { err += d }); c.on('error', () => { clearTimeout(k); resolve({ code: null, out, err, killed, json: null }) })
  c.on('close', (code) => { clearTimeout(k); let json = null; try { json = JSON.parse(out.trim().split('\n').filter((l) => l.startsWith('{')).pop()) } catch { /* no result line */ } resolve({ code, out, err, killed, json }) })
})
const why = (r) => `exit=${r.code} killed=${r.killed}\nstdout: ${r.out.slice(-400)}\nstderr: ${r.err.slice(-600)}`
// while the deadline is pending, the ONLY referenced resources are timers (the deadline itself) and the child's own stdout pipe: no sockets, servers, child processes, file watchers
const onlyIncidental = (res) => Array.isArray(res) && res.length > 0 && res.every((x) => ['Timeout', 'PipeWrap', 'TTYWrap', 'FSReqCallback'].includes(x)) && res.includes('Timeout')

test('Maintenance: a hung job is released by its deadline (JOB.TIMEOUT) in a bare process with no other handle — and the underlying job is still outstanding (the timeout never claims to cancel it)', async () => {
  const r = await runChild('maintenance'); assert.equal(r.code, 0, `the awaited deadline never settled (process ended early)\n${why(r)}`)
  assert.equal(r.json.settled, true); assert.equal(r.json.ran, 1); assert.equal(r.json.code, 'JOB.TIMEOUT'); assert.equal(r.json.underlying_still_outstanding, 1, 'the hung job is tracked, not forgotten'); assert.ok(onlyIncidental(r.json.pending_resources), JSON.stringify(r.json.pending_resources))
})

test('Telegram delivery: a hung sendMessage is released by its deadline as an AMBIGUOUS outcome (never "not sent") in a bare process with no other handle', async () => {
  const r = await runChild('delivery'); assert.equal(r.code, 0, `the awaited deadline never settled (process ended early)\n${why(r)}`)
  assert.equal(r.json.settled, true); assert.equal(r.json.ambiguous, 1, 'a timed-out send is an unknown outcome'); assert.ok(onlyIncidental(r.json.pending_resources), JSON.stringify(r.json.pending_resources))
})

test('Telegram bot: a hung long-poll is released by its deadline (LOCAL.POLL_TIMEOUT) in a bare process with no other handle', async () => {
  const r = await runChild('bot'); assert.equal(r.code, 0, `the awaited deadline never settled (process ended early)\n${why(r)}`)
  assert.equal(r.json.settled, true); assert.equal(r.json.error, 'LOCAL.POLL_TIMEOUT'); assert.ok(onlyIncidental(r.json.pending_resources), JSON.stringify(r.json.pending_resources))
})

test('Simulated controller: a hung engine chain is released by its deadline (deadline_exceeded, counted) in a bare process with no other handle', async () => {
  const r = await runChild('driver'); assert.equal(r.code, 0, `the awaited deadline never settled (process ended early)\n${why(r)}`)
  assert.equal(r.json.settled, true); assert.equal(r.json.engine, 'deadline_exceeded'); assert.equal(r.json.deadline_exceeded, 1); assert.ok(onlyIncidental(r.json.pending_resources), JSON.stringify(r.json.pending_resources))
})

test('control: the child harness itself fails closed — an unknown scenario produces no result line and a non-zero exit (so a silent early exit can never read as a pass)', async () => {
  const r = await runChild('no-such-scenario'); assert.notEqual(r.code, 0); assert.equal(r.json?.settled, false)
})

test('inventory: no D3.8 operations module unreferences a timer (the four awaited deadlines are referenced and cleared on settle); the only other unref in the V3 tree is the scheduler\'s optional cooperative-cancel nudge, which nothing awaits', () => {
  const code = (rel) => readFileSync(path.join(V3, rel), 'utf8').replace(/\/\/[^\n]*/g, '') // comments stripped: the explanation of WHY may name unref
  for (const rel of ['ops/maintenance.mjs', 'ops/notify/delivery.mjs', 'ops/telegram/bot.mjs', 'ops/sim/controller-driver.mjs']) {
    const src = code(rel); assert.ok(!/unref/.test(src), `${rel}: an awaited deadline must stay referenced`); assert.ok(/clearTimeout\(t\)/.test(src), `${rel}: the deadline timer is cleared when the operation settles`)
  }
  assert.ok(/t\.unref\?\.\(\)/.test(code('orchestrator/scheduler.mjs')), 'documented exception: the scheduler cooperative-cancel nudge is an optional background timer')
})
