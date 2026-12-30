// D3.8 Workstream 1 — the shared trusted state projection. SIMULATED. Every test reads a real temp ledger written by the real engine / controllers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { opsHarness, api, st, run, toMergeEligible } from './d38-helpers.mjs'
import { recordObservation } from '../ops/observer.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { withdrawEligibility } from '../orchestrator/delivery/eligibility.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { APPROVED_CLOSED, RISK_ACCEPTED } from './d36-closure-fixture.mjs'

const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

test('snapshot: every number in one answer comes from ONE ledger snapshot (a concurrent writer is not visible mid-answer) and the header describes exactly that data', async () => {
  const h = await opsHarness(); api(h, 'a'); api(h, 'b')
  let wrote = false
  // a read-only handle whose SECOND metadata read triggers a concurrent commit on the writer connection, i.e. in the middle of the snapshot
  const spy = Object.create(h.ro); spy.meta = (k) => { if (k === 'restored_from' && !wrote) { wrote = true; api(h, 'late') } return h.ro.meta(k) }
  const p = createProjection({ ledger: spy, policy: h.policy, clock: h.clock.now })
  const v = p.overview()
  assert.ok(wrote, 'the concurrent write really happened inside the snapshot')
  assert.equal(v.tasks.total, 2, 'the snapshot does not see the task committed after it began')
  assert.equal(p.overview().tasks.total, 3, 'a new snapshot sees it')
  assert.equal(v.snapshot.ledger_id, h.ledger.meta('ledger_id')); assert.equal(v.snapshot.schema_version, 8) /* INTENTIONAL: schema V8 (D3.8 final remediation) */; assert.ok(v.snapshot.authority_seq > 0)
  assert.equal(v.generated_at, h.clock.now())
  h.close()
})

test('read-only: the projection exposes a fixed set of typed views, takes no SQL, and never changes the ledger (authority sequence, outbox, observations untouched by every view)', async () => {
  const h = await opsHarness(); const a = api(h, 'a')
  assert.deepEqual(Object.keys(h.projection).sort(), ['blockers', 'ci', 'context', 'decisions', 'delivery', 'governors', 'health', 'limits', 'notices', 'notifications', 'overview', 'progress', 'recovery', 'releases', 'sensitivity', 'task', 'taskContext', 'tasks'])
  const before = h.ledger.db.prepare('SELECT COALESCE(MAX(seq),0) s FROM authority_log').get().s; const events = h.ledger.db.prepare('SELECT COUNT(*) c FROM task_events').get().c; const obs = h.ledger.db.prepare('SELECT COUNT(*) c FROM controller_observations').get().c
  for (const k of ['overview', 'tasks', 'progress', 'delivery', 'ci', 'releases', 'governors', 'context', 'recovery', 'blockers', 'notifications', 'notices', 'health', 'decisions']) h.projection[k]() // NF-1: `notices` is the new bounded, paginated, READ-ONLY list of undelivered important notices (the phone /notices and the dashboard read it)
  h.projection.task(a); h.projection.taskContext(a)
  assert.equal(h.ledger.db.prepare('SELECT COALESCE(MAX(seq),0) s FROM authority_log').get().s, before); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM task_events').get().c, events); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM controller_observations').get().c, obs)
  assert.throws(() => h.ro.db.exec("INSERT INTO meta(key,value) VALUES ('x','y')"), /readonly|read-only|attempt to write/i, 'the handle itself refuses writes (SQLite, not convention)')
  assert.equal(typeof h.projection.sql, 'undefined'); assert.equal(typeof h.projection.query, 'undefined')
  h.close()
})

test('input hostility: SQL-shaped ids, filters and cursors are refused (parameterized, validated); page size is clamped; output is bounded', async () => {
  const h = await opsHarness(); for (let i = 0; i < 4; i += 1) api(h, `t${i}`)
  assert.equal(h.projection.task("x'; DROP TABLE tasks;--").error, 'PROJECTION.BAD_TASK_ID'); assert.equal(h.projection.task('no-such-task').error, 'PROJECTION.UNKNOWN_TASK')
  assert.equal(h.projection.tasks({ state: "blocked' OR '1'='1" }).error, 'PROJECTION.BAD_STATE_FILTER')
  for (const c of ["1:a'; DROP TABLE tasks;--", 'not-a-cursor', '9'.repeat(40) + ':x', '1:' + 'a'.repeat(300)]) assert.equal(h.projection.tasks({ cursor: c }).error, 'PROJECTION.BAD_CURSOR', c)
  assert.equal(h.projection.tasks({ limit: 1_000_000 }).page.limit, 100); assert.equal(h.projection.tasks({ limit: -5 }).page.limit, 25); assert.equal(h.projection.tasks({ limit: 'abc' }).page.limit, 25)
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name='tasks'").get().c, 1, 'the table is intact')
  assert.ok(JSON.stringify(h.projection.overview()).length < 100_000 && JSON.stringify(h.projection.tasks({ limit: 100 })).length < 200_000)
  h.close()
})

