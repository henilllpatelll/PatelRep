// Developer Harness V3 — G-MERGE-STRATEGY-VERIFIED (doc 77 §11 / doc 63 §7): before ANY merge dispatch the merge controller consumes a reader-signed observation of the LIVE repository merge settings and the
// main ruleset, and this pure rule decides whether they match the trusted release contract. The merge lineage V3 verifies after the fact (merge-lineage.mjs) assumes merge commits; a repository that also allows
// squash / rebase, a ruleset in `evaluate` mode, bypass actors, a non-strict status-check policy or required checks from another integration would let a merge happen in a form V3 never reviewed.
// The rule (all must hold; every problem is reported, none is waived):
//   M1 repository settings: the ENABLED merge methods are exactly the contract's allowed methods (today: merge commits only);
//   M2 exactly the main branch is targeted by at least one ACTIVE ruleset (enforcement 'active'; target 'branch'; include ~DEFAULT_BRANCH or refs/heads/main; not excluded);
//   M3 that ruleset has NO bypass actors;
//   M4 its pull_request rule allows exactly the contract's merge methods (when the rule names them) — the effective set (M1 ∩ M4) must equal the contract;
//   M5 its required_status_checks rule is STRICT and requires the trusted gate checks (CI Gate, Staging Gate) from the trusted integration (github-actions);
//   M6 non_fast_forward and deletion are blocked on main.
// Live reading is the reader's job (G-REMOTE-READER); this module only judges the observed facts. In the simulation the facts come from the simulated repository (labelled).
import { ACTIONS_APP_ID, TRUSTED_CHECKS } from '../delivery/required-checks.mjs'

const METHODS = Object.freeze({ merge: 'allow_merge_commit', squash: 'allow_squash_merge', rebase: 'allow_rebase_merge' })
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join()
const targetsMain = (rs) => { const inc = rs?.conditions?.ref_name?.include ?? []; const exc = rs?.conditions?.ref_name?.exclude ?? []; const hit = (l) => Array.isArray(l) && l.some((x) => x === '~DEFAULT_BRANCH' || x === 'refs/heads/main' || x === '~ALL'); return hit(inc) && !hit(exc) }

/**
 * @param {{repository?:object, default_branch?:string, rulesets?:object[]}|null} settings  the reader-observed facts
 * @param {{contract:{allowed_merge_methods:string[]}, gateChecks?:string[], integrationId?:number}} o
 * @returns {{ok:boolean, problems:string[], ruleset_id?:number}}
 */
export function verifyMergeStrategy(settings, { contract, gateChecks = [TRUSTED_CHECKS.ci_gate.name, TRUSTED_CHECKS.staging_gate.name], integrationId = ACTIONS_APP_ID } = {}) {
  const p = []; const want = [...(contract?.allowed_merge_methods ?? [])]
  if (!want.length || !want.every((m) => Object.hasOwn(METHODS, m))) return { ok: false, problems: ['MERGE_STRATEGY.CONTRACT_UNUSABLE'] }
  if (!plain(settings) || !plain(settings.repository) || !Array.isArray(settings.rulesets)) return { ok: false, problems: ['MERGE_STRATEGY.FACTS_MISSING'] }
  if (settings.default_branch !== 'main') p.push('MERGE_STRATEGY.DEFAULT_BRANCH_NOT_MAIN')
  const enabled = Object.keys(METHODS).filter((m) => settings.repository[METHODS[m]] === true)
  if (Object.values(METHODS).some((k) => typeof settings.repository[k] !== 'boolean')) p.push('MERGE_STRATEGY.REPOSITORY_SETTINGS_INCOMPLETE')
  if (!sameSet(enabled, want)) p.push(`MERGE_STRATEGY.REPOSITORY_METHODS:${enabled.join('+') || 'none'}`) // M1
  const active = settings.rulesets.filter((rs) => plain(rs) && rs.enforcement === 'active' && rs.target === 'branch' && targetsMain(rs))
  if (!active.length) return { ok: false, problems: [...p, 'MERGE_STRATEGY.NO_ACTIVE_MAIN_RULESET'] } // M2
  const rulesOf = (rs) => (Array.isArray(rs.rules) ? rs.rules.filter(plain) : [])
  // the ruleset that carries the gate requirement is THE governing one; every active main ruleset is checked for bypass actors (one with a bypass would let a merge skip the gates)
  for (const rs of active) if (!Array.isArray(rs.bypass_actors) || rs.bypass_actors.length) p.push(`MERGE_STRATEGY.BYPASS_ACTORS:${rs.id}`) // M3
  const gov = active.find((rs) => rulesOf(rs).some((r) => r.type === 'required_status_checks'))
  if (!gov) return { ok: false, problems: [...p, 'MERGE_STRATEGY.NO_REQUIRED_STATUS_CHECKS'] }
  const pr = active.flatMap(rulesOf).filter((r) => r.type === 'pull_request')
  if (!pr.length) p.push('MERGE_STRATEGY.NO_PULL_REQUEST_RULE')
  for (const r of pr) { const m = r.parameters?.allowed_merge_methods; if (m !== undefined && (!Array.isArray(m) || !sameSet(m.filter((x) => enabled.includes(x)), want) || m.some((x) => !want.includes(x)))) p.push('MERGE_STRATEGY.RULESET_METHODS_NOT_EXACT') } // M4
  const sc = rulesOf(gov).find((r) => r.type === 'required_status_checks')?.parameters ?? {}
  if (sc.strict_required_status_checks_policy !== true) p.push('MERGE_STRATEGY.NOT_STRICT') // M5
  const req = Array.isArray(sc.required_status_checks) ? sc.required_status_checks : []
  for (const name of gateChecks) { const c = req.filter((x) => x?.context === name); if (!c.length) p.push(`MERGE_STRATEGY.GATE_NOT_REQUIRED:${name}`); else if (c.some((x) => x.integration_id !== integrationId)) p.push(`MERGE_STRATEGY.GATE_INTEGRATION_UNPINNED:${name}`) }
  const types = new Set(active.flatMap(rulesOf).map((r) => r.type))
  for (const t of ['non_fast_forward', 'deletion']) if (!types.has(t)) p.push(`MERGE_STRATEGY.RULE_MISSING:${t}`) // M6
  return p.length ? { ok: false, problems: p } : { ok: true, problems: [], ruleset_id: gov.id }
}

/** The compliant settings the SIMULATED repository reports by default (labelled; the live facts are the reader's to read). */
export const SIMULATED_COMPLIANT_SETTINGS = Object.freeze({ simulated: true, default_branch: 'main', repository: Object.freeze({ allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false }),
  rulesets: Object.freeze([Object.freeze({ id: 17358515, enforcement: 'active', target: 'branch', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [],
    rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'pull_request', parameters: { allowed_merge_methods: ['merge'] } },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'CI Gate', integration_id: 15368 }, { context: 'Staging Gate', integration_id: 15368 }] } }] })]) })
