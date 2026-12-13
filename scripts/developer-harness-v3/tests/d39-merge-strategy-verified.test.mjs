// Developer Harness V3 — G-MERGE-STRATEGY-VERIFIED (fixtures and the simulated repository only): no merge is dispatched unless a FRESH reader-signed observation of the repository merge settings and the
// main ruleset matches the trusted release contract (merge commits only, strict gates from the trusted integration, no bypass, history protection). Live reading stays the reader's (G-REMOTE-READER).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SIMULATED_COMPLIANT_SETTINGS, verifyMergeStrategy } from '../orchestrator/release/merge-strategy.mjs'
import { REPOSITORY_RELEASE_CONTRACT } from '../orchestrator/release/release-contract.mjs'
import { rh, api, ghOps, toMergeEligible, st } from './d37-helpers.mjs'

const C = { contract: REPOSITORY_RELEASE_CONTRACT }
const S = () => structuredClone(SIMULATED_COMPLIANT_SETTINGS)
const rs = (s) => s.rulesets[0]; const rule = (s, type) => rs(s).rules.find((r) => r.type === type)
const probs = (s) => verifyMergeStrategy(s, C).problems

test('merge strategy: the compliant settings verify; the contract is merge commits only', () => {
  assert.deepEqual([...REPOSITORY_RELEASE_CONTRACT.allowed_merge_methods], ['merge'])
  const v = verifyMergeStrategy(S(), C); assert.equal(v.ok, true, v.problems.join()); assert.equal(v.ruleset_id, 17358515)
})

test('merge strategy M1/M4: squash or rebase enabled in the repository, a ruleset allowing another method, or merge commits disabled are refused', () => {
  for (const k of ['allow_squash_merge', 'allow_rebase_merge']) { const s = S(); s.repository[k] = true; assert.ok(probs(s).some((p) => p.startsWith('MERGE_STRATEGY.REPOSITORY_METHODS')), k) }
  { const s = S(); s.repository.allow_merge_commit = false; assert.ok(probs(s).some((p) => p.startsWith('MERGE_STRATEGY.REPOSITORY_METHODS'))) }
  { const s = S(); rule(s, 'pull_request').parameters.allowed_merge_methods = ['merge', 'squash']; assert.ok(probs(s).includes('MERGE_STRATEGY.RULESET_METHODS_NOT_EXACT')) }
  { const s = S(); rule(s, 'pull_request').parameters.allowed_merge_methods = ['squash']; assert.ok(probs(s).includes('MERGE_STRATEGY.RULESET_METHODS_NOT_EXACT')) }
  { const s = S(); delete s.repository.allow_rebase_merge; assert.ok(probs(s).includes('MERGE_STRATEGY.REPOSITORY_SETTINGS_INCOMPLETE')) }
})

test('merge strategy M2/M3: no active main ruleset (evaluate / disabled / another branch / excluded), or any bypass actor, is refused', () => {
  for (const e of ['evaluate', 'disabled']) { const s = S(); rs(s).enforcement = e; assert.ok(probs(s).includes('MERGE_STRATEGY.NO_ACTIVE_MAIN_RULESET'), e) }
  { const s = S(); rs(s).conditions.ref_name.include = ['refs/heads/release']; assert.ok(probs(s).includes('MERGE_STRATEGY.NO_ACTIVE_MAIN_RULESET')) }
  { const s = S(); rs(s).conditions.ref_name.exclude = ['~DEFAULT_BRANCH']; assert.ok(probs(s).includes('MERGE_STRATEGY.NO_ACTIVE_MAIN_RULESET')) }
  { const s = S(); rs(s).bypass_actors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; assert.ok(probs(s).includes('MERGE_STRATEGY.BYPASS_ACTORS:17358515')) }
  { const s = S(); s.rulesets.push({ ...structuredClone(rs(s)), id: 2, rules: [{ type: 'deletion' }], bypass_actors: [{ actor_id: 1 }] }); assert.ok(probs(s).includes('MERGE_STRATEGY.BYPASS_ACTORS:2'), 'a second active main ruleset with a bypass') }
})

