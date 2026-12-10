// Developer Harness V3 (D3.9-C) — TRUSTED RUNTIME AND CLOSURE VALIDATION. A live controller must run exactly the runtime and exactly the code the owner pinned; this module is the pure check (no network, no process, no
// credential). The PIN itself is owner data (it belongs to the signed policy, G-OWNER-SIGNER-IDENTITY / the dh3 closure re-pin): nothing here supplies one, and an absent pin is a refusal.
//   runtime  Node version and executable path equal the pin; no runtime-altering option (`--require`, `--import`, `--loader`, `--experimental-*`, `--inspect*`, `--eval`) and none of the environment variables that
//            inject code or redirect module resolution (NODE_OPTIONS, NODE_PATH, NODE_EXTRA_CA_CERTS, ...) or that name a fixture / historical mode;
//   closure  the digest of every file under the pinned paths (LF-normalized, sorted) equals the pinned digest — an edited, added or removed file under the closure changes it.
// Local runtime authorization (this session): the system Node v24.19.0 only; the alternate Windows Node 22 stays unauthorized and is not special-cased here.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

const FORBIDDEN_ENV = Object.freeze(['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_REDIRECT_WARNINGS', 'NODE_PENDING_DEPRECATION', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_V8_COVERAGE', 'UV_THREADPOOL_SIZE'])
const FORBIDDEN_ENV_PATTERN = /(^|_)(FIXTURE|HISTORICAL|SIMULATED|TEST_ACTIVATION)(_|$)/i
const FORBIDDEN_ARG = /^--(require|import|loader|experimental-|inspect|eval|print|input-type|conditions|preserve-symlinks|openssl|use-)/

/** @returns {string} sha256 over the sorted [relative path, sha256(content with CRLF -> LF)] list of every file below `paths` (relative to `root`). */
export function closureDigest(root, paths) {
  const files = []
  const walk = (rel) => { const abs = path.join(root, rel); let st; try { st = statSync(abs) } catch { files.push([rel, 'MISSING']); return }
    if (st.isDirectory()) { for (const e of readdirSync(abs).sort()) walk(path.posix.join(rel.replace(/\\/g, '/'), e)); return }
    files.push([rel.replace(/\\/g, '/'), createHash('sha256').update(readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')).digest('hex')]) }
  for (const p of paths) walk(p); files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(files)).digest('hex')
}

/**
 * @param {{pin:{node_version:string, exec_path?:string, closure:{paths:string[], digest:string}}|null, root:string, env?:object, execArgv?:string[], version?:string, execPath?:string, platform?:string}} o
 * @returns {{ok:boolean, problems:string[]}}
 */
export function validateRuntime({ pin, root, env = process.env, execArgv = process.execArgv, version = process.version, execPath = process.execPath, platform = process.platform }) {
  const problems = []
  if (!pin || typeof pin !== 'object' || typeof pin.node_version !== 'string' || !pin.closure || !Array.isArray(pin.closure.paths) || !/^[0-9a-f]{64}$/.test(pin.closure.digest ?? '')) return { ok: false, problems: ['RUNTIME.PIN_MISSING'] }
  if (version !== pin.node_version) problems.push(`RUNTIME.NODE_VERSION:${String(version).slice(0, 20)}`)
  if (typeof pin.exec_path === 'string') { const norm = (x) => (platform === 'win32' ? String(x).toLowerCase().replace(/\//g, '\\') : String(x)); if (norm(execPath) !== norm(pin.exec_path)) problems.push('RUNTIME.EXECUTABLE_NOT_PINNED') } else problems.push('RUNTIME.EXECUTABLE_PIN_MISSING')
  for (const a of execArgv) if (FORBIDDEN_ARG.test(String(a))) problems.push(`RUNTIME.OPTION_REFUSED:${String(a).slice(0, 30)}`)
  for (const k of Object.keys(env)) if (FORBIDDEN_ENV.includes(k.toUpperCase()) || FORBIDDEN_ENV_PATTERN.test(k)) problems.push(`RUNTIME.ENV_REFUSED:${k.slice(0, 40)}`)
  if (closureDigest(root, pin.closure.paths) !== pin.closure.digest) problems.push('RUNTIME.CLOSURE_DIGEST_MISMATCH')
  return { ok: problems.length === 0, problems }
}
