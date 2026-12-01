// PatelRep secret scan: scans EVERY tracked file of one exact commit, read as git objects (never the working tree, so
// symbolic links, ignored files, filters and local edits cannot change what is scanned). Tool memory (.wolf, .claude,
// graphify-out, .planning), documentation and development artifacts are all scanned; the one difference is that in
// Markdown and other prose documents the credential-name rule counts a key only where it begins its line (rules.mjs).
// Path rules additionally refuse tracked artifacts that capture credentials by nature (traces, HAR, auth state, .env).
//
// Fail closed: any git, parsing, configuration or internal error aborts the scan with exit 2 and prints only a fixed error
// code. Findings never contain a detected value, a fragment of one, or (for CI) a hash of one; a path that itself contains a
// provider-format credential is withheld too (paths are not checked with the credential-name rule). Exceptions are read
// only from THIS file's directory: in the trusted Staging Candidate job that is main's reviewed copy, never the scanned
// candidate's.
//
// UNRESOLVED LIMITATIONS (Phase B review). Each one must be remediated as stated before Developer Harness V3 is activated:
//   M4  Commit range. Only the tree of one exact commit is scanned. A value added and removed again within the commits of
//       one pull request or push is never reported, although it was public from the moment it was pushed; and commits
//       pushed to a branch that never gets a pull request are not scanned at all (CI runs only for pull requests to main
//       and pushes to main).
//       Required: scan every blob introduced by every commit in merge-base(main, head)..head (failing closed when the range
//       cannot be resolved); scan pushes to every branch; scan the whole reachable history once (all branches, tags and
//       pull refs) and rotate anything real it finds; under V3, scan every outgoing commit before the trusted publisher
//       pushes. GitHub secret scanning and push protection are not a substitute and do not count toward this: they
//       recognise only the secret types GitHub supports, a pusher can bypass a push block, and the absence of an alert
//       proves nothing about intermediate commits or history.
//   M3e Free-form credentials. Values after space-separated flags (`--password value`), bearer tokens with no known
//       provider format and no JWT shape (`Authorization: Bearer <opaque>`), and, in Markdown and other prose files, a
//       credential that does not begin its line as `key: value` (table cells, mid-line mentions) are not detected.
//       Required: a rule and positive and negative fixtures for each form, then a full-tree scan with no unreviewed finding.
//   M3f Chunked Supabase SSR auth cookies (`sb-<ref>-auth-token.0`, `.1`, ...) do not decode as a session and are not
//       detected. Required: treat a decoded chunk that carries an access or refresh token as privileged (or reassemble
//       the chunks), with a positive fixture above the chunking size.
// Further residuals (not V3 conditions unless the owner adds them): the assignment rule deliberately skips, or treats as a
// placeholder, some value shapes (a 6-character run, a leading `$ @ ! & * % # ? : = . / ~`, `[ { < >`, Word.Word123,
// letters only, quoted values with spaces or punctuation: the rest of review item M3d); some credential names are outside
// its vocabulary (DB_PASS, SMTP_PASS, *_PW, most <service>_KEY names, .npmrc _auth), so a value assigned to one is found
// only by a provider-format rule; a private key whose body lines start with other text than layout (one statement per
// line, such as echo "<line>" >> file or key += "<line>") is taken for a header without key material; one NUL byte in a
// file's first 8000 bytes turns the assignment rule off for that file (provider-format rules still run); archive and
// compressed content (zip, docx, pdf, gz) is not decompressed, and base64-wrapped content is not decoded (for example a
// PEM key base64-encoded as a Kubernetes Secret value such as tls.key or ssh-privatekey).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEV_ARTIFACT_PATHS, INERT, PRIVILEGED, PRIVILEGED_RULE_IDS, PUBLIC, RULESET_VERSION, scanText } from './rules.mjs'

export class ScanError extends Error {
  constructor(code) { super(code); this.code = code }
}

