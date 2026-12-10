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
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolveGit, trustedGit } from '../../authority/trusted-git.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
export const PROVENANCE_SCHEMA = 'patelrep.developer-harness-v3.execution-provenance'
export const DIGEST_NOTE = 'result_sha256 detects accidental corruption of the result only; it is not tamper-evident against anyone able to replace both the artifact and the digest, and the artifact is not signed. Re-run to verify.'
/** D3.9-R A8 (EVD-4): what any artifact hash in these records establishes — integrity RELATIVE TO THE RECORDED DIGEST, nothing about who produced the artifact. */
export const INTEGRITY_SCOPE = 'integrity relative to the recorded digest only; not independent authenticity (no signature, no independent custodian)'

/** @returns {{ok:true, head:string, tree:string, branch:string|null, clean:boolean, dirty_paths:string[]}|{ok:false, code:string}} */
export function candidateIdentity(root = ROOT) {
  const g = resolveGit({ forbiddenRoots: [] }); if (!g.ok) return { ok: false, code: g.code }
  try {
    const head = trustedGit(g.exe, root, ['rev-parse', 'HEAD']).toString().trim(); const tree = trustedGit(g.exe, root, ['rev-parse', 'HEAD^{tree}']).toString().trim()
    let branch = null; try { branch = trustedGit(g.exe, root, ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim() } catch { branch = null }
    const dirty = trustedGit(g.exe, root, ['status', '--porcelain', '--untracked-files=all']).toString().split('\n').filter(Boolean).map((l) => l.slice(3).trim()).slice(0, 50)
    return { ok: true, head, tree, branch, clean: dirty.length === 0, dirty_paths: dirty }
  } catch (e) { return { ok: false, code: String(e.message).slice(0, 60) } }
}

/**
 * @param {{command:string[], kind:'full_regression'|'full_mutation_run'|'incremental_mutation_run'|'focused_tests', mutations_run?:string[], env?:object, root?:string, startedAt?:string}} o
 */
export function captureProvenance({ command, kind, mutations_run = undefined, env = {}, root = ROOT, startedAt = new Date().toISOString(), identity = null, subject = undefined }) {
  const id = identity ?? candidateIdentity(root) // `identity` is for a run against an EXPORT of a named commit (a pre-fix reproduction): the exported tree has no .git, its identity is the commit it was exported from
  return { schema: PROVENANCE_SCHEMA, version: 2, kind, simulated: true, ...(subject ? { subject } : {}),
    candidate: id.ok ? { head: id.head, tree: id.tree, branch: id.branch, working_tree_clean: id.clean, ...(id.clean ? {} : { dirty_paths: id.dirty_paths }), exact_candidate: id.clean } : { error: id.code, exact_candidate: false },
    runtime: { node: process.version, platform: process.platform, arch: process.arch, os_release: os.release(), cpus: os.cpus().length, linux_ci_node22: false, note: 'Local Windows run. NOT the protected Linux Node 22 CI.' },
    command: command.map((c) => String(c)), environment: { variables: Object.keys(env).sort(), values_recorded: false },
    started_at: startedAt, ...(mutations_run ? { mutations_run } : {}) }
}

/** Wrap a result so the artifact is self-describing; `finished_at` and a digest of the result make later tampering with a retained artifact detectable. */
export function sealArtifact(provenance, result) {
  const body = { provenance: { ...provenance, finished_at: new Date().toISOString() }, result }
  return { ...body, result_sha256: createHash('sha256').update(JSON.stringify(result)).digest('hex'), result_sha256_note: DIGEST_NOTE, integrity_scope: INTEGRITY_SCOPE }
}
