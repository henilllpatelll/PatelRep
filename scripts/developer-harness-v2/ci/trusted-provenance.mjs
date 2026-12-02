#!/usr/bin/env node
// Developer Harness V2 — DH-03 (Phase C follow-up, D1): trusted provenance verification of the exact Staging Candidate.
//
//   node scripts/developer-harness-v2/ci/trusted-provenance.mjs --candidate <40-hex sha> --pull-request <n> --trusted-sha <40-hex sha>
//
// Runs ONLY from trusted main's checkout (Staging Candidate job `trusted-provenance`, working directory .trusted-control-plane). The
// candidate is never checked out: this module creates a fresh bare repository in a private temp directory, fetches exactly the candidate
// commit by id from the fixed public repository URL (historical-provenance FETCH_URL; system/global git config ignored, https only,
// fsckObjects) and reads it as git objects. No candidate file, hook, script, test, pin or dependency is executed or trusted.
//
// Checks (all must hold; each failure has its own code; nothing is skipped):
//   1. trusted base: the trusted checkout is the workflow commit, clean, and its own enforcement set equals main's reviewed PINS;
//      main's authorization register and historical evidence record are valid.        PROV.TRUSTED_* / PROV.AUTHORIZATION_REGISTER_INVALID
//   2. protected enforcement integrity: the candidate's enforcement set (main's definition, computed from the candidate's objects), its
//      ROOT_FILES and every .gitattributes that could apply to them (repository root and each ancestor directory: attributes such as
//      working-tree-encoding change the bytes a checkout writes) equal main's PINS and main's copies. A path that differs from a member
//      only by case or by ignorable code points (it would replace the member on a case-insensitive checkout) is unverifiable. Any
//      difference is a protected change; it passes only when trusted MAIN's register (docs/developer-harness-v2/protected-transitions.json)
//      holds an entry for this pull request, valid on the run's date, whose change list equals the observed differences exactly, AND
//      the candidate is the content-bound carry-forward of that entry's originally reviewed commit X (ci/carry-forward.mjs): trusted main
//      and X are ancestors of the candidate and its complete tree equals the clean merge of X with trusted main. The candidate must carry
//      trusted main's register unchanged, and the trusted commit must still be main's tip. The candidate's own register, pins, tests and
//      verifier are data and never approve anything.    PROV.UNAUTHORIZED_PROTECTED_CHANGE:<path> / PROV.CARRY_FORWARD_*:<reviewed commit>
//   3. the candidate's register (it becomes main's on merge): valid, and every entry it adds or changes names a pull request numbered
//      lower than the candidate's own (the publication job verifies through the GitHub API that each such pull request EXISTS, using
//      the `register_pull_requests` output); each added/changed/removed entry is reported.        PROV.CANDIDATE_REGISTER_* / PROV.REGISTER_*
//   4. required historical provenance: main's evidence record, verified against the candidate's history (objects, trees, SHA-256
//      content digests, reviewed lineage, landed -> candidate ancestry, Phase 3 transition).    HIST.*
// Output: one sanitized JSON evidence line on stdout (identifiers, codes, repository paths, digests; never file contents), a Markdown
// step summary when GITHUB_STEP_SUMMARY is set, and fixed-form outputs in GITHUB_OUTPUT when set (outputLines: the publication job
// revalidates an authorization from them before it publishes a successful Staging Gate). Exit 0 only on PASS.
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LIMITS, contentDigest } from '../bypass-digest.mjs'
import { APPROVED_UNTRACK, isMangledRootPath } from '../context/archive-artifacts.mjs'
import { DIRS, PINS, ROOT_FILES, digestSet, enforcementSet, readRegular, rootDigests } from '../context/enforcement-set.mjs'
import { CARRY_FORWARD_DEPTHS, proveCarryForward } from './carry-forward.mjs'
import { FETCH_URL, git, loadEvidence, prepareHistoricalEvidence, readBlobs } from './historical-provenance.mjs'

