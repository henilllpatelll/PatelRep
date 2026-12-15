// Developer Harness V3 — proposal P10 controller companion C2. The production workflows' first job (scripts/production-v3-request.mjs)
// verifies the READER-SIGNED admission itself, so the controller must hand it the exact signed document it kept, never a copy it re-derived:
//   * the kept admission (`release_admission:<id>` / `recovery_admission:<id>` meta) now carries the reader's `document_signature`;
//   * `encodeAdmissionArtifact` turns it into the dispatch input `admission_artifact` (strict base64 of `{document, document_signature}`);
//   * `artifactMatchesKept` is the validator's check that the artifact in the intent params decodes to EXACTLY the kept admission
//     (same canonical digest, same signature), so no other document can ride on an authorized intent.
// Pure: no I/O, no key material (the signature is the reader's; the controller holds no signing key for it).
import { digestOf } from '../../lib/canonical.mjs'

/** The workflow verifier's bound (MAX_ADMISSION_ARTIFACT_BYTES): an artifact larger than this would be refused there, so it is never produced. */
export const MAX_ADMISSION_ARTIFACT_BYTES = 8192
const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype
const sigOf = (s) => (plain(s) && s.alg === 'ed25519' && typeof s.key_id === 'string' && typeof s.value === 'string' ? { alg: s.alg, key_id: s.key_id, value: s.value } : null)

/** @param {{document:object, digest:string, document_signature?:object}} kept @returns {string|null} null = no signed admission to send (re-admit) */
export function encodeAdmissionArtifact(kept) {
  const sig = sigOf(kept?.document_signature); if (!sig || !plain(kept?.document)) return null
  let digest; try { digest = digestOf(kept.document) } catch { return null }
  if (digest !== kept.digest) return null
  const raw = Buffer.from(JSON.stringify({ document: kept.document, document_signature: sig }), 'utf8')
  return raw.length <= MAX_ADMISSION_ARTIFACT_BYTES ? raw.toString('base64') : null
}

/** @returns {boolean} the base64 artifact decodes (strictly) to exactly the kept, reader-signed admission */
export function artifactMatchesKept(b64, kept) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return false
  const raw = Buffer.from(b64, 'base64'); if (raw.length > MAX_ADMISSION_ARTIFACT_BYTES || raw.toString('base64') !== b64) return false
  let a; try { a = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) } catch { return false }
  if (!plain(a) || Object.keys(a).sort().join() !== 'document,document_signature' || !plain(a.document)) return false
  const s = sigOf(a.document_signature); const k = sigOf(kept?.document_signature)
  if (!s || !k || Object.keys(a.document_signature).length !== 3 || s.key_id !== k.key_id || s.value !== k.value) return false
  try { return digestOf(a.document) === kept.digest && digestOf(kept.document) === kept.digest } catch { return false }
}
