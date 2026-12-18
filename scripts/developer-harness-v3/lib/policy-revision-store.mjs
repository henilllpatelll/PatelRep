// Developer Harness V3 (Gamma Session 8, A1 — the P12r3 rollback requirement made real). A consumer of the signed policy (an issuer process, the controller) keeps the LAST ACCEPTED signed revision
// ({revision, sequence}) in its OWN account state (write-temp + fsync + rename, lib/atomic.mjs) and loads every envelope through authority/contract.mjs loadSignedPolicy WITH it as `previous`: the same statement
// again (a restart) or exactly the next one is accepted; an older revision (one that may still trust a removed or revoked key), a skipped one or a fork is refused. The stored state is advanced only by an accepted
// newer revision. No new bootstrap authority: a missing state is accepted only for the exact {revision, sequence} the OWNER's out-of-band configuration pins (the same owner-controlled config that already pins the
// trust root and the revision); a corrupt or unwritable state is refused.
import { atomicWriteJson, readJsonState } from './atomic.mjs'
import { loadSignedPolicy } from '../authority/contract.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const pin = (v) => v !== null && typeof v === 'object' && HEX64.test(v.revision ?? '') && Number.isSafeInteger(v.sequence) && v.sequence >= 1
const stateShape = (v) => pin(v) && Number.isSafeInteger(v.accepted_at) && Object.keys(v).sort().join() === 'accepted_at,revision,sequence'

/** @param {object} envelope  @param {{trustRoot:object, stateFile:string, bootstrap?:{revision:string, sequence:number}|null, now?:number}} o  @returns {{ok:true, policy:object}|{ok:false, problems:string[]}} */
export function loadAcceptedSignedPolicy(envelope, { trustRoot, stateFile, bootstrap = null, now = Date.now() } = {}) {
  if (typeof stateFile !== 'string' || !stateFile) return { ok: false, problems: ['POLICY.STATE_NOT_CONFIGURED'] }
  const st = readJsonState(stateFile, stateShape); let previous = null
  if (st.ok) previous = { revision: st.value.revision, sequence: st.value.sequence }
  else if (st.code !== 'STATE.ABSENT') return { ok: false, problems: ['POLICY.STATE_CORRUPT'] }
  else if (!pin(bootstrap)) return { ok: false, problems: ['POLICY.STATE_MISSING'] }
  const r = loadSignedPolicy(envelope, { trustRoot, previous, now }); if (!r.ok) return r
  if (previous === null && (r.policy.revision !== bootstrap.revision || r.policy.signed.sequence !== bootstrap.sequence)) return { ok: false, problems: ['POLICY.BOOTSTRAP_MISMATCH'] }
  if (previous === null || r.policy.signed.sequence > previous.sequence) {
    try { atomicWriteJson(stateFile, { revision: r.policy.revision, sequence: r.policy.signed.sequence, accepted_at: now }) } catch { return { ok: false, problems: ['POLICY.STATE_UNWRITABLE'] } }
  }
  return r
}