export const AUTHORIZATION_FILE = 'docs/developer-harness-v2/protected-transitions.json'
const REGISTER_KIND = 'developer-harness-v2/protected-transitions'
const REPORT_KIND = 'developer-harness-v2/trusted-provenance'
const SHA1 = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
/** Register bounds. Prune expired entries in a reviewed change before reaching MAX_TRANSITIONS: a full register fails every candidate. */
export const MAX_TRANSITIONS = 32
const MAX_CHANGES = 200
const MAX_WINDOW_DAYS = 31
/** A CHANGED module the import walk must read is bounded (pinned modules today: at most 48 KB, longest quote-free run 3,243 chars). */
export const WALK_LIMITS = Object.freeze({ bytes: 256 * 1024, run: 8192, total: 2 * 1024 * 1024 })
const REGULAR = new Set(['100644', '100755'])
const isApproved = (p) => isMangledRootPath(p) || APPROVED_UNTRACK.some((s) => (s.endsWith('/') ? p.startsWith(s) : p === s))
/** Candidate-derived text is escaped before it reaches a log, summary or check: nothing outside this set survives (no workflow commands). */
export const safeText = (s) => String(s).slice(0, 300).replace(/[^A-Za-z0-9._@+/:,=() -]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

// ── Authorization register (main's copy authorizes; the candidate's copy is checked as the future main copy) ─────────────────────────
const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === [...keys].sort().join()
const validDay = (d) => { if (typeof d !== 'string' || !DAY.test(d)) return false; const t = Date.parse(`${d}T00:00:00Z`); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d }
const safeRel = (p) => typeof p === 'string' && p.length > 0 && p.length <= 300 && !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((x) => x === '' || x === '.' || x === '..') && !/[\0-\x1f]/.test(p)
const digestOrNull = (d) => d === null || (typeof d === 'string' && SHA256.test(d))
const ENTRY_KEYS = ['id', 'pull_request', 'head_sha', 'approved_by', 'approved_on', 'expires_on', 'reason', 'changes']
/** Problems with an authorization register document; [] when valid. Exact shapes, bounded sizes, no duplicates, short windows. */
export function validateAuthorizations(doc) {
  if (!exactKeys(doc, ['$comment', 'kind', 'version', 'transitions'])) return ['REGISTER.KEYS']
  const p = []
  if (doc.kind !== REGISTER_KIND || doc.version !== 1 || typeof doc.$comment !== 'string') p.push('REGISTER.HEADER')
  if (!Array.isArray(doc.transitions) || doc.transitions.length > MAX_TRANSITIONS) return [...p, 'REGISTER.TRANSITIONS']
  const ids = new Set()
  for (const [i, t] of doc.transitions.entries()) {
    if (!exactKeys(t, ENTRY_KEYS)) { p.push(`REGISTER.ENTRY_KEYS@${i}`); continue }
    if (typeof t.id !== 'string' || !/^PT-\d{4}$/.test(t.id) || ids.has(t.id)) p.push(`REGISTER.ID@${i}`)
    ids.add(t.id)
    if (!Number.isInteger(t.pull_request) || t.pull_request < 1 || t.pull_request > 9_999_999_999) p.push(`REGISTER.PULL_REQUEST@${i}`)
    if (typeof t.head_sha !== 'string' || !SHA1.test(t.head_sha)) p.push(`REGISTER.HEAD_SHA@${i}`)
    // approved_by is a label for the human reader; the authority is the human merge of the entry to main, not this field.
    if (typeof t.approved_by !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(t.approved_by)) p.push(`REGISTER.APPROVED_BY@${i}`)
    if (typeof t.reason !== 'string' || t.reason.trim().length < 10 || t.reason.length > 500) p.push(`REGISTER.REASON@${i}`)
    if (!validDay(t.approved_on) || !validDay(t.expires_on) || t.expires_on < t.approved_on ||
      (Date.parse(t.expires_on) - Date.parse(t.approved_on)) / 86_400_000 > MAX_WINDOW_DAYS) p.push(`REGISTER.WINDOW@${i}`)
    if (!Array.isArray(t.changes) || t.changes.length < 1 || t.changes.length > MAX_CHANGES) { p.push(`REGISTER.CHANGES@${i}`); continue }
    const paths = new Set()
    for (const c of t.changes) {
      if (!exactKeys(c, ['path', 'from', 'to']) || !safeRel(c.path) || !digestOrNull(c.from) || !digestOrNull(c.to) || c.from === c.to || paths.has(c.path)) { p.push(`REGISTER.CHANGE@${i}`); break }
      paths.add(c.path)
    }
  }
  return p
}
const parseRegister = (buf) => { let doc; try { doc = JSON.parse(buf.toString('utf8')) } catch { return { doc: null, problems: ['REGISTER.JSON'] } } return { doc, problems: validateAuthorizations(doc) } }
/** Trusted main's register, validated; throws when missing or malformed (fail closed). */
export function loadAuthorizations(root) {
  let buf
  try { buf = readRegular(root, AUTHORIZATION_FILE) } catch (e) { throw new Error(`${AUTHORIZATION_FILE} unreadable: ${e.code ?? e.name}`) }
  const { doc, problems } = parseRegister(buf)
  if (problems.length) throw new Error(`${AUTHORIZATION_FILE} invalid: ${problems.join(', ')}`)
  return doc
}
/**
 * What a candidate's register (its future main copy) changes relative to main's: [{ id, change: added|changed|removed, pull_request }]
 * plus problems: an entry added or changed for a pull request that does not exist yet (number not lower than the candidate's own) would
 * pre-authorize a future PR, so it is refused. Every change is reported, so an authorization is never merged unnoticed.
 */
export function registerChanges(mainDoc, candidateDoc, { pullRequest }) {
  const byId = (d) => new Map(d.transitions.map((t) => [t.id, t]))
  const before = byId(mainDoc); const after = byId(candidateDoc)
  const changes = []; const problems = []
  for (const [id, t] of after) {
    const old = before.get(id)
    if (old && JSON.stringify(old) === JSON.stringify(t)) continue
    changes.push({ id, change: old ? 'changed' : 'added', pull_request: t.pull_request })
    if (t.pull_request >= pullRequest) problems.push(`PROV.REGISTER_ENTRY_FOR_FUTURE_PR:${id}`)
  }
  for (const [id, t] of before) if (!after.has(id)) changes.push({ id, change: 'removed', pull_request: t.pull_request })
  return { changes: changes.sort((a, b) => (a.id < b.id ? -1 : 1)), problems }
}

// ── Protected changes and their authorization ─────────────────────────────────────────────────────────────────────────────────────
/** Differences between the expected (trusted) and actual (candidate) digests: [{ path, from, to }] sorted by path; null = absent. */
export function protectedChanges(expected, actual) {
  return [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()
    .filter((k) => (expected[k] ?? null) !== (actual[k] ?? null)).map((k) => ({ path: k, from: expected[k] ?? null, to: actual[k] ?? null }))
}
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
const canon = (changes) => JSON.stringify([...changes].sort(byPath).map((c) => [c.path, c.from, c.to]))
/**
 * SHA-256 of an entry's canonical form (fixed key order, changes sorted by path). The publication job recomputes it from trusted main's
 * register through the GitHub API (staging-candidate.yml finalize-staging-gate, same expression), so the published verdict is bound to
 * the exact entry — PR, reviewed commit, window and content transition — that the verifier used.
 */
export const entryDigest = (t) => createHash('sha256').update(JSON.stringify({ id: t.id, pull_request: t.pull_request, head_sha: t.head_sha, approved_by: t.approved_by,
  approved_on: t.approved_on, expires_on: t.expires_on, reason: t.reason, changes: [...t.changes].sort(byPath).map((c) => ({ path: c.path, from: c.from, to: c.to })) })).digest('hex')
/**
 * { ok, authorization, entry?, carryForward?, problems }. No change: ok, authorization 'none'. Otherwise the register must hold entries for
 * exactly this pull request, valid on `today` (UTC date), whose change list equals the observed changes exactly (no subset, superset or
 * other digest), AND `prove(reviewedHeads)` must show that the candidate is the content-bound carry-forward of one entry's reviewed
 * commit (ci/carry-forward.mjs). Another pull request, an expired or not-yet-valid entry, another change list, or a failed proof never
 * authorizes; without a `prove` function nothing is authorized.
 */
export function authorize(changes, register, { pullRequest, today, prove }) {
  if (changes.length === 0) return { ok: true, authorization: 'none', problems: [] }
  const want = canon(changes)
  const hints = []; const matching = []
  for (const t of register.transitions) {
    if (t.pull_request !== pullRequest) continue
    if (!(t.approved_on <= today && today <= t.expires_on)) { hints.push(`PROV.AUTHORIZATION_NOT_VALID_TODAY:${t.id}`); continue }
    if (canon(t.changes) !== want) { hints.push(`PROV.AUTHORIZATION_MISMATCH:${t.id}`); continue }
    matching.push(t)
  }
  const refused = (more) => ({ ok: false, authorization: null, problems: [...changes.map((c) => `PROV.UNAUTHORIZED_PROTECTED_CHANGE:${c.path}`), ...hints, ...more] })
  if (matching.length === 0) return refused([])
  if (typeof prove !== 'function') return refused(['PROV.CARRY_FORWARD_NOT_RUN'])
  const proof = prove([...new Set(matching.map((t) => t.head_sha))])
  if (!proof.ok) return refused(proof.problems)
  const entry = matching.find((t) => t.head_sha === proof.reviewed)
  return { ok: true, authorization: entry.id, entry, carryForward: { reviewed: proof.reviewed, merge_base: proof.merge_base, tree: proof.tree }, problems: [] }
}

// ── Candidate as git objects ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** path -> { mode, type, oid, size } for every entry (trees included; size null for non-blobs) of a commit. */
export function commitEntries(repo, sha) {
  const r = git(repo, ['ls-tree', '-r', '-t', '-l', '-z', '--full-tree', sha])
  if (r.status !== 0) throw new Error('candidate tree unreadable')
  const m = new Map()
  for (const l of r.stdout.split('\0').filter(Boolean)) {
    const tab = l.indexOf('\t'); const [mode, type, oid, size] = l.slice(0, tab).trim().split(/ +/)
    m.set(l.slice(tab + 1), { mode, type, oid, size: /^\d+$/.test(size ?? '') ? Number(size) : null })
  }
  return m
}
/** Where enforcement-set members can live (prefetched in one batch read; anything else reached by an import is read on demand). */
const PREFETCH = ['AGENTS.md', '.claude/', '.wolf/hooks/', 'docs/developer-harness-v2/', 'graphify-out/auto_update.py', 'scripts/developer-harness-v2/', 'scripts/developer-harness-v2-ci-workflow.test.mjs']
const ancestors = (rel) => { const parts = rel.split('/'); return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/')) }
/** Every .gitattributes that can apply to the given paths: the repository root's and each ancestor directory's. */
export const attributePaths = (rels) => [...new Set(['.gitattributes', ...rels.flatMap((r) => ancestors(r).map((d) => `${d}/.gitattributes`))])].sort()
/** Case- and ignorable-code-point-folded path (NTFS/APFS/HFS+ would treat both spellings as one file). */
/** Case- and ignorable-code-point-folded path (NTFS/APFS/HFS+ would treat both spellings as one file; ſ and ı fold through upper case). */
const fold = (p) => p.normalize('NFC').toUpperCase().toLowerCase().replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff]/g, '')
/** A Windows 8.3 short-name alias (CLAUDE~1, develo~1.mjs): on an NTFS volume with short names it can resolve to a long-named member path. */
const SHORT_NAME = /^[^.]{1,8}~[0-9]+(?:\.[^.]{0,3})?$/
const longestRun = (buf) => { let best = 0; let cur = 0; for (const b of buf) { if (b === 0x27 || b === 0x22 || b === 0x60 || b === 0x3b) cur = 0; else if (++cur > best) best = cur } return best }
/** True when a dynamic-import call opener (the keyword, optional whitespace, an opening parenthesis) is not closed within WALK_LIMITS.run characters (linear: one backward pass for the next closing parenthesis). */
const unclosedImportCall = (buf) => {
  // Decoded and matched exactly as the walk's scanner does (utf8; the same keyword-whitespace-parenthesis prefix with \s), so no
  // whitespace form the scanner accepts (form feed, NBSP, U+2028 ...) can slip past this guard.
  const text = buf.toString('utf8'); const next = new Int32Array(text.length + 1); next[text.length] = -1
  for (let i = text.length - 1; i >= 0; i--) next[i] = text.charCodeAt(i) === 0x29 ? i : next[i + 1]
  for (const m of text.matchAll(/\bimport\s*\(/g)) { const close = next[m.index + m[0].length]; if (close === -1 || close - m.index > WALK_LIMITS.run) return true }
  return false
}
/**
 * The candidate's protected digests (main's definition), from objects only: { set, roots, attributes(paths), collisions(paths) }.
 * A symbolic link, submodule or other non-regular entry at any member path, a member directory that is not a plain tree, a missing
 * member, an oversized file, an unfollowable import, a CHANGED file beyond WALK_LIMITS (bounded walk) or a Windows 8.3 short-name alias anywhere makes the set unverifiable
 * (throws). A missing ROOT_FILE or .gitattributes is reported as absent (null), not hidden. `expected` are main's digests.
 */
export function candidateEnforcement(repo, sha, expected = {}) {
  const entries = commitEntries(repo, sha)
  const regular = (e) => e && e.type === 'blob' && REGULAR.has(e.mode) && SHA1.test(e.oid) && Number.isInteger(e.size)
  const cache = new Map()
  let budget = LIMITS.totalBytes
  const want = [...entries].filter(([rel, e]) => PREFETCH.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p)) && regular(e) && e.size <= LIMITS.fileBytes && (budget -= e.size) >= 0)
  for (const [oid, buf] of readBlobs(repo, want.map(([, e]) => e.oid))) cache.set(oid, buf)
  let total = 0; let changedBytes = 0; const changedSeen = new Set()
  const blob = (rel) => {
    const e = entries.get(rel)
    if (!e) throw new Error(`${rel}: missing`)
    if (!regular(e)) throw new Error(`${rel}: not a regular file`)
    if (e.size > LIMITS.fileBytes || (total += e.size) > LIMITS.totalBytes) throw new Error(`${rel}: too large`)
    if (!cache.has(e.oid)) cache.set(e.oid, readBlobs(repo, [e.oid]).get(e.oid))
    const buf = cache.get(e.oid)
    if (buf.length !== e.size) throw new Error(`${rel}: size changed`)
    // A CHANGED file is bounded before the import walk or anything else scans it (any extension: a changed module can import a .json),
    // and changed files together are bounded too, so a candidate cannot stall the shared staging queue with scan-expensive input.
    if (contentDigest(buf) !== expected[rel] && !changedSeen.has(rel)) {
      changedSeen.add(rel)
      if (buf.length > WALK_LIMITS.bytes || (changedBytes += buf.length) > WALK_LIMITS.total || longestRun(buf) > WALK_LIMITS.run || unclosedImportCall(buf)) throw new Error(`${rel}: changed file beyond the walk limits`)
    }
    return buf
  }
  const list = (dir) => {
    const e = entries.get(dir)
    if (!e || e.type !== 'tree' || e.mode !== '040000') throw new Error(`${dir}: not a plain directory`)
    return [...entries.keys()].filter((k) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes('/')).map((k) => k.slice(dir.length + 1))
  }
  const optional = (rel) => (entries.has(rel) ? contentDigest(blob(rel)) : null)
  const set = enforcementSet({ read: blob, list })
  const roots = Object.fromEntries(ROOT_FILES.map((rel) => [rel, optional(rel)]))
  const attributes = (rels) => Object.fromEntries(rels.map((rel) => [rel, optional(rel)]))
  /** Throws when an entry (or one of its ancestor directories) folds to a protected path or directory without being byte-equal to it. */
  const collisions = (rels) => {
    const prot = new Map()
    for (const r of [...rels, ...DIRS.map((d) => d.dir), ...rels.flatMap(ancestors)]) prot.set(fold(r), r)
    for (const k of entries.keys()) {
      if (k.split('/').some((c) => SHORT_NAME.test(c))) throw new Error(`${k}: a Windows 8.3 short-name alias could replace a member on checkout`)
      for (const p of [k, ...ancestors(k)]) { const hit = prot.get(fold(p)); if (hit !== undefined && hit !== p) throw new Error(`${p}: collides with ${hit} on a case-insensitive checkout`) }
    }
  }
  const registerBlob = () => (entries.has(AUTHORIZATION_FILE) ? blob(AUTHORIZATION_FILE) : null)
  return { set, roots, attributes, collisions, registerBlob }
}
/** The candidate's register bytes (null when absent; throws for a non-regular or oversized entry), independent of the set check. */
export function candidateRegister(repo, sha) {
  const e = commitEntries(repo, sha).get(AUTHORIZATION_FILE)
  if (!e) return null
  if (e.type !== 'blob' || !REGULAR.has(e.mode) || !Number.isInteger(e.size) || e.size > LIMITS.fileBytes) throw new Error(`${AUTHORIZATION_FILE}: not a regular file`)
  return readBlobs(repo, [e.oid]).get(e.oid)
}
const sourceProblem = (source) => (!source || typeof source.url !== 'string' || !/^(https|file)$/.test(source.protocol ?? '') || source.url.startsWith('-') ? 'HIST.SOURCE_INVALID'
  : source.protocol === 'https' && source.url !== FETCH_URL ? 'HIST.SOURCE_NOT_FIXED' : null)
