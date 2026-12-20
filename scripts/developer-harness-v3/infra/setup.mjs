// Developer Harness V3 (D3.3) — idempotent, user-scope installation of the free VM runtime and the pinned worker artifacts.
//
// Requires NO administrator rights and installs NO driver, service, network adapter or host-wide setting: QEMU comes from the official
// MSYS2 package repository into a private directory, the base disk and the Claude Linux binary are fetched by the HOST and verified against
// the pins in artifacts.json. Enabling the Windows Hypervisor Platform accelerator (admin + reboot) is an owner-only action this script only
// REPORTS. --dry-run performs no network access and no writes. --rollback removes exactly the paths recorded in the manifest, all inside the root.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWriteJson, readJsonState } from '../lib/atomic.mjs'
import { isInside, layout } from './layout.mjs'

export const ARTIFACTS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'artifacts.json')
export const loadArtifacts = (file = ARTIFACTS_PATH) => JSON.parse(readFileSync(file, 'utf8'))

/** SRI string (sha512-<base64>) or a hex digest → {alg, hex}. */
export function parseDigest(a) {
  if (typeof a.integrity === 'string') {
    const m = /^(sha256|sha512)-([A-Za-z0-9+/=]+)$/.exec(a.integrity)
    if (!m) throw new Error('ARTIFACT.BAD_INTEGRITY')
    return { alg: m[1], hex: Buffer.from(m[2], 'base64').toString('hex') }
  }
  if (typeof a.sha512 === 'string' && /^[0-9a-f]{128}$/.test(a.sha512)) return { alg: 'sha512', hex: a.sha512 }
  if (typeof a.sha256 === 'string' && /^[0-9a-f]{64}$/.test(a.sha256)) return { alg: 'sha256', hex: a.sha256 }
  return null
}

export function fileDigest(file, alg) {
  const h = createHash(alg); h.update(readFileSync(file)); return h.digest('hex')
}

/** Streaming download with a hard byte cap and an on-the-fly digest; the file only appears at `dest` after the digest matched. */
export async function fetchVerified(url, dest, { alg, hex, maxBytes, fetchImpl = fetch }) {
  if (!/^https:\/\//.test(url)) throw new Error('ARTIFACT.URL_NOT_HTTPS')
  if (existsSync(dest) && hex && fileDigest(dest, alg) === hex) return { fetched: false }
  mkdirSync(path.dirname(dest), { recursive: true })
  // Redirects are followed manually so an https→http downgrade is refused BEFORE any request is sent to the downgraded URL. Bounded time.
  let res; let cur = url
  for (let hop = 0; ; hop += 1) {
    res = await fetchImpl(cur, { redirect: 'manual', signal: AbortSignal.timeout(30 * 60000) })
    if (res.status < 300 || res.status >= 400) break
    const loc = res.headers?.get?.('location')
    if (!loc || hop >= 5) throw new Error('ARTIFACT.REDIRECT_INVALID')
    cur = new URL(loc, cur).toString()
    if (!/^https:\/\//.test(cur)) throw new Error('ARTIFACT.REDIRECT_NOT_HTTPS')
  }
  if (!res.ok || !res.body) throw new Error(`ARTIFACT.HTTP_${res.status}`)
  const tmp = `${dest}.partial`
  const h = createHash(alg ?? 'sha256'); let n = 0
  // Synchronous fd: on any failure the partial file is closed and removed deterministically (a lazily-opened stream could recreate it).
  const fd = openSync(tmp, 'w')
  try {
    for await (const chunk of res.body) {
      n += chunk.length
      if (n > maxBytes) throw new Error('ARTIFACT.TOO_LARGE')
      h.update(chunk)
      writeSync(fd, chunk)
    }
    fsyncSync(fd); closeSync(fd)
  } catch (e) { try { closeSync(fd) } catch { /* already closed */ } rmSync(tmp, { force: true }); throw e }
  const got = h.digest('hex')
  if (hex && got !== hex) { rmSync(tmp, { force: true }); throw new Error('ARTIFACT.DIGEST_MISMATCH') }
  renameSync(tmp, dest)
  return { fetched: true, digest: got, bytes: n }
}

/** Parse `gpg --status-fd 1 --verify` output. VALIDSIG's last field is the PRIMARY key fingerprint. */
export function parseGpgStatus(text) {
  const lines = String(text).split(/\r?\n/)
  const valid = lines.find((l) => l.startsWith('[GNUPG:] VALIDSIG '))
  const bad = lines.some((l) => /^\[GNUPG:\] (BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|KEYREVOKED|NO_PUBKEY)/.test(l))
  if (!valid || bad) return { ok: false }
  const f = valid.split(' ')
  return { ok: true, signing_fpr: f[2], primary_fpr: f[f.length - 1] }
}

function gpgExe() {
  for (const c of ['C:\\Program Files\\Git\\usr\\bin\\gpg.exe', '/usr/bin/gpg']) if (existsSync(c)) return c
  return null
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout ?? 600000, windowsHide: true, env: opts.env, cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024 })
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', error: r.error?.code }
}

