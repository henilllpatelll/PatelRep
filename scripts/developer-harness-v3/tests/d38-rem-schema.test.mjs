// D3.8 remediation Workstream G (C-L5) — PERMANENT migration regression coverage: V5 -> V6 -> V7 upgrades with live data, interrupted migrations, and the pins that keep every released schema
// byte-identical. The V5 -> V6 and interrupted-V6 scenarios are the ones the independent correctness review verified by hand (outbox ids / sequence / dedupe keys / foreign keys preserved,
// all-or-nothing rollback, successful completion after reopen); they are tests now. SIMULATED: temp files only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { LEDGER_APPLICATION_ID, MIGRATIONS, SCHEMA_VERSION } from '../orchestrator/ledger/schema.mjs'

const sha = (s) => createHash('sha256').update(s).digest('hex')
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'dh38-schema-'))
const BASE = '5ced4d309cf3532a490a48dbd06c575994822eac'
// V6 is the sql of the independently reviewed candidate f22fde35 (unchanged by the remediation: `git diff f22fde35 -- schema-v6.mjs` is empty). V7 is pinned when the remediation is frozen.
const V6_DIGEST = '81fc0a18dffce092b1478c37e0bf9d992226e0fc892d13b5de73bdbacdf6368b'
const V7_DIGEST = '730173ee4f3a58cd38430a43ad8836c8d973cac7744a6249853929432e460a41'
const V8_DIGEST = '0d7ad887a90a1b397fc0ee6c8ca30547a968a2dec46ea4c2ca82b49acac15b15' // D3.8 final remediation (NF-2 / NF-3 / NF-8): additive triggers + 4 additive maintenance columns

function legacy(file, version) {
  const db = new DatabaseSync(file); db.exec('PRAGMA foreign_keys = ON')
  for (const m of MIGRATIONS.filter((x) => x.version <= version)) db.exec(m.sql)
  db.exec(`PRAGMA application_id = ${LEDGER_APPLICATION_ID}; PRAGMA user_version = ${version}`); db.exec("INSERT INTO meta(key,value) VALUES ('ledger_id','legacy-ledger')")
  return db
}
const task = (db, id = 't1') => db.exec(`INSERT INTO tasks(task_id,submit_key,repository,base_sha,requirements_json,requirements_digest,scope_json,acceptance_json,risk_class,lifecycle_json,state,state_revision,fencing_token,created_at,updated_at)
  VALUES ('${id}','k-${id}','henilllpatelll/PatelRep','${BASE}','{}','d','{}','{}','routine','{"task_id":"${id}","state":"implementing"}','implementing',3,2,1,1)`)
const ob = (db, key, status = 'pending', kind = 'completion', task_id = null) => db.prepare('INSERT INTO outbox(task_id,kind,dedupe_key,payload_json,status,attempts,next_attempt_at,created_at) VALUES (?,?,?,?,?,?,?,?)').run(task_id, kind, key, '{"x":1}', status, 2, 7, 5)
const rows = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }))
const names = (db, type) => db.prepare('SELECT name FROM sqlite_master WHERE type=? ORDER BY name').all(type).map((r) => r.name)