const fetchConfig = (source) => ['-c', 'protocol.allow=never', '-c', `protocol.${source.protocol}.allow=always`, '-c', 'credential.interactive=false']
/** A fresh bare repository at `repo` holding exactly the candidate commit (depth 1), fetched by id from the fixed source. */
export function fetchCandidate(repo, sha, source) {
  const bad = sourceProblem(source)
  if (bad) return [bad]
  if (git(repo, ['init', '-q', '--bare', '--template='], { isolated: true }).status !== 0) return ['PROV.CANDIDATE_REPOSITORY_INIT_FAILED']
  const f = git(repo, [...fetchConfig(source), '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--depth=1', source.url, sha], { timeout: 240_000, isolated: true })
  if (f.status !== 0) return ['PROV.CANDIDATE_FETCH_FAILED']
  if (String(git(repo, ['rev-parse', '--verify', `${sha}^{commit}`]).stdout).trim() !== sha) return ['PROV.CANDIDATE_NOT_BOUND']
  return []
}
/**
 * A fresh private bare repository at `repo` for the carry-forward proof: { problems, fetchAt(depth) } where fetchAt fetches exactly the
 * given commits by id from the fixed source with that --depth (same hardening as fetchCandidate; returns problems).
 */
export function carryForwardRepository(repo, source, shas) {
  const bad = sourceProblem(source)
  if (bad) return { problems: [bad] }
  if (!shas.every((s) => SHA1.test(String(s)))) return { problems: ['PROV.CARRY_FORWARD_INPUT_INVALID'] }
  if (git(repo, ['init', '-q', '--bare', '--template='], { isolated: true }).status !== 0) return { problems: ['PROV.CARRY_FORWARD_REPOSITORY_INIT_FAILED'] }
  const fetchAt = (depth) => (Number.isInteger(depth) && depth > 0 && git(repo, [...fetchConfig(source), '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules',
    '--no-write-fetch-head', `--depth=${depth}`, source.url, ...shas], { timeout: 240_000, isolated: true }).status === 0 ? [] : ['PROV.CARRY_FORWARD_FETCH_FAILED'])
  return { problems: [], fetchAt }
}
/** main's current tip at the fixed source (no remote configuration involved), or null when it cannot be determined. */
export function sourceMainTip(repo, source) {
  if (sourceProblem(source)) return null
  const r = git(repo, [...fetchConfig(source), 'ls-remote', '--', source.url, 'refs/heads/main'], { timeout: 60_000, isolated: true })
  const m = /^([0-9a-f]{40})\trefs\/heads\/main$/m.exec(String(r.stdout))
  return r.status === 0 && m ? m[1] : null
}

