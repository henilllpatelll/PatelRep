// Milestone 1 package 1 (doc 94 D4, D5 and §7 test 4): the owner-signed activation record, the branded source over it and the store that reads the administrator-only file and keeps the order. Synthetic keys, policies and
// records only; nothing here is, or can stand for, a real owner signature. Records of the source tests are made around the real time, because the clock of a source cannot be handed in.
import test from 'node:test'
import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { ADMIN_SIDS, installedTrustRootPath, testTrustRoot } from '../authority/trust-root.mjs'
import { canonicalize, digestOf } from '../lib/canonical.mjs'
import * as Store from '../lib/activation-store.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { ACTIVATION_SOURCE_BRAND, ACTIVATION_STORE_BRAND } from '../orchestrator/effects/brands.mjs'
import * as R from '../orchestrator/live/activation-record.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import * as S from '../orchestrator/milestone-state.mjs'
import * as M from '../orchestrator/milestones.mjs'
import { ACCEPTANCE_GATES, ACCEPTANCE_GRANT_DOMAIN, deploymentIdentity } from '../transports/acceptance-scope.mjs'
import { loadSignedPolicy } from '../authority/contract.mjs'
import { keyPair, makeSignedPolicy, signStatement } from './support/signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const START = Date.now(); const HOUR = 3600_000
/** A policy issued a minute ago: the source tests run on the real clock. */
const world = (o = {}) => { const p = makeSignedPolicy({ issuedAt: START - 60_000, ...o }); assert.ok(p.policy, p.problems?.join()); const a = liveAuthorityFromPolicy(p.policy); assert.ok(a.ok, a.problems?.join()); return { ...p, authority: a.authority } }
const W = world()
const tmp = (t) => { const d = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'v4b-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d }
const hex = (c) => c.repeat(64)
const entry = (gate, over = {}) => ({ gate, evidence_kind: R.ACCEPTANCE_RUN_GATES.includes(gate) ? 'acceptance_run' : 'review', evidence_digest: hex('a'), review_digest: hex('b'), ...over })
const record = (over = {}, w = W) => ({ schema: R.ACTIVATION_RECORD_SCHEMA, version: 1, record_id: 'm1-activation-1', sequence: 1, effect: 'activate', milestone: 'M1', ...R.activationIdentity(w.authority), gates: [], not_before: START - 1000, not_after: START + HOUR, ...over })
const signed = (r, { key = W.root, keyId = W.trustRoot.key_id, domain = R.ACTIVATION_RECORD_DOMAIN } = {}) => R.activationRecordText({ record: r, signature: { alg: 'ed25519', key_id: keyId, value: sign(null, Buffer.from(`${domain}${canonicalize(r)}`, 'utf8'), key.privateKey).toString('base64') } })
const ctx = (over = {}) => ({ policy: W.policy, authority: W.authority, trustRoot: W.trustRoot, milestone: 'M1', now: START, ...over })
const code = (text, over) => { const r = R.verifyActivationRecord(text, ctx(over)); return r.ok ? 'OK' : r.code }

// ---- the record
test('a record signed by the owner root for exactly this deployment is accepted, frozen, and names what the acceptance grant names', () => {
  const r = record({ gates: [entry('G-REMOTE-READER'), entry('G-ISSUER-KEYS')] }); const v = R.verifyActivationRecord(signed(r), ctx())
  assert.equal(v.ok, true, v.code); assert.deepEqual(v.record, r); assert.equal(v.digest, digestOf(r)); for (const x of [v, v.record, v.record.gates, v.record.gates[0]]) assert.ok(Object.isFrozen(x))
  const { root_fingerprint, policy_sequence, ...rest } = R.activationIdentity(W.authority); assert.deepEqual(rest, { ...deploymentIdentity(W.authority) }); assert.equal(root_fingerprint, W.trustRoot.fingerprint); assert.equal(policy_sequence, 1)
  assert.deepEqual([...R.ACCEPTANCE_RUN_GATES].sort(), Object.keys(ACCEPTANCE_GATES).sort()); assert.equal(code(signed(record({ effect: 'deactivate' }))), 'OK')
  assert.equal(M.documentClassOfDomain(R.ACTIVATION_RECORD_DOMAIN), null, 'no issuer may ever sign this domain: it is no release document')
})

test('every field is checked: another deployment, milestone, shape or gate entry refuses with its own code', () => {
  const other = world({ sequence: 2, parent: null, root: W.root }).authority; const cases = {
    'ACTIVATION.RECORD_MALFORMED': [{ schema: 'x' }, { version: 2 }, { version: '1' }, { record_id: 'short' }, { record_id: 'With-Capital-1' }, { record_id: 7 }, { sequence: 0 }, { sequence: -1 }, { sequence: 1.5 }, { sequence: '1' }, { effect: 'Activate' }, { effect: null }, { milestone: 'M4' }, { milestone: 'm1' }, { gates: {} }, { gates: null }, { extra: 1 }],
    'ACTIVATION.MILESTONE_MISMATCH': [{ milestone: 'M2' }, { milestone: 'M3' }],
    'ACTIVATION.ROOT_MISMATCH': [{ root_fingerprint: hex('0') }, { root_fingerprint: null }],
    'ACTIVATION.POLICY_MISMATCH': [{ policy_revision: hex('0') }, { policy_sequence: 2 }, { policy_sequence: '1' }, { policy_revision: other.revision, policy_sequence: other.sequence }],
    'ACTIVATION.RUNTIME_MISMATCH': [{ runtime_closure: hex('0') }, { runtime_closure: null }],
    'ACTIVATION.PINS_MISMATCH': [{ transport_pins_digest: hex('0') }, { helper_pins_digest: hex('0') }],
    'ACTIVATION.WINDOW_INVALID': [{ not_before: 0 }, { not_before: START + HOUR }, { not_after: START - 1000 }, { not_after: 1.5 }, { not_before: '1' }, { not_after: null }],
    'ACTIVATION.OUTLIVES_POLICY': [{ not_after: W.policy.signed.expires_at + 1 }],
    'ACTIVATION.GATE_ENTRY_MALFORMED': [...[{ gate: 7 }, { evidence_kind: 'chat' }, { evidence_digest: 'x' }, { review_digest: hex('A') }, { more: 1 }].map((x) => ({ gates: [entry('G-ISSUER-KEYS', x)] })), { gates: ['G-ISSUER-KEYS'] }, { gates: [null] }],
    'ACTIVATION.GATE_NOT_OF_MILESTONE': [...['G-MERGER-CREDENTIAL', 'G-PRODUCTION-READER', 'G-UNATTENDED-LONG-WAIT', 'G-NEW', 'constructor'].map((g) => ({ gates: [entry(g)] }))],
    'ACTIVATION.EVIDENCE_KIND_MISMATCH': [{ gates: [entry('G-TELEGRAM-LIVE', { evidence_kind: 'review' })] }, { gates: [entry('G-TELEGRAM-LIVE', { evidence_kind: 'owner_ceremony' })] }, { gates: [entry('G-ISSUER-KEYS', { evidence_kind: 'acceptance_run' })] }],
    'ACTIVATION.DUPLICATE_GATE': [{ gates: [entry('G-ISSUER-KEYS'), entry('G-ISSUER-KEYS', { evidence_digest: hex('c') })] }],
    'ACTIVATION.DEACTIVATION_NAMES_GATES': [{ effect: 'deactivate', gates: [entry('G-ISSUER-KEYS')] }],
  }
  for (const [want, list] of Object.entries(cases)) for (const over of list) assert.equal(code(signed(record(over))), want, `${want}: ${JSON.stringify(over)}`)
  for (const k of Object.keys(record())) { const r = record(); delete r[k]; assert.equal(code(signed(r)), 'ACTIVATION.RECORD_MALFORMED', `without ${k}`) }
  assert.equal(code(signed(record({ not_after: W.policy.signed.expires_at }))), 'OK', 'exactly as long as the policy')
})

test('a record of a milestone above the ceiling is refused even when it is asked for by its own name', () => {
  for (const milestone of ['M2', 'M3']) assert.equal(code(signed(record({ milestone })), { milestone }), 'ACTIVATION.ABOVE_CEILING', milestone)
})

test('only the owner root counts: another key, another key id, another signing domain, a changed record, a malformed signature', () => {
  const r = record(); const text = signed(r); const e = JSON.parse(text); const with_ = (signature) => R.activationRecordText({ record: r, signature: { ...e.signature, ...signature } })
  assert.equal(code(signed(r, { key: keyPair() })), 'ACTIVATION.SIGNATURE_INVALID'); assert.equal(code(signed(r, { keyId: 'test-owner-root-2' })), 'ACTIVATION.NOT_OWNER_SIGNED')
  for (const domain of [ACCEPTANCE_GRANT_DOMAIN, 'patelrep-developer-harness-v3-signed-policy\n', '', R.ACTIVATION_RECORD_DOMAIN.trim()]) assert.equal(code(signed(r, { domain })), 'ACTIVATION.SIGNATURE_INVALID', JSON.stringify(domain))
  assert.equal(code(R.activationRecordText({ record: { ...r, sequence: 2 }, signature: e.signature })), 'ACTIVATION.SIGNATURE_INVALID', 'a changed record under the old signature')
  for (const s of [{ alg: 'rsa' }, { value: 'AAAA' }, { value: null }, { value: `${e.signature.value.slice(0, -2)}` }, { more: 1 }]) assert.equal(code(with_(s)), 'ACTIVATION.RECORD_MALFORMED', JSON.stringify(s))
  assert.equal(code(with_({ value: `${'A'.repeat(86)}==` })), 'ACTIVATION.SIGNATURE_INVALID')
})

test('one canonical text: a duplicate key, BOM, other order, other whitespace, trailing data or a too long text is refused', () => {
  const text = signed(record()); assert.equal(code(text), 'OK')
  assert.equal(code(text.replace('"sequence":1', '"sequence":1,"sequence":1')), 'ACTIVATION.NOT_CANONICAL', 'a duplicate key'); assert.equal(code(text.trimEnd()), 'ACTIVATION.NOT_CANONICAL'); assert.equal(code(`${text}\n`), 'ACTIVATION.NOT_CANONICAL')
  assert.equal(code(text.replace('\n', '\r\n')), 'ACTIVATION.NOT_CANONICAL'); assert.equal(code(`${JSON.stringify(JSON.parse(text), null, 2)}\n`), 'ACTIVATION.NOT_CANONICAL'); const o = JSON.parse(text)
  assert.equal(code(`{"signature":${canonicalize(o.signature)},"record":${canonicalize(o.record)}}\n`), 'ACTIVATION.NOT_CANONICAL', 'the other order')
  for (const bad of [`\uFEFF${text}`, `${text}x`, '', 'null', '[]', '"x"', '{}', '{"record":{}}', null, undefined, 7, {}, Buffer.from(text), `${text}${' '.repeat(R.ACTIVATION_RECORD_MAX_BYTES)}`]) assert.equal(code(bad), 'ACTIVATION.RECORD_MALFORMED', String(bad).slice(0, 40))
})

test('the window: from not_before until just before not_after, and never without a readable time', () => {
  const text = signed(record({ not_before: START, not_after: START + 1000 }))
  for (const [now, want] of [[START - 1, 'ACTIVATION.NOT_YET_VALID'], [START, 'OK'], [START + 999, 'OK'], [START + 1000, 'ACTIVATION.EXPIRED'], [START + HOUR, 'ACTIVATION.EXPIRED'], [undefined, 'ACTIVATION.NOT_YET_VALID'], [NaN, 'ACTIVATION.NOT_YET_VALID'], [`${START}`, 'ACTIVATION.NOT_YET_VALID']]) assert.equal(code(text, { now }), want, String(now))
})

test('policy, authority and root must belong together, and each must be the real branded object', () => {
  const text = signed(record()); const X = world(); const next = world({ sequence: 2, root: W.root }); const twin = world({ root: W.root })
  for (const policy of [undefined, null, structuredClone(W.policy), { ...W.policy }]) assert.equal(code(text, { policy }), 'ACTIVATION.POLICY_NOT_SIGNED')
  for (const authority of [undefined, structuredClone(W.authority), { ...W.authority }, X.authority, next.authority, twin.authority]) assert.equal(code(text, { authority }), 'ACTIVATION.AUTHORITY_MISMATCH')
  for (const trustRoot of [undefined, { ...W.trustRoot }, X.trustRoot, testTrustRoot({ key_id: 'test-owner-root-2', public_key: W.trustRoot.public_key })]) assert.equal(code(text, { trustRoot }), 'ACTIVATION.TRUST_ROOT_MISMATCH')
  assert.equal(code(text, { policy: next.policy, authority: next.authority, trustRoot: next.trustRoot }), 'ACTIVATION.POLICY_MISMATCH', 'the next policy of the same owner voids the record'); assert.equal(R.verifyActivationRecord(text).code, 'ACTIVATION.POLICY_NOT_SIGNED')
})

// ---- the source
/** A store over texts in memory, with the real order rule and a real state file. */
const memory = (t, texts, clocks) => Store.activationStoreOver(path.join(tmp(t), 'activation-state.json'), (m) => (typeof texts[m] === 'string' ? { ok: true, text: texts[m] } : { ok: false, code: 'ACTIVATION.NOT_INSTALLED' }), clocks)
/** clocks that make every text old at once, so each call reads again */
const always = () => { let n = 0; return { mono: () => (n += Store.STORE_MAX_AGE_MS), wall: () => START } }
const sourceOf = (store, over = {}) => { const r = R.createActivationSource({ policy: W.policy, authority: W.authority, trustRoot: W.trustRoot, store, ...over }); assert.ok(r.ok, r.code); return r.source }

test('a source over a valid record makes M1 active in a register whose awaiting gates the record names, and only there', (t) => {
  const two = ['G-REMOTE-READER', 'G-ISSUER-KEYS']; const texts = { M1: signed(record({ gates: two.map((g) => entry(g)) })) }; const s = sourceOf(memory(t, texts))
  const register = GATES.map((g) => ({ ...g, status: two.includes(g.id) ? S.AWAITING_ACCEPTANCE : 'closed' }))
  assert.equal(S.milestoneActive('M1', s, register), true, S.milestoneState('M1', s, register).problems.join()); assert.equal(S.milestoneActive('M1', s), false, 'the real register has open gates')
  assert.equal(S.milestoneActive('M1', s, GATES.map((g) => ({ ...g, status: 'closed' }))), false, 'the record names gates that do not wait'); assert.equal(S.milestoneActive('M2', s, register), false)
  assert.deepEqual([ACTIVATION_SOURCE_BRAND.has(s), Object.isFrozen(s), s.current('M2'), s.state('M2').code, s.state('M9').code, s.state().code], [true, true, null, 'ACTIVATION.NOT_INSTALLED', 'ACTIVATION.MILESTONE_UNKNOWN', 'ACTIVATION.MILESTONE_UNKNOWN'])
})

test('a source under a test root is never an installed one, and it belongs to one policy revision', (t) => {
  const s = sourceOf(memory(t, {})); assert.equal(R.isInstalledActivationSource(s), false); assert.equal(R.isActivationSourceFor(s, W.authority), true); assert.equal(R.isActivationSourceFor(s, world({ sequence: 2, root: W.root }).authority), false)
  assert.equal(R.isActivationSourceFor(s, { ...W.authority }), false); for (const x of [{ ...s }, Object.create(s), null, undefined, 'x', {}]) { assert.equal(R.isInstalledActivationSource(x), false); assert.equal(R.isActivationSourceFor(x, W.authority), false) }
})

test('no source without the branded store and a matching context', (t) => {
  const store = memory(t, {}); const make = (over) => R.createActivationSource({ policy: W.policy, authority: W.authority, trustRoot: W.trustRoot, store, ...over }).code
  for (const x of [undefined, null, { ...store }, Object.create(store), { read: store.read, accept: store.accept }, 'x']) assert.equal(make({ store: x }), 'ACTIVATION.STORE_NOT_TRUSTED')
  assert.equal(make({ trustRoot: { ...W.trustRoot } }), 'ACTIVATION.TRUST_ROOT_MISMATCH'); assert.equal(make({ authority: { ...W.authority } }), 'ACTIVATION.AUTHORITY_MISMATCH'); assert.equal(R.createActivationSource().code, 'ACTIVATION.POLICY_NOT_SIGNED')
})

test('a deleted, replaced or deactivated record stops counting at the next read; an older one never comes back', (t) => {
  const texts = { M1: signed(record({ sequence: 5 })) }; const s = sourceOf(memory(t, texts, always())); assert.equal(s.current('M1').sequence, 5)
  delete texts.M1; assert.equal(s.current('M1'), null); assert.equal(s.state('M1').code, 'ACTIVATION.NOT_INSTALLED')
  texts.M1 = signed(record({ sequence: 6, effect: 'deactivate' })); assert.equal(s.current('M1'), null); assert.equal(s.state('M1').record.effect, 'deactivate', 'the display can say why')
  texts.M1 = signed(record({ sequence: 5 })); assert.equal(s.state('M1').code, 'ACTIVATION.SEQUENCE_ROLLBACK', 'the old activation put back after the deactivation'); texts.M1 = signed(record({ sequence: 6 })); assert.equal(s.state('M1').code, 'ACTIVATION.SEQUENCE_REUSED')
  texts.M1 = signed(record({ sequence: 7 })); assert.equal(s.current('M1').sequence, 7); texts.M1 = 'x'; assert.equal(s.state('M1').code, 'ACTIVATION.RECORD_MALFORMED')
})

test('a record that does not verify never moves the order: not a forged, an expired or a foreign one', (t) => {
  const texts = {}; const s = sourceOf(memory(t, texts, always())); const high = Number.MAX_SAFE_INTEGER
  for (const [text, want] of [[signed(record({ sequence: high }), { key: keyPair() }), 'ACTIVATION.SIGNATURE_INVALID'], [signed(record({ sequence: high, not_before: START - 2000, not_after: START - 1000 })), 'ACTIVATION.EXPIRED'], [signed(record({ sequence: high, not_before: START + HOUR / 2 })), 'ACTIVATION.NOT_YET_VALID'], [signed(record({ sequence: high, policy_revision: hex('0') })), 'ACTIVATION.POLICY_MISMATCH']]) {
    texts.M1 = text; assert.equal(s.state('M1').code, want) }
  texts.M1 = signed(record({ sequence: 1 })); assert.equal(s.current('M1').sequence, 1)
})

test('the clock of a source is the real one, asked on every call: a record ends during use, and a replaced Date.now changes nothing', async (t) => {
  const end = Date.now() + 700; const s = sourceOf(memory(t, { M1: signed(record({ not_after: end })) })); assert.equal(s.current('M1').not_after, end)
  await sleep(Math.max(0, end - Date.now()) + 30); assert.equal(s.current('M1'), null, 'the text is still the remembered one'); assert.equal(s.state('M1').code, 'ACTIVATION.EXPIRED')
  const real = Date.now; try { Date.now = () => START; assert.equal(s.state('M1').code, 'ACTIVATION.EXPIRED') } finally { Date.now = real }
})

test('whatever a store answers, a source refuses with a code of its own and never throws', () => {
  const odd = (read, accept = () => ({ ok: true })) => { const store = { read, accept }; ACTIVATION_STORE_BRAND.add(store); return sourceOf(store) }; const good = () => ({ ok: true, text: signed(record()) })
  for (const read of [() => null, () => undefined, () => ({ ok: 'yes', text: signed(record()) }), () => ({ ok: false, code: 'OTHER.CODE' }), () => { throw new Error('ACTIVATION.TEXT') }]) assert.deepEqual(odd(read).state('M1'), { ok: false, code: 'ACTIVATION.UNAVAILABLE' })
  for (const accept of [() => null, () => ({ ok: 1 }), () => { throw new Error('x') }]) { const s = odd(good, accept); assert.equal(s.state('M1').code, 'ACTIVATION.UNAVAILABLE'); assert.equal(s.current('M1'), null) }
  assert.equal(odd(good, () => ({ ok: false, code: 'ACTIVATION.STATE_BUSY' })).state('M1').code, 'ACTIVATION.STATE_BUSY'); assert.equal(odd(good).current('M1').sequence, 1)
})

// ---- the store
test('a text is served for at most 30 seconds, counted from before the read, on both clocks; a refusal too', (t) => {
  let mono = 1000; let wall = START; let reads = 0; let answer = { ok: true, text: 'a' }; const s = Store.activationStoreOver(path.join(tmp(t), 's.json'), () => { reads += 1; return answer }, { mono: () => mono, wall: () => wall }); const age = Store.STORE_MAX_AGE_MS
  assert.equal(age, 30_000); assert.equal(s.read('M1').text, 'a'); mono += age - 1; wall += age - 1; answer = { ok: false, code: 'ACTIVATION.NOT_INSTALLED' }; assert.equal(s.read('M1').text, 'a'); assert.equal(reads, 1)
  mono += 1; wall += 1; assert.equal(s.read('M1').ok, false); assert.equal(reads, 2); answer = { ok: true, text: 'b' }; assert.equal(s.read('M1').ok, false, 'the refusal is kept'); assert.equal(reads, 2)
  wall -= 1; assert.equal(s.read('M1').text, 'b', 'the wall clock went back: read again'); wall += age; assert.equal(reads, 3); s.read('M1'); assert.equal(reads, 4, 'only the wall clock moved'); mono += age; s.read('M1'); assert.equal(reads, 5, 'only the monotonic clock moved')
  s.read('M2'); assert.equal(reads, 6, 'each milestone has its own text'); for (const m of ['M4', '', undefined, '../M1', null]) assert.equal(s.read(m).code, 'ACTIVATION.MILESTONE_UNKNOWN'); assert.equal(reads, 6)
  const slow = Store.activationStoreOver(path.join(tmp(t), 's.json'), () => { reads += 1; mono += age; return answer }, { mono: () => mono, wall: () => wall }); slow.read('M1'); slow.read('M1'); assert.equal(reads, 8, 'a read that took 30 seconds is already old')
  const broken = Store.activationStoreOver(path.join(tmp(t), 's.json'), () => { throw new Error('x') }); assert.equal(broken.read('M1').code, 'ACTIVATION.UNREADABLE')
})

/** A `later` store on clocks of the test, whose reads the test ends itself: jobs = the open reads, each {milestone, end(result), fail()}. */
const laterStore = (t) => {
  const at = { mono: 1000, wall: START }; const jobs = []; const pass = (ms) => { at.mono += ms; at.wall += ms }
  const store = Store.activationStoreOver(path.join(tmp(t), 's.json'), (milestone) => new Promise((end, fail) => { jobs.push({ milestone, end, fail: () => fail(new Error('x')) }) }), { mono: () => at.mono, wall: () => at.wall, later: true }); return { store, jobs, pass }
}
const settled = async (p) => { let done = false; p.then(() => { done = true }); await sleep(5); return done }

test('a service store never reads in read(): it serves what refresh() brought, for the same 30 seconds, and reads again from 20 seconds on without a pause', async (t) => {
  const { store, jobs, pass } = laterStore(t); const age = Store.STORE_MAX_AGE_MS; const again = Store.STORE_REFRESH_MS; assert.ok(again < age); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_READ'); assert.equal(jobs.length, 0)
  const first = store.refresh('M1'); const second = store.refresh('M1'); assert.equal(await settled(first), false, 'without a text the question waits'); assert.equal(jobs.length, 1, 'one read at a time'); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_READ')
  jobs[0].end({ ok: true, text: 'a' }); await first; await second; assert.equal(store.read('M1').text, 'a'); pass(again - 1); await store.refresh('M1'); assert.equal(jobs.length, 1, 'still young')
  pass(1); assert.equal(await settled(store.refresh('M1')), true, 'nobody waits for it'); assert.equal(jobs.length, 2, 'the next read has started'); assert.equal(store.read('M1').text, 'a'); await store.refresh('M1'); assert.equal(jobs.length, 2)
  pass(age - again - 1); assert.equal(store.read('M1').text, 'a'); pass(1); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_READ', 'the read is late: the old text is over'); const late = store.refresh('M1'); assert.equal(await settled(late), false); assert.equal(jobs.length, 2)
  jobs[1].end({ ok: true, text: 'b' }); await late; assert.equal(store.read('M1').text, 'b'); pass(again - 1); assert.equal(store.read('M1').text, 'b'); pass(1); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_READ', 'its age counts from before the read')
  const other = store.refresh('M2'); assert.equal(jobs.at(-1).milestone, 'M2'); jobs.at(-1).end({ ok: true, text: 'c' }); await other; assert.equal(store.read('M2').text, 'c'); const n = jobs.length; for (const m of ['M4', undefined, null, '../M1']) await store.refresh(m); assert.equal(jobs.length, n, 'nothing but a milestone is read')
})

test('a service store: a deleted record counts at once, a read that failed by itself only once the young text is over', async (t) => {
  const { store, jobs, pass } = laterStore(t); const next = async (how) => { const p = store.refresh('M1'); how(jobs.at(-1)); await assert.doesNotReject(p, 'refresh() never throws, also when the read itself fails'); await sleep(1) }; const good = { ok: true, text: 'a' }; const again = Store.STORE_REFRESH_MS
  await next((j) => j.end(good)); pass(again); await next((j) => j.end({ ok: false, code: 'ACTIVATION.NOT_INSTALLED' })); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_INSTALLED', 'known to be gone'); pass(again); await next((j) => j.end(good)); assert.equal(store.read('M1').text, 'a')
  pass(again)
  const stray = []; const kept = process.listeners('unhandledRejection'); process.removeAllListeners('unhandledRejection'); process.on('unhandledRejection', (e) => { stray.push(String(e?.message ?? e)) }) // a failed read is judged by the store: a rejection nobody handles is a finding of this test, not a crash of the runner
  try {
    for (const how of [(j) => j.end({ ok: false, code: 'ACTIVATION.ACL_UNREADABLE' }), (j) => j.end({ ok: false, code: 'ACTIVATION.UNREADABLE' }), (j) => j.fail()]) { const n = jobs.length; await next(how); assert.equal(jobs.length, n + 1, 'tried again at the next question'); assert.equal(store.read('M1').text, 'a') }
    pass(Store.STORE_MAX_AGE_MS - again); const p = store.refresh('M1'); jobs.at(-1).fail(); await assert.doesNotReject(p, 'refresh() never throws, also when the read that it waits for fails'); await sleep(20)
  } finally { process.removeAllListeners('unhandledRejection'); for (const l of kept) process.on('unhandledRejection', l) }
  assert.deepEqual(stray, [], 'a read that fails leaves no rejection that nobody handles'); assert.equal(store.read('M1').code, 'ACTIVATION.UNREADABLE', 'the text ran out, never longer than 30 seconds')
  const blocking = memory(t, { M1: 'x' }); await blocking.refresh('M1'); assert.equal(blocking.read('M1').text, 'x', 'the blocking store needs no refresh')
})

/** A `later` store whose reads hang until the test ends them; the limit of the wait is real and short. `reads` = {end, signal} of every read started. */
const hangingStore = (t, readLimitMs = 25) => {
  const at = { mono: 1000, wall: START }; const reads = []; const pass = (ms) => { at.mono += ms; at.wall += ms }
  const store = Store.activationStoreOver(path.join(tmp(t), 's.json'), (milestone, o) => new Promise((end) => { reads.push({ milestone, end, signal: o?.signal }) }), { mono: () => at.mono, wall: () => at.wall, later: true, readLimitMs }); return { store, reads, pass }
}

test('a service store: the wait for a read that hangs ends at the limit as an unreadable record, the read is told to end, and no second read starts before the first is really over', async (t) => {
  assert.equal(Store.STORE_READ_LIMIT_MS, 10_000); const { store, reads, pass } = hangingStore(t); const t0 = performance.now()
  const waitEnds = new AbortController(); const got = await Promise.race([store.refresh('M1').then(() => 'answered'), sleep(5000, 'still waiting', { signal: waitEnds.signal }).catch(() => 'still waiting')]); waitEnds.abort(); assert.equal(got, 'answered', 'the wait for a read that hangs ends at its limit')
  assert.ok(performance.now() - t0 < 5000, 'the question did not wait for the read to end'); assert.equal(reads.length, 1); assert.equal(reads[0].signal.aborted, true, 'the thread is told to end')
  assert.equal(store.read('M1').code, 'ACTIVATION.UNREADABLE', 'counted as unreadable, not as "not read"')
  pass(Store.STORE_REFRESH_MS); await store.refresh('M1'); assert.equal(reads.length, 1, 'the first read has not ended: no second one'); assert.equal(store.read('M1').code, 'ACTIVATION.UNREADABLE')
  reads[0].end({ ok: true, text: 'late' }); await sleep(5); assert.equal(store.read('M1').code, 'ACTIVATION.UNREADABLE', 'an answer after the limit is discarded')
  const next = store.refresh('M1'); assert.equal(reads.length, 2, 'the old read is over: the next one starts'); assert.equal(reads[1].signal.aborted, false); reads[1].end({ ok: true, text: 'b' }); await next; await sleep(5); assert.equal(store.read('M1').text, 'b')
  pass(Store.STORE_MAX_AGE_MS); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_READ'); const other = store.refresh('M2'); await other; assert.equal(reads.length, 3, 'one read per milestone: M2 is not held up by M1'); assert.equal(reads[2].milestone, 'M2')
})

test('a service store: a hanging read does not replace a text that is still young; the text runs out on its own', async (t) => {
  const { store, reads, pass } = hangingStore(t); const first = store.refresh('M1'); reads[0].end({ ok: true, text: 'a' }); await first; await sleep(5); assert.equal(store.read('M1').text, 'a')
  pass(Store.STORE_REFRESH_MS); const second = store.refresh('M1'); assert.equal(reads.length, 2); await second; await sleep(60); assert.equal(reads[1].signal.aborted, true, 'the second read hit the limit'); assert.equal(store.read('M1').text, 'a', 'the young text is kept')
  pass(Store.STORE_MAX_AGE_MS - Store.STORE_REFRESH_MS); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_READ', 'at 30 seconds it is over'); await store.refresh('M1'); assert.equal(reads.length, 2, 'still the same hanging read, and nobody waits for it'); assert.equal(store.read('M1').code, 'ACTIVATION.NOT_READ')
})

/**
 * 5h B-3 (R5-1): a REAL thread answers while the main thread is REALLY blocked for longer than the limit of the wait (scaled: the limit is 100 ms). The block lasts until the thread has posted its answer (it sets `flag` right
 * before), so the answer certainly lies there when the loop gets its turn; the limit timer is overdue at the same time. `total` moves both clocks (a block that is longer than it was in real time).
 */
/** the block runs inside a setImmediate callback (as after a guest call that was started in a turn of the loop): when it ends, the next round of the loop gives the TIMERS first, so the overdue limit of the wait comes BEFORE the message of the thread is taken */
const THREAD_MS = Number(process.env.V3_TEST_THREAD_DELAY_MS ?? 20) // the delay inside a reading thread before it posts (the proof of R5-11 sets 500)
const inTurn = (fn) => new Promise((res) => { setImmediate(() => { res(fn()) }) })
const threadStore = (t, { readLimitMs = 100, hang = false, bump = [] } = {}) => {
  const flag = new Int32Array(new SharedArrayBuffer(4)); const nap = new Int32Array(new SharedArrayBuffer(4)); const clock = { total: 0 }; const reads = []
  const readText = (milestone, o) => new Promise((res) => {
    const i = reads.length; reads.push({ signal: o?.signal }); Atomics.store(flag, 0, 0); if (hang) return
    // R5-11: ONLY the first read (the one that is in flight during the real block, and the block waits for its flag) uses a thread; every other read answers at once, so no read races against the scaled limit. `bump[i]` = a jump of both clocks before read i answers
    if (i > 0) { clock.total += bump[i] ?? 0; res({ ok: true, text: 'x' }); return }
    const w = new Worker("const{parentPort,workerData}=require('worker_threads');setTimeout(()=>{Atomics.store(new Int32Array(workerData),0,1);parentPort.postMessage('t')}," + THREAD_MS + ")", { eval: true, workerData: flag.buffer }); w.unref(); w.once('message', () => { clock.total += bump[0] ?? 0; res({ ok: true, text: 'x' }) })
  })
  const store = Store.activationStoreOver(path.join(tmp(t), 's.json'), readText, { mono: () => performance.now() + clock.total, wall: () => Date.now() + clock.total, later: true, readLimitMs })
  const block = () => { const t0 = Date.now(); Atomics.wait(nap, 0, 0, readLimitMs * 3); const end = Date.now() + 10_000; while (!hang && Atomics.load(flag, 0) === 0 && Date.now() < end) Atomics.wait(nap, 0, 0, 5); Atomics.wait(nap, 0, 0, 50); return Date.now() - t0 }
  return { store, reads, clock, block }
}

test('R5-1 an answer that already lies there when the limit of the wait is reached in a blocked loop counts: good text, its age from before the read, the read is not told to end; the same read does not count when the text is older than 30 s afterwards', async (t) => {
  const A = threadStore(t); const t0 = performance.now(); const p = A.store.refresh('M1'); const blocked = await inTurn(A.block); assert.ok(blocked > 300, 'the loop was blocked for more than the limit'); await p
  assert.equal(A.store.read('M1').ok, true, JSON.stringify(A.store.read('M1'))); assert.equal(A.store.read('M1').text, 'x'); assert.equal(A.reads.length, 1); assert.equal(A.reads[0].signal.aborted, false, 'a read that was answered is not told to end')
  const real = performance.now() - t0; A.clock.total = Store.STORE_MAX_AGE_MS - real - 1000; assert.equal(A.store.read('M1').text, 'x', 'served up to 30 s after the start of the read (here 1 s before)'); A.clock.total += 2000; assert.equal(A.store.read('M1').code, 'ACTIVATION.NOT_READ', 'not served after 30 s (here 1 s after)')
  await sleep(300); assert.equal(A.reads[0].signal.aborted, false, 'nothing is told to end later, nothing is settled twice')
  // R5-7: the text of the awaited read is older than 30 s when it is taken (a block longer than 30 s): refresh() waits for ONE more read, and that one is served
  const B = threadStore(t, { bump: [Store.STORE_MAX_AGE_MS + 1000] }); const q = B.store.refresh('M1'); await inTurn(B.block); await q
  assert.equal(B.reads.length, 2, 'exactly one more read'); assert.equal(B.store.read('M1').text, 'x', 'the second read is served (nothing older than 30 s ever is)')
  // never more than one more read: when the second text is too old as well, refresh() ends with no text to serve
  const C = threadStore(t, { bump: [Store.STORE_MAX_AGE_MS + 1000, Store.STORE_MAX_AGE_MS + 1000, 0] }); const r = C.store.refresh('M1'); await inTurn(C.block); await r
  assert.equal(C.reads.length, 2, 'no third read'); assert.equal(C.store.read('M1').code, 'ACTIVATION.NOT_READ', 'a text older than 30 s is never served')
})

test('R5-1 a read that really hangs is unreadable at the limit plus one turn also after a real block: counted as unreadable and told to end; a read answered in time is never told to end', async (t) => {
  const H = threadStore(t, { hang: true }); const p = H.store.refresh('M1'); await inTurn(H.block); await p
  assert.equal(H.store.read('M1').code, 'ACTIVATION.UNREADABLE'); assert.equal(H.reads[0].signal.aborted, true, 'the read was told to end'); assert.equal(H.reads.length, 1, 'a hanging read (unreadable, young) is not waited for a second time')
  const { store, reads } = hangingStore(t, 25); const first = store.refresh('M1'); reads[0].end({ ok: true, text: 'a' }); await first; await sleep(150); assert.equal(reads[0].signal.aborted, false, 'answered before the limit: the limit does nothing'); assert.equal(store.read('M1').text, 'a')
})

test('a source refreshes its store, swallows its failure and still decides by itself', async (t) => {
  const { store, jobs } = laterStore(t); const s = sourceOf(store); assert.equal(s.state('M1').code, 'ACTIVATION.NOT_READ'); const p = s.refresh('M1'); jobs[0].end({ ok: true, text: signed(record({ sequence: 4 })) }); await p; assert.equal(s.current('M1').sequence, 4)
  for (const refresh of [undefined, () => { throw new Error('x') }, async () => { throw new Error('x') }]) { const odd = { read: () => ({ ok: true, text: signed(record()) }), accept: () => ({ ok: true }), refresh }; ACTIVATION_STORE_BRAND.add(odd); const o = sourceOf(odd); const answer = o.refresh('M1'); await assert.doesNotReject(answer, 'a source swallows a refresh of its store that throws'); assert.equal(await answer, undefined); assert.equal(o.current('M1').sequence, 1) }
})

test('today: the store of a service reads the installed place in its thread and refuses too', async (t) => {
  assert.throws(() => Store.openServiceActivationStore(), { code: 'ACTIVATION.STATE_NOT_CONFIGURED' }); const hold = setInterval(() => {}, 1000); t.after(() => clearInterval(hold)) // the thread alone keeps no process alive
  const store = Store.openServiceActivationStore({ stateFile: path.join(tmp(t), 'activation.json') }); const s = sourceOf(store); assert.equal(s.state('M1').code, 'ACTIVATION.NOT_READ'); await s.refresh('M1')
  assert.deepEqual(store.read('M1'), Store.readRecordFile(Store.activationRecordPath('M1')), 'the thread answers what the blocking read answers'); assert.equal(s.current('M1'), null); assert.equal(S.milestoneActive('M1', s), false)
})

test('a service store: the thread of a read that reaches its limit is told to end, the thread of a read that answers is left alone', async (t) => {
  const wt = createRequire(import.meta.url)('node:worker_threads'); const RealWorker = wt.Worker; const made = [] // a stand-in for the thread: the real one ends before any limit when nothing blocks it
  class StandIn { constructor() { this.ended = 0; this.on = {}; made.push(this) } once(event, fn) { this.on[event] = fn; return this } unref() {} terminate() { this.ended += 1; return Promise.resolve(0) } }
  wt.Worker = StandIn; syncBuiltinESMExports(); t.after(() => { wt.Worker = RealWorker; syncBuiltinESMExports() })
  t.mock.timers.enable({ apis: ['setTimeout'] }) // only the timer of the limit; the turn that the limit gives the loop is a real one
  const store = Store.openServiceActivationStore({ stateFile: path.join(tmp(t), 'activation.json') }); const hanging = store.refresh('M1'); assert.equal(made.length, 1, 'one thread reads'); assert.equal(made[0].ended, 0, 'within its limit the thread is left alone')
  t.mock.timers.tick(Store.STORE_READ_LIMIT_MS); await hanging
  assert.equal(made[0].ended, 1, 'at the limit the thread is told to end'); assert.equal(store.read('M1').code, 'ACTIVATION.UNREADABLE')
  const other = Store.openServiceActivationStore({ stateFile: path.join(tmp(t), 'other.json') }); const answering = other.refresh('M1'); assert.equal(made.length, 2); made[1].on.message({ ok: false, code: 'ACTIVATION.NOT_INSTALLED' }); await answering; t.mock.timers.tick(Store.STORE_READ_LIMIT_MS); await new Promise((r) => { setImmediate(r) }); await new Promise((r) => { setImmediate(r) })
  assert.equal(made[1].ended, 0, 'a read that answered before its limit is never ended'); assert.equal(other.read('M1').code, 'ACTIVATION.NOT_INSTALLED')
})

const ord = (over = {}) => ({ root_fingerprint: hex('1'), milestone: 'M1', sequence: 3, digest: hex('d'), ...over })
const fileStore = (file, clocks = always()) => Store.activationStoreOver(file, () => ({ ok: false, code: 'ACTIVATION.NOT_INSTALLED' }), clocks)

test('the order is kept per root and milestone, survives a restart, and holds between two stores over one state file', (t) => {
  const file = path.join(tmp(t), 'state', 'activation.json'); const a = fileStore(file); assert.equal(a.accept(ord()).ok, true); assert.equal(a.accept(ord()).ok, true, 'the same record again')
  assert.equal(a.accept(ord({ digest: hex('e') })).code, 'ACTIVATION.SEQUENCE_REUSED'); assert.equal(a.accept(ord({ sequence: 2 })).code, 'ACTIVATION.SEQUENCE_ROLLBACK')
  assert.equal(a.accept(ord({ sequence: 1, milestone: 'M2' })).ok, true, 'another milestone counts for itself'); assert.equal(a.accept(ord({ sequence: 1, root_fingerprint: hex('2') })).ok, true, 'another root counts for itself')
  const b = fileStore(file); assert.equal(b.accept(ord({ sequence: 2 })).code, 'ACTIVATION.SEQUENCE_ROLLBACK', 'after a restart'); assert.equal(b.accept(ord({ sequence: 9 })).ok, true); assert.equal(a.accept(ord({ sequence: 8 })).code, 'ACTIVATION.SEQUENCE_ROLLBACK', 'the other process went ahead')
  const kept = JSON.parse(readFileSync(file, 'utf8')); assert.equal(kept.entries.length, 3); assert.equal(kept.entries.find((e) => e.root_fingerprint === hex('1') && e.milestone === 'M1').sequence, 9); assert.deepEqual(readdirSync(path.dirname(file)), ['activation.json'], 'no lock or temporary file is left')
  for (const bad of [{ sequence: 0 }, { sequence: 1.5 }, { sequence: '4' }, { digest: 'x' }, { root_fingerprint: undefined }, { milestone: 'M4' }]) assert.equal(a.accept(ord(bad)).code, 'ACTIVATION.ORDER_MALFORMED', JSON.stringify(bad)); assert.equal(a.accept().code, 'ACTIVATION.ORDER_MALFORMED')
})

test('a remembered order is asked again after 30 seconds, so a second process is noticed', (t) => {
  let now = 1000; const clocks = { mono: () => now, wall: () => now }; const file = path.join(tmp(t), 'activation.json'); const a = fileStore(file, clocks); assert.equal(a.accept(ord()).ok, true); assert.equal(fileStore(file).accept(ord({ sequence: 4 })).ok, true)
  assert.equal(a.accept(ord()).ok, true, 'remembered'); assert.equal(a.accept(ord({ digest: hex('e') })).code, 'ACTIVATION.SEQUENCE_ROLLBACK', 'another content is never answered from memory'); now += Store.STORE_MAX_AGE_MS; assert.equal(a.accept(ord()).code, 'ACTIVATION.SEQUENCE_ROLLBACK')
})

test('an unreadable, corrupt or locked state refuses; only a missing one is a first start', (t) => {
  const dir = tmp(t); const file = path.join(dir, 'activation.json'); const s = fileStore(file); const e = { ...ord(), accepted_at: 1 }
  for (const bad of ['', '{', 'null', '[]', '{"version":1}', JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: [], more: 1 }), JSON.stringify({ version: 1, entries: [{ ...e, sequence: 0 }] }), JSON.stringify({ version: 1, entries: [{ ...e, more: 1 }] }), JSON.stringify({ version: 1, entries: [e, { ...e, sequence: 1 }] })]) {
    writeFileSync(file, bad); assert.equal(s.accept(ord()).code, 'ACTIVATION.STATE_CORRUPT', bad); assert.equal(readFileSync(file, 'utf8'), bad, 'a corrupt state is never overwritten') }
  rmSync(file); mkdirSync(file); assert.equal(s.accept(ord()).code, 'ACTIVATION.STATE_UNREADABLE'); rmSync(file, { recursive: true })
  writeFileSync(`${file}.lock`, JSON.stringify({ execution_id: 'activation-state', pid: process.pid, acquired_at: new Date().toISOString(), nonce: 'n' })); assert.equal(s.accept(ord()).code, 'ACTIVATION.STATE_BUSY'); rmSync(`${file}.lock`)
  writeFileSync(`${file}.lock`, 'x'); assert.equal(s.accept(ord()).code, 'ACTIVATION.STATE_LOCK_STALE'); rmSync(`${file}.lock`); assert.equal(s.accept(ord()).ok, true)
  const full = Array.from({ length: 64 }, (_, i) => ({ ...e, root_fingerprint: String(i).padStart(64, '0') })); writeFileSync(file, JSON.stringify({ version: 1, entries: full })); assert.equal(s.accept(ord({ root_fingerprint: hex('f') })).code, 'ACTIVATION.STATE_FULL')
  writeFileSync(path.join(dir, 'plain'), 'x'); assert.equal(fileStore(path.join(dir, 'plain', 'x.json')).accept(ord()).ok, false, 'a state that cannot be written'); for (const bad of [undefined, '', 'relative.json', 7, null]) assert.throws(() => fileStore(bad), { code: 'ACTIVATION.STATE_NOT_CONFIGURED' })
})

