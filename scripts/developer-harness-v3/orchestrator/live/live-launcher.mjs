// Developer Harness V3 (D3.9-C / D3.9-D) — the FAIL-CLOSED live launcher composition gate. It is the single place a future live controller assembly must pass, and today it can never succeed.
//
// Residual R-56 / F-6: the controllers accept injected `evaluateFn`, `View`, `validateEvidence`, a proposal reducer, an owner-action verifier, test activations and a configuration-supplied exclusion; those
// exist for the labelled simulation and proposal configurations. A LIVE assembly must refuse every one of them and take its exclusion only from trusted OS-lock code. This module states that rule as code:
//   * every activation gate must be closed (activation-gates.mjs is data the owner changes by reviewed commit; nothing here can supply another register);
//   * no injection point may be supplied at all (FORBIDDEN_INJECTION) — not even `undefined`-valued keys are trusted to mean "not supplied" — and every option outside LIVE_OPTION_KEYS is refused (deny by default);
//   * no fixture configuration crosses into operational startup: an in-memory ledger, any path under the OS temp directory, a `simulated` mode or adapter, or a fixture opt-out is refused;
//   * the exclusion comes only from acquireOsExclusion() (trusted-exclusion.mjs), which FAILS CLOSED until a reviewed kernel-lifetime mechanism exists (G-CONTROLLER-EXCLUSION).
// Even when every check passes, the composition answers LIVE.ASSEMBLY_NOT_IMPLEMENTED: no live session adapter, remote reader, publisher, merger, releaser or recovery adapter is assembled in D3.9
// (G-LIVE-ADAPTER, G-REMOTE-READER, G-PRODUCTION-READER, the credential gates). It constructs nothing and touches no network, process or credential.
import os from 'node:os'
import path from 'node:path'
import { GATES, liveExecutionAllowed } from '../activation-gates.mjs'
import { acquireOsExclusion } from '../exclusion/trusted-exclusion.mjs'

export const FORBIDDEN_INJECTION = Object.freeze(['evaluateFn', 'View', 'validateEvidence', 'exclusion', 'proposalReducer', 'ownerActionVerifier', 'testActivation', 'activate', 'authority', 'extraKeys', 'gates', 'clock'])
const FIXTURE_PATH_KEYS = Object.freeze(['ledgerFile', 'root', 'stateDir', 'keyDir', 'issuerStoreDir', 'backupDir'])
/** DENY BY DEFAULT: the only option names a live configuration may carry. Anything else — including every fixture / test opt-out of the ledger or the harness — is LIVE.UNKNOWN_OPTION (never named here). */
export const LIVE_OPTION_KEYS = Object.freeze(['mode', 'simulated', 'adapters', ...FIXTURE_PATH_KEYS])

/** @param {object} options  the requested live configuration  @returns {{ok:false, problems:string[]}}  never ok in D3.9 */
export function composeLive(options = {}) {
  const problems = []; const o = options && typeof options === 'object' ? options : {}
  const g = liveExecutionAllowed(GATES); if (!g.allowed) problems.push(`ACTIVATION.GATES_OPEN:${g.open.length}`)
  for (const k of FORBIDDEN_INJECTION) if (Object.hasOwn(o, k)) problems.push(`LIVE.INJECTION_REFUSED:${k}`)
  for (const k of Object.keys(o)) if (!LIVE_OPTION_KEYS.includes(k) && !FORBIDDEN_INJECTION.includes(k)) problems.push(`LIVE.UNKNOWN_OPTION:${String(k).slice(0, 40)}`)
  if (o.simulated === true || o.mode === 'simulated' || o.mode === undefined) problems.push('LIVE.MODE_NOT_LIVE')
  const tmp = path.resolve(os.tmpdir()).toLowerCase()
  for (const k of FIXTURE_PATH_KEYS) {
    if (!Object.hasOwn(o, k)) continue; const v = o[k]
    if (typeof v !== 'string' || v === '' || v === ':memory:' || !path.isAbsolute(v) || path.resolve(v).toLowerCase().startsWith(tmp)) problems.push(`LIVE.FIXTURE_PATH:${k}`)
  }
  for (const [name, a] of Object.entries(o.adapters ?? {})) if (!a || a.simulated === true || a.kind === 'simulated' || /SIMULATED/i.test(String(a.label ?? ''))) problems.push(`LIVE.SIMULATED_ADAPTER:${name}`)
  const ex = acquireOsExclusion(); if (!ex.ok) problems.push(ex.code)
  problems.push('LIVE.ASSEMBLY_NOT_IMPLEMENTED')
  return { ok: false, problems }
}