// ── Trusted base ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** .gitattributes digests under the trusted root (absent -> null; anything but a regular, in-place file throws). */
const trustedOptional = (root, rel) => { try { lstatSync(path.join(root, ...rel.split('/'))) } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e } return contentDigest(readRegular(root, rel)) }
/** Trusted main's own state: { problems, expected, register, evidence }. With `trustedSha`, the checkout must be that commit, clean. */
export function trustedBase(root, { trustedSha } = {}) {
  const problems = []
  if (trustedSha !== undefined) {
    if (!SHA1.test(String(trustedSha)) || String(git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout).trim() !== trustedSha) problems.push('PROV.TRUSTED_TREE_NOT_WORKFLOW_COMMIT')
    const st = git(root, ['status', '--porcelain', '--untracked-files=no'])
    if (st.status !== 0 || String(st.stdout).trim() !== '') problems.push('PROV.TRUSTED_TREE_MODIFIED')
  }
  let expected = null
  try {
    const set = digestSet(root)
    for (const c of protectedChanges(PINS, set)) problems.push(`PROV.TRUSTED_PINS_INCONSISTENT:${c.path}`)
    expected = { ...PINS, ...rootDigests(root) }
  } catch { problems.push('PROV.TRUSTED_SET_UNVERIFIABLE') }
  let register = null
  try { register = loadAuthorizations(root) } catch { problems.push('PROV.AUTHORIZATION_REGISTER_INVALID') }
  let evidence = null
  try { evidence = loadEvidence(root) } catch { problems.push('PROV.EVIDENCE_INVALID') }
  return { problems, expected, register, evidence }
}

