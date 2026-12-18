// Developer Harness V3 (V3 activation, WP-D) — READER-SIDE FACT SOURCES (G-ISSUER-INDEPENDENT-FACTS; doc 63 §1, §7). The issuers (DeliveryIssuer and its release-reader extension) sign remote facts from
// `reader.view()` / `reader.jobLog()` and candidate facts from `facts.candidate()`. Until now those were whatever object the CONSTRUCTING code passed in — in simulation the controller-side SimGitHub, so nothing told
// an issuer apart from one handed a controller-built view. This module is the binding layer of the READER ACCOUNT:
//   * `createReaderFactSource({ read, jobLog, mergeSettings, repository })` wraps the reader's OWN read functions (live: live/remote-state.mjs `view()` / `jobLog()` over the reader's read-only remote_reader port;
//     never anything the controller wrote). Every `view()` is re-read, validated (plain JSON, THIS repository, a commit id for main, the listings it must have), deep-copied, deep-frozen and branded; the source
//     itself is branded. A look-alike object (a controller-built `{view(){...}}`) is never a source, and a view object that did not come out of a source is never a reader view;
//   * `createReaderGitFacts(facts)` brands the reader's own candidate derivation (issuer/facts-git.mjs over the verifier-controlled repository);
//   * `checkIssuerParams(op, params)` is the request boundary: an issuer request carries IDENTIFIERS only (task / intent / release / recovery ids, a run id and attempt, a bounded index). Anything else — a view, a
//     check list, a head SHA, a branch, an object or an array of any kind — is a controller-supplied FACT and is refused (ISSUER.CONTROLLER_FACT_REFUSED).
// The brands are module-private WeakSets: they bound what a confused composition can pass, not what code running inside the reader's process can do. The OS boundary that makes the reader independent is its own
// account (G-ISSUER-ACCOUNTS): over the IPC channel (issuer/ipc.mjs) the controller can send only plain request data, which can never carry a branded object. No transport, credential or file is opened here.
import { isPlainObject } from '../../lib/canonical.mjs'

export const READER_FACT_LIMITS = Object.freeze({ maxViewBytes: 4 * 1024 * 1024, maxLogBytes: 1024 * 1024, maxSettingsBytes: 64 * 1024 })
/** The request keys an issuer operation may carry, each an identifier or a bounded integer — never a fact. */
export const ISSUER_PARAM_KEYS = Object.freeze({ task_id: 'id', intent_id: 'id', release_id: 'id', recovery_id: 'id', run_id: 'int', attempt: 'int', after_index: 'int' })
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/
const SOURCES = new WeakSet(); const VIEWS = new WeakSet(); const GIT_FACTS = new WeakSet()
const fail = (code) => Object.assign(new Error(code), { code })
/** A rate-limited read stays a rate-limited refusal (the issuer reports GITHUB.RATE_LIMITED with the reset time); nothing else of the underlying error crosses (no message, no secret). */
const rethrow = (e, code) => { if (e?.rate_limited === true) throw Object.assign(fail('READER.RATE_LIMITED'), { rate_limited: true, reset_at: Number.isSafeInteger(e.reset_at) ? e.reset_at : null }); throw fail(code) }
function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v) } return o }
/** A JSON-only deep copy (no functions, getters, prototypes, cycles): what the reader read is DATA. */
const jsonCopy = (x, max) => { let s; try { s = JSON.stringify(x) } catch { return null } if (typeof s !== 'string' || Buffer.byteLength(s) > max) return null; return JSON.parse(s) }

/** Is `x` a fact source minted by createReaderFactSource (this module, this process)? */
export const isReaderFactSource = (x) => typeof x === 'object' && x !== null && SOURCES.has(x)
/** Is `v` a view that came out of a reader fact source? */
export const isReaderView = (v) => typeof v === 'object' && v !== null && VIEWS.has(v)
/** Is `x` the reader's own branded candidate derivation? */
export const isReaderGitFacts = (x) => typeof x === 'object' && x !== null && GIT_FACTS.has(x)
/**
 * Gamma review C-3: the EXPLICIT provenance of a reader view — what the reader account's composition declared for the source that produced it ('live' for the reader's own remote reads, 'simulated' for a
 * labelled simulation). Never inferred from the view's shape; a view that did not come out of a source, or a source composed without a declaration, has none (null).
 */
const PROVENANCE = new WeakMap()
export const VIEW_PROVENANCES = Object.freeze(['live', 'simulated'])
export const viewProvenance = (v) => (isReaderView(v) ? PROVENANCE.get(v) ?? null : null)
/** Gamma C-5: the ACQUISITION a view came from (one successful remote read: {id, acquired_at}) as the reader's own read reported it; anything else is null (an acquisition is never minted at signing time). */
const ACQ = /^acq-[0-9a-f]{16,64}$/
export const acquisitionOf = (v) => (v && typeof v === 'object' && isPlainObject(v.acquisition) && Object.keys(v.acquisition).length === 2 && ACQ.test(v.acquisition.id ?? '') && Number.isSafeInteger(v.acquisition.acquired_at) && v.acquisition.acquired_at > 0 ? v.acquisition : null)

