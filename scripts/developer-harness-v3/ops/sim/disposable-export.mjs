// D3.9-R2 closeout (C1) evidence tool (NOT production code, NOT part of CI): a DISPOSABLE, VERIFIED export of one exact commit.
//
// It REPLACES the raw `git clone` (with a `core.hooksPath` override and no hardening) the R4 configuration tool used (doc 72 §2). No clone is made, no file protocol is used, no hook setting is overridden by this
// module and no Git command runs outside `trustedGit` (hardened, minimal environment, absolute resolved executable). The mechanism is the one `repro-capture.mjs` already established:
//   1. `git archive` of the EXACT commit into a tar inside a directory this module just created (owned, unique, removed afterwards);
//   2. extraction by the system `tar` addressed by an ABSOLUTE path, from inside that owned directory, with relative member paths;
//   3. VERIFICATION that the export is the commit: the file set equals `git ls-tree -r` of the commit and every file's git blob id (sha1 over `blob <len> NUL bytes`) equals the tree's. Anything missing, extra or
//      different refuses (`EXPORT.NOT_THE_COMMIT`); a symlink, a submodule or a non-regular entry refuses (`EXPORT.UNSUPPORTED_ENTRY`);
//   4. (suites that inspect a repository) the verified files are turned into a FRESH repository by `git init` / `git add` / `commit-tree` inside the export — `write-tree` must equal the source commit's tree
//      (`EXPORT.TREE_MISMATCH` otherwise), so the disposable repository has the SAME tree id as the source and its own single commit. Nothing is cloned and nothing is fetched.
// The source repository is only READ (archive, ls-tree, rev-parse). A hook is never disabled here: the fresh repository has none, and trustedGit's own hardening is untouched.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveGit, trustedGit } from '../../authority/trusted-git.mjs'

const sha256 = (b) => createHash('sha256').update(b).digest('hex')
/** The git blob id of a byte string (what `git hash-object` returns). */
export const gitBlobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

/** The system tar, by ABSOLUTE path (a bare name is searched in the current directory first on Windows). */
export function systemTar() {
  const p = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar'
  if (!existsSync(p)) throw new Error('EXPORT.NO_TAR')
  return p
}

/** @returns {{mode:string, sha:string, path:string}[]} every blob of the commit (`ls-tree -r -z`); refuses anything that is not a plain file. */
export function listCommitFiles(g, root, commit) {
  const raw = trustedGit(g.exe, root, ['ls-tree', '-r', '-z', '--full-tree', commit]).toString('utf8'); const out = []
  for (const rec of raw.split('\0').filter(Boolean)) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(rec); if (!m) throw new Error('EXPORT.UNPARSEABLE_TREE')
    if (m[2] !== 'blob' || (m[1] !== '100644' && m[1] !== '100755')) throw new Error(`EXPORT.UNSUPPORTED_ENTRY:${m[1]}`)
    out.push({ mode: m[1], sha: m[3], path: m[4] })
  }
  return out
}

function walkFiles(dir, rel = '', acc = []) {
  for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (rel === '' && e.name === '.git') continue
    const st = lstatSync(path.join(dir, r))
    if (st.isSymbolicLink()) throw new Error('EXPORT.UNSUPPORTED_ENTRY:symlink')
    if (st.isDirectory()) walkFiles(dir, r, acc)
    else if (st.isFile()) acc.push(r)
    else throw new Error('EXPORT.UNSUPPORTED_ENTRY:special')
  }
  return acc
}

/** Compare an extracted directory with the commit's file list. @returns {{ok:boolean, files:number, missing:string[], extra:string[], different:string[]}} (lists bounded to 20). */
export function verifyExtraction(dir, entries) {
  const want = new Map(entries.map((e) => [e.path, e.sha])); const have = new Set(walkFiles(dir))
  const missing = [...want.keys()].filter((p) => !have.has(p)); const extra = [...have].filter((p) => !want.has(p)); const different = []
  for (const [p, sha] of want) { if (have.has(p) && gitBlobId(readFileSync(path.join(dir, p))) !== sha) different.push(p) }
  return { ok: !missing.length && !extra.length && !different.length, files: want.size, missing: missing.slice(0, 20), extra: extra.slice(0, 20), different: different.slice(0, 20) }
}

