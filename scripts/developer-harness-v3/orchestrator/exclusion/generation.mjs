// Developer Harness V3 (D3.9-C) — GENERATION FENCING. Every acquisition of the single-controller exclusion starts a new, strictly increasing GENERATION; a process whose generation is no longer the newest can write nothing
// authoritative and cause no effect, even while it still runs (a takeover after a PROVEN termination, a paused / partitioned old process waking up).
//   ledger side   the generation log is the APPEND-ONLY `recovery_history` (kind `controller_generation`, V8 triggers), read by the exclusion's verify() and by the ledger's write fence (Ledger.writeFence);
//   broker side   BrokerFence is the broker's OWN durable state (a file it alone writes): it remembers the highest generation it has served and refuses any request carrying an older, missing or malformed one.
//                 The controller cannot lower the broker's memory, so a stale controller cannot reach the remote even if it wins a race inside its own ledger.
// SIMULATED / fixture-tested: the live brokers do not exist (G-LIVE-ADAPTER), and a hostile controller that holds the CURRENT generation is not constrained by any of this (that is the exclusion + account boundary).
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

export const GENERATION_KIND = 'controller_generation'
/** The newest generation recorded in the ledger (0 = none). */
export function currentGeneration(L) {
  const rows = L.db.prepare("SELECT detail_json FROM recovery_history WHERE kind=? AND task_id IS NULL ORDER BY recovery_id DESC LIMIT 1").get(GENERATION_KIND)
  try { return rows ? Number(JSON.parse(rows.detail_json).generation) || 0 : 0 } catch { return 0 }
}
/** Start the next generation for `holder` (one transaction; strictly increasing). @returns {number} */
export function nextGeneration(L, holder) {
  return L.tx(() => { const gen = currentGeneration(L) + 1; L.recordRecovery(null, GENERATION_KIND, { generation: gen, holder: String(holder).slice(0, 80), at: L.now() }); return gen })
}
/** @returns {{ok:true}|{ok:false, code:string}} */
export const assertCurrentGeneration = (L, gen) => (Number.isSafeInteger(gen) && gen === currentGeneration(L) ? { ok: true } : { ok: false, code: 'GENERATION.STALE' })

export class BrokerFence {
  /** @param {string|null} file durable store (the broker's own); null = memory only (tests of the pure rule) */
  constructor(file = null) { this.file = file; this.highest = 0; if (file) { try { this.highest = Math.max(0, Number(JSON.parse(readFileSync(file, 'utf8')).highest) || 0) } catch { this.highest = 0 } } }
  /** Admit a request carrying `generation`; remember the highest ever seen. A missing / malformed / older generation is refused and never lowers the memory. */
  admit(generation) {
    if (!Number.isSafeInteger(generation) || generation < 1) return { ok: false, code: 'GENERATION.MISSING' }
    if (generation < this.highest) return { ok: false, code: 'GENERATION.STALE', highest: this.highest }
    if (generation > this.highest) { this.highest = generation; if (this.file) { writeFileSync(`${this.file}.tmp`, JSON.stringify({ highest: this.highest })); renameSync(`${this.file}.tmp`, this.file) } }
    return { ok: true }
  }
}
/** A broker adapter that refuses every call whose generation the broker's fence does not admit — BEFORE the underlying adapter sees anything. */
export const fencedAdapter = (adapter, fence) => Object.freeze({ call: async (op, args, opts = {}) => { const a = fence.admit(opts.generation); if (!a.ok) throw Object.assign(new Error(a.code), { code: a.code }); return adapter.call(op, args, opts) } })
