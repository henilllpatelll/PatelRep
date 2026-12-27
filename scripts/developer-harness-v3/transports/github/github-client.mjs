// Developer Harness V3 (V3 activation WP-E2) — the account-side GitHub REST CLIENT shared by the reader (delivery_verifier) and the four brokers (publisher, merger, releaser, recovery). It runs INSIDE the
// account that owns the credential (the token comes from that account's App token provider, app-token.mjs) and is the only code here that talks to GitHub:
//   * fixed host https://api.github.com and ONE repository: every path is built from a template under /repos/<owner>/<repo>/ (the GraphQL endpoint only where a caller names it explicitly); a path that
//     leaves the repository, contains `..`, an encoded separator or an unexpected character is refused BEFORE any request (certain);
//   * redirect:'error' (a 3xx is never followed: GITHUB.REDIRECT_REFUSED), a timeout per request (AbortSignal.timeout joined with the caller's signal), response bodies bounded while streaming;
//   * rate limits become GITHUB.RATE_LIMITED with `reset_at` (ms) — the controller schedules its poll from it; GitHub's own refusals (4xx) are CERTAIN (no effect happened), a 5xx / network failure / timeout
//     is UNCERTAIN (a write may have landed: the controller reconciles from reader observations, never by retrying here);
//   * complete pagination only: a listing whose total changes between pages, repeats an id, ends short of its total or needs more than `maxPages` pages is refused (GITHUB.LISTING_INCOMPLETE), never truncated;
//   * nothing it throws carries the token, a URL with a secret, or a GitHub message: fixed codes only.
export const GITHUB_API = 'https://api.github.com'
export const CLIENT_DEFAULTS = Object.freeze({ timeoutMs: 30_000, maxResponseBytes: 8 * 1024 * 1024, perPage: 100, maxPages: 20, maxParallelReads: 6, userAgent: 'patelrep-dh3-account-service' })
export const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/
const SEGMENT = /^[A-Za-z0-9._:@=+-]+$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype

/** A fixed-code error. `certain` = GitHub (or this client, before sending) refused: no effect. `reset_at` = rate-limit reset (ms). */
export function githubError(code, { certain = false, reset_at = null, status = null } = {}) {
  return Object.assign(new Error(code), { code, certain, ...(Number.isSafeInteger(reset_at) ? { reset_at } : {}), ...(Number.isInteger(status) ? { status } : {}) })
}

/** Joins path segments of THIS repository; every dynamic segment is validated (no separator, no traversal). */
export function repoPath(repository, ...segments) {
  if (typeof repository !== 'string' || !REPO.test(repository)) throw githubError('GITHUB.REPOSITORY_INVALID', { certain: true })
  for (const s of segments) if (typeof s !== 'string' || !SEGMENT.test(s) || s === '.' || s === '..') throw githubError('GITHUB.PATH_REFUSED', { certain: true })
  return `/repos/${repository}/${segments.join('/')}`
}

const RANGE = /^\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/ // the one path of this repository that holds dots in a row: a commit range between two full ids

/** Independent reads side by side, at most `limit` at once; results in the order of `items`. The first failure refuses the whole and starts no further item. */
export async function mapBounded(items, fn, limit = CLIENT_DEFAULTS.maxParallelReads) {
  const out = new Array(items.length); let next = 0; let failed = false
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (!failed && next < items.length) { const i = next; next += 1; try { out[i] = await fn(items[i]) } catch (e) { failed = true; throw e } } }))
  return out
}

/** Reads a fetch Response body with a hard byte bound (checked on content-length first, then while streaming). Gamma E-2: `readBoundedBytes` returns the exact bytes (an artifact archive is never text). */
export async function readBoundedBytes(res, max) {
  const len = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(len) && len > max) throw githubError('GITHUB.RESPONSE_TOO_LARGE')
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader(); const chunks = []; let n = 0
  for (;;) {
    const { done, value } = await reader.read(); if (done) break
    n += value.byteLength; if (n > max) { reader.cancel().catch(() => {}); throw githubError('GITHUB.RESPONSE_TOO_LARGE') }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)))
}
export async function readBounded(res, max) { return (await readBoundedBytes(res, max)).toString('utf8') }