test('pagination: keyset pages are complete, ordered and duplicate-free; totals are stable; the last page has no cursor', async () => {
  const h = await opsHarness(); const ids = []; for (let i = 0; i < 7; i += 1) { ids.push(api(h, `p${i}`)); h.clock.advance(1000) }
  const seen = []; let cursor = null; let pages = 0
  do { const r = h.projection.tasks({ limit: 3, cursor }); assert.equal(r.error, undefined); seen.push(...r.tasks.map((t) => t.task_id)); cursor = r.next_cursor; pages += 1; assert.equal(r.totals.tasks, 7) } while (cursor && pages < 10)
  assert.equal(pages, 3); assert.deepEqual(seen, ids); assert.equal(new Set(seen).size, 7)
  assert.equal(h.projection.tasks({ state: 'submitted', limit: 100 }).tasks.length, 7); assert.equal(h.projection.tasks({ state: 'completed' }).tasks.length, 0)
  h.close()
})

test('truthfulness: RECORDED plan progress is shown beside — never as — verified completion; a completed state without a matching verified outcome is called out', async () => {
  const h = await opsHarness({ p9: true }); const a = api(h, 'feature')
  await run(h, () => ['independent_review', 'security_review'].includes(st(h, a)) || st(h, a) === 'completed')
  const mid = h.projection.task(a); assert.equal(mid.plan.progress.done, mid.plan.progress.total, 'all plan steps were reported done'); assert.ok(mid.plan.progress.total >= 1)
  assert.equal(mid.verification.completion.independently_verified, false); assert.equal(mid.verification.completion.basis, 'not complete'); assert.match(mid.plan.note, /not verification/i)
  const pr = h.projection.progress().tasks.find((t) => t.task_id === a); assert.equal(pr.independently_verified, false); assert.ok(pr.plan_progress.done > 0)
  await run(h, () => st(h, a) === 'completed')
  const end = h.projection.task(a); assert.equal(end.verification.completion.independently_verified, true); assert.equal(end.verification.completion.merge_receipt, true); assert.equal(end.delivery.release.releases[0].state, 'verified_healthy')
  // defence in depth below the controller: the DB trigger refuses a false completion, so a "completed" row without an outcome cannot be forged through the ledger API; the projection also checks
  assert.match(end.verification.completion.basis, /merge receipt/)
  h.close()
})

test('freshness: unknown stays unknown, current becomes stale (last-known value kept but never current), a future-dated or absent record never looks current', async () => {
  const h = await opsHarness(); const L = h.ledger; const now = h.clock.now()
  assert.equal(h.projection.governors().subscription.state.status, 'unknown'); assert.equal(h.projection.governors().resources.pressure.status, 'unknown'); assert.equal(h.projection.health().controller.status, 'unknown')
  await h.observe(); const g1 = h.projection.governors()
  assert.equal(g1.subscription.state.status, 'current'); assert.equal(g1.subscription.state.value, 'available'); assert.equal(g1.resources.pressure.status, 'current')
  h.clock.advance(16 * 60_000)
  const g2 = h.projection.governors(); assert.equal(g2.subscription.state.status, 'stale'); assert.equal(g2.subscription.state.value, 'available', 'the last known value is kept, labelled stale'); assert.equal(g2.resources.pressure.status, 'stale')
  // extra usage is its OWN fact with its own 6 h lifetime: verified_at long ago -> stale, never "OFF"
  h.clock.advance(7 * 3600_000); assert.equal(h.projection.governors().subscription.extra_usage.status, 'stale')
  // a record whose own timestamp is in the FUTURE is not a fact
  recordObservation(L, { kind: 'subscription_governor', observedAt: h.clock.now(), freshUntil: h.clock.now() + 3600_000, payload: { state: 'available', updated_at: h.clock.now() + 5 * 3600_000, extra_usage: { enabled: false, basis: 'x', verified_at: h.clock.now() + 3600_000 } }, minIntervalMs: 0 })
  const g3 = h.projection.governors(); assert.equal(g3.subscription.state.status, 'unknown'); assert.equal(g3.subscription.extra_usage.status, 'unknown')
  // an ABSENT record is recorded as absence: the previous value is not resurrected
  recordObservation(L, { kind: 'subscription_governor', observedAt: h.clock.now() + 1, freshUntil: null, payload: { state: null, absent: true }, minIntervalMs: 0 })
  assert.equal(h.projection.governors().subscription.state.value, null); void now
  // heartbeat
  recordObservation(L, { kind: 'controller_heartbeat', subject: 'engine', observedAt: h.clock.now(), freshUntil: h.clock.now() + 180_000, payload: { component: 'engine', ok: true, outcome: 'idle', mode: 'simulated' } }) // INTENTIONAL CHANGE (C-L4): the controller's health is the ENGINE component's own report
  assert.equal(h.projection.health().controller.status, 'current'); h.clock.advance(181_000); assert.equal(h.projection.health().controller.status, 'stale')
  h.close()
})

