// Developer Harness V3 (Gamma closeout §3, owner decision 2026-12-16) — the REPLACEMENT RESTORE PACKAGE. In-place verification (supervisor-handlers.mjs restoreInPlace) stays the recovery mechanism; only when
// the guest worktree that held a checkpoint is GONE (a replaced worker: SNAPSHOT.WORKTREE_MISSING) does the controller send the checkpoint's own, already verified artifacts — the safe snapshot files and the bundle of
// the unpublished guest commits, both bound into the checkpoint digest — to the replacement worker. Modelled on the reviewed prompt artifact (prompt-artifact.mjs, R-C1): ONE content-addressed package, split into
// bounded chunks (`worker_git.put_restore_chunk`, a write op: generation-fenced), assembled supervisor-side only for THIS task and checkpoint, single use, digest-verified, never truncated. It is not a file transfer:
// the supervisor accepts only a package whose every file passes the controller's own partition (scope, credential shape, size) and whose files ARE the checkpoint's snapshot digest; the package names no destination.
// Codes: a problem of the TRANSFER or assembly (unknown, incomplete, conflicting, wrong size or digest) is `REPLACEMENT.*` — a plain failure, retried, the checkpoint untouched; a problem of the CONTENT (it can
// never be this checkpoint on this worker) is `SNAPSHOT.REPLACEMENT_*` — a restore incident (the recovery supervisor de-verifies, falls back, records; nothing is deleted).
// Pure: crypto only, no I/O (the boundary test of orchestrator/live/** holds).
import { createHash } from 'node:crypto'

/** chunk = 36 KB raw (48 KB base64 + metadata stays under the 64 KB call bound); one package <= 32 MiB; the commits bundle <= 2 MiB (its capture must fit one 4 MiB response frame as base64) */
export const RESTORE_PACKAGE = Object.freeze({ schema: 'patelrep.developer-harness-v3.replacement-restore', version: 1, chunkBytes: 36 * 1024, maxBytes: 32 * 1024 * 1024, maxCommitsBytes: 2 * 1024 * 1024, maxFiles: 2000 })
export const RESTORE_PACKAGE_MAX_CHUNKS = Math.ceil(RESTORE_PACKAGE.maxBytes / RESTORE_PACKAGE.chunkBytes)
const HEX64 = /^[0-9a-f]{64}$/
const SHA1 = /^[0-9a-f]{40}$/
const B64 = /^[A-Za-z0-9+/]*={0,2}$/
const ID = /^[A-Za-z0-9._:-]{1,100}$/
const refuse = (code) => Object.freeze({ ok: false, code })
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exactKeys = (o, keys) => plain(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',')
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const relPath = (p) => typeof p === 'string' && p.length > 0 && p.length <= 400 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\0')
const b64 = (s) => typeof s === 'string' && B64.test(s) && s.length % 4 === 0

/**
 * The header facts of a git bundle (v2 / v3): its prerequisite commits and its refs, read strictly and bounded; the pack itself is judged by git when it is imported (fsck, the commit ids ARE the content).
 * @returns {{ok:true, prerequisites:string[], refs:{sha:string, name:string}[]}|{ok:false, code:string}}
 */