test('a lock whose holder cannot be judged is never broken: a refused signal test answers busy and leaves the lock as it was', (t) => {
  const file = path.join(tmp(t), 'activation.json'); const s = fileStore(file); const lock = JSON.stringify({ execution_id: 'activation-state', pid: process.pid, acquired_at: new Date().toISOString(), nonce: 'n' }); writeFileSync(`${file}.lock`, lock)
  const realKill = process.kill; let asked = 0
  process.kill = (pid, sig, ...rest) => { if (pid === process.pid && sig === 0) { asked += 1; throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) } return realKill.call(process, pid, sig, ...rest) }
  try { assert.equal(s.accept(ord()).code, 'ACTIVATION.STATE_BUSY') } finally { process.kill = realKill }
  assert.ok(asked >= 1, 'the stand-in for the signal test was really asked'); assert.equal(readFileSync(`${file}.lock`, 'utf8'), lock, 'the lock of a holder of unknown state is not taken over'); assert.equal(s.accept(ord()).code, 'ACTIVATION.STATE_BUSY', 'and with the real signal test a live holder still holds it')
})

test('the order is decided again under the lock: a newer entry that appears after the first look is never overwritten', (t) => {
  const file = path.join(tmp(t), 'state', 'activation.json'); const s = fileStore(file); const newer = { ...ord({ sequence: 9 }), accepted_at: 1 }
  const nodeFs = createRequire(import.meta.url)('node:fs'); const realOpen = nodeFs.openSync; const realWrite = nodeFs.writeFileSync; let planted = 0
  nodeFs.openSync = (target, flags, ...rest) => { if (planted === 0 && String(target) === `${file}.lock` && flags === 'wx') { planted += 1; realWrite(file, JSON.stringify({ version: 1, entries: [newer] })) } return realOpen(target, flags, ...rest) }
  syncBuiltinESMExports()
  let answer; try { answer = s.accept(ord({ sequence: 3 })) } finally { nodeFs.openSync = realOpen; syncBuiltinESMExports() }
  assert.equal(planted, 1, 'the stand-in was really used: the newer entry appeared between the first look and the lock'); assert.equal(answer.code, 'ACTIVATION.SEQUENCE_ROLLBACK')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).entries, [newer], 'the newer entry is still the only one')
})