test('pins: V1..V6 are byte-for-byte the released SQL (the reviewed candidate\'s V6 is NOT edited — remediation is an additive V7); V7 is pinned from now on; the version is 7', () => {
  assert.equal(SCHEMA_VERSION, 8); assert.deepEqual(MIGRATIONS.map((m) => m.version), [1, 2, 3, 4, 5, 6, 7, 8])
  const pins = ['071f80d1e563756cb80642463e4d62f955bb00966ae2cf3b7d73a3dfe2370ea8', '7c4c0e4d9572ce04658d55d106ebf82628538835b0824d857510682e724a42e6', '6cb67c397e7ca6b321d954d9afe38ff74f5c2c754fa3fe7b15d0f47804932fd5', 'bbc1d5c7e0d94e37a15ca2dd9f49bcae02f760fc313c15f8351a8f4087ccd1d9', '76a0e9483458b6d4ab15f2c7d873c6deddfd8fc44518f3bbd359b2ecbbbe1417']
  pins.forEach((p, i) => assert.equal(sha(MIGRATIONS[i].sql), p, `V${i + 1} must never change`))
  assert.equal(sha(MIGRATIONS[5].sql), V6_DIGEST, 'V6 (the independently reviewed candidate) must never change'); assert.equal(sha(MIGRATIONS[6].sql), V7_DIGEST, 'V7 is pinned: a change is a deliberate, reviewed edit of this constant')
  assert.equal(sha(MIGRATIONS[7].sql), V8_DIGEST, 'V8 is pinned from the final remediation on'); assert.deepEqual([...MIGRATIONS[7].sql.matchAll(/DROP\s+(TABLE|INDEX|TRIGGER)\s+(\w+)/gi)].map((m) => m[2]), [], 'V8 is purely additive: it drops and rebuilds nothing, so no row of any table is read or rewritten by it')
  // V7 removes nothing but the table it rebuilds to widen a CHECK (and the triggers that go with it, recreated verbatim-equivalent in the same migration)
  assert.deepEqual([...MIGRATIONS[6].sql.matchAll(/DROP\s+(TABLE|INDEX|TRIGGER)\s+(\w+)/gi)].map((m) => m[2]), ['notification_deliveries'])
  assert.match(MIGRATIONS[6].sql, /CREATE TRIGGER notification_deliveries_final/); assert.match(MIGRATIONS[6].sql, /CREATE TRIGGER notification_deliveries_identity/); assert.match(MIGRATIONS[6].sql, /CREATE TRIGGER notification_deliveries_no_delete/)
})