export function bundleFacts(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return refuse('BUNDLE.EMPTY')
  const end = buf.indexOf('\n\n', 0, 'latin1'); if (end < 0 || end > 64 * 1024) return refuse('BUNDLE.BAD_HEADER')
  const lines = buf.subarray(0, end).toString('latin1').split('\n'); if (!/^# v[23] git bundle$/.test(lines[0]) || lines.length > 200) return refuse('BUNDLE.BAD_HEADER')
  const prerequisites = []; const refs = []
  for (const l of lines.slice(1)) {
    if (l.startsWith('@')) { if (lines[0] !== '# v3 git bundle' || !/^@object-format=sha1$/.test(l)) return refuse('BUNDLE.CAPABILITY_REFUSED'); continue } // sha1 repositories only (the guest's format)
    let m = /^-([0-9a-f]{40})(?: .*)?$/.exec(l); if (m) { prerequisites.push(m[1]); continue }
    m = /^([0-9a-f]{40}) (\S{1,250})$/.exec(l); if (m) { refs.push({ sha: m[1], name: m[2] }); continue }
    return refuse('BUNDLE.BAD_HEADER')
  }
  return refs.length ? Object.freeze({ ok: true, prerequisites, refs }) : refuse('BUNDLE.NO_REFS')
}
/** The commits a bundle carries for a checkpoint: exactly the task base as its only prerequisite and HEAD at the checkpoint's worker head. @returns {string|null} a problem code, or null */
export function commitsBundleProblem(buf, { base_sha, head_sha }) {
  if (!SHA1.test(base_sha ?? '') || !SHA1.test(head_sha ?? '')) return 'BUNDLE.IDENTITY_MISSING'
  if (!Buffer.isBuffer(buf) || buf.length > RESTORE_PACKAGE.maxCommitsBytes) return 'BUNDLE.TOO_LARGE'
  const f = bundleFacts(buf); if (!f.ok) return f.code
  if (f.prerequisites.length !== 1 || f.prerequisites[0] !== base_sha) return 'BUNDLE.PREREQUISITE_NOT_THE_BASE'
  const heads = f.refs.filter((r) => r.name === 'HEAD'); if (heads.length !== 1 || heads[0].sha !== head_sha) return 'BUNDLE.HEAD_NOT_THE_WORKER_HEAD'
  return null
}

/**
 * Controller side: the canonical package of a checkpoint's artifacts (files sorted by path, base64 content, the commits bundle or null), its address and its chunks.
 * @param {{task_id:string, checkpoint_digest:string, files:{path:string, mode:string, content:Buffer}[], commits:Buffer|null}} o
 * @returns {{ok:true, sha256:string, bytes:number, chunks:string[]}|{ok:false, code:string}}
 */
export function buildRestorePackage({ task_id, checkpoint_digest, files, commits }) {
  if (!ID.test(task_id ?? '') || !HEX64.test(checkpoint_digest ?? '') || !Array.isArray(files) || files.length > RESTORE_PACKAGE.maxFiles) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
  if (!(commits === null || (Buffer.isBuffer(commits) && commits.length > 0 && commits.length <= RESTORE_PACKAGE.maxCommitsBytes))) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
  const seen = new Set(); const out = []
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!relPath(f?.path) || !['100644', '100755'].includes(f.mode) || !Buffer.isBuffer(f.content) || seen.has(f.path.toLowerCase())) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
    seen.add(f.path.toLowerCase()); out.push({ path: f.path, mode: f.mode, content_b64: f.content.toString('base64') })
  }
  const buf = Buffer.from(JSON.stringify({ schema: RESTORE_PACKAGE.schema, version: RESTORE_PACKAGE.version, task_id, checkpoint_digest, files: out, commits_b64: commits ? commits.toString('base64') : null }), 'utf8')
  if (buf.length > RESTORE_PACKAGE.maxBytes) return refuse('REPLACEMENT.PACKAGE_TOO_LARGE') // never truncated: the restore is refused (a restore incident) and the checkpoint is kept
  const chunks = []; for (let i = 0; i < buf.length; i += RESTORE_PACKAGE.chunkBytes) chunks.push(buf.subarray(i, i + RESTORE_PACKAGE.chunkBytes).toString('base64'))
  return Object.freeze({ ok: true, sha256: sha256(buf), bytes: buf.length, chunks: Object.freeze(chunks) })
}

/**
 * Supervisor side: the package's content, judged strictly against the task and checkpoint it must belong to (every key, every path, every encoding).
 * @returns {{ok:true, files:{path:string, mode:string, content:Buffer}[], commits:Buffer|null}|{ok:false, code:string}}
 */
export function parseRestorePackage(buf, { task_id, checkpoint_digest }) {
  let p; try { p = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)) } catch { return refuse('REPLACEMENT.PACKAGE_MALFORMED') }
  if (!exactKeys(p, ['schema', 'version', 'task_id', 'checkpoint_digest', 'files', 'commits_b64']) || p.schema !== RESTORE_PACKAGE.schema || p.version !== RESTORE_PACKAGE.version) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
  if (p.task_id !== task_id || p.checkpoint_digest !== checkpoint_digest) return refuse('REPLACEMENT.PACKAGE_NOT_FOR_THIS_CHECKPOINT')
  if (!Array.isArray(p.files) || p.files.length > RESTORE_PACKAGE.maxFiles || !(p.commits_b64 === null || b64(p.commits_b64))) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
  const files = []; const seen = new Set(); let prev = null
  for (const f of p.files) {
    if (!exactKeys(f, ['path', 'mode', 'content_b64']) || !relPath(f.path) || !['100644', '100755'].includes(f.mode) || !b64(f.content_b64)) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
    if (seen.has(f.path.toLowerCase()) || (prev !== null && !(prev < f.path))) return refuse('REPLACEMENT.PACKAGE_MALFORMED') // canonical: sorted, no duplicate or case collision
    seen.add(f.path.toLowerCase()); prev = f.path
    const content = Buffer.from(f.content_b64, 'base64'); if (content.toString('base64') !== f.content_b64) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
    files.push({ path: f.path, mode: f.mode, content })
  }
  const commits = p.commits_b64 === null ? null : Buffer.from(p.commits_b64, 'base64'); if (commits && (commits.length === 0 || commits.length > RESTORE_PACKAGE.maxCommitsBytes)) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
  return Object.freeze({ ok: true, files, commits })
}

