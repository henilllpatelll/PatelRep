// Developer Harness V3 (V3 activation WP-E1) — the FRAME CODEC of the account transports: a 4-byte big-endian length, then that many bytes of UTF-8 JSON (one object). Shared by the controller-side IPC client
// (transports/ipc-client.mjs) and the account service (transports/account-service.mjs). Bounds are enforced on the HEADER, before any body byte is buffered, so an oversize or hostile peer can never make the
// receiver allocate more than `maxBytes` (+4). A malformed header, non-UTF-8 bytes, invalid JSON or a non-object payload poisons the decoder (fail closed: the connection is dropped, never resynchronized).
// Pure: no I/O. Frame types (v = 1):
//   request  {v, type:'request', id, role, port, op, args, deadline_at, generation?}   controller -> account service
//   cancel   {v, type:'cancel', id}                                                    controller -> account service (the result of a cancelled WRITE is uncertain)
//   response {v, type:'response', id, status, body}                                   account service -> controller
//   error    {v, type:'error', id, code, reset_at?, refused?}                          account service -> controller (sanitized code only; refused = before the handler ran)
export const FRAME_VERSION = 1
export const MAX_REQUEST_FRAME_BYTES = 128 * 1024 // PortRuntime bounds arguments at 64 KB; the envelope and a generation token fit in the rest
export const MAX_RESPONSE_FRAME_BYTES = 4 * 1024 * 1024
export const FRAME_TYPES = Object.freeze(['request', 'cancel', 'response', 'error'])
const ID = /^[0-9a-f]{32}$/
const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const fail = (code) => Object.assign(new Error(code), { code })

/** @returns {Buffer} one encoded frame; throws FRAME.TOO_LARGE / FRAME.NOT_AN_OBJECT */
export function encodeFrame(obj, maxBytes) {
  if (!plain(obj)) throw fail('FRAME.NOT_AN_OBJECT')
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || body.length > maxBytes) throw fail('FRAME.TOO_LARGE')
  const head = Buffer.alloc(4); head.writeUInt32BE(body.length, 0)
  return Buffer.concat([head, body])
}

/** Incremental decoder. `push(chunk)` returns the complete frames; any violation throws and leaves the decoder POISONED (every later push throws the same code). */
export class FrameDecoder {
  #buf = Buffer.alloc(0); #need = null; #poison = null
  constructor(maxBytes) { if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw fail('FRAME.BOUND_INVALID'); this.maxBytes = maxBytes }
  push(chunk) {
    if (this.#poison) throw fail(this.#poison)
    const out = []
    try {
      this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : Buffer.from(chunk)
      for (;;) {
        if (this.#need === null) {
          if (this.#buf.length < 4) break
          const n = this.#buf.readUInt32BE(0); if (n < 1 || n > this.maxBytes) throw fail('FRAME.TOO_LARGE') // refused on the header: the body is never buffered
          this.#need = n; this.#buf = this.#buf.subarray(4)
        }
        if (this.#buf.length < this.#need) break
        const body = this.#buf.subarray(0, this.#need); this.#buf = this.#buf.subarray(this.#need); this.#need = null
        let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(body) } catch { throw fail('FRAME.NOT_UTF8') }
        let obj; try { obj = JSON.parse(text) } catch { throw fail('FRAME.MALFORMED_JSON') }
        if (!plain(obj)) throw fail('FRAME.NOT_AN_OBJECT')
        out.push(obj)
      }
    } catch (e) { this.#poison = typeof e?.code === 'string' && e.code.startsWith('FRAME.') ? e.code : 'FRAME.MALFORMED'; throw fail(this.#poison) }
    return out
  }
}

/** Shape checks for a decoded frame of an expected type. @returns {string|null} a FRAME.* problem, or null */
export function frameProblem(f, type) {
  if (!plain(f) || f.v !== FRAME_VERSION || f.type !== type || typeof f.id !== 'string' || !ID.test(f.id)) return 'FRAME.ENVELOPE_INVALID'
  const keys = Object.keys(f).sort().join(',')
  if (type === 'request') {
    const allowed = ['args', 'deadline_at', 'id', 'op', 'port', 'role', 'type', 'v']; const withGen = [...allowed, 'generation'].sort().join(',')
    if (keys !== allowed.sort().join(',') && keys !== withGen) return 'FRAME.REQUEST_KEYS'
    if (typeof f.role !== 'string' || typeof f.port !== 'string' || typeof f.op !== 'string' || !plain(f.args) || !Number.isSafeInteger(f.deadline_at)) return 'FRAME.REQUEST_FIELDS'
    if (Object.hasOwn(f, 'generation') && !plain(f.generation)) return 'FRAME.REQUEST_FIELDS'
    return null
  }
  if (type === 'cancel') return keys === 'id,type,v' ? null : 'FRAME.CANCEL_KEYS'
  if (type === 'response') return keys === 'body,id,status,type,v' && Number.isInteger(f.status) && f.status >= 100 && f.status <= 599 && plain(f.body) ? null : 'FRAME.RESPONSE_FIELDS'
  if (type === 'error') { // `refused: true` = the service refused BEFORE its handler ran (certain); `reset_at` = a provider reset time (ms)
    const extra = Object.keys(f).filter((k) => !['v', 'type', 'id', 'code'].includes(k))
    const ok = extra.every((k) => k === 'reset_at' || k === 'refused') && typeof f.code === 'string' && CODE.test(f.code) && (f.reset_at === undefined || Number.isSafeInteger(f.reset_at)) && (f.refused === undefined || f.refused === true)
    return ok ? null : 'FRAME.ERROR_FIELDS'
  }
  return 'FRAME.TYPE_UNKNOWN'
}
export const sanitizeCode = (c, dflt) => (typeof c === 'string' && CODE.test(c) ? c : dflt)