test('an authority of the same policy revision but another sequence belongs to no policy: the revision does not name the sequence', () => {
  const text = signed(record()); const st = { ...W.envelope.statement, sequence: 2 }
  const later = loadSignedPolicy({ ...W.envelope, statement: st, signature: signStatement(st, W.root) }, { trustRoot: W.trustRoot, now: START }); assert.ok(later.ok, later.problems?.join())
  const a = liveAuthorityFromPolicy(later.policy); assert.ok(a.ok, a.problems?.join()); assert.equal(a.authority.revision, W.policy.revision, 'the same revision'); assert.equal(a.authority.sequence, 2)
  assert.equal(code(text, { authority: a.authority }), 'ACTIVATION.AUTHORITY_MISMATCH')
})

// ---- the file
test('the record lies beside the owner root under its milestone name, and nobody chooses the place', () => {
  assert.equal(Store.activationRecordPath('M1'), path.win32.join(path.win32.dirname(installedTrustRootPath()), 'activation', 'M1.json')); for (const m of ['M4', '../M1', '', undefined, 'constructor']) assert.equal(Store.activationRecordPath(m), null)
  assert.throws(() => Store.openActivationStore(), { code: 'ACTIVATION.STATE_NOT_CONFIGURED' })
})

test('the file is read only from an administrator-only chain without a reparse point, in one bounded read', (t) => {
  const dir = tmp(t); const folder = path.join(dir, 'PatelRep', 'dh3-trust', 'activation'); mkdirSync(folder, { recursive: true }); const file = path.join(folder, 'M1.json'); writeFileSync(file, 'text\n'); const seen = []
  const item = (p, over = {}) => ({ path: p, reparse: false, owner: ADMIN_SIDS[0], aces: [{ sid: 'S-1-5-32-545', allow: true, rights: 0x1200a9, inherit_only: false }], ...over })
  const rights = (over = () => ({})) => (paths) => { seen.push(paths); return { user_sid: 'S-1-5-21-1-2-3-4', items: paths.map((p) => item(p, over(p))) } }
  if (process.platform !== 'win32') { assert.equal(Store.readRecordFile(file, rights()).code, 'ACTIVATION.UNSUPPORTED_PLATFORM'); return }
  assert.deepEqual(Store.readRecordFile(file, rights()), { ok: true, text: 'text\n' }); assert.deepEqual(seen[0], [file, folder, path.join(dir, 'PatelRep', 'dh3-trust'), path.join(dir, 'PatelRep')], 'the whole chain up to PatelRep is judged')
  for (const p of seen[0]) { assert.match(Store.readRecordFile(file, rights((q) => (q === p ? { owner: 'S-1-5-21-1-2-3-4' } : {}))).code, /^ACTIVATION\.ACL:ACL\.OWNER_NOT_ADMIN/, p)
    assert.match(Store.readRecordFile(file, rights((q) => (q === p ? { aces: [{ sid: 'S-1-5-32-545', allow: true, rights: 0x2, inherit_only: false }] } : {}))).code, /^ACTIVATION\.ACL:ACL\.NON_ADMIN_WRITE/, p)
    assert.match(Store.readRecordFile(file, rights((q) => (q === p ? { reparse: true } : {}))).code, /^ACTIVATION\.ACL:ACL\.REPARSE_POINT/, p) }
  assert.equal(Store.readRecordFile(file, () => null).code, 'ACTIVATION.ACL_UNREADABLE'); assert.equal(Store.readRecordFile(path.join(folder, 'M2.json'), rights()).code, 'ACTIVATION.NOT_INSTALLED'); assert.equal(Store.readRecordFile(folder, rights()).code === undefined, false, 'a directory is no record'); assert.equal(Store.readRecordFile(folder, rights()).code, 'ACTIVATION.NOT_A_FILE', 'a directory is refused as what it is, not as a failed read')
  writeFileSync(file, 'x'.repeat(R.ACTIVATION_RECORD_MAX_BYTES)); assert.equal(Store.readRecordFile(file, rights()).text.length, R.ACTIVATION_RECORD_MAX_BYTES, 'both modules know the same size'); writeFileSync(file, 'x'.repeat(R.ACTIVATION_RECORD_MAX_BYTES + 1)); assert.equal(Store.readRecordFile(file, rights()).code, 'ACTIVATION.TOO_LARGE')
  symlinkSync(folder, path.join(dir, 'PatelRep', 'dh3-trust', 'link'), 'junction'); assert.equal(Store.readRecordFile(path.join(dir, 'PatelRep', 'dh3-trust', 'link', 'M1.json'), rights()).code, 'ACTIVATION.REPARSE_POINT')
  for (const bad of ['relative.json', '\\\\server\\share\\M1.json', `${dir}\\..\\M1.json`, null, undefined, 7]) assert.equal(Store.readRecordFile(bad, rights()).code, 'ACTIVATION.PATH_INVALID', String(bad))
  const real = Store.readRecordFile(file); assert.match(real.code, /^ACTIVATION\.ACL:/, 'with the real rights reader a file of this account is refused')
})