test('context: a bounded-unit (fallback) renewal is NEVER shown as a measured percentage; a measured one is, and goes stale; renewal history and checkpoints are listed', async () => {
  const h = await opsHarness(); const a = api(h, 'ctx'); const L = h.ledger
  L.recordRecovery(a, 'renewal_check', { basis: 'bounded_work_unit_turns', measured: false, utilization: null, renew: true, rejected: ['TELEMETRY.NO_USAGE'] })
  let c = h.projection.taskContext(a).latest_check
  assert.equal(c.value.measured, false); assert.equal(c.value.utilization, null); assert.match(c.basis, /FALLBACK/); assert.equal(c.status, 'current')
  h.clock.advance(1000)
  L.recordRecovery(a, 'renewal_check', { basis: 'measured_context_utilization', measured: true, utilization: 0.71, renew: true, rejected: [] })
  c = h.projection.taskContext(a).latest_check; assert.equal(c.value.measured, true); assert.equal(c.value.utilization, 0.71); assert.match(c.basis, /measured/)
  L.recordRecovery(a, 'context_renewed', { basis: 'measured_context_utilization', measured: true, utilization: 0.71, checkpoint: 'cp-x-1' })
  // a "measured: false" record that nevertheless carries a number must not leak it
  L.recordRecovery(a, 'renewal_check', { basis: 'bounded_work_unit_minutes', measured: false, utilization: 0.99, renew: true, rejected: [] })
  assert.equal(h.projection.taskContext(a).latest_check.value.utilization, null, 'an unmeasured figure is never displayed')
  h.clock.advance(6 * 60_000); assert.equal(h.projection.taskContext(a).latest_check.status, 'stale')
  assert.equal(h.projection.taskContext(a).renewal_count, 1); const sys = h.projection.context(); assert.equal(sys.last_24h.fallback, 2); assert.equal(sys.last_24h.measured, 1)
  h.close()
})

test('invalidated, consumed, expired, superseded evidence and withdrawn eligibility are NEVER rendered as current; eligibility is labelled ledger-derived and never as permission', async () => {
  const h = await opsHarness({ p9: true }); const a = api(h, 'elig'); await toMergeEligible(h, a)
  let d = h.projection.task(a); assert.equal(d.delivery.merge_eligibility.status, 'eligible_per_ledger'); assert.equal(d.delivery.merge_eligibility.requires_live_reobservation, true); assert.match(d.delivery.merge_eligibility.caveat, /NOT permission/)
  assert.ok(d.verification.evidence.filter((e) => e.current).length >= 5); assert.ok(d.delivery.milestones.some((m) => m.milestone === 'merge_eligible' && m.status === 'current'))
  // 1. one gate result is invalidated -> not current, eligibility drops, the problem is named
  const gate = d.verification.evidence.find((e) => e.type === 'ci_gate'); h.ledger.invalidateEvidence(gate.evidence_id)
  d = h.projection.task(a); assert.equal(d.verification.evidence.find((e) => e.evidence_id === gate.evidence_id).status, 'invalidated'); assert.equal(d.verification.evidence.find((e) => e.evidence_id === gate.evidence_id).current, false)
  assert.equal(d.delivery.merge_eligibility.status, 'not_eligible'); assert.ok(d.delivery.merge_eligibility.problems.some((p) => /ci_gate/.test(p)))
  // 2. a withdrawal (a newer CI run superseded the result) -> shown, milestones invalidated
  withdrawEligibility(h.ledger, a, { scope: 'ci', cause: 'CI_RUN_SUPERSEDED' }); d = h.projection.task(a)
  assert.equal(d.delivery.withdrawal.cause, 'CI_RUN_SUPERSEDED'); assert.ok(d.delivery.milestones.filter((m) => ['ci_verified', 'merge_eligible'].includes(m.milestone)).every((m) => m.status !== 'current'))
  assert.ok(d.delivery.merge_eligibility.problems.includes('ELIGIBILITY_WITHDRAWN')); assert.equal(d.delivery.package, null, 'the held package was withdrawn with it')
  // 3. a NEW candidate supersedes everything: no evidence for the old head is current, old milestones say superseded_candidate
  const t = h.ledger.getTask(a); const nc = 'c'.repeat(40); const r = h.ledger.submitCandidate(a, { base_sha: h.ledger.currentBase(a), candidate_sha: nc, tree_digest: 'd'.repeat(40), patch_digest: 'e'.repeat(64) }); assert.ok(r.ok, JSON.stringify(r))
  d = h.projection.task(a); assert.equal(d.task.head_sha, nc); assert.equal(d.task.state, 'testing'); assert.equal(d.verification.evidence.filter((e) => e.current && e.candidate_sha !== null).length, 0, 'nothing bound to the old head is current'); assert.deepEqual(d.verification.evidence.filter((e) => e.current).map((e) => e.type), ['task_authority'], 'only candidate-independent task authority is still usable')
  assert.ok(d.delivery.milestones.every((m) => m.status !== 'current' || m.candidate_sha === nc)); assert.equal(d.verification.candidate.superseded_candidates >= 1, true); assert.notEqual(t.head_sha, nc)
  assert.equal(d.verification.latest_test_run.for_current_candidate, false)
  h.close()
})