// ── Verification ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export const utcToday = () => new Date().toISOString().slice(0, 10)
/**
 * Verify one candidate (fail closed). The CLI passes only trustedRoot, candidateSha, pullRequest, trustedSha and today; `source`,
 * `evidence`, `mainTip`, `trustedCommit` (the trusted main commit when the fixture's trusted root is not a git checkout) and
 * `carryForwardDepths` exist for disposable offline fixtures and are never set by the CLI. Returns the sanitized evidence report.
 */
export function verifyCandidate({ trustedRoot, candidateSha, pullRequest, trustedSha, today = utcToday(), source = { url: FETCH_URL, protocol: 'https' }, evidence: evidenceOverride, mainTip,
  trustedCommit, carryForwardDepths = CARRY_FORWARD_DEPTHS }) {
  const report = { kind: REPORT_KIND, version: 1, result: 'FAIL', candidate: SHA1.test(String(candidateSha)) ? candidateSha : null, pull_request: Number.isInteger(pullRequest) ? pullRequest : null,
    trusted_commit: trustedSha ?? null, checked_on: today, problems: [],
    protected: { status: 'NOT_RUN', changes: [], authorization: null, entry: null, carry_forward: null, problems: [] }, register: { status: 'NOT_RUN', parsed: false, changes: [], problems: [] },
    historical: { status: 'NOT_RUN', fetched: [], problems: [] } }
  if (!report.candidate || !report.pull_request || report.pull_request < 1 || !validDay(today)) { report.problems.push('PROV.INPUT_INVALID'); return report }
  const base = trustedBase(trustedRoot, trustedSha === undefined ? {} : { trustedSha })
  if (base.problems.length) { report.problems.push(...base.problems); return report }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dhv2-prov-'))
  try {
    const fetched = fetchCandidate(dir, candidateSha, source)
    if (fetched.length) { report.problems.push(...fetched); return report }
    let c = null
    try {
      c = candidateEnforcement(dir, candidateSha, base.expected)
      const members = [...new Set([...Object.keys(base.expected), ...Object.keys(c.set), ...ROOT_FILES])]
      const attrs = attributePaths(members)
      c.collisions([...members, ...attrs])
      const expectedAll = { ...base.expected, ...Object.fromEntries(attrs.map((a) => [a, trustedOptional(trustedRoot, a)])) }
      report.protected.changes = protectedChanges(expectedAll, { ...c.set, ...c.roots, ...c.attributes(attrs) })
      // Content-bound carry-forward (only when a register entry matches this PR, window and change list): the candidate must carry
      // trusted main's register unchanged, then its complete tree must be the clean merge of the reviewed commit with trusted main.
      const trustedId = trustedSha ?? trustedCommit
      const prove = (heads) => {
        if (!SHA1.test(String(trustedId))) return { ok: false, problems: ['PROV.CARRY_FORWARD_NO_TRUSTED_COMMIT'] }
        const own = c.registerBlob()
        if (own === null || contentDigest(own) !== contentDigest(readRegular(trustedRoot, AUTHORIZATION_FILE))) return { ok: false, problems: ['PROV.AUTHORIZED_CANDIDATE_REGISTER_NOT_INHERITED'] }
        const cf = mkdtempSync(path.join(os.tmpdir(), 'dhv2-cf-'))
        try {
          const r = carryForwardRepository(cf, source, [candidateSha, trustedId])
          return r.problems.length ? { ok: false, problems: r.problems } : proveCarryForward(cf, { candidate: candidateSha, trusted: trustedId, reviewed: heads }, r.fetchAt, carryForwardDepths)
        } finally { rmSync(cf, { recursive: true, force: true }) }
      }
      const auth = authorize(report.protected.changes, base.register, { pullRequest, today, prove })
      report.protected.authorization = auth.authorization
      report.protected.problems = auth.problems
      if (auth.ok && auth.entry) {
        const e = auth.entry
        report.protected.entry = { id: e.id, head_sha: e.head_sha, approved_on: e.approved_on, expires_on: e.expires_on, digest: entryDigest(e) }
        report.protected.carry_forward = auth.carryForward
      }
      // A run that relies on an authorization uses main's register as of the trusted commit: it must still be main's tip, so a
      // revoked entry cannot be used through an older or re-run workflow run (re-dispatch after main moves).
      if (auth.ok && auth.authorization !== 'none' && trustedSha !== undefined) {
        const tip = (mainTip ?? (() => sourceMainTip(dir, source)))()
        if (tip !== trustedSha) report.protected.problems.push('PROV.AUTHORIZATION_REGISTER_STALE')
      }
    } catch (e) { report.protected.problems = [`PROV.CANDIDATE_SET_UNVERIFIABLE:${String(e.message).slice(0, 200)}`] }
    report.protected.status = report.protected.problems.length ? 'FAIL' : 'PASS'
    try {
      const buf = c ? c.registerBlob() : candidateRegister(dir, candidateSha)
      if (buf === null) report.register.problems.push('PROV.CANDIDATE_REGISTER_MISSING')
      else {
        const parsed = parseRegister(buf)
        if (parsed.problems.length) report.register.problems.push('PROV.CANDIDATE_REGISTER_INVALID')
        else { const r = registerChanges(base.register, parsed.doc, { pullRequest }); report.register.changes = r.changes; report.register.parsed = true; report.register.problems.push(...r.problems) }
      }
    } catch (e) { report.register.problems.push(`PROV.CANDIDATE_REGISTER_UNREADABLE:${String(e.message).slice(0, 200)}`) }
    report.register.status = report.register.problems.length ? 'FAIL' : 'PASS'
    const h = prepareHistoricalEvidence(dir, evidenceOverride ?? base.evidence, { source, isApproved, head: candidateSha })
    report.historical = { status: h.ok ? 'PASS' : 'FAIL', fetched: h.fetched, problems: h.problems }
    report.problems.push(...report.protected.problems, ...report.register.problems, ...report.historical.problems)
  } finally { rmSync(dir, { recursive: true, force: true }) }
  if (report.problems.length === 0 && [report.protected, report.register, report.historical].every((x) => x.status === 'PASS')) report.result = 'PASS'
  return report
}

