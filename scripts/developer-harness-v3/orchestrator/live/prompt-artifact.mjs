// Developer Harness V3 (V3 activation, R-C1) — PROMPT ARTIFACT TRANSFER. A port call is bounded at 64 KB (PortRuntime MAX_ARGS_BYTES), so a session prompt larger than the inline limit (48 KB) is sent as a
// CONTENT-ADDRESSED artifact: the live session adapter splits the UTF-8 bytes into bounded chunks, sends each through the session's own port (`put_prompt_chunk`, a write op: generation-fenced, containment-checked),
// then runs the unit with `prompt_artifact: {sha256, bytes, chunks}` and REQUIRES the supervisor to confirm the digest of the prompt it assembled (`prompt_sha256`). Nothing is ever truncated: an oversize prompt, a
// missing / conflicting / out-of-range chunk, a size or digest mismatch each refuse with its own code. Pure: crypto only, no I/O (the boundary test of orchestrator/live/** holds).
//   splitPrompt               controller side (engine-adapters.mjs);
//   PromptArtifactAssembler   supervisor side (the worker / review supervisor transport): bounded, per execution, single-use, digest-verified.
import { createHash } from 'node:crypto'

/** inline <= 48 KB (unchanged); chunk = 36 KB of raw bytes (48 KB base64 + metadata stays under the 64 KB call bound); hard cap 4 MiB per prompt. */
export const PROMPT_ARTIFACT = Object.freeze({ inlineMaxBytes: 48 * 1024, chunkBytes: 36 * 1024, maxBytes: 4 * 1024 * 1024 })
export const PROMPT_ARTIFACT_MAX_CHUNKS = Math.ceil(PROMPT_ARTIFACT.maxBytes / PROMPT_ARTIFACT.chunkBytes)
const HEX64 = /^[0-9a-f]{64}$/
const B64 = /^[A-Za-z0-9+/]*={0,2}$/
const ID = /^[A-Za-z0-9._:-]{1,100}$/
const refuse = (code) => Object.freeze({ ok: false, code })
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exactKeys = (o, keys) => plain(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',')

/** @returns {{ok:true, sha256:string, bytes:number, chunks:string[]}|{ok:false, code:string}} the prompt as base64 chunks of at most `chunkBytes` raw bytes each */
export function splitPrompt(prompt, { chunkBytes = PROMPT_ARTIFACT.chunkBytes, maxBytes = PROMPT_ARTIFACT.maxBytes } = {}) {
  if (typeof prompt !== 'string') return refuse('LIVE.PROMPT_MALFORMED')
  const buf = Buffer.from(prompt, 'utf8')
  if (buf.length === 0) return refuse('LIVE.PROMPT_MALFORMED')
  if (buf.length > maxBytes) return refuse('LIVE.PROMPT_TOO_LARGE') // the hard cap: never truncated, never sent
  const chunks = []; for (let i = 0; i < buf.length; i += chunkBytes) chunks.push(buf.subarray(i, i + chunkBytes).toString('base64'))
  return Object.freeze({ ok: true, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length, chunks: Object.freeze(chunks) })
}

/** The descriptor a run op carries instead of an inline prompt. @returns {boolean} */
export const validArtifactDescriptor = (d) => exactKeys(d, ['sha256', 'bytes', 'chunks']) && HEX64.test(d.sha256) && Number.isSafeInteger(d.bytes) && d.bytes > PROMPT_ARTIFACT.inlineMaxBytes
  && d.bytes <= PROMPT_ARTIFACT.maxBytes && Number.isSafeInteger(d.chunks) && d.chunks === Math.ceil(d.bytes / PROMPT_ARTIFACT.chunkBytes)

/**
 * Supervisor side. Holds at most `maxOpen` artifacts (each bounded by the hard cap), per execution; an artifact is TAKEN once (single use) and only when every chunk is present, the byte count matches and the SHA-256 of
 * the assembled bytes equals its address.
 */
