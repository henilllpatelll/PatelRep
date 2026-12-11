// D3.9-R2 R3 — release liveness (M1), SIMULATED.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rh, api, st, stopped } from './d37-helpers.mjs'

test('M1 (reviewer: clearStall() before every insert restarted the wait, it never escalated): a planner UNIQUE-conflict wait ESCALATES within its bound — recorded, owner-visible, never silent', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merge_eligible' || stopped(h, a), maxRounds: 2500 }); assert.equal(st(h, a), 'merge_eligible')
  const real = h.ledger.db.prepare; const stalled = () => !!real("SELECT 1 x FROM recovery_history WHERE kind='release_plan_stalled'").get()
  h.ledger.db.prepare = (sql) => (/^INSERT INTO releases\(/.test(sql) ? { run: () => { throw new Error('UNIQUE constraint failed: releases (forced: production owned)') } } : real(sql)) // fault injection: the planned release can never be written
  try { await h.drive({ until: stalled, maxRounds: 4000 }) } finally { h.ledger.db.prepare = real }
  assert.equal(stalled(), true, 'the UNIQUE-conflict wait escalated (release_plan_stalled recorded)')
  assert.equal(real("SELECT COUNT(*) n FROM releases").get().n, 0, 'nothing was planned around the conflict'); h.close()
})