/** Deep copy of a report with every string escaped by safeText (paths and codes may carry candidate-chosen names). */
export const sanitize = (v) => (typeof v === 'string' ? safeText(v) : Array.isArray(v) ? v.map(sanitize) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sanitize(x)])) : v)
const SIGN = { added: '+', changed: '~', removed: '-' }
/** `none` or `PT-0001+,PT-0002~,PT-0003-` (ids are validated register ids, so this form is exact). */
export const registerSummary = (r) => (r.register.changes.length ? r.register.changes.map((c) => `${c.id}${SIGN[c.change]}`).join(',') : 'none')
export function renderMarkdown(r) {
  const s = sanitize(r)
  const icon = (x) => (x === 'PASS' ? '✅' : '❌')
  const lines = [`## Trusted provenance: ${icon(s.result)} ${s.result}`, '', `Candidate \`${s.candidate}\` (PR #${s.pull_request}) · trusted main \`${s.trusted_commit}\` · ${s.checked_on}`, '',
    '| Check | Result |', '| --- | --- |', `| Protected enforcement integrity | ${icon(s.protected.status)} ${s.protected.status} (changes: ${s.protected.changes.length}, authorization: ${s.protected.authorization ?? 'none valid'}) |`,
    `| Authorization register (future main copy) | ${icon(s.register.status)} ${s.register.status} (changes: ${s.register.parsed === true ? registerSummary(s) : 'unknown'}) |`,
    `| Required historical provenance | ${icon(s.historical.status)} ${s.historical.status} |`, '']
  for (const c of s.protected.changes) lines.push(`- protected change \`${c.path}\`: ${c.from ?? 'absent'} -> ${c.to ?? 'absent'}`)
  if (s.protected.entry && s.protected.carry_forward) lines.push(`- authorization ${s.protected.entry.id} (valid ${s.protected.entry.approved_on}..${s.protected.entry.expires_on}): reviewed commit \`${s.protected.carry_forward.reviewed}\` merged with trusted main over base \`${s.protected.carry_forward.merge_base}\`; candidate tree \`${s.protected.carry_forward.tree}\` is exactly that merge`)
  for (const c of s.register.changes) lines.push(`- authorization register: this PR ${c.change} ${c.id} (for PR #${c.pull_request})`)
  for (const p of s.problems) lines.push(`- problem: \`${p}\``)
  return `${lines.join('\n')}\n`
}
/**
 * Workflow outputs: only fixed-form values. The publication job (finalize-staging-gate) checks every one of them and, when an
 * authorization was used, revalidates it against trusted main through the GitHub API before it publishes a successful gate.
 */
