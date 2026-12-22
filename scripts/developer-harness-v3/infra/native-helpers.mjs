// Developer Harness V3 (native helpers, review M4) — OWNER TOOL: build, install, verify and print the pins of the three reviewed native helpers
// (native/dh3-job-helper.cs, dh3-exclusion-helper.cs, dh3-pipe-helper.cs). The runtime side of the same story is the launch check in orchestrator/exclusion/native-helper-driver.mjs: a helper pinned by a
// real policy runs only from the location this tool installs to, with a clean ACL.
//
// WHAT BINDS THE OUTPUTS TO THE REVIEWED SOURCES (read this first). `build` runs in the OWNER'S USER ACCOUNT, in a user-writable place: another process of that account could swap a source or an exe and still
// produce a matching "reproducible" record. A build therefore shows DETERMINISM only, never provenance. What binds the installed bytes to the reviewed sources is the ELEVATED `install`: it rebuilds for itself.
//   build    sources come from the dh3-cli pin's REVIEWED COMMIT as git objects (hardened git, replace refs ignored; the reader of infra/worker-code.mjs), regular blobs only, each equal to its LF digest in the pin
//            BEFORE anything is compiled. The compiler is named by an absolute `--csc` AND its `--csc-sha256` (no default, no PATH lookup, no shell); the compiler directory's top-level files and the three
//            reference assemblies (`--ref-dir`) are hashed and recorded and re-measured around the build. The helpers are built TWICE in two fresh directories and the build is refused unless every pair is
//            byte-identical and the three outputs differ. The output directory must not exist and must not be inside a repository. The record (toolchain, arguments, sources, outputs) is what the owner reviews:
//            its sha256 is the one value `install`, `verify` and `pins` are given.
//   install  (OWNER, ELEVATED; nothing here elevates) runs ONLY from the installed pinned dh3-code copy, never from a checkout and never through git:
//              0. it refuses (own code) unless THIS MODULE is `<ProgramFiles>\\PatelRep\\dh3-code\\<40-hex reviewed sha>\\scripts\\developer-harness-v3\\infra\\native-helpers.mjs`, run by the pinned Node
//                 (`<ProgramFiles>\\PatelRep\\node-v24.24.0-win-x64\\node.exe`, admin-only chain), and unless SystemRoot and windir in the environment equal `<drive>\\Windows` (the drive from this module's own path) BEFORE any child process is
//                 started (collectAcl starts powershell.exe from SYSTEMROOT), and then SystemRoot, windir and ProgramFiles equal the MACHINE values read from HKLM (a value an HKCU variable does not override
//                 in a registry read; see machineFacts) — install paths come from the machine value, never from the environment;
//              1. every directory and file of that copy (and its ancestors below the drive root) must be administrator-only (aclProblems, no reparse point, no link), and its closure identity
//                 (isolation/acceptance.mjs closureIdentity) must equal BOTH the required `--closure-digest` (the owner copies it from the merged PR on GitHub) AND the copy's own dh3-worker-code.json;
//              2. the three .cs sources are read FROM THAT COPY and must equal the sources the record names (git blob id, raw and LF digests); the version directory is the copy's reviewed sha;
//              3. refuses when the Node process could load foreign code (any NODE_*, OPENSSL_* or SSL_CERT_* variable, any Node option) — this catches accidents, not an attacker: code loaded through
//                 NODE_OPTIONS runs BEFORE any check and can remove the variable. EVERY ELEVATED RUN STARTED FROM THE OWNER'S OWN SESSION INHERITS THAT SESSION'S ENVIRONMENT AND CAN BE SUBVERTED BY MALWARE ALREADY RUNNING
//                 THERE; running from a SEPARATE administrator account is what avoids it. `plan` prints the exact guarded PowerShell block (start the window with `powershell.exe -NoProfile`);
//              4. requires the compiler, its whole directory, the reference assemblies and their ancestor chains (up to, not including, the drive root) to be administrator-only and to hash to the recorded
//                 digests, immediately before use;
//              5. creates an admin-only STAGING directory under dh3-native (new, not recursive; base and staging ACL-checked first; the base must carry no inheritable non-admin write entry), compiles the
//                 sources there with the recorded arguments and a minimal explicit environment (TEMP and TMP inside the staging directory; nothing inherited), and refuses unless every staged output equals the
//                 record's output digest byte for byte;
//              6. creates a NEW `<ProgramFiles>\\PatelRep\\dh3-native\\<reviewed sha>` only, writes the bytes held in memory from step 5 (never a byte from the user's directory), re-verifies and ACL-checks every
//                 item.
//            Cleanup NEVER deletes recursively: before anything is written it removes only directories it created, with a non-recursive rmdir; afterwards it unlinks exactly the files this run wrote (and only
//            while they are still regular files, not links, inside a real directory), then rmdirs; anything foreign is left in place and its path is reported (`leftovers`).
//   verify   read only: the installed record copy, every file (regular, one link, digest, size), the exact directory listing and the ACL of the chain up to PatelRep.
//   pins     read only: prints the exact `native_helpers` block and `worker.native_job_helper_sha256` the owner puts into the policy, for the install paths this tool uses.
//
//   node scripts/developer-harness-v3/infra/native-helpers.mjs build   --pins-ref <40-hex> --csc <abs csc.exe> --csc-sha256 <hex> --ref-dir <abs dir> --out <abs new dir> [--compiler-set-sha256 <hex>]
//   "<ProgramFiles>\PatelRep\node-v24.24.0-win-x64\node.exe" "<ProgramFiles>\PatelRep\dh3-code\<sha>\scripts\developer-harness-v3\infra\native-helpers.mjs" install --record <abs build-record.json> --record-sha256 <hex> --closure-digest <hex> [--dry-run]
//   (from an elevated `powershell.exe -NoProfile`)
//   node scripts/developer-harness-v3/infra/native-helpers.mjs plan    --record <abs build-record.json> --record-sha256 <hex> --closure-digest <hex>   (prints the guarded elevated install block)
//   node scripts/developer-harness-v3/infra/native-helpers.mjs verify  --reviewed-ref <40-hex> --record-sha256 <hex>
//   node scripts/developer-harness-v3/infra/native-helpers.mjs pins    --record <abs build-record.json> --record-sha256 <hex>
//
// ASSUMPTIONS (a reviewer should check each): (1) the compiler is the Roslyn csc.exe the owner measured (3.11.0-4.22108.8); the legacy Framework csc is not reproducible and is not used; (2) a compiler directory is
// the set of its top-level FILES (localized satellite directories change diagnostics text only and are not hashed); (3) the reference assemblies are the Framework 4 runtime assemblies of this host, so a build on
// another host may yield other bytes: the digest the owner pins is the one of the outputs the record names, and install refuses any other; (4) ACL evaluation is aclProblems / collectAcl of authority/trust-root.mjs
// (owner and every write-capable ACE Administrators, SYSTEM or TrustedInstaller; no reparse point); the ancestor chains stop BELOW the drive root, whose ACL carries a standard-user create-folder entry;
// (5) `<ProgramFiles>\PatelRep` already exists (the trust root and the dh3 code live there): this tool creates only `dh3-native`, the staging directory and the version; (6) the inheritable-entry check cannot see
// inheritance flags (the collector reports only `inherit_only`), so it flags every inherit-only write-capable ACE of a principal other than Administrators, SYSTEM, TrustedInstaller and CREATOR OWNER.
// RESIDUALS (stated): an administrator can still replace an installed file or change an ACL; the .NET Framework runtime the helpers load is not pinned; the record proves what was built from which reviewed
// sources with which tools, not that those tools are free of defects; THE ELEVATED INSTALL RUNS FROM THE INSTALLED COPY, but that copy was itself installed by infra/worker-code.mjs, which still runs from the owner's checkout (user-writable): malware already running as the owner at that
// moment is not stopped. This tool does not remove that exposure: it narrows it to the install session itself, whose inherited environment the checks above only partly cover; `build` and `pins` run from a checkout as EVIDENCE only; the NODE_*/execArgv refusal catches accidents, not an attacker (see step 3);
// a PowerShell ACL read stalls up to 120 s (the collector's own timeout, which this tool cannot shorten without editing trust-root.mjs).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closureIdentity, gitBlobId } from '../isolation/acceptance.mjs'
import { guardLines } from './accounts.mjs'
import { ADMIN_SIDS, DRIVE_PATH, WRITE_MASK, aclProblems, collectAcl, noReparsePoint } from '../authority/trust-root.mjs'
import { NATIVE_HELPER_FILES, NATIVE_INSTALL_RELATIVE, installChain, nativeInstallRoot } from '../orchestrator/exclusion/native-helper-driver.mjs'
import { InstallError, REPO, gitReader, lfDigest, readPin } from './worker-code.mjs'

