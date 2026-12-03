// Developer Harness V2 — DH-03 follow-up: shared OFFLINE fixtures for the trusted Staging Candidate provenance tests
// (trusted-provenance.test.mjs, carry-forward.test.mjs). Test support only: imported by tests, never by the verifier or the CLI.
// Every candidate is a disposable synthetic git repository in a temp directory, fetched over file:// (never the network, never this
// repository's remotes). The trusted base is a disposable copy of this tree's enforcement set (so registers can be written).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { contentDigest } from '../bypass-digest.mjs'
import { PINS, ROOT_FILES } from '../context/enforcement-set.mjs'
import { treeContentDigest } from './historical-provenance.mjs'
import { AUTHORIZATION_FILE, verifyCandidate } from './trusted-provenance.mjs'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..', '..')
export const sha256 = (s) => createHash('sha256').update(s).digest('hex')
export const G = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.symlinks=false']
export const run = (dir, ...a) => execFileSync('git', [...G, '-C', dir, ...a], { stdio: 'pipe', maxBuffer: 1 << 28 }).toString('utf8').trim()
export const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p))
export const TODAY = '2026-12-02'
export const PR = 4242
export const SET_FILES = [...Object.keys(PINS), ...ROOT_FILES]

/**
 * One synthetic repository: the reviewed lineage of the DH-03 evidence (base -> PR branch S -> T (approved Phase-3-like untracking of
 * .wolf/memory.md and .wolf/token-ledger.json) -> H; squash Q on main) and a valid candidate C on top of Q that carries an exact copy of
 * this tree's enforcement set and root files. Mutations are further commits on C.
 */
let FIX = null
export function fixture() {
  if (FIX) return FIX
  const dir = tmp('dhv2-tprov-src-')
  const w = (rel, data) => { mkdirSync(path.dirname(path.join(dir, ...rel.split('/'))), { recursive: true }); writeFileSync(path.join(dir, ...rel.split('/')), data) }
  run(dir, 'init', '-q'); run(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  for (const [rel, text] of [['a.txt', 'a\n'], ['.wolf/memory.md', 'm\n'], ['.wolf/token-ledger.json', '{}\n'], ['other.txt', 'o\n']]) w(rel, text)
  run(dir, 'add', '-A'); run(dir, 'commit', '-qm', 'base')
  run(dir, 'checkout', '-qb', 'pr')
  w('a.txt', 'a2\n'); run(dir, 'commit', '-qam', 'S'); const S = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'rm', '-q', '--cached', '.wolf/memory.md', '.wolf/token-ledger.json'); run(dir, 'commit', '-qm', 'T')
  w('other.txt', 'o2\n'); run(dir, 'commit', '-qam', 'H'); const H = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'checkout', '-qf', 'main'); run(dir, 'merge', '-q', '--squash', 'pr'); run(dir, 'commit', '-qm', 'squash (#247)'); const Q = run(dir, 'rev-parse', 'HEAD')
  for (const rel of [...SET_FILES, AUTHORIZATION_FILE]) w(rel, readFileSync(path.join(ROOT, ...rel.split('/'))))
  run(dir, 'add', '-A'); run(dir, 'commit', '-qm', 'candidate'); const C = run(dir, 'rev-parse', 'HEAD')
  const tree = (c) => run(dir, 'rev-parse', `${c}^{tree}`)
  const evidence = {
    $comment: 'fixture', kind: 'developer-harness-v2/historical-provenance', version: 1, repository: 'henilllpatelll/PatelRep',
    commits: {
      phase2_source: { sha: S, tree: tree(S), tree_sha256: treeContentDigest(dir, S), role: 'fixture phase 2 source' },
      reviewed_head: { sha: H, tree: tree(H), tree_sha256: treeContentDigest(dir, H), pull_request: 247, role: 'fixture reviewed head' },
      landed: { sha: Q, tree: tree(Q), pull_request: 247, role: 'fixture squash commit' },
    },
    fetch_depth: { phase2_source: 1, reviewed_head: 3, landed: 1 }, max_deepen: 64,
    transition: { from: 'phase2_source', to: 'landed', deleted_count: 2, deleted_paths_sha256: sha256('.wolf/memory.md\0.wolf/token-ledger.json\0') },
  }
  FIX = { dir, S, H, Q, C, evidence, source: { url: pathToFileURL(dir).href, protocol: 'file' }, w }
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  return FIX
}
/** Back to the valid candidate C with a clean work tree (reset --hard restores a file a case-variant removal deleted on Windows). */
export const back = (f) => { run(f.dir, 'checkout', '-qf', '--detach', f.C); run(f.dir, 'reset', '-q', '--hard') }
/** A candidate commit on top of `base` (default C) after `mutate(f)` edits the work tree / index; the work tree is restored to C after. */
export function candidate(mutate, { base } = {}) {
  const f = fixture()
  run(f.dir, 'checkout', '-qf', '--detach', base ?? f.C); run(f.dir, 'reset', '-q', '--hard')
  mutate(f)
  run(f.dir, 'add', '-A'); run(f.dir, 'commit', '-q', '--allow-empty', '-m', 'mutation')
  const sha = run(f.dir, 'rev-parse', 'HEAD')
  back(f)
  return sha
}
/** Replace an index entry by a non-regular one (no filesystem link needed: works on any platform). */
export const cacheinfo = (f, mode, oid, rel) => { run(f.dir, 'rm', '-rq', '--cached', '--ignore-unmatch', '--', rel); run(f.dir, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${rel}`) }
export const blobOf = (f, text) => execFileSync('git', [...G, '-C', f.dir, 'hash-object', '-w', '--stdin'], { input: text }).toString().trim()

let TRUSTED = null
/** A disposable trusted base: this tree's enforcement set, root files and an (initially empty) authorization register. */
export function trusted() {
  if (TRUSTED) return TRUSTED
  const dir = tmp('dhv2-tprov-trusted-')
  for (const rel of [...SET_FILES, AUTHORIZATION_FILE]) { const to = path.join(dir, ...rel.split('/')); mkdirSync(path.dirname(to), { recursive: true }); cpSync(path.join(ROOT, ...rel.split('/')), to) }
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  TRUSTED = dir
  return dir
}
/** The exact bytes of a register holding `transitions` (written identically to the trusted base and to fixture "main" commits). */
export const registerText = (transitions) => `${JSON.stringify({ $comment: 'test', kind: 'developer-harness-v2/protected-transitions', version: 1, transitions }, null, 2)}\n`
export const register = (transitions) => writeFileSync(path.join(trusted(), ...AUTHORIZATION_FILE.split('/')), registerText(transitions))
export const verify = (sha, extra = {}) => { const f = fixture(); return verifyCandidate({ trustedRoot: trusted(), candidateSha: sha, pullRequest: PR, today: TODAY, source: f.source, evidence: f.evidence, ...extra }) }
export const digestAt = (sha, rel) => contentDigest(execFileSync('git', ['-C', fixture().dir, 'cat-file', 'blob', `${sha}:${rel}`]))
export const changed = (r) => r.protected.changes.map((c) => c.path)
export const withEmptyRegister = (fn) => { register([]); try { return fn() } finally { register([]) } }
