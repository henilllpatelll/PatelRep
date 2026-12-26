// Developer Harness V3 (V3 activation, Track C) — ISSUER AND CREDENTIAL CUSTODY BOUNDARIES for the live assembly (doc 63 §1).
//
// The controller process never holds a secret. What it holds per role is a SCOPE TOKEN: a frozen `{scope, handle_id, account_sid}` minted here, which a port accepts as its credential role and which names the broker /
// reader / supervisor account that owns the real secret. The transport for that port is the IPC client of that account; the secret never crosses into the controller (PortRuntime already never forwards it).
// This module enforces, before any assembly:
//   * a PROVISIONING RECORD (owner-produced in the D3.9-G host session): every role the assembly needs maps to an account SID; the brokers, the reader, the issuers and the worker are each a DIFFERENT account,
//     and none of them is the controller's own account (G-ISSUER-ACCOUNTS, G-WORKER-ACCOUNT, the B7 credential gates);
//   * no key or secret MATERIAL anywhere in the assembly configuration (a private key, a KeyObject, a token-shaped string under a secret-like name) — CUSTODY.SECRET_IN_CONTROLLER;
//   * a scope token is honoured only if minted here, for a provisioned role; a copy, a literal or a token for another role is refused by the port (role mismatch) or here (not minted).
// Pure: no imports, no I/O. The real provisioning record does not exist yet, so the real assembly refuses at CUSTODY.NOT_PROVISIONED.
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/

/** role -> the account class that must own it. Two roles of the same class may share an account ONLY where listed in SHAREABLE. */
export const ROLE_ACCOUNTS = Object.freeze({
  worker_supervisor: 'dh3-worker', review_supervisor: 'dh3-worker', delivery_verifier: 'dh3-reader', publisher: 'dh3-publisher', merge: 'dh3-merger', production_release: 'dh3-releaser',
  production_recovery: 'dh3-recovery', controller: 'dh3-controller', notifier: 'dh3-notifier',
  // Gamma E-5 (AC-2): the independent issuer custody classes (six, then Track 1: eight) — each its own account, never shared with another class or the controller (not in SHAREABLE). Delivery verification stays in dh3-reader.
  issuer_tests: 'dh3-iss-tests', issuer_independent_review: 'dh3-iss-review', issuer_security_review: 'dh3-iss-security', issuer_generation: 'dh3-iss-generation',
  issuer_restore_admission: 'dh3-iss-restore', issuer_revocation: 'dh3-iss-revocation',
  // Track 1 (owner decision): task_ingress and trusted_publisher each get their OWN issuer custody account (never the publisher broker account dh3-publisher, never another issuer class)
  issuer_task_ingress: 'dh3-iss-ingress', issuer_trusted_publisher: 'dh3-iss-publication',
  // Gamma E-13 (correction 2): the owner-run ACCEPTANCE principal — its own non-admin account holding no secret, never the controller and never a service account; services accept an owner-signed acceptance
  // grant only from this SID, at their separate acceptance surface (transports/acceptance-service.mjs). It owns no port.
  acceptance_client: 'dh3-acceptance',
})
/** Gamma E-5 (AC-2): the issuer custody roles every live provisioning record must list (live-assembly.mjs refuses a record without them). */
export const ISSUER_CUSTODY_ROLES = Object.freeze(['issuer_tests', 'issuer_independent_review', 'issuer_security_review', 'issuer_generation', 'issuer_restore_admission', 'issuer_revocation', 'issuer_task_ingress', 'issuer_trusted_publisher'])
/** evidence-issuing identity -> the custody role (account) whose service holds its key; the reader's delivery_verifier key stays with dh3-reader */
export const ISSUER_ROLE_OF_IDENTITY = Object.freeze({ orchestrator: 'issuer_tests', independent_reviewer: 'issuer_independent_review', security_reviewer: 'issuer_security_review', task_ingress: 'issuer_task_ingress', trusted_publisher: 'issuer_trusted_publisher', delivery_verifier: 'delivery_verifier' })
/**
 * classes whose roles legitimately run in ONE account (the worker supervisor runs both session kinds inside the isolated VM). V3 activation (notifier custody reconciliation): the notifier is its OWN account class
 * `dh3-notifier` holding the bot token; doc 63 §1/§8 had the controller hold it, which contradicted "the controller process never holds a secret" (CUSTODY.SECRET_IN_CONTROLLER). The controller holds only a scope token.
 */
const SHAREABLE = Object.freeze({ 'dh3-worker': true, 'dh3-controller': true })
const SECRET_NAME = /(^|_)(secret|token|password|passphrase|private_?key|client_?secret|api_?key|pat|cookie|session_?key)$/i
const SECRET_VALUE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|^gh[pousr]_[A-Za-z0-9._~+/=-]{20,}$|^github_pat_[A-Za-z0-9_]{20,}$|^sk-[A-Za-z0-9-]{20,}$|^xox[abp]-|^\d{6,12}:[A-Za-z0-9_-]{30,}$/

