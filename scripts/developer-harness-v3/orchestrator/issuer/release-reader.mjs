// Developer Harness V3 (D3.7) — READER operations of the delivery_verifier for merge, release and recovery (an extension of DeliveryIssuer: same key custody, same single-emission rule,
// no "sign this" operation). Every signed fact is derived from the reader's OWN read of the remote (GitHub + the production workflow listing + the public endpoints) and the trusted
// candidate facts; ledger rows are used only to know WHICH object to look at (the G-ISSUER-INDEPENDENT-FACTS residual, unchanged). Evidence types merge_receipt (issuer changed),
// release_decision, release_admission, release_receipt, recovery_admission, recovery_receipt and the subject_sha binding are proposal P8: under the AUTHORITATIVE contract every
// emission below is refused (ISSUER.NOT_AN_ISSUER_OF_TYPE / ISSUER.EVIDENCE_TYPE_NOT_IN_POLICY) — nothing here can produce merge or release authority today.
import { digestOf } from '../../lib/canonical.mjs'
import { firstParentChain, isAncestor, releaseRange, verifyMergeLineage } from '../release/merge-lineage.mjs'
import { p10BlobFor, DOCUMENT_DOMAIN, DOCUMENT_PREFIX, EXPECTED_API_URL, FENCE_DEFAULTS, MERGE_ORDER_LIMITS, RELEASE_DEFAULTS, REPOSITORY_RELEASE_CONTRACT, V3_APP_ACTORS, WORKFLOWS } from '../release/release-contract.mjs'
import { classifyChange } from '../release/release-planner.mjs'
import { SEAL_REPOSITORY_TASK, SEAL_SUBJECT, buildSealDetails, restoreHistory } from '../restore/restore-seal.mjs'
import { verifyRestoreEpoch } from '../restore/restore-admission.mjs'
import { CHECKPOINT_SUBJECT, buildCheckpoint } from '../restore/witness.mjs'
import { viewProvenance } from '../reader/reader-facts.mjs'
import { checkState, WORKFLOWS as CHECK_WORKFLOWS } from '../delivery/required-checks.mjs'

const refuse = (code, ...more) => ({ ok: false, code, more })
const ADMISSION_KINDS = Object.freeze(['release_admission', 'recovery_admission'])
const idOf = (x) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(x)
export const RELEASE_READER_OPS = Object.freeze(['issue_merge_receipt', 'issue_release_decision', 'observe_production', 'observe_merge_order', 'observe_restore_seal', 'observe_ledger_checkpoint', 'issue_release_admission', 'issue_release_receipt', 'issue_production_verification', 'issue_recovery_admission', 'issue_recovery_receipt'])

const prodOf = (view) => (view.production_unreachable === false && view.production ? view.production : null)
const runtimeOf = (p) => { const a = p.runtime.api; const w = p.runtime.web; const r = p.runtime.ready
  return { sha: a.release_sha, version: a.release_version, web_sha: w.release_sha, web_version: w.release_version, consistent: a.release_sha === w.release_sha && a.release_version === w.release_version,
    healthy: a.status === 'ok' && a.db === 'ok' && a.environment === 'production' && r.status === 'ready' && r.database === 'compatible' && r.release_sha === a.release_sha, api_url_ok: w.api_url === EXPECTED_API_URL } }
// Gamma S8 (D2): EVERY nonterminal state (queued, in_progress, waiting, pending, requested, and any state GitHub adds) is busy: a dispatch into the shared production group would cancel or displace it.
// Any release / rollback run counts, trusted or not (an unrelated pending run is never cancelled by an automatic dispatch either).
const busyOf = (p) => p.runs.some((r) => [WORKFLOWS.release, WORKFLOWS.rollback].includes(r.workflow) && r.status !== 'completed')
/** Gamma S8 (D3): only a run whose C-3 identity the production model established (production-view.mjs `trusted`) is release, stabilization or incident EVIDENCE */
const evidenceRuns = (p) => p.runs.filter((r) => r.trusted !== false) // the live model (production-view.mjs) tags EVERY run; an untagged run is the simulator's own record
const artifact = (p, runId, name) => p.artifacts?.[runId]?.[name] ?? null
/** Review M1: the CURRENT request id of a release = the latest retry_release recovery row, else the first request id (the same function the controller uses: currentRequestId). */
export const currentRequestId = (ledger, rel) => ledger.db.prepare("SELECT json_extract(detail_json,'$.request_id') r FROM production_recoveries WHERE release_id=? AND strategy='retry_release' ORDER BY attempt DESC LIMIT 1").get(rel.release_id)?.r ?? rel.request_id
const releaseRunOf = (p, rel, cap) => { const req = currentRequestId(cap.ledger, rel); return (rel.run_id ? evidenceRuns(p).find((r) => r.id === rel.run_id && r.inputs?.automation_source_run_id === req) : evidenceRuns(p).filter((r) => r.workflow === WORKFLOWS.release && r.inputs?.automation_source_run_id === req && r.inputs?.release_sha === rel.target_sha).sort((a, b) => b.id - a.id)[0]) ?? null }
const stabilizationOf = (p, runId) => { const st = evidenceRuns(p).filter((r) => r.workflow === WORKFLOWS.stabilization && r.source_run_id === runId).sort((a, b) => b.id - a.id)[0]; return st ? { run: st, art: artifact(p, st.id, 'production-release-stabilization') } : null }
const incidentOf = (p, runId) => p.incidents.find((i) => i.release_run_id === runId) ?? null
const openIncident = (p) => p.incidents.find((i) => i.state === 'open') ?? null

