// Developer Harness V3 (D3.9-C, remediated D3.9-R A5) — TRUSTED RUNTIME AND CLOSURE VALIDATION. A live controller must run exactly the runtime and exactly the code the owner pinned; this module is the pure check (no
// network, no process, no credential). The PIN itself is owner data (it belongs to the signed policy, G-OWNER-SIGNER-IDENTITY / the dh3 closure re-pin): nothing here supplies one, and an absent pin is a refusal.
// Review SEC-05 / TRU-5: the former DENY-lists were bypassable (`-r`, `--env-file`, `--snapshot-blob`, `-e`, `--expose-internals`, OPENSSL_CONF, proxies, NODE_ICU_DATA, SSL_CERT_FILE ...). Everything is now POSITIVE:
//   pin       exactly { node_version, exec_path, exec_sha256, exec_argv, env_allow, closure:{paths, digest} } — a missing, unknown or ill-typed field refuses (no ambiguous configuration);
//   runtime   Node version, executable path AND the sha256 of the executable's RAW BYTES equal the pin; the executable is a regular file, not a link / reparse point;
//   argv      process.execArgv must EQUAL the pinned list (default: empty) — any other option, short or long, is refused;
//   env       every variable name must be in BASE_ENV_ALLOW or the pinned `env_allow`; the known code-injecting / mode names stay refused even if someone pins them; D3.9-R2 (N-8): the VALUES of the executable-
//             resolution names (VALUE_PINNED_ENV) must equal the pinned `env_values`, PATH must be absolute entries only, loader-injection names (LD_*, DYLD_*, ...) are refused unconditionally;
//   closure   sha256 over the RAW BYTES of every file below the pinned paths (no newline normalization); a symlink / junction, a hard-linked file, a non-regular file or a missing path changes or refuses it.
// ASSURANCE: this VERIFIES files at check time. It does NOT enforce that the file executed later is the file verified (substitution after the check); that needs OS enforcement (an application-control policy or a launch
// from a verified handle, B-INFRA). `validateRuntime` reports `assurance: 'verified_at_check_time'` and nothing more.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

// D3.9-R2 (N-8): dynamic-loader and interpreter injection names (LD_PRELOAD / LD_AUDIT / LD_LIBRARY_PATH / every LD_* and DYLD_*, BASH_ENV, ...) are refused UNCONDITIONALLY, pinned or not. Update B (code review M-2):
// so is every name that Node, its event loop, its TLS library or its text library reads (NODE_*, UV_*, OPENSSL*, SSL*, ICU_*) and every proxy name, by PREFIX: a list of the known ones misses the next one (NODE_COMPILE_CACHE, SSLKEYLOGFILE, OPENSSL_MODULES).
// Doc 93: also the names with which the .NET runtime loads a profiler or changes its start (the native helpers and Windows PowerShell are .NET programs; they get a reduced environment, this is the second barrier).
const FORBIDDEN_ENV_PATTERN = /(^|_)(FIXTURE|HISTORICAL|SIMULATED|TEST_ACTIVATION)(_|$)|^(COR_|CORECLR_|DOTNET_|COMPLUS_|APPDOMAIN_MANAGER_)|^(NODE_|OPENSSL|SSL|UV_|ICU_)|_PROXY$|^(LD_|DYLD_)|^(BASH_ENV|ENV|PERL5OPT|PERL5LIB|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|RUBYOPT|RUBYLIB|_JAVA_OPTIONS|JAVA_TOOL_OPTIONS|GIT_EXEC_PATH|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM)$/i
/** Names a controller process may inherit without a pin entry (case-insensitive on win32). Everything else must be pinned in `env_allow`.
 *  The two (X86) names are here because every 64-bit Windows gives them to every process and a pin cannot name them: the pin's name pattern (here and in authority/contract.mjs) has no parentheses. No code of this tree reads them. */
