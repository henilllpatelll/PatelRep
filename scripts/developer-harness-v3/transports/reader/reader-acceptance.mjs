// Developer Harness V3 (Gamma E-13) — the READER's acceptance-only reads (served ONLY at its acceptance surface, transports/acceptance-service.mjs; no controller port offers them):
//   read_merge_strategy  {}  the repository merge settings and rulesets as the reader reads them with its own read-only credential, and the trusted contract's judgment (G-MERGE-STRATEGY-VERIFIED);
//   observe_main         {}  ONE observation of `ref:main` signed by the reader's own issuer after a fresh read: an authenticated, NON-ACTIONABLE reconciliation source (G-INTENT-EVALUATOR) — no intent, no effect.
// Both take no arguments: the reader decides what is true; the acceptance client only asks.
import { verifyMergeStrategy } from '../../orchestrator/release/merge-strategy.mjs'
import { REPOSITORY_RELEASE_CONTRACT } from '../../orchestrator/release/release-contract.mjs'

const fail = (code, certain = true) => Object.assign(new Error(code), { code, certain })
const none = (a) => a !== null && typeof a === 'object' && !Array.isArray(a) && Object.keys(a).length === 0

/** @param {{reader:{mergeSettings:Function}, refresh:()=>Promise<{ok:boolean, code?:string}>, issuer:{handle:Function}, contract?:object}} o */
export function createReaderAcceptanceHandlers({ reader, refresh, issuer, contract = REPOSITORY_RELEASE_CONTRACT }) {
  if (typeof reader?.mergeSettings !== 'function' || typeof refresh !== 'function' || typeof issuer?.handle !== 'function') throw fail('READER.ACCEPTANCE_NOT_CONFIGURED')
  return Object.freeze({
    async read_merge_strategy(a, { signal } = {}) { if (!none(a)) throw fail('READER.ARGS_REFUSED:READ_MERGE_STRATEGY'); const settings = await reader.mergeSettings({ signal }); return { status: 200, body: { settings, verdict: verifyMergeStrategy(settings, { contract }) } } },
    async observe_main(a) {
      if (!none(a)) throw fail('READER.ARGS_REFUSED:OBSERVE_MAIN')
      const r = await refresh(); if (!r?.ok) throw fail(String(r?.code ?? 'READER.REFRESH_FAILED'), false)
      const o = await issuer.handle('observe_main', {}); if (!o?.ok) throw fail(String(o?.code ?? 'ISSUER.REFUSED'), false)
      return { status: 200, body: { observation: o.envelope } }
    },
  })
}
