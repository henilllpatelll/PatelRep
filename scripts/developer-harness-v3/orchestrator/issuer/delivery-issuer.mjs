// Developer Harness V3 (D3.6-K) — trusted DELIVERY issuers. Same rule as issuer-core.mjs: there is NO "sign this payload" operation. Every operation takes IDENTIFIERS and the issuer
// derives every signed fact itself: from its OWN read of the remote (the `reader`, outside the controller), a READ-ONLY handle on the controller's ledger, its pinned policy and the
// independently derived candidate facts. The controller can ask; it cannot tell an issuer what is true.
//
//   delivery_verifier  observe_intent · observe_delivery · observe_main · ci_failure_details · issue_ci_gate · issue_ci_failure_diagnosis · issue_staging_admission ·
//                      issue_staging_gate · issue_delivery_verification            (the authenticated remote reader + CI/staging/delivery verifier)
//   trusted_publisher  issue_publication_receipt                                 (receipt only from an authenticated read of the pushed ref and PR, never from a model claim)
//   task_ingress       issue_task_authority                                      (SIMULATED owner-task ingress: real ingress needs authenticated owner channels, G-OWNER-ACTION-EVIDENCE)
//
// Residual, recorded under G-ISSUER-INDEPENDENT-FACTS: the issuers still read controller-written ledger rows for TASK facts (candidate record, delivery branch, the intent's recorded
// parameters). REMOTE facts — what GitHub shows — come only from the reader. In this phase the reader is the simulator; a live reader with its own read-only credential, running as
// its own OS account (G-ISSUER-ACCOUNTS), is an activation prerequisite.
import { DatabaseSync } from 'node:sqlite'
import { createHash, createPublicKey, randomBytes, sign as edSign, verify as edVerify } from 'node:crypto'
import { isSatisfying, signingMessage } from '../../authority/evidence.mjs'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { loadSigningKey } from './key-custody.mjs'
import { OBSERVATION_SCHEMA, observationMessage } from '../delivery/observation.mjs'
import { authorityOf } from '../ledger/evidence-store.mjs'
import { ciState, stagingGate, WORKFLOWS } from '../delivery/required-checks.mjs'
import { diagnose } from '../delivery/diagnostics.mjs'
import { latestStagingDispatch } from '../delivery/staging-binding.mjs'
import { observeEffect } from '../delivery/effect-subjects.mjs'
import { branchFor } from '../delivery/state.mjs'
import { acquisitionOf, checkIssuerParams, isReaderFactSource, isReaderGitFacts, isReaderView, viewProvenance } from '../reader/reader-facts.mjs'
import { p10BlobFor } from '../release/release-contract.mjs'
import { PACKAGE_DOMAIN } from '../delivery/approval.mjs'
import { MILESTONE_CEILING, classOf, documentClassOfDomain, withinCeiling } from '../milestones.mjs'

export const DELIVERY_OPS = Object.freeze({
  delivery_verifier: Object.freeze(['observe_intent', 'observe_delivery', 'observe_main', 'observe_merge_strategy', 'ci_failure_details', 'staging_failure_details', 'issue_ci_gate', 'issue_ci_failure_diagnosis', 'issue_staging_admission', 'issue_staging_gate', 'issue_delivery_verification']),
  trusted_publisher: Object.freeze(['issue_publication_receipt']),
  task_ingress: Object.freeze(['issue_task_authority']),
})
export { PACKAGE_DOMAIN }
export const PUBLISHER_AUTHOR = 'patelrep-v3-publisher[bot]'
const TTL_MS = { publication_receipt: 6 * 3600_000, ci_gate: 6 * 3600_000, staging_gate: 6 * 3600_000, delivery_verification: 3600_000, task_authority: 24 * 3600_000, ci_failure_diagnosis: 30 * 60_000, staging_admission: 15 * 60_000 }
const refuse = (code, ...more) => ({ ok: false, code, more })
/** D3.7: the ONLY signing domains an extension may use (signed release documents). Never the observation, evidence or delivery-package domains: those stay with this class's own ops. */
export const EXTENSION_DOMAINS = Object.freeze(['merge-receipt', 'release-decision', 'release-admission', 'release-receipt', 'production-verification', 'recovery-admission', 'recovery-receipt'].map((d) => `patelrep-developer-harness-v3-${d}\n`))
/**
 * D3.9 R-52 — the PER-OPERATION signing allowlist for extension operations, owned by the issuer (an extension declares which ops it handles but can never widen what an op may sign). Each op may emit
 * only the evidence types listed, sign only the document domains listed, and produce a signed observation only when `observation` is true. An extension op without an entry is refused before it runs.
 * The CONCENTRATION of all these types in the one reader key (doc 47 R-52 / F-8) is an owner decision at P8 review and an issuer-account question (G-ISSUER-ACCOUNTS); this table bounds a buggy or
 * confused op, not a compromised in-process extension (which sits inside the signer's process until the reader runs as its own account).
 */
const DOC = (k) => `patelrep-developer-harness-v3-${k}\n`
export const EXTENSION_GRANTS = Object.freeze({
  issue_merge_receipt: Object.freeze({ evidence: Object.freeze(['merge_receipt']), domains: Object.freeze([DOC('merge-receipt')]), observation: false }),
  observe_merge_order: Object.freeze({ evidence: Object.freeze([]), domains: Object.freeze([]), observation: true }),
  observe_restore_seal: Object.freeze({ evidence: Object.freeze([]), domains: Object.freeze([]), observation: true, restoreSeals: true, checkpoints: true }), // D3.9-R2: checkpoints are READ (rewind check), never written here
  observe_ledger_checkpoint: Object.freeze({ evidence: Object.freeze([]), domains: Object.freeze([]), observation: true, checkpoints: true }),
  issue_release_decision: Object.freeze({ evidence: Object.freeze(['release_decision']), domains: Object.freeze([DOC('release-decision')]), observation: false }),
  observe_production: Object.freeze({ evidence: Object.freeze([]), domains: Object.freeze([]), observation: true }),
  issue_release_admission: Object.freeze({ evidence: Object.freeze(['release_admission']), domains: Object.freeze([DOC('release-admission')]), observation: false }),
  issue_release_receipt: Object.freeze({ evidence: Object.freeze(['release_receipt']), domains: Object.freeze([DOC('release-receipt')]), observation: false }),
  issue_production_verification: Object.freeze({ evidence: Object.freeze(['production_verification']), domains: Object.freeze([DOC('production-verification')]), observation: false }),
  issue_recovery_admission: Object.freeze({ evidence: Object.freeze(['recovery_admission']), domains: Object.freeze([DOC('recovery-admission')]), observation: false }),
  issue_recovery_receipt: Object.freeze({ evidence: Object.freeze(['recovery_receipt']), domains: Object.freeze([DOC('recovery-receipt')]), observation: false }),
})
const idOf = (x) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(x)
const h = (s) => createHash('sha256').update(s).digest('hex')
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