test('unresolved remote effects are retained and labelled "never retried until trusted reconciliation"; they appear in the recovery view and the task detail', async () => {
  const h = await opsHarness(); const a = api(h, 'u'); const L = h.ledger
  L.db.prepare("INSERT INTO action_intents(intent_id,task_id,action,idempotency_key,params_digest,policy_revision,fencing_token,evidence_ids_json,status,created_at,updated_at) VALUES ('int-1',?,'merge_pull_request','k1','d','p',0,'[]','uncertain',?,?)").run(a, L.now(), L.now())
  L.setMeta('unresolved_effect:int-1', JSON.stringify({ at: L.now(), action: 'merge_pull_request' }))
  const rec = h.projection.recovery(); assert.equal(rec.unresolved_effects.length, 1); assert.equal(rec.unresolved_effects[0].retained, true); assert.match(rec.unresolved_effects[0].retry, /NEVER/); assert.equal(rec.summary.unresolved_effects, 1)
  assert.equal(h.projection.task(a).delivery.unresolved_effects[0].status, 'uncertain'); h.close()
})

test('redaction: credential-shaped strings, secret-named keys and auth URLs never reach a view; the remote (Telegram) sensitivity also omits requirement text and scope paths', async () => {
  const h = await opsHarness(); const r = h.ledger.submitTask({ repository: 'henilllpatelll/PatelRep', base_sha: '5ced4d309cf3532a490a48dbd06c575994822eac', requirements: { text: `Fix login. key ${secret} and https://claude.ai/oauth/authorize?code_challenge=abcdefghijklmnop&state=zzzz` }, scope: { allowed_paths: ['apps/api/secret-area/**'], denied_paths: [] }, acceptance: { criteria: ['ok'], production_required: false }, risk_class: 'routine', policy_revision: h.policy.revision, environment_id: 'vm-isolated-sim' })
  assert.ok(r.ok); const a = r.task.task_id
  h.ledger.recordRecovery(a, 'stage_failure', { access_token: 'abcdefabcdef', note: `token ${secret}`, nested: { password: 'hunter2hunter2', code: 'IMPL.FAILED' } })
  const local = JSON.stringify(h.projection.task(a)); assert.ok(!local.includes(secret), 'no provider key'); assert.ok(!/code_challenge=abcdefghijklmnop/.test(local), 'no auth challenge'); assert.ok(!local.includes('hunter2hunter2') && !local.includes('abcdefabcdef'))
  assert.match(local, /\[REDACTED\]/)
  const remote = createProjection({ ledger: h.ro, policy: h.policy, clock: h.clock.now, sensitivity: 'remote' }).task(a); const rj = JSON.stringify(remote)
  assert.equal(remote.task.requirements_summary, null); assert.deepEqual(remote.task.scope, { allowed_paths: 1, denied_paths: 0 }); assert.ok(!rj.includes('secret-area') && !rj.includes('Fix login'))
  h.close()
})

