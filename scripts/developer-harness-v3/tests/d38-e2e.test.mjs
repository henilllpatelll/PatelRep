// D3.8 END-TO-END (SIMULATED): one task travels admission -> a GENUINE owner blocker (login expired) -> Telegram notification -> /blockers -> /decide -> independent signature -> /submit -> automatic
// continuation -> merge -> release -> verified-healthy completion, while the dashboard and Telegram only ever READ from the shared projection and the notification pipeline never blocks the engine.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { botHarness, api, st, run, createFanoutNotifier, TelegramDelivery } from './d38-helpers.mjs'
import { decodeEnvelope, encodeEnvelope } from '../ops/owner/document.mjs'
import { signOwnerDecision } from '../ops/owner-signer/signer.mjs'
import { createDashboard } from '../ops/dashboard/server.mjs'

const gov = (h, over) => ({ schema: 'patelrep.developer-harness-v3.subscription-governor', state: 'available', reason_codes: [], attempts: 0, next_attempt_at: null, next_eligible_at: null, resets_at_ms: null, reset_basis: null, utilization: null, windows: null,
  extra_usage: { enabled: false, basis: 'SIMULATED_VERIFIED_OFF', verified_at: h.clock.now() - 1000 }, updated_at: h.clock.now(), owner_attention: false, lifecycle: { state: 'running', reason: null }, ...over })

test('E2E: progress -> delivery -> genuine owner blocker -> authenticated resolution -> verified completion; V2 / V3-inactive boundaries and the no-bare-owner-action rule hold throughout', async () => {
  const h = await botHarness({ config: 'p8', p9: true }); h.adapters.notifier = createFanoutNotifier(h.ledger)
  const worker = new TelegramDelivery({ ledger: h.ledger, transport: h.tg.transport, chatId: h.tg.ownerChat, cfg: { sendTimeoutMs: 50 }, rng: () => 0.5 })
  const dash = createDashboard({ projection: h.projection, ledger: h.ledger, decisions: h.od, policy: h.policy, clock: h.clock.now }); const a = api(h, 'e2e')
  h.adapters.subscription.save(gov(h, { state: 'auth_expired', reason_codes: ['AUTH.LOGIN_EXPIRED'], next_eligible_at: null, owner_attention: true, lifecycle: { state: 'blocked', reason: 'OWNER_AUTH_EXPIRED' } }))
  await run(h, () => st(h, a) === 'blocked', 200); assert.equal(st(h, a), 'blocked'); await h.engine.tick(); await worker.tick()
  assert.ok(h.tg.sentTexts().some((t) => /owner decision required/.test(t) && /OWNER_AUTH_EXPIRED/.test(t)), 'the owner was notified of the genuine blocker'); assert.ok(h.tg.sentTexts().every((t) => !/candidate published|CI verified|merge eligible/.test(t)), 'routine events stay on the dashboard')
  const b = (await h.say('/blockers')).replies[0]; assert.match(b, new RegExp(`BLOCKED ${a.slice(0, 20)}`)); assert.match(b, /\/decide/)
  assert.equal((await h.say(`/unblock ${a}`)).replies[0].includes('read-only'), true, 'there is no unblock command')
  const d = (await h.say(`/decide ${a} unblock`)).replies[0]; const doc = decodeEnvelope(d.trim().split('\n').at(-1)).envelope; assert.equal(st(h, a), 'blocked', 'asking authorizes nothing')
  h.adapters.subscription.save(gov(h, {})) // the owner logs in again out of band (the governor's own fact, not the decision)
  const signed = signOwnerDecision({ document: doc, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }); assert.match((await h.say(`/submit ${encodeEnvelope(signed.envelope)}`)).replies[0], /applied: unblock/)
  const r = await run(h, () => st(h, a) === 'completed', 3000); assert.ok(r.done, st(h, a)); for (let i = 0; i < 6; i += 1) { await h.engine.tick(); await worker.tick(); h.clock.advance(1000) }
  await h.observe(); const texts = h.tg.sentTexts().join('\n'); for (const m of [/merged/, /released/, /production verified healthy/, /completed/, /owner decision recorded/]) assert.match(texts, m)
  const t = h.projection.task(a); assert.equal(t.verification.completion.independently_verified, true); assert.equal(t.delivery.merge_receipt.method, 'merge'); assert.ok(h.projection.overview().tasks.by_state.completed === 1)
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM task_events WHERE json_extract(event_json,'$.owner_action_id') IS NOT NULL").get().c, 1, 'exactly one owner action, and it was authenticated')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE status<>'sent'").get().c, 0); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE state IN ('claimed','sending')").get().c, 0)
  // D3.6 formal closure (doc 77): before, `0 closed`. A complete simulated delivery still closes NO gate: afterwards the closed set is exactly the reviewed D3.6 set and nothing is active
  assert.equal(h.projection.overview().activation.v3_active, false); const { GATES } = await import('../orchestrator/activation-gates.mjs'); const { APPROVED_CLOSED, closedIds } = await import('./d36-closure-fixture.mjs'); assert.deepEqual(closedIds(GATES), [...APPROVED_CLOSED], 'simulation closes no gate'); assert.equal(h.projection.overview().activation.live_execution_allowed, false)
  void dash; h.close()
})