test('merge strategy M5/M6: a non-strict policy, a missing gate, a gate from another integration, or missing history protection is refused', () => {
  { const s = S(); rule(s, 'required_status_checks').parameters.strict_required_status_checks_policy = false; assert.ok(probs(s).includes('MERGE_STRATEGY.NOT_STRICT')) }
  { const s = S(); rule(s, 'required_status_checks').parameters.required_status_checks = [{ context: 'CI Gate', integration_id: 15368 }]; assert.ok(probs(s).includes('MERGE_STRATEGY.GATE_NOT_REQUIRED:Staging Gate')) }
  { const s = S(); rule(s, 'required_status_checks').parameters.required_status_checks[0].integration_id = 4242; assert.ok(probs(s).includes('MERGE_STRATEGY.GATE_INTEGRATION_UNPINNED:CI Gate')) }
  { const s = S(); delete rule(s, 'required_status_checks').parameters.required_status_checks[1].integration_id; assert.ok(probs(s).includes('MERGE_STRATEGY.GATE_INTEGRATION_UNPINNED:Staging Gate'), 'any integration = unpinned') }
  for (const t of ['non_fast_forward', 'deletion']) { const s = S(); rs(s).rules = rs(s).rules.filter((r) => r.type !== t); assert.ok(probs(s).includes(`MERGE_STRATEGY.RULE_MISSING:${t}`), t) }
  { const s = S(); rs(s).rules = rs(s).rules.filter((r) => r.type !== 'required_status_checks'); assert.ok(probs(s).includes('MERGE_STRATEGY.NO_REQUIRED_STATUS_CHECKS')) }
  for (const bad of [null, {}, { repository: {}, rulesets: 'x' }, { ...S(), default_branch: 'master' }]) assert.equal(verifyMergeStrategy(bad, C).ok, false)
  assert.deepEqual(verifyMergeStrategy(S(), { contract: { allowed_merge_methods: [] } }).problems, ['MERGE_STRATEGY.CONTRACT_UNUSABLE'])
})

test('merge strategy end to end (simulated repository): a repository that allows squash, or whose settings cannot be read, gets NO merge dispatch; the compliant repository merges', async () => {
  for (const [label, settings] of [['squash enabled', (() => { const s = S(); s.repository.allow_squash_merge = true; return s })()], ['facts unreadable', null]]) {
    const h = await rh(); const id = api(h); await toMergeEligible(h, id)
    h.github.sc.mergeSettings = settings
    await h.drive({ until: () => ghOps(h, 'merge_pull').length > 0, maxRounds: 40 })
    assert.equal(ghOps(h, 'merge_pull').length, 0, `${label}: never merged`); assert.equal(st(h, id), 'merge_eligible', label)
    assert.match(h.ledger.db.prepare("SELECT last_code FROM delivery_polls WHERE task_id=? AND subject='merge'").get(id)?.last_code ?? '', /^MERGE\.STRATEGY_NOT_VERIFIED:/, `${label}: the wait names the refusal`)
    delete h.github.sc.mergeSettings; await h.drive({ until: () => st(h, id) === 'merged', maxRounds: 200 }); assert.equal(st(h, id), 'merged', `${label}: merges once the settings are compliant`); h.close()
  }
  { // a simulated repository whose merge API ALSO accepts squash reports it, and the merge-commit-only contract refuses to merge there
    const h = await rh({ gh: { allowedMergeMethods: ['merge', 'squash'] } }); const id = api(h); await toMergeEligible(h, id)
    await h.drive({ until: () => ghOps(h, 'merge_pull').length > 0, maxRounds: 40 }); assert.equal(ghOps(h, 'merge_pull').length, 0)
    assert.match(h.ledger.db.prepare("SELECT last_code FROM delivery_polls WHERE task_id=? AND subject='merge'").get(id)?.last_code ?? '', /^MERGE\.STRATEGY_NOT_VERIFIED:MERGE_STRATEGY\.REPOSITORY_METHODS:merge\+squash$/); h.close() }
})