export const SCANNER_DIR = path.dirname(fileURLToPath(import.meta.url))
export const EXCEPTIONS_FILE = path.join(SCANNER_DIR, 'exceptions.json')
export const MAX_BLOB_BYTES = 32 * 1024 * 1024
const BATCH_BYTES = 64 * 1024 * 1024
const FINGERPRINT_DOMAIN = 'patelrep-secret-scan:v1'

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
export const fingerprint = (rule, value) => `sha256:${sha256(`${FINGERPRINT_DOMAIN}\0${rule}\0${value}`)}`

// ── git (plumbing only; GIT_* overrides from the environment are dropped so nothing redirects the repository) ───────────
function gitEnv() {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1' }
}

function git(repo, args, { input, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const r = spawnSync('git', ['--no-replace-objects', '-C', repo, ...args], { input, maxBuffer, env: gitEnv(), windowsHide: true })
  if (r.error || r.status !== 0) throw new ScanError(`git.${args[0]}_failed`)
  return r.stdout
}

function resolveCommit(repo, rev) {
  if (typeof rev !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/^~-]{0,254}$/.test(rev)) throw new ScanError('usage.bad_rev')
  const sha = git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]).toString('utf8').trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new ScanError('git.rev_unresolved')
  return sha
}

const MODES = { 100644: 'blob', 100755: 'blob', 120000: 'blob', 160000: 'commit' }

/** Every tracked entry of the commit, in git's (byte-sorted) tree order. */
function listTree(repo, sha) {
  const out = git(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', sha])
  const entries = []; const seen = new Set()
  let start = 0
  for (let i = 0; i < out.length; i += 1) {
    if (out[i] !== 0) continue
    const record = out.subarray(start, i); start = i + 1
    const tab = record.indexOf(9)
    const meta = tab > 0 ? /^(\d{6}) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)$/.exec(record.subarray(0, tab).toString('utf8')) : null
    if (!meta || MODES[meta[1]] !== meta[2] || (meta[2] === 'blob') === (meta[4] === '-')) throw new ScanError('git.tree_malformed')
    const filePath = record.subarray(tab + 1).toString('utf8')
    if (!filePath || seen.has(filePath)) throw new ScanError('git.tree_malformed')
    seen.add(filePath)
    entries.push({ index: entries.length + 1, mode: meta[1], type: meta[2], oid: meta[3], size: meta[4] === '-' ? 0 : Number(meta[4]), path: filePath })
  }
  if (start !== out.length) throw new ScanError('git.tree_malformed')
  return entries
}

/** Reads blobs with `git cat-file --batch` in bounded batches, verifying every header against the tree entry. */
function* readBlobs(repo, entries) {
  let batch = []; let bytes = 0
  function* flush() {
    if (!batch.length) return
    const out = git(repo, ['cat-file', '--batch'], { input: `${batch.map((e) => e.oid).join('\n')}\n`, maxBuffer: bytes + batch.length * 160 + 4096 })
    let pos = 0
    for (const entry of batch) {
      const nl = out.indexOf(10, pos)
      if (nl < 0 || out.subarray(pos, nl).toString('utf8') !== `${entry.oid} blob ${entry.size}`) throw new ScanError('git.object_mismatch')
      const content = out.subarray(nl + 1, nl + 1 + entry.size)
      if (content.length !== entry.size || out[nl + 1 + entry.size] !== 10) throw new ScanError('git.object_truncated')
      pos = nl + 2 + entry.size
      yield [entry, content]
    }
    if (pos !== out.length) throw new ScanError('git.object_trailing_data')
    batch = []; bytes = 0
  }
  for (const entry of entries) {
    if (bytes + entry.size > BATCH_BYTES) yield* flush()
    batch.push(entry); bytes += entry.size
  }
  yield* flush()
}