export function outputLines(r) {
  const pass = r.result === 'PASS'
  const e = pass ? r.protected.entry : null
  const prs = r.register.parsed === true ? [...new Set(r.register.changes.filter((c) => c.change !== 'removed').map((c) => c.pull_request))].sort((a, b) => a - b) : null
  return [`result=${r.result}`, `authorization=${pass ? r.protected.authorization : 'invalid'}`, `register_changes=${r.register.parsed === true ? registerSummary(r) : 'unknown'}`,
    `register_pull_requests=${prs === null ? 'unknown' : prs.length ? prs.join(',') : 'none'}`, `authorized_head=${e ? e.head_sha : 'none'}`,
    `authorization_window=${e ? `${e.approved_on}..${e.expires_on}` : 'none'}`, `authorization_digest=${e ? e.digest : 'none'}`, `candidate=${r.candidate ?? 'invalid'}`,
    `candidate_pr=${r.pull_request ?? 'invalid'}`, `trusted_commit=${SHA1.test(String(r.trusted_commit)) ? r.trusted_commit : 'invalid'}`, ''].join('\n')
}

function main(argv, env) {
  const FLAGS = ['--candidate', '--pull-request', '--trusted-sha']
  const v = {}
  if (argv.length !== 6) return { code: 2, error: 'usage: --candidate <sha> --pull-request <n> --trusted-sha <sha>' }
  for (let i = 0; i < 6; i += 2) { if (!FLAGS.includes(argv[i]) || argv[i] in v) return { code: 2, error: `unexpected argument ${safeText(argv[i])}` }; v[argv[i]] = argv[i + 1] }
  if (!SHA1.test(v['--candidate']) || !SHA1.test(v['--trusted-sha']) || !/^[1-9][0-9]{0,9}$/.test(v['--pull-request'])) return { code: 2, error: 'invalid argument value' }
  const trustedRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const report = verifyCandidate({ trustedRoot, candidateSha: v['--candidate'], pullRequest: Number(v['--pull-request']), trustedSha: v['--trusted-sha'], today: utcToday() })
  process.stdout.write(`${JSON.stringify(sanitize(report))}\n`)
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, renderMarkdown(report))
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputLines(report))
  return { code: report.result === 'PASS' ? 0 : 1 }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = main(process.argv.slice(2), { GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY, GITHUB_OUTPUT: process.env.GITHUB_OUTPUT })
  if (r.error) process.stderr.write(`trusted-provenance: ${r.error}\n`)
  process.exitCode = r.code
}