async function document(cap, kind, fields, x, subjectKey, extra = {}) {
  // Gamma E-2: the label states the PROVENANCE of the reader's read the document is derived from — `simulated: false` ONLY for a branded LIVE reader view (reader-facts viewProvenance); anything else stays
  // `simulated: true`, which the P10 workflow verifier refuses (scripts/production-v3-request.mjs P10.SIMULATED_ADMISSION_REFUSED): simulation rejection is unchanged
  let live = false; try { live = viewProvenance(cap.remote(x).view) === 'live' } catch { live = false }
  const doc = { schema: `patelrep.developer-harness-v3.${kind.replace(/_/g, '-')}`, version: 1, simulated: !live, kind, task_id: x.t.task_id, repository: x.t.repository, policy_revision: cap.policy.revision, observed_at: cap.clock(), ...fields }
  const s = cap.signDocument(DOCUMENT_DOMAIN[kind], doc); if (!s.ok) return s
  const digest = digestOf(doc)
  // D3.9 R-51: under a contract that declares admission_binding (proposal P8v2) an admission's signed evidence ALSO names the request id it admits and the admitted document's digest, which the P8v2 evaluator binds to
  // the dispatched request. Under P8 / the authoritative contract the payload is unchanged (their evidence schema has no such fields).
  const bind = ADMISSION_KINDS.includes(kind) && cap.policy.contract.admission_binding === 1 ? { request_id: fields.request_id, admission_digest: digest } : {}
  // D3.9 R-50: the signed document is stored WITH its envelope (one transaction in the issuer's store). A duplicate emission (a retry after a crash between acceptance and recording) re-serves the envelope
  // TOGETHER WITH THE DOCUMENT IT WAS ISSUED FOR — never a newer document (new observed_at, new digest) that cannot be linked to the old envelope until it expires. An entry without a stored document fails closed.
  const bundle = { document: doc, document_signature: { alg: 'ed25519', key_id: cap.keyId, value: s.value }, document_digest: digest }
  const e = cap.emitDocument(kind, subjectKey, x.t, { ...extra, ...bind, idempotency_id: `${DOCUMENT_PREFIX[kind]}-${digest.slice(0, 48)}` }, bundle)
  if (!e.ok) return e
  if (e.duplicate) return e.bundle ? { ...e, ...e.bundle } : refuse('ISSUER.DUPLICATE_WITHOUT_DOCUMENT')
  return { ...e, ...bundle }
}
/**
 * Proposal P10 companion (R-49 + R-62). Under the P10 contract an admission carries (1) `valid_until` (the workflow refuses a later run, so absence becomes provable) and (2) `workflow_blob_sha`:
 * the git blob of the production workflow file as the READER reads it at main, admitted only when the OWNER pinned that blob (contract.p10.workflow_blobs). The workflow's first job refuses a run whose
 * own checkout has another blob (scripts/production-v3-request.mjs). Without the P10 contract nothing is added (today's workflows have no such inputs).
 */
export function p10AdmissionFields(cap, contract, p, which) {
  if (contract.p10?.request_expiry_input !== true) return { ok: true, fields: {} }
  const blob = p.workflow_fence?.[which]?.blob_sha
  if (typeof blob !== 'string' || !(contract.p10?.workflow_blobs ?? []).includes(blob)) return refuse('ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED')
  // Gamma R-G-4: the admission binds the blob pinned for THIS workflow (release-contract.mjs p10BlobFor); the other workflow's pinned blob is a cross-workflow substitution, never admitted
  if (blob !== p10BlobFor(contract, which)) return refuse('ISSUER.P10_WORKFLOW_BLOB_OTHER_WORKFLOW')
  return { ok: true, fields: { valid_until: cap.clock() + FENCE_DEFAULTS.requestValidityMs, workflow_blob_sha: blob } }
}
const releaseRow = (cap, id) => (idOf(id) ? cap.ledger.db.prepare('SELECT * FROM releases WHERE release_id=?').get(id) ?? null : null)

/**
 * D3.9 R-58 / historical F-1 — a release-range commit counts as a VERIFIED V3 merge only when the READER can authenticate it itself. The controller-written `merge_receipts` / `release_decisions` rows are an INDEX
 * (which task, which candidate to look at), never the trust basis:
 *   (A) provenance — the reader's OWN issuer store holds the merge_receipt it issued for exactly `merge_receipt:<task>:<candidate>:<merge commit>`, its envelope re-verified under the active policy key; a row the
 *       controller inserted for a commit the reader never receipted (an external change relabelled as V3) has no such entry;
 *   (B) fresh re-derivation from the reader's own read — the merged PR record for this merge commit, opened by the V3 publisher from that candidate into main; the merge lineage of the REMOTE commit against its first
 *       parent and the TRUSTED candidate tree (git facts, not the row); the commit on main;
 *   (C) the release decision is re-derived from the trusted change set (exactly as issue_release_decision derives it), never read from the row; a recorded row that disagrees fails closed. The row must still
 *       exist (the F-2/F-3 ordering rule: a merge is admitted only after its decision was recorded and followed up).
 * @returns {{ok:true, decision:string}|{ok:false, code:string}}
 */
function authenticateRangeMerge(cap, view, rc, m, contract) {
  if (!cap.ownIssued('merge_receipt', `merge_receipt:${rc.task_id}:${rc.candidate_sha}:${m}`)) return { ok: false, code: 'ISSUER.RANGE_RECEIPT_NOT_ISSUED_BY_READER' }
  const pr = view.prs.find((p) => p.merged === true && p.merge_commit_sha === m)
  if (!pr || pr.head_sha !== rc.candidate_sha || pr.base_ref !== 'main' || pr.author !== 'patelrep-v3-publisher[bot]') return { ok: false, code: 'ISSUER.RANGE_MERGE_NOT_REDERIVABLE' }
  const c = view.commits?.[m]; const base = c?.parents?.[0]; if (!base) return { ok: false, code: 'ISSUER.RANGE_MERGE_NOT_REDERIVABLE' }
  const t = cap.ledger.getTask(rc.task_id); if (!t) return { ok: false, code: 'ISSUER.RANGE_MERGE_NOT_REDERIVABLE' }
  const f = cap.facts.candidate({ repository: t.repository, base_sha: base, candidate_sha: rc.candidate_sha }); if (!f?.ok || f.candidate_sha !== rc.candidate_sha || !Array.isArray(f.paths)) return { ok: false, code: 'ISSUER.RANGE_CANDIDATE_FACTS_UNAVAILABLE' }
  if (!contract.allowed_merge_methods.some((method) => verifyMergeLineage({ method, expectedBase: base, candidate: rc.candidate_sha, candidateTree: f.tree_digest, commit: { sha: m, ...c } }).ok)) return { ok: false, code: 'ISSUER.RANGE_MERGE_LINEAGE_REFUSED' }
  if (!isAncestor(view.commits, m, view.main)) return { ok: false, code: 'ISSUER.RANGE_MERGE_NOT_ON_MAIN' }
  const row = cap.ledger.db.prepare('SELECT decision FROM release_decisions WHERE merge_commit_sha=?').get(m); if (!row) return { ok: false, code: 'ISSUER.INCLUDED_DECISION_MISSING' }
  const decision = classifyChange(f.paths).decision; if (row.decision !== decision) return { ok: false, code: 'ISSUER.RANGE_DECISION_ROW_MISMATCH' }
  return { ok: true, decision }
}

