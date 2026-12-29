// Developer Harness V3 (D3.9-C / D3.9-D) — the FAIL-CLOSED live launcher composition gate. It is the single place a future live controller assembly must pass, and today it can never succeed.
//
// Residual R-56 / F-6: the controllers accept injected `evaluateFn`, `View`, `validateEvidence`, a proposal reducer, an owner-action verifier, test activations and a configuration-supplied exclusion; those
// exist for the labelled simulation and proposal configurations. A LIVE assembly must refuse every one of them and take its exclusion only from trusted OS-lock code. This module states that rule as code:
//   * the start milestone must be active (doc 94): its gates satisfied (activation-gates.mjs is data the owner changes by reviewed commit; nothing here can supply another register) and a current owner-signed record;
//   * no injection point may be supplied at all (FORBIDDEN_INJECTION) — not even `undefined`-valued keys are trusted to mean "not supplied" — and every option outside LIVE_OPTION_KEYS is refused (deny by default);
//   * no fixture configuration crosses into operational startup: an in-memory ledger, any path under the OS temp directory, a `simulated` mode or adapter, or a fixture opt-out is refused;
//   * the exclusion comes only from acquireOsExclusion() (trusted-exclusion.mjs), which returns ONLY the os_lock this process armed from the reviewed native helper under the signed policy, while it still
//     verifies (Gamma E-3; G-CONTROLLER-EXCLUSION); otherwise EXCLUSION.OS_LOCK_NOT_HELD / EXCLUSION.OS_LOCK_LOST.
// V3 activation Track C: after these checks the composition is handed to the LIVE ASSEMBLY (live-assembly.mjs, real environment only), which builds the live session adapter, the independent review sessions, the
// worker admission, the custody boundary, the broker effect transport and the owner notifier — and refuses on every real condition that is not met (activation register, the OS lock from the reviewed native helper,
// the runtime pin, the account-provisioning record, the worker pin, reviewed transports). The former unconditional LIVE.ASSEMBLY_NOT_IMPLEMENTED is replaced by those concrete refusals; nothing is relaxed. The
// exclusion is never taken from the options (FORBIDDEN_INJECTION): only acquireOsExclusion() can supply it.
import os from 'node:os'
import path from 'node:path'
import { acquireOsExclusion } from '../exclusion/trusted-exclusion.mjs'
import { START_MILESTONE, milestoneState, refusalsOf } from '../milestone-state.mjs'
import { assembleLive } from './live-assembly.mjs'

export const FORBIDDEN_INJECTION = Object.freeze(['evaluateFn', 'View', 'validateEvidence', 'exclusion', 'proposalReducer', 'ownerActionVerifier', 'testActivation', 'activate', 'authority', 'extraKeys', 'gates', 'clock'])
const FIXTURE_PATH_KEYS = Object.freeze(['ledgerFile', 'root', 'stateDir', 'keyDir', 'issuerStoreDir', 'backupDir'])
/** the owner-supplied assembly inputs (each validated by the assembly itself; none of them can supply an exclusion, a register, an evaluator or a fixture) */
// Gamma E-3 (AC-4): `policy` (a SIGNED policy) is the only source of the runtime pin, worker pin, provisioning record and transport pins; naming one of those directly is constructor-selected authority and is
// refused by the assembly (ASSEMBLY.CONSTRUCTOR_AUTHORITY_REFUSED:<k>), so they stay deliberately accepted option NAMES here and are passed through to be refused there.
const ASSEMBLY_INPUT_KEYS = Object.freeze(['policy', 'runtime', 'effectGate', 'transports', 'fence', 'containment', 'activation', 'provisioning', 'workerPin', 'services'])
/** DENY BY DEFAULT: the only option names a live configuration may carry. Anything else — including every fixture / test opt-out of the ledger or the harness — is LIVE.UNKNOWN_OPTION (never named here). */
export const LIVE_OPTION_KEYS = Object.freeze(['mode', 'simulated', 'adapters', ...FIXTURE_PATH_KEYS, ...ASSEMBLY_INPUT_KEYS])

/** @param {object} options  the requested live configuration  @returns {{ok:false, problems:string[]}|{ok:true, assembly:object}}  never ok while any real condition is unmet (today: always refused) */
export function composeLive(options = {}) {
  const problems = []; const o = options && typeof options === 'object' ? options : {}
  problems.push(...refusalsOf(milestoneState(START_MILESTONE, o.activation)))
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
  const parts = { mode: o.mode, ledgerFile: o.ledgerFile, exclusion: ex.ok ? ex.exclusion : undefined, ...Object.fromEntries(ASSEMBLY_INPUT_KEYS.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]])) }
  const a = assembleLive(parts); if (!a.ok) problems.push(...a.problems.filter((x) => !problems.includes(x)))
  return problems.length ? { ok: false, problems } : { ok: true, assembly: a.assembly }
}
