// D3.7 test helpers (not a test file). Everything is SIMULATED: temp ledgers, the simulated GitHub + production world, generated TEST keys, disposable P8/P9 copies.
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createReleaseHarness } from '../orchestrator/sim/release-harness.mjs'
import { authorityState, resolveAuthorityConfig } from '../orchestrator/sim/authority-state.mjs'

export const tmp = (p = 'dh37-') => mkdtempSync(path.join(os.tmpdir(), p))
/**
 * D3.9-R2 (R4: N-7, M2, EVD-1 / EVD-2) — the AUTHORITY CONFIGURATION a suite runs under is explicit and labelled (`DH3_AUTHORITY_CONFIG`); results of the three are reported SEPARATELY:
 *   p8            HISTORICAL reconstruction: proposal P8 on a disposable copy of the pre-integration authority (the configuration the D3.7-D3.9 suites were written for). The default ONLY on a pre-integration checkout;
 *   p8v2          ADMISSION-BOUND reconstruction: P8v2 instead of P8 on a disposable copy (a pre-integration checkout);
 *   integrated    THIS checkout's OWN authority, which must be recognized BY DIGEST as post-integration (P8v2 -> P9 -> P11 -> R31r1, A10 pins). Nothing is applied or reconstructed: a suite run in a checkout
 *                 that is not integrated is REFUSED (a reconstructed historical authority is never counted as integrated-authority verification). P9 is then the repository lifecycle (no reducer).
 */
//
// D3.9-F1 (doc 76 §7): the configuration is never an inherited default. It is resolved by resolveAuthorityConfig() from the DIGEST-RECOGNIZED authority state: an absent variable on a post-integration checkout is `integrated` (it can no
// longer fall back to the historical P8 reconstruction), an unknown / empty value, `integrated` on a checkout that is not post-integration, and a partially integrated or unknown authority are REFUSED when this module loads.
// `pre_integration` is a separate, always-explicit, labelled HISTORICAL harness configuration (the D3.9 chain reversed on a digest-verified disposable copy): it is honored in EVERY mode and is never selected implicitly.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const RESOLVED = resolveAuthorityConfig({ root: REPO, requested: process.env.DH3_AUTHORITY_CONFIG })
if (!RESOLVED.ok) throw new Error(RESOLVED.code)
export const AUTHORITY_CONFIG = RESOLVED.config
/** How the configuration was chosen: `explicit` (DH3_AUTHORITY_CONFIG, validated) or `digest` (derived from the recognized authority state). Reported in evidence. */
export const AUTHORITY_CONFIG_SOURCE = RESOLVED.source
/** Explicit, labelled HISTORICAL harness configurations, honored in EVERY authority mode and never selected implicitly: `pre_integration` (the authority with the D3.9 chain reversed, plus the pre-P9 lifecycle) and `p8_pre_p9`
 * (the historical P8 authority plus the pre-P9 lifecycle: the configuration the D3.7 suites were written for). Both are built on digest-verified disposable copies and are never counted as integrated-authority verification. */
export const HISTORICAL_CONFIGS = Object.freeze(['pre_integration', 'p8_pre_p9'])
export function harnessConfig(o = {}) {
  if (HISTORICAL_CONFIGS.includes(o.config)) return { config: o.config, p9: o.p9 ?? false } // explicit, labelled, historical — in every mode
  if (AUTHORITY_CONFIG === 'integrated') {
    if (authorityState(REPO).state !== 'post_integration') throw new Error('AUTHORITY_CONFIG.INTEGRATED_REQUIRES_POST_INTEGRATION_CHECKOUT')
    return { config: o.config === 'authoritative' ? 'authoritative' : 'authoritative_test', p9: false }
  }
  if (AUTHORITY_CONFIG === 'p8v2') return { config: !o.config || o.config === 'p8' ? 'p8v2' : o.config, p9: o.p9 ?? false }
  if (AUTHORITY_CONFIG !== 'p8') throw new Error(`AUTHORITY_CONFIG.UNKNOWN:${String(AUTHORITY_CONFIG).slice(0, 20)}`)
  return { config: o.config ?? 'p8', p9: o.p9 ?? false }
}
/** A release harness on the selected authority configuration (default: the labelled historical P8 one) with the P10 workflow mode simulated (unless overridden). */
export const rh = (o = {}) => createReleaseHarness({ root: o.root ?? tmp(), ...o, ...harnessConfig(o), prod: { v3Mode: true, ...(o.prod ?? {}) } })
export const api = (h, name = 'a', over = {}) => h.submit({ requirements: { text: `API change ${name}`, sim_path: `apps/api/${name}/x.py` }, scope: { allowed_paths: [`apps/api/${name}/**`], denied_paths: [] }, ...over })
export const docs = (h, name = 'd', over = {}) => h.submit({ requirements: { text: `docs ${name}`, sim_path: `docs/${name}/notes.md` }, scope: { allowed_paths: [`docs/${name}/**`], denied_paths: [] }, ...over })
export const st = (h, id) => h.ledger.getTask(id).state
export const stopped = (h, id) => !!h.ledger.getSuspension(id) || st(h, id) === 'blocked'
export const until = (h, id, states) => () => [].concat(states).includes(st(h, id)) || stopped(h, id)
export const ghOps = (h, op) => h.github.s.ops.filter((o) => o.op === op)
export const prodDispatches = (h, wf) => h.production.s.ops.filter((o) => o.op === 'dispatch' && (!wf || o.workflow.endsWith(wf)))
export const ownerActions = (h) => h.ledger.db.prepare("SELECT COUNT(*) c FROM task_events WHERE json_extract(event_json,'$.owner_action_id') IS NOT NULL").get().c
export const intentsOf = (h, action) => h.ledger.db.prepare('SELECT * FROM action_intents WHERE action=? ORDER BY created_at').all(action)
/** Drive ONLY engine + delivery (no merge / release controller) until the task is merge-eligible. */
export async function toMergeEligible(h, id, max = 400) {
  for (let i = 0; i < max && st(h, id) !== 'merge_eligible'; i += 1) { const a = await h.engine.tick(); const b = await h.delivery.tick(); if (!a.progressed && !b.progressed) h.clock.advance(5 * 60_000); if (stopped(h, id)) break }
  if (st(h, id) !== 'merge_eligible') throw new Error(`not merge_eligible: ${st(h, id)} ${JSON.stringify(h.ledger.getSuspension(id)?.diagnostics?.codes ?? null)}`)
}
export const mergeParams = (h, id, over = {}) => { const t = h.ledger.getTask(id); const d = h.ledger.delivery(id); const c = h.ledger.currentCandidate(id)
  return { repository: t.repository, branch: d.branch, pr_number: d.pr_number, head_sha: t.head_sha, head_tree: c.tree_digest, expected_base_sha: h.ledger.currentBase(id), merge_method: 'merge', ...over } }
