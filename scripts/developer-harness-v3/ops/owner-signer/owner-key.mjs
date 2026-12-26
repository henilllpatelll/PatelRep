// Developer Harness V3 (update A) — opens the owner's DECISION key for the signing client (cli.mjs) and the signer (signer.mjs), on the owner's device only. It is a module of its own because the signer
// offers no operation but signing an owner decision.
import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { loadSigningKey, privatePath } from '../../orchestrator/issuer/key-custody.mjs'

/**
 * The owner's key, which `policy-cli.mjs decision-keygen` always stores ENCRYPTED. The custody rules (key id, deactivation marker, presence) are loadSigningKey's, checked first on every call; only a file it
 * could not read is then tried with the passphrase. The issuers call loadSigningKey directly, so an unattended issuer has no passphrase path at all.
 * @returns {{ok:true, key:object}|{ok:false, code:string}} KEY.PASSPHRASE_REQUIRED: the key is encrypted and no passphrase was given; KEY.PASSPHRASE_REFUSED: it does not open the key
 */
export function loadOwnerKey(keyDir, keyId, passphrase = null) {
  const k = loadSigningKey(keyDir, keyId); if (k.ok || k.code !== 'KEY.UNREADABLE') return k
  let pem; try { pem = readFileSync(privatePath(keyDir, keyId), 'utf8') } catch { return k }
  if (!/^-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(pem.trimStart())) return k
  if (typeof passphrase !== 'string' || passphrase === '') return { ok: false, code: 'KEY.PASSPHRASE_REQUIRED' }
  try { const key = createPrivateKey({ key: pem, format: 'pem', passphrase }); return key.asymmetricKeyType === 'ed25519' ? { ok: true, key } : k } catch { return { ok: false, code: 'KEY.PASSPHRASE_REFUSED' } }
}