test('V5 -> V6 -> V7 with live data (the reviewer\'s scenario, now permanent): outbox ids, AUTOINCREMENT sequence, dedupe keys, statuses and task links survive; foreign keys and integrity are clean; new rows continue the sequence', () => {
  const file = path.join(tmp(), 'l.sqlite'); const db = legacy(file, 5); task(db)
  ob(db, 'a', 'sent'); ob(db, 'b', 'claimed', 'genuine_blocker', 't1'); ob(db, 'c', 'pending'); db.prepare('DELETE FROM outbox WHERE dedupe_key=?').run('a') // a GAP in the ids: the sequence must stay past it
  const before = rows(db, 'SELECT * FROM outbox ORDER BY outbox_id'); const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='outbox'").get().seq; db.close()
  const L = Ledger.open(file, { clock: () => 9 }); assert.equal(L.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
  assert.deepEqual(rows(L.db, 'SELECT * FROM outbox ORDER BY outbox_id'), before, 'every outbox row (id, kind, key, payload, status, attempts, times) is identical'); assert.deepEqual(rows(L.db, 'PRAGMA foreign_key_check'), []); assert.equal(L.db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  const n = L.db.prepare("INSERT INTO outbox(task_id,kind,dedupe_key,payload_json,status,next_attempt_at,created_at) VALUES (NULL,'maintenance_alert','d','{}','pending',0,0)").run().lastInsertRowid
  assert.ok(Number(n) > seq, 'the AUTOINCREMENT sequence was kept: ids are never reused'); assert.throws(() => L.db.prepare("INSERT INTO outbox(task_id,kind,dedupe_key,payload_json,status,next_attempt_at,created_at) VALUES (NULL,'completion','b','{}','pending',0,0)").run(), /UNIQUE/, 'dedupe keys still unique')
  assert.equal(L.meta('ledger_id'), 'legacy-ledger'); for (const v of [6, 7]) assert.ok(L.meta(`migrated_${v}`), `migrated_${v} recorded`); L.close()
})

test('V6 -> V7 with every delivery state: rows, ids, links (suppressed_into), UNIQUE (outbox, transport), immutability / finality triggers, indexes and the sequence all survive; the new states and columns exist; a final delivery still cannot be reopened', () => {
  const file = path.join(tmp(), 'l.sqlite'); const db = legacy(file, 6); task(db)
  const states = ['not_applicable', 'pending', 'claimed', 'sending', 'sent', 'ambiguous', 'failed', 'suppressed']
  states.forEach((s, i) => { ob(db, `k${i}`, 'sent'); db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,group_key,group_count,state,attempts,next_attempt_at,remote_ref,last_code,created_at,updated_at) VALUES (?,'telegram','owner','attention',?,?,?,?,?,?,?,?,?)").run(i + 1, `g${i}`, i + 1, s, i, 100 + i, s === 'sent' ? '42' : null, s === 'failed' ? 'HTTP.400' : null, 10 + i, 11 + i) })
  db.prepare("UPDATE notification_deliveries SET suppressed_into=2 WHERE delivery_id=8").run()
  db.prepare("INSERT INTO inbound_updates(transport,update_id,received_at,chat_id,from_id,status,digest) VALUES ('telegram',7,1,1,1,'accepted','d')").run(); db.prepare("INSERT INTO transport_offsets(transport,next_offset,updated_at) VALUES ('telegram',8,1)").run()
  const before = rows(db, 'SELECT * FROM notification_deliveries ORDER BY delivery_id'); const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='notification_deliveries'").get().seq; const oldTriggers = names(db, 'trigger'); db.close()
  const L = Ledger.open(file, { clock: () => 9 }); assert.equal(L.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
  const after = rows(L.db, 'SELECT * FROM notification_deliveries ORDER BY delivery_id'); assert.equal(after.length, before.length)
  for (const [i, b] of before.entries()) for (const k of Object.keys(b)) assert.deepEqual(after[i][k], b[k], `delivery ${b.delivery_id}.${k} kept`)
  assert.deepEqual(after.map((r) => [r.parked_at, r.first_failure_at, r.fallback_level, r.surfaced_in]), before.map(() => [null, null, 0, null]), 'the new columns start empty / default')
  assert.deepEqual(rows(L.db, 'PRAGMA foreign_key_check'), []); assert.equal(L.db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  for (const t of oldTriggers.filter((x) => /^(notification_deliveries|inbound_updates|transport_offsets|owner_challenges|ops_audit|maintenance_jobs|controller_observations)/.test(x))) assert.ok(names(L.db, 'trigger').includes(t), `V6 trigger ${t} survived`)
  for (const t of ['owner_challenges_insert_open', 'owner_challenges_consume_needs_evidence', 'suspensions_terminal_no_delete', 'meta_budget_generation_i', 'tasks_cancel_needs_authority', 'transport_health_no_delete', 'rejected_input_counters_bounded']) assert.ok(names(L.db, 'trigger').includes(t), `V7 trigger ${t} exists`)
  for (const i of ['notification_deliveries_due', 'notification_deliveries_group', 'notification_deliveries_budget']) assert.ok(names(L.db, 'index').includes(i), i)
  assert.equal(L.db.prepare("SELECT inbound.status s FROM inbound_updates inbound WHERE update_id=7").get().s, 'accepted'); assert.equal(L.db.prepare("SELECT next_offset n FROM transport_offsets").get().n, 8)
  // behaviour: new states are legal, old finality still holds, identity immutable, no delete, UNIQUE, sequence continues
  const id = (k) => L.db.prepare('SELECT delivery_id d FROM notification_deliveries WHERE outbox_id=?').get(k).d
  L.db.prepare("UPDATE notification_deliveries SET state='parked', parked_at=1, first_failure_at=1 WHERE delivery_id=?").run(id(2)); L.db.prepare("UPDATE notification_deliveries SET state='undeliverable', fallback_level=1 WHERE delivery_id=?").run(id(3))
  assert.throws(() => L.db.prepare("UPDATE notification_deliveries SET state='pending' WHERE delivery_id=?").run(id(5)), /DELIVERY_FINAL/); assert.throws(() => L.db.prepare("UPDATE notification_deliveries SET state='pending' WHERE delivery_id=?").run(id(8)), /DELIVERY_FINAL/)
  assert.throws(() => L.db.prepare('UPDATE notification_deliveries SET outbox_id=99 WHERE delivery_id=1').run(), /IDENTITY_IMMUTABLE/); assert.throws(() => L.db.prepare('DELETE FROM notification_deliveries WHERE delivery_id=1').run(), /NO_DELETE/)
  assert.throws(() => L.db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,state,next_attempt_at,created_at,updated_at) VALUES (1,'telegram','owner','info','pending',0,0,0)").run(), /UNIQUE/)
  assert.throws(() => L.db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,state,next_attempt_at,created_at,updated_at) VALUES (1,'sms','owner','info','pending',0,0,0)").run(), /CHECK/)
  ob(L.db, 'z'); const n = L.db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,state,next_attempt_at,created_at,updated_at) VALUES (9,'telegram','owner','info','pending',0,0,0)").run().lastInsertRowid; assert.ok(Number(n) > seq, 'delivery ids are never reused'); L.close()
})

test('interrupted migrations are all-or-nothing and resumable: a failure inside V6 leaves a clean V5, a failure inside V7 leaves a clean V6 (rows, triggers and version untouched), and the reopen completes the upgrade', () => {
  for (const [from, at] of [[5, 6], [6, 7]]) {
    const file = path.join(tmp(), 'l.sqlite'); const db = legacy(file, from); task(db); ob(db, 'x', 'pending'); if (from === 6) { db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,state,next_attempt_at,created_at,updated_at) VALUES (1,'telegram','owner','info','pending',0,0,0)").run() }
    const snap = { rows: rows(db, 'SELECT * FROM outbox'), tables: names(db, 'table'), triggers: names(db, 'trigger') }; db.close()
    assert.throws(() => Ledger.open(file, { clock: () => 1, migrationHook: (v) => { if (v === at) throw new Error('POWER_LOSS') } }), /POWER_LOSS/)
    const raw = new DatabaseSync(file); assert.equal(raw.prepare('PRAGMA user_version').get().user_version, from, `still V${from}`); assert.deepEqual({ rows: rows(raw, 'SELECT * FROM outbox'), tables: names(raw, 'table'), triggers: names(raw, 'trigger') }, snap, 'nothing of the failed migration is visible'); raw.close()
    const L = Ledger.open(file, { clock: () => 2 }); assert.equal(L.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION); assert.deepEqual(rows(L.db, 'SELECT * FROM outbox'), snap.rows); assert.equal(L.db.prepare('PRAGMA quick_check').get().quick_check, 'ok'); assert.deepEqual(rows(L.db, 'PRAGMA foreign_key_check'), [])
    if (from === 6) assert.equal(L.db.prepare('SELECT COUNT(*) c FROM notification_deliveries').get().c, 1); L.close()
  }
})

test('V7 does not change historical behaviour of a database that has NOT enabled owner enforcement (a pre-D3.8 fixture): the owner triggers are inert until the sticky flag is set; once set they cannot be cleared', () => {
  const file = path.join(tmp(), 'l.sqlite'); const db = legacy(file, 6); task(db, 't9'); db.prepare("INSERT INTO suspensions(task_id,epoch,disposition,cause,since,diagnostics_json) VALUES ('t9',1,'terminal','X',1,'{}')").run(); db.close()
  const L = Ledger.openFixture(file, { clock: () => 3 }); assert.equal(L.meta('ops:owner_decision_enforced'), null) // NF-4: the historical (pre-D3.8) fixture open — an OPERATIONAL open now establishes the flag at once (d38-final-owner)
  L.clearSuspension('t9'); L.setMeta('session_offset:t9', 5); L.setMeta('suspension_gen:t9', 1); L.setMeta('epoch:t9', 3); L.setMeta('epoch:t9', 0) // historical (non-enforcing) behaviour is unchanged
  assert.equal(L.getSuspension('t9'), null); L.setMeta('ops:owner_decision_enforced', '1')
  assert.throws(() => L.setMeta('session_offset:t9', 6), /OWNER_RESUME_UNAUTHENTICATED/); assert.throws(() => L.setMeta('ops:owner_decision_enforced', '0'), /STICKY/); assert.throws(() => L.db.prepare("DELETE FROM meta WHERE key='ops:owner_decision_enforced'").run(), /STICKY/); L.close()
})