export class DeliveryIssuer {
  /** @param {{identity:string, keyId:string, keyDir:string, ledger:object, policy:object, reader:{view:Function, jobLog:Function}, facts:{candidate:Function}, clock?:Function, storeFile:string}} o  `ledger` MUST be read-only. */
  /** `extensions` (D3.7): [{ops:{identity:[op]}, handle(op, params, capability)}] — further READER operations built on the SAME derivation, signing and emission rules (no sign-this operation). */
  /**
   * V3 activation WP-D (G-ISSUER-INDEPENDENT-FACTS): `independentFacts: true` = the reader-account configuration (issuer/independent-issuer.mjs always sets it). Then (1) `reader` must be a reader fact source and
   * `facts` the reader's own git facts (reader/reader-facts.mjs brands; a controller-built look-alike refuses construction); (2) every remote fact is read from a branded reader view; (3) a request carries identifiers
   * only (checkIssuerParams: a view, a check list, a SHA, a branch or any object is a controller-supplied fact and is refused); (4) the delivery branch is RE-DERIVED from the task id (branchFor) and a ledger row that
   * names another branch is refused. `checkpointStore` = the reader's durable, rollback-refusing checkpoint store (issuer/checkpoint-signer.mjs); absent = the issuer's own table (unchanged).
   */
  constructor({ identity, keyId, keyDir, ledger, policy, reader, facts, clock = Date.now, storeFile, extensions = [], p10WorkflowBlobs = null, restoreAuthorities = [], revocationWitness = null, restoreEpochWitness = null, independentFacts = false, checkpointStore = null }) {
    if (independentFacts === true && !isReaderFactSource(reader)) throw Object.assign(new Error('ISSUER.READER_NOT_INDEPENDENT'), { code: 'ISSUER.READER_NOT_INDEPENDENT' })
    if (independentFacts === true && !isReaderGitFacts(facts)) throw Object.assign(new Error('ISSUER.FACTS_NOT_INDEPENDENT'), { code: 'ISSUER.FACTS_NOT_INDEPENDENT' })
    if (checkpointStore !== null && (typeof checkpointStore?.latest !== 'function' || typeof checkpointStore?.put !== 'function')) throw Object.assign(new Error('ISSUER.CHECKPOINT_STORE_INVALID'), { code: 'ISSUER.CHECKPOINT_STORE_INVALID' })
    this.independentFacts = independentFacts === true; this.checkpointStore = checkpointStore
    // D3.9-R A4: `restoreAuthorities` = the PINNED public keys of the independent restore admission authority (none = no restore is ever sealed: fail closed); `revocationWitness(ledgerIdentity)` = a read of the external witness
    // D3.9-R2 (H3): `restoreEpochWitness(ledgerIdentity)` = the restore authority's SIGNED statement of the highest sequence it ever admitted (verified by the reader against the same pinned keys); none = no restored ledger is ever sealed
    this.restoreAuthorities = Object.freeze([...restoreAuthorities].map((a) => Object.freeze({ key_id: a.key_id, public_key: a.public_key }))); this.revocationWitness = typeof revocationWitness === 'function' ? revocationWitness : null
    this.restoreEpochWitness = typeof restoreEpochWitness === 'function' ? restoreEpochWitness : null
    if (!DELIVERY_OPS[identity]) throw new Error('ISSUER.IDENTITY_HAS_NO_OPERATIONS')
    // D3.9-R A9 (REL-3): the fence pin is DERIVED from the release contract the reader extension was built with; an explicit pin that disagrees with it (or two extensions that disagree) refuses construction
    const pins = extensions.map((e) => e?.p10WorkflowBlobs).filter(Array.isArray).map((a) => [...a].sort().join(','))
    if (p10WorkflowBlobs !== null) pins.push([...p10WorkflowBlobs].sort().join(','))
    if (new Set(pins).size > 1) throw Object.assign(new Error('ISSUER.P10_PIN_INCONSISTENT'), { code: 'ISSUER.P10_PIN_INCONSISTENT' })
    const pin = p10WorkflowBlobs ?? extensions.map((e) => e?.p10WorkflowBlobs).find(Array.isArray) ?? []
    Object.assign(this, { identity, keyId, keyDir, ledger, policy, reader, facts, clock, extensions: Object.freeze([...extensions]), p10WorkflowBlobs: Object.freeze([...pin]) })
    this.store = new DatabaseSync(storeFile)
    this.store.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS issued (subject_key TEXT PRIMARY KEY, evidence_id TEXT NOT NULL, envelope_json TEXT NOT NULL, issued_at INTEGER NOT NULL) STRICT')
    // D3.9 R-50: the signed DOCUMENT an envelope was issued for is stored with it (same transaction), so a duplicate emission re-serves the envelope TOGETHER WITH ITS OWN document (never a newer document that cannot be linked to it)
    this.store.exec('CREATE TABLE IF NOT EXISTS issued_documents (evidence_id TEXT PRIMARY KEY, document_json TEXT NOT NULL) STRICT')
    // D3.9 F-1: the signed restore seals (ONE per restore epoch; the first request for an epoch IS the seal — the controller can never obtain a "fresher" one)
    this.store.exec('CREATE TABLE IF NOT EXISTS restore_seals (epoch TEXT PRIMARY KEY, envelope_json TEXT NOT NULL, sealed_at INTEGER NOT NULL) STRICT')
    // D3.9-R A4: the reader's inventory of the complete authority state for each sealed epoch (committed to by the signed seal's inventory_digest)
    this.store.exec('CREATE TABLE IF NOT EXISTS restore_seal_inventories (epoch TEXT PRIMARY KEY, inventory_json TEXT NOT NULL) STRICT')
    // D3.9: the reader's freshness-witness checkpoints (strictly increasing checkpoint_seq; the reader never signs a ledger whose authority position went backwards)
    this.store.exec('CREATE TABLE IF NOT EXISTS ledger_checkpoints (checkpoint_seq INTEGER PRIMARY KEY, authority_seq INTEGER NOT NULL, ledger_identity TEXT NOT NULL, envelope_json TEXT NOT NULL) STRICT')
    // Gamma review C-5: every production-effect read this reader signed, ONE row per (intent, acquisition) — the acquisition is the successful remote read the view came from, never the signing. Absence is attested
    // only from these rows: each counted read keeps the exact admission and fence it saw; re-signing a cached view adds no row; a present / conflict ever seen withdraws every attestation for the intent.
    this.store.exec('CREATE TABLE IF NOT EXISTS production_reads (intent_id TEXT NOT NULL, acquisition_id TEXT NOT NULL, acquired_at INTEGER NOT NULL, state TEXT NOT NULL, admission_digest TEXT, valid_until INTEGER, blob_sha TEXT, workflow TEXT, PRIMARY KEY (intent_id, acquisition_id)) STRICT')
  }
  close() { this.store.close() }

