// Developer Harness V3 (D3.8 remediation, C-L6 / S-I1) — EXECUTION PROVENANCE for retained evidence. NOT production code, NOT part of CI.
//
// Every retained regression or mutation artifact must say exactly WHAT was run against WHAT: the candidate identity (commit, tree, and whether the working tree was clean — an artifact produced from a
// dirty tree is labelled so and can never be an "exact candidate" result), the runtime (node version, platform, architecture, OS release), the exact command, the execution environment (the rebuilt
// minimal environment's key names, never values), timestamps and the outcome. Results from different commits are never merged into one exact-candidate result; a partial / incremental mutation run is
// labelled incremental and carries only the mutations it ran.
//
// WHAT THE DIGEST IS AND IS NOT (D3.8 final remediation, NF-9). `result_sha256` lets a reader notice ACCIDENTAL corruption or an accidental edit of the `result` object. It is NOT tamper-evidence: anyone who can
// replace the artifact can replace the digest with it, and no signature is applied (no evidence-signing authority exists in D3.8 and none is invented here). An artifact is therefore a RECORD of what the
// implementing session ran, to be re-run by an independent verifier — never an attestation. Older artifacts keep exactly the provenance they were written with; none is back-filled.
import os from 'node:os'
import path from 'node:path'
import { createHash, createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveGit, trustedGit } from '../../authority/trusted-git.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
export const PROVENANCE_SCHEMA = 'patelrep.developer-harness-v3.execution-provenance'
export const DIGEST_NOTE = 'result_sha256 detects accidental corruption of the result only; it is not tamper-evident against anyone able to replace both the artifact and the digest, and the artifact is not signed. Re-run to verify.'
/** D3.9-R A8 (EVD-4): what any artifact hash in these records establishes — integrity RELATIVE TO THE RECORDED DIGEST, nothing about who produced the artifact. */
export const INTEGRITY_SCOPE = 'integrity relative to the recorded digest only; not independent authenticity (no signature, no independent custodian)'

/** D3.9-R2 (EVD-7): the verification SCOPE — the only paths whose ignored files are listed (names only, never contents): unrelated private / credential-bearing ignored files elsewhere are never scanned. */
export const VERIFICATION_SCOPE = Object.freeze(['scripts/developer-harness-v3', 'docs/developer-harness-v3'])
const sha256File = (f) => { try { return createHash('sha256').update(readFileSync(f)).digest('hex') } catch { return null } }
/** The executing runtime: the interpreter's resolved path, version and raw-byte digest (the closure a binding run depends on; NOT an execution-time file binding or native custody). */
export const runtimeIdentity = () => ({ exec_path: process.execPath, node: process.version, exec_sha256: sha256File(process.execPath), platform: process.platform, arch: process.arch })

/**
 * @returns {{ok:true, head:string, tree:string, branch:string|null, clean:boolean, dirty_paths:string[], scope_trees:object, ignored_in_scope:string[], ignored_digest:string}|{ok:false, code:string}}
 * D3.9-R2 (EVD-7): also the tree ids of the verification scope and the IGNORED files inside it (`git status --ignored` limited to VERIFICATION_SCOPE by pathspec).
 */
