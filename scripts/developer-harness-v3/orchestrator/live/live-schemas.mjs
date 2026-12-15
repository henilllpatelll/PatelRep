// Developer Harness V3 (V3 activation, Track C) — RESPONSE SCHEMAS for every live port operation the assembly calls. A transport (worker supervisor, review supervisor, broker, notifier) is on the far side of an
// account boundary: nothing it returns is trusted by shape. PortRuntime already refuses a non-object / non-HTTP-status answer; this module accepts ONLY the exact documented body of each operation, bounded in
// size, and turns everything else into one refusal code (`LIVE.RESPONSE_SCHEMA:<port>.<op>`). Pure: no imports, no I/O.
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const str = (x, max) => typeof x === 'string' && x.length <= max
const hex = (x, n) => typeof x === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(x)
const sha = (x) => typeof x === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(x)
const nsha = (x) => x === null || sha(x)
const nhex = (x) => x === null || hex(x, 64)
const code = (x) => typeof x === 'string' && /^[A-Z][A-Z0-9_.:-]{0,79}$/.test(x)
const ncode = (x) => x === undefined || x === null || code(x)
const uint = (x) => Number.isSafeInteger(x) && x >= 0
const bool = (x) => typeof x === 'boolean'
const relPath = (x) => typeof x === 'string' && x.length > 0 && x.length <= 400 && !x.startsWith('/') && !/^[A-Za-z]:/.test(x) && !x.split(/[\\/]/).includes('..') && !x.includes('\0')
const jsonBytes = (x) => { try { return Buffer.byteLength(JSON.stringify(x)) } catch { return Infinity } }
const only = (o, allowed) => plain(o) && Object.keys(o).every((k) => allowed.includes(k))

export const LIMITS = Object.freeze({ maxLines: 5000, maxLineBytes: 256 * 1024, maxStreamBytes: 8 * 1024 * 1024, maxWorkBytes: 512 * 1024, maxSnapshotFiles: 2000, maxSnapshotBytes: 16 * 1024 * 1024, maxNotesBytes: 64 * 1024, maxPaths: 5000 })

function unitBody(b) {
  // R-C1: `prompt_sha256` = the digest of the prompt the supervisor actually ran (required by the adapter when the prompt was sent as an artifact; checked when present)
  if (!only(b, ['unit_status', 'lines', 'exit', 'turns', 'work', 'code', 'fingerprint', 'killed_reason', 'session', 'prompt_sha256'])) return false
  if (b.prompt_sha256 !== undefined && !hex(b.prompt_sha256, 64)) return false
  if (!['work_complete', 'unit_limit', 'failed'].includes(b.unit_status)) return false
  if (!Array.isArray(b.lines) || b.lines.length > LIMITS.maxLines) return false
  let total = 0; for (const l of b.lines) { if (typeof l !== 'string' || Buffer.byteLength(l) > LIMITS.maxLineBytes) return false; total += Buffer.byteLength(l) } if (total > LIMITS.maxStreamBytes) return false
  if (!only(b.exit, ['code', 'signal']) || !(b.exit.code === null || Number.isSafeInteger(b.exit.code)) || !(b.exit.signal === undefined || b.exit.signal === null || str(b.exit.signal, 20))) return false
  if (!uint(b.turns)) return false
  if (b.work !== undefined && (!plain(b.work) || jsonBytes(b.work) > LIMITS.maxWorkBytes)) return false
  if (b.unit_status === 'work_complete' && !plain(b.work)) return false
  if (!ncode(b.code) || !(b.fingerprint === undefined || b.fingerprint === null || str(b.fingerprint, 200)) || !(b.killed_reason === undefined || b.killed_reason === null || code(b.killed_reason))) return false
  return only(b.session, ['execution_id', 'context_id', 'fresh', 'readonly']) && str(b.session.execution_id, 100) && b.session.execution_id.length > 0 && str(b.session.context_id, 100) && b.session.context_id.length > 0 && bool(b.session.fresh) && bool(b.session.readonly)
}
const verified = (b) => only(b, ['verified']) && bool(b.verified)
/** R-C1: a chunk receipt echoes exactly what was received (the adapter compares the echo with what it sent) */
const chunkReceipt = (b) => only(b, ['received', 'artifact_sha256', 'index']) && b.received === true && hex(b.artifact_sha256, 64) && uint(b.index)
const snapshot = (b) => { if (!only(b, ['files']) || !Array.isArray(b.files) || b.files.length > LIMITS.maxSnapshotFiles) return false; let n = 0; for (const f of b.files) { if (!only(f, ['path', 'mode', 'content_b64']) || !relPath(f.path) || !['100644', '100755'].includes(f.mode) || typeof f.content_b64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.content_b64)) return false; n += f.content_b64.length * 0.75 } return n <= LIMITS.maxSnapshotBytes }
const counts = (r) => only(r, ['passed', 'failed', 'skipped']) && uint(r.passed) && uint(r.failed) && uint(r.skipped)

