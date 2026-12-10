// D3.9 — D3.8 closeout residual H3: a polling incident persisted by the LEGACY (pre-17ea801e) inbound-health implementation must not delay a reminder after an upgrade or a restore. SIMULATED (fixture clock,
// in-memory / temp ledgers, real raiseAlert + fan-out). The legacy rows below are written exactly as the old code wrote them (record without `alerted_classes`; keys `<incident>:<state>:0` on a class change and
// `<incident>:<state>:<alerts+1>` for a reminder), reconstructed from `git show 17ea801e^:scripts/developer-harness-v3/ops/telegram/inbound-health.mjs`.
//
// ORIGINAL DEFECT (doc 60 §3): the current monotonic key `<incident>:<state>:<alerts+1>` can equal a key the legacy code already enqueued; the outbox dedupes it (correct) but the bookkeeping advances (alerted_at = now), so
// the reminder that was due is never enqueued and the next one is a full `reminderMs` (24 h) later. FIX: an OPEN incident read from a legacy record is moved once into the `u1` key namespace (ops/telegram/inbound-health.mjs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync } from 'node:fs'
import path from 'node:path'
import { FixtureClock, Ledger, tmp } from './d38-helpers.mjs'
import { raiseAlert } from '../ops/notify/fanout.mjs'
import { INBOUND_DEFAULTS, noteInboundFailure, noteInboundOk, readInbound } from '../ops/telegram/inbound-health.mjs'

const MIN = 60_000; const HOUR = 3600_000; const D = INBOUND_DEFAULTS
const KEY = 'tg:inbound_health'
const keys = (L) => L.db.prepare("SELECT dedupe_key k FROM outbox WHERE dedupe_key LIKE 'telegram_inbound:%' ORDER BY outbox_id").all().map((r) => r.k)
const rec = (L) => JSON.parse(L.meta(KEY))

/** The legacy history of ONE incident, as the pre-17ea801e code produced it: auth_failed first alert (`:auth_failed:0`, alerts=1), its 24 h reminder (`:auth_failed:2`, alerts=2), a class change to failing (`:failing:0`,
 * alerts=1), and a return to auth_failed (`:auth_failed:0` again — rejected by the outbox — alerts=1). The persisted legacy record therefore says alerted_state=auth_failed, alerts=1 and has NO alerted_classes. */
function seedLegacy(L, clock) {
  const incident = clock.now(); const legacyKey = (state, n) => `telegram_inbound:${incident}:${state}:${n}`
  const legacyAlert = (state, n) => raiseAlert(L, legacyKey(state, n), { job: 'telegram_inbound', code: `INBOUND_${state.toUpperCase()}`, state, bucket: `i${incident}${state[0]}${n}`, last_code: 'LEGACY' })
  legacyAlert('auth_failed', 0); clock.advance(D.reminderMs); legacyAlert('auth_failed', 2); clock.advance(HOUR); legacyAlert('failing', 0); clock.advance(HOUR); legacyAlert('auth_failed', 0)
  const lastAlert = clock.now()
  const legacy = { state: 'auth_failed', since: lastAlert, last_ok_at: null, last_failure_at: lastAlert, last_code: 'HTTP.401', consecutive_failures: 40, first_failure_at: incident, incident, alerted_at: lastAlert, alerted_state: 'auth_failed', alerts: 1, quiet_since: null, reopens: 0 }
  L.setMeta(KEY, JSON.stringify(legacy))
  return { incident, lastAlert, legacyKeys: keys(L) }
}
const sim = (file = ':memory:') => { const clock = new FixtureClock(); const s = { clock, file, L: Ledger.open(file, { clock: clock.now }) }; const raise = (k, p) => raiseAlert(s.L, k, p); s.fail = (code = 'HTTP.401') => noteInboundFailure(s.L, { code }, clock.now(), D, { raise }); s.ok = () => noteInboundOk(s.L, clock.now(), D, { raise }); s.reopen = (f = file) => { s.L.close(); s.L = Ledger.open(f, { clock: clock.now }) }; return s }

