// Developer Harness V3 (Track 1 PR-2, P14) — a STRICT JSON reader for files the owner tools read (policy bundles, signed policy envelopes).
//
// JSON.parse silently keeps the LAST of two equal keys, so a document whose duplicate key hides a different value from a reviewer than from the loader would be signed as one thing and
// read as another. parseStrictJson refuses that and every other ambiguity, with a FIXED code and no exception text:
//   JSON.NOT_A_STRING    the input is not a string
//   JSON.TOO_LARGE       more than maxBytes (UTF-8 bytes)
//   JSON.BOM             starts with a byte order mark
//   JSON.SYNTAX          anything that is not RFC 8259 JSON (comments, trailing commas, single quotes, NaN, leading zeros, raw control characters in strings, bad escapes, ...)
//   JSON.DUPLICATE_KEY   an object repeats a key at ANY depth (compared after escape decoding)
//   JSON.PROTO_KEY       a `__proto__` key at any depth (compared after escape decoding)
//   JSON.TRAILING_DATA   anything but whitespace after the one value
//   JSON.TOO_DEEP        nesting deeper than MAX_DEPTH
// The result is built from plain objects and arrays only (no prototype tricks: `__proto__` can never be set; `constructor`, `toString` etc. are ordinary own keys).
// Pure: no I/O, no environment, no clock.
export const MAX_DEPTH = 64
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

class Refusal extends Error { constructor(code) { super(code); this.code = code } }
const fail = (code) => { throw new Refusal(code) }
const WS = new Set([0x20, 0x09, 0x0a, 0x0d])
const ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
const HEX4 = /^[0-9a-fA-F]{4}$/
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y

/** @returns {{ok:true, value:*}|{ok:false, code:string}} */
export function parseStrictJson(text, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof text !== 'string') return { ok: false, code: 'JSON.NOT_A_STRING' }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || text.length > maxBytes || Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, code: 'JSON.TOO_LARGE' }
  if (text.charCodeAt(0) === 0xfeff) return { ok: false, code: 'JSON.BOM' }
  let i = 0
  const skip = () => { while (i < text.length && WS.has(text.charCodeAt(i))) i += 1 }
  const string = () => { // at the opening quote
    i += 1; let out = ''
    for (;;) {
      if (i >= text.length) fail('JSON.SYNTAX')
      const c = text.charCodeAt(i)
      if (c === 0x22) { i += 1; return out }
      if (c < 0x20) fail('JSON.SYNTAX')
      if (c === 0x5c) {
        const e = text[i + 1]
        if (e === 'u') { const h = text.slice(i + 2, i + 6); if (!HEX4.test(h)) fail('JSON.SYNTAX'); out += String.fromCharCode(parseInt(h, 16)); i += 6 } else if (Object.hasOwn(ESCAPES, e ?? '')) { out += ESCAPES[e]; i += 2 } else fail('JSON.SYNTAX')
      } else { out += text[i]; i += 1 }
    }
  }
  const value = (depth) => {
    skip()
    if (i >= text.length) fail('JSON.SYNTAX')
    const ch = text[i]
    if (ch === '{') {
      if (depth + 1 > MAX_DEPTH) fail('JSON.TOO_DEEP')
      i += 1; const o = {}; skip()
      if (text[i] === '}') { i += 1; return o }
      for (;;) {
        skip(); if (text[i] !== '"') fail('JSON.SYNTAX')
        const k = string()
        if (k === '__proto__') fail('JSON.PROTO_KEY')
        if (Object.hasOwn(o, k)) fail('JSON.DUPLICATE_KEY')
        skip(); if (text[i] !== ':') fail('JSON.SYNTAX'); i += 1
        Object.defineProperty(o, k, { value: value(depth + 1), enumerable: true, writable: true, configurable: true })
        skip()
        if (text[i] === ',') { i += 1; continue }
        if (text[i] === '}') { i += 1; return o }
        fail('JSON.SYNTAX')
      }
    }
    if (ch === '[') {
      if (depth + 1 > MAX_DEPTH) fail('JSON.TOO_DEEP')
      i += 1; const a = []; skip()
      if (text[i] === ']') { i += 1; return a }
      for (;;) {
        a.push(value(depth + 1)); skip()
        if (text[i] === ',') { i += 1; continue }
        if (text[i] === ']') { i += 1; return a }
        fail('JSON.SYNTAX')
      }
    }
    if (ch === '"') return string()
    for (const [word, v] of [['true', true], ['false', false], ['null', null]]) if (text.startsWith(word, i)) { i += word.length; return v }
    NUMBER.lastIndex = i; const m = NUMBER.exec(text)
    if (m === null) fail('JSON.SYNTAX')
    const n = Number(m[0]); if (!Number.isFinite(n)) fail('JSON.SYNTAX')
    i += m[0].length
    if (i < text.length && /[0-9.eE+-]/.test(text[i])) fail('JSON.SYNTAX') // a leading zero (01), a dangling fraction or exponent (1., 1e)
    return n
  }
  try {
    const v = value(0); skip()
    if (i < text.length) return { ok: false, code: 'JSON.TRAILING_DATA' }
    return { ok: true, value: v }
  } catch (e) { return { ok: false, code: e instanceof Refusal ? e.code : 'JSON.SYNTAX' } }
}
