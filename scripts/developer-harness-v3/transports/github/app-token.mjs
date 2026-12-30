// Developer Harness V3 (V3 activation WP-E2) — GitHub App INSTALLATION TOKENS, minted inside the account that owns the App (reader, publisher, merger, releaser, recovery; one App installation each, B7 / I-10).
//   * the App private key is read from the account-local key file named by the account's OWN configuration (never received over IPC, never held between mints: loaded, used to sign one JWT, dropped);
//   * the JWT is RS256 (iss = App id, iat 60 s in the past, exp 9 min ahead) signed with node:crypto; a key that is not RSA >= 2048 bits is refused;
//   * the token request names exactly ONE repository and the role's MINIMAL permission set (ROLE_TOKEN_PERMISSIONS); the answer must grant exactly that (no more, no less) for exactly that repository, or the token
//     is discarded unused (TOKEN.SCOPE_MISMATCH);
//   * a role above the milestone ceiling (merge, production_release, production_recovery) gets no provider at all (MILESTONE.ABOVE_CEILING); ROLE_TOKEN_PERMISSIONS stays the reviewed table of what later milestones may ask;
//   * the token is cached until `expires_at - marginMs` and is only ever handed to the GitHub client of the same process; no error, response body or log line carries it, the JWT or the key.
import { createPrivateKey, sign } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { ceilingAllows } from '../../orchestrator/milestones.mjs'
import { GITHUB_API, REPO, readBounded } from './github-client.mjs'

/** role -> the ONLY permissions its installation token may carry (GitHub always adds metadata:read; it is requested explicitly so the comparison is exact). */
export const ROLE_TOKEN_PERMISSIONS = Object.freeze({
  delivery_verifier: Object.freeze({ actions: 'read', checks: 'read', contents: 'read', metadata: 'read', pull_requests: 'read' }),
  publisher: Object.freeze({ actions: 'write', contents: 'write', metadata: 'read', pull_requests: 'write' }), // push dh3/* refs, PRs, re-run CI, dispatch Staging Candidate; NO workflows permission (a candidate commit that edits a workflow cannot be pushed)
  merge: Object.freeze({ contents: 'write', metadata: 'read', pull_requests: 'write' }),
  production_release: Object.freeze({ actions: 'write', metadata: 'read' }),
  production_recovery: Object.freeze({ actions: 'write', metadata: 'read' }),
})
export const TOKEN_DEFAULTS = Object.freeze({ marginMs: 5 * 60_000, maxKeyBytes: 16 * 1024, timeoutMs: 30_000, jwtTtlMs: 9 * 60_000 })
// Opaque (GitHub changelog 2026-10-02: `ghs_<app id>_<JWT>`, about 520 characters, the length varies): only the prefix, the bearer-token alphabet and a generous bound are checked.
const TOKEN = /^ghs_[A-Za-z0-9._~+/=-]{20,8192}$/
const fail = (code) => Object.assign(new Error(code), { code, certain: true })
const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const sameGrant = (got, want) => plain(got) && Object.keys(got).length === Object.keys(want).length && Object.entries(want).every(([k, v]) => got[k] === v)

