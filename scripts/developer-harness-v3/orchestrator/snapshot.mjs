// Developer Harness V3 (D3.4) — task-owned worktree snapshots (the uncommitted half of a checkpoint; committed work is recovered from the branch).
//
// A snapshot is UNTRUSTED INPUT every time it is read: it is produced from a worker's tree, stored by the controller, and restored into a worker's tree.
// So it is validated on the way in AND on the way out: every path normalized and scope-checked, no symlinks / gitlinks / `.git` segments / device names,
// no credential-shaped file names or contents, bounded counts and sizes, blobs addressed by their sha256 and re-hashed on verification, the manifest
// digest recomputed. The manifest is written LAST and atomically, so a snapshot without a manifest is simply absent (never half-valid).
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { canonicalize, digestOf } from '../lib/canonical.mjs'
import { matchesAny, normalizeRepoPath } from '../lib/paths.mjs'

export const SNAPSHOT_SCHEMA = 'patelrep.developer-harness-v3.worktree-snapshot'
export const LIMITS = Object.freeze({ max_files: 2000, max_file_bytes: 5 * 1024 * 1024, max_total_bytes: 64 * 1024 * 1024, max_manifest_bytes: 2 * 1024 * 1024 })
const MODES = new Set(['100644', '100755', 'deleted'])
export const CREDENTIAL_NAME = /(^|\/)(\.env(\..*)?|id_rsa|id_ed25519|.*\.(pem|p12|pfx|key|keystore)|\.npmrc|\.netrc|\.?credentials(\.json)?|id_ecdsa|\.pgpass|service-account[^/]*\.json|\.git-credentials)$/i
export const CREDENTIAL_CONTENT = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bsk-ant-[A-Za-z0-9_-]{20,}/, /\bgh[pousr]_(?:[A-Za-z0-9]{30,}|[0-9]+_eyJ[A-Za-z0-9._-]{30,})/, /\bgithub_pat_[A-Za-z0-9_]{30,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bsk_live_[A-Za-z0-9]{16,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/, /\b(SERVICE_ROLE_KEY|CLIENT_SECRET|PASSWORD|API_KEY|AUTH_TOKEN|ACCESS_TOKEN)\s*[=:]\s*["']?[A-Za-z0-9/+_.=-]{24,}/i]

export const sha256Buf = (b) => createHash('sha256').update(b).digest('hex')
// NUL-bearing buffers (UTF-16, padded) are scanned too: with the NULs stripped AND as utf16le; only deliberate encoding (base64, XOR…) escapes a scanner — the real control is that the worker cannot read the login (G-CRED-ISOLATION)
const views = (b) => (b.includes(0) ? [b.toString('utf8'), b.toString('utf16le'), Buffer.from(b.filter((x) => x !== 0)).toString('latin1')] : [b.toString('utf8')])
export const scanContent = (buf) => { const v = views(buf); return CREDENTIAL_CONTENT.filter((re) => v.some((s) => re.test(s))).map((re) => `SNAPSHOT.CREDENTIAL_CONTENT:${re.source.slice(0, 24)}`) }

/**
 * Split a captured worktree diff into files that may be PRESERVED and artifacts that must be QUARANTINED (recorded by path + problem codes, never by content, never restored).
 * One unsafe file must never cost the safe work beside it. The same per-file rules as createSnapshot, so a partitioned-safe set always snapshots successfully.
 */
export function partitionFiles(files, scope) {
  const safe = []; const quarantined = []; const unpreservable = []; const seen = new Set(); let total = 0
  const SIZE = new Set(['SNAPSHOT.FILE_TOO_LARGE', 'SNAPSHOT.TOO_LARGE', 'SNAPSHOT.TOO_MANY_FILES'])
  for (const f of Array.isArray(files) ? files : []) {
    const problems = [...checkEntry(f, scope)]; const n = normalizeRepoPath(f?.path)
    if (n.ok) { if (seen.has(n.key)) problems.push('SNAPSHOT.DUPLICATE_OR_CASE_COLLISION'); seen.add(n.key) }
    if (f?.mode === 'deleted') { if (f.content != null) problems.push('SNAPSHOT.DELETED_WITH_CONTENT') }
    else if (!Buffer.isBuffer(f?.content)) problems.push('SNAPSHOT.CONTENT_MISSING')
    else { if (f.content.length > LIMITS.max_file_bytes) problems.push('SNAPSHOT.FILE_TOO_LARGE'); if (total + f.content.length > LIMITS.max_total_bytes) problems.push('SNAPSHOT.TOO_LARGE'); problems.push(...scanContent(f.content)) }
    if (safe.length >= LIMITS.max_files) problems.push('SNAPSHOT.TOO_MANY_FILES')
    if (problems.length && problems.every((p) => SIZE.has(p))) unpreservable.push({ path: n.ok ? n.path : '?', problems: [...new Set(problems)] }) // legitimate work that merely does not fit: it must HOLD the stage, never be dropped
    else if (problems.length) quarantined.push({ path: n.ok ? n.path : String(f?.path ?? '?').replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 300), problems: [...new Set(problems)] })
    else { safe.push(f); if (f.mode !== 'deleted') total += f.content.length }
  }
  return { safe, quarantined, unpreservable }
}

/** Validate one manifest entry's PATH and MODE against the task scope. Pure. */
export function checkEntry(entry, scope) {
  const n = normalizeRepoPath(entry?.path)
  if (!n.ok) return [`SNAPSHOT.${n.code}`]
  const codes = []
  if (n.path.split('/').some((s) => s.toLowerCase() === '.git' || s.toLowerCase() === '.gitmodules')) codes.push('SNAPSHOT.GIT_INTERNALS')
  if (CREDENTIAL_NAME.test(n.path)) codes.push('SNAPSHOT.CREDENTIAL_FILE_NAME')
  if (!MODES.has(entry.mode)) codes.push('SNAPSHOT.MODE_NOT_ALLOWED') // 120000 symlink, 160000 gitlink and anything unknown are refused
  if (!matchesAny(scope.allowed_paths ?? [], n.path) || matchesAny(scope.denied_paths ?? [], n.path)) codes.push('SNAPSHOT.OUT_OF_SCOPE')
  return codes
}

const writeExclusive = (file, buf) => {
  const fd = openSync(file, 'wx', 0o600)
  try { writeSync(fd, buf); fsyncSync(fd) } finally { closeSync(fd) }
}
const atomicWrite = (file, buf) => { const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`; writeExclusive(tmp, buf); renameSync(tmp, file) }
const stripDigest = (m) => { const { digest, ...rest } = m; return rest }
export const manifestDigest = (m) => digestOf(stripDigest(m))

/**
 * @param {{dir:string, base_sha:string, head_sha:string|null, files:{path:string, mode:string, content:Buffer|null}[], scope:{allowed_paths:string[],denied_paths?:string[]}}} i
 * @returns {{ok:true, dir:string, digest:string, files:number}|{ok:false, problems:string[]}}
 */
export function createSnapshot({ dir, base_sha, head_sha, files, scope }) {
  if (!Array.isArray(files) || files.length > LIMITS.max_files) return { ok: false, problems: ['SNAPSHOT.TOO_MANY_FILES'] }
  if (existsSync(dir)) return { ok: false, problems: ['SNAPSHOT.EXISTS'] }
  const built = manifestOf({ base_sha, head_sha, files, scope }); if (!built.ok) return built
  const { manifest, digest } = built
  mkdirSync(path.join(dir, 'blobs'), { recursive: true })
  try {
    for (const f of files) if (f.mode !== 'deleted') { const h = sha256Buf(f.content); const p = path.join(dir, 'blobs', h); if (!existsSync(p)) writeExclusive(p, f.content) }
    atomicWrite(path.join(dir, 'manifest.json'), Buffer.from(`${canonicalize({ ...manifest, digest })}\n`)) // LAST: its presence marks a complete snapshot
  } catch (e) { rmSync(dir, { recursive: true, force: true }); return { ok: false, problems: [`SNAPSHOT.WRITE_FAILED:${e.code ?? 'ERR'}`] } }
  return { ok: true, dir, digest, files: manifest.files.length }
}

/**
 * Gamma recovery continuity (restore by verification in place): the digest a snapshot of exactly these files WOULD have — the manifest createSnapshot writes (same validation, normalization, order and digest),
 * computed without writing anything. The worker supervisor (over the guest worktree it holds) and the controller (independently, over a re-capture) judge an in-place restore by it: one normalization, never two.
 * @returns {{ok:true, digest:string, files:number}|{ok:false, problems:string[]}}
 */
export function snapshotDigestOf({ base_sha, head_sha, files, scope }) {
  if (!Array.isArray(files) || files.length > LIMITS.max_files) return { ok: false, problems: ['SNAPSHOT.TOO_MANY_FILES'] }
  const built = manifestOf({ base_sha, head_sha, files, scope }); return built.ok ? { ok: true, digest: built.digest, files: built.manifest.files.length } : built
}

/** The validated, normalized, sorted manifest of `files` and its digest (shared by createSnapshot and snapshotDigestOf). */
function manifestOf({ base_sha, head_sha, files, scope }) {
  const problems = []
  const seen = new Set(); let total = 0; const entries = []
  for (const f of files) {
    problems.push(...checkEntry(f, scope))
    const n = normalizeRepoPath(f?.path)
    if (!n.ok) continue
    if (seen.has(n.key)) problems.push('SNAPSHOT.DUPLICATE_OR_CASE_COLLISION'); seen.add(n.key)
    if (f.mode === 'deleted') { if (f.content != null) problems.push('SNAPSHOT.DELETED_WITH_CONTENT'); entries.push({ path: n.path, mode: 'deleted', size: 0, sha256: null }); continue }
    if (!Buffer.isBuffer(f.content)) { problems.push('SNAPSHOT.CONTENT_MISSING'); continue }
    if (f.content.length > LIMITS.max_file_bytes) problems.push('SNAPSHOT.FILE_TOO_LARGE')
    total += f.content.length
    problems.push(...scanContent(f.content))
    entries.push({ path: n.path, mode: f.mode, size: f.content.length, sha256: sha256Buf(f.content) })
  }
  if (total > LIMITS.max_total_bytes) problems.push('SNAPSHOT.TOO_LARGE')
  if (problems.length) return { ok: false, problems: [...new Set(problems)] }
  entries.sort((a, b) => (a.path < b.path ? -1 : 1))
  const manifest = { schema: SNAPSHOT_SCHEMA, version: 1, base_sha, head_sha, files: entries }
  return { ok: true, manifest, digest: digestOf(manifest) }
}

/** Full re-verification from disk. Never trusts the manifest's own `digest` field without recomputing it. */
export function verifySnapshot(dir, { expectedDigest = null, scope = null } = {}) {
  const problems = []
  const mf = path.join(dir, 'manifest.json')
  try {
    if (!existsSync(mf)) return { ok: false, problems: ['SNAPSHOT.NO_MANIFEST'] }
    if (lstatSync(dir).isSymbolicLink() || lstatSync(mf).isSymbolicLink()) return { ok: false, problems: ['SNAPSHOT.SYMLINK'] }
    const raw = readFileSync(mf)
    if (raw.length > LIMITS.max_manifest_bytes) return { ok: false, problems: ['SNAPSHOT.MANIFEST_TOO_LARGE'] }
    const m = JSON.parse(raw.toString('utf8'))
    if (m?.schema !== SNAPSHOT_SCHEMA || m.version !== 1 || !Array.isArray(m.files) || m.files.length > LIMITS.max_files) return { ok: false, problems: ['SNAPSHOT.MALFORMED'] }
    const digest = digestOf(stripDigest(m))
    if (digest !== m.digest) problems.push('SNAPSHOT.DIGEST_MISMATCH')
    if (expectedDigest && digest !== expectedDigest) problems.push('SNAPSHOT.UNEXPECTED_DIGEST')
    const blobsDir = path.join(dir, 'blobs'); const wanted = new Set(); const seen = new Set(); let total = 0
    for (const e of m.files) {
      if (scope) problems.push(...checkEntry(e, scope)); else { const n = normalizeRepoPath(e.path); if (!n.ok) problems.push(`SNAPSHOT.${n.code}`); else if (!MODES.has(e.mode)) problems.push('SNAPSHOT.MODE_NOT_ALLOWED') }
      const key = String(e.path).toLowerCase(); if (seen.has(key)) problems.push('SNAPSHOT.DUPLICATE_OR_CASE_COLLISION'); seen.add(key)
      if (e.mode === 'deleted') continue
      if (!/^[0-9a-f]{64}$/.test(e.sha256 ?? '')) { problems.push('SNAPSHOT.BAD_BLOB_ID'); continue }
      wanted.add(e.sha256); total += e.size
      const bp = path.join(blobsDir, e.sha256)
      if (!existsSync(bp)) { problems.push('SNAPSHOT.BLOB_MISSING'); continue }
      const st = lstatSync(bp)
      if (!st.isFile() || st.isSymbolicLink()) { problems.push('SNAPSHOT.BLOB_NOT_REGULAR_FILE'); continue }
      if (st.size !== e.size || st.size > LIMITS.max_file_bytes) { problems.push('SNAPSHOT.BLOB_SIZE_MISMATCH'); continue }
      const b = readFileSync(bp)
      if (sha256Buf(b) !== e.sha256) problems.push('SNAPSHOT.BLOB_HASH_MISMATCH')
      problems.push(...scanContent(b))
    }
    if (total > LIMITS.max_total_bytes) problems.push('SNAPSHOT.TOO_LARGE')
    for (const name of existsSync(blobsDir) ? readdirSync(blobsDir) : []) if (!wanted.has(name)) problems.push('SNAPSHOT.UNREFERENCED_BLOB')
    return problems.length ? { ok: false, problems: [...new Set(problems)] } : { ok: true, digest, manifest: m }
  } catch { return { ok: false, problems: ['SNAPSHOT.UNREADABLE'] } }
}

/** True only if no component of `rel` (below `root`) is a symlink and the resolved path stays inside `root`. */
function safeTarget(root, rel) {
  const target = path.resolve(root, ...rel.split('/'))
  const back = path.relative(path.resolve(root), target)
  if (!back || back.startsWith('..') || path.isAbsolute(back)) return null
  let cur = path.resolve(root)
  for (const seg of back.split(path.sep)) {
    cur = path.join(cur, seg)
    try { if (lstatSync(cur).isSymbolicLink()) return null } catch (e) { if (e.code === 'ENOENT') break; return null }
  }
  return target
}

/** Restore a VERIFIED snapshot into a worktree. Re-verifies first; refuses any symlinked or escaping target. Returns what it wrote. */
export function restoreSnapshot(dir, worktree, { scope, expectedDigest = null }) {
  const v = verifySnapshot(dir, { scope, expectedDigest })
  if (!v.ok) return v
  const written = []; const removed = []
  for (const e of v.manifest.files) {
    const target = safeTarget(worktree, e.path)
    if (!target) return { ok: false, problems: ['SNAPSHOT.RESTORE_TARGET_UNSAFE'], written }
    if (e.mode === 'deleted') { if (existsSync(target) && lstatSync(target).isFile()) { rmSync(target); removed.push(e.path) } continue }
    mkdirSync(path.dirname(target), { recursive: true })
    if (!safeTarget(worktree, e.path)) return { ok: false, problems: ['SNAPSHOT.RESTORE_TARGET_UNSAFE'], written }
    atomicWrite(target, readFileSync(path.join(dir, 'blobs', e.sha256)))
    written.push(e.path)
  }
  return { ok: true, digest: v.digest, written, removed }
}

/**
 * Gamma closeout §3 (replacement restore): the files of a VERIFIED snapshot as the controller sends them to a replaced worker — re-verified from disk first (digest, scope, blobs, credential scan); only regular
 * files (a live capture never records a deletion). @returns {{ok:true, files:{path:string, mode:string, content:Buffer}[]}|{ok:false, problems:string[]}}
 */
export function readSnapshotFiles(dir, { scope, expectedDigest }) {
  const v = verifySnapshot(dir, { scope, expectedDigest }); if (!v.ok) return v
  if (v.manifest.files.some((e) => e.mode === 'deleted')) return { ok: false, problems: ['SNAPSHOT.DELETION_NOT_RESTORABLE'] }
  try { return { ok: true, files: v.manifest.files.map((e) => ({ path: e.path, mode: e.mode, content: readFileSync(path.join(dir, 'blobs', e.sha256)) })) } } catch { return { ok: false, problems: ['SNAPSHOT.UNREADABLE'] } }
}

/**
 * Gamma closeout §3: the UNPUBLISHED GUEST COMMITS of a checkpoint (a git bundle base..worker head) in the controller's own store, beside the snapshots, addressed by their sha256 (`commits-<sha256>`, resolved by
 * the same resolver as a snapshot ref). Written exclusively then renamed (a partial file is never the artifact); an existing artifact with the same address is the same bytes (re-hashed, never overwritten).
 */
export const commitsRef = (sha) => `commits-${sha}`
export function storeCommits(resolve, buf) {
  const sha = sha256Buf(buf); const file = resolve(commitsRef(sha)); if (!file) return { ok: false, problems: ['CHECKPOINT.COMMITS_REF_UNSAFE'] }
  try {
    if (existsSync(file)) { const st = lstatSync(file); return st.isFile() && !st.isSymbolicLink() && sha256Buf(readFileSync(file)) === sha ? { ok: true, sha256: sha, bytes: buf.length } : { ok: false, problems: ['CHECKPOINT.COMMITS_CONFLICT'] } }
    mkdirSync(path.dirname(file), { recursive: true }); atomicWrite(file, buf); return { ok: true, sha256: sha, bytes: buf.length }
  } catch (e) { return { ok: false, problems: [`CHECKPOINT.COMMITS_WRITE_FAILED:${e.code ?? 'ERR'}`] } }
}
/** The stored commits of a checkpoint, re-hashed: exactly `bytes` long with exactly `sha256`, a regular file (never a link). @returns {{ok:true, bundle:Buffer}|{ok:false, problems:string[]}} */
export function readCommits(resolve, { sha256, bytes }) {
  const file = /^[0-9a-f]{64}$/.test(sha256 ?? '') ? resolve(commitsRef(sha256)) : null; if (!file) return { ok: false, problems: ['CHECKPOINT.COMMITS_REF_UNSAFE'] }
  try {
    if (!existsSync(file)) return { ok: false, problems: ['CHECKPOINT.COMMITS_MISSING'] }
    const st = lstatSync(file); if (!st.isFile() || st.isSymbolicLink() || st.size !== bytes) return { ok: false, problems: ['CHECKPOINT.COMMITS_CORRUPT'] }
    const b = readFileSync(file); return sha256Buf(b) === sha256 ? { ok: true, bundle: b } : { ok: false, problems: ['CHECKPOINT.COMMITS_CORRUPT'] }
  } catch { return { ok: false, problems: ['CHECKPOINT.COMMITS_UNREADABLE'] } }
}