export function candidateIdentity(root = ROOT) {
  const g = resolveGit({ forbiddenRoots: [] }); if (!g.ok) return { ok: false, code: g.code }
  try {
    const head = trustedGit(g.exe, root, ['rev-parse', 'HEAD']).toString().trim(); const tree = trustedGit(g.exe, root, ['rev-parse', 'HEAD^{tree}']).toString().trim()
    let branch = null; try { branch = trustedGit(g.exe, root, ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim() } catch { branch = null }
    const dirty = trustedGit(g.exe, root, ['status', '--porcelain', '--untracked-files=all']).toString().split('\n').filter(Boolean).map((l) => l.slice(3).trim()).slice(0, 50)
    const scope_trees = Object.fromEntries(VERIFICATION_SCOPE.map((p) => { try { return [p, trustedGit(g.exe, root, ['rev-parse', `HEAD:${p}`]).toString().trim()] } catch { return [p, null] } }))
    const ignored = trustedGit(g.exe, root, ['status', '--porcelain', '--ignored', '--untracked-files=all', '--', ...VERIFICATION_SCOPE]).toString().split('\n').filter((l) => l.startsWith('!! ')).map((l) => l.slice(3).trim()).sort()
    return { ok: true, head, tree, branch, clean: dirty.length === 0, dirty_paths: dirty, scope_trees, ignored_in_scope: ignored.slice(0, 200), ignored_count: ignored.length, ignored_digest: createHash('sha256').update(ignored.join('\n')).digest('hex') }
  } catch (e) { return { ok: false, code: String(e.message).slice(0, 60) } }
}
/**
 * D3.9-R2 (EVD-7): compare the identity at the END of a binding execution with the one at its START. Any difference (HEAD, tree, clean flag, scope trees, the ignored set inside the scope, the runtime digest) is
 * classified CANDIDATE_CHANGED_DURING_EXECUTION and the artifact is never an exact-candidate result. @returns {{unchanged:boolean, changes:string[]}}
 */
export function compareIdentity(start, end, startRuntime, endRuntime) {
  if (!start?.ok || !end?.ok) return { unchanged: false, changes: ['IDENTITY_UNAVAILABLE'] }
  const changes = []; for (const k of ['head', 'tree', 'clean', 'ignored_digest']) if (start[k] !== end[k]) changes.push(k)
  if (JSON.stringify(start.scope_trees) !== JSON.stringify(end.scope_trees)) changes.push('scope_trees')
  if (startRuntime && endRuntime && (startRuntime.exec_sha256 !== endRuntime.exec_sha256 || startRuntime.exec_path !== endRuntime.exec_path || startRuntime.node !== endRuntime.node)) changes.push('runtime')
  return { unchanged: changes.length === 0, changes }
}

/**
 * @param {{command:string[], kind:'full_regression'|'full_mutation_run'|'incremental_mutation_run'|'focused_tests', mutations_run?:string[], env?:object, root?:string, startedAt?:string}} o
 */
export function captureProvenance({ command, kind, mutations_run = undefined, env = {}, root = ROOT, startedAt = new Date().toISOString(), identity = null, subject = undefined }) {
  const id = identity ?? candidateIdentity(root) // `identity` is for a run against an EXPORT of a named commit (a pre-fix reproduction): the exported tree has no .git, its identity is the commit it was exported from
  const rt = runtimeIdentity()
  return { schema: PROVENANCE_SCHEMA, version: 3, kind, simulated: true, ...(subject ? { subject } : {}),
    candidate: id.ok ? { head: id.head, tree: id.tree, branch: id.branch, working_tree_clean: id.clean, ...(id.clean ? {} : { dirty_paths: id.dirty_paths }), exact_candidate: id.clean, scope_trees: id.scope_trees ?? null, ignored_in_scope: id.ignored_in_scope ?? null, ignored_count: id.ignored_count ?? null, ignored_digest: id.ignored_digest ?? null } : { error: id.code, exact_candidate: false },
    runtime: { node: process.version, platform: process.platform, arch: process.arch, os_release: os.release(), cpus: os.cpus().length, exec_path: rt.exec_path, exec_sha256: rt.exec_sha256, linux_ci_node22: false, note: 'Local Windows run. NOT the protected Linux Node 22 CI.' },
    command: command.map((c) => String(c)), environment: { variables: Object.keys(env).sort(), values_recorded: false },
    started_at: startedAt, ...(mutations_run ? { mutations_run } : {}), ...(identity ? {} : { root_for_end_check: true }), _start_identity: id, _start_runtime: rt }
}

/**
 * Wrap a result so the artifact is self-describing; `finished_at` and a digest of the result make later tampering with a retained artifact detectable.
 * D3.9-R2 (EVD-7): the candidate identity and runtime are captured AGAIN at the end (`end` may be supplied for a run against an export) and compared with the start: the artifact is an exact-candidate result only when the
 * tree was clean at BOTH ends and nothing changed during execution; otherwise it is classified CANDIDATE_CHANGED_DURING_EXECUTION / NOT_CLEAN, never silently.
 */
export function sealArtifact(provenance, result, { root = ROOT, end = null } = {}) {
  const { _start_identity: startId, _start_runtime: startRt, root_for_end_check: check, ...prov } = provenance
  const endId = end ?? (check ? candidateIdentity(root) : startId); const endRt = runtimeIdentity(); const cmp = compareIdentity(startId, endId, startRt, endRt)
  const exact = prov.candidate?.exact_candidate === true && endId?.ok === true && endId.clean === true && cmp.unchanged
  const execution = { start: startId?.ok ? { head: startId.head, tree: startId.tree, clean: startId.clean, ignored_digest: startId.ignored_digest ?? null } : null, end: endId?.ok ? { head: endId.head, tree: endId.tree, clean: endId.clean, ignored_digest: endId.ignored_digest ?? null, ...(endId.clean ? {} : { dirty_paths: endId.dirty_paths }) } : null,
    end_runtime_sha256: endRt.exec_sha256, unchanged: cmp.unchanged, changes: cmp.changes, classification: exact ? 'EXACT_CANDIDATE' : !cmp.unchanged ? 'CANDIDATE_CHANGED_DURING_EXECUTION' : 'NOT_CLEAN' }
  const body = { provenance: { ...prov, candidate: { ...prov.candidate, exact_candidate: exact }, execution, finished_at: new Date().toISOString() }, result }
  return { ...body, result_sha256: createHash('sha256').update(JSON.stringify(result)).digest('hex'), result_sha256_note: DIGEST_NOTE, integrity_scope: INTEGRITY_SCOPE }
}

// ------------------------------------------------------------------ D3.9-R2 (EVD-7): execution ATTESTATION interface (synthetic keys only; real independent artifact-signing custody is separately deferred)
export const ATTESTATION_DOMAIN = 'patelrep-developer-harness-v3-execution-attestation\n'
const attestedPart = (artifact) => ({ result_sha256: artifact?.result_sha256 ?? null, provenance_sha256: createHash('sha256').update(JSON.stringify(artifact?.provenance ?? null)).digest('hex') })
/** Sign an artifact's result digest AND its provenance digest. `signer` = { keyId, privateKey (KeyObject) }. */
export function attestExecution(artifact, signer) {
  const doc = { ...attestedPart(artifact), key_id: String(signer.keyId), simulated: true, custody: 'SYNTHETIC test key — NOT an independent artifact signer (custody deferred, B-INFRA)' }
  return { doc, signature: edSign(null, Buffer.from(ATTESTATION_DOMAIN + JSON.stringify(doc), 'utf8'), signer.privateKey).toString('base64') }
}
/** Verify an attestation against the artifact and the pinned public keys ({key_id: spki base64}). Total; `requireIndependent` (every live / acceptance use) refuses a simulated attestation. */
export function verifyExecutionAttestation(att, artifact, { keys = {}, requireIndependent = false } = {}) {
  try {
    if (!att?.doc || typeof att.signature !== 'string') return { ok: false, code: 'ATTESTATION.MALFORMED' }
    const pub = Object.hasOwn(keys, att.doc.key_id) ? keys[att.doc.key_id] : null; if (!pub) return { ok: false, code: 'ATTESTATION.UNKNOWN_KEY' }
    if (!edVerify(null, Buffer.from(ATTESTATION_DOMAIN + JSON.stringify(att.doc), 'utf8'), createPublicKey({ key: Buffer.from(pub, 'base64'), format: 'der', type: 'spki' }), Buffer.from(att.signature, 'base64'))) return { ok: false, code: 'ATTESTATION.BAD_SIGNATURE' }
    const want = attestedPart(artifact); if (att.doc.result_sha256 !== want.result_sha256 || att.doc.provenance_sha256 !== want.provenance_sha256) return { ok: false, code: 'ATTESTATION.ARTIFACT_MISMATCH' }
    if (requireIndependent && att.doc.simulated !== false) return { ok: false, code: 'ATTESTATION.NOT_INDEPENDENT' }
    return { ok: true, simulated: att.doc.simulated !== false }
  } catch { return { ok: false, code: 'ATTESTATION.MALFORMED' } }
}
