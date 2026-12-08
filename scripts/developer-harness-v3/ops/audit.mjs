// Developer Harness V3 (D3.8) — append-only audit of the operations interface (schema V6 `ops_audit`). Authentication outcomes, denials and every mutation request are recorded; plain reads are not
// (a status poll every few seconds would drown the signal). Detail is passed through safeValue, so a credential-shaped value can never be written to the audit trail either.
import { safeValue, safeText } from './redact.mjs'

export function audit(L, { channel, actor = 'unauthenticated', action, outcome, code = null, detail = {} }) {
  try {
    L.db.prepare('INSERT INTO ops_audit(at,channel,actor,action,outcome,code,detail_json) VALUES (?,?,?,?,?,?,?)').run(L.now(), channel, safeText(actor, 80), safeText(action, 80), outcome, code ? safeText(code, 80) : null, JSON.stringify(safeValue(detail, { depth: 3, maxKeys: 12, maxString: 160 })))
    return true
  } catch { return false } // an audit failure must never turn a refusal into an acceptance, nor crash the interface
}
export const auditRows = (L, { limit = 50 } = {}) => L.db.prepare('SELECT audit_id, at, channel, actor, action, outcome, code FROM ops_audit ORDER BY audit_id DESC LIMIT ?').all(Math.max(1, Math.min(200, limit)))