export const BASE_ENV_ALLOW = Object.freeze(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'LANG', 'TZ', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES(X86)'])
/** D3.9-R2 (N-8): names that decide EXECUTABLE RESOLUTION — their VALUES must equal the pin (`env_values`), and PATH must consist of absolute entries only (no empty, relative or `..` entry). */
export const VALUE_PINNED_ENV = Object.freeze(['PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR'])
const PIN_KEYS = Object.freeze(['closure', 'env_allow', 'env_values', 'exec_argv', 'exec_path', 'exec_sha256', 'node_version']) // env_values: optional; absent = no value-pinned name may be present
export function unsafeSearchPath(value, platform) {
  const P = platform === 'win32' ? path.win32 : path.posix; const parts = String(value).split(platform === 'win32' ? ';' : ':')
  return parts.length === 0 || parts.some((p) => !p || !P.isAbsolute(p) || p.split(/[\\/]/).includes('..') || (platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(p)))
}
const isPlain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype

/**
 * @returns {string} sha256 over the sorted [relative path, sha256(raw bytes) | marker] list of every entry below `paths` (relative to `root`). Markers: MISSING, LINK (symlink / junction / reparse point),
 * HARDLINK (nlink > 1), NOT_REGULAR — each one changes the digest, so a pinned closure never contains them.
 */
export function closureDigest(root, paths) {
  const files = []
  const walk = (rel) => { const abs = path.join(root, rel); const r = rel.replace(/\\/g, '/'); let st; try { st = lstatSync(abs) } catch { files.push([r, 'MISSING']); return }
    if (st.isSymbolicLink()) { files.push([r, 'LINK']); return }
    if (st.isDirectory()) { for (const e of readdirSync(abs).sort()) walk(path.posix.join(r, e)); return }
    if (!st.isFile()) { files.push([r, 'NOT_REGULAR']); return }
    if (st.nlink > 1) { files.push([r, 'HARDLINK']); return }
    files.push([r, createHash('sha256').update(readFileSync(abs)).digest('hex')]) }
  for (const p of paths) walk(p); files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(files)).digest('hex')
}
/** The closure entries that can never be part of a trusted closure (links, hard links, non-regular files, missing paths). @returns {string[]} */
export function closureHazards(root, paths) {
  const out = []
  const walk = (rel) => { const abs = path.join(root, rel); let st; try { st = lstatSync(abs) } catch { out.push(`MISSING:${rel}`); return }
    if (st.isSymbolicLink()) { out.push(`LINK:${rel}`); return } if (st.isDirectory()) { for (const e of readdirSync(abs)) walk(path.join(rel, e)); return }
    if (!st.isFile()) out.push(`NOT_REGULAR:${rel}`); else if (st.nlink > 1) out.push(`HARDLINK:${rel}`) }
  for (const p of paths) walk(p); return out.map((x) => x.replace(/\\/g, '/').slice(0, 120))
}
/** sha256 of the raw bytes of a regular file that is not a link; null when it is not one. */
export function executableDigest(file) {
  try { const l = lstatSync(file); if (l.isSymbolicLink() || !l.isFile()) return null; return createHash('sha256').update(readFileSync(file)).digest('hex') } catch { return null }
}

/** @returns {string|null} a pin-shape problem */
function pinProblem(pin) {
  if (!isPlain(pin)) return 'RUNTIME.PIN_MISSING'
  for (const k of Object.keys(pin)) if (!PIN_KEYS.includes(k)) return 'RUNTIME.PIN_UNKNOWN_FIELD'
  if (typeof pin.node_version !== 'string' || !isPlain(pin.closure) || !Array.isArray(pin.closure.paths) || !/^[0-9a-f]{64}$/.test(pin.closure.digest ?? '') || Object.keys(pin.closure).sort().join() !== 'digest,paths') return 'RUNTIME.PIN_MISSING'
  if (!pin.closure.paths.every((p) => typeof p === 'string' && p && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..'))) return 'RUNTIME.PIN_MISSING'
  if (typeof pin.exec_path !== 'string') return 'RUNTIME.EXECUTABLE_PIN_MISSING'
  if (!path.win32.isAbsolute(pin.exec_path) && !path.posix.isAbsolute(pin.exec_path)) return 'RUNTIME.EXECUTABLE_PIN_NOT_ABSOLUTE' // D3.9-R2 (N-8): never resolved through a search path
  if (pin.env_values !== undefined && (!isPlain(pin.env_values) || !Object.entries(pin.env_values).every(([k, v]) => VALUE_PINNED_ENV.includes(k.toUpperCase()) && typeof v === 'string' && v.length <= 4096))) return 'RUNTIME.PIN_MISSING'
  if (typeof pin.exec_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pin.exec_sha256)) return 'RUNTIME.EXECUTABLE_DIGEST_PIN_MISSING'
  if (!Array.isArray(pin.exec_argv) || !pin.exec_argv.every((a) => typeof a === 'string') || !Array.isArray(pin.env_allow) || !pin.env_allow.every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n))) return 'RUNTIME.PIN_MISSING'
  return null
}