/** The reader is configured with the SAME trusted repository contract as the controllers (never from a request). */
export const createReleaseReaderExtension = ({ contract = REPOSITORY_RELEASE_CONTRACT } = {}) => Object.freeze({
  ops: Object.freeze({ delivery_verifier: RELEASE_READER_OPS }),
  p10WorkflowBlobs: Object.freeze([...(contract.p10?.workflow_blobs ?? [])]), // D3.9-R A9 (REL-3): the OWNER-PINNED P10 blobs the issuer's fence uses come from this contract (DeliveryIssuer checks consistency)
  async handle(op, params, cap) {
    // D3.9 F-1: repository-level, no task: the READER's own read-only view of the restored ledger, signed ONCE per restore epoch and kept in the reader's store
    // D3.9 witness: a signed checkpoint of the ledger the reader reads; strictly increasing; a rolled-back ledger is never signed
    if (op === 'observe_ledger_checkpoint') {
      let prev; try { prev = cap.checkpoints.latest() } catch (e) { return refuse(e?.code ?? 'WITNESS.CHECKPOINT_STORE_UNREADABLE') } // D3.9-R2 (M3): an unreadable store is never "no checkpoint"
      const b = buildCheckpoint(cap.ledger, prev, cap.clock()); if (!b.ok) return refuse(b.code)
      const o = cap.observation({ repository: contract.repository, task_id: SEAL_REPOSITORY_TASK, subject: CHECKPOINT_SUBJECT, state: 'present', remote_version: String(b.details.checkpoint_seq), details: b.details }); if (!o.ok) return o
      cap.checkpoints.put(b.details, o.envelope); return { ok: true, envelope: o.envelope }
    }
    if (op === 'observe_restore_seal') {
      // (1) the seal of THIS epoch, if the reader already issued one, is returned UNCHANGED whatever the ledger looks like now (a tampered ledger cannot obtain a different one);
      // (2) otherwise a seal is issued ONLY for a strict SUCCESSOR epoch (more restores than any epoch ever sealed): a rewound or rewritten history (fewer / equal restores, another manifest) is never sealed — the
      //     reader returns the newest seal it holds and the controller's verification fails on the epoch; (3) a new seal is built from the reader's own read-only view and must describe a SEALED ledger.
      // D3.9-R2 (H3, M3): (1) the reader's store is read FIRST and a read / parse failure refuses (never "no seal"); (2) the INDEPENDENTLY AUTHENTICATED latest epoch — the restore authority's signed statement of
      // the highest sequence it ever admitted for this ledger — is verified BEFORE any stored seal is reused; (3) a stored seal is returned only for exactly that latest admitted restore, and only while the history is
      // consistent with it (its latest restore row carries its highest admission); (4) a new seal only for a strict successor of the highest sequence the reader ever sealed. An older admitted restore (a copied
      // admission row, a re-appended history) can never regain a seal. An unavailable / stale / foreign attestation refuses.
      let latest; try { latest = cap.restoreSeals.latest() } catch (e) { return refuse(e?.code ?? 'RESTORE.SEAL_STORE_UNREADABLE') }
      const rs = restoreHistory(cap.ledger, { authorities: cap.restoreAuthorities ?? [] }); const id = cap.ledger.meta('ledger_id')
      // D3.9-R2 (restore limitation 1): the post-seal authority log is the seal's continuity record — a ledger whose log is BEHIND the reader's newest signed checkpoint (a deleted tail) is refused, never sealed or re-served
      if (cap.checkpoints) { let cp; try { cp = cap.checkpoints.latest() } catch (e) { return refuse(e?.code ?? 'WITNESS.CHECKPOINT_STORE_UNREADABLE') } if (cp && cp.ledger_identity === id && cap.ledger.db.prepare('SELECT COALESCE(MAX(seq),0) s FROM authority_log').get().s < cp.authority_seq) return refuse('RESTORE.LEDGER_REWOUND') }
      const epoch = () => { if (typeof cap.restoreEpoch !== 'function') return { ok: false, code: 'RESTORE.EPOCH_AUTHORITY_UNAVAILABLE' }; let att; try { att = cap.restoreEpoch(id) } catch { return { ok: false, code: 'RESTORE.EPOCH_AUTHORITY_UNAVAILABLE' } } return verifyRestoreEpoch(att, { authorities: cap.restoreAuthorities ?? [], ledgerIdentity: id, now: cap.clock() }) }
      const seen = (ep) => { try { return { ok: true, envelope: cap.restoreSeals.get(ep), inventory: cap.restoreSeals.inventory(ep) } } catch (e) { return { ok: false, code: e?.code ?? 'RESTORE.SEAL_STORE_UNREADABLE' } } }
      if (!rs.restored) {
        // a ledger that LOOKS unrestored (history and mirrors erased) while the reader holds a seal is answered with that seal: the controller's verification then refuses it (the reader remembers; the ledger cannot make it forget)
        if (latest) { const s = seen(latest.epoch); return s.ok ? { ok: true, envelope: latest.envelope, duplicate: true, epoch_mismatch: true, inventory: s.inventory } : refuse(s.code) }
        if (typeof cap.restoreEpoch === 'function') { const e = epoch(); if (!e.ok) return refuse(e.code); if (e.restore_seq > 0) return refuse('RESTORE.EPOCH_HISTORY_ERASED') } // the authority admitted a restore this ledger no longer shows
        return refuse('RESTORE.NOT_RESTORED')
      }
      const e = epoch(); if (!e.ok) return refuse(e.code)
      // a ledger whose restore state is NOT exactly the authority's latest admitted restore (inconsistent / unadmitted history, an older or foreign epoch) is answered with the reader's NEWEST stored seal when it
      // holds one — the controller's verification then refuses it on the epoch / identity (the reader remembers; asking again cannot hide the tamper) — and otherwise refused with the precise code
      const off = !rs.consistent ? rs.code : rs.restore_seq !== e.restore_seq ? (rs.restore_seq < e.restore_seq ? 'RESTORE.EPOCH_NOT_LATEST' : 'RESTORE.EPOCH_AHEAD_OF_AUTHORITY') : latest && rs.restore_seq < latest.seq ? 'RESTORE.EPOCH_ROLLED_BACK' : null
      if (off) { if (!latest) return refuse(off); const s = seen(latest.epoch); return s.ok ? { ok: true, envelope: latest.envelope, duplicate: true, epoch_mismatch: true, code: off, inventory: s.inventory } : refuse(s.code) }
      const prior = seen(rs.epoch); if (!prior.ok) return refuse(prior.code)
      if (prior.envelope) return { ok: true, envelope: prior.envelope, duplicate: true, inventory: prior.inventory } // the seal of exactly the authority's latest admitted restore
      if (latest && rs.restore_seq <= latest.seq) return { ok: true, envelope: latest.envelope, duplicate: true, epoch_mismatch: true, code: 'RESTORE.EPOCH_ALREADY_SEALED', inventory: seen(latest.epoch).inventory ?? null } // same sequence, another manifest tag: never a second seal for one admission
      const built = buildSealDetails(cap.ledger, cap.clock(), { authorities: cap.restoreAuthorities ?? [], witness: cap.revocationWitness ?? null, epochSeq: e.restore_seq }); if (!built.ok) return refuse(built.code)
      const o = cap.observation({ repository: contract.repository, task_id: SEAL_REPOSITORY_TASK, subject: SEAL_SUBJECT(built.epoch), state: 'present', remote_version: built.epoch.slice(0, 80), details: built.details }); if (!o.ok) return o
      cap.restoreSeals.put(built.epoch, o.envelope, built.details.seal_at, built.inventory); return { ok: true, envelope: o.envelope, duplicate: false, inventory: built.inventory }
    }
    const x = cap.task(params.task_id, { observeOnly: op === 'observe_production' || op === 'observe_merge_order' }); if (!x.ok) return x
    switch (op) {
      // ---------------------------------------------------------------- merge receipt: PR merged, exact candidate, expected base, permitted form, permitted content, fresh read
      case 'issue_merge_receipt': {
        if (!x.c || !x.d?.pr_number) return refuse('ISSUER.NO_CURRENT_CANDIDATE')
        if (!cap.candidateAgrees(x.t, x.c, x.base)) return refuse('ISSUER.CANDIDATE_FACTS_DISAGREE')
        const r = cap.remote(x); const pr = r.view.prs.find((p) => p.number === x.d.pr_number)
        if (!pr || pr.merged !== true) return refuse('ISSUER.PR_NOT_MERGED')
        if (pr.head_sha !== x.c.candidate_sha || pr.head_ref !== x.d.branch || pr.base_ref !== 'main' || pr.author !== 'patelrep-v3-publisher[bot]') return refuse('ISSUER.MERGED_PR_NOT_THE_CANDIDATE')
        const c = r.view.commits?.[pr.merge_commit_sha] ? { sha: pr.merge_commit_sha, ...r.view.commits[pr.merge_commit_sha] } : null
        const tried = contract.allowed_merge_methods.map((m) => verifyMergeLineage({ method: m, expectedBase: x.base, candidate: x.c.candidate_sha, candidateTree: x.c.tree_digest, commit: c }))
        const l = tried.find((t) => t.ok); if (!l) return refuse('ISSUER.MERGE_LINEAGE_REFUSED', tried.map((t) => t.code).join('|'))
        if (!isAncestor(r.view.commits, pr.merge_commit_sha, r.view.main)) return refuse('ISSUER.MERGE_COMMIT_NOT_ON_MAIN')
        return document(cap, 'merge_receipt', { pr_number: pr.number, candidate_sha: x.c.candidate_sha, candidate_tree: x.c.tree_digest, base_sha: x.base, merge_commit_sha: pr.merge_commit_sha, method: l.method, parents: c.parents, tree: c.tree,
          merged_by: pr.merged_by ?? 'unknown', independent_actor: pr.merged_by !== V3_APP_ACTORS.merger, merged_at: pr.merged_at ?? null, observed_main: r.view.main }, x, `merge_receipt:${x.t.task_id}:${x.c.candidate_sha}:${pr.merge_commit_sha}`, cap.binds(x))
      }
      // ---------------------------------------------------------------- release decision: from the trusted change set of the VERIFIED merge (tree(merge) == tree(candidate), parent == base)
      case 'issue_release_decision': {
        const rc = cap.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=? AND candidate_sha=?').get(x.t.task_id, x.t.head_sha); if (!rc) return refuse('ISSUER.NO_MERGE_RECEIPT')
        // D3.9 R-53: the receipt ROW is the controller's record; the decision is issued only for a merge the READER itself receipted (its own store), for exactly this task and candidate
        if (rc.task_id !== x.t.task_id || rc.candidate_sha !== x.t.head_sha || !cap.ownIssued('merge_receipt', `merge_receipt:${rc.task_id}:${rc.candidate_sha}:${rc.merge_commit_sha}`)) return refuse('ISSUER.RECEIPT_NOT_ISSUED_BY_READER')
        const f = cap.facts.candidate({ repository: x.t.repository, base_sha: rc.base_sha, candidate_sha: rc.candidate_sha }); if (!f?.ok || !Array.isArray(f.paths) || f.tree_digest !== rc.candidate_tree) return refuse('ISSUER.CHANGE_SET_UNAVAILABLE')
        const k = classifyChange(f.paths)
        return document(cap, 'release_decision', { merge_commit_sha: rc.merge_commit_sha, decision: k.decision, deployable: k.deployable.slice(0, 50), mobile: k.mobile.slice(0, 50), unclassified: k.unclassified.slice(0, 50), non_deployable_count: k.non_deployable.length, paths_digest: digestOf(f.paths) },
          x, `release_decision:${x.t.task_id}:${rc.merge_commit_sha}`, cap.binds(x))
      }
      // ---------------------------------------------------------------- the compact signed production observation the deterministic controller and classifier act on
      case 'observe_production': {
        const r = cap.remote(x); const p = prodOf(r.view); if (!p) return refuse('READER.PRODUCTION_UNREACHABLE')
        const rel = params.release_id ? releaseRow(cap, params.release_id) : null
        const run = rel ? releaseRunOf(p, rel, cap) : null; const ev = run ? artifact(p, run.id, 'production-release-evidence') : null; const st = run ? stabilizationOf(p, run.id) : null
        const inc = run ? incidentOf(p, run.id) : openIncident(p); const rb = inc?.rollback_run_id ? p.runs.find((y) => y.id === inc.rollback_run_id) : null
        const v3rb = rel ? p.runs.filter((y) => y.workflow === WORKFLOWS.rollback && /^v3-rec-/.test(y.inputs?.automation_source_run_id ?? '') && cap.ledger.db.prepare('SELECT 1 FROM production_recoveries WHERE release_id=? AND json_extract(detail_json,\'$.request_id\')=?').get(rel.release_id, y.inputs.automation_source_run_id)) : []
        const rbe = (y) => (y ? { run_id: y.id, status: y.status, conclusion: y.conclusion, disposition: artifact(p, y.id, 'production-rollback-evidence')?.disposition ?? null, target: y.inputs?.target_version ?? null, by: y.actor } : null)
        return cap.observation({ repository: x.t.repository, task_id: x.t.task_id, subject: `production:${rel?.release_id ?? 'current'}`, state: 'present', remote_version: `${runtimeOf(p).sha.slice(0, 12)}:${p.runs.length}`,
          details: { release: run ? { run_id: run.id, release_sha: run.inputs?.release_sha ?? null, status: run.status, conclusion: run.conclusion, completed_at: run.completed_at ?? null, disposition: ev?.disposition ?? null, refusal: ev?.refusal ?? null, mutations: ev?.mutations ?? null, production_verified: ev?.production_verified ?? null, version: ev?.candidate?.version ?? null } : null,
            stabilization: st?.art ? { run_id: st.run.id, classification: st.art.classification, outcome: st.art.stabilization.outcome, probes_failed: st.art.stabilization.probes.filter((q) => !q.ok).length } : null,
            incident: inc ? { id: inc.id, class: inc.class, state: inc.state, rollback_run_id: inc.rollback_run_id, quarantined: inc.quarantined === true, failed_sha: inc.failed_sha } : null,
            rollback: rbe(rb), v3_rollbacks: v3rb.map(rbe).slice(0, 5), runtime: runtimeOf(p), busy: busyOf(p), managed_release: p.releases.at(-1), deploy_health: p.deploy_health.slice(-6) } })
      }
      // ---------------------------------------------------------------- D3.9 R-54: the order in which V3 merges LANDED ON MAIN, from the reader's own read of the remote first-parent chain — never the controller's recording order
      case 'observe_merge_order': {
        const r = cap.remote(x); const chain = firstParentChain(r.view.commits, r.view.main); const index = new Map(chain.map((s, i) => [s, i]))
        // D3.9-R A9 (REL-2): only the WINDOW after the production runtime (the reader's own read) is ranked — receipts at or before it are already in production and are counted, never listed. Without a readable
        // runtime on the chain there is no window (everything is considered, still bounded below). Every receipt row is scanned (no recording-order LIMIT: a newer merge can never fall off the end).
        const p = prodOf(r.view); const rt = p ? runtimeOf(p) : null; const w = rt && index.has(rt.sha) ? index.get(rt.sha) : -1
        const after = params.after_index === undefined ? w : params.after_index; if (!Number.isSafeInteger(after) || after < w) return refuse('ISSUER.MERGE_ORDER_BAD_CURSOR')
        const order = []; const unordered = []; const inProduction = []; let before = 0
        // D3.9-R2 (M8): a PENDING task whose merge is at or before the production runtime is not "unordered" (before: reported as nothing and then owner-blocked as RANGE_MERGE_NOT_ON_MAIN) — it is listed explicitly
        // as already in production (bounded, loud overflow), so the controller can name it accurately; it is never silently omitted
        const pending = new Set(cap.ledger.db.prepare("SELECT task_id FROM tasks WHERE cancelled=0 AND state IN ('merged','production_incident')").all().map((t) => t.task_id))
        for (const rc of cap.ledger.db.prepare('SELECT task_id, candidate_sha, merge_commit_sha FROM merge_receipts ORDER BY rowid').all()) {
          // a receipt the reader did not issue itself, or a merge commit that is not on main's first-parent chain, has NO independent position (it is reported, never ranked)
          const i = index.get(rc.merge_commit_sha)
          if ((i !== undefined && i <= w) || (i === undefined && rt && w >= 0 && isAncestor(r.view.commits, rc.merge_commit_sha, rt.sha))) { before += 1; if (pending.has(rc.task_id)) inProduction.push({ merge_commit_sha: rc.merge_commit_sha }); continue } // already in production
          if (!cap.ownIssued('merge_receipt', `merge_receipt:${rc.task_id}:${rc.candidate_sha}:${rc.merge_commit_sha}`)) unordered.push({ merge_commit_sha: rc.merge_commit_sha, reason: 'RANGE_RECEIPT_NOT_ISSUED_BY_READER' })
          else if (i === undefined) unordered.push({ merge_commit_sha: rc.merge_commit_sha, reason: 'RANGE_MERGE_NOT_ON_MAIN' })
          else if (i > after) order.push({ merge_commit_sha: rc.merge_commit_sha, index: i })
        }
        if (unordered.length > MERGE_ORDER_LIMITS.unordered) return refuse('ISSUER.MERGE_ORDER_UNORDERED_OVERFLOW') // loud, never a silent truncation
        if (inProduction.length > MERGE_ORDER_LIMITS.unordered) return refuse('ISSUER.MERGE_ORDER_IN_PRODUCTION_OVERFLOW')
        order.sort((a, b) => a.index - b.index); const first = params.after_index === undefined
        // the page shrinks until the signed details fit the observation cap with margin (the unordered / in-production lists ride on the first page): bounded evidence, the cursor carries the rest
        const details = (n) => { const page = order.slice(0, n); return { main: r.view.main, chain_length: chain.length, window: { production_sha: w >= 0 ? rt.sha : null, production_index: w, released_before: before }, order: page, unordered: first ? unordered : [], in_production: first ? inProduction : [], ...(order.length > page.length ? { next_after_index: page.at(-1).index } : {}) } }
        let n = MERGE_ORDER_LIMITS.page; while (n > 1 && JSON.stringify(details(n)).length > MERGE_ORDER_LIMITS.details_bytes) n = Math.floor(n * 0.75)
        if (JSON.stringify(details(n)).length > MERGE_ORDER_LIMITS.details_bytes) return refuse('ISSUER.MERGE_ORDER_DETAILS_OVERFLOW')
        return cap.observation({ repository: x.t.repository, task_id: x.t.task_id, subject: 'merge_order:main', state: 'present', remote_version: r.view.main, details: details(n) })
      }
      // ---------------------------------------------------------------- release admission: exact target, complete verified range, production compatible, nothing else running
      case 'issue_release_admission': {
        const rel = releaseRow(cap, params.release_id); if (!rel || rel.anchor_task_id !== x.t.task_id || rel.kind !== 'release' || rel.state !== 'planned') return refuse('ISSUER.RELEASE_NOT_PLANNED_FOR_TASK')
        const r = cap.remote(x); const p = prodOf(r.view); if (!p) return refuse('READER.PRODUCTION_UNREACHABLE')
        const anchor = cap.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=? AND merge_commit_sha=?').get(x.t.task_id, rel.target_sha); if (!anchor) return refuse('ISSUER.TARGET_NOT_A_VERIFIED_MERGE')
        if (!cap.ownIssued('merge_receipt', `merge_receipt:${anchor.task_id}:${anchor.candidate_sha}:${anchor.merge_commit_sha}`)) return refuse('ISSUER.TARGET_RECEIPT_NOT_ISSUED_BY_READER') // D3.9 R-53: the anchor's receipt row is not proof by itself
        if (!isAncestor(r.view.commits, rel.target_sha, r.view.main)) return refuse('ISSUER.TARGET_NOT_ON_MAIN')
        // Gamma S8 (D1, R-38/C-3): the CI Gate of the exact target counts only as the job's own check run of the newest push run of the TRUSTED ci.yml on main (github-actions app, complete job listing) — never a check by name and sha
        if (checkState(r.view, { name: 'CI Gate', workflow: CHECK_WORKFLOWS.ci, head_sha: rel.target_sha, head_branch: 'main', events: ['push'] }).state !== 'success') return refuse('ISSUER.TARGET_CI_NOT_GREEN')
        if (busyOf(p)) return refuse('ISSUER.PRODUCTION_BUSY')
        const rt = runtimeOf(p); if (!rt.consistent) return refuse('ISSUER.RUNTIME_INCONSISTENT')
        const inc = openIncident(p)
        if (inc && !(inc.quarantined && isAncestor(r.view.commits, inc.failed_sha, rel.target_sha))) return refuse('ISSUER.INCIDENT_OPEN_NOT_REENTRY') // only a forward fix that descends from the failed sha re-enters
        if (!inc && p.releases.at(-1).sha !== rt.sha) return refuse('ISSUER.RUNTIME_NOT_THE_MANAGED_RELEASE')
        const range = releaseRange(r.view.commits, rt.sha, rel.target_sha); if (!range || !range.length) return refuse('ISSUER.TARGET_NOT_FORWARD_OF_PRODUCTION')
        const listed = cap.ledger.db.prepare('SELECT * FROM release_tasks WHERE release_id=?').all(rel.release_id)
        // D3.9 R-53: every LISTED member pairs a task with ITS OWN merge commit, and that merge is one the reader receipted itself (a controller-written release_tasks row proves nothing)
        for (const y of listed) { const m = cap.ledger.db.prepare('SELECT * FROM merge_receipts WHERE merge_commit_sha=?').get(y.merge_commit_sha)
          if (!m || m.task_id !== y.task_id || !cap.ownIssued('merge_receipt', `merge_receipt:${m.task_id}:${m.candidate_sha}:${m.merge_commit_sha}`)) return refuse('ISSUER.RELEASE_MEMBER_NOT_AUTHENTICATED', y.task_id.slice(0, 40)) }
        const included = []; const external = []
        for (const m of range) {
          const rc = cap.ledger.db.prepare('SELECT * FROM merge_receipts WHERE merge_commit_sha=?').get(m)
          if (rc) { const v = authenticateRangeMerge(cap, r.view, rc, m, contract); if (!v.ok) return refuse(v.code, m.slice(0, 12)); included.push({ task_id: rc.task_id, merge_commit_sha: m, decision: v.decision }); continue }
          const pr = r.view.prs.find((q) => q.merged && q.merge_commit_sha === m)
          const gate = (n, sha) => r.view.checks.some((k) => k.name === n && k.head_sha === sha && k.conclusion === 'success')
          // Opus review M1: a change V3 did not merge (even a gated human PR) is never deployed on V3's authority — its paths (migrations, auth, billing) were never classified by V3. Owner decision until P10 defines it.
          if (pr && gate('Staging Gate', pr.head_sha) && gate('CI Gate', pr.head_sha) && r.view.commits[m]?.tree === r.view.commits[pr.head_sha]?.tree) return refuse('ISSUER.EXTERNAL_CHANGE_NOT_AUTHORIZED', `pr-${pr.number}`)
          return refuse('ISSUER.UNVERIFIED_INCLUDED_CHANGE', m.slice(0, 12))
        }
        // complete: every V3 change in the range that needs a release is listed; anything else listed must already be contained in the running production (e.g. a task whose earlier release failed)
        const needed = included.filter((y) => y.decision === 'release_required').map((y) => y.task_id)
        if (needed.some((tid) => !listed.some((y) => y.task_id === tid))) return refuse('ISSUER.RELEASE_TASKS_INCOMPLETE')
        if (listed.some((y) => !range.includes(y.merge_commit_sha) && !isAncestor(r.view.commits, y.merge_commit_sha, rt.sha))) return refuse('ISSUER.RELEASE_TASK_NOT_IN_RANGE')
        const fence = p10AdmissionFields(cap, contract, p, 'release'); if (!fence.ok) return fence
        const fields = { release_id: rel.release_id, request_id: currentRequestId(cap.ledger, rel), target_sha: rel.target_sha, workflow: WORKFLOWS.release, version_bump: REPOSITORY_RELEASE_CONTRACT.automated_version_bump, tasks: included, external,
          range, production_before: { sha: rt.sha, version: rt.version }, previous_release: p.releases.at(-1), reentry_source_run_id: inc?.rollback_run_id != null ? String(inc.rollback_run_id) : null,
          ...fence.fields } // R-49: the P10 workflow refuses this request after valid_until; R-62: and refuses a run whose own workflow blob differs // review O3: never the string 'null'
        return document(cap, 'release_admission', fields, x, `release_admission:${rel.release_id}:${cap.clock()}`, { ...cap.binds(x), subject_sha: rel.target_sha })
      }
      // ---------------------------------------------------------------- release receipt: the trusted workflow run of OUR request, released, the exact runtime, the managed record
      case 'issue_release_receipt': {
        const rel = releaseRow(cap, params.release_id); if (!rel || rel.anchor_task_id !== x.t.task_id) return refuse('ISSUER.RELEASE_UNKNOWN')
        const r = cap.remote(x); const p = prodOf(r.view); if (!p) return refuse('READER.PRODUCTION_UNREACHABLE')
        const run = releaseRunOf(p, rel, cap); if (!run || run.workflow !== WORKFLOWS.release) return refuse('ISSUER.RELEASE_RUN_NOT_FOUND')
        if (run.status !== 'completed') return refuse('ISSUER.RELEASE_RUN_NOT_COMPLETED')
        const ev = artifact(p, run.id, 'production-release-evidence')
        if (!ev || ev.disposition !== 'released' || ev.production_verified !== true || ev.candidate.release_sha !== rel.target_sha || ev.mutations.api !== 'deployed_and_verified' || ev.mutations.web !== 'deployed_and_verified' || ev.mutations.release_record !== 'created') return refuse('ISSUER.RELEASE_NOT_RELEASED', ev?.disposition ?? 'none')
        const rt = runtimeOf(p); if (rt.sha !== rel.target_sha || rt.version !== ev.candidate.version || !rt.consistent) return refuse('ISSUER.RUNTIME_NOT_THE_RELEASE')
        if (!p.releases.some((y) => y.tag === ev.candidate.version && y.sha === rel.target_sha && !y.draft)) return refuse('ISSUER.RELEASE_RECORD_MISSING')
        return document(cap, 'release_receipt', { release_id: rel.release_id, target_sha: rel.target_sha, run_id: run.id, version: ev.candidate.version, completed_at: run.completed_at, mutations: ev.mutations }, x, `release_receipt:${rel.release_id}:${run.id}`, { ...cap.binds(x), subject_sha: rel.target_sha })
      }
      // ---------------------------------------------------------------- production verification: NEVER one request — stabilization outcome + spaced health reads + identity + no incident
      case 'issue_production_verification': {
        const rel = releaseRow(cap, params.release_id); if (!rel || rel.anchor_task_id !== x.t.task_id || !['released', 'stabilizing'].includes(rel.state) || !rel.version) return refuse('ISSUER.RELEASE_NOT_RELEASED')
        const r = cap.remote(x); const p = prodOf(r.view); if (!p) return refuse('READER.PRODUCTION_UNREACHABLE')
        const run = releaseRunOf(p, rel, cap); const st = run ? stabilizationOf(p, run.id) : null
        if (!st?.art) return refuse('ISSUER.STABILIZATION_PENDING')
        const reads = p.deploy_health.filter((h) => h.at > run.completed_at)
        const outcome = st.art.stabilization.outcome
        if (st.art.classification !== 'stabilize_released' || !['stable', 'transient_unconfirmed'].includes(outcome)) return refuse('ISSUER.STABILIZATION_FAILED', outcome ?? st.art.classification)
        const need = RELEASE_DEFAULTS.minHealthReads + (outcome === 'transient_unconfirmed' ? 1 : 0) // an unconfirmed probe failure needs one more clean independent read
        if (reads.some((h) => !h.ok || h.sha !== rel.target_sha)) return refuse('ISSUER.HEALTH_READ_FAILED')
        if (reads.length < need || reads.at(-1).at - reads[0].at < RELEASE_DEFAULTS.healthReadGapMs || cap.clock() - run.completed_at < RELEASE_DEFAULTS.stabilizationWindowMs) return refuse('ISSUER.STABILIZATION_WINDOW_OPEN')
        const rt = runtimeOf(p)
        if (rt.sha !== rel.target_sha || rt.version !== rel.version || !rt.consistent) return refuse('ISSUER.RUNTIME_NOT_THE_RELEASE')
        if (!rt.healthy) return refuse('ISSUER.RUNTIME_UNHEALTHY')
        if (openIncident(p)) return refuse('ISSUER.INCIDENT_OPEN') // before the address: an address nobody could prove must not hide an incident, which is a reason for a rollback
        // a page that does not name its API is unproven, never right; only a WRONG address is a reason for a rollback (recovery-policy.mjs)
        if (!rt.api_url_ok) return refuse(typeof p.runtime.web.api_url === 'string' ? 'ISSUER.API_URL_DRIFT' : 'ISSUER.API_URL_UNVERIFIED')
        return document(cap, 'production_verification', { release_id: rel.release_id, target_sha: rel.target_sha, version: rel.version, stabilization: { run_id: st.run.id, outcome }, health_reads: reads.slice(-6), runtime: rt }, x, `production_verification:${rel.release_id}:e${x.t.fencing_token}`, { candidate_sha: x.t.head_sha, subject_sha: rel.target_sha })
      }
      // ---------------------------------------------------------------- recovery admission: a V3 rollback ONLY when the existing automation will not do it and it is SAFE
      case 'issue_recovery_admission': {
        const rel = releaseRow(cap, params.release_id); const rec = idOf(params.recovery_id) ? cap.ledger.db.prepare('SELECT * FROM production_recoveries WHERE recovery_id=? AND release_id=?').get(params.recovery_id, params.release_id) : null
        if (!rel || !rec || rel.anchor_task_id !== x.t.task_id || rec.strategy !== 'dispatch_rollback') return refuse('ISSUER.RECOVERY_NOT_PLANNED')
        const r = cap.remote(x); const p = prodOf(r.view); if (!p) return refuse('READER.PRODUCTION_UNREACHABLE')
        const run = releaseRunOf(p, rel, cap); const ev = run ? artifact(p, run.id, 'production-release-evidence') : null; const inc = run ? incidentOf(p, run.id) : null
        if (!ev || !inc || inc.state !== 'open') return refuse('ISSUER.NO_OPEN_INCIDENT_FOR_RELEASE')
        if (inc.rollback_run_id) return refuse('ISSUER.EXISTING_ROLLBACK_PRESENT') // the existing automation already acts: observe it, never a second rollback
        if (ev.mutations.database !== 'no_change') return refuse('ISSUER.ROLLBACK_UNSAFE_DATABASE') // never a reverse migration, never an automatic rollback over a schema change
        const target = p.releases.find((y) => y.tag === ev.previous_release.tag && y.sha === ev.previous_release.sha && !y.draft); if (!target) return refuse('ISSUER.KNOWN_GOOD_TARGET_UNVERIFIED')
        if (!isAncestor(r.view.commits, target.sha, r.view.main)) return refuse('ISSUER.KNOWN_GOOD_TARGET_NOT_ON_MAIN')
        const day = p.runs.filter((y) => y.workflow === WORKFLOWS.rollback && y.inputs?.target_version === target.tag && cap.clock() - y.created_at < 24 * 3600_000)
        if (day.length >= RELEASE_DEFAULTS.maxRollbacksPerTargetPerDay) return refuse('ISSUER.ROLLBACK_CIRCUIT_OPEN') // the loop guard: one automated rollback to a target per day
        if (busyOf(p)) return refuse('ISSUER.PRODUCTION_BUSY')
        const req = JSON.parse(rec.detail_json).request_id
        const fence = p10AdmissionFields(cap, contract, p, 'rollback'); if (!fence.ok) return fence
        return document(cap, 'recovery_admission', { release_id: rel.release_id, recovery_id: rec.recovery_id, request_id: req, workflow: WORKFLOWS.rollback, target_version: target.tag, target_sha: target.sha, failed_sha: rel.target_sha, incident_id: inc.id, ...fence.fields }, x, `recovery_admission:${rec.recovery_id}:${cap.clock()}`, { ...cap.binds(x), subject_sha: target.sha })
      }
      // ---------------------------------------------------------------- recovery receipt: a rollback (ours or the existing automation's) restored the known-good runtime
      case 'issue_recovery_receipt': {
        const rel = releaseRow(cap, params.release_id); const rec = idOf(params.recovery_id) ? cap.ledger.db.prepare('SELECT * FROM production_recoveries WHERE recovery_id=? AND release_id=?').get(params.recovery_id, params.release_id) : null
        if (!rel || !rec || rel.anchor_task_id !== x.t.task_id) return refuse('ISSUER.RECOVERY_UNKNOWN')
        const r = cap.remote(x); const p = prodOf(r.view); if (!p) return refuse('READER.PRODUCTION_UNREACHABLE')
        const run = releaseRunOf(p, rel, cap); const inc = run ? incidentOf(p, run.id) : null; const req = JSON.parse(rec.detail_json).request_id ?? null
        // D3.9-R A9 (REL-4): among the runs of the CURRENT request id (rotated after a proven absence), a completed one is preferred over a stale / refused one, newest first — never simply the first listed
        const rbs = p.runs.filter((y) => y.workflow === WORKFLOWS.rollback && (req ? y.inputs?.automation_source_run_id === req : y.id === inc?.rollback_run_id)).sort((a, b) => (b.status === 'completed') - (a.status === 'completed') || b.id - a.id); const rb = rbs[0]
        if (!rb || rb.status !== 'completed') return refuse('ISSUER.ROLLBACK_NOT_COMPLETED')
        const ev = artifact(p, rb.id, 'production-rollback-evidence'); if (!ev || ev.disposition !== 'restored' || ev.after_runtime?.state !== 'verified_target') return refuse('ISSUER.ROLLBACK_NOT_RESTORED', ev?.disposition ?? 'none')
        if (rec.target_sha && ev.target.sha !== rec.target_sha) return refuse('ISSUER.ROLLBACK_NOT_THE_ADMITTED_TARGET')
        const rt = runtimeOf(p); if (rt.sha !== ev.target.sha || rt.version !== ev.target.version || !rt.consistent || !rt.healthy) return refuse('ISSUER.RUNTIME_NOT_RESTORED')
        return document(cap, 'recovery_receipt', { release_id: rel.release_id, recovery_id: rec.recovery_id, rollback_run_id: rb.id, by: req ? 'v3_request' : 'existing_automation', restored_sha: rt.sha, restored_version: rt.version, incident_id: inc?.id ?? null, quarantined: inc?.quarantined === true }, x, `recovery_receipt:${rec.recovery_id}:${rb.id}`, { ...cap.binds(x), subject_sha: rt.sha })
      }
      default: return refuse('ISSUER.UNKNOWN_OPERATION')
    }
  },
})
export const RELEASE_READER_EXTENSION = createReleaseReaderExtension()
/**
 * D3.9-R A1: the restore-seal READ alone (same handler, ONE operation) for configurations without the full release reader (the D3.6 delivery harness). The mandatory effect gate always asks a reader for the seal;
 * without one every tick is refused (RESTORE.SEAL_READER_UNAVAILABLE) — this grants nothing but that read.
 */
export const RESTORE_SEAL_READER_EXTENSION = Object.freeze({ ops: Object.freeze({ delivery_verifier: Object.freeze(['observe_restore_seal']) }), handle: (op, params, cap) => (op === 'observe_restore_seal' ? RELEASE_READER_EXTENSION.handle(op, params, cap) : Promise.resolve({ ok: false, code: 'ISSUER.OPERATION_NOT_PERMITTED_FOR_IDENTITY' })) })