function record(L, entry) {
  const m = readJsonState(L.manifest, (v) => v && Array.isArray(v.created))
  const created = m.ok ? m.value.created : []
  if (!created.includes(entry)) created.push(entry)
  atomicWriteJson(L.manifest, { schema: 'patelrep.developer-harness-v3.d33-setup-manifest', created })
}

/** The minimal environment for MSYS2/pacman: never the owner's full environment. */
function msysEnv(L) {
  return { SYSTEMROOT: process.env.SYSTEMROOT, SYSTEMDRIVE: process.env.SYSTEMDRIVE, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, MSYSTEM: 'UCRT64', CHERE_INVOKING: '1', MSYS2_PATH_TYPE: 'minimal', HOME: path.join(L.msys2, 'home', 'dh3'), PATH: [path.join(L.msys2, 'usr', 'bin'), path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32')].join(';') }
}

const PKG_NAME = /^mingw-w64-ucrt-x86_64-[a-z0-9][a-z0-9+._-]*$/
const PKG_VERSION = /^[0-9][0-9a-z.+_]*-[0-9]+$/
/** The pinned MSYS2 package files, validated before any network access: an https URL whose file name is exactly `<name>-<version>-any.pkg.tar.zst`, hex sha256 pins for the file and its signature. */
export function pinnedPackageFiles(artifacts) {
  const list = artifacts?.msys2_package_files
  if (!Array.isArray(list) || !list.length) throw new Error('SETUP.NO_PACKAGE_PINS')
  return list.map((f) => {
    const file = `${f?.name}-${f?.version}-any.pkg.tar.zst`
    let u = null; try { u = new URL(f.url) } catch { /* refused below */ }
    if (!PKG_NAME.test(String(f?.name)) || !PKG_VERSION.test(String(f?.version)) || !u || u.protocol !== 'https:' || path.posix.basename(u.pathname) !== file
      || !/^[0-9a-f]{64}$/.test(String(f.sha256)) || !/^[0-9a-f]{64}$/.test(String(f.sig_sha256)) || !Number.isInteger(f.max_bytes) || f.max_bytes <= 0) throw new Error(`SETUP.BAD_PACKAGE_PIN:${String(f?.name).slice(0, 80)}`)
    return { name: f.name, version: f.version, url: f.url, file, sha256: f.sha256, sig_sha256: f.sig_sha256, max_bytes: f.max_bytes }
  })
}

/** Whether pacman's local database records EXACTLY the pinned version of every pinned package (reads files; executes nothing). */
export const pinnedPackagesInstalled = (L, files) => files.every((f) => existsSync(path.join(L.msys2, 'var', 'lib', 'pacman', 'local', `${f.name}-${f.version}`, 'desc')))

const QEMU_PIN_FILES = Object.freeze(['qemu-system-x86_64.exe', 'qemu-img.exe'])
/** The pinned QEMU executables ({file, sha256, bytes}): EXACTLY the two file names, a 64-hex sha256 and a positive integer size each; anything else is refused (fail closed). */
export function qemuBinaryPins(artifacts) {
  const q = artifacts?.qemu_binaries
  if (!q || typeof q !== 'object' || Array.isArray(q) || Object.keys(q).length !== QEMU_PIN_FILES.length || !QEMU_PIN_FILES.every((f) => Object.hasOwn(q, f))) throw new Error('SETUP.NO_QEMU_BINARY_PIN')
  return QEMU_PIN_FILES.map((file) => {
    const p = q[file]
    if (!p || typeof p !== 'object' || !/^[0-9a-f]{64}$/.test(String(p.sha256)) || !Number.isInteger(p.bytes) || p.bytes <= 0) throw new Error('SETUP.NO_QEMU_BINARY_PIN')
    return Object.freeze({ file, sha256: p.sha256, bytes: p.bytes })
  })
}

/**
 * Whether the installed QEMU executables are byte-identical to their pins (size first, then sha256). Reads files only; executes nothing. `only` limits the check to one pinned file name.
 * code: NO_QEMU_BINARY_PIN | QEMU_BINARY_ABSENT:<file> | QEMU_BINARY_DIGEST_MISMATCH:<file> (callers add their own prefix); observed: file -> sha256 (or size:<n> when the size already differs).
 */
export function verifyQemuBinaries(L, artifacts = loadArtifacts(), { only = null } = {}) {
  let pins; try { pins = qemuBinaryPins(artifacts) } catch { return { ok: false, code: 'NO_QEMU_BINARY_PIN', observed: {} } }
  if (only !== null && !pins.some((p) => p.file === only)) return { ok: false, code: 'NO_QEMU_BINARY_PIN', observed: {} }
  const observed = {}
  for (const p of pins) {
    if (only !== null && p.file !== only) continue
    const f = p.file === 'qemu-system-x86_64.exe' ? L.qemu : (L.qemuImg ?? path.join(path.dirname(L.qemu), p.file))
    let st = null; try { st = statSync(f) } catch { /* absent */ }
    if (!st?.isFile()) return { ok: false, code: `QEMU_BINARY_ABSENT:${p.file}`, observed }
    let got = null; try { if (st.size === p.bytes) got = fileDigest(f, 'sha256') } catch { /* unreadable counts as a mismatch */ }
    observed[p.file] = got ?? `size:${st.size}`
    if (got !== p.sha256) return { ok: false, code: `QEMU_BINARY_DIGEST_MISMATCH:${p.file}`, observed }
  }
  return { ok: true, code: null, observed }
}

/** The bash steps that install the verified local package files; dependencies come from the synced repository. A path that could break the quoting is refused. */
export function packageInstallSteps(L, files) {
  const q = (p) => { const s = p.replace(/\\/g, '/'); if (/['\n\r]/.test(s)) throw new Error('SETUP.UNSAFE_PACKAGE_PATH'); return `'${s}'` }
  return ['true', 'pacman-key --init && pacman-key --populate msys2', 'pacman -Sy --noconfirm', `pacman -U --noconfirm --needed ${files.map((f) => q(path.join(L.downloads, f.file))).join(' ')}`]
}

export function plan(L, artifacts) {
  return [
    `download+verify ${artifacts.artifacts.msys2_base.url} (GPG ${artifacts.artifacts.msys2_base.gpg_fingerprint})`,
    `extract MSYS2 base into ${L.msys2} (user scope; no admin, no PATH change)`,
    `pacman (signature-checked) install of the PINNED package files (sha256 verified first): ${pinnedPackageFiles(artifacts).map((f) => `${f.name} ${f.version}`).join(', ')}`,
    'verify qemu-system-x86_64.exe and qemu-img.exe against their sha256 + size pins (qemu_binaries) before either is run',
    `download+verify ${artifacts.artifacts.debian_image.url} -> ${L.baseImage} (sha512 pinned)`,
    `download+verify ${artifacts.artifacts.claude_linux_x64.url} -> ${L.claudePackage} (npm integrity pinned)`,
    'report Windows Hypervisor Platform state (enabling it is an OWNER-ONLY admin+reboot action; never performed here)',
  ]
}

export async function setup({ root, dryRun = false, log = console.log, artifacts = loadArtifacts() } = {}) {
  const L = layout(root)
  if (dryRun) { for (const s of plan(L, artifacts)) log(`[dry-run] ${s}`); return { ok: true, dryRun: true } }
  mkdirSync(L.root, { recursive: true }); record(L, L.root)
  const A = artifacts.artifacts
  const pkgs = pinnedPackageFiles(artifacts) // validated before any network access
  const bash = path.join(L.msys2, 'usr', 'bin', 'bash.exe')
  // 1. MSYS2 base archive, verified by detached GPG signature against the pinned primary fingerprint (only while the base is not extracted).
  const sfx = path.join(L.downloads, path.basename(new URL(A.msys2_base.url).pathname))
  if (!existsSync(bash)) {
    await fetchVerified(A.msys2_base.url, sfx, { alg: 'sha256', hex: null, maxBytes: A.msys2_base.max_bytes })
    await fetchVerified(A.msys2_base.sig_url, `${sfx}.sig`, { alg: 'sha256', hex: null, maxBytes: 65536 })
    record(L, L.downloads)
    const gpg = gpgExe(); if (!gpg) throw new Error('SETUP.GPG_UNAVAILABLE')
    mkdirSync(L.gnupg, { recursive: true }); record(L, L.gnupg)
    const genv = { ...msysEnv(L), GNUPGHOME: L.gnupg }
    // Git-for-Windows gpg cannot start dirmngr, so the key is fetched over HKPS by Node and imported. Safe regardless of what the keyserver
    // returns: acceptance below requires a VALIDSIG whose PRIMARY fingerprint equals the pinned one, which no other key can produce.
    const keyFile = path.join(L.gnupg, 'msys2-signing-key.asc')
    await fetchVerified(`https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x${A.msys2_base.gpg_fingerprint}`, keyFile, { alg: 'sha256', hex: null, maxBytes: 262144 })
    const imp = run(gpg, ['--batch', '--import', keyFile], { env: genv, timeout: 60000 })
    // gpg exits 2 when third-party certifications on the key cannot be checked; that is not a failure of the import. The VALIDSIG check is the gate.
    if (imp.code !== 0 && imp.code !== 2) throw new Error('SETUP.GPG_KEY_IMPORT_FAILED')
    const ver = run(gpg, ['--batch', '--status-fd', '1', '--verify', `${sfx}.sig`, sfx], { env: genv })
    const st = parseGpgStatus(ver.out)
    if (!st.ok || st.primary_fpr !== A.msys2_base.gpg_fingerprint) throw new Error('SETUP.MSYS2_SIGNATURE_INVALID')
    log(`MSYS2 archive signature valid (primary ${st.primary_fpr}); sha256 ${fileDigest(sfx, 'sha256')}`)
    // 2. Extract (7-Zip SFX) into the private runtime directory.
    const parent = path.dirname(L.msys2); mkdirSync(parent, { recursive: true }); record(L, parent)
    const x = run(sfx, ['-y', `-o${parent}`], { timeout: 600000 })
    if (x.code !== 0 || !existsSync(bash)) throw new Error('SETUP.MSYS2_EXTRACT_FAILED')
  }
  // 3. QEMU from the PINNED package files, never the repository's latest. Runs whenever pacman's database lacks the exact pinned version, so a
  //    drifted or broken install (2026-12-18: 11.2.0-1 did not start) is replaced in place. Each file and its signature match their sha256 pins
  //    before pacman sees them; pacman also checks the signature. Refuse if the shipped pacman.conf disabled package signatures.
  if (!pinnedPackagesInstalled(L, pkgs)) {
    const conf = readFileSync(path.join(L.msys2, 'etc', 'pacman.conf'), 'utf8')
    if (/^\s*SigLevel\s*=.*\bNever\b/m.test(conf)) throw new Error('SETUP.PACMAN_SIGNATURES_DISABLED')
    mkdirSync(L.downloads, { recursive: true }); record(L, L.downloads)
    for (const f of pkgs) {
      const dest = path.join(L.downloads, f.file)
      const r = await fetchVerified(f.url, dest, { alg: 'sha256', hex: f.sha256, maxBytes: f.max_bytes })
      await fetchVerified(`${f.url}.sig`, `${dest}.sig`, { alg: 'sha256', hex: f.sig_sha256, maxBytes: 65536 })
      log(`${f.name} ${f.version}: ${r.fetched ? 'downloaded and' : 'already present,'} sha256 verified`)
    }
    const env = msysEnv(L)
    for (const s of packageInstallSteps(L, pkgs)) {
      const r = run(bash, ['-lc', s], { env, timeout: 1800000 })
      if (r.code !== 0) throw new Error(`SETUP.MSYS2_STEP_FAILED:${s.split(' ')[0]}`)
    }
    if (!pinnedPackagesInstalled(L, pkgs)) throw new Error('SETUP.PINNED_PACKAGES_NOT_INSTALLED')
  }
  // The executables must equal their pins BEFORE any of them runs (not even --version). `pacman -U --needed` cannot repair a mismatch of an installed
  // version (the pinned version is already installed, so it is skipped): the fix is to remove the runtime directory and run setup again.
  const qb = verifyQemuBinaries(L, artifacts); if (!qb.ok) throw new Error(`SETUP.${qb.code}`)
  const qv = run(L.qemu, ['--version'])
  if (qv.code !== 0) throw new Error('SETUP.QEMU_NOT_RUNNABLE')
  if (!qv.out.split(/\r?\n/)[0].includes(`version ${artifacts.qemu_version}`)) throw new Error(`SETUP.QEMU_VERSION_DRIFT:${qv.out.split(/\r?\n/)[0].slice(0, 80)}`)
  log(qv.out.split(/\r?\n/)[0])
  // 4. Worker base disk and the Claude Linux binary: fetched by the host, digest-pinned.
  mkdirSync(L.images, { recursive: true }); record(L, L.images)
  for (const [key, dest] of [['debian_image', L.baseImage], ['claude_linux_x64', L.claudePackage]]) {
    const d = parseDigest(A[key]); if (!d) throw new Error(`SETUP.NO_PIN:${key}`)
    const r = await fetchVerified(A[key].url, dest, { ...d, maxBytes: A[key].max_bytes })
    log(`${key}: ${r.fetched ? 'downloaded and' : 'already present,'} ${d.alg} verified`)
  }
  return { ok: true, qemuVersion: qv.out.split(/\r?\n/)[0] }
}

/** Remove exactly what the manifest recorded, deepest first, refusing anything outside the root. Owner WSL/Docker/settings are never touched. */
export function rollback({ root, dryRun = false, log = console.log } = {}) {
  const L = layout(root)
  const m = readJsonState(L.manifest, (v) => v && Array.isArray(v.created) && v.created.every((x) => typeof x === 'string'))
  if (!m.ok) return { ok: false, code: m.code }
  const targets = [...m.value.created].sort((a, b) => b.length - a.length)
  for (const t of targets) {
    if (!isInside(L.root, t)) { log(`refusing to remove outside root: ${t}`); return { ok: false, code: 'ROLLBACK.OUTSIDE_ROOT' } }
  }
  for (const t of targets) { log(`${dryRun ? '[dry-run] ' : ''}remove ${t}`); if (!dryRun && existsSync(t)) rmSync(t, { recursive: true, force: true }) }
  return { ok: true, removed: targets.length }
}

export const sizeOf = (f) => (existsSync(f) ? statSync(f).size : 0)
