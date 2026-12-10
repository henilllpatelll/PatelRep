// Developer Harness V3 (D3.9-R A2) — the module-private registry of FENCING CREDENTIALS. Only trusted-exclusion.mjs registers a credential, and only for an exclusion it MINTED from a held kernel lock plus an
// issuer-signed generation recorded in the ledger. The ledger's write boundary (Ledger.armFence) reads the credential from HERE, never from the caller: an object literal, a copy or a proxy of an exclusion has none.
// No imports: the ledger depends on this file without depending on the kernel-lock (network) module.
const CREDENTIALS = new WeakMap() // exclusion object -> { ledgerIdentity, rowId, digest, held }
let sealed = false
/** Called ONCE by trusted-exclusion.mjs at load; returns the registration function and closes the door for everyone else. */
export function claimRegistrar() {
  if (sealed) throw new Error('FENCING.REGISTRAR_ALREADY_CLAIMED')
  sealed = true
  return (exclusion, credential) => { CREDENTIALS.set(exclusion, Object.freeze({ ...credential })) }
}
/** @returns {{ledgerIdentity:string, rowId:number, digest:string, held:()=>boolean}|null} */
export const fencingCredentialOf = (exclusion) => (exclusion && typeof exclusion === 'object' ? CREDENTIALS.get(exclusion) ?? null : null)