/** RS256 JWT for the App (the key object is a local of this call only). */
export function appJwt({ appId, keyPem, now }) {
  let key; try { key = createPrivateKey(keyPem) } catch { throw fail('TOKEN.APP_KEY_UNREADABLE') }
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw fail('TOKEN.APP_KEY_UNSUITABLE')
  const seconds = Math.floor(now / 1000)
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: seconds - 60, exp: seconds + Math.floor(TOKEN_DEFAULTS.jwtTtlMs / 1000), iss: String(appId) }))}`
  let s; try { s = sign('sha256', Buffer.from(data), key) } catch { throw fail('TOKEN.SIGN_FAILED') }
  return `${data}.${b64url(s)}`
}

/**
 * @param {{role:string, appId:string|number, installationId:number, privateKeyFile:string, repository:string, fetchImpl?:Function, clock?:()=>number, marginMs?:number, readKey?:(f:string)=>Buffer}} o
 * @returns {{get:(o?:{signal?:AbortSignal})=>Promise<string>, expiresAt:()=>number|null}}
 */
export function createInstallationTokenProvider({ role, appId, installationId, privateKeyFile, repository, fetchImpl = globalThis.fetch, clock = Date.now, marginMs = TOKEN_DEFAULTS.marginMs, readKey = null }) {
  const permissions = Object.hasOwn(ROLE_TOKEN_PERMISSIONS, role) ? ROLE_TOKEN_PERMISSIONS[role] : null
  if (!permissions) throw fail('TOKEN.ROLE_UNKNOWN')
  if (!ceilingAllows('role', role)) throw fail('MILESTONE.ABOVE_CEILING') // doc 94 D6: a known role above the milestone ceiling gets no provider; asked before the key file, the installation or the network is looked at
  if (!/^[1-9][0-9]{0,15}$/.test(String(appId)) || !Number.isSafeInteger(installationId) || installationId < 1) throw fail('TOKEN.INSTALLATION_NOT_CONFIGURED')
  if (typeof privateKeyFile !== 'string' || !path.isAbsolute(privateKeyFile)) throw fail('TOKEN.APP_KEY_FILE_NOT_CONFIGURED')
  if (typeof repository !== 'string' || !REPO.test(repository) || typeof fetchImpl !== 'function') throw fail('TOKEN.NOT_CONFIGURED')
  const read = readKey ?? ((f) => { const st = statSync(f); if (!st.isFile() || st.size > TOKEN_DEFAULTS.maxKeyBytes) throw fail('TOKEN.APP_KEY_UNREADABLE'); return readFileSync(f) })
  const repoName = repository.split('/')[1]
  let cached = null; let inflight = null

  async function mint(signal) {
    let pem; try { pem = read(privateKeyFile) } catch { throw fail('TOKEN.APP_KEY_UNREADABLE') }
    if (!Buffer.isBuffer(pem) || pem.length === 0 || pem.length > TOKEN_DEFAULTS.maxKeyBytes) throw fail('TOKEN.APP_KEY_UNREADABLE')
    const jwt = appJwt({ appId, keyPem: pem, now: clock() }); pem.fill(0)
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(TOKEN_DEFAULTS.timeoutMs)]) : AbortSignal.timeout(TOKEN_DEFAULTS.timeoutMs)
    let res
    try {
      res = await fetchImpl(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, { method: 'POST', redirect: 'error', signal: sig,
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${jwt}`, 'x-github-api-version': '2022-11-28', 'content-type': 'application/json', 'user-agent': 'patelrep-dh3-account-service' },
        body: JSON.stringify({ repositories: [repoName], permissions }) })
    } catch { throw fail('TOKEN.REQUEST_FAILED') }
    if (res.status !== 201) throw fail(res.status === 401 ? 'TOKEN.APP_NOT_AUTHENTICATED' : res.status === 404 ? 'TOKEN.INSTALLATION_NOT_FOUND' : res.status === 422 ? 'TOKEN.SCOPE_REFUSED' : 'TOKEN.REQUEST_REFUSED')
    let j; try { j = JSON.parse(await readBounded(res, 64 * 1024)) } catch { throw fail('TOKEN.RESPONSE_MALFORMED') }
    const exp = Date.parse(j?.expires_at ?? '')
    if (!plain(j) || typeof j.token !== 'string' || !TOKEN.test(j.token) || !Number.isFinite(exp)) throw fail('TOKEN.RESPONSE_MALFORMED')
    if (!sameGrant(j.permissions, permissions)) throw fail('TOKEN.SCOPE_MISMATCH') // more (or less) than the role's minimal set: discarded unused
    if (!Array.isArray(j.repositories) || j.repositories.length !== 1 || j.repositories[0]?.full_name !== repository) throw fail('TOKEN.SCOPE_MISMATCH')
    if (exp - marginMs <= clock()) throw fail('TOKEN.EXPIRES_TOO_SOON')
    return { token: j.token, expiresAt: exp }
  }

  return Object.freeze({
    async get({ signal = undefined } = {}) {
      if (cached && cached.expiresAt - marginMs > clock()) return cached.token
      cached = null
      inflight ??= mint(signal).finally(() => { inflight = null }) // one mint at a time; concurrent callers share it
      cached = await inflight; return cached.token
    },
    expiresAt: () => cached?.expiresAt ?? null,
  })
}