/** port id -> op -> body predicate. An operation not listed here has no accepted response at all. */
export const RESPONSE_SCHEMAS = Object.freeze({
  session_execution: Object.freeze({ run_unit: unitBody, session_notes: (b) => only(b, ['notes']) && str(b.notes, LIMITS.maxNotesBytes), put_prompt_chunk: chunkReceipt }),
  review_execution: Object.freeze({ run_review_unit: unitBody, terminate_review: verified, put_prompt_chunk: chunkReceipt }),
  worker_lifecycle: Object.freeze({
    ensure_worker: (b) => only(b, ['ok', 'code', 'incident', 'detail']) && bool(b.ok) && ncode(b.code) && (b.incident === undefined || b.incident === null || code(b.incident)) && (b.detail === undefined || (plain(b.detail) && jsonBytes(b.detail) <= 4096)),
    worker_attestation: (b) => only(b, ['attestation']) && plain(b.attestation) && jsonBytes(b.attestation) <= 8192,
    worker_liveness: (b) => only(b, ['record', 'liveness']) && plain(b.record) && plain(b.liveness) && jsonBytes(b) <= 8192,
    terminate_session: (b) => only(b, ['verified', 'job_result']) && bool(b.verified) && (b.job_result === undefined || (plain(b.job_result) && jsonBytes(b.job_result) <= 4096)),
    stop_worker: (b) => only(b, ['verified', 'job_result']) && bool(b.verified) && (b.job_result === undefined || (plain(b.job_result) && jsonBytes(b.job_result) <= 4096)),
    cleanup_guest: verified, verify_no_worker_processes: verified,
    verify_golden: (b) => only(b, ['read_only', 'sha256', 'sealed_sha256']) && bool(b.read_only) && hex(b.sha256, 64) && hex(b.sealed_sha256, 64),
    rebuild_golden_candidate: (b) => only(b, ['ok', 'candidate_sha256', 'inputs_verified']) && bool(b.ok) && (b.candidate_sha256 === null || hex(b.candidate_sha256, 64)) && bool(b.inputs_verified),
    reprovision_overlay: (b) => only(b, ['ok', 'code']) && bool(b.ok) && (b.ok ? b.code === undefined || b.code === null : code(b.code)),
  }),
  worker_git: Object.freeze({
    prepare_worktree: (b) => only(b, ['ok', 'code', 'head_sha', 'base_sha', 'tree_digest', 'snapshot_digest']) && bool(b.ok) && ncode(b.code) && (b.ok ? nsha(b.head_sha) && nsha(b.base_sha) && nsha(b.tree_digest) && nhex(b.snapshot_digest) : true),
    worktree_state: (b) => only(b, ['state']) && ['present', 'missing'].includes(b.state),
    worker_head: (b) => only(b, ['head_sha']) && nsha(b.head_sha),
    capture_snapshot: snapshot,
    derive_candidate: (b) => only(b, ['ok', 'code', 'base_sha', 'candidate_sha', 'tree_digest', 'patch_digest', 'changed_paths', 'changes']) && bool(b.ok) && (b.ok
      ? sha(b.base_sha) && sha(b.candidate_sha) && sha(b.tree_digest) && hex(b.patch_digest, 64) && Array.isArray(b.changed_paths) && b.changed_paths.length <= LIMITS.maxPaths && b.changed_paths.every(relPath)
        && Array.isArray(b.changes) && b.changes.length <= LIMITS.maxPaths && b.changes.every((c) => only(c, ['status', 'path', 'from']) && ['A', 'M', 'D', 'R', 'C', 'T'].includes(c.status) && relPath(c.path) && (c.from === undefined || relPath(c.from)))
      : code(b.code)),
    tree_digest_after_review: (b) => only(b, ['tree_digest']) && sha(b.tree_digest), // a git tree id (sha1 or sha256 object format)
  }),
  worker_tests: Object.freeze({
    run_tests: (b) => only(b, ['passed', 'results', 'fingerprint', 'summary']) && bool(b.passed) && counts(b.results) && (b.fingerprint === null || str(b.fingerprint, 200)) && str(b.summary, 4096),
    verify_tests_stopped: verified,
    test_units: (b) => only(b, ['units']) && Array.isArray(b.units) && b.units.length <= 200 && b.units.length > 0 && b.units.every((u) => typeof u === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(u)) && new Set(b.units).size === b.units.length,
    run_test_unit: (b) => only(b, ['status', 'signal', 'timed_out', 'counts', 'reaper']) && (b.status === null || Number.isSafeInteger(b.status)) && (b.signal === undefined || b.signal === null || str(b.signal, 20)) && (b.timed_out === undefined || bool(b.timed_out))
      && (b.counts === null || (only(b.counts, ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) && Object.values(b.counts).every(uint))) && (b.reaper === undefined || b.reaper === null || (plain(b.reaper) && jsonBytes(b.reaper) <= 2048)),
  }),
  owner_notifier: Object.freeze({ send_notice: (b) => only(b, ['delivered']) && bool(b.delivered) }),
  backup_restore: Object.freeze({
    create_backup: (b) => (only(b, ['code']) && code(b.code)) || (only(b, ['manifest']) && only(b.manifest, ['file', 'sha256', 'ledger_id', 'authority_seq', 'created_at']) && /^[A-Za-z0-9._-]{1,120}$/.test(b.manifest.file ?? '') && hex(b.manifest.sha256, 64) && str(b.manifest.ledger_id, 100) && uint(b.manifest.authority_seq) && uint(b.manifest.created_at)),
    verify_backup: (b) => only(b, ['ok', 'code']) && bool(b.ok) && (b.ok ? b.code === undefined : code(b.code)),
    restore_backup: (b) => only(b, ['outcome', 'code', 'manifest_digest']) && ['restored', 'quarantined', 'refused', 'no_backup'].includes(b.outcome) && ncode(b.code) && (b.manifest_digest === undefined || b.manifest_digest === null || hex(b.manifest_digest, 64)),
  }),
  maintenance_shutdown: Object.freeze({ maintenance_tick: (b) => only(b, ['ran', 'jobs']) && bool(b.ran) && Array.isArray(b.jobs) && b.jobs.length <= 50 && b.jobs.every((j) => /^[a-z][a-z0-9_]{0,39}$/.test(j)), shutdown: verified }),
})

/**
 * @param {string} portId  @param {string} op  @param {unknown} r  the PortRuntime result ({status, body})
 * @returns {{ok:true, body:object}|{ok:false, code:string}}
 */
export function validateResponse(portId, op, r) {
  const fail = { ok: false, code: `LIVE.RESPONSE_SCHEMA:${portId}.${op}` }
  const check = RESPONSE_SCHEMAS[portId]?.[op]; if (typeof check !== 'function') return fail
  if (!plain(r) || r.status !== 200 || !Object.keys(r).every((k) => k === 'status' || k === 'body')) return fail
  let ok = false; try { ok = check(r.body) === true } catch { ok = false }
  return ok ? { ok: true, body: r.body } : fail
}