/** @returns {string[]} CUSTODY.SECRET_IN_CONTROLLER:<path> for every secret-shaped value or KeyObject in `value` (bounded walk; cycles and exotic objects are reported, never followed). */
export function secretMaterialProblems(value, { maxNodes = 5000 } = {}) {
  const out = []; const seen = new Set(); let n = 0
  const walk = (v, p) => {
    if (n++ > maxNodes) { out.push('CUSTODY.CONFIGURATION_TOO_LARGE'); return }
    if (typeof v === 'string') { if (SECRET_VALUE.test(v)) out.push(`CUSTODY.SECRET_IN_CONTROLLER:${p.slice(0, 60)}`); return }
    if (v === null || typeof v !== 'object') return
    if (seen.has(v)) return; seen.add(v)
    if (v?.constructor?.name === 'KeyObject' || (typeof v.export === 'function' && typeof v.asymmetricKeyType === 'string')) { out.push(`CUSTODY.SECRET_IN_CONTROLLER:${p.slice(0, 60)}`); return }
    if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) return
    for (const [k, x] of Object.entries(v)) { if (SECRET_NAME.test(k) && typeof x === 'string' && x.length > 0) out.push(`CUSTODY.SECRET_IN_CONTROLLER:${`${p}.${k}`.slice(0, 60)}`); else walk(x, `${p}.${k}`) }
  }
  walk(value, '$'); return [...new Set(out)]
}

/**
 * Validate the owner's provisioning record against the roles the assembly needs.
 * @param {{controller_sid:string, roles:Record<string,{account:string, sid:string, handle_id:string}>}|null} record
 * @param {string[]} needed  roles the assembled ports use
 * @returns {string[]} problems (empty = acceptable)
 */
export function provisioningProblems(record, needed) {
  if (!plain(record) || !plain(record.roles) || typeof record.controller_sid !== 'string') return ['CUSTODY.NOT_PROVISIONED']
  const p = []; if (!SID.test(record.controller_sid)) p.push('CUSTODY.CONTROLLER_SID_MALFORMED')
  const byClass = new Map()
  for (const role of needed) {
    const r = record.roles[role]; const cls = ROLE_ACCOUNTS[role]
    if (!cls) { p.push(`CUSTODY.ROLE_UNKNOWN:${String(role).slice(0, 30)}`); continue }
    if (!plain(r)) { p.push(`CUSTODY.ROLE_NOT_PROVISIONED:${role}`); continue }
    if (r.account !== cls) p.push(`CUSTODY.ROLE_WRONG_ACCOUNT:${role}`)
    if (!SID.test(r.sid ?? '')) p.push(`CUSTODY.ROLE_SID_MALFORMED:${role}`)
    if (typeof r.handle_id !== 'string' || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(r.handle_id)) p.push(`CUSTODY.ROLE_HANDLE_MALFORMED:${role}`)
    if (cls !== 'dh3-controller' && r.sid === record.controller_sid) p.push(`CUSTODY.ROLE_IN_CONTROLLER_ACCOUNT:${role}`)
    if (cls === 'dh3-controller' && r.sid !== record.controller_sid) p.push(`CUSTODY.CONTROLLER_ROLE_ELSEWHERE:${role}`)
    if (!byClass.has(cls)) byClass.set(cls, new Set()); byClass.get(cls).add(r.sid)
  }
  for (const [cls, sids] of byClass) if (sids.size > 1 && !SHAREABLE[cls]) p.push(`CUSTODY.CLASS_SPLIT:${cls}`) // one class, one account
  const owner = new Map() // sid -> class: two DIFFERENT classes may never share one account (a broker in the reader's account, a publisher in the merger's ...)
  for (const [cls, sids] of byClass) for (const s of sids) { if (owner.has(s) && owner.get(s) !== cls) p.push(`CUSTODY.ACCOUNT_SHARED:${owner.get(s)}+${cls}`); owner.set(s, cls) }
  return [...new Set(p)]
}

const MINTED = new WeakMap() // token -> role
/** The custody object of one assembly. It holds scope tokens, never secrets. */
export class CredentialCustody {
  #tokens = new Map()
  /** @param {{record:object, needed:string[]}} o */
  constructor({ record, needed }) {
    const p = provisioningProblems(record, needed); if (p.length) throw Object.assign(new Error(p[0]), { code: p[0], problems: p })
    for (const role of needed) { const r = record.roles[role]; const t = Object.freeze({ scope: role, handle_id: r.handle_id, account_sid: r.sid }); MINTED.set(t, role); this.#tokens.set(role, t) }
    Object.freeze(this)
  }
  /** @returns {object} the frozen scope token of `role` (throws CUSTODY.ROLE_NOT_PROVISIONED for any other role). */
  credentialFor(role) { const t = this.#tokens.get(role); if (!t) throw Object.assign(new Error('CUSTODY.ROLE_NOT_PROVISIONED'), { code: 'CUSTODY.ROLE_NOT_PROVISIONED' }); return t }
  roles() { return [...this.#tokens.keys()] }
}
/** Is `t` a scope token minted by a CredentialCustody (for `role`, when given)? */
export const isCustodyToken = (t, role) => MINTED.has(t) && (role === undefined || MINTED.get(t) === role)