// ── Text views of a blob: UTF-8 (or UTF-16 with a BOM), plus a NUL-stripped view for UTF-16 text without a BOM ──────────
function decodeUtf16(buf, bigEndian) {
  const parts = []
  for (let i = 2; i + 1 < buf.length; i += 16384) {
    const codes = []
    for (let j = i; j + 1 < buf.length && j < i + 16384; j += 2) codes.push(bigEndian ? (buf[j] << 8) | buf[j + 1] : buf[j] | (buf[j + 1] << 8))
    parts.push(String.fromCharCode(...codes))
  }
  return parts.join('')
}

function viewsOf(buf) {
  const binary = buf.subarray(0, 8000).includes(0)
  const bom = buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  // The raw UTF-8 view is always scanned; a UTF-16 BOM adds a decoded view (review L3: BOM bytes must not hide ASCII content).
  const views = [{ name: 'text', text: buf.toString('utf8'), binary }]
  if (bom) views.push({ name: 'utf16', text: decodeUtf16(buf, buf[0] === 0xfe), binary: false })
  let nul = 0
  for (const b of buf) if (b === 0) nul += 1
  if (!bom && nul * 4 >= buf.length && buf.length > 0) views.push({ name: 'nul-stripped', text: Buffer.from(buf.filter((b) => b !== 0)).toString('utf8'), binary: true })
  return views
}

/** Line/column lookup over one view, built once on first use (binary search over newline offsets). */
function locator(text) {
  let newlines = null
  return (index) => {
    if (!newlines) { newlines = []; for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) newlines.push(i) }
    let lo = 0; let hi = newlines.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (newlines[mid] < index) lo = mid + 1; else hi = mid }
    return { line: lo + 1, column: index - (lo ? newlines[lo - 1] + 1 : 0) + 1 }
  }
}

// ── Exceptions: exact (path, rule, fingerprint) bindings, each with a reason and the reviewing pull request ───────────────
const EXCEPTION_KEYS = ['fingerprint', 'id', 'path', 'reason', 'reviewed_in', 'rule']

export function loadExceptions(file = EXCEPTIONS_FILE) {
  let raw
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size > 1024 * 1024) throw new Error('size')
    raw = readFileSync(file)
  } catch { throw new ScanError('exceptions.unreadable') }
  let doc
  try { doc = JSON.parse(raw.toString('utf8')) } catch { throw new ScanError('exceptions.not_json') }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || Object.keys(doc).some((k) => !['$comment', 'version', 'exceptions'].includes(k))) throw new ScanError('exceptions.shape')
  if (doc.version !== 1) throw new ScanError('exceptions.version')
  if (!Array.isArray(doc.exceptions) || doc.exceptions.length > 200) throw new ScanError('exceptions.shape')
  const ids = new Set(); const bindings = new Set()
  doc.exceptions.forEach((e, i) => {
    const bad = (field) => new ScanError(`exceptions.entry_${i + 1}.${field}`)
    if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).sort().join() !== EXCEPTION_KEYS.join()) throw bad('keys')
    if (typeof e.id !== 'string' || !/^SSX-\d{4}$/.test(e.id) || ids.has(e.id)) throw bad('id')
    if (typeof e.path !== 'string' || e.path.length > 512 || !/^[^/\\*?[\]{}\u0000-\u001f]+(?:\/[^/\\*?[\]{}\u0000-\u001f]+)*$/.test(e.path) || e.path.split('/').some((s) => s === '.' || s === '..')) throw bad('path')
    if (!PRIVILEGED_RULE_IDS.includes(e.rule)) throw bad('rule')
    if (typeof e.fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(e.fingerprint)) throw bad('fingerprint')
    if (typeof e.reason !== 'string' || e.reason.trim().length < 20 || e.reason.length > 500) throw bad('reason')
    if (typeof e.reviewed_in !== 'string' || !/^#[1-9][0-9]{0,6}$/.test(e.reviewed_in)) throw bad('reviewed_in')
    const binding = `${e.path}\0${e.rule}\0${e.fingerprint}`
    if (bindings.has(binding)) throw bad('duplicate_binding')
    ids.add(e.id); bindings.add(binding)
  })
  return { digest: sha256(raw), entries: doc.exceptions.map((e) => ({ id: e.id, path: e.path, rule: e.rule, fingerprint: e.fingerprint })) }
}