test('today: no record is installed, so the installed store refuses and M1 is not active', (t) => {
  const s = sourceOf(Store.openActivationStore({ stateFile: path.join(tmp(t), 'activation.json') })); assert.equal(s.current('M1'), null)
  assert.match(s.state('M1').code, process.platform === 'win32' ? /^ACTIVATION\.(NOT_INSTALLED|ACL|SIGNATURE_INVALID|NOT_OWNER_SIGNED)/ : /^ACTIVATION\.UNSUPPORTED_PLATFORM$/); assert.equal(S.milestoneActive('M1', s), false)
})

test('STATIC: who may make a store or a source, read the file, or name a time', () => {
  const rel = (f) => path.relative(V3, f).split(path.sep).join('/')
  const files = readdirSync(V3, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => path.join(e.parentPath, e.name)).filter((f) => !/^(tests|node_modules|ops\/sim)\//.test(rel(f))); assert.ok(files.length > 150)
  const users = (word) => files.filter((f) => new RegExp(`\\b${word}\\b`).test(readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, ''))).map(rel).sort()
  assert.deepEqual(users('ACTIVATION_STORE_BRAND'), ['lib/activation-store.mjs', 'orchestrator/effects/brands.mjs', 'orchestrator/live/activation-record.mjs'])
  assert.deepEqual(users('activationStoreOver'), ['lib/activation-store.mjs']); assert.deepEqual(users('readRecordFile'), ['lib/activation-read-thread.mjs', 'lib/activation-store.mjs']); assert.deepEqual(users('worker_threads'), ['lib/activation-read-thread.mjs', 'lib/activation-store.mjs'], 'the only thread of V3'); assert.deepEqual(users('verifyActivationRecord'), ['orchestrator/live/activation-record.mjs'], 'today not even the signing tool')
  const code_ = (f) => readFileSync(path.join(V3, f), 'utf8').replace(/\/\/.*$/gm, ''); const rec = code_('orchestrator/live/activation-record.mjs'); assert.equal(rec.match(/Date\./g).length, 1, 'one clock, taken at load'); assert.doesNotMatch(rec, /activation-gates|process\.|node:fs|STORE_BRAND\.add/)
  assert.equal(code_('lib/activation-store.mjs').match(/Date\./g).length, 1); assert.match(code_('lib/activation-store.mjs'), /openActivationStore = \(\{ stateFile \} = \{\}\) => activationStoreOver\(stateFile, \(milestone\) => readRecordFile\(activationRecordPath\(milestone\)\)\)/, 'the installed store hands in no clock and no rights reader')
  assert.match(code_('lib/activation-store.mjs'), /openServiceActivationStore = \(\{ stateFile \} = \{\}\) => activationStoreOver\(stateFile, readInThread, \{ later: true \}\)/); assert.match(code_('lib/activation-store.mjs'), /new Worker\(new URL\('\.\/activation-read-thread\.mjs', import\.meta\.url\), \{ workerData: \{ milestone \} \}\)/, 'the thread is one fixed file, told a milestone and nothing else')
  assert.match(code_('lib/activation-store.mjs'), /const readInThread = \(milestone, \{ signal \} = \{\}\) => new Promise[^]*signal\?\.addEventListener\('abort', \(\) => \{ w\.terminate\(\)\.catch\(\(\) => \{\}\) \}, \{ once: true \}\)/, 'the thread ends when the limit of the wait is reached')
  assert.match(code_('lib/activation-store.mjs'), /setTimeout\(\(\) => \{ setImmediate\(\(\) => \{ if \(!answered\) \{ ac\.abort\(\); end\(no\('ACTIVATION\.UNREADABLE'\)\) \} \}\) \}, readLimitMs\)/, 'the wait for one read is bounded, after one turn that takes an answer that already lies there')
  assert.equal(code_('lib/activation-read-thread.mjs').trim().split('\n').at(-1), 'parentPort.postMessage(readRecordFile(activationRecordPath(workerData?.milestone)))')
})