test('H3 reproduction + fix: after an in-place upgrade the reminder due 24 h after the last legacy alert IS enqueued at that moment (a new outbox row), never absorbed by a legacy key; legacy rows are untouched', () => {
  const s = sim(); const { incident, lastAlert, legacyKeys } = seedLegacy(s.L, s.clock); assert.deepEqual(legacyKeys, [`telegram_inbound:${incident}:auth_failed:0`, `telegram_inbound:${incident}:auth_failed:2`, `telegram_inbound:${incident}:failing:0`])
  s.clock.advance(D.reminderMs - (s.clock.now() - lastAlert) - 1); assert.equal(s.fail().alerted, false, 'one tick before the reminder: nothing (the legacy reminder clock is kept)')
  s.clock.advance(1); const due = s.fail(); assert.equal(due.alerted, true, 'the reminder is due and enqueued'); assert.equal(due.alert.key, `telegram_inbound:${incident}:u1:auth_failed:2`, 'upgraded namespace: cannot equal any legacy key')
  const k = keys(s.L); assert.equal(k.length, legacyKeys.length + 1, 'exactly ONE new outbox row for the reminder (previously: zero — the key equalled the legacy `:auth_failed:2`)'); assert.deepEqual(k.slice(0, 3), legacyKeys, 'legacy rows unchanged')
  const r = rec(s.L); assert.equal(r.key_ns, 'u1'); assert.deepEqual(r.alerted_classes, ['auth_failed']); assert.equal(r.alerts, 2); assert.equal(r.alerted_at, s.clock.now()); assert.equal(r.incident, incident, 'same incident identity')
  s.clock.advance(D.reminderMs); const next = s.fail(); assert.equal(next.alerted, true); assert.equal(next.alert.key, `telegram_inbound:${incident}:u1:auth_failed:3`, 'the following reminder continues the upgraded sequence'); assert.equal(new Set(keys(s.L)).size, keys(s.L).length); s.L.close()
})

test('H3: a legacy-recorded class change after the upgrade alerts immediately in the upgraded namespace (a possible repeat notice, never a missing one), and the upgraded record survives restarts', () => {
  const file = path.join(tmp('dh39-h3-restart-'), 'ledger.db'); const s = sim(file); const { incident, legacyKeys } = seedLegacy(s.L, s.clock); s.reopen()
  s.clock.advance(MIN); const f = s.fail('NET.X'); s.clock.advance(MIN); const g = s.fail('NET.X'); s.clock.advance(MIN); const h = s.fail('NET.X') // three consecutive transient failures -> failing
  const alerted = [f, g, h].filter((x) => x.alerted); assert.equal(alerted.length, 1, 'the class the legacy record did not list is announced exactly once'); assert.equal(alerted[0].alert.key, `telegram_inbound:${incident}:u1:failing:2`)
  assert.ok(!legacyKeys.includes(alerted[0].alert.key)); s.reopen(); assert.equal(rec(s.L).key_ns, 'u1', 'the namespace is persisted (no re-derivation needed after a restart)'); assert.deepEqual([...rec(s.L).alerted_classes].sort(), ['auth_failed', 'failing'])
  s.clock.advance(MIN); assert.equal(s.fail('HTTP.401').alerted, false, 'auth_failed was already reported in this incident'); assert.equal(keys(s.L).length, legacyKeys.length + 1); s.L.close()
})