/**
 * Export `commit` of `root` into a new owned directory and VERIFY it.
 * @param {{root:string, commit:string, prefix?:string, git?:object}} o
 * @returns {{work:string, dir:string, tmp:string, home:string, source:{head:string, tree:string}, archive:{sha256:string, bytes:number}, tar:string, verification:object, git:object, dispose:()=>void}}
 */
export function exportCommit({ root, commit, prefix = 'dh3-export-', git = null }) {
  const g = git ?? resolveGit({ forbiddenRoots: [] }); if (!g.ok) throw new Error(g.code)
  const head = trustedGit(g.exe, root, ['rev-parse', '--verify', `${commit}^{commit}`]).toString().trim(); const tree = trustedGit(g.exe, root, ['rev-parse', '--verify', `${commit}^{tree}`]).toString().trim()
  const entries = listCommitFiles(g, root, head); const tar = systemTar()
  // the owned directory: created here, unique, and the only place this export (and, for the suites, TEMP / HOME) writes
  const work = mkdtempSync(path.join(os.tmpdir(), prefix)); const dir = path.join(work, 'tree'); const tmp = path.join(work, 'tmp'); const home = path.join(work, 'home')
  const dispose = () => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  try {
    for (const d of [dir, tmp, home]) mkdirSync(d)
    const tarFile = path.join(work, 'export.tar')
    trustedGit(g.exe, root, ['archive', '--format=tar', '-o', tarFile, head]) // reads the repository, writes only the owned tar
    const bytes = readFileSync(tarFile)
    // relative paths from inside the owned directory: a drive-letter colon in an absolute path is read as a remote host by some tar builds
    const x = spawnSync(tar, ['-xf', 'export.tar', '-C', 'tree'], { cwd: work, encoding: 'utf8', windowsHide: true, shell: false }); if (x.status !== 0) throw new Error(`EXPORT.EXTRACT_FAILED:${String(x.stderr ?? '').slice(0, 120)}`)
    const verification = verifyExtraction(dir, entries); if (!verification.ok) throw Object.assign(new Error('EXPORT.NOT_THE_COMMIT'), { verification })
    return { work, dir, tmp, home, source: { head, tree }, archive: { sha256: sha256(bytes), bytes: bytes.length }, tar, verification, git: g, dispose }
  } catch (e) { dispose(); throw e }
}

/**
 * Turn the VERIFIED export into a fresh repository with the source's tree id (for suites that inspect a repository). Plumbing only: init, add, write-tree, commit-tree, update-ref. No hook runs, nothing is cloned.
 * @returns {{head:string, tree:string}} the disposable repository's own single commit and its tree id (equal to the source tree).
 */
export function materializeRepository(ex) {
  const g = ex.git; const run = (...a) => trustedGit(g.exe, ex.dir, a).toString()
  run('init', '--quiet', '--initial-branch=disposable')
  run('-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.longpaths=true', 'add', '-A', '--force')
  const tree = run('write-tree').trim(); if (tree !== ex.source.tree) throw Object.assign(new Error('EXPORT.TREE_MISMATCH'), { got: tree, want: ex.source.tree })
  const head = run('-c', 'user.name=dh3-evidence', '-c', 'user.email=dh3-evidence@example.invalid', 'commit-tree', tree, '-m', `disposable export of ${ex.source.head}`).trim()
  run('update-ref', 'HEAD', head)
  const dirty = run('status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean); if (dirty.length) throw new Error('EXPORT.NOT_CLEAN')
  return { head, tree }
}
