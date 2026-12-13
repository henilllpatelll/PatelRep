// Proposal P10 (frozen candidate, D3.7 requirement 8; G-RELEASE-WORKFLOW-V3-MODE; R-49 / F-4, R-62 / F-10).
// The production workflows' V3 mode: the FIRST job of production-release.yml / production-rollback.yml runs this before any
// production Environment job. A V3 request is accepted only when ALL hold, in this order (fail closed, one code per refusal):
//   1. App and operation identity: the request id is `v3-rel-<24 hex>` (release) / `v3-rec-<24 hex>` (rollback); github.actor
//      AND github.triggering_actor are that role's V3 App; the run is attempt 1 (a V3 request is never re-run). The publisher
//      and merger Apps are refused explicitly.
//   2. The reader-signed admission (`admission_artifact` input, base64 JSON, <= 8 KB): Ed25519 over the V3 document domain plus
//      the canonical document, under a reader key pinned by the OWNER in repository variables (never from the request).
//   3. Request binding: the signed document is an admission of the right kind whose request id, workflow, target and every
//      dispatch input equal this run's inputs.
//   4. R-49 expiry fence: `valid_until` is present, after `observed_at`, at most MAX_ADMISSION_VALIDITY_MS after it, equal to the
//      unsigned `admission_valid_until` input, and not passed; a runner clock before `observed_at - SKEW_MS` is inconsistent.
//   5. R-62 workflow-definition binding: the admission names the git blob of this workflow file at the admitted commit; it must
//      equal `git rev-parse HEAD:<workflow>` of this run's own checkout. That blob also pins the workflow-level
//      `concurrency: { group: production-deploy, cancel-in-progress: false }`, which serializes EVERY production release and
//      rollback run: a second run of the same request starts only after the first has finished, so it always sees it.
//   6. P10-IR-01 replay detection (`decideDedupe`) — EVIDENCE, kept beside the atomic claim (INT-01, `claimV3Request`, the job after this one): the listing of every run of this workflow created since
//      `observed_at - SKEW_MS` must be complete and consistent (unique positive run ids, a stable total, nothing truncated); THIS
//      run must be visible in it with a run name that binds exactly this request id, created inside the admission window; any
//      other run carrying the request id refuses (an earlier one: REQUEST_ALREADY_SEEN; a later, still pending one:
//      REQUEST_DUPLICATE_PENDING), so concurrent or delayed duplicates all fail closed.
//   7. The admission is real: `simulated` must be exactly `false`. Checked LAST (still mandatory) so the labelled simulator can
//      exercise every other check with the REAL verifier; a simulated admission can never start production.
// P10-IR-02: `bind-target <mode>` runs in the job that RESOLVES the production target and refuses unless the commit actually
// resolved there (a rollback tag can move after admission) equals the admitted, signed `target_sha` this first job emitted.
// Nothing here relaxes an existing check: owner, eligibility, provenance, target guards, environments and ordering stay as they are.
import { createPublicKey, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { canonicalize, digestOf } from './developer-harness-v3/lib/canonical.mjs'
import { DOCUMENT_DOMAIN } from './developer-harness-v3/orchestrator/release/release-contract.mjs'

export const V3_PRODUCTION_MODES = Object.freeze({
  release: Object.freeze({ workflow: '.github/workflows/production-release.yml', app: 'patelrep-v3-releaser[bot]', kind: 'release_admission', id: /^v3-rel-[0-9a-f]{24}$/ }),
  rollback: Object.freeze({ workflow: '.github/workflows/production-rollback.yml', app: 'patelrep-v3-recovery[bot]', kind: 'recovery_admission', id: /^v3-rec-[0-9a-f]{24}$/ }),
})
export const REFUSED_V3_APPS = Object.freeze(['patelrep-v3-publisher[bot]', 'patelrep-v3-merger[bot]'])
export const MAX_ADMISSION_ARTIFACT_BYTES = 8192
/** Clock skew tolerated between the reader that observed the admission and GitHub / the runner. */
export const SKEW_MS = 5 * 60_000
/** The longest admission validity a workflow accepts (the reader's default is 30 minutes, FENCE_DEFAULTS.requestValidityMs). */
export const MAX_ADMISSION_VALIDITY_MS = 60 * 60_000
/** The run name (`run-name`) suffix both workflows give an automated request; the request id is its exact last token. */
export const RUN_NAME_REQUEST = /\(automated request from run (v3-(?:rel|rec)-[0-9a-f]{24})\)$/
export const isV3RequestId = (v) => typeof v === 'string' && /^v3-(rel|rec)-[0-9a-f]{24}$/.test(v)

const refuse = (code) => Object.freeze({ ok: false, code })
const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype
const exactKeys = (o, keys) => plain(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
const RUN_ID = /^[1-9][0-9]{0,19}$/
const GITHUB_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const SHA = /^[0-9a-f]{40}$/

/** Decodes the dispatch input. Strict base64 (no whitespace, canonical padding), bounded, JSON object with exactly two members. */
export function decodeAdmissionArtifact(b64) {
  if (typeof b64 !== 'string' || b64.length === 0) return refuse('P10.ADMISSION_ARTIFACT_MISSING')
  if (b64.length > Math.ceil(MAX_ADMISSION_ARTIFACT_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return refuse('P10.ADMISSION_ARTIFACT_MALFORMED')
  const raw = Buffer.from(b64, 'base64')
  if (raw.length > MAX_ADMISSION_ARTIFACT_BYTES || raw.toString('base64') !== b64) return refuse('P10.ADMISSION_ARTIFACT_MALFORMED')
  let a; try { a = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) } catch { return refuse('P10.ADMISSION_ARTIFACT_MALFORMED') }
  if (!exactKeys(a, ['document', 'document_signature']) || !plain(a.document) || !exactKeys(a.document_signature, ['alg', 'key_id', 'value'])) return refuse('P10.ADMISSION_ARTIFACT_SHAPE')
  return Object.freeze({ ok: true, document: a.document, signature: a.document_signature })
}

/** Ed25519 over DOCUMENT_DOMAIN[kind] + canonicalize(document): exactly the reader's signDocument message. */
export function verifyAdmissionSignature({ document, signature, kind, readerKeys }) {
  if (signature.alg !== 'ed25519' || typeof signature.key_id !== 'string' || typeof signature.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature.value)) return refuse('P10.SIGNATURE_MALFORMED')
  if (!plain(readerKeys) || Object.keys(readerKeys).length === 0) return refuse('P10.READER_KEYS_NOT_PINNED')
  if (!Object.hasOwn(readerKeys, signature.key_id)) return refuse('P10.SIGNATURE_KEY_NOT_PINNED')
  let msg; try { msg = Buffer.from(`${DOCUMENT_DOMAIN[kind]}${canonicalize(document)}`, 'utf8') } catch { return refuse('P10.DOCUMENT_NOT_CANONICAL') }
  let ok = false
  try {
    const key = createPublicKey({ key: Buffer.from(readerKeys[signature.key_id], 'base64'), format: 'der', type: 'spki' })
    ok = key.asymmetricKeyType === 'ed25519' && verify(null, msg, key, Buffer.from(signature.value, 'base64'))
  } catch { ok = false }
  return ok ? Object.freeze({ ok: true }) : refuse('P10.SIGNATURE_INVALID')
}

/** The dispatch inputs each admission kind must equal exactly (absent optional inputs are null on both sides). */
function bindingFailure(mode, d, inputs) {
  const eq = (a, b) => (a ?? null) === (b === '' ? null : (b ?? null))
  if (mode === 'release') {
    if (typeof inputs.release_sha !== 'string' || !SHA.test(inputs.release_sha)) return 'P10.RELEASE_SHA_REQUIRED'
    if (d.target_sha !== inputs.release_sha) return 'P10.TARGET_MISMATCH'
    if (d.version_bump !== inputs.version_bump) return 'P10.VERSION_BUMP_MISMATCH'
    if (!eq(d.reentry_source_run_id, inputs.reentry_source_run_id)) return 'P10.REENTRY_MISMATCH'
  } else {
    if (typeof d.target_version !== 'string' || d.target_version !== inputs.target_version) return 'P10.TARGET_MISMATCH'
    if (typeof d.target_sha !== 'string' || !SHA.test(d.target_sha)) return 'P10.TARGET_SHA_MISSING'
  }
  return null
}

/**
 * P10-IR-01. Pure deduplication / replay decision over the run listing of this workflow.
 * @param {{requestId:string, runId:string|number, runs:Array<{id, display_title, created_at}>, observedAt:number, validUntil:number}} o
 * @returns {{ok:true}|{ok:false, code:string}}
 */
export function decideDedupe({ requestId, runId, runs, observedAt, validUntil }) {
  if (!Array.isArray(runs)) return refuse('P10.DEDUPE_LISTING_INCOMPLETE')
  const self = String(runId ?? '')
  if (!RUN_ID.test(self) || !isV3RequestId(requestId) || !Number.isSafeInteger(observedAt) || !Number.isSafeInteger(validUntil)) return refuse('P10.DEDUPE_LISTING_INCONSISTENT')
  const seen = new Set(); let current = null; const others = []
  for (const r of runs) {
    if (!plain(r)) return refuse('P10.DEDUPE_LISTING_INCONSISTENT')
    const id = String(r.id ?? '')
    if (!RUN_ID.test(id) || seen.has(id)) return refuse('P10.DEDUPE_LISTING_INCONSISTENT') // a duplicate run id = a shifted page or a corrupted listing
    seen.add(id)
    if (typeof r.display_title !== 'string' || typeof r.created_at !== 'string' || !GITHUB_TIME.test(r.created_at)) return refuse('P10.DEDUPE_LISTING_INCONSISTENT')
    const m = RUN_NAME_REQUEST.exec(r.display_title); const carried = m ? m[1] : null
    if (carried !== requestId && r.display_title.includes(requestId)) return refuse('P10.DEDUPE_LISTING_INCONSISTENT') // names the request but does not bind it exactly: never guessed either way
    if (id === self) current = { carried, created: Date.parse(r.created_at) }
    else if (carried === requestId) others.push(BigInt(id))
  }
  if (!current) return refuse('P10.DEDUPE_CURRENT_RUN_NOT_VISIBLE') // a listing that does not show THIS run is not current enough to prove anything
  if (current.carried !== requestId) return refuse('P10.DEDUPE_RUN_NAME_UNBOUND')
  if (!Number.isFinite(current.created) || current.created < observedAt - SKEW_MS || current.created > validUntil) return refuse('P10.RUN_CREATED_OUTSIDE_ADMISSION') // GitHub's own clock: a run created after expiry is refused whatever the runner clock says
  const me = BigInt(self)
  if (others.some((x) => x < me)) return refuse('P10.REQUEST_ALREADY_SEEN')
  if (others.length) return refuse('P10.REQUEST_DUPLICATE_PENDING')
  return Object.freeze({ ok: true })
}

/**
 * Pure decision. `priorRuns` = every run of this workflow created at or after `observed_at - SKEW_MS` ({id, display_title, created_at});
 * `listingComplete` must be true (the caller paginated to the end); `listingInconsistent` true = the listing contradicted itself.
 * `workflowBlobSha` = `git rev-parse HEAD:<workflow>` here.
 * @returns {{ok:true, request_id:string, admission_digest:string, valid_until:number, target_sha:string}|{ok:false, code:string}}
 */
export function verifyV3ProductionRequest({ mode, inputs, actor, triggeringActor, runAttempt, runId, artifact, readerKeys, now, workflowBlobSha, priorRuns, listingComplete, listingInconsistent = false }) {
  const m = V3_PRODUCTION_MODES[mode]; if (!m || !Object.hasOwn(V3_PRODUCTION_MODES, mode)) return refuse('P10.MODE_UNKNOWN')
  const req = inputs?.automation_source_run_id
  if (!m.id.test(String(req ?? ''))) return refuse('P10.REQUEST_ID_INVALID')
  if (REFUSED_V3_APPS.includes(actor) || REFUSED_V3_APPS.includes(triggeringActor)) return refuse('P10.REFUSED_APP')
  if (actor !== m.app || triggeringActor !== m.app) return refuse('P10.ACTOR_NOT_V3_APP')
  if (String(runAttempt) !== '1') return refuse('P10.RERUN_REFUSED')
  const a = decodeAdmissionArtifact(artifact); if (!a.ok) return a
  const s = verifyAdmissionSignature({ document: a.document, signature: a.signature, kind: m.kind, readerKeys }); if (!s.ok) return s
  const d = a.document
  if (d.kind !== m.kind || d.schema !== `patelrep.developer-harness-v3.${m.kind.replace(/_/g, '-')}` || d.version !== 1) return refuse('P10.ADMISSION_KIND_MISMATCH')
  if (d.request_id !== req) return refuse('P10.REQUEST_MISMATCH')
  if (d.workflow !== m.workflow) return refuse('P10.WORKFLOW_MISMATCH')
  const b = bindingFailure(mode, d, inputs); if (b) return refuse(b)
  if (!Number.isSafeInteger(d.valid_until) || !Number.isSafeInteger(d.observed_at) || d.valid_until <= d.observed_at) return refuse('P10.EXPIRY_MISSING')
  if (d.valid_until - d.observed_at > MAX_ADMISSION_VALIDITY_MS) return refuse('P10.VALIDITY_WINDOW_TOO_LONG')
  if (String(inputs.admission_valid_until ?? '') !== String(d.valid_until)) return refuse('P10.VALIDITY_INPUT_MISMATCH') // the controller's admission_valid_until input must be the SIGNED value
  if (!Number.isSafeInteger(now) || now > d.valid_until) return refuse('P10.ADMISSION_EXPIRED')
  if (now < d.observed_at - SKEW_MS) return refuse('P10.CLOCK_INCONSISTENT')
  if (typeof d.workflow_blob_sha !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(d.workflow_blob_sha)) return refuse('P10.WORKFLOW_BLOB_MISSING')
  if (d.workflow_blob_sha !== workflowBlobSha) return refuse('P10.WORKFLOW_BLOB_MISMATCH')
  if (listingInconsistent === true) return refuse('P10.DEDUPE_LISTING_INCONSISTENT')
  if (listingComplete !== true || !Array.isArray(priorRuns)) return refuse('P10.DEDUPE_LISTING_INCOMPLETE')
  const dd = decideDedupe({ requestId: req, runId, runs: priorRuns, observedAt: d.observed_at, validUntil: d.valid_until }); if (!dd.ok) return dd
  if (d.simulated !== false) return refuse('P10.SIMULATED_ADMISSION_REFUSED') // LAST, still mandatory: today's simulated reader documents can never start production
  return Object.freeze({ ok: true, request_id: req, admission_digest: digestOf(d), valid_until: d.valid_until, target_sha: d.target_sha })
}

/** P10-IR-02: the commit the workflow actually RESOLVED (and deploys) must be the admitted, signed `target_sha`. */
export function verifyResolvedTarget({ mode, admittedTargetSha, resolvedSha }) {
  if (!Object.hasOwn(V3_PRODUCTION_MODES, String(mode))) return refuse('P10.MODE_UNKNOWN')
  if (typeof admittedTargetSha !== 'string' || !SHA.test(admittedTargetSha)) return refuse('P10.ADMITTED_TARGET_MISSING')
  if (typeof resolvedSha !== 'string' || !SHA.test(resolvedSha)) return refuse('P10.RESOLVED_TARGET_MISSING')
  if (resolvedSha !== admittedTargetSha) return refuse('P10.RESOLVED_TARGET_MISMATCH')
  return Object.freeze({ ok: true, target_sha: resolvedSha })
}

/**
 * Lists every run of the workflow created at or after `sinceMs`. Never silently truncated: `complete` is true only when every page was
 * read and the listing is consistent; `inconsistent` is true when it contradicted itself (a run id twice, a total that changed between
 * pages, fewer or more runs than the total, a malformed entry).
 */
export async function listRunsSince({ repo, workflowFile, sinceMs, token, fetchImpl = fetch, maxPages = 10 }) {
  const runs = []; const ids = new Set(); let total = null
  const bad = () => ({ complete: false, inconsistent: true, runs })
  if (!Number.isSafeInteger(sinceMs)) return { complete: false, inconsistent: false, runs }
  const since = new Date(sinceMs).toISOString(); const file = workflowFile.split('/').pop()
  for (let page = 1; page <= maxPages; page++) {
    const url = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(file)}/runs?per_page=100&page=${page}&exclude_pull_requests=true&created=${encodeURIComponent(`>=${since}`)}`
    let r; try { r = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } }) } catch { return { complete: false, inconsistent: false, runs } }
    if (!r?.ok) return { complete: false, inconsistent: false, runs }
    let body; try { body = await r.json() } catch { return { complete: false, inconsistent: false, runs } }
    const batch = Array.isArray(body?.workflow_runs) ? body.workflow_runs : null
    if (!batch || !Number.isSafeInteger(body.total_count) || body.total_count < 0) return { complete: false, inconsistent: false, runs }
    if (total === null) total = body.total_count; else if (body.total_count !== total) return bad() // a run was created or deleted between pages: the pages may overlap or skip
    for (const x of batch) {
      const id = String(x?.id ?? '')
      if (!plain(x) || !RUN_ID.test(id) || ids.has(id)) return bad()
      ids.add(id); runs.push({ id: x.id, display_title: x.display_title, created_at: x.created_at })
    }
    if (batch.length < 100 || runs.length >= total) return runs.length === total ? { complete: true, inconsistent: false, runs } : bad()
  }
  return { complete: false, inconsistent: false, runs }
}

/** Retries a listing that contradicted itself (pages shift while runs are created); never accepts one that stays inconsistent. */
async function listConsistently(opts, attempts = 3) {
  let last = { complete: false, inconsistent: false, runs: [] }
  for (let i = 0; i < attempts; i++) { last = await listRunsSince(opts); if (!last.inconsistent) return last }
  return last
}

/**
 * V3 activation INT-01 — the DURABLE, ATOMIC request claim. Serialization (the production-deploy concurrency group) and a complete listing are evidence, not a
 * claim: a run that starts after an earlier one was deleted, or a listing GitHub serves stale, could still replay a request. The claim is GitHub's own create-only
 * primitive: creating `refs/tags/p10-claim/<request_id>` succeeds for exactly ONE caller (POST /git/refs answers 422 "Reference already exists" to every other),
 * and the tag survives the run (the owner's tag ruleset on `p10-claim/**` forbids deleting or moving it). It points at a one-file ORPHAN claim commit (no workflow
 * file, so the workflow token may create it; strict release-version parsing ignores the tag). Order: every verification first (the first job), the claim next,
 * production only after it. Any answer other than a proven creation of THIS ref fails closed; an uncertain claim burns the id (the reader must issue a new request).
 */
export const CLAIM_TAG_PREFIX = 'p10-claim/'
export const claimRefFor = (requestId) => `refs/tags/${CLAIM_TAG_PREFIX}${requestId}`
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/
const DIGEST = /^[0-9a-f]{64}$/
/** The claim file's exact content (canonical: the reader and the owner can recompute it from the run and the admission). */
export const claimDocument = ({ mode, requestId, targetSha, admissionDigest, runId }) => `${canonicalize({ schema: 'patelrep.developer-harness-v3.p10-request-claim', version: 1, mode, request_id: requestId, target_sha: targetSha, admission_digest: admissionDigest, workflow: V3_PRODUCTION_MODES[mode].workflow, run_id: String(runId) })}\n`
export async function claimV3Request({ mode, repo, requestId, verifiedRequestId, targetSha, admissionDigest, runId, runAttempt, token, fetchImpl = fetch }) {
  if (!Object.hasOwn(V3_PRODUCTION_MODES, String(mode))) return refuse('P10.MODE_UNKNOWN')
  if (!V3_PRODUCTION_MODES[mode].id.test(String(requestId ?? ''))) return refuse('P10.REQUEST_ID_INVALID')
  if (verifiedRequestId !== requestId) return refuse('P10.CLAIM_NOT_VERIFIED') // only the request the first job verified is ever claimed
  if (String(runAttempt) !== '1') return refuse('P10.RERUN_REFUSED')
  if (typeof targetSha !== 'string' || !SHA.test(targetSha)) return refuse('P10.ADMITTED_TARGET_MISSING')
  if (typeof admissionDigest !== 'string' || !DIGEST.test(admissionDigest)) return refuse('P10.CLAIM_NOT_VERIFIED')
  if (!RUN_ID.test(String(runId ?? '')) || typeof repo !== 'string' || !REPO_NAME.test(repo) || typeof token !== 'string' || !token) return refuse('P10.CLAIM_CONFIGURATION_INVALID')
  const api = async (pathPart, body) => {
    let r; try { r = await fetchImpl(`https://api.github.com/repos/${repo}/${pathPart}`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json' }, body: JSON.stringify(body) }) } catch { return { ok: false } }
    let json = null; try { json = await r.json() } catch { json = null }
    return { ok: true, status: r?.status, json }
  }
  const tree = await api('git/trees', { tree: [{ path: 'claim.json', mode: '100644', type: 'blob', content: claimDocument({ mode, requestId, targetSha, admissionDigest, runId }) }] })
  if (!tree.ok || tree.status !== 201 || typeof tree.json?.sha !== 'string' || !SHA.test(tree.json.sha)) return refuse('P10.CLAIM_UNCERTAIN')
  const commit = await api('git/commits', { message: `P10 V3 request claim ${requestId}\n\nrun ${runId}\n`, tree: tree.json.sha, parents: [] })
  if (!commit.ok || commit.status !== 201 || typeof commit.json?.sha !== 'string' || !SHA.test(commit.json.sha)) return refuse('P10.CLAIM_UNCERTAIN')
  const ref = claimRefFor(requestId)
  const created = await api('git/refs', { ref, sha: commit.json.sha })
  if (!created.ok) return refuse('P10.CLAIM_UNCERTAIN')
  if (created.status === 422) return refuse(created.json?.message === 'Reference already exists' ? 'P10.REQUEST_ALREADY_CLAIMED' : 'P10.CLAIM_REFUSED')
  if (created.status !== 201 || created.json?.ref !== ref || created.json?.object?.sha !== commit.json.sha) return refuse('P10.CLAIM_UNCERTAIN')
  return Object.freeze({ ok: true, ref, claim_commit: commit.json.sha })
}

function writeOutputs(file, values) {
  if (!file) return
  appendFileSync(file, Object.entries(values).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]/g, '')}\n`).join(''))
}

async function main(argv) {
  const e = process.env
  if (argv[2] === 'bind-target') {
    const r = verifyResolvedTarget({ mode: argv[3], admittedTargetSha: e.V3_ADMITTED_TARGET_SHA, resolvedSha: e.RESOLVED_TARGET_SHA })
    if (!r.ok) { console.error(`::error::V3 production target refused: ${r.code}`); process.exit(1) }
    console.log(`V3 production target bound: resolved ${r.target_sha} equals the admitted target`); return
  }
  if (argv[2] === 'claim') {
    const r = await claimV3Request({ mode: argv[3], repo: e.REPO, requestId: e.AUTOMATION_SOURCE_RUN_ID, verifiedRequestId: e.V3_VERIFIED_REQUEST_ID, targetSha: e.V3_ADMITTED_TARGET_SHA, admissionDigest: e.V3_ADMISSION_DIGEST, runId: e.RUN_ID, runAttempt: e.RUN_ATTEMPT, token: e.GH_TOKEN })
    if (!r.ok) { console.error(`::error::V3 production request claim refused: ${r.code}`); process.exit(1) }
    console.log(`V3 production request claimed: ${r.ref} -> ${r.claim_commit}`); return
  }
  const mode = argv[2]; const m = Object.hasOwn(V3_PRODUCTION_MODES, String(mode)) ? V3_PRODUCTION_MODES[mode] : null; if (!m) { console.error('::error::P10.MODE_UNKNOWN'); process.exit(1) }
  const inputs = mode === 'release'
    ? { automation_source_run_id: e.AUTOMATION_SOURCE_RUN_ID, release_sha: e.RELEASE_SHA, version_bump: e.VERSION_BUMP, reentry_source_run_id: e.REENTRY_SOURCE_RUN_ID, admission_valid_until: e.ADMISSION_VALID_UNTIL }
    : { automation_source_run_id: e.AUTOMATION_SOURCE_RUN_ID, target_version: e.TARGET_VERSION, admission_valid_until: e.ADMISSION_VALID_UNTIL }
  let readerKeys = null; try { readerKeys = JSON.parse(e.V3_READER_PUBLIC_KEYS ?? '') } catch { readerKeys = null }
  const workflowBlobSha = execFileSync('git', ['rev-parse', `HEAD:${m.workflow}`], { encoding: 'utf8' }).trim()
  const pre = decodeAdmissionArtifact(e.ADMISSION_ARTIFACT)
  const listing = pre.ok && Number.isSafeInteger(pre.document.observed_at)
    ? await listConsistently({ repo: e.REPO, workflowFile: m.workflow, sinceMs: pre.document.observed_at - SKEW_MS, token: e.GH_TOKEN })
    : { complete: false, inconsistent: false, runs: [] }
  const r = verifyV3ProductionRequest({ mode, inputs, actor: e.ACTOR, triggeringActor: e.TRIGGERING_ACTOR, runAttempt: e.RUN_ATTEMPT, runId: e.RUN_ID, artifact: e.ADMISSION_ARTIFACT,
    readerKeys, now: Date.now(), workflowBlobSha, priorRuns: listing.runs, listingComplete: listing.complete, listingInconsistent: listing.inconsistent })
  if (!r.ok) { console.error(`::error::V3 production request refused: ${r.code}`); process.exit(1) }
  writeOutputs(e.GITHUB_OUTPUT, { target_sha: r.target_sha, request_id: r.request_id, admission_digest: r.admission_digest })
  console.log(`V3 production request verified: ${r.request_id} admission ${r.admission_digest.slice(0, 16)} target ${r.target_sha} valid until ${new Date(r.valid_until).toISOString()}`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv)
