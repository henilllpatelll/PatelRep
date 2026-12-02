// Developer Harness V2 — DH-03: required historical provenance for the squash-merged PR #247.
//
// The Phase 2 enforcement baseline and the Phase 3 archive source (8cccb11b) live on the reviewed PR #247 branch, which was
// squash-merged into main as eb597d55. That commit was never an ancestor of main, so the tests that compare against it need its
// objects, and "no history rewrite" has to be proven along the REVIEWED lineage instead of plain ancestry:
//
//   phase2_source --ancestor--> reviewed_head (PR #247 head) ==identical tree== landed (squash commit) --ancestor--> HEAD
//
// Four separate facts are checked and reported separately; none implies another:
//   * availability   HIST.OBJECT_MISSING:<id>                   the commit object is not in this repository
//   * byte identity  HIST.TREE_MISMATCH:<id>, HIST.CONTENT_DIGEST_MISMATCH:<id>
//                    the tree id (SHA-1) AND an independent SHA-256 over every blob of the tree match the reviewed record, so an
//                    object that merely carries the expected id cannot satisfy the check
//   * ancestry       HIST.NOT_ANCESTOR:<a>-><b> (full history), HIST.ANCESTRY_UNPROVEN:<a>-><b> (shallow clone: cannot be decided)
//   * approval       EVIDENCE.LANDED_NOT_REVIEWED (record) / HIST.TREE_MISMATCH:landed (objects): the landed tree must be the reviewed
//                    PR head tree. That 509197b2 was the head the owner reviewed is a fact of the owner-reviewed evidence record
//                    (a protected file), not something git can prove offline.
// and, for the Phase 3 untracking, HIST.TRANSITION_* (exact count and SHA-256 of the deleted-path list, each deletion approved).
// Object redirection (replace refs, grafts, alternates) is refused outright (HIST.OBJECT_REDIRECTION:<kind>); commit-graph files are
// ignored, so ancestry is always computed from the commit objects themselves.
//
// verifyLineage / verifyTransition are OFFLINE: they only read git objects. prepareHistoricalEvidence is the explicit trusted
// preparation (ci/fetch-pinned-provenance.mjs): it fetches exactly the recorded commit ids from the fixed repository URL below —
// never from the checkout's remotes or any configurable source — refuses a URL rewrite that would apply to it, then verifies everything.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gitExecutable } from '../bypass-pins.mjs'

export const EVIDENCE_FILE = 'docs/developer-harness-v2/historical-provenance.json'
/** The ONLY evidence source. Public, fixed, reviewed in code; not read from git config, the environment or the evidence file. */
export const FETCH_URL = 'https://github.com/henilllpatelll/PatelRep.git'
const KIND = 'developer-harness-v2/historical-provenance'
const SHA1 = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
const IDS = ['phase2_source', 'reviewed_head', 'landed']
const FETCH_ORDER = ['reviewed_head', 'phase2_source', 'landed']
const MAX_DEPTH = 64
const MAX_DEEPEN_LIMIT = 8192

