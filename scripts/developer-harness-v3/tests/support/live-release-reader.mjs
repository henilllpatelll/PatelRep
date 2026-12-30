// Gamma C-8 (test support, not a test file) — the LIVE-PROVENANCE reader for a release harness: the delivery_verifier issuer composed exactly as transports/reader/reader-assembly.mjs composes it in the
// dh3-reader account — GitHub REST client -> reader-handlers (with the full production model, production-view.mjs) -> the in-process remote state (remote-state.mjs: repository, job facts, monotonic,
// staleness) -> a reader fact source DECLARED 'live' (reader-facts.mjs) -> DeliveryIssuer with independent facts (identifier-only requests, branded views, the reader's own git facts) and the SAME key, policy,
// store, release-reader extension, restore authorities and P10 pins as the simulated reader it replaces. The reader loop refreshes the view BEFORE it serves each issuer request (reader-assembly `refresh`).
// What is NOT the live deployment here (stated): the GitHub REST service is the fake of tests/support/fake-github-world.mjs over the simulated world, the App token is a test string, and the reader runs in the
// test process (no account boundary). The pre-release stages (delivery, merge) ran on the labelled simulated reader; `attachLiveReader` replaces it at the release stage, keeping the reader's durable store.
import path from 'node:path'
import { createGitHubClient } from '../../transports/github/github-client.mjs'
import { createReaderHandlers } from '../../transports/github/reader-handlers.mjs'
import { createProductionModel, fileHealthStore } from '../../transports/github/production-view.mjs'
import { createRemoteStateReader } from '../../orchestrator/live/remote-state.mjs'
import { createReaderFactSource, createReaderGitFacts } from '../../orchestrator/reader/reader-facts.mjs'
import { SimulatedDeliveryIssuer } from '../../orchestrator/sim/sim-issuer.mjs' // the DeliveryIssuer under the simulation's ceiling: these worlds merge and release
import { RESTORE_SEAL_READER_EXTENSION, createReleaseReaderExtension } from '../../orchestrator/issuer/release-reader.mjs'
import { Ledger } from '../../orchestrator/ledger/ledger.mjs'
import { createFacts } from '../../orchestrator/sim/facts-sim.mjs'
import { createFakeGitHubWorld } from './fake-github-world.mjs'

/**
 * Replace the harness's delivery_verifier with the live-provenance reader. @param {object} h  a release harness (orchestrator/sim/release-harness.mjs) @param {{faults?:object, maxViewAgeMs?:number}} o
 * @returns {{issuer:DeliveryIssuer, world:object, remote:object, source:object, refreshes:()=>object[]}}
 */
export function attachLiveReader(h, { faults = {}, maxViewAgeMs = 60_000 } = {}) {
  const clock = h.clock.now; const repository = h.github.repository
  const world = createFakeGitHubWorld({ github: h.github, production: h.production, clock, faults })
  const client = createGitHubClient({ repository, token: async () => `ghs_${'S'.repeat(36)}`, fetchImpl: world.fetchImpl, clock })
  const productionModel = createProductionModel({ client, fetchImpl: world.fetchImpl, endpoints: world.endpoints, healthStore: fileHealthStore(path.join(h.dirs.root, 'reader-production-health.jsonl')), clock })
  let issuer = null
  const reader = createReaderHandlers({ client, clock, fetchImpl: world.fetchImpl, runtimeEndpoints: world.endpoints, claimRequestIds: () => (issuer ? issuer.retainedRequestIds() : []), productionModel })
  const localPort = Object.freeze({ call: async (op, args) => { const f = reader.handlers.remote_reader?.[op]; if (typeof f !== 'function') throw Object.assign(new Error('READER.OPERATION_NOT_ALLOWED'), { code: 'READER.OPERATION_NOT_ALLOWED' }); return f(args, {}) } })
  const remote = createRemoteStateReader({ port: localPort, custody: Object.freeze({ credentialFor: () => Object.freeze({ scope: 'delivery_verifier' }) }), clock, repository, maxAgeMs: maxViewAgeMs })
  const source = createReaderFactSource({ read: () => remote.view(), jobLog: (r, a) => remote.jobLog(r, a), repository, provenance: 'live' })
  const old = h.issuers.delivery_verifier; const ext = old.extensions.find((e) => Array.isArray(e?.p10WorkflowBlobs)) // the SAME release-reader contract as the simulated reader
  old.close() // the reader process restarts with the live composition: the SAME durable store (delivery-harness.mjs names it), key and policy
  const ro = Ledger.openReadOnly(h.dirs.ledger, { clock })
  issuer = new SimulatedDeliveryIssuer({ identity: 'delivery_verifier', keyId: h.pol.keyIds.delivery_verifier, keyDir: h.dirs.keys, ledger: ro, policy: h.policy, reader: source,
    facts: createReaderGitFacts(createFacts({ sim_world_dir: h.dirs.world })), clock, storeFile: path.join(h.dirs.issuer, 'delivery-delivery_verifier.sqlite'), extensions: [ext ?? createReleaseReaderExtension(), RESTORE_SEAL_READER_EXTENSION],
    p10WorkflowBlobs: old.p10WorkflowBlobs, restoreAuthorities: [h.restoreAuthority.authority], restoreEpochWitness: (id) => h.restoreAuthority.attestEpoch({ ledgerIdentity: id, at: clock() }), independentFacts: true })
  const log = []; let closed = false
  const served = Object.freeze({
    identity: 'delivery_verifier', live: true,
    /** the reader loop: refresh the view, then serve the request from it (a refresh that fails serves nothing new: the stale snapshot refuses by age) */
    async handle(op, params) {
      const r = await remote.refresh(); const e = { at: clock(), op, params: { ...params }, ok: r.ok, code: r.ok ? null : r.code }; log.push(e)
      if (!r.ok && !remote.freshness()) return { ok: false, code: r.code }
      const out = await issuer.handle(op, params); const p = out?.envelope?.payload
      if (op === 'observe_intent') Object.assign(e, { served: out.ok === true, refusal: out.ok ? null : out.code, state: p?.state ?? null, read_id: p?.read_id ?? null, details: p?.details ?? null }) // what the reader SIGNED (the test reads it back)
      return out
    },
    retainedRequestIds: () => issuer.retainedRequestIds(), close: () => { if (closed) return; closed = true; issuer.close(); ro.close() },
  })
  h.issuers.delivery_verifier = served; h.delivery.verifier = served // the harness closes it with the other issuers
  return { issuer, world, remote, source, served, reader, refreshes: () => log }
}
