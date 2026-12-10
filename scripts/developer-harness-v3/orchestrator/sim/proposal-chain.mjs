// Developer Harness V3 (D3.9-R, review SEC-13 / EVD-6) — MACHINE-ENFORCED order of the protected D3.9 chain. The manifest's historical text (P11 `applies_after: ["P8","P9"]`, "CHAIN ORDER: P8 -> P9 -> P11") named the
// superseded P8 and nothing refused P8 -> P9 -> P11 without R-51's admission binding. The authoritative order now lives in the manifest's `d39r_chain` block and is VERIFIED here: exact order, every declared dependency
// before its dependent, a superseded proposal never accepted as a substitute, every file present with its pinned digest. Historical entries are kept byte-for-byte (provenance); this block supersedes their ordering text.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** @param {object} manifest @param {string[]} sequence ids in intended application order @param {{dir?:string}} o  @returns {{ok:true}|{ok:false, code:string, id?:string}} */
export function verifyD39Chain(manifest, sequence, { dir = null } = {}) {
  const c = manifest?.d39r_chain; if (!c || !Array.isArray(c.order) || typeof c.requires !== 'object' || typeof c.never_substitute !== 'object') return { ok: false, code: 'CHAIN.NOT_DECLARED' }
  if (!Array.isArray(sequence) || !sequence.length) return { ok: false, code: 'CHAIN.EMPTY' }
  for (const [want, bad] of Object.entries(c.never_substitute)) for (const b of bad) if (sequence.includes(b)) return { ok: false, code: 'CHAIN.SUPERSEDED_SUBSTITUTE', id: `${b}->${want}` }
  const by = Object.fromEntries((manifest.proposals ?? []).map((p) => [p.id, p]))
  for (const [i, id] of sequence.entries()) {
    if (!c.order.includes(id)) return { ok: false, code: 'CHAIN.NOT_IN_CHAIN', id }
    for (const dep of c.requires[id] ?? []) { const j = sequence.indexOf(dep); if (j < 0 || j > i) return { ok: false, code: 'CHAIN.DEPENDENCY_ORDER', id: `${dep}->${id}` } }
    const p = by[id]; if (!p) return { ok: false, code: 'CHAIN.UNKNOWN_PROPOSAL', id }
    if (p.status === 'superseded') return { ok: false, code: 'CHAIN.SUPERSEDED_SUBSTITUTE', id }
    if (dir) { const f = path.join(dir, p.file); if (!existsSync(f)) return { ok: false, code: 'CHAIN.FILE_MISSING', id }; if (createHash('sha256').update(readFileSync(f)).digest('hex') !== p.sha256) return { ok: false, code: 'CHAIN.DIGEST_MISMATCH', id } }
  }
  const pos = sequence.map((id) => c.order.indexOf(id)); if (pos.some((x, k) => k > 0 && x <= pos[k - 1])) return { ok: false, code: 'CHAIN.OUT_OF_ORDER' }
  return { ok: true }
}
