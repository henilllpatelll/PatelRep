// Developer Harness V3 (V3 activation, WP-D) — the READER-ACCOUNT composition of the delivery_verifier issuer with INDEPENDENT facts (G-ISSUER-INDEPENDENT-FACTS, G-LEDGER-FRESHNESS-WITNESS). The reader-side assembly
// (live/**, composed later in the dh3-reader process) calls ONLY this factory; it never constructs DeliveryIssuer directly. The factory:
//   * requires a reader fact source and the reader's own git facts (reader/reader-facts.mjs brands) and the reader's durable checkpoint store (issuer/checkpoint-signer.mjs), and refuses anything else;
//   * always constructs DeliveryIssuer with `independentFacts: true` (identifier-only requests, re-derived delivery branch, branded views) and `checkpointStore` (ONE monotonic checkpoint sequence shared by the
//     live `observe_ledger_checkpoint` op and the per-backup signer);
//   * refuses an attempt to override any of those (`reader`, `facts`, `independentFacts`, `checkpointStore` in the pass-through options).
// Expected inputs: { identity: 'delivery_verifier', keyId, keyDir (the reader account's key directory), ledger (a READ-ONLY handle: Ledger.openReadOnly), policy (loaded, pinned), storeFile (the reader's own issuer
// store), readerSource, gitFacts, checkpointStore, extensions ([createReleaseReaderExtension(...)]), restoreAuthorities, revocationWitness, restoreEpochWitness, clock }.
import { DeliveryIssuer } from './delivery-issuer.mjs'
import { CheckpointStore } from './checkpoint-signer.mjs'
import { isReaderFactSource, isReaderGitFacts } from '../reader/reader-facts.mjs'

const FORBIDDEN = Object.freeze(['reader', 'facts', 'independentFacts', 'checkpointStore'])
const fail = (code) => Object.assign(new Error(code), { code })

/** @returns {DeliveryIssuer} the reader-account issuer; throws a fixed code on any composition that is not independent */
export function createIndependentDeliveryIssuer({ readerSource, gitFacts, checkpointStore, ...rest }) {
  for (const k of FORBIDDEN) if (Object.hasOwn(rest, k)) throw fail(`ISSUER.INDEPENDENCE_OVERRIDE_REFUSED:${k}`)
  if (!isReaderFactSource(readerSource)) throw fail('ISSUER.READER_NOT_INDEPENDENT')
  if (!isReaderGitFacts(gitFacts)) throw fail('ISSUER.FACTS_NOT_INDEPENDENT')
  if (!(checkpointStore instanceof CheckpointStore)) throw fail('ISSUER.CHECKPOINT_STORE_NOT_DURABLE')
  if (rest.identity !== 'delivery_verifier') throw fail('ISSUER.IDENTITY_NOT_THE_READER')
  return new DeliveryIssuer({ ...rest, reader: readerSource, facts: gitFacts, independentFacts: true, checkpointStore })
}