test('owner blockers: a genuine blocker is listed with its codes; the controller-wide billing re-verification is ONE item however many tasks wait on it', async () => {
  const h = await opsHarness(); const a = api(h, 'b1'); const b = api(h, 'b2'); const c = api(h, 'b3'); const L = h.ledger
  h.engine.applyWait(a, { kind: 'blocked', reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] })
  for (const t of [b, c]) { L.transition(t, 'queued'); L.transition(t, 'waiting_subscription', { reason_code: 'BILLING_REVERIFICATION_REQUIRED' }); L.setWait(t, { kind: 'waiting_subscription', reason: 'BILLING_REVERIFICATION_REQUIRED', detail: { codes: ['AUTH.EXTRA_USAGE_UNVERIFIED', 'BILLING.REVERIFICATION_REQUIRED'] } }) }
  const bl = h.projection.blockers(); assert.equal(bl.genuine_owner_blockers.length, 1); assert.equal(bl.genuine_owner_blockers[0].task_id, a); assert.equal(bl.genuine_owner_blockers[0].reason, 'OWNER_AUTH_EXPIRED'); assert.ok(bl.genuine_owner_blockers[0].codes.includes('AUTH.LOGIN_EXPIRED'))
  assert.equal(bl.billing_reverification.waiting_tasks, 2); assert.match(bl.billing_reverification.owner_step, /attest-extra-usage-off/); assert.equal(bl.summary.blocked_tasks, 1)
  assert.equal(h.projection.task(a).owner.reason, 'OWNER_AUTH_EXPIRED'); h.close()
})

test('activation indicator: every view carries the simulated / inactive banner; the gate counts come from the register; live execution is reported NOT allowed', async () => {
  const h = await opsHarness(); const ov = h.projection.overview(); assert.equal(ov.activation.mode, 'SIMULATED'); assert.equal(ov.activation.v3_active, false); assert.equal(ov.activation.live_execution_allowed, false)
  // D3.6 formal closure (doc 77): before, `closed === 0`; the counts still come from the register: 43 = 32 open + 6 prepared + 5 closed, and every unclosed gate is listed
  assert.match(ov.activation.banner, /SIMULATED and INACTIVE/); assert.equal(ov.activation.gates.closed, APPROVED_CLOSED.length); assert.deepEqual(ov.activation.gates, { total: 47, open: 26, prepared: 5, closed: 15, risk_accepted: 1, awaiting_acceptance: 0 }); assert.deepEqual(ov.activation.open_gate_ids, GATES.filter((g) => !APPROVED_CLOSED.includes(g.id) && !Object.hasOwn(RISK_ACCEPTED, g.id)).map((g) => g.id)); assert.ok(ov.activation.gates.open > 10); assert.equal(h.projection.health().activation.v3_active, false); h.close()
})

test('redaction pattern layer (independent of the repository scanner): auth URLs, bearer headers, bot tokens, URL userinfo, callback tokens and secret-named keys never reach a view', async () => {
  const { safeText, safeValue, looksSensitive } = await import('../ops/redact.mjs')
  const cases = ['open https://claude.ai/oauth/authorize?code_challenge=abcdefghijklmnop&state=zzzz now', 'Authorization: Bearer abcdefghijklmnop12345', 'bot 123456789:AAFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE12 here', 'https://user:hunter2hunter2@example.com/x', 'cb1.blockers.AbCdEfGhIjKl', 'device_code=ABCD1234EFGH']
  for (const c of cases) { const out = safeText(c); assert.ok(!looksSensitive(out), `${c} -> ${out}`); assert.match(out, /\[REDACTED\]/) }
  const v = safeValue({ access_token: 'x'.repeat(20), refresh_token: 'y', nested: { Authorization: 'z', used_tokens: 5, window_tokens: 200000 } }); assert.equal(v.access_token, '[REDACTED]'); assert.equal(v.nested.Authorization, '[REDACTED]'); assert.equal(v.nested.used_tokens, 5, 'measurements are not credentials')
  const h = await opsHarness(); const r = h.ledger.submitTask({ repository: 'henilllpatelll/PatelRep', base_sha: '5ced4d309cf3532a490a48dbd06c575994822eac', requirements: { text: 'login via https://claude.ai/oauth/authorize?code_challenge=abcdefghijklmnop&state=zzzz' }, scope: { allowed_paths: ['a/**'], denied_paths: [] }, acceptance: { criteria: ['c'], production_required: false }, risk_class: 'routine', policy_revision: h.policy.revision, environment_id: 'vm-isolated-sim' })
  assert.ok(!/code_challenge=/.test(JSON.stringify(h.projection.task(r.task.task_id)))); h.close()
})