export class PromptArtifactAssembler {
  #open = new Map() // `${execution_id}\n${sha}` -> {total, chunks: Map<index, Buffer>, bytes}
  constructor({ maxOpen = 8 } = {}) { this.maxOpen = maxOpen }
  /** @param {{execution_id:string, artifact_sha256:string, index:number, total:number, chunk_b64:string}} a @returns {{ok:true, received:true, artifact_sha256:string, index:number}|{ok:false, code:string}} */
  put(a) {
    if (!exactKeys(a, ['task_id', 'execution_id', 'artifact_sha256', 'index', 'total', 'chunk_b64']) || !ID.test(String(a.execution_id)) || !ID.test(String(a.task_id)) || !HEX64.test(String(a.artifact_sha256))) return refuse('PROMPT_ARTIFACT.MALFORMED')
    if (!Number.isSafeInteger(a.total) || a.total < 2 || a.total > PROMPT_ARTIFACT_MAX_CHUNKS || !Number.isSafeInteger(a.index) || a.index < 0 || a.index >= a.total) return refuse('PROMPT_ARTIFACT.CHUNK_OUT_OF_RANGE')
    if (typeof a.chunk_b64 !== 'string' || !B64.test(a.chunk_b64) || a.chunk_b64.length % 4 !== 0) return refuse('PROMPT_ARTIFACT.MALFORMED')
    const raw = Buffer.from(a.chunk_b64, 'base64')
    if (raw.length === 0 || raw.length > PROMPT_ARTIFACT.chunkBytes || raw.toString('base64') !== a.chunk_b64) return refuse('PROMPT_ARTIFACT.MALFORMED')
    const key = `${a.execution_id}\n${a.artifact_sha256}`; let e = this.#open.get(key)
    if (!e) { if (this.#open.size >= this.maxOpen) return refuse('PROMPT_ARTIFACT.TOO_MANY_OPEN'); e = { total: a.total, chunks: new Map(), bytes: 0 }; this.#open.set(key, e) }
    if (e.total !== a.total) return refuse('PROMPT_ARTIFACT.TOTAL_MISMATCH')
    const had = e.chunks.get(a.index)
    if (had) return had.equals(raw) ? Object.freeze({ ok: true, received: true, artifact_sha256: a.artifact_sha256, index: a.index }) : refuse('PROMPT_ARTIFACT.CHUNK_CONFLICT') // a resend is idempotent; different bytes never replace
    if (e.bytes + raw.length > PROMPT_ARTIFACT.maxBytes) { this.#open.delete(key); return refuse('PROMPT_ARTIFACT.TOO_LARGE') }
    e.chunks.set(a.index, raw); e.bytes += raw.length
    return Object.freeze({ ok: true, received: true, artifact_sha256: a.artifact_sha256, index: a.index })
  }
  /** @returns {{ok:true, prompt:string, sha256:string}|{ok:false, code:string}} the assembled prompt (single use; the entry is dropped on every outcome) */
  take(executionId, descriptor) {
    if (!validArtifactDescriptor(descriptor)) return refuse('PROMPT_ARTIFACT.MALFORMED')
    const key = `${executionId}\n${descriptor.sha256}`; const e = this.#open.get(key); this.#open.delete(key)
    if (!e) return refuse('PROMPT_ARTIFACT.UNKNOWN')
    if (e.total !== descriptor.chunks) return refuse('PROMPT_ARTIFACT.TOTAL_MISMATCH')
    for (let i = 0; i < e.total; i += 1) if (!e.chunks.has(i)) return refuse('PROMPT_ARTIFACT.INCOMPLETE')
    const buf = Buffer.concat([...Array(e.total).keys()].map((i) => e.chunks.get(i)))
    if (buf.length !== descriptor.bytes) return refuse('PROMPT_ARTIFACT.SIZE_MISMATCH')
    const sha = createHash('sha256').update(buf).digest('hex'); if (sha !== descriptor.sha256) return refuse('PROMPT_ARTIFACT.DIGEST_MISMATCH')
    let prompt; try { prompt = new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { return refuse('PROMPT_ARTIFACT.NOT_UTF8') }
    return Object.freeze({ ok: true, prompt, sha256: sha })
  }
  /** Drop every artifact of an execution (its session ended or was abandoned). */
  discard(executionId) { for (const k of [...this.#open.keys()]) if (k.startsWith(`${executionId}\n`)) this.#open.delete(k) }
  get open() { return this.#open.size }
}