test('H3: a ledger RESTORED from a pre-upgrade backup (the same legacy bytes, opened by the current code on another file) behaves identically: reminder on time, no collision, idempotent replay', () => {
  const dir = tmp('dh39-h3-restore-'); const live = path.join(dir, 'live.db'); const s = sim(live); const { incident, lastAlert, legacyKeys } = seedLegacy(s.L, s.clock); s.L.close()
  const restored = path.join(dir, 'restored.db'); copyFileSync(live, restored); s.L = Ledger.open(restored, { clock: s.clock.now })
  s.clock.advance(D.reminderMs - (s.clock.now() - lastAlert)); const due = s.fail(); assert.equal(due.alerted, true); assert.equal(due.alert.key, `telegram_inbound:${incident}:u1:auth_failed:2`); assert.equal(keys(s.L).length, legacyKeys.length + 1)
  // replay of the SAME alert (enqueue committed, bookkeeping lost): the upgraded key reconciles idempotently, exactly as for a current-format record
  const r = rec(s.L); s.L.setMeta(KEY, JSON.stringify({ ...r, alerted_at: lastAlert, alerts: 1 })); s.clock.advance(MIN); const again = s.fail(); assert.equal(again.alerted, true, 'bookkeeping reconciled'); assert.equal(again.alert.key, due.alert.key); assert.equal(keys(s.L).length, legacyKeys.length + 1, 'no second row')
  s.clock.advance(MIN); assert.equal(s.fail().alerted, false); s.L.close()
})

test('H3: closing the upgraded incident clears the namespace; the NEXT incident uses the current key format; a current-format record is never re-namespaced; a healthy legacy record needs no upgrade', () => {
  const s = sim(); const { incident } = seedLegacy(s.L, s.clock); s.clock.advance(MIN); s.fail(); assert.equal(rec(s.L).key_ns, 'u1')
  assert.equal(s.ok().alerted, false); s.clock.advance(D.recoveryQuietMs); const done = s.ok(); assert.equal(done.alerted, true); assert.equal(done.alert.key, `telegram_inbound:${incident}:recovered`); assert.equal(rec(s.L).incident, null); assert.equal(rec(s.L).key_ns, null)
  s.clock.advance(MIN); const n = s.fail('HTTP.401'); assert.match(n.alert.key, /^telegram_inbound:\d+:auth_failed:1$/, 'current format for a new incident'); s.clock.advance(D.reminderMs); assert.match(s.fail('HTTP.401').alert.key, /^telegram_inbound:\d+:auth_failed:2$/); assert.equal(rec(s.L).key_ns, null); s.L.close()
  const t = sim(); t.L.setMeta(KEY, JSON.stringify({ state: 'healthy', since: 1, last_ok_at: 1, last_failure_at: null, last_code: null, consecutive_failures: 0, first_failure_at: null, incident: null, alerted_at: null, alerted_state: null, alerts: 0, quiet_since: null, reopens: 0 }))
  assert.equal(readInbound(t.L, t.clock.now()).key_ns, null, 'a legacy record without an open incident carries nothing to upgrade'); t.clock.advance(MIN); assert.match(t.fail('HTTP.401').alert.key, /^telegram_inbound:\d+:auth_failed:1$/); t.L.close()
})

test('H3: decision-only mode (no raise; a ledger stub without an outbox) applies the same upgrade, so a caller that enqueues itself never collides either', () => {
  const store = new Map(); const stub = { meta: (k) => store.get(k) ?? null, setMeta: (k, v) => store.set(k, String(v)) }; const incident = 5_000_000; const last = incident + 26 * HOUR
  store.set(KEY, JSON.stringify({ state: 'auth_failed', since: last, last_ok_at: null, last_failure_at: last, last_code: 'HTTP.401', consecutive_failures: 9, first_failure_at: incident, incident, alerted_at: last, alerted_state: 'auth_failed', alerts: 1, quiet_since: null, reopens: 0 }))
  const r = noteInboundFailure(stub, { code: 'HTTP.401' }, last + D.reminderMs, D); assert.equal(r.alert.key, `telegram_inbound:${incident}:u1:auth_failed:2`); assert.equal(JSON.parse(store.get(KEY)).key_ns, 'u1')
})