const rateLimitReset = (res, clock) => {
  const h = (k) => res.headers?.get?.(k)
  if (res.status !== 403 && res.status !== 429) return null
  const ra = h('retry-after'); const after = ra === null || ra === undefined || ra === '' ? NaN : Number(ra); if (Number.isFinite(after) && after >= 0) return clock() + Math.ceil(after) * 1000
  if (h('x-ratelimit-remaining') === '0') { const reset = Number(h('x-ratelimit-reset')); return Number.isFinite(reset) && reset > 0 ? Math.trunc(reset) * 1000 : clock() + 60_000 }
  return null
}

/**
 * @param {{repository:string, token:(o:{signal?:AbortSignal})=>Promise<string>, fetchImpl?:Function, clock?:()=>number, timeoutMs?:number, maxResponseBytes?:number, maxPages?:number}} o
 */
export function createGitHubClient({ repository, token, fetchImpl = globalThis.fetch, clock = Date.now, timeoutMs = CLIENT_DEFAULTS.timeoutMs, maxResponseBytes = CLIENT_DEFAULTS.maxResponseBytes, maxPages = CLIENT_DEFAULTS.maxPages }) {
  if (typeof repository !== 'string' || !REPO.test(repository)) throw githubError('GITHUB.REPOSITORY_INVALID', { certain: true })
  if (typeof token !== 'function' || typeof fetchImpl !== 'function') throw githubError('GITHUB.CLIENT_NOT_CONFIGURED', { certain: true })
  const allowedPath = (p) => p === '/graphql' || p === `/repos/${repository}` /* Gamma E-13: the repository object itself (merge settings), exactly */ || (typeof p === 'string' && p.startsWith(`/repos/${repository}/`) && (!p.includes('..') || RANGE.test(p.slice(`/repos/${repository}`.length))) && !p.includes('%') && !p.includes('\\') && !/[?#\s]/.test(p))

  /** One request. @returns {Promise<{status:number, json:any, headers:object}>} */
  async function request({ method = 'GET', path, query = null, body = undefined, signal = undefined, expect = [200], accept = 'application/vnd.github+json', manualRedirect = false }) {
    if (!['GET', 'POST', 'PATCH', 'PUT'].includes(method)) throw githubError('GITHUB.METHOD_REFUSED', { certain: true })
    if (!allowedPath(path)) throw githubError('GITHUB.PATH_REFUSED', { certain: true })
    if (body !== undefined && !plain(body)) throw githubError('GITHUB.BODY_REFUSED', { certain: true })
    const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString() : ''
    let auth; try { auth = await token({ signal }) } catch (e) { throw githubError(typeof e?.code === 'string' && /^TOKEN\.[A-Z_]{1,40}$/.test(e.code) ? e.code : 'TOKEN.UNAVAILABLE', { certain: true }) }
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    let res
    try {
      res = await fetchImpl(`${GITHUB_API}${path}${qs ? `?${qs}` : ''}`, { method, redirect: manualRedirect ? 'manual' : 'error', signal: sig,
        headers: { accept, authorization: `Bearer ${auth}`, 'x-github-api-version': '2022-11-28', 'user-agent': CLIENT_DEFAULTS.userAgent, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    } catch { throw githubError(signal?.aborted ? 'GITHUB.ABORTED' : 'GITHUB.TRANSPORT_FAILED') } // uncertain: the request may have reached GitHub
    if (res.status >= 300 && res.status < 400) {
      if (manualRedirect) return { status: res.status, json: null, headers: res.headers, location: res.headers?.get?.('location') ?? null }
      throw githubError('GITHUB.REDIRECT_REFUSED')
    }
    const reset = rateLimitReset(res, clock); if (reset !== null) throw githubError('GITHUB.RATE_LIMITED', { certain: true, reset_at: reset, status: res.status })
    let text; try { text = await readBounded(res, maxResponseBytes) } catch (e) { throw githubError(e?.code === 'GITHUB.RESPONSE_TOO_LARGE' ? e.code : 'GITHUB.RESPONSE_UNREADABLE') }
    let json = null; if (text.length) { try { json = JSON.parse(text) } catch { throw githubError('GITHUB.RESPONSE_NOT_JSON') } }
    if (!expect.includes(res.status)) {
      const certain = res.status >= 400 && res.status < 500
      const msg = plain(json) && typeof json.message === 'string' ? json.message : ''
      // a few GitHub refusals have a stable meaning the brokers report under their own code (still CERTAIN)
      const known = res.status === 422 && /Reference already exists/i.test(msg) ? 'GITHUB.REF_EXISTS' : res.status === 422 && /A pull request already exists/i.test(msg) ? 'GITHUB.PULL_ALREADY_EXISTS'
        : res.status === 409 && /Head branch was modified/i.test(msg) ? 'GITHUB.HEAD_MODIFIED' : res.status === 422 && /not a fast forward|Update is not a fast forward/i.test(msg) ? 'GITHUB.NOT_FAST_FORWARD' : null
      throw githubError(known ?? `GITHUB.HTTP_${res.status}`, { certain, status: res.status })
    }
    return { status: res.status, json, headers: res.headers }
  }

  /**
   * Every page of a listing. `itemsKey` = the array member of an object page (e.g. workflow_runs, check_runs, jobs, artifacts); null = the page IS the array. With an object page the listing must state
   * `total_count`, stay stable across pages, hold unique ids and end exactly at its total. @returns {Promise<{items:object[], total:number|null, pages:object[]}>}
   */
  async function paginate({ path, query = {}, itemsKey = null, signal = undefined, perPage = CLIENT_DEFAULTS.perPage, pages: pageLimit = maxPages, keepPages = false }) {
    const items = []; const ids = new Set(); const kept = []; let total = null
    for (let page = 1; page <= pageLimit; page += 1) {
      const r = await request({ path, query: { ...query, per_page: perPage, page }, signal })
      const batch = itemsKey === null ? r.json : plain(r.json) ? r.json[itemsKey] : null
      if (!Array.isArray(batch)) throw githubError('GITHUB.LISTING_MALFORMED')
      if (itemsKey !== null) {
        if (!Number.isSafeInteger(r.json.total_count) || r.json.total_count < 0) throw githubError('GITHUB.LISTING_MALFORMED')
        if (total === null) total = r.json.total_count; else if (r.json.total_count !== total) throw githubError('GITHUB.LISTING_INCOMPLETE') // created / deleted between pages: pages may overlap or skip
      }
      for (const x of batch) { if (!plain(x)) throw githubError('GITHUB.LISTING_MALFORMED'); if (x.id !== undefined) { if (ids.has(x.id)) throw githubError('GITHUB.LISTING_INCOMPLETE'); ids.add(x.id) } items.push(x) }
      if (keepPages) kept.push(r.json)
      const done = itemsKey === null ? batch.length < perPage : items.length >= total || batch.length < perPage
      if (done) {
        if (total !== null && items.length !== total) throw githubError('GITHUB.LISTING_INCOMPLETE')
        return { items, total, pages: kept }
      }
    }
    throw githubError('GITHUB.LISTING_INCOMPLETE') // more pages than allowed: never truncated
  }

  /** A signed log download (GitHub answers a job-log request with a 302 to its own storage): https only, an allowlisted host, NO Authorization header, bounded. */
  async function download(url, { signal = undefined, maxBytes, hosts, binary = false }) {
    let u; try { u = new URL(url) } catch { throw githubError('GITHUB.LOG_LOCATION_REFUSED') }
    if (u.protocol !== 'https:' || u.username || u.password || !hosts.some((h) => (h.startsWith('.') ? u.hostname.endsWith(h) && u.hostname.length > h.length : u.hostname === h))) throw githubError('GITHUB.LOG_LOCATION_REFUSED')
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    let res; try { res = await fetchImpl(u.href, { method: 'GET', redirect: 'error', signal: sig, headers: { 'user-agent': CLIENT_DEFAULTS.userAgent } }) } catch { throw githubError('GITHUB.TRANSPORT_FAILED') }
    if (res.status !== 200) throw githubError(`GITHUB.HTTP_${res.status}`, { certain: res.status >= 400 && res.status < 500 })
    return binary ? readBoundedBytes(res, maxBytes) : readBounded(res, maxBytes)
  }

  return Object.freeze({ repository, request, paginate, download })
}