/** The descriptor `restore_replacement` carries. */
export const validPackageDescriptor = (d) => exactKeys(d, ['sha256', 'bytes', 'chunks']) && HEX64.test(d.sha256) && Number.isSafeInteger(d.bytes) && d.bytes > 0 && d.bytes <= RESTORE_PACKAGE.maxBytes
  && Number.isSafeInteger(d.chunks) && d.chunks === Math.ceil(d.bytes / RESTORE_PACKAGE.chunkBytes)

/** Supervisor side: at most `maxOpen` packages (each bounded), keyed by task, checkpoint and address; TAKEN once, only complete, size- and digest-checked. */
export class RestorePackageAssembler {
  #open = new Map() // `${task_id}\n${checkpoint_digest}\n${sha}` -> {total, chunks: Map<index, Buffer>, bytes}
  constructor({ maxOpen = 2 } = {}) { this.maxOpen = maxOpen }
  /** @returns {{ok:true, received:true, package_sha256:string, index:number}|{ok:false, code:string}} */
  put(a) {
    if (!exactKeys(a, ['task_id', 'checkpoint_digest', 'package_sha256', 'index', 'total', 'chunk_b64']) || !ID.test(String(a.task_id)) || !HEX64.test(String(a.checkpoint_digest)) || !HEX64.test(String(a.package_sha256))) return refuse('REPLACEMENT.CHUNK_MALFORMED')
    if (!Number.isSafeInteger(a.total) || a.total < 1 || a.total > RESTORE_PACKAGE_MAX_CHUNKS || !Number.isSafeInteger(a.index) || a.index < 0 || a.index >= a.total) return refuse('REPLACEMENT.CHUNK_OUT_OF_RANGE')
    if (!b64(a.chunk_b64)) return refuse('REPLACEMENT.CHUNK_MALFORMED')
    const raw = Buffer.from(a.chunk_b64, 'base64'); if (raw.length === 0 || raw.length > RESTORE_PACKAGE.chunkBytes || raw.toString('base64') !== a.chunk_b64) return refuse('REPLACEMENT.CHUNK_MALFORMED')
    const key = `${a.task_id}\n${a.checkpoint_digest}\n${a.package_sha256}`; let e = this.#open.get(key)
    if (!e) {
      for (const k of [...this.#open.keys()]) if (k.startsWith(`${a.task_id}\n`)) this.#open.delete(k) // one package per task: a newer restore replaces an abandoned one, never accumulates beside it
      if (this.#open.size >= this.maxOpen) return refuse('REPLACEMENT.TOO_MANY_OPEN'); e = { total: a.total, chunks: new Map(), bytes: 0 }; this.#open.set(key, e)
    }
    if (e.total !== a.total) return refuse('REPLACEMENT.TOTAL_MISMATCH')
    const had = e.chunks.get(a.index)
    if (had) return had.equals(raw) ? Object.freeze({ ok: true, received: true, package_sha256: a.package_sha256, index: a.index }) : refuse('REPLACEMENT.CHUNK_CONFLICT') // a resend is idempotent; different bytes never replace
    if (e.bytes + raw.length > RESTORE_PACKAGE.maxBytes) { this.#open.delete(key); return refuse('REPLACEMENT.PACKAGE_TOO_LARGE') }
    e.chunks.set(a.index, raw); e.bytes += raw.length
    return Object.freeze({ ok: true, received: true, package_sha256: a.package_sha256, index: a.index })
  }
  /** @returns {{ok:true, bytes:Buffer}|{ok:false, code:string}} the assembled package (single use; the entry is dropped on every outcome) */
  take(taskId, checkpointDigest, d) {
    if (!validPackageDescriptor(d)) return refuse('REPLACEMENT.PACKAGE_MALFORMED')
    const key = `${taskId}\n${checkpointDigest}\n${d.sha256}`; const e = this.#open.get(key); this.#open.delete(key)
    if (!e) return refuse('REPLACEMENT.PACKAGE_UNKNOWN')
    if (e.total !== d.chunks) return refuse('REPLACEMENT.TOTAL_MISMATCH')
    for (let i = 0; i < e.total; i += 1) if (!e.chunks.has(i)) return refuse('REPLACEMENT.PACKAGE_INCOMPLETE')
    const buf = Buffer.concat([...Array(e.total).keys()].map((i) => e.chunks.get(i)))
    if (buf.length !== d.bytes) return refuse('REPLACEMENT.PACKAGE_SIZE_MISMATCH')
    return sha256(buf) === d.sha256 ? Object.freeze({ ok: true, bytes: buf }) : refuse('REPLACEMENT.PACKAGE_DIGEST_MISMATCH')
  }
  /** Drop every package of a task (a restore of it finished, or its worker was replaced again). */
  discardTask(taskId) { for (const k of [...this.#open.keys()]) if (k.startsWith(`${taskId}\n`)) this.#open.delete(k) }
  get open() { return this.#open.size }
}
