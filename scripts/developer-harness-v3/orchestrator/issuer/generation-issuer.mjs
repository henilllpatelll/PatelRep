// Developer Harness V3 (D3.9-R A2) — FIXTURE of the INDEPENDENT GENERATION AUTHORITY. It lives with the issuers (orchestrator/issuer/**), outside the controller's import graph: controller code verifies generation
// tokens (exclusion/generation.mjs) and never imports a signing primitive. LIVE: a separate account / service with its own key and state (G-CONTROLLER-EXCLUSION, G-ISSUER-ACCOUNTS); not provisioned.
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { canonicalize } from '../../lib/canonical.mjs'
import { FENCE_SCHEMA, GENERATION_DOMAIN } from '../exclusion/generation.mjs'
const fail = (code) => Object.assign(new Error(code), { code })

/** FIXTURE of the independent generation authority. `file` = its own durable high-water (explicitly created by `GenerationIssuer.create`; a missing or corrupt file refuses to issue). */
export class GenerationIssuer {
  #priv; #file; #highest
  constructor({ file = null, keyId = 'generation-issuer-fixture', privateKey = null } = {}) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(String(keyId))) throw fail('GENERATION.ISSUER_BAD_KEY_ID')
    const kp = privateKey ? { privateKey, publicKey: createPublicKey(privateKey) } : generateKeyPairSync('ed25519')
    this.#priv = kp.privateKey; this.keyId = keyId; this.#file = file
    this.authority = Object.freeze({ key_id: keyId, public_key: kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })
    this.#highest = file ? GenerationIssuer.#load(file) : 0
  }
  static #load(file) { let j; try { j = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { throw fail(e?.code === 'ENOENT' ? 'GENERATION.ISSUER_UNINITIALIZED' : 'GENERATION.ISSUER_STATE_CORRUPT') } if (j?.schema !== `${FENCE_SCHEMA}.issuer` || !Number.isSafeInteger(j.highest) || j.highest < 0) throw fail('GENERATION.ISSUER_STATE_CORRUPT'); return j.highest }
  /** Explicit trusted initialization of the issuer's state (refuses to overwrite existing state). */
  static create({ file, keyId, privateKey = null } = {}) { writeFileSync(file, JSON.stringify({ schema: `${FENCE_SCHEMA}.issuer`, highest: 0 }), { flag: 'wx' }); return new GenerationIssuer({ file, keyId, privateKey }) }
  get highest() { return this.#highest }
  /** Issue the next generation for `holder` on `ledgerIdentity`. The high-water is made durable BEFORE the token is returned (a crash burns a number, never reuses one). */
  issue({ ledgerIdentity, holder, at = Date.now() }) {
    if (typeof ledgerIdentity !== 'string' || !ledgerIdentity) throw fail('GENERATION.LEDGER_IDENTITY_REQUIRED')
    if (this.#file) this.#highest = GenerationIssuer.#load(this.#file) // the file is the issuer's memory, re-read every time (two issuer objects on one store stay monotonic)
    const generation = this.#highest + 1
    if (this.#file) { writeFileSync(`${this.#file}.tmp`, JSON.stringify({ schema: `${FENCE_SCHEMA}.issuer`, highest: generation })); renameSync(`${this.#file}.tmp`, this.#file) }
    this.#highest = generation
    const doc = { ledger_identity: ledgerIdentity, generation, holder: String(holder).slice(0, 80), issued_at: at, key_id: this.keyId }
    return Object.freeze({ doc: Object.freeze(doc), signature: Object.freeze({ alg: 'ed25519', key_id: this.keyId, value: sign(null, Buffer.from(`${GENERATION_DOMAIN}${canonicalize(doc)}`, 'utf8'), this.#priv).toString('base64') }) })
  }
}
