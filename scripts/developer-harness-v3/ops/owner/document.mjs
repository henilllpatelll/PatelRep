// Developer Harness V3 (D3.8) — the owner-decision CHALLENGE DOCUMENT: pure structure, commitment id and human rendering. No ledger, no key, no controller import: this is the ONLY module the
// independent owner signer shares with the controller, so what the owner signs is checked by code that cannot reach controller state, and the controller cannot reach the signer's key.
import { digestOf } from '../../lib/canonical.mjs'

export const CHALLENGE_SCHEMA = 'patelrep.developer-harness-v3.owner-challenge'
export const ACTIONS = Object.freeze(['unblock', 'cancel', 'resume_suspended'])
export const CHALLENGE_TTL_MS = 10 * 60_000
export const MAX_CHALLENGE_TTL_MS = 15 * 60_000
const DOC_KEYS = ['schema', 'version', 'task_id', 'repository', 'action', 'blocker_ref', 'state_revision', 'fencing_token', 'policy_revision', 'restore_epoch', 'nonce', 'issued_at', 'expires_at']

export const challengeIdOf = (doc) => `oa-${digestOf(doc).slice(0, 40)}`

/** Strict structural check of a challenge document (also used by the signer, which trusts nothing). */
export function checkChallengeDoc(d) {
  const p = []
  if (d === null || typeof d !== 'object' || Array.isArray(d)) return ['CHALLENGE.NOT_AN_OBJECT']
  if (Object.keys(d).sort().join() !== [...DOC_KEYS].sort().join()) p.push('CHALLENGE.WRONG_KEYS')
  if (d.schema !== CHALLENGE_SCHEMA || d.version !== 1) p.push('CHALLENGE.WRONG_SCHEMA')
  if (!ACTIONS.includes(d.action)) p.push('CHALLENGE.UNKNOWN_ACTION')
  if (typeof d.task_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(d.task_id)) p.push('CHALLENGE.BAD_TASK')
  if (typeof d.repository !== 'string' || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(d.repository)) p.push('CHALLENGE.BAD_REPOSITORY')
  if (typeof d.policy_revision !== 'string' || !/^[0-9a-f]{64}$/.test(d.policy_revision)) p.push('CHALLENGE.BAD_POLICY')
  if (!Number.isSafeInteger(d.state_revision) || d.state_revision < 0 || !Number.isSafeInteger(d.fencing_token) || d.fencing_token < 0) p.push('CHALLENGE.BAD_REVISION')
  if (typeof d.blocker_ref !== 'string' || !/^[A-Za-z0-9:_.-]{3,80}$/.test(d.blocker_ref)) p.push('CHALLENGE.BAD_BLOCKER')
  if (typeof d.restore_epoch !== 'string' || !/^[A-Za-z0-9:_.-]{1,80}$/.test(d.restore_epoch)) p.push('CHALLENGE.BAD_EPOCH')
  if (typeof d.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(d.nonce)) p.push('CHALLENGE.BAD_NONCE')
  if (!Number.isSafeInteger(d.issued_at) || !Number.isSafeInteger(d.expires_at) || d.expires_at <= d.issued_at || d.expires_at - d.issued_at > MAX_CHALLENGE_TTL_MS) p.push('CHALLENGE.BAD_VALIDITY')
  return p
}

/** The human text an owner reviews before signing (rendered from the document ONLY, so the signer can regenerate it independently). */
export const renderChallenge = (doc, summary) => [`Owner decision ${doc.action.toUpperCase()} — ${doc.task_id}`, summary ?? '', `repository: ${doc.repository}`, `bound to: state revision ${doc.state_revision}, fencing ${doc.fencing_token}, policy ${doc.policy_revision.slice(0, 12)}, blocker ${doc.blocker_ref}`,
  `valid until: ${new Date(doc.expires_at).toISOString()}`, `owner_action_id: ${challengeIdOf(doc)}`].filter(Boolean).join('\n')

/** The wire form carried by Telegram / the dashboard: base64url of canonical JSON. Carrying proves nothing; only the signature inside does. */
export const encodeEnvelope = (env) => Buffer.from(JSON.stringify(env), 'utf8').toString('base64url')
export function decodeEnvelope(text, { maxBytes = 8192 } = {}) {
  if (typeof text !== 'string' || text.length > Math.ceil((maxBytes * 4) / 3) + 8 || !/^[A-Za-z0-9_-]+$/.test(text)) return { ok: false, code: 'ENVELOPE.MALFORMED' }
  try { const j = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? { ok: true, envelope: j } : { ok: false, code: 'ENVELOPE.MALFORMED' } } catch { return { ok: false, code: 'ENVELOPE.MALFORMED' } }
}