/** The minimal shape every signed remote fact is derived from (the issuers read these listings; a view without them is not a view). */
export function viewProblem(v, repository) {
  if (!isPlainObject(v)) return 'READER.VIEW_MALFORMED'
  if (v.repository !== repository) return 'READER.VIEW_NOT_THIS_REPOSITORY'
  if (typeof v.main !== 'string' || !SHA.test(v.main)) return 'READER.VIEW_MALFORMED'
  for (const k of ['runs', 'checks', 'prs']) if (!Array.isArray(v[k])) return 'READER.VIEW_MALFORMED'
  if (!isPlainObject(v.refs)) return 'READER.VIEW_MALFORMED'
  if (v.jobs !== undefined && !Array.isArray(v.jobs)) return 'READER.VIEW_MALFORMED'
  return null
}

/**
 * @param {{read:()=>object, jobLog?:(runId:number, attempt:number)=>string|null, mergeSettings?:()=>object|null, repository:string}} o  `read` = the reader account's own read (live: remote-state `view()`)
 * @returns {{view:()=>object, jobLog:(runId:number, attempt:number)=>string|null, mergeSettings?:()=>object|null}} a branded source; `view()` THROWS (fail closed) on any unreadable or malformed read
 */
export function createReaderFactSource({ read, jobLog = null, mergeSettings = null, repository, provenance = null }) {
  if (typeof read !== 'function' || typeof repository !== 'string' || !REPO.test(repository)) throw fail('READER.SOURCE_NOT_CONFIGURED')
  if (provenance !== null && !VIEW_PROVENANCES.includes(provenance)) throw fail('READER.SOURCE_NOT_CONFIGURED') // Gamma C-3: declared explicitly, or not at all
  if (jobLog !== null && typeof jobLog !== 'function') throw fail('READER.SOURCE_NOT_CONFIGURED')
  if (mergeSettings !== null && typeof mergeSettings !== 'function') throw fail('READER.SOURCE_NOT_CONFIGURED')
  const source = {
    view() {
      let raw; try { raw = read() } catch (e) { rethrow(e, typeof e?.code === 'string' && /^READER\.[A-Z_]{1,40}$/.test(e.code) ? e.code : 'READER.VIEW_UNAVAILABLE') }
      const v = jsonCopy(raw, READER_FACT_LIMITS.maxViewBytes); if (v === null) throw fail('READER.VIEW_MALFORMED')
      const p = viewProblem(v, repository); if (p) throw fail(p)
      if (provenance === 'live' && v.simulated === true) throw fail('READER.VIEW_SIMULATED_IN_LIVE_SOURCE') // Gamma C-3: a simulated view is never accepted as a live read
      deepFreeze(v); VIEWS.add(v); if (provenance !== null) PROVENANCE.set(v, provenance); return v
    },
    jobLog(runId, attempt) {
      if (!jobLog || !Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt) || attempt < 1) return null
      let s; try { s = jobLog(runId, attempt) } catch (e) { if (e?.rate_limited === true) rethrow(e, 'READER.RATE_LIMITED'); return null }
      return typeof s === 'string' && Buffer.byteLength(s) <= READER_FACT_LIMITS.maxLogBytes ? s : null // a missing / oversized log is "no log", never another run's log
    },
  }
  // the merge-settings read exists only when the reader has it (a reader without the read reports the facts ABSENT, never defaulted: delivery-issuer op_observe_merge_strategy)
  if (mergeSettings) source.mergeSettings = () => { let s; try { s = mergeSettings() } catch { return null } if (s === null || s === undefined) return null; const c = jsonCopy(s, READER_FACT_LIMITS.maxSettingsBytes); return c === null ? null : deepFreeze(c) }
  Object.freeze(source); SOURCES.add(source); return source
}

/** @param {{candidate:Function, isolation?:Function}} facts  the reader's own derivation (issuer/facts-git.mjs createFacts) @returns {object} a branded, frozen facade (results are frozen data copies) */
export function createReaderGitFacts(facts) {
  if (!facts || typeof facts.candidate !== 'function') throw fail('READER.GIT_FACTS_NOT_CONFIGURED')
  const out = Object.freeze({
    candidate(q) { let r; try { r = facts.candidate(isPlainObject(q) ? { ...q } : q) } catch { return { ok: false, code: 'FACTS.GIT_ERROR' } } const c = jsonCopy(r, 64 * 1024); return c === null ? { ok: false, code: 'FACTS.GIT_ERROR' } : deepFreeze(c) },
    isolation() { return typeof facts.isolation === 'function' ? (() => { try { return facts.isolation() } catch { return null } })() : null },
  })
  GIT_FACTS.add(out); return out
}

/**
 * The issuer request boundary under independent facts. @param {string} op  @param {unknown} params
 * @returns {{ok:true}|{ok:false, code:string, key?:string}}
 */
export function checkIssuerParams(op, params) {
  if (params === undefined || params === null) return { ok: true }
  if (!isPlainObject(params)) return { ok: false, code: 'ISSUER.CONTROLLER_FACT_REFUSED' }
  for (const [k, val] of Object.entries(params)) {
    if (!Object.hasOwn(ISSUER_PARAM_KEYS, k)) return { ok: false, code: 'ISSUER.CONTROLLER_FACT_REFUSED', key: String(k).slice(0, 40) }
    const kind = ISSUER_PARAM_KEYS[k]
    if (val === undefined || val === null) continue
    if (kind === 'id' ? !(typeof val === 'string' && ID.test(val)) : !(Number.isSafeInteger(val) && val >= 0)) return { ok: false, code: 'ISSUER.CONTROLLER_FACT_REFUSED', key: k }
  }
  return { ok: true }
}
