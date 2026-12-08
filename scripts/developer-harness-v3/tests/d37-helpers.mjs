// D3.7 test helpers (not a test file). Everything is SIMULATED: temp ledgers, the simulated GitHub + production world, generated TEST keys, disposable P8/P9 copies.
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createReleaseHarness } from '../orchestrator/sim/release-harness.mjs'

export const tmp = (p = 'dh37-') => mkdtempSync(path.join(os.tmpdir(), p))
/** A release harness on the labelled P8 test configuration with the P10 workflow mode simulated (unless overridden). */
export const rh = (o = {}) => createReleaseHarness({ root: o.root ?? tmp(), config: o.config ?? 'p8', ...o, prod: { v3Mode: true, ...(o.prod ?? {}) } })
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