// ── Trusted-copy check: the scanner must run from outside the scanned tree; candidate edits to it are reported ──────────
const gitBlobOid = (buf, long) => createHash(long ? 'sha256' : 'sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')
const comparable = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p)
const outside = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
/** A candidate-supplied name is printed only when plainly safe; anything else (control characters, a credential) is withheld (review M1). */
const safeName = (name) => (/^[A-Za-z0-9._-]{1,128}$/.test(name) && !scanText(name, { path: name, assignments: false }).some((r) => r.cls === PRIVILEGED) ? name : '<a file whose name is withheld>')

function trustedCopyNotices(repoDir, entries, dir) {
  if (typeof dir !== 'string' || !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(dir) || dir.split('/').some((s) => s === '.' || s === '..')) throw new ScanError('usage.bad_trusted_copy')
  let repoReal; let ownReal
  try { repoReal = realpathSync.native(repoDir); ownReal = realpathSync.native(SCANNER_DIR) } catch { throw new ScanError('trusted.unresolvable') }
  const rel = path.relative(comparable(repoReal), comparable(ownReal))
  if (!rel || !outside(rel)) throw new ScanError('trusted.scanner_inside_scanned_repository')
  const long = entries.some((e) => e.oid.length === 64)
  const own = new Map()
  for (const d of readdirSync(SCANNER_DIR, { withFileTypes: true })) if (d.isFile()) own.set(d.name, gitBlobOid(readFileSync(path.join(SCANNER_DIR, d.name)), long))
  const theirs = new Map(entries.filter((e) => e.path.startsWith(`${dir}/`)).map((e) => [e.path.slice(dir.length + 1), e.oid]))
  const notices = []
  for (const name of [...new Set([...own.keys(), ...theirs.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const verb = !own.has(name) ? 'adds' : !theirs.has(name) ? 'removes' : own.get(name) !== theirs.get(name) ? 'changes' : null
    if (verb) notices.push(`the scanned commit ${verb} ${dir}/${safeName(name)}; this scan used the trusted copy (review that change before merge)`)
  }
  return notices
}

// ── Scan ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const BUCKET = { [PRIVILEGED]: 'privileged', [PUBLIC]: 'public', [INERT]: 'inert' }
// Git LFS reads at most 1024 bytes as a pointer. Matched by shape (version line, oid, size), so the pre-release spec URLs
// (hawser.github.com, git-media.io) count too, not only git-lfs.github.com/spec/v1 (review L3 re-review, finding 3).
const lfsPointer = (buf) => {
  if (buf.length > 1024) return false
  const text = buf.toString('utf8')
  return /^version \S+\n/.test(text) && /\noid [a-z0-9]+:[0-9a-f]+\n/.test(text) && /\nsize [0-9]+(?:\n|$)/.test(text)
}

/**
 * @returns {{ commit, files, bytes, findings: object[], excepted: object[], publicFindings: object[], inertFindings: object[],
 *   unusedExceptions: string[], notices: string[], exceptionsDigest: string, exceptionCount: number }} — values never included
 */
export function scanRepository({ repo = '.', rev = 'HEAD', exceptions = loadExceptions(), trustedCopyOf = null, maxBlobBytes = MAX_BLOB_BYTES } = {}) {
  let repoDir
  try { repoDir = realpathSync.native(path.resolve(repo)); if (!statSync(repoDir).isDirectory()) throw new Error('dir') } catch { throw new ScanError('usage.bad_repo') }
  // --repo must be the repository's top level: git would otherwise discover and scan an ENCLOSING repository instead.
  let top
  try { top = git(repoDir, ['rev-parse', '--show-toplevel']).toString('utf8').trim() } catch { throw new ScanError('usage.not_a_repository') }
  if (!top || comparable(path.resolve(top)) !== comparable(repoDir)) throw new ScanError('usage.not_a_repository')
  const commit = resolveCommit(repoDir, rev)
  const entries = listTree(repoDir, commit)
  const notices = trustedCopyOf ? trustedCopyNotices(repoDir, entries, trustedCopyOf) : []
  const buckets = { privileged: [], public: [], inert: [] }
  const withheld = new Set()
  const record = (entry, r, location) => {
    const finding = { entry: entry.index, path: entry.path, rule: r.rule, severity: r.severity, reason: r.reason, ...location }
    if (r.cls === PRIVILEGED) finding.fingerprint = fingerprint(r.rule, r.value)
    buckets[BUCKET[r.cls]].push(finding)
  }
  // Paths are scanned as text too: a path that contains a credential is reported, and withheld from every output line.
  for (const entry of entries) {
    for (const r of scanText(entry.path, { path: entry.path, assignments: false })) {
      if (r.cls === PRIVILEGED) withheld.add(entry.index)
      record(entry, r, { where: 'path' })
    }
    if (DEV_ARTIFACT_PATHS.some((re) => re.test(entry.path))) {
      record(entry, { cls: PRIVILEGED, rule: 'tracked-dev-artifact', severity: 'high', reason: 'tracked development artifact that captures credentials by nature', value: entry.oid }, { where: 'path' })
    }
  }
  let bytes = 0
  const scannable = []
  for (const entry of entries) {
    if (entry.type === 'commit') record(entry, { cls: PRIVILEGED, rule: 'unscannable-gitlink', severity: 'high', reason: 'submodule content is not in this repository and cannot be scanned', value: entry.oid }, { where: 'entry' })
    else if (entry.size > maxBlobBytes) record(entry, { cls: PRIVILEGED, rule: 'unscannable-blob', severity: 'high', reason: 'file exceeds the scan size limit', value: entry.oid }, { where: 'entry' })
    else scannable.push(entry)
  }
  for (const [entry, content] of readBlobs(repoDir, scannable)) {
    bytes += content.length
    // A Git LFS pointer stands in for content that is not in this repository: it cannot be scanned (review L3).
    if (lfsPointer(content)) {
      record(entry, { cls: PRIVILEGED, rule: 'unscannable-lfs-pointer', severity: 'high', reason: 'Git LFS content is stored outside this repository and cannot be scanned', value: entry.oid }, { where: 'entry' })
    }
    const seen = new Map()
    for (const view of viewsOf(content)) {
      const locate = locator(view.text)
      for (const r of scanText(view.text, { path: entry.path, assignments: !view.binary })) {
        const key = `${r.cls}\0${r.rule}\0${r.value}`
        if (seen.has(key)) { seen.get(key).occurrences += 1; continue }
        const where = view.binary ? { where: 'binary' } : { where: 'line', ...locate(r.index) }
        record(entry, r, { ...where, occurrences: 1 })
        seen.set(key, buckets[BUCKET[r.cls]].at(-1))
      }
    }
  }
  const byBinding = new Map(exceptions.entries.map((e) => [`${e.path}\0${e.rule}\0${e.fingerprint}`, e]))
  const used = new Set()
  const findings = []; const excepted = []
  for (const f of buckets.privileged) {
    const hit = byBinding.get(`${f.path}\0${f.rule}\0${f.fingerprint}`)
    if (hit) { used.add(hit.id); excepted.push({ ...f, exception: hit.id }) } else findings.push(f)
  }
  const display = (f) => ({ ...f, path: withheld.has(f.entry) ? null : f.path })
  return {
    ruleset: RULESET_VERSION, commit, files: entries.length, bytes,
    findings: findings.map(display), excepted: excepted.map(display), publicFindings: buckets.public.map(display), inertFindings: buckets.inert.map(display),
    unusedExceptions: exceptions.entries.filter((e) => !used.has(e.id)).map((e) => e.id).sort(), notices,
    exceptionsDigest: exceptions.digest, exceptionCount: exceptions.entries.length,
  }
}