  /**
   * Doc 94 D6 — the highest milestone this issuer serves, per KIND of question ('issuer_operation', 'evidence', 'document', 'action'). Only a SUBCLASS is ever asked (the simulation: orchestrator/sim/sim-issuer.mjs, and tests);
   * the exact class, the only one issuer/independent-issuer.mjs builds, reads MILESTONE_CEILING itself in #within, so neither an option nor a property set on the instance raises it.
   */
  ceilingFor(_kind) { return MILESTONE_CEILING }
  #within(kind, cls) { return withinCeiling(cls, Object.getPrototypeOf(this) === DeliveryIssuer.prototype ? MILESTONE_CEILING : this.ceilingFor(kind)) }

  async handle(op, params = {}) {
    const ext = this.extensions.find((e) => e.ops?.[this.identity]?.includes(op))
    if (!DELIVERY_OPS[this.identity].includes(op) && !ext) return refuse('ISSUER.OPERATION_NOT_PERMITTED_FOR_IDENTITY')
    const grant = ext ? EXTENSION_GRANTS[op] : null; if (ext && !grant) return refuse('ISSUER.EXTENSION_OP_NOT_GRANTED')
    if (!this.#within('issuer_operation', classOf('issuer_operation', op))) return refuse('MILESTONE.ABOVE_CEILING') // doc 94 D6: whatever the policy, the grant table or an extension says; also an operation that only signs an observation
    if (this.independentFacts) { const pc = checkIssuerParams(op, params); if (!pc.ok) return refuse(pc.code, pc.key ?? null) } // WP-D: identifiers only; a controller can name WHAT to look at, never what is true
    try {
      if (ext) return await ext.handle(op, params, this.#capability(op, grant))
      const fn = this[`op_${op}`]; return fn ? await fn.call(this, params) : refuse('ISSUER.UNKNOWN_OPERATION')
    } catch (e) { return refuse(e?.rate_limited ? 'GITHUB.RATE_LIMITED' : 'ISSUER.INTERNAL_ERROR', String(e?.code ?? e?.message ?? '').slice(0, 60), e?.reset_at ?? null) }
  }
  /** What an extension may use: the issuer's own derivations, signing (domain-separated) and the single-emission rule. No raw key, no write handle on the controller's ledger. */
  /** D3.9 R-52: the capability is bound to ONE operation's grant (EXTENSION_GRANTS): emit only its evidence types, sign only its document domains, observe only if granted. Reading is not restricted. */
  #capability(op, grant) {
    const no = (code) => () => refuse(code)
    return Object.freeze({ identity: this.identity, keyId: this.keyId, policy: this.policy, ledger: this.ledger, reader: this.reader, facts: this.facts, clock: this.clock, op,
      task: (id, o) => this.#task(id, o), remote: (x) => this.#remote(x), ownedPr: (x, r) => this.#ownedPr(x, r), binds: (x) => this.#binds(x), candidateAgrees: (t, c, b) => this.#candidateAgrees(t, c, b),
      observation: grant.observation === true ? (f) => this.#observation(f) : no('ISSUER.OBSERVATION_NOT_GRANTED_FOR_OP'),
      emit: (type, key, t, fields) => (grant.evidence.includes(type) ? this.#emit(type, key, t, fields) : refuse('ISSUER.EVIDENCE_TYPE_NOT_GRANTED_FOR_OP')),
      emitDocument: (type, key, t, fields, bundle) => (grant.evidence.includes(type) ? this.#emit(type, key, t, fields, bundle) : refuse('ISSUER.EVIDENCE_TYPE_NOT_GRANTED_FOR_OP')),
      ownIssued: (type, key) => this.#ownIssued(type, key),
      checkpoints: grant.checkpoints === true ? Object.freeze({ latest: () => this.#cpLatest(), put: (details, env) => this.#cpPut(details, env) }) : null,
      restoreSeals: grant.restoreSeals === true ? Object.freeze({ get: (epoch) => this.#sealGet(epoch), latest: () => this.#sealLatest(), put: (epoch, env, at, inv) => this.#sealPut(epoch, env, at, inv), inventory: (epoch) => this.#sealInventory(epoch) }) : null,
      restoreAuthorities: grant.restoreSeals === true ? this.restoreAuthorities : Object.freeze([]), revocationWitness: grant.restoreSeals === true ? this.revocationWitness : null, restoreEpoch: grant.restoreSeals === true ? this.restoreEpochWitness : null,
      signDocument: (domain, doc) => { if (!EXTENSION_DOMAINS.includes(domain) || !grant.domains.includes(domain)) return refuse('ISSUER.DOMAIN_NOT_ALLOWED'); if (!this.#within('document', documentClassOfDomain(domain))) return refuse('MILESTONE.ABOVE_CEILING'); return this.#sign(Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8')) } })
  }
  /**
   * D3.9 R-58 — the issuer's OWN durable record that IT issued evidence of `type` for `subjectKey` (or one of its bounded successors `#rN`), read from the issuer's own store — never from the controller's ledger.
   * The stored envelope is re-verified (type, identity and Ed25519 signature under the ACTIVE policy key of this identity), so a row the store did not get from #emit is worthless. @returns {object|null} the payload.
   * Residual (G-ISSUER-ACCOUNTS): until the issuer runs as its own OS account, its store file is protected only by the same account boundary as the controller's ledger; the signature check bounds what a
   * writer without the key can achieve (no forged entry verifies), not what the key holder can.
   */
  #ownIssued(type, subjectKey) {
    if (typeof subjectKey !== 'string' || subjectKey.length > 400 || !Object.hasOwn(this.policy.contract.evidence_types, type)) return null
    const rows = this.store.prepare("SELECT envelope_json FROM issued WHERE subject_key=? OR (subject_key LIKE ? ESCAPE '\\' AND length(subject_key) <= ?)").all(subjectKey, `${subjectKey.replace(/[\\%_]/g, (c) => `\\${c}`)}#r%`, subjectKey.length + 4)
    for (const r of rows) {
      try {
        const env = JSON.parse(r.envelope_json); const p = env?.payload; const k = this.policy.trusted_keys[env?.signature?.key_id]
        if (!p || p.evidence_type !== type || p.issuer_identity !== this.identity || !k || k.identity !== this.identity || env.signature.alg !== 'ed25519') continue
        if (edVerify(null, signingMessage(p), createPublicKey({ key: Buffer.from(k.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(env.signature.value, 'base64'))) return p
      } catch { /* an unreadable entry proves nothing */ }
    }
    return null
  }

  // ------------------------------------------------------------------ shared derivations
  #key() {
    const key = this.policy.trusted_keys[this.keyId]; const now = this.clock()
    if (!key || key.identity !== this.identity || now < Date.parse(key.not_before) || now >= Date.parse(key.not_after)) return refuse('ISSUER.KEY_NOT_REGISTERED_OR_NOT_VALID')
    const k = loadSigningKey(this.keyDir, this.keyId); if (!k.ok) return refuse(k.code) // checked on EVERY signature: emergency deactivation is immediate
    return { ok: true, key: k.key, pub: createPublicKey({ key: Buffer.from(key.public_key, 'base64'), format: 'der', type: 'spki' }) }
  }
  #task(taskId, { observeOnly = false } = {}) {
    if (!idOf(taskId)) return refuse('ISSUER.BAD_REQUEST')
    const t = this.ledger.getTask(taskId); if (!t) return refuse('ISSUER.UNKNOWN_TASK')
    if (t.cancelled && !observeOnly) return refuse('ISSUER.TASK_CANCELLED') // evidence is never issued for a cancelled task; a READ-ONLY observation still is (it proves what is left running)
    if (t.policy_revision !== this.policy.revision) return refuse('ISSUER.POLICY_REVISION_MISMATCH')
    const c = this.ledger.currentCandidate(taskId); const d = this.ledger.delivery(taskId)
    if (this.independentFacts && d && d.branch !== branchFor(taskId)) return refuse('ISSUER.DELIVERY_BRANCH_NOT_DERIVED') // WP-D: the branch is re-derived from the task id; a row naming another branch is never followed
    return { ok: true, t, c: c && c.candidate_sha === t.head_sha ? c : null, d, base: this.ledger.currentBase(taskId) }
  }
  #candidateAgrees(t, c, base) {
    const f = this.facts.candidate({ repository: t.repository, base_sha: base, candidate_sha: c.candidate_sha })
    return !!f?.ok && f.candidate_sha === c.candidate_sha && f.tree_digest === c.tree_digest && f.patch_digest === c.patch_digest
  }
  #sign(message) { const k = this.#key(); if (!k.ok) return k; const value = edSign(null, message, k.key).toString('base64'); if (!edVerify(null, message, k.pub, Buffer.from(value, 'base64'))) return refuse('ISSUER.KEY_DOES_NOT_MATCH_POLICY'); return { ok: true, value } }
  /** A signed observation (verifier only). */
  #observation(fields) {
    const payload = { observation_id: `obs-${randomBytes(12).toString('hex')}`, reader_identity: 'delivery_verifier', repository: fields.repository, task_id: fields.task_id, subject: fields.subject, state: fields.state,
      observed_at: fields.acquisition ? fields.acquisition.acquired_at : this.clock(), read_id: fields.acquisition ? fields.acquisition.id : `read-${randomBytes(8).toString('hex')}`, policy_revision: this.policy.revision, // Gamma C-5: a read IS its acquisition
      ...(fields.intent_id ? { intent_id: fields.intent_id } : {}), ...(fields.params_digest ? { params_digest: fields.params_digest } : {}), ...(fields.candidate_sha ? { candidate_sha: fields.candidate_sha } : {}),
      ...(fields.remote_version != null ? { remote_version: String(fields.remote_version).slice(0, 80) } : {}), details: fields.details ?? {} }
    const s = this.#sign(observationMessage(payload)); if (!s.ok) return s
    return { ok: true, envelope: { schema: OBSERVATION_SCHEMA, version: 1, payload, signature: { alg: 'ed25519', key_id: this.keyId, value: s.value } } }
  }
  /** Evidence, at most once per subject while live (an expired one is re-issued under a successor subject; the controller accepts each nonce once). */
  #emit(type, subjectKey, t, fields, bundle = null) {
    if (!this.#within('evidence', classOf('evidence', type))) return refuse('MILESTONE.ABOVE_CEILING') // doc 94 D6: by TYPE, because the policy names issuers for M2 / M3 evidence too; before the store is read
    if (!Object.hasOwn(this.policy.contract.evidence_types, type)) return refuse('ISSUER.EVIDENCE_TYPE_NOT_IN_POLICY')
    if (!this.policy.contract.evidence_types[type].issuers.includes(this.identity)) return refuse('ISSUER.NOT_AN_ISSUER_OF_TYPE')
    let key = subjectKey
    for (let i = 0; ; i += 1) {
      if (i >= 8) return refuse('ISSUER.SUCCESSOR_BUDGET_EXHAUSTED') // bounded: the controller turns this into a technical suspension
      key = i === 0 ? subjectKey : `${subjectKey}#r${i}`
      const prior = this.store.prepare('SELECT envelope_json FROM issued WHERE subject_key=?').get(key); if (!prior) break
      const env = JSON.parse(prior.envelope_json)
      // F1 remediation (review M1): an unexpired envelope the controller's ledger has INVALIDATED (a withdrawn result) is never served again — recovery issues a SUCCESSOR subject from THIS read; an envelope the ledger has not seen, or still holds, is the same duplicate as before
      const inv = this.ledger.db.prepare('SELECT invalidated_at FROM evidence WHERE evidence_id=?').get(env.payload.evidence_id)
      if (Date.parse(env.payload.expires_at) > this.clock() && (!inv || inv.invalidated_at === null)) return { ok: true, duplicate: true, envelope: env, bundle: this.#keptBundle(env.payload.evidence_id) }
    }
    const now = this.clock(); const ttl = Math.min(TTL_MS[type] ?? 3600_000, this.policy.contract.evidence_types[type].max_ttl_seconds * 1000); const stamp = h(key)
    const payload = { evidence_id: `ev-${type}-${stamp.slice(0, 24)}`, evidence_type: type, issuer_identity: this.identity, task_id: t.task_id, repository: t.repository, policy_revision: this.policy.revision,
      issued_at: iso(now), expires_at: iso(now + ttl), nonce: `n-${randomBytes(16).toString('hex')}`, idempotency_id: fields.idempotency_id ?? `i-${stamp.slice(0, 32)}`, fencing_token: t.fencing_token, verdict: 'pass', ...fields }
    const s = this.#sign(signingMessage(payload)); if (!s.ok) return s
    const envelope = { schema: 'patelrep.developer-harness-v3.evidence', version: 1, payload, signature: { alg: 'ed25519', key_id: this.keyId, value: s.value } }
    // the envelope and the document it was issued for commit TOGETHER (a crash leaves both or neither)
    this.store.exec('BEGIN IMMEDIATE')
    try {
      this.store.prepare('INSERT INTO issued(subject_key,evidence_id,envelope_json,issued_at) VALUES (?,?,?,?)').run(key, payload.evidence_id, JSON.stringify(envelope), now)
      if (bundle) this.store.prepare('INSERT INTO issued_documents(evidence_id,document_json) VALUES (?,?)').run(payload.evidence_id, JSON.stringify(bundle))
      this.store.exec('COMMIT')
    } catch (e) { try { this.store.exec('ROLLBACK') } catch { /* already rolled back */ } throw e }
    return { ok: true, duplicate: false, envelope, bundle }
  }
  // D3.9-R2 (M3): the reader's stores distinguish CONFIRMED ABSENCE (null) from a read / parse failure or corrupt state, which THROWS `RESTORE.SEAL_STORE_UNREADABLE` / `WITNESS.CHECKPOINT_STORE_UNREADABLE` — the caller
  // refuses. Before, every failure returned null ("no seal / no checkpoint"), which skipped the latest-epoch guard and the rollback check (fail open).
  #storeRead(code, fn) { try { return fn() } catch { throw Object.assign(new Error(code), { code }) } }
  #cpLatest() { if (this.checkpointStore) return this.#storeRead('WITNESS.CHECKPOINT_STORE_UNREADABLE', () => this.checkpointStore.latest()); return this.#storeRead('WITNESS.CHECKPOINT_STORE_UNREADABLE', () => { const r = this.store.prepare('SELECT checkpoint_seq, authority_seq, ledger_identity FROM ledger_checkpoints ORDER BY checkpoint_seq DESC LIMIT 1').get(); if (r && (!Number.isSafeInteger(r.checkpoint_seq) || !Number.isSafeInteger(r.authority_seq) || typeof r.ledger_identity !== 'string')) throw new Error('corrupt'); return r ? { checkpoint_seq: r.checkpoint_seq, authority_seq: r.authority_seq, ledger_identity: r.ledger_identity } : null }) }
  #cpPut(d, env) { if (this.checkpointStore) { const r = this.checkpointStore.put(d, env); if (r?.ok !== true) throw Object.assign(new Error(r?.code ?? 'WITNESS.CHECKPOINT_NOT_PERSISTED'), { code: r?.code ?? 'WITNESS.CHECKPOINT_NOT_PERSISTED' }); return } this.store.prepare('INSERT INTO ledger_checkpoints(checkpoint_seq,authority_seq,ledger_identity,envelope_json) VALUES (?,?,?,?)').run(d.checkpoint_seq, d.authority_seq, d.ledger_identity, JSON.stringify(env)) }
  #sealGet(epoch) { return this.#storeRead('RESTORE.SEAL_STORE_UNREADABLE', () => { const r = this.store.prepare('SELECT envelope_json FROM restore_seals WHERE epoch=?').get(String(epoch)); return r ? JSON.parse(r.envelope_json) : null }) }
  /** The newest sealed epoch (by the ADMITTED restore sequence encoded in it, `a<seq>:<manifest>` — D3.9-R A4): the reader's monotone memory of what it has sealed. A row whose epoch it cannot parse, or an unreadable store, refuses. */
  #sealLatest() { return this.#storeRead('RESTORE.SEAL_STORE_UNREADABLE', () => { const rows = this.store.prepare('SELECT epoch, envelope_json FROM restore_seals').all().map((r) => { const m = /^a(\d+):/.exec(r.epoch); if (!m || !Number.isSafeInteger(Number(m[1]))) throw new Error('corrupt'); return { epoch: r.epoch, seq: Number(m[1]), envelope: JSON.parse(r.envelope_json) } }); return rows.sort((a, b) => b.seq - a.seq)[0] ?? null }) }
  #sealPut(epoch, envelope, at, inventory) {
    this.store.exec('BEGIN IMMEDIATE')
    try { this.store.prepare('INSERT OR IGNORE INTO restore_seals(epoch,envelope_json,sealed_at) VALUES (?,?,?)').run(String(epoch), JSON.stringify(envelope), at); if (inventory) this.store.prepare('INSERT OR IGNORE INTO restore_seal_inventories(epoch,inventory_json) VALUES (?,?)').run(String(epoch), JSON.stringify(inventory)); this.store.exec('COMMIT') } catch (e) { try { this.store.exec('ROLLBACK') } catch { /* rolled back */ } throw e }
  }
  #sealInventory(epoch) { return this.#storeRead('RESTORE.SEAL_STORE_UNREADABLE', () => { const r = this.store.prepare('SELECT inventory_json FROM restore_seal_inventories WHERE epoch=?').get(String(epoch)); return r ? JSON.parse(r.inventory_json) : null }) }
  /** The document bundle stored with an issued envelope (null for a pre-R-50 entry or an envelope issued without one). */
  #keptBundle(evidenceId) { try { const r = this.store.prepare('SELECT document_json FROM issued_documents WHERE evidence_id=?').get(evidenceId); return r ? JSON.parse(r.document_json) : null } catch { return null } }
  /** REL-9: does the reader's OWN store hold the admission document it issued for this request (same digest, request id, valid_until), under an envelope that re-verifies as its own? */
  #ownAdmissionAgrees(action, params) {
    const kind = action === 'production_release' ? 'release_admission' : action === 'production_recovery' ? 'recovery_admission' : null; if (!kind || typeof params?.admission_digest !== 'string') return false
    try {
      for (const r of this.store.prepare("SELECT d.evidence_id, d.document_json, i.subject_key FROM issued_documents d JOIN issued i ON i.evidence_id=d.evidence_id WHERE json_extract(d.document_json,'$.document_digest')=?").all(params.admission_digest)) {
        const b = JSON.parse(r.document_json); const doc = b?.document
        if (!doc || doc.kind !== kind || digestOf(doc) !== params.admission_digest || doc.request_id !== params.request_id || doc.valid_until !== params.valid_until) continue
        if (this.#ownIssued(kind, r.subject_key)) return true
      }
    } catch { /* an unreadable store proves nothing */ }
    return false
  }
  /** Gamma C-3: the admission document this reader ITSELF issued and still holds for exactly these params (found by the admitted digest, re-verified as its own), or null. */
  #ownAdmission(action, params) {
    const kind = action === 'production_release' ? 'release_admission' : action === 'production_recovery' ? 'recovery_admission' : null; if (!kind || typeof params?.admission_digest !== 'string') return null
    try {
      for (const r of this.store.prepare("SELECT d.document_json, i.subject_key FROM issued_documents d JOIN issued i ON i.evidence_id=d.evidence_id WHERE json_extract(d.document_json,'$.document_digest')=?").all(params.admission_digest)) {
        const doc = JSON.parse(r.document_json)?.document; if (!doc || doc.kind !== kind || digestOf(doc) !== params.admission_digest) continue
        if (this.#ownIssued(kind, r.subject_key)) return { document: doc, digest: params.admission_digest }
      }
    } catch { /* an unreadable store proves nothing */ }
    return null
  }
  /** Gamma C-4: the request ids of every admission this reader issued (its claim lookups cover exactly these, plus the ids production runs name). Bounded, newest first. */
  retainedRequestIds() { try { return [...new Set(this.store.prepare("SELECT json_extract(d.document_json,'$.document.request_id') r FROM issued_documents d JOIN issued i ON i.evidence_id=d.evidence_id WHERE json_extract(d.document_json,'$.document.kind') IN ('release_admission','recovery_admission') ORDER BY i.issued_at DESC LIMIT 5000").all().map((x) => x.r).filter((x) => typeof x === 'string'))] } catch { throw Object.assign(new Error('READER.ADMISSION_STORE_UNREADABLE'), { code: 'READER.ADMISSION_STORE_UNREADABLE' }) } }
  #binds(x) { return { base_sha: x.base, candidate_sha: x.c.candidate_sha, tree_digest: x.c.tree_digest, patch_digest: x.c.patch_digest } }
  /** The remote facts of the task's delivery, from ONE read. */
  #remote(x) {
    const view = this.reader.view(); if (this.independentFacts && !isReaderView(view)) throw Object.assign(new Error('ISSUER.FACTS_NOT_READER_OBSERVED'), { code: 'ISSUER.FACTS_NOT_READER_OBSERVED' })
    const branch = x.d?.branch ?? null
    const prs = branch ? view.prs.filter((p) => p.head_ref === branch && p.state === 'open') : []
    const pr = x.d?.pr_number ? view.prs.find((p) => p.number === x.d.pr_number) ?? null : prs[0] ?? null
    return { view, branch, ref: branch ? view.refs[branch] ?? null : null, pr, open_prs_for_branch: prs.length, main: view.main }
  }
  #ownedPr(x, r) { return !!r.pr && r.pr.state === 'open' && r.pr.head_ref === r.branch && r.pr.base_ref === 'main' && r.pr.author === PUBLISHER_AUTHOR && r.open_prs_for_branch === 1 && (x.d?.pr_number == null || r.pr.number === x.d.pr_number) }

  // ------------------------------------------------------------------ delivery_verifier: observations
  op_observe_main() { const v = this.reader.view(); return this.#observation({ repository: v.repository, task_id: 'repository', subject: 'ref:main', state: 'present', remote_version: v.main, details: { sha: v.main } }) }
  /** G-MERGE-STRATEGY-VERIFIED: the repository merge settings and rulesets AS READ (facts only; the merge controller judges them against its trusted contract). Absent facts are said so, never defaulted. */
  op_observe_merge_strategy() {
    const v = this.reader.view(); const s = typeof this.reader.mergeSettings === 'function' ? this.reader.mergeSettings() : null // a reader without the read has no facts (absent, never defaulted)
    if (s === undefined || s === null) return this.#observation({ repository: v.repository, task_id: 'repository', subject: 'repository:merge_strategy', state: 'absent', details: { settings: null } })
    return this.#observation({ repository: v.repository, task_id: 'repository', subject: 'repository:merge_strategy', state: 'present', details: { settings: structuredClone(s) } })
  }
  op_observe_intent({ intent_id }) {
    if (!idOf(intent_id)) return refuse('ISSUER.BAD_REQUEST')
    const i = this.ledger.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(intent_id); if (!i || !i.params_json) return refuse('ISSUER.UNKNOWN_INTENT')
    let pd = null; try { pd = digestOf(JSON.parse(i.params_json)) } catch { pd = null }
    if (pd !== i.params_digest) return refuse('ISSUER.INTENT_PARAMS_INCONSISTENT') // security review OPT-6: the reader never signs a digest it did not recompute
    if (!this.#within('action', classOf('action', i.action))) return refuse('MILESTONE.ABOVE_CEILING') // doc 94 D6: the operation is M1, the effect it looks at may not be; before any view is read (an unknown action has no class)
    const t = this.ledger.getTask(i.task_id); const view = this.reader.view()
    // never sign an 'absent' we could not see: the full production view (simulation) or, Gamma E-2, the live reader's complete production EFFECT listing (both workflows' runs from `runs_since`, every claim tag, the fence)
    if (['production_release', 'production_recovery'].includes(i.action) && view.production_unreachable !== false && view.production?.effects_listing_complete !== true) return refuse('READER.PRODUCTION_UNREACHABLE')
    // D3.9-R A9 (REL-9): the fence's `valid_until` must be the one the READER ITSELF admitted for this request (its own issued admission document, found by the admitted digest), never only the controller's
    // params — a request whose params disagree with the reader's own admission gets no fence (absence stays unprovable: fail closed)
    const params = JSON.parse(i.params_json); const admitted = params.valid_until === undefined || this.#ownAdmissionAgrees(i.action, params)
    const production = ['production_release', 'production_recovery'].includes(i.action)
    // Gamma C-3: EXPLICIT provenance (the reader source declares it; an unbranded view is simulated only when it says so) and the reader's OWN retained admission; C-5: the read IS one acquisition
    const provenance = isReaderView(view) ? viewProvenance(view) : view?.simulated === true ? 'simulated' : null
    const acquisition = acquisitionOf(view); if (production && acquisition === null) return refuse('READER.ACQUISITION_UNKNOWN') // never a production read without the read it came from
    // Gamma C-8: a read acquired at or before the dispatch (e.g. a cached snapshot re-served while the remote is unreadable; the same millisecond cannot be ordered) carries no information about the effect: it is
    // refused, never signed as absence (or as anything else)
    if (production && Number.isSafeInteger(i.dispatched_at) && acquisition.acquired_at <= i.dispatched_at) return refuse('READER.VIEW_PREDATES_EFFECT')
    const byMode = { release: p10BlobFor({ p10: { workflow_blobs: this.p10WorkflowBlobs } }, 'release'), rollback: p10BlobFor({ p10: { workflow_blobs: this.p10WorkflowBlobs } }, 'rollback') }
    const o = observeEffect(i.action, params, view, { dispatchedAt: i.dispatched_at, p10WorkflowBlobs: admitted ? this.p10WorkflowBlobs : [], provenance, admission: production ? this.#ownAdmission(i.action, params) : null, taskId: i.task_id, p10BlobByMode: admitted ? byMode : {}, claimProvenanceExclusive: false }) // C-6: no established exclusive claim authority (C-17) — claim-only is held
    if (production) o.details = { ...(o.details ?? {}), fenced_reads: this.#productionReads(intent_id, acquisition, o, params) }
    return this.#observation({ repository: t.repository, task_id: i.task_id, intent_id, params_digest: i.params_digest, candidate_sha: i.candidate_sha, ...(acquisition ? { acquisition } : {}), ...o })
  }
  /**
   * Gamma C-5: record THIS acquisition's verdict for the intent (once per acquisition: re-signing the same read adds nothing) and return the reader's attestation of every fenced ABSENT read it ever made for the
   * intent under exactly this admission and fence — empty as soon as any read of the intent saw presence or a conflict (ownership is preserved while an effect may exist).
   */
  #productionReads(intentId, acquisition, o, params) {
    const f = o.details?.fence ?? null
    this.store.prepare('INSERT OR IGNORE INTO production_reads(intent_id,acquisition_id,acquired_at,state,admission_digest,valid_until,blob_sha,workflow) VALUES (?,?,?,?,?,?,?,?)').run(intentId, acquisition.id, acquisition.acquired_at, o.state, f?.admission_digest ?? null, f?.valid_until ?? null, f?.blob_sha ?? null, f?.workflow ?? params.workflow ?? null)
    const rows = this.store.prepare('SELECT * FROM production_reads WHERE intent_id=? ORDER BY acquired_at, acquisition_id').all(intentId)
    if (!f || rows.some((r) => r.state !== 'absent')) return []
    return rows.filter((r) => r.admission_digest === (f.admission_digest ?? null) && r.valid_until === f.valid_until && r.blob_sha === f.blob_sha).map((r) => ({ acquisition_id: r.acquisition_id, acquired_at: r.acquired_at, admission_digest: r.admission_digest, valid_until: r.valid_until, blob_sha: r.blob_sha })).slice(-20)
  }
  op_observe_delivery({ task_id }) {
    const x = this.#task(task_id, { observeOnly: true }); if (!x.ok) return x
    const r = this.#remote(x); const head = x.c?.candidate_sha ?? null
    const ci = head && r.branch ? ciState(r.view, { head_sha: head, head_branch: r.branch, pr_number: r.pr?.number }) : null
    const staging = head ? stagingGate(r.view, { head_sha: head, pr_number: r.pr?.number }) : null // the SAME function the issuance and the final verification use (F1)
    const stagingRuns = r.view.runs.filter((y) => y.workflow === WORKFLOWS.staging && (y.pr_number === r.pr?.number || y.head_sha === head)).map((y) => ({ id: y.id, head_sha: y.head_sha, status: y.status, conclusion: y.conclusion, event: y.event, created_at: y.created_at, displaced: !!y.displaced, ineligible: !!y.ineligible }))
    const stagingBusy = r.view.runs.some((y) => y.workflow === WORKFLOWS.staging && ['pending', 'in_progress'].includes(y.status))
    // S-U2/S-U3: the read NAMES the task's latest staging dispatch and the task's staging reservation at its current head binding, so a release can be bound to exactly this read (staging-binding.mjs)
    const own = this.ledger.db.prepare("SELECT reservation_id, candidate_sha, state FROM staging_reservations WHERE kind='shared_staging' AND task_id=? AND state IN ('held','unresolved')").get(task_id)
    const stagingBinding = { latest_staging_dispatch: latestStagingDispatch(this.ledger.db, task_id), staging_reservation: own ? { reservation_id: own.reservation_id, candidate_sha: own.candidate_sha, state: own.state } : null }
    return this.#observation({ repository: x.t.repository, task_id, subject: `delivery:${task_id}`, state: 'present', candidate_sha: head ?? undefined, remote_version: r.ref ?? 'none',
      details: { branch: r.branch, ref: r.ref, main: r.main, pr: r.pr ? { number: r.pr.number, head_sha: r.pr.head_sha, base: r.pr.base_ref, draft: r.pr.draft, author: r.pr.author, state: r.pr.state, title: r.pr.title, body_digest: r.pr.body_digest, merged: r.pr.merged === true, merge_commit_sha: r.pr.merge_commit_sha ?? null } : null,
        owned_pr: this.#ownedPr(x, r), open_prs_for_branch: r.open_prs_for_branch, ci, staging, staging_runs: stagingRuns.slice(-10), staging_busy: stagingBusy, ...stagingBinding } })
  }
  /** Bounded, REDACTED diagnoses of the failed required checks of the exact head (the controller never sees a raw log). */
  op_ci_failure_details({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
    const r = this.#remote(x); const ci = ciState(r.view, { head_sha: x.c.candidate_sha, head_branch: r.branch, pr_number: r.pr?.number })
    const failed = ci.checks.filter((c) => ['failed', 'cancelled'].includes(c.state))
    const results = failed.slice(0, 4).map((c) => { const d = diagnose({ source: 'ci', job: c.name, log: c.state === 'cancelled' ? 'The run was cancelled: runner is offline' : this.reader.jobLog(c.run_id, c.attempt) ?? '' }); return { job: c.name, run_id: c.run_id, attempt: c.attempt, ...d, excerpt: d.excerpt.slice(0, 6000) } })
    return this.#observation({ repository: x.t.repository, task_id, subject: `ci_failure:${task_id}`, state: 'present', candidate_sha: x.c.candidate_sha, details: { results } })
  }

  /** The latest failed staging run of the exact head, diagnosed from its bounded, REDACTED log. */
  op_staging_failure_details({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
    const r = this.#remote(x)
    const run = r.view.runs.filter((y) => y.workflow === WORKFLOWS.staging && y.head_sha === x.c.candidate_sha && y.pr_number === r.pr?.number && y.status === 'completed' && y.conclusion === 'failure').sort((a, b) => b.id - a.id)[0]
    if (!run) return refuse('ISSUER.NO_FAILED_STAGING_RUN')
    const d = diagnose({ source: 'staging', job: 'Staging Candidate', log: this.reader.jobLog(run.id, run.attempt) ?? '' })
    return this.#observation({ repository: x.t.repository, task_id, subject: `staging_failure:${task_id}`, state: 'present', candidate_sha: x.c.candidate_sha, details: { result: { job: 'Staging Candidate', run_id: run.id, attempt: run.attempt, ...d, excerpt: d.excerpt.slice(0, 6000) } } })
  }

  // ------------------------------------------------------------------ delivery_verifier: evidence
  op_issue_ci_gate({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
    if (!this.#candidateAgrees(x.t, x.c, x.base)) return refuse('ISSUER.CANDIDATE_FACTS_DISAGREE')
    const r = this.#remote(x)
    if (!this.#ownedPr(x, r) || r.pr.head_sha !== x.c.candidate_sha || r.ref !== x.c.candidate_sha) return refuse('ISSUER.PR_HEAD_NOT_CANDIDATE')
    const ci = ciState(r.view, { head_sha: x.c.candidate_sha, head_branch: r.branch, pr_number: r.pr?.number })
    if (ci.overall !== 'success') return refuse('ISSUER.CI_NOT_SUCCESSFUL', ci.overall)
    return this.#emit('ci_gate', `ci_gate:${task_id}:${x.c.candidate_sha}:${ci.checks.map((c) => `${c.run_id}.${c.run_attempt}.${c.attempt}`).join(',')}:e${x.t.fencing_token}`, x.t, this.#binds(x))
  }
  op_issue_ci_failure_diagnosis({ task_id, run_id, attempt }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
    const r = this.#remote(x); const ci = ciState(r.view, { head_sha: x.c.candidate_sha, head_branch: r.branch, pr_number: r.pr?.number })
    const c = ci.checks.find((y) => y.run_id === run_id && y.attempt === attempt && ['failed', 'cancelled'].includes(y.state)); if (!c) return refuse('ISSUER.NO_SUCH_FAILED_ATTEMPT')
    const d = diagnose({ source: 'ci', job: c.name, log: c.state === 'cancelled' ? 'The run was cancelled: runner is offline' : this.reader.jobLog(run_id, attempt) ?? '' })
    if (d.classification !== 'transient') return refuse('ISSUER.NOT_TRANSIENT', d.classification) // only an infrastructure failure authorizes a re-run; a code defect never does
    return this.#emit('ci_failure_diagnosis', `ci_diag:${task_id}:${x.c.candidate_sha}:${run_id}:${attempt}`, x.t, { ...this.#binds(x), idempotency_id: `i-diag-${run_id}-${attempt}-${d.fingerprint.slice(0, 16)}` })
  }
  op_issue_staging_admission({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
    const owner = this.ledger.db.prepare("SELECT * FROM staging_reservations WHERE kind='shared_staging' AND state IN ('held','unresolved')").get()
    if (!owner || owner.task_id !== task_id || owner.state !== 'held' || owner.candidate_sha !== x.c.candidate_sha) return refuse('ISSUER.STAGING_NOT_RESERVED_FOR_CANDIDATE')
    const r = this.#remote(x)
    if (r.view.runs.some((y) => y.workflow === WORKFLOWS.staging && y.pr_number === r.pr?.number && ['pending', 'in_progress'].includes(y.status))) return refuse('ISSUER.STAGING_RUN_ALREADY_QUEUED') // never displace our own pending run
    return this.#emit('staging_admission', `staging_admission:${task_id}:${x.c.candidate_sha}:${owner.reservation_id}:${this.clock()}`, x.t, this.#binds(x))
  }
  op_issue_staging_gate({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
    if (!this.#candidateAgrees(x.t, x.c, x.base)) return refuse('ISSUER.CANDIDATE_FACTS_DISAGREE')
    const r = this.#remote(x)
    // the audited gap (doc 31 §4): the workflow reports Staging Gate without re-checking the PR head; the verifier re-checks it at read time
    if (!this.#ownedPr(x, r) || r.pr.head_sha !== x.c.candidate_sha) return refuse('ISSUER.PR_HEAD_NOT_CANDIDATE')
    const g = stagingGate(r.view, { head_sha: x.c.candidate_sha, pr_number: r.pr.number })
    if (g.state !== 'success') return refuse(g.problem === 'STAGING.PROVENANCE_MISMATCH' ? 'ISSUER.STAGING_PROVENANCE_MISMATCH' : 'ISSUER.STAGING_NOT_SUCCESSFUL', g.state)
    const run = r.view.runs.find((y) => y.id === g.run_id)
    return this.#emit('staging_gate', `staging_gate:${task_id}:${x.c.candidate_sha}:${run.id}.${g.run_attempt}.${g.attempt}:e${x.t.fencing_token}`, x.t, this.#binds(x))
  }
  /** The signed SIMULATED delivery-verification package: every current evidence id + digest bound to the exact candidate and policy, plus the remote facts re-read now. */
  op_issue_delivery_verification({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
    if (!this.#candidateAgrees(x.t, x.c, x.base)) return refuse('ISSUER.CANDIDATE_FACTS_DISAGREE')
    const need = ['task_authority', 'test_results', 'independent_review', 'security_review', 'publication_receipt', 'ci_gate', 'staging_gate'] // R-57: a security review for every task (no flag or risk class waives it)
    const now = this.clock(); const ev = []
    for (const type of need) {
      const rows = this.ledger.db.prepare('SELECT * FROM evidence WHERE task_id=? AND evidence_type=? AND invalidated_at IS NULL AND expires_at>? AND fencing_token=? AND policy_revision=? AND candidate_sha IS ? ORDER BY accepted_at DESC').all(task_id, type, now, x.t.fencing_token, this.policy.revision, type === 'task_authority' ? null : x.c.candidate_sha)
      const good = rows.find((e) => { try { const p = JSON.parse(e.envelope_json).payload; return isSatisfying(p) && (type === 'task_authority' || (p.tree_digest === x.c.tree_digest && p.base_sha === x.base)) } catch { return false } })
      if (!good) return refuse('ISSUER.DELIVERY_EVIDENCE_MISSING', type)
      ev.push({ type, evidence_id: good.evidence_id, digest: good.payload_digest, expires_at: good.expires_at })
    }
    const r = this.#remote(x)
    if (!this.#ownedPr(x, r) || r.pr.head_sha !== x.c.candidate_sha || r.ref !== x.c.candidate_sha) return refuse('ISSUER.PR_HEAD_NOT_CANDIDATE')
    if (r.main !== x.base) return refuse('ISSUER.MAIN_NOT_THE_BASE') // the strict main ruleset: a package is only issued for a candidate that is up to date with main
    const ci = ciState(r.view, { head_sha: x.c.candidate_sha, head_branch: r.branch, pr_number: r.pr?.number }); if (ci.overall !== 'success') return refuse('ISSUER.CI_NOT_SUCCESSFUL', ci.overall)
    const g = stagingGate(r.view, { head_sha: x.c.candidate_sha, pr_number: r.pr.number }); if (g.state !== 'success') return refuse(g.problem === 'STAGING.PROVENANCE_MISMATCH' ? 'ISSUER.STAGING_PROVENANCE_MISMATCH' : 'ISSUER.STAGING_NOT_SUCCESSFUL', g.state) // same provenance rule as the staging-gate issuance (F1)
    const pkg = { schema: 'patelrep.developer-harness-v3.delivery-verification-package', version: 1, simulated: true, task_id, repository: x.t.repository, base_sha: x.base, candidate_sha: x.c.candidate_sha, tree_digest: x.c.tree_digest,
      patch_digest: x.c.patch_digest, policy_revision: this.policy.revision, fencing_token: x.t.fencing_token, pr_number: r.pr.number, branch: r.branch, main_at_verification: r.main, evidence: ev,
      ci: ci.checks.map((c) => ({ name: c.name, run_id: c.run_id, attempt: c.attempt, run_attempt: c.run_attempt })), staging: { run_id: g.run_id, attempt: g.attempt, run_attempt: g.run_attempt }, verified_at: now, merge_authority: 'NONE (D3.6 never merges; D3.7 supplies merge evidence)' }
    const s = this.#sign(Buffer.from(`${PACKAGE_DOMAIN}${canonicalize(pkg)}`, 'utf8')); if (!s.ok) return s
    const digest = digestOf(pkg)
    const e = this.#emit('delivery_verification', `delivery_verification:${task_id}:${x.c.candidate_sha}:${digest}`, x.t, { ...this.#binds(x), idempotency_id: `dvp-${digest.slice(0, 48)}` })
    return e.ok ? { ...e, package: pkg, package_signature: { alg: 'ed25519', key_id: this.keyId, value: s.value }, package_digest: digest } : e
  }

  // ------------------------------------------------------------------ trusted_publisher
  op_issue_publication_receipt({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x; if (!x.c) return refuse('ISSUER.NO_CURRENT_CANDIDATE'); if (!x.d) return refuse('ISSUER.NO_DELIVERY_RECORD')
    if (!this.#candidateAgrees(x.t, x.c, x.base)) return refuse('ISSUER.CANDIDATE_FACTS_DISAGREE')
    const r = this.#remote(x)
    if (r.ref !== x.c.candidate_sha) return refuse('ISSUER.REMOTE_REF_NOT_CANDIDATE') // a receipt is derived from the authenticated remote ref, never from what the publish call returned
    if (r.open_prs_for_branch > 1 || (r.pr && !this.#ownedPr(x, r))) return refuse('ISSUER.PR_NOT_OWNED')
    return this.#emit('publication_receipt', `publication_receipt:${task_id}:${x.c.candidate_sha}:${x.d.branch}:e${x.t.fencing_token}`, x.t, this.#binds(x))
  }

  // ------------------------------------------------------------------ task_ingress (SIMULATED)
  op_issue_task_authority({ task_id }) {
    const x = this.#task(task_id); if (!x.ok) return x
    if (digestOf(x.t.requirements) !== x.t.requirements_digest) return refuse('ISSUER.REQUIREMENTS_TAMPERED')
    return this.#emit('task_authority', `task_authority:${task_id}:${x.base}:e${x.t.fencing_token}`, x.t, { base_sha: x.base, authority_digest: digestOf(authorityOf(x.t)) })
  }
}