/** Gamma E-3: the runtime pin's shape check, for the signed-policy consumer (orchestrator/live/policy-authority.mjs). @returns {string|null} */
export const runtimePinProblem = (pin) => pinProblem(pin)

/**
 * @param {{pin:object|null, root:string, env?:object, execArgv?:string[], version?:string, execPath?:string, platform?:string}} o
 * @returns {{ok:boolean, problems:string[], assurance:'verified_at_check_time'}}
 */
export function validateRuntime({ pin, root, env = process.env, execArgv = process.execArgv, version = process.version, execPath = process.execPath, platform = process.platform }) {
  const assurance = 'verified_at_check_time'
  const pp = pinProblem(pin); if (pp) return { ok: false, problems: [pp], assurance }
  const problems = []
  if (version !== pin.node_version) problems.push(`RUNTIME.NODE_VERSION:${String(version).slice(0, 20)}`)
  const norm = (x) => (platform === 'win32' ? String(x).toLowerCase().replace(/\//g, '\\') : String(x)); if (norm(execPath) !== norm(pin.exec_path)) problems.push('RUNTIME.EXECUTABLE_NOT_PINNED')
  const dig = executableDigest(execPath); if (dig === null) problems.push('RUNTIME.EXECUTABLE_NOT_A_REGULAR_FILE'); else if (dig !== pin.exec_sha256) problems.push('RUNTIME.EXECUTABLE_DIGEST_MISMATCH')
  const argv = Array.isArray(execArgv) ? execArgv.map(String) : ['<unreadable>']
  const sameArgv = argv.length === pin.exec_argv.length && argv.every((a, i) => a === pin.exec_argv[i]) // the EXACT pinned list, in order
  if (!sameArgv) { const extra = argv.filter((a) => !pin.exec_argv.includes(a)); for (const a of extra) problems.push(`RUNTIME.OPTION_REFUSED:${a.slice(0, 30)}`); if (!extra.length) problems.push('RUNTIME.OPTION_REFUSED:<not-the-pinned-list>') }
  const allow = new Set([...BASE_ENV_ALLOW, ...pin.env_allow.map((n) => n.toUpperCase())])
  for (const k of Object.keys(env ?? {})) {
    if (FORBIDDEN_ENV_PATTERN.test(k)) problems.push(`RUNTIME.ENV_REFUSED:${k.slice(0, 40)}`)
    else if (!allow.has(k.toUpperCase())) problems.push(`RUNTIME.ENV_REFUSED:${k.slice(0, 40)}`) // positive allowlist: anything not named is refused
    else if (VALUE_PINNED_ENV.includes(k.toUpperCase())) { // D3.9-R2 (N-8): names alone are not enough — the value that resolves executables is pinned
      const pv = Object.entries(pin.env_values ?? {}).find(([n]) => n.toUpperCase() === k.toUpperCase())?.[1]
      if (pv === undefined) problems.push(`RUNTIME.ENV_VALUE_UNPINNED:${k.slice(0, 40)}`); else if (String(env[k]) !== pv) problems.push(`RUNTIME.ENV_VALUE_MISMATCH:${k.slice(0, 40)}`); else if (k.toUpperCase() === 'PATH' && unsafeSearchPath(env[k], platform)) problems.push('RUNTIME.ENV_PATH_UNSAFE')
    }
  }
  for (const hz of closureHazards(root, pin.closure.paths)) problems.push(`RUNTIME.CLOSURE_HAZARD:${hz}`)
  if (closureDigest(root, pin.closure.paths) !== pin.closure.digest) problems.push('RUNTIME.CLOSURE_DIGEST_MISMATCH')
  return { ok: problems.length === 0, problems, assurance }
}