// ── Hardened git (same rules as bypass-pins.mjs): absolute executable, no inherited GIT_* environment, no replace objects, no grafts,
// no commit-graph, no hooks. `isolated` (the fetch) additionally ignores the system and global configuration.
// No automatic repository maintenance either (gc.auto=0, maintenance.auto=false, as scripts/developer-harness-v3/authority/trusted-git.mjs):
// since git 2.47 a fetch or commit starts `git maintenance run --auto --detach` in the BACKGROUND, and in a small clone that has just
// received a second pack it runs `git repack -d`, deleting packs while the next fetch or object read of this module is using them
// ("fatal: bad object" / "remote did not send all necessary objects"). That made the required evidence fail intermittently in CI.
let PRIVATE_DIR = null
/** A fresh private directory (mkdtemp: unpredictable, created by this process), holding an empty global config; grafts never exist there. */
function privateDir() {
  if (!PRIVATE_DIR) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dhv2-hist-')); writeFileSync(path.join(dir, 'empty.gitconfig'), '')
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
    PRIVATE_DIR = dir
  }
  return PRIVATE_DIR
}
function gitEnv(isolated) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k) && v !== undefined) env[k] = v
  return { ...env, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: path.join(privateDir(), 'no-grafts'), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    // isolated also ignores the system attributes file (carry-forward merges must see no attributes from anywhere).
    ...(isolated ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(privateDir(), 'empty.gitconfig'), GIT_ATTR_NOSYSTEM: '1' } : {}) }
}
export function git(root, args, { buffer = false, input, timeout = 120_000, isolated = false } = {}) {
  return spawnSync(gitExecutable(root), ['--no-replace-objects', '--literal-pathspecs', '-C', root, '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', '-c', 'core.commitGraph=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args],
    { cwd: root, env: gitEnv(isolated), encoding: buffer ? 'buffer' : 'utf8', input: input === undefined ? undefined : Buffer.from(input, 'utf8'), maxBuffer: 1 << 30, timeout, windowsHide: true })
}
/** Ways to make one object read as another or to borrow objects from elsewhere; any one of them present => refuse (fail closed). */
export function objectRedirection(root) {
  const p = []
  // The repository's own files (common dir), not `--git-path`, which would follow this module's GIT_GRAFT_FILE override.
  const common = git(root, ['rev-parse', '--git-common-dir'])
  for (const [kind, rel] of [['alternates', ['objects', 'info', 'alternates']], ['grafts', ['info', 'grafts']]]) {
    if (common.status !== 0 || existsSync(path.resolve(root, out(common), ...rel))) p.push(`HIST.OBJECT_REDIRECTION:${kind}`)
  }
  const refs = git(root, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/'])
  if (refs.status !== 0 || out(refs).length > 0) p.push('HIST.OBJECT_REDIRECTION:replace')
  return p
}
const out = (r) => String(r.stdout ?? '').trim()
export const hasCommit = (root, sha) => git(root, ['cat-file', '-e', `${sha}^{commit}`]).status === 0
export const isShallow = (root) => out(git(root, ['rev-parse', '--is-shallow-repository'])) === 'true'

// ── Evidence file ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === [...keys].sort().join()
/** Problems with the evidence document (exact shape, full lowercase ids, bounded depths); [] when valid. */
export function validateEvidence(doc) {
  const p = []
  if (!exactKeys(doc, ['$comment', 'kind', 'version', 'repository', 'commits', 'fetch_depth', 'max_deepen', 'transition'])) return ['EVIDENCE.KEYS']
  if (doc.kind !== KIND || doc.version !== 1 || doc.repository !== 'henilllpatelll/PatelRep' || typeof doc.$comment !== 'string') p.push('EVIDENCE.HEADER')
  if (!exactKeys(doc.commits, IDS)) return [...p, 'EVIDENCE.COMMITS']
  const c = doc.commits
  if (!exactKeys(c.phase2_source, ['sha', 'tree', 'tree_sha256', 'role'])) p.push('EVIDENCE.COMMIT:phase2_source')
  if (!exactKeys(c.reviewed_head, ['sha', 'tree', 'tree_sha256', 'pull_request', 'role'])) p.push('EVIDENCE.COMMIT:reviewed_head')
  if (!exactKeys(c.landed, ['sha', 'tree', 'pull_request', 'role'])) p.push('EVIDENCE.COMMIT:landed')
  if (p.length) return p
  for (const id of IDS) {
    if (!SHA1.test(c[id].sha) || !SHA1.test(c[id].tree)) p.push(`EVIDENCE.ID:${id}`)
    if (typeof c[id].role !== 'string' || c[id].role.length < 10) p.push(`EVIDENCE.ROLE:${id}`)
  }
  for (const id of ['phase2_source', 'reviewed_head']) if (!SHA256.test(c[id].tree_sha256)) p.push(`EVIDENCE.DIGEST:${id}`)
  if (c.reviewed_head.pull_request !== 247 || c.landed.pull_request !== 247) p.push('EVIDENCE.PULL_REQUEST')
  if (new Set(IDS.map((id) => c[id].sha)).size !== 3) p.push('EVIDENCE.DUPLICATE_COMMIT')
  if (c.landed.tree !== c.reviewed_head.tree) p.push('EVIDENCE.LANDED_NOT_REVIEWED')
  if (!exactKeys(doc.fetch_depth, IDS) || IDS.some((id) => !Number.isInteger(doc.fetch_depth[id]) || doc.fetch_depth[id] < 1 || doc.fetch_depth[id] > MAX_DEPTH)) p.push('EVIDENCE.FETCH_DEPTH')
  if (!Number.isInteger(doc.max_deepen) || doc.max_deepen < 1 || doc.max_deepen > MAX_DEEPEN_LIMIT) p.push('EVIDENCE.MAX_DEEPEN')
  const t = doc.transition
  if (!exactKeys(t, ['from', 'to', 'deleted_count', 'deleted_paths_sha256']) || t.from !== 'phase2_source' || t.to !== 'landed' ||
    !Number.isInteger(t.deleted_count) || t.deleted_count < 1 || !SHA256.test(t.deleted_paths_sha256)) p.push('EVIDENCE.TRANSITION')
  return p
}
/** The repository's evidence document, validated; throws when it is missing or malformed (required evidence never degrades to optional). */
export function loadEvidence(root) {
  let doc
  try { doc = JSON.parse(readFileSync(path.join(root, ...EVIDENCE_FILE.split('/')), 'utf8')) } catch (e) { throw new Error(`${EVIDENCE_FILE} unreadable: ${e.code ?? e.name}`) }
  const p = validateEvidence(doc)
  if (p.length) throw new Error(`${EVIDENCE_FILE} invalid: ${p.join(', ')}`)
  return doc
}

// ── Offline verification ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** Raw contents of blobs by id (one `cat-file --batch` per chunk). Throws if any object is missing or not a blob. */
export function readBlobs(root, oids) {
  const res = new Map()
  const list = [...new Set(oids)]
  for (let i = 0; i < list.length; i += 256) {
    const chunk = list.slice(i, i + 256)
    const r = git(root, ['cat-file', '--batch'], { buffer: true, input: `${chunk.join('\n')}\n`, timeout: 300_000 })
    if (r.status !== 0) throw new Error('git cat-file --batch failed')
    const buf = r.stdout
    let pos = 0
    for (const oid of chunk) {
      const nl = buf.indexOf(10, pos)
      const [got, type, size] = buf.subarray(pos, nl).toString('latin1').split(' ')
      if (got !== oid || type !== 'blob' || !/^\d+$/.test(size ?? '')) throw new Error(`object ${oid.slice(0, 12)} is missing or not a blob`)
      const n = Number(size)
      res.set(oid, buf.subarray(nl + 1, nl + 1 + n))
      pos = nl + 1 + n + 1
    }
  }
  return res
}
/** Entries of a tree, recursively, from git objects: [{ mode, type, oid, path }] in git order. */
export function lsTree(root, treeish) {
  const r = git(root, ['ls-tree', '-r', '-z', '--full-tree', treeish])
  if (r.status !== 0) throw new Error(`git ls-tree ${String(treeish).slice(0, 12)} failed`)
  return r.stdout.split('\0').filter(Boolean).map((l) => { const tab = l.indexOf('\t'); const [mode, type, oid] = l.slice(0, tab).split(' '); return { mode, type, oid, path: l.slice(tab + 1) } })
}
/** SHA-256 over tree entries and the given raw blob bytes: `mode type path NUL sha256(raw blob bytes)` (submodules carry their commit id). */
function digestEntries(entries, blobs) {
  const h = createHash('sha256')
  for (const e of entries) {
    const v = e.type === 'blob' ? createHash('sha256').update(blobs.get(e.oid)).digest('hex') : e.oid
    h.update(`${e.mode} ${e.type} ${e.path}\0${v}\n`)
  }
  return h.digest('hex')
}
/** SHA-256 over every entry of a tree: `mode type path NUL sha256(raw blob bytes)` (submodule entries carry their commit id). */
export function treeContentDigest(root, treeish) {
  const entries = lsTree(root, treeish)
  return digestEntries(entries, readBlobs(root, entries.filter((e) => e.type === 'blob').map((e) => e.oid)))
}
/**
 * Verified historical file contents (DH-03 follow-up D2). For a recorded commit with a content digest (phase2_source, reviewed_head):
 * no object redirection, the commit present with its recorded tree id, and the SHA-256 tree digest recomputed from EXACTLY the bytes
 * returned equal to the recorded tree_sha256. Returns Map(path -> raw Buffer) of that tree's blobs: literal historical byte identity,
 * with no second read that could differ from what was verified. A path absent from the map is absent from the verified tree.
 * Throws an Error whose message lists HIST codes when anything does not hold (missing evidence fails; it never degrades to a skip).
 */
export function verifiedTreeContents(root, doc, id) {
  const v = validateEvidence(doc)
  if (v.length) throw new Error(v.join(', '))
  if (id !== 'phase2_source' && id !== 'reviewed_head') throw new Error(`HIST.NO_CONTENT_DIGEST:${id}`)
  const c = doc.commits[id]
  const redirection = objectRedirection(root)
  if (redirection.length) throw new Error(redirection.join(', '))
  if (!hasCommit(root, c.sha)) throw new Error(`HIST.OBJECT_MISSING:${id} (run node scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs first)`)
  if (out(git(root, ['rev-parse', '--verify', `${c.sha}^{tree}`])) !== c.tree) throw new Error(`HIST.TREE_MISMATCH:${id}`)
  let entries; let blobs
  try { entries = lsTree(root, c.sha); blobs = readBlobs(root, entries.filter((e) => e.type === 'blob').map((e) => e.oid)) } catch { throw new Error(`HIST.CONTENT_DIGEST_MISMATCH:${id}`) }
  if (digestEntries(entries, blobs) !== c.tree_sha256) throw new Error(`HIST.CONTENT_DIGEST_MISMATCH:${id}`)
  return new Map(entries.filter((e) => e.type === 'blob').map((e) => [e.path, blobs.get(e.oid)]))
}
function ancestry(root, a, b, label, shallow) {
  const r = git(root, ['merge-base', '--is-ancestor', a, b])
  if (r.status === 0) return []
  if (r.status === 1) return [shallow ? `HIST.ANCESTRY_UNPROVEN:${label}` : `HIST.NOT_ANCESTOR:${label}`]
  return [`HIST.GIT_ERROR:${label}`]
}
/**
 * Offline check of the reviewed lineage. { problems } — empty means: every recorded commit is present with its recorded tree and
 * content digest, the landed tree is the reviewed tree, phase2_source -> reviewed_head and landed -> `head` are ancestries.
 */
export function verifyLineage(root, doc, { head = 'HEAD', digests = true } = {}) {
  const v = validateEvidence(doc)
  if (v.length) return { problems: v }
  const c = doc.commits
  const p = objectRedirection(root)
  if (p.length) return { problems: p }
  for (const id of IDS) if (!hasCommit(root, c[id].sha)) p.push(`HIST.OBJECT_MISSING:${id}`)
  if (p.length) return { problems: p }
  for (const id of IDS) if (out(git(root, ['rev-parse', '--verify', `${c[id].sha}^{tree}`])) !== c[id].tree) p.push(`HIST.TREE_MISMATCH:${id}`)
  if (p.length) return { problems: p }
  if (digests) {
    for (const id of ['phase2_source', 'reviewed_head']) {
      let d = null
      try { d = treeContentDigest(root, c[id].sha) } catch { /* unreadable content is a mismatch */ }
      if (d !== c[id].tree_sha256) p.push(`HIST.CONTENT_DIGEST_MISMATCH:${id}`)
    }
  }
  const shallow = isShallow(root)
  p.push(...ancestry(root, c.phase2_source.sha, c.reviewed_head.sha, 'phase2_source->reviewed_head', shallow))
  p.push(...ancestry(root, c.landed.sha, head, 'landed->HEAD', shallow))
  return { problems: p }
}
/**
 * The reviewed Phase 3 untracking: paths deleted between phase2_source and landed (tree to tree; the working tree and later commits
 * are not involved). `isApproved(path)` decides each deletion. { removed, problems }.
 */
export function verifyTransition(root, doc, isApproved) {
  const t = doc.transition
  const r = git(root, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '-z', '--diff-filter=D', doc.commits[t.from].sha, doc.commits[t.to].sha])
  if (r.status !== 0) return { removed: [], problems: ['HIST.TRANSITION_UNREADABLE'] }
  const removed = r.stdout.split('\0').filter(Boolean)
  const p = []
  if (removed.length !== t.deleted_count) p.push(`HIST.TRANSITION_COUNT:${removed.length}`)
  if (createHash('sha256').update(removed.map((x) => `${x}\0`).join('')).digest('hex') !== t.deleted_paths_sha256) p.push('HIST.TRANSITION_DIGEST')
  for (const x of removed) if (!isApproved(x)) p.push(`HIST.TRANSITION_UNAPPROVED:${x}`)
  return { removed, problems: p }
}

// ── Trusted preparation (network) ─────────────────────────────────────────────────────────────────────────────────────────────
/**
 * True when the effective configuration (url.<base>.insteadOf, any scope) would rewrite `url`, or when that cannot be decided.
 * `git ls-remote --get-url` applies git's own rewrite rules and prints the result without contacting any remote.
 */
export function redirected(root, url) {
  const r = git(root, ['ls-remote', '--get-url', url], { isolated: true })
  return r.status !== 0 || out(r) !== url
}
/**
 * Repository configuration that could steer the fetch other than by rewriting the URL: a remote named by a URL (its url/vcs/helper
 * settings apply to a fetch from that URL), a proxy, an askpass program or a credential helper. System and global configuration are
 * ignored for the fetch (isolated); everything else the fetch reads is checked here: the repository config, config.worktree and every
 * file they include (`--includes`), so a steering key cannot hide in an included file.
 */
export function steeringConfig(root) {
  const r = git(root, ['config', '--includes', '--name-only', '--get-regexp', '.'], { isolated: true })
  if (r.status === 1) return []
  if (r.status !== 0) return ['config unreadable']
  return out(r).split('\n').filter(Boolean).map((k) => k.toLowerCase())
    .filter((k) => /^remote\.[a-z][a-z0-9+.-]*:\/\//.test(k) || /^http\.(.*\.)?proxy$/.test(k) || k === 'core.askpass' || /^credential\./.test(k))
}
const fetchArgs = (source, sha, depth) => ['-c', 'protocol.allow=never', '-c', `protocol.${source.protocol}.allow=always`, '-c', 'credential.interactive=false', '-c', 'fetch.fsckObjects=true',
  'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', ...(depth ? [`--depth=${depth}`] : []), source.url, sha]
/**
 * Make the recorded commits and the landed -> HEAD history available, then verify (fail closed). The fixed https source is the only
 * one the CLI uses; `source` exists for disposable offline fixtures. In a full clone nothing is shallowed: an absent commit is
 * fetched with its history; in a shallow clone each commit is fetched to its recorded depth and HEAD is deepened up to max_deepen.
 * Returns { ok, problems, fetched }. Never prints or returns file contents.
 */
export function prepareHistoricalEvidence(root, doc, { source = { url: FETCH_URL, protocol: 'https' }, isApproved, head = 'HEAD' } = {}) {
  const v = validateEvidence(doc)
  if (v.length) return { ok: false, problems: v, fetched: [] }
  if (!source || typeof source.url !== 'string' || !/^(https|file)$/.test(source.protocol ?? '') || source.url.startsWith('-')) return { ok: false, problems: ['HIST.SOURCE_INVALID'], fetched: [] }
  if (source.protocol === 'https' && source.url !== FETCH_URL) return { ok: false, problems: ['HIST.SOURCE_NOT_FIXED'], fetched: [] }
  if (steeringConfig(root).length) return { ok: false, problems: ['HIST.FETCH_STEERING_CONFIG'], fetched: [] }
  if (redirected(root, source.url)) return { ok: false, problems: ['HIST.FETCH_REDIRECT_CONFIG'], fetched: [] }
  const redirection = objectRedirection(root)
  if (redirection.length) return { ok: false, problems: redirection, fetched: [] }
  const fetched = []
  const problems = []
  const shallow = isShallow(root)
  for (const id of FETCH_ORDER) {
    const { sha } = doc.commits[id]
    if (hasCommit(root, sha)) continue
    const r = git(root, fetchArgs(source, sha, shallow ? doc.fetch_depth[id] : 0), { timeout: 240_000, isolated: true })
    if (r.status !== 0 || !hasCommit(root, sha)) problems.push(`HIST.FETCH_FAILED:${id}`)
    else fetched.push(id)
  }
  if (problems.length) return { ok: false, problems, fetched }
  if (shallow && git(root, ['merge-base', '--is-ancestor', doc.commits.landed.sha, head]).status !== 0) {
    const tip = out(git(root, ['rev-parse', '--verify', `${head}^{commit}`]))
    for (let depth = Math.min(64, doc.max_deepen); ; depth = Math.min(depth * 4, doc.max_deepen)) {
      if (!SHA1.test(tip) || git(root, fetchArgs(source, tip, depth), { timeout: 240_000, isolated: true }).status !== 0) { problems.push('HIST.DEEPEN_FAILED'); break }
      fetched.push(`HEAD~${depth}`)
      if (git(root, ['merge-base', '--is-ancestor', doc.commits.landed.sha, head]).status === 0 || depth >= doc.max_deepen) break
    }
  }
  problems.push(...verifyLineage(root, doc, { head }).problems)
  if (typeof isApproved === 'function') problems.push(...verifyTransition(root, doc, isApproved).problems.map((x) => (x.startsWith('HIST.TRANSITION_UNAPPROVED:') ? 'HIST.TRANSITION_UNAPPROVED' : x)))
  else problems.push('HIST.TRANSITION_NOT_CHECKED')
  return { ok: problems.length === 0, problems: [...new Set(problems)], fetched }
}
