// D3.8 test helpers (not a test file). Everything is SIMULATED: temp ledgers, the simulated GitHub + production world, generated TEST keys, a fake Telegram. No network, no real token.
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { observeAll } from '../ops/observer.mjs'
export * from './d37-helpers.mjs'
import { rh, api, st, tmp, toMergeEligible } from './d37-helpers.mjs'

/** A release harness + a READ-ONLY ledger handle + the shared projection over it (what the dashboard and the Telegram router consume). */
export async function opsHarness(o = {}) {
  const h = await rh(o)
  const ro = Ledger.openReadOnly(h.dirs.ledger, { clock: h.clock.now })
  const projection = createProjection({ ledger: ro, policy: h.policy, clock: h.clock.now, sensitivity: o.sensitivity ?? 'local' })
  const close = () => { ro.close(); h.close() }
  return { ...h, ro, projection, close, observe: () => observeAll(h.ledger, h.adapters, { now: h.clock.now() }) }
}
/** Drive everything (engine, delivery, merge, release) until the predicate holds. */
export const run = (h, until, maxRounds = 3000) => h.drive({ until, maxRounds })
export { rh, api, st, tmp, toMergeEligible }