export const HELPERS = Object.freeze([
  Object.freeze({ id: 'job', source: 'scripts/developer-harness-v3/native/dh3-job-helper.cs', file: NATIVE_HELPER_FILES[0] }),
  Object.freeze({ id: 'exclusion', source: 'scripts/developer-harness-v3/native/dh3-exclusion-helper.cs', file: NATIVE_HELPER_FILES[1] }),
  Object.freeze({ id: 'pipe', source: 'scripts/developer-harness-v3/native/dh3-pipe-helper.cs', file: NATIVE_HELPER_FILES[2] })])
export const REFERENCE_FILES = Object.freeze(['mscorlib.dll', 'System.dll', 'System.Core.dll'])
/** The exact compiler arguments; `{PASSDIR}` `{OUT}` `{SRC}` and `{REF:<file>}` are the only variables. Recorded verbatim. */
export const ARG_TEMPLATE = Object.freeze(['/nologo', '/noconfig', '/nostdlib+', '/deterministic+', '/debug-', '/optimize+', '/platform:x64', '/target:exe', '/langversion:5', '/pathmap:{PASSDIR}=C:\\dh3-native-src',
  ...REFERENCE_FILES.map((f) => `/r:{REF:${f}}`), '/out:{OUT}', '{SRC}'])
export const RECORD_FILE = 'build-record.json'
export const INSTALLED_RECORD = 'dh3-native-build-record.json'
export const PASS_DIRS = Object.freeze(['pass1', 'pass2'])
export const RECORD_TRUST = 'determinism evidence only: a user-account build binds nothing to the reviewed sources; the elevated install rebuilds from the reviewed git objects and installs only bytes equal to outputs[]'
const MAX_RECORD_BYTES = 256 * 1024
const MAX_COMPILER_FILES = 200
const MIN_EXE_BYTES = 2048
const MAX_EXE_BYTES = 8 * 1024 * 1024
const FULL_SHA = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const UNSAFE_PATH_CHARS = /[,=;"*?<>|\0-\x1f]/
const CREATOR_OWNER = 'S-1-3-0'
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const refuse = (code, detail) => { throw Object.assign(new InstallError(code), detail === undefined ? {} : { detail: String(detail).slice(0, 300) }) }
const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === [...keys].sort().join()
const absoluteCanonical = (p) => typeof p === 'string' && p.length > 0 && p.length <= 400 && !UNSAFE_PATH_CHARS.test(p) && path.isAbsolute(p) && path.resolve(p) === p
const regularFile = (p) => { try { const st = lstatSync(p); return st.isFile() && !st.isSymbolicLink() ? st : null } catch { return null } }
const realDirectory = (p) => { try { const st = lstatSync(p); return st.isDirectory() && !st.isSymbolicLink() } catch { return false } }
const existsSyncLstat = (p) => { try { lstatSync(p); return true } catch { return false } }

// ---------------------------------------------------------------- cleanup that never deletes recursively
/**
 * Tracks what ONE run created. cleanup(): files first, each unlinked only while it is still a regular file (not a link, not missing) inside a real directory (not a junction or link: lstat reports a junction as a
 * symbolic link, and unlinking THROUGH a junction deletes the file in its target); then directories, each with a non-recursive rmdir. Whatever cannot be removed is left and its path returned.
 */
export class Created {
  constructor() { this.files = []; this.dirs = [] }
  /** mkdir (not recursive); recorded only once it succeeded, so a directory somebody else created is never ours. */
  dir(p) { mkdirSync(p); this.dirs.push(p) }
  /** a new file, written `wx`; recorded once opened. */
  file(p, bytes) { const fd = openSync(p, 'wx'); this.files.push(p); try { for (let o = 0; o < bytes.length;) o += writeSync(fd, bytes, o) } finally { closeSync(fd) } }
  /** a file a child process of this run is about to create in a directory this run created. */
  expect(p) { this.files.push(p) }
  /** @returns {string[]} the paths left in place */
  cleanup() {
    const left = []
    for (const f of [...this.files].reverse()) {
      if (!existsSyncLstat(f)) continue
      if (regularFile(f) !== null && realDirectory(path.dirname(f))) { try { unlinkSync(f) } catch { left.push(f) } } else left.push(f)
    }
    for (const d of [...this.dirs].reverse()) {
      if (!existsSyncLstat(d)) continue
      if (!realDirectory(d)) { left.push(d); continue }
      try { rmdirSync(d) } catch { left.push(d) }
    }
    this.files = []; this.dirs = []
    return left
  }
}
const withLeftovers = (e, left) => { if (left.length && e !== null && typeof e === 'object') e.leftovers = left; return e }

// ---------------------------------------------------------------- sources
/** The three helper sources of the reviewed commit, from git objects, each equal to its pinned LF digest. */
export function readSources(git, pin) {
  try { if (git(['cat-file', '-t', pin.reviewed_ref]).toString('utf8').trim() !== 'commit') refuse('NATIVE_BUILD.REVIEWED_REF_NOT_A_COMMIT') } catch (e) { if (e instanceof InstallError) throw e; refuse('NATIVE_BUILD.REVIEWED_REF_NOT_A_COMMIT') }
  return HELPERS.map((h) => {
    const recs = git(['ls-tree', '-z', '--full-tree', pin.reviewed_ref, '--', h.source]).toString('utf8').split('\0').filter(Boolean)
    const m = recs.length === 1 ? /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/s.exec(recs[0]) : null
    if (!m || m[4] !== h.source) refuse(`NATIVE_BUILD.SOURCE_NOT_IN_COMMIT:${h.id}`)
    if (m[2] !== 'blob' || (m[1] !== '100644' && m[1] !== '100755')) refuse(`NATIVE_BUILD.SOURCE_NOT_REGULAR:${h.id}`)
    const want = pin.digests[h.source]; if (typeof want !== 'string' || !HEX64.test(want)) refuse(`NATIVE_BUILD.SOURCE_NOT_PINNED:${h.id}`)
    const bytes = git(['cat-file', 'blob', m[3]])
    if (lfDigest(bytes) !== want) refuse(`NATIVE_BUILD.SOURCE_DIGEST_MISMATCH:${h.id}`)
    return Object.freeze({ ...h, bytes, blob_oid: m[3], raw_sha256: sha256(bytes), lf_sha256: want })
  })
}

// ---------------------------------------------------------------- toolchain
const setDigest = (files) => sha256(files.map((f) => `${f.name}:${f.sha256}\n`).join(''))
/** Measure the compiler (its digest must equal `cscSha256`), its directory's top-level files and the reference assemblies. */
export function measureToolchain({ csc, cscSha256, refDir }) {
  if (!absoluteCanonical(csc) || path.basename(csc).toLowerCase() !== 'csc.exe') refuse('NATIVE_BUILD.CSC_NOT_ABSOLUTE')
  if (typeof cscSha256 !== 'string' || !HEX64.test(cscSha256)) refuse('NATIVE_BUILD.CSC_SHA256_MISSING')
  if (!absoluteCanonical(refDir)) refuse('NATIVE_BUILD.REF_DIR_NOT_ABSOLUTE')
  if (regularFile(csc) === null) refuse('NATIVE_BUILD.CSC_NOT_A_FILE')
  if (sha256(readFileSync(csc)) !== cscSha256) refuse('NATIVE_BUILD.CSC_DIGEST_MISMATCH')
  const dir = path.dirname(csc); const names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort()
  if (names.length > MAX_COMPILER_FILES) refuse('NATIVE_BUILD.COMPILER_DIR_TOO_LARGE')
  if (!names.includes(path.basename(csc))) refuse('NATIVE_BUILD.CSC_NOT_ITS_DIRECTORY_ENTRY') // the spelling on disk, so the record can tie the compiler to its entry
  const compilerFiles = names.map((name) => ({ name, sha256: sha256(readFileSync(path.join(dir, name))) }))
  const references = REFERENCE_FILES.map((name) => { const f = path.join(refDir, name); if (regularFile(f) === null) refuse(`NATIVE_BUILD.REFERENCE_MISSING:${name}`); return { name, sha256: sha256(readFileSync(f)) } })
  return { csc: { path: csc, sha256: cscSha256 }, compiler_files: compilerFiles, compiler_set_sha256: setDigest(compilerFiles), reference_dir: refDir, references }
}
const sameToolchain = (a, b) => JSON.stringify(a) === JSON.stringify(b)
/** Every path whose ACL must be administrator-only for the toolchain: the compiler directory's files, the directory, the references, their directory, and each ancestor below the drive root. */
export function toolchainPaths(tc, api = path.win32) {
  const dir = api.dirname(tc.csc.path); const ancestors = (p) => { const o = []; let d = api.dirname(p); for (;;) { const up = api.dirname(d); if (up === d) break; o.push(d); d = up } return o }
  const all = [...tc.compiler_files.map((f) => api.join(dir, f.name)), dir, ...ancestors(dir), ...tc.references.map((r) => api.join(tc.reference_dir, r.name)), tc.reference_dir, ...ancestors(tc.reference_dir)]
  const seen = new Set(); return all.filter((p) => { const k = p.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
}

/** The compiler's whole environment: four variables, nothing inherited (no COR_*, CORECLR_*, COMPLUS_*, DOTNET_*, LIB, CSC options, PATH). */
export const compilerEnv = (tmp, src = process.env) => ({ SystemRoot: src.SystemRoot ?? src.SYSTEMROOT ?? '', windir: src.windir ?? src.SystemRoot ?? src.SYSTEMROOT ?? '', TEMP: tmp, TMP: tmp })
const renderArgs = ({ passDir, out, src, refDir }) => ARG_TEMPLATE.map((a) => a.replaceAll('{PASSDIR}', passDir).replaceAll('{OUT}', out).replaceAll('{SRC}', src).replace(/\{REF:([^}]+)\}/, (_, f) => path.join(refDir, f)))
const defaultRun = (exe, args, { cwd, env }) => { const r = spawnSync(exe, args, { cwd, env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024 }); return { status: r.error ? -1 : r.status, stdout: r.stdout ?? '' } }
const sameFiles = (dir, expected) => readdirSync(dir).sort().join('|') === [...expected].sort().join('|')

/** Is `target` (its parent must exist) inside this repository or any git working tree? */
function insideRepository(target) {
  let d = realpathSync.native(path.dirname(target))
  const rel = path.relative(REPO, path.join(d, path.basename(target))); if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true
  for (;;) { try { lstatSync(path.join(d, '.git')); return true } catch { /* not here */ } const up = path.dirname(d); if (up === d) return false; d = up }
}

/**
 * One pass in the existing directory `dir` (created by the caller and tracked in `made`): write the three sources, compile each, and require that the directory holds exactly the sources, the outputs and `extra`.
 * @returns {Object<string,{id:string,file:string,sha256:string,size:number,bytes:Buffer}>}
 */
function buildPass(dir, sources, tc, run, { tmp, env, made, extra = [] }) {
  for (const s of sources) made.file(path.join(dir, path.basename(s.source)), s.bytes)
  const outputs = {}
  for (const s of sources) {
    const out = path.join(dir, s.file); made.expect(out)
    const r = run(tc.csc.path, renderArgs({ passDir: dir, out, src: path.join(dir, path.basename(s.source)), refDir: tc.reference_dir }), { cwd: dir, env: compilerEnv(tmp, env) })
    if (r?.status !== 0) refuse(`NATIVE_BUILD.COMPILE_FAILED:${s.id}`, String(r?.stdout ?? '').slice(0, 300))
    const st = regularFile(out); if (st === null || st.size < MIN_EXE_BYTES || st.size > MAX_EXE_BYTES) refuse(`NATIVE_BUILD.OUTPUT_INVALID:${s.id}`)
    const bytes = readFileSync(out); outputs[s.id] = { id: s.id, file: s.file, sha256: sha256(bytes), size: bytes.length, bytes }
  }
  if (!sameFiles(dir, [...sources.map((s) => path.basename(s.source)), ...sources.map((s) => s.file), ...extra])) refuse('NATIVE_BUILD.PASS_DIR_UNEXPECTED_FILES')
  return outputs
}

/**
 * Build the helpers twice (determinism evidence) and write the record. @param {{pinsRef:string, csc:string, cscSha256:string, refDir:string, out:string, compilerSetSha256?:string}} o
 * @returns {{out:string, record_file:string, record:object, record_sha256:string}}
 */
export function build({ pinsRef, csc, cscSha256, refDir, out, compilerSetSha256 = null }, { git = gitReader(), run = defaultRun, now = () => new Date().toISOString(), env = process.env } = {}) {
  if (!absoluteCanonical(out)) refuse('NATIVE_BUILD.OUT_NOT_ABSOLUTE')
  if (existsSync(out)) refuse('NATIVE_BUILD.OUT_EXISTS')
  if (!existsSync(path.dirname(out))) refuse('NATIVE_BUILD.OUT_PARENT_MISSING')
  if (insideRepository(out)) refuse('NATIVE_BUILD.OUT_INSIDE_REPOSITORY')
  const pin = readPin(git, pinsRef)
  const sources = readSources(git, pin)
  const tc = measureToolchain({ csc, cscSha256, refDir })
  if (compilerSetSha256 !== null && compilerSetSha256 !== tc.compiler_set_sha256) refuse('NATIVE_BUILD.COMPILER_SET_MISMATCH')
  const made = new Created()
  try {
    made.dir(out) // not recursive: a directory that appeared meanwhile is a failure, never reused
    const tmp = path.join(out, 'tmp'); made.dir(tmp)
    const passes = PASS_DIRS.map((p) => {
      if (!sameToolchain(measureToolchain({ csc, cscSha256, refDir }), tc)) refuse('NATIVE_BUILD.TOOLCHAIN_CHANGED')
      const dir = path.join(out, p); made.dir(dir); return buildPass(dir, sources, tc, run, { tmp, env, made })
    })
    if (!sameToolchain(measureToolchain({ csc, cscSha256, refDir }), tc)) refuse('NATIVE_BUILD.TOOLCHAIN_CHANGED')
    for (const h of HELPERS) if (passes[0][h.id].sha256 !== passes[1][h.id].sha256 || passes[0][h.id].size !== passes[1][h.id].size) refuse(`NATIVE_BUILD.NOT_REPRODUCIBLE:${h.id}`)
    if (new Set(HELPERS.map((h) => passes[0][h.id].sha256)).size !== HELPERS.length) refuse('NATIVE_BUILD.OUTPUTS_NOT_DISTINCT')
    const record = { kind: 'dh3-native-build', version: 1, trust: RECORD_TRUST, pins_ref: pin.pins_ref, reviewed_ref: pin.reviewed_ref, toolchain: tc, arguments: [...ARG_TEMPLATE],
      sources: sources.map((s) => ({ id: s.id, path: s.source, blob_oid: s.blob_oid, raw_sha256: s.raw_sha256, lf_sha256: s.lf_sha256 })),
      outputs: HELPERS.map((h) => { const o = passes[0][h.id]; return { id: o.id, file: o.file, sha256: o.sha256, size: o.size } }), passes: PASS_DIRS.length, reproducible: true, built_at: now() }
    const text = `${JSON.stringify(record, null, 2)}\n`; const recordFile = path.join(out, RECORD_FILE)
    made.file(recordFile, Buffer.from(text))
    try { rmdirSync(tmp); made.dirs = made.dirs.filter((d) => d !== tmp) } catch { /* the compiler left something: it stays, and the build still stands */ }
    return { out, record_file: recordFile, record, record_sha256: sha256(Buffer.from(text)) }
  } catch (e) { throw withLeftovers(e, made.cleanup()) }
}

// ---------------------------------------------------------------- the record
const hexOk = (s, re = HEX64) => typeof s === 'string' && re.test(s)
const plainName = (s) => typeof s === 'string' && s.length > 0 && s.length <= 200 && !/[\\/:*?"<>|\0-\x1f]/.test(s)
const shaEntry = (x) => exactKeys(x, ['name', 'sha256']) && plainName(x.name) && hexOk(x.sha256)
/** Strict parse of a build record: every field typed, the compiler set recomputed, the compiler digest tied to its directory entry. Throws a fixed code. */
export function parseRecord(text) {
  let r; try { r = JSON.parse(text) } catch { refuse('NATIVE_RECORD.MALFORMED') }
  const bad = () => refuse('NATIVE_RECORD.MALFORMED')
  if (!exactKeys(r, ['kind', 'version', 'trust', 'pins_ref', 'reviewed_ref', 'toolchain', 'arguments', 'sources', 'outputs', 'passes', 'reproducible', 'built_at']) || r.kind !== 'dh3-native-build' || r.version !== 1 || r.trust !== RECORD_TRUST || r.passes !== PASS_DIRS.length || r.reproducible !== true) bad()
  if (!hexOk(r.pins_ref, FULL_SHA) || !hexOk(r.reviewed_ref, FULL_SHA) || typeof r.built_at !== 'string' || r.built_at.length > 40) bad()
  if (JSON.stringify(r.arguments) !== JSON.stringify(ARG_TEMPLATE)) refuse('NATIVE_RECORD.ARGUMENTS_NOT_THE_REVIEWED_ONES')
  const t = r.toolchain
  if (!exactKeys(t, ['csc', 'compiler_files', 'compiler_set_sha256', 'reference_dir', 'references']) || !exactKeys(t.csc, ['path', 'sha256']) || !hexOk(t.csc.sha256) || !hexOk(t.compiler_set_sha256)) bad()
  if (typeof t.csc.path !== 'string' || t.csc.path.length > 400 || UNSAFE_PATH_CHARS.test(t.csc.path) || path.win32.basename(t.csc.path).toLowerCase() !== 'csc.exe') bad()
  if (typeof t.reference_dir !== 'string' || t.reference_dir.length > 400 || UNSAFE_PATH_CHARS.test(t.reference_dir)) bad()
  if (!Array.isArray(t.compiler_files) || t.compiler_files.length < 1 || t.compiler_files.length > MAX_COMPILER_FILES || !t.compiler_files.every(shaEntry)) bad()
  if (new Set(t.compiler_files.map((f) => f.name.toLowerCase())).size !== t.compiler_files.length || t.compiler_files.some((f, i, a) => i > 0 && !(a[i - 1].name < f.name))) bad() // unique, in the sorted order measureToolchain writes
  if (setDigest(t.compiler_files) !== t.compiler_set_sha256) refuse('NATIVE_RECORD.COMPILER_SET_NOT_THE_FILES')
  const entry = t.compiler_files.find((f) => f.name.toLowerCase() === 'csc.exe'); if (!entry || entry.sha256 !== t.csc.sha256 || path.win32.basename(t.csc.path) !== entry.name) refuse('NATIVE_RECORD.COMPILER_NOT_ITS_DIRECTORY_ENTRY')
  if (!Array.isArray(t.references) || t.references.length !== REFERENCE_FILES.length || !t.references.every((x, i) => shaEntry(x) && x.name === REFERENCE_FILES[i])) bad()
  if (!Array.isArray(r.sources) || r.sources.length !== HELPERS.length || !r.sources.every((s, i) => exactKeys(s, ['id', 'path', 'blob_oid', 'raw_sha256', 'lf_sha256']) && s.id === HELPERS[i].id && s.path === HELPERS[i].source && hexOk(s.blob_oid, FULL_SHA) && hexOk(s.raw_sha256) && hexOk(s.lf_sha256))) bad()
  if (!Array.isArray(r.outputs) || r.outputs.length !== HELPERS.length || !r.outputs.every((o, i) => exactKeys(o, ['id', 'file', 'sha256', 'size']) && o.id === HELPERS[i].id && o.file === HELPERS[i].file && hexOk(o.sha256) && Number.isSafeInteger(o.size) && o.size >= MIN_EXE_BYTES && o.size <= MAX_EXE_BYTES)) bad()
  if (new Set(r.outputs.map((o) => o.sha256)).size !== HELPERS.length) refuse('NATIVE_RECORD.OUTPUTS_NOT_DISTINCT')
  return r
}
/** Read the record file (bounded) and require its sha256 to equal the one the owner reviewed. @returns {{record:object, text:Buffer}} */
export function loadRecord(recordFile, expectedSha256) {
  if (typeof expectedSha256 !== 'string' || !HEX64.test(expectedSha256)) refuse('NATIVE_RECORD.SHA256_MISSING')
  if (!absoluteCanonical(recordFile)) refuse('NATIVE_RECORD.FILE_NOT_ABSOLUTE')
  if (!existsSync(recordFile)) refuse('NATIVE_RECORD.MISSING')
  if (!noReparsePoint(recordFile)) refuse('NATIVE_RECORD.FILE_REPARSE_POINT')
  const st = regularFile(recordFile); if (st === null) refuse('NATIVE_RECORD.NOT_A_FILE')
  if (st.size > MAX_RECORD_BYTES) refuse('NATIVE_RECORD.TOO_LARGE')
  const text = readFileSync(recordFile)
  if (sha256(text) !== expectedSha256) refuse('NATIVE_RECORD.DIGEST_MISMATCH')
  return { record: parseRecord(text.toString('utf8')), text }
}

// ---------------------------------------------------------------- install / verify / pins
const defaultLayout = { api: path.win32, local: (p) => DRIVE_PATH.test(p), drive: (p) => /^([A-Za-z]:)\\/.exec(String(p))?.[1] ?? null }
const targetFor = (api, installRoot, record) => api.join(installRoot, record.reviewed_ref)
/**
 * Inheritable write entries of `item`: an inherit-only ALLOW ACE with a write-capable right for anybody but Administrators, SYSTEM, TrustedInstaller and CREATOR OWNER (aclProblems skips inherit-only entries,
 * which apply to children; a new child directory would inherit them).
 */
export function inheritableWriteProblems(item, admins = ADMIN_SIDS) {
  return (Array.isArray(item?.aces) ? item.aces : []).filter((a) => a?.allow === true && a.inherit_only === true && (Number(a.rights) & WRITE_MASK) !== 0 && !admins.includes(a.sid) && a.sid !== CREATOR_OWNER)
    .map((a) => `ACL.INHERITABLE_NON_ADMIN_WRITE:${a.sid}:${String(item.path).slice(-120)}`)
}
/** ACL problems of the listed paths (collector injectable): the facts must be about exactly these paths. `inheritableAt` names the index of a directory that must also carry no inheritable write entry. @returns {string[]} */
export function chainProblems(paths, collect = collectAcl, { inheritableAt = -1 } = {}) {
  const r = collect(paths)
  if (r === null || typeof r !== 'object' || !Array.isArray(r.items)) return ['ACL.UNREADABLE']
  if (r.items.length !== paths.length || r.items.some((it, i) => typeof it?.path !== 'string' || it.path.toLowerCase() !== paths[i].toLowerCase())) return ['ACL.FACTS_NOT_ABOUT_THE_REQUESTED_PATHS']
  const problems = aclProblems(r.items)
  return inheritableAt >= 0 ? [...problems, ...inheritableWriteProblems(r.items[inheritableAt])] : problems
}
/** Re-check what is in `target` against the record: exact listing, regular files with one link, size and digest. @returns {string[]} problems */
function targetProblems(api, target, record, recordText) {
  const problems = []
  let listing; try { listing = readdirSync(target).sort().join('|') } catch { return ['VERIFY.TARGET_UNREADABLE'] }
  if (listing !== [...HELPERS.map((h) => h.file), INSTALLED_RECORD].sort().join('|')) problems.push('VERIFY.UNEXPECTED_ENTRIES')
  const want = [...HELPERS.map((h, i) => ({ name: h.file, sha256: record.outputs[i].sha256, size: record.outputs[i].size })), { name: INSTALLED_RECORD, sha256: sha256(recordText), size: recordText.length }]
  for (const w of want) {
    const f = api.join(target, w.name); const st = regularFile(f)
    if (st === null) { problems.push(`VERIFY.NOT_A_REGULAR_FILE:${w.name}`); continue }
    if (st.nlink !== 1) problems.push(`VERIFY.MULTIPLE_LINKS:${w.name}`)
    let b; try { b = readFileSync(f) } catch { problems.push(`VERIFY.UNREADABLE:${w.name}`); continue }
    if (b.length !== w.size || sha256(b) !== w.sha256) problems.push(`VERIFY.DIGEST_MISMATCH:${w.name}`)
  }
  return problems
}
const chainPaths = (api, installRoot, record) => { const t = targetFor(api, installRoot, record); return [api.dirname(installRoot), installRoot, t, ...HELPERS.map((h) => api.join(t, h.file)), api.join(t, INSTALLED_RECORD)] }
/** Refuse a Node process that could load foreign code or certificates: any NODE_*, OPENSSL_* or SSL_CERT_* variable, or any Node option on the command line. (Accidents only: see the header.) */
export function nodeEnvironmentProblem(env = process.env, execArgv = process.execArgv) {
  const names = Object.keys(env).filter((k) => /^(NODE_|OPENSSL_|SSL_CERT_)/i.test(k)); if (names.length) return `variables: ${names.join(',')}`
  return execArgv.length ? 'node options on the command line' : null
}
const mkdirNew = (made, p, code) => { try { made.dir(p) } catch (e) { if (e?.code === 'EEXIST') refuse(code); throw e } }

// ---- where the elevated install may run from, and which machine values it may believe
const CODE_DIR = Object.freeze(['PatelRep', 'dh3-code'])
const NODE_DIR = Object.freeze(['PatelRep', 'node-v24.24.0-win-x64'])
const MANIFEST_FILE = 'dh3-worker-code.json'
const ACL_CHUNK = 40 // collectAcl passes the paths in ONE environment value (32 K limit): a closure copy is checked in chunks
const MAX_COPY_ENTRIES = 5000
const lc = (s) => String(s).toLowerCase()
const ancestorsBelowRoot = (p, api) => { const o = []; let d = api.dirname(p); for (;;) { const up = api.dirname(d); if (up === d) break; o.push(d); d = up } return o }
/** ACL problems of any number of paths, collected in chunks. @returns {string[]} */
export function aclChunked(paths, collect = collectAcl) { for (let i = 0; i < paths.length; i += ACL_CHUNK) { const p = chainProblems(paths.slice(i, i + ACL_CHUNK), collect); if (p.length) return p } return [] }
/** The REG_SZ value `name` in the output of `reg query ... /v name`, else null. */
export function parseRegValue(stdout, name) { const m = new RegExp(`^\\s+${name}\\s+REG_SZ\\s+(\\S.*?)\\s*$`, 'm').exec(String(stdout).replace(/\r/g, '')); return m ? m[1] : null }
const defaultReg = (exe, args) => { const r = spawnSync(exe, args, { env: {}, shell: false, windowsHide: true, encoding: 'utf8', timeout: 30_000, maxBuffer: 65_536 }); return { status: r.error ? -1 : r.status, stdout: r.stdout ?? '' } }
/**
 * The MACHINE values of SystemRoot and ProgramFiles, from HKLM (SOFTWARE\Microsoft\Windows NT\CurrentVersion\SystemRoot and ...\Windows\CurrentVersion\ProgramFilesDir). Why this source: the process environment
 * is built from the machine AND the owner's user variables (HKCU\Environment), so a user-level process can plant either value; HKLM needs an administrator to write. The reader is `reg.exe`, started by an
 * ABSOLUTE path derived from the drive of this very module (a path the loader resolved, not an environment value) with an EMPTY environment, after its own ACL chain was checked admin-only; the registry's
 * SystemRoot must then equal `<drive>\Windows`, which confirms the assumed location of reg.exe. Assumption: Windows lives in `<drive>\Windows` (anything else refuses).
 */
export function machineFacts({ moduleFile, run = defaultReg, collect = collectAcl, api = path.win32 } = {}) {
  const drive = /^([A-Za-z]:)\\/.exec(moduleFile ?? '')?.[1]; if (!drive) refuse('NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE')
  const reg = `${drive}\\Windows\\System32\\reg.exe`
  const p = chainProblems([reg, ...ancestorsBelowRoot(reg, api)], collect); if (p.length) refuse('NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE', p[0])
  const q = (key, name) => { const r = run(reg, ['query', key, '/v', name]); return r?.status === 0 ? parseRegValue(r.stdout, name) : null }
  const systemRoot = q('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', 'SystemRoot'); const programFiles = q('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion', 'ProgramFilesDir')
  if (!systemRoot || !programFiles || lc(systemRoot) !== lc(`${drive}\\Windows`) || !DRIVE_PATH.test(programFiles)) refuse('NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE')
  return { systemRoot, programFiles }
}
/** Pure: the root of the installed dh3-code copy when `moduleFile` is exactly `<codeBase>\<40-hex>\scripts\developer-harness-v3\infra\native-helpers.mjs`, else null. */
export function installedCopyRoot(moduleFile, codeBase, api = path.win32) {
  if (typeof moduleFile !== 'string' || typeof codeBase !== 'string') return null
  const prefix = `${codeBase}${api.sep}`; if (lc(moduleFile.slice(0, prefix.length)) !== lc(prefix)) return null
  const parts = moduleFile.slice(prefix.length).split(api.sep)
  if (parts.length !== 5 || !FULL_SHA.test(parts[0]) || lc(parts.slice(1).join('/')) !== 'scripts/developer-harness-v3/infra/native-helpers.mjs') return null
  return api.join(codeBase, parts[0])
}
/** Every directory and file of the copy (links and special files refuse; bounded). */
function copyEntries(root, api) {
  const dirs = [root]; const files = []; const stack = [root]
  while (stack.length) {
    const d = stack.pop()
    for (const e of readdirSync(d)) {
      const p = api.join(d, e); const st = lstatSync(p)
      if (st.isSymbolicLink()) refuse('NATIVE_INSTALL.COPY_HAS_A_LINK')
      if (st.isDirectory()) { dirs.push(p); stack.push(p) } else if (st.isFile()) files.push(p); else refuse('NATIVE_INSTALL.COPY_HAS_A_SPECIAL_FILE')
      if (dirs.length + files.length > MAX_COPY_ENTRIES) refuse('NATIVE_INSTALL.COPY_TOO_LARGE')
    }
  }
  return [...dirs, ...files]
}

/**
 * Install the reviewed record into a NEW version directory, from a REBUILD in an admin-only staging directory, RUNNING FROM THE INSTALLED PINNED dh3-code COPY (no git, no checkout).
 * @param {{recordFile:string, recordSha256:string, closureDigest:string}} o
 * @returns {{dry_run:boolean, target:string, reviewed_ref:string, record_sha256:string, files:string[], staging_leftovers?:string[]}}
 */
export function install({ recordFile, recordSha256, closureDigest }, { machine = null, moduleFile = fileURLToPath(import.meta.url), execPath = process.execPath, collect = collectAcl, dryRun = false, layout = defaultLayout, run = defaultRun, env = process.env, execArgv = process.execArgv, closure = closureIdentity } = {}) {
  if (!dryRun) {
    const np = nodeEnvironmentProblem(env, execArgv); if (np !== null) refuse('NATIVE_INSTALL.NODE_ENVIRONMENT_REFUSED', `${np}; start the elevated shell with powershell.exe -NoProfile`)
    if (typeof closureDigest !== 'string' || !HEX64.test(closureDigest)) refuse('NATIVE_INSTALL.CLOSURE_DIGEST_MISSING')
  }
  const { record, text } = loadRecord(recordFile, recordSha256)
  const api = layout.api; const files = [...HELPERS.map((h) => h.file), INSTALLED_RECORD]
  const layoutOk = (root) => { for (const h of HELPERS) if (installChain(api.join(targetFor(api, root, record), h.file), root, layout) === null) refuse('NATIVE_INSTALL.LAYOUT_NOT_THE_LAUNCH_CHECK_LAYOUT') }
  const result = (root) => ({ dry_run: dryRun, target: targetFor(api, root, record), reviewed_ref: record.reviewed_ref, record_sha256: recordSha256, files })
  if (dryRun) { const root = nativeInstallRoot(env); layoutOk(root); if (existsSync(targetFor(api, root, record))) refuse('NATIVE_INSTALL.TARGET_EXISTS'); return result(root) }
  // 0. BEFORE ANY CHILD PROCESS (machineFacts and every collectAcl start powershell.exe/reg.exe from SYSTEMROOT): the environment's SystemRoot and windir must be the system directory of this module's own drive
  const drive = layout.drive(moduleFile); const sysDir = `${drive}\\Windows`
  if (drive === null || lc(env.SystemRoot) !== lc(sysDir) || lc(env.windir ?? env.SystemRoot) !== lc(sysDir)) refuse('NATIVE_INSTALL.SYSTEMROOT_NOT_THE_MODULE_DRIVE')
  // 1. the machine values, from HKLM: the environment must agree with them (a lying SystemRoot/ProgramFiles refuses; nothing is derived from the environment)
  const facts = (machine ?? (() => machineFacts({ moduleFile, collect })))()
  if (lc(env.ProgramFiles) !== lc(facts.programFiles)) refuse('NATIVE_INSTALL.ENVIRONMENT_NOT_THE_MACHINE')
  const installRoot = api.join(facts.programFiles, ...NATIVE_INSTALL_RELATIVE)
  // 2. this very module must be the installed pinned copy, run by the pinned Node, both admin-only
  const copy = installedCopyRoot(moduleFile, api.join(facts.programFiles, ...CODE_DIR), api); if (copy === null) refuse('NATIVE_INSTALL.NOT_RUN_FROM_THE_INSTALLED_CODE')
  const nodeExe = api.join(facts.programFiles, ...NODE_DIR, 'node.exe'); if (lc(execPath) !== lc(nodeExe)) refuse('NATIVE_INSTALL.NOT_THE_PINNED_NODE')
  const nodeAcl = chainProblems([nodeExe, ...ancestorsBelowRoot(nodeExe, api)], collect); if (nodeAcl.length) refuse('NATIVE_INSTALL.NODE_ACL', nodeAcl[0])
  // 3. the copy: every directory and file admin-only, its closure identity equal to the digest the owner copied from the merged PR and to its own manifest
  if (api.basename(copy) !== record.reviewed_ref) refuse('NATIVE_INSTALL.COPY_NOT_THE_RECORDED_REVIEW')
  const entries = copyEntries(copy, api); const copyAcl = aclChunked([...ancestorsBelowRoot(copy, api), ...entries], collect); if (copyAcl.length) refuse('NATIVE_INSTALL.COPY_ACL', copyAcl[0])
  const id = closure(copy); if (!id?.files || id.digest == null || Object.values(id.files).some((d) => d === 'SYMLINK' || d === 'MISSING')) refuse('NATIVE_INSTALL.COPY_UNREADABLE')
  if (id.digest !== closureDigest) refuse('NATIVE_INSTALL.CLOSURE_DIGEST_MISMATCH')
  const mf = api.join(copy, MANIFEST_FILE); let manifest; try { manifest = regularFile(mf) === null ? null : JSON.parse(readFileSync(mf, 'utf8')) } catch { manifest = null }
  if (manifest === null || manifest.kind !== 'dh3-worker-code' || manifest.reviewed_ref !== record.reviewed_ref || manifest.closure_digest !== id.digest) refuse('NATIVE_INSTALL.COPY_MANIFEST_MISMATCH')
  const sources = HELPERS.map((h) => { const f = api.join(copy, ...h.source.split('/')); if (regularFile(f) === null) refuse(`NATIVE_INSTALL.COPY_SOURCE_MISSING:${h.id}`); const bytes = readFileSync(f); return { ...h, bytes, blob_oid: gitBlobId(bytes), raw_sha256: sha256(bytes), lf_sha256: lfDigest(bytes) } })
  if (!sources.every((s, i) => s.blob_oid === record.sources[i].blob_oid && s.raw_sha256 === record.sources[i].raw_sha256 && s.lf_sha256 === record.sources[i].lf_sha256)) refuse('NATIVE_INSTALL.SOURCES_NOT_THE_RECORDED_ONES')
  layoutOk(installRoot); const target = targetFor(api, installRoot, record)
  if (existsSync(target)) refuse('NATIVE_INSTALL.TARGET_EXISTS')
  const parent = api.dirname(installRoot)
  if (!existsSync(parent) || !statSync(parent).isDirectory()) refuse('NATIVE_INSTALL.PARENT_MISSING')
  const rt = record.toolchain; const staged = new Created(); const made = new Created()
  try {
    if (!existsSync(installRoot)) mkdirNew(made, installRoot, 'NATIVE_INSTALL.BASE_APPEARED') // not recursive: only dh3-native
    const base = chainProblems([parent, installRoot], collect, { inheritableAt: 1 }); if (base.length) refuse('NATIVE_INSTALL.BASE_ACL', base[0])
    const measureRecorded = () => measureToolchain({ csc: rt.csc.path, cscSha256: rt.csc.sha256, refDir: rt.reference_dir })
    const tcAcl = aclChunked(toolchainPaths(rt, api), collect); if (tcAcl.length) refuse('NATIVE_INSTALL.TOOLCHAIN_ACL', tcAcl[0])
    const staging = api.join(installRoot, `stage-${record.reviewed_ref}`); const tmp = api.join(staging, 'tmp')
    mkdirNew(staged, staging, 'NATIVE_INSTALL.STAGING_EXISTS'); mkdirNew(staged, tmp, 'NATIVE_INSTALL.STAGING_EXISTS')
    const sp = chainProblems([parent, installRoot, staging], collect); if (sp.length) refuse('NATIVE_INSTALL.STAGING_ACL', sp[0])
    if (!sameToolchain(measureRecorded(), rt)) refuse('NATIVE_INSTALL.TOOLCHAIN_NOT_THE_RECORDED_ONE') // immediately before use
    const built = buildPass(staging, sources, rt, run, { tmp, env, made: staged, extra: ['tmp'] })
    const bytes = HELPERS.map((h, i) => { const o = built[h.id]; if (o.sha256 !== record.outputs[i].sha256 || o.size !== record.outputs[i].size) refuse(`NATIVE_INSTALL.STAGED_OUTPUT_MISMATCH:${h.id}`); return o.bytes })
    mkdirNew(made, target, 'NATIVE_INSTALL.TARGET_APPEARED') // not recursive: a target created meanwhile by anyone else is never reused
    const tp = chainProblems([parent, installRoot, target], collect); if (tp.length) refuse('NATIVE_INSTALL.TARGET_ACL', tp[0])
    HELPERS.forEach((h, i) => made.file(api.join(target, h.file), bytes[i]))
    made.file(api.join(target, INSTALLED_RECORD), text)
    const after = targetProblems(api, target, record, text); if (after.length) refuse('NATIVE_INSTALL.POST_WRITE', after[0])
    const acl = chainProblems(chainPaths(api, installRoot, record), collect); if (acl.length) refuse('NATIVE_INSTALL.INSTALLED_ACL', acl[0])
    return { ...result(installRoot), staging_leftovers: staged.cleanup() }
  } catch (e) { throw withLeftovers(e, [...staged.cleanup(), ...made.cleanup()]) }
}

const chunked = (name, v) => (v.match(/.{1,56}/g) ?? ['']).map((x, i) => `  ${name} ${i ? '+=' : '='} '${x}'`)
/** The exact elevated install command as ONE guarded PowerShell block of short lines (nothing here runs it). guardLines() comes from infra/accounts.mjs and checks (accidents only, see its own scope note): the Windows folder from two machine sources (known-folder API and HKLM) against SystemRoot and windir, no NODE_, OPENSSL_ or SSL_CERT_ variable, ProgramFiles from the known-folder API against the environment, and the pinned node.exe digest. The extra OPENSSL and SSL_CERT guard and the elevation check below are this block's own and repeat/extend it (the elevation check uses the BUILT-IN role, never a localized name). */
export function installPlanLines({ record, recordFile, recordSha256, closureDigest }) {
  if (!hexOk(recordSha256) || !hexOk(closureDigest)) refuse('NATIVE_PLAN.DIGEST_INVALID')
  if (!absoluteCanonical(recordFile) || /['`$]/.test(recordFile)) refuse('NATIVE_PLAN.RECORD_PATH_INVALID')
  return ['# dh3 native helpers: owner install. ELEVATED PowerShell, started as',
    '# powershell.exe -NoProfile ideally from a SEPARATE administrator account:',
    '# a window started from your own session inherits that session.',
    '# Paste ALL of it: one block. A failure stops it.',
    '& {', "  $ErrorActionPreference = 'Stop'", '  Set-StrictMode -Version 2', ...guardLines(),
    '  $ev = Get-ChildItem Env: | Where-Object {', "    $_.Name -like 'OPENSSL_*' -or $_.Name -like 'SSL_CERT_*'", '  }', "  if ($ev) { throw 'OPENSSL_* or SSL_CERT_* variable is set' }",
    '  $wp = [Security.Principal.WindowsPrincipal]::new(', '    [Security.Principal.WindowsIdentity]::GetCurrent())', '  $ra = [Security.Principal.WindowsBuiltInRole]::Administrator', "  if (-not $wp.IsInRole($ra)) { throw 'not elevated' }",
    `  $tool = "$pb\\dh3-code\\${record.reviewed_ref}"`, "  $tool += '\\scripts\\developer-harness-v3\\infra\\native-helpers.mjs'",
    "  if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) {", "    throw 'installed tool missing'", '  }',
    ...chunked('$rec', recordFile), `  $rsh = '${recordSha256}'`, `  $cd = '${closureDigest}'`,
    "  $a = @('install', '--record', $rec)", "  $a += @('--record-sha256', $rsh)", "  $a += @('--closure-digest', $cd)", '  & $node $tool @a', "  if ($LASTEXITCODE -ne 0) { throw 'install failed' }", '}']
}

/** Read-only check of an installed version. @returns {{ok:boolean, target:string, problems:string[], outputs?:object[]}} */
export function verifyInstalled({ reviewedRef, recordSha256 }, { installRoot = nativeInstallRoot(), collect = collectAcl, layout = defaultLayout } = {}) {
  if (typeof reviewedRef !== 'string' || !FULL_SHA.test(reviewedRef)) refuse('NATIVE_VERIFY.REVIEWED_REF_NOT_FULL_SHA')
  if (typeof recordSha256 !== 'string' || !HEX64.test(recordSha256)) refuse('NATIVE_RECORD.SHA256_MISSING')
  const api = layout.api; const target = api.join(installRoot, reviewedRef)
  if (!existsSync(target)) return { ok: false, target, problems: ['VERIFY.NOT_INSTALLED'] }
  const f = api.join(target, INSTALLED_RECORD); const st = regularFile(f)
  if (st === null || st.size > MAX_RECORD_BYTES) return { ok: false, target, problems: ['VERIFY.RECORD_MISSING'] }
  const text = readFileSync(f); if (sha256(text) !== recordSha256) return { ok: false, target, problems: ['VERIFY.RECORD_DIGEST_MISMATCH'] }
  let record; try { record = parseRecord(text.toString('utf8')) } catch (e) { return { ok: false, target, problems: [`VERIFY.${e.code ?? 'RECORD_MALFORMED'}`] } }
  if (record.reviewed_ref !== reviewedRef) return { ok: false, target, problems: ['VERIFY.RECORD_FOR_ANOTHER_REF'] }
  const problems = targetProblems(api, target, record, text)
  for (const h of HELPERS) if (installChain(api.join(target, h.file), installRoot, layout) === null) problems.push(`VERIFY.LAYOUT:${h.file}`)
  problems.push(...chainProblems(chainPaths(api, installRoot, record), collect))
  return { ok: problems.length === 0, target, problems, outputs: record.outputs }
}

/** The policy values for a reviewed record: `native_helpers` (install paths, output digests) and `worker.native_job_helper_sha256`. */
export function pinsFor({ recordFile, recordSha256 }, { installRoot = nativeInstallRoot() } = {}) {
  const { record } = loadRecord(recordFile, recordSha256)
  const target = path.win32.join(installRoot, record.reviewed_ref)
  const native_helpers = Object.fromEntries(HELPERS.map((h, i) => [h.id, { path: path.win32.join(target, h.file), sha256: record.outputs[i].sha256 }]))
  return { reviewed_ref: record.reviewed_ref, record_sha256: recordSha256, native_helpers, worker: { native_job_helper_sha256: native_helpers.job.sha256 } }
}

// ---------------------------------------------------------------- command line
const SPECS = { build: { value: ['--pins-ref', '--csc', '--csc-sha256', '--ref-dir', '--out', '--compiler-set-sha256'], flag: [] }, install: { value: ['--record', '--record-sha256', '--closure-digest'], flag: ['--dry-run'] },
  verify: { value: ['--reviewed-ref', '--record-sha256'], flag: [] }, plan: { value: ['--record', '--record-sha256', '--closure-digest'], flag: [] }, pins: { value: ['--record', '--record-sha256'], flag: [] } }
/** Strict: an unknown flag, a repeated flag or a missing value is a refusal. @returns {Map<string,string|true>|null} */
export function parseArgs(argv, spec) {
  const m = new Map()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (spec.flag.includes(a)) { if (m.has(a)) return null; m.set(a, true); continue }
    if (!spec.value.includes(a) || m.has(a) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) return null
    m.set(a, argv[++i])
  }
  return m
}

export function main(argv, { log = console.log, platform = process.platform } = {}) {
  const cmd = argv[0]; const spec = SPECS[cmd]
  if (!spec) { log('usage: native-helpers.mjs build|plan|install|verify|pins (see the header of this file); install: elevated powershell.exe -NoProfile, pinned node, installed dh3-code copy, --closure-digest'); return 2 }
  const a = parseArgs(argv.slice(1), spec); if (a === null) { log(JSON.stringify({ ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' })); return 2 }
  const need = (...names) => names.every((n) => typeof a.get(n) === 'string')
  try {
    if (cmd !== 'pins' && cmd !== 'plan' && !(cmd === 'install' && a.has('--dry-run')) && platform !== 'win32') { log(JSON.stringify({ ok: false, code: 'NATIVE_HELPERS.WINDOWS_ONLY' })); return 2 }
    if (cmd === 'build') {
      if (!need('--pins-ref', '--csc', '--csc-sha256', '--ref-dir', '--out')) { log(JSON.stringify({ ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' })); return 2 }
      const r = build({ pinsRef: a.get('--pins-ref'), csc: a.get('--csc'), cscSha256: a.get('--csc-sha256'), refDir: a.get('--ref-dir'), out: a.get('--out'), compilerSetSha256: a.get('--compiler-set-sha256') ?? null })
      log(JSON.stringify({ ok: true, out: r.out, record: r.record_file, record_sha256: r.record_sha256, reviewed_ref: r.record.reviewed_ref, outputs: r.record.outputs }, null, 2)); return 0
    }
    if (cmd === 'plan') {
      if (!need('--record', '--record-sha256', '--closure-digest')) { log(JSON.stringify({ ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' })); return 2 }
      const { record } = loadRecord(a.get('--record'), a.get('--record-sha256'))
      log(installPlanLines({ record, recordFile: a.get('--record'), recordSha256: a.get('--record-sha256'), closureDigest: a.get('--closure-digest') }).join('\n')); return 0
    }
    if (cmd === 'install' || cmd === 'pins') {
      if (!need('--record', '--record-sha256')) { log(JSON.stringify({ ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' })); return 2 }
      const o = { recordFile: a.get('--record'), recordSha256: a.get('--record-sha256') }
      log(JSON.stringify({ ok: true, ...(cmd === 'install' ? install({ ...o, closureDigest: a.get('--closure-digest') }, { dryRun: a.has('--dry-run') }) : pinsFor(o)) }, null, 2)); return 0
    }
    if (!need('--reviewed-ref', '--record-sha256')) { log(JSON.stringify({ ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' })); return 2 }
    const v = verifyInstalled({ reviewedRef: a.get('--reviewed-ref'), recordSha256: a.get('--record-sha256') }); log(JSON.stringify(v, null, 2)); return v.ok ? 0 : 1
  } catch (e) { log(JSON.stringify({ ok: false, code: e instanceof InstallError ? e.code : 'NATIVE_HELPERS.UNEXPECTED_ERROR', ...(e?.detail ? { detail: e.detail } : {}), ...(!(e instanceof InstallError) && typeof e?.code === 'string' ? { detail: e.code } : {}), ...(Array.isArray(e?.leftovers) && e.leftovers.length ? { leftovers: e.leftovers } : {}) })); return 1 }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
