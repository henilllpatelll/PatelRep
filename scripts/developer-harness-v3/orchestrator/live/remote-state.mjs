// Developer Harness V3 (V3 activation, Track C) — INDEPENDENT REMOTE-STATE READER integration (G-REMOTE-READER, G-ISSUER-INDEPENDENT-FACTS; doc 63 §1, §7). The delivery reader (DeliveryIssuer, in the dh3-reader
// account) signs observations from `reader.view()` / `reader.jobLog(run, attempt)` — synchronous calls. In simulation those are the in-process SimGitHub; live, they must come from the reader's OWN read-only credential
// through the remote_reader port, never from anything the controller wrote. This module is that reader:
//   * `refresh()` (the reader process loop, before it serves a request) reads the view through remote_reader.read_view with the reader's scope token, validates and bounds it, and keeps it only if it is NOT OLDER than
//     the snapshot it replaces (a replayed / rolled-back answer is refused, READER.VIEW_ROLLED_BACK);
//   * `view()` answers synchronously from the last accepted snapshot and FAILS CLOSED (throws READER.VIEW_STALE) once it is older than `maxAgeMs` or before the first refresh — so a stale or absent remote state can never
//     be signed as current;
//   * job logs are loaded explicitly (`loadJobLog`) and served only for the exact (run, attempt) loaded.
// It holds no secret and opens nothing itself; the transport of the port is the reader account's read-only GitHub client (B5, not reviewed yet).
// INT-05 (R-38): a view that carries jobs must carry, per run attempt, the listing they came from with an EXPLICIT completeness marker and count (reader-jobs.mjs jobFactsProblems); a view that breaks that
// rule is refused whole (READER.VIEW_JOB_FACTS_MALFORMED) — it is never kept with its jobs silently dropped or trusted. The transport builds each listing with normalizeJobsListing.
import { jobFactsProblems } from './reader-jobs.mjs'
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const bytes = (x) => { try { return Buffer.byteLength(JSON.stringify(x)) } catch { return Infinity } }
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const fail = (code) => Object.assign(new Error(code), { code })
export const READER_DEFAULTS = Object.freeze({ maxAgeMs: 60_000, maxViewBytes: 4 * 1024 * 1024, maxLogBytes: 1024 * 1024, maxClockSkewMs: 30_000, maxLogs: 50 })

/** @param {{port:{call:Function}, custody:{credentialFor:Function}, clock:()=>number, repository:string, maxAgeMs?:number}} o */
export function createRemoteStateReader({ port, custody, clock, repository, maxAgeMs = READER_DEFAULTS.maxAgeMs }) {
  let snap = null; const logs = new Map()
  const credential = () => custody.credentialFor('delivery_verifier')
  return Object.freeze({
    async refresh() {
      let r; try { r = await port.call('read_view', {}, { credential: credential() }) } catch (e) { return { ok: false, code: typeof e?.code === 'string' ? e.code.slice(0, 80) : 'READER.TRANSPORT_FAILED' } }
      const b = r?.status === 200 && plain(r.body) ? r.body : null
      if (!b || Object.keys(b).sort().join() !== 'observed_at,view' || !plain(b.view) || bytes(b.view) > READER_DEFAULTS.maxViewBytes || !Number.isSafeInteger(b.observed_at)) return { ok: false, code: 'READER.VIEW_MALFORMED' }
      if (b.view.repository !== repository || !SHA.test(b.view.main ?? '')) return { ok: false, code: 'READER.VIEW_NOT_THIS_REPOSITORY' }
      if (jobFactsProblems(b.view).length) return { ok: false, code: 'READER.VIEW_JOB_FACTS_MALFORMED' }
      const now = clock(); if (b.observed_at > now + READER_DEFAULTS.maxClockSkewMs) return { ok: false, code: 'READER.VIEW_FROM_FUTURE' }
      if (snap && b.observed_at < snap.observed_at) return { ok: false, code: 'READER.VIEW_ROLLED_BACK' }
      snap = Object.freeze({ view: structuredClone(b.view), observed_at: b.observed_at, fetched_at: now }); return { ok: true, observed_at: b.observed_at }
    },
    view() {
      if (!snap) throw fail('READER.VIEW_NOT_LOADED')
      if (clock() - snap.observed_at > maxAgeMs) throw fail('READER.VIEW_STALE')
      return structuredClone(snap.view)
    },
    async loadJobLog(runId, attempt) {
      if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt) || attempt < 1) return { ok: false, code: 'READER.BAD_REQUEST' }
      let r; try { r = await port.call('read_job_log', { run_id: runId, attempt }, { credential: credential() }) } catch (e) { return { ok: false, code: typeof e?.code === 'string' ? e.code.slice(0, 80) : 'READER.TRANSPORT_FAILED' } }
      const b = r?.status === 200 && plain(r.body) ? r.body : null
      if (!b || Object.keys(b).join() !== 'log' || typeof b.log !== 'string' || Buffer.byteLength(b.log) > READER_DEFAULTS.maxLogBytes) return { ok: false, code: 'READER.LOG_MALFORMED' }
      logs.set(`${runId}:${attempt}`, b.log); while (logs.size > READER_DEFAULTS.maxLogs) logs.delete(logs.keys().next().value)
      return { ok: true }
    },
    jobLog(runId, attempt) { const k = `${runId}:${attempt}`; if (!logs.has(k)) throw fail('READER.JOB_LOG_NOT_LOADED'); return logs.get(k) },
    freshness: () => (snap ? { observed_at: snap.observed_at, age_ms: clock() - snap.observed_at } : null),
  })
}
