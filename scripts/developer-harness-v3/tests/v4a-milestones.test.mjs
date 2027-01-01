// Milestone 1 package 1 (doc 94 §2, D1 to D3 and §7 test 1, 2): the milestone table is complete against the REAL inventories, the ceiling is M1, nothing above the ceiling is ever allowed, and a milestone is active only with a
// current record and satisfied gates.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadContractFile } from '../authority/contract.mjs'
import { GATES, gateSatisfied, liveExecutionAllowed } from '../orchestrator/activation-gates.mjs'
import { ACTIVATION_SOURCE_BRAND } from '../orchestrator/effects/brands.mjs'
import { DELIVERY_OPS, EXTENSION_DOMAINS, EXTENSION_GRANTS } from '../orchestrator/issuer/delivery-issuer.mjs'
import { OPS } from '../orchestrator/issuer/issuer-core.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'
import * as S from '../orchestrator/milestone-state.mjs'
import * as M from '../orchestrator/milestones.mjs'
import { MILESTONE_ADDED } from './d36-closure-fixture.mjs'

const contract = loadContractFile()
const actions = Object.entries(contract.actions).filter(([, a]) => a.class !== 'prohibited').map(([k]) => k)
const prohibited = Object.entries(contract.actions).filter(([, a]) => a.class === 'prohibited').map(([k]) => k)
const evidence = Array.isArray(contract.evidence_types) ? contract.evidence_types : Object.keys(contract.evidence_types)
const issuerOps = [...new Set([...Object.values(OPS).flat(), ...Object.values(DELIVERY_OPS).flat(), ...Object.keys(EXTENSION_GRANTS)])]
const docs = EXTENSION_DOMAINS.map((d) => d.replace('patelrep-developer-harness-v3-', '').trim())

test('every gate has exactly one class and the register carries every gate of the table', () => {
  const ids = GATES.map((g) => g.id); assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(M.tableProblems('gate', ids), [])
  assert.deepEqual(MILESTONE_ADDED.map((id) => M.classOf('gate', id)), ['M1', 'M2', 'M3', 'M3'], 'the four gates of doc 94')
  assert.deepEqual(Object.fromEntries(['M1', 'M2', 'M3'].map((m) => [m, M.gatesOf(m).length])), { M1: 33, M2: 4, M3: 7 })
  assert.equal(Object.values(M.GATE_CLASS).filter((c) => c === M.CAPABILITY).length, 3)
  for (const g of GATES.filter((x) => gateSatisfied(x))) assert.equal(M.classOf('gate', g.id), 'M1', `${g.id}: a satisfied gate is an M1 gate`)
})

test('every role, action, credential identity, evidence type, document, issuer operation and port operation has exactly one class', () => {
  assert.deepEqual(M.tableProblems('role', Object.keys(ROLE_ACCOUNTS).concat(Object.hasOwn(ROLE_ACCOUNTS, 'controller') ? [] : ['controller'])), [])
  assert.deepEqual(M.tableProblems('action', actions.filter((a) => a !== M.CREDENTIAL_ACTION)), [])
  assert.ok(actions.includes(M.CREDENTIAL_ACTION), 'the credential action exists and is decided per identity')
  assert.deepEqual(M.tableProblems('credential', contract.actions[M.CREDENTIAL_ACTION].identities ?? contract.actions[M.CREDENTIAL_ACTION].allowed_identities), [])
  assert.deepEqual(M.tableProblems('evidence', evidence.filter((e) => !e.startsWith('$'))), [])
  assert.deepEqual(M.tableProblems('document', docs), [])
  assert.deepEqual(M.tableProblems('issuer_operation', issuerOps), [])
  assert.deepEqual(M.tableProblems('port', Object.keys(LIVE_PORTS)), [])
  for (const [id, p] of Object.entries(LIVE_PORTS)) assert.deepEqual(M.tableProblems('port', Object.keys(p.ops), id), [], id)
})

test('an unclassified item, a class without an item and an unknown table are problems (deny by default)', () => {
  const ids = Object.keys(M.GATE_CLASS)
  assert.deepEqual(M.tableProblems('gate', [...ids, 'G-NEW']), ['MILESTONE.UNCLASSIFIED:gate:G-NEW'])
  assert.deepEqual(M.tableProblems('gate', ids.slice(1)), [`MILESTONE.CLASS_WITHOUT_ITEM:gate:${ids[0]}`])
  assert.deepEqual(M.tableProblems('port', ['merge_pull', 'force_merge'], 'merger'), ['MILESTONE.UNCLASSIFIED:port.merger:force_merge'])
  assert.deepEqual(M.tableProblems('port', [], 'no_such_port'), ['MILESTONE.TABLE_UNKNOWN:port'])
  for (const k of ['gates', '__proto__', 'constructor', undefined, null]) assert.equal(M.tableProblems(k, []).length, 1, String(k))
  assert.equal(M.tableProblems('gate', null).length, 1)
})

test('the pure ceiling rule: every combination of class and ceiling, and nothing unknown', () => {
  const rank = { M1: 1, M2: 2, M3: 3 }
  for (const c of M.MILESTONES) for (const top of M.MILESTONES) assert.equal(M.withinCeiling(c, top), rank[c] <= rank[top], `${c} under ${top}`)
  for (const bad of [M.OWNER_ONLY, M.CAPABILITY, null, undefined, '', 'M0', 'M4', 'm1', 0, ['M1'], {}]) { for (const top of M.MILESTONES) assert.equal(M.withinCeiling(bad, top), false, `class ${String(bad)}`); assert.equal(M.withinCeiling('M1', bad), false, `ceiling ${String(bad)}`) }
})

test('the ceiling of this code is M1 and every merge, production and recovery item is refused by name', () => {
  assert.equal(M.MILESTONE_CEILING, 'M1')
  for (const r of ['merge', 'production_release', 'production_recovery']) assert.equal(M.ceilingAllows('role', r), false, r)
  for (const a of ['merge_pull_request', 'production_release', 'production_recovery', 'promote_policy']) for (const id of ['owner', 'merger', 'orchestrator', undefined]) assert.equal(M.ceilingAllowsAction(a, id), false, `${a} as ${id}`)
  for (const id of ['merger', 'production_releaser', 'recovery', 'owner', undefined]) assert.equal(M.ceilingAllowsAction('access_credential', id), false, `credential of ${id}`)
  for (const id of ['trusted_publisher', 'delivery_verifier']) assert.equal(M.ceilingAllowsAction('access_credential', id), true, id)
  for (const p of prohibited) assert.equal(M.ceilingAllowsAction(p, 'owner'), false, p)
  for (const e of ['merge_receipt', 'release_decision', 'release_admission', 'release_receipt', 'recovery_admission', 'recovery_receipt', 'production_verification', 'policy_promotion_approval']) assert.equal(M.ceilingAllows('evidence', e), false, e)
  for (const d of EXTENSION_DOMAINS) assert.equal(M.withinCeiling(M.documentClassOfDomain(d), M.MILESTONE_CEILING), false, JSON.stringify(d))
  for (const o of ['issue_merge_receipt', 'observe_merge_strategy', 'issue_release_decision', 'issue_release_admission', 'issue_release_receipt', 'issue_production_verification', 'issue_recovery_admission', 'issue_recovery_receipt', 'observe_production', 'observe_merge_order']) assert.equal(M.ceilingAllows('issuer_operation', o), false, o)
  for (const [p, o] of [['merger', 'merge_pull'], ['releaser', 'dispatch_workflow'], ['recovery', 'dispatch_workflow'], ['production_reader', 'read_runs'], ['production_reader', 'read_artifacts'], ['production_reader', 'read_runtime'], ['release_range', 'read_commits']]) assert.equal(M.ceilingAllows('port', p, o), false, `${p}.${o}`)
})

test('what Milestone 1 needs is not refused by the ceiling', () => {
  for (const a of ['publish_candidate_branch', 'open_draft_pull_request', 'mark_pull_request_ready', 'rerun_ci_jobs', 'dispatch_staging_candidate', 'verify_delivery_eligibility', 'send_notification']) assert.equal(M.ceilingAllowsAction(a), true, a)
  assert.equal(M.ceilingAllows('port', 'release_range', 'read_main'), true)
  assert.deepEqual(Object.keys(LIVE_PORTS).filter((id) => !M.portsWithinCeiling().includes(id)), ['merger', 'releaser', 'recovery', 'production_reader'])
})

/** The safeguarded actions a policy of Milestone 1 may enable (doc 94 P-1), a fixed list. */
const M1_ACTIVE = ['start_bypass_permissions_session', 'publish_candidate_branch', 'open_draft_pull_request', 'update_pull_request_metadata', 'mark_pull_request_ready', 'rerun_ci_jobs', 'dispatch_staging_candidate', 'verify_delivery_eligibility']
const NOT_M1_ACTIVE = ['merge_pull_request', 'production_release', 'production_recovery', 'access_credential', 'promote_policy']
test('what a policy may grant: every M1 role and the whole M1 action list pass; each role, action or forward fix above the ceiling is named alone, and an unknown name is refused like one above it', () => {
  assert.deepEqual(Object.entries(contract.actions).filter(([, a]) => a.class === 'safeguarded').map(([k]) => k).sort(), [...M1_ACTIVE, ...NOT_M1_ACTIVE].sort(), 'the two lists are all the actions a policy can enable')
  const roles = Object.keys(ROLE_ACCOUNTS).filter((r) => !['merge', 'production_release', 'production_recovery'].includes(r)); assert.equal(roles.length, 15)
  const of = (over = {}) => ({ ...contract, activation: { active_actions: over.actions ?? M1_ACTIVE }, live_authority: { accounts: { roles: Object.fromEntries([...roles, ...(over.roles ?? [])].map((r) => [r, {}])) }, derived_tasks: { enabled: false, max_depth: 1, max_per_incident: 1 } } })
  const ask = M.policyCeilingProblems; assert.deepEqual(ask(of()), []); assert.deepEqual(ask(contract), [], 'the reviewed contract only declares what is above the ceiling'); for (const a of M1_ACTIVE) assert.deepEqual(ask(of({ actions: [a] })), [], a)
  for (const r of ['merge', 'production_release', 'production_recovery', 'merge_helper', 'toString']) assert.deepEqual(ask(of({ roles: [r] })), ['POLICY.ROLE_ABOVE_CEILING:' + r])
  for (const a of [...NOT_M1_ACTIVE, 'force_push', 'merge_two', 'toString', '']) { assert.deepEqual(ask(of({ actions: [...M1_ACTIVE, a] })), ['POLICY.ACTION_ABOVE_CEILING:' + a]); assert.deepEqual(ask({ activation: { active_actions: [a] } }), ['POLICY.ACTION_ABOVE_CEILING:' + a], 'also without live_authority') }
  const all = of({ roles: ['merge', 'x'.repeat(90)], actions: ['promote_policy', 'promote_policy'] }); all.live_authority.derived_tasks.enabled = true
  assert.deepEqual(ask(all), ['POLICY.ROLE_ABOVE_CEILING:merge', 'POLICY.ROLE_ABOVE_CEILING:' + 'x'.repeat(60), 'POLICY.ACTION_ABOVE_CEILING:promote_policy', 'POLICY.DERIVED_TASKS_ABOVE_CEILING'], 'every fault once, a long name cut')
})
test('what a policy may grant: a member that is missing or cannot be read is a problem, never "nothing found", and nothing throws', () => {
  const ask = M.policyCeilingProblems; const good = () => ({ activation: { active_actions: [] }, live_authority: { accounts: { roles: { publisher: {} } }, derived_tasks: { enabled: false } } }); assert.deepEqual(ask(good()), [])
  const [accounts, activation, derived] = ['POLICY.CEILING_UNREADABLE:accounts', 'POLICY.CEILING_UNREADABLE:activation', 'POLICY.DERIVED_TASKS_ABOVE_CEILING']; const odd = [undefined, null, 'x', 0, 1, true, ['publisher'], () => 1]
  const put = (at, value) => { const c = good(); const last = at.at(-1); const holder = at.slice(0, -1).reduce((o, k) => o[k], c); if (value === undefined) delete holder[last]; else holder[last] = value; return ask(c) }
  for (const x of odd) {
    assert.deepEqual(ask(x), [accounts, activation, derived], String(x)); if (x !== undefined) assert.deepEqual(put(['live_authority'], x), [accounts, derived], String(x))
    assert.deepEqual(put(['live_authority', 'accounts'], x), [accounts]); assert.deepEqual(put(['live_authority', 'accounts', 'roles'], x), [accounts]); assert.deepEqual(put(['activation'], x), [activation]); assert.deepEqual(put(['live_authority', 'derived_tasks'], x), [derived])
    if (!Array.isArray(x)) assert.deepEqual(put(['activation', 'active_actions'], x), [activation]); assert.deepEqual(put(['live_authority', 'derived_tasks', 'enabled'], x), [derived], 'only exactly false is off')
  }
  assert.deepEqual(put(['live_authority'], undefined), [], 'no live_authority: no account and no forward fix to ask for'); assert.deepEqual(put(['live_authority', 'derived_tasks', 'enabled'], 'false'), [derived])
  for (const [entry, shown] of [[undefined, 'undefined'], [null, 'object'], [['publish_candidate_branch'], 'object'], [Object.create(null), 'object'], [Symbol('x'), 'symbol'], [7, 'number']]) assert.deepEqual(put(['activation', 'active_actions'], [entry]), ['POLICY.ACTION_ABOVE_CEILING:' + shown])
  assert.deepEqual(put(['activation', 'active_actions'], new Array(1)), ['POLICY.ACTION_ABOVE_CEILING:undefined'], 'a hole is an entry too'); assert.deepEqual(put(['live_authority', 'accounts', 'roles'], JSON.parse('{"__proto__": {}}')), ['POLICY.ROLE_ABOVE_CEILING:__proto__'])
})

test('names outside the tables and prototype names are never allowed', () => {
  for (const n of ['toString', '__proto__', 'constructor', 'hasOwnProperty', '', 'M1', undefined, null, 1, ['publisher']]) {
    for (const k of ['gate', 'role', 'action', 'credential', 'evidence', 'document', 'issuer_operation', 'nothing']) assert.equal(M.ceilingAllows(k, n), false, `${k} ${String(n)}`)
    assert.equal(M.ceilingAllows('port', n, 'send_notice'), false); assert.equal(M.ceilingAllows('port', 'owner_notifier', n), false); assert.equal(M.portMilestone(n), null)
  }
  for (const d of ['patelrep-developer-harness-v3-evidence\n', 'merge-receipt', 'patelrep-developer-harness-v3-merge-receipt', null]) assert.equal(M.documentClassOfDomain(d), null)
  assert.deepEqual([M.gatesOf('capability'), M.gatesOf(undefined), M.milestonesUpTo('M4'), M.milestonesUpTo('M1'), M.milestonesUpTo('M3')], [[], [], [], ['M1'], ['M1', 'M2', 'M3']])
})

test('an operation is never below the milestone of its port\'s role, and a port never below its gates', () => {
  const rank = (c) => M.MILESTONES.indexOf(c)
  for (const [id, p] of Object.entries(LIVE_PORTS)) for (const op of Object.keys(p.ops)) {
    const c = rank(M.classOf('port', id, op)); assert.ok(c >= rank(M.classOf('role', p.role)), `${id}.${op} against role ${p.role}`)
    for (const g of p.gates) { const gc = M.classOf('gate', g); if (gc !== M.CAPABILITY) assert.ok(c >= rank(gc), `${id}.${op} against ${g}`) }
  }
})

test('the module is pure and its tables cannot be changed', () => {
  const src = readFileSync(new URL('../orchestrator/milestones.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /^\s*import\b|\bimport\s*\(|process\.|Date\.|globalThis/m)
  for (const t of [M.MILESTONES, M.GATE_CLASS, M.ROLE_CLASS, M.ACTION_CLASS, M.CREDENTIAL_IDENTITY_CLASS, M.EVIDENCE_CLASS, M.DOCUMENT_CLASS, M.ISSUER_OPERATION_CLASS, M.PORT_OPERATION_CLASS, ...Object.values(M.PORT_OPERATION_CLASS)]) assert.ok(Object.isFrozen(t))
  assert.throws(() => { M.ROLE_CLASS.merge = 'M1' }, TypeError)
})

// ---- doc 94 D1 to D3: is a milestone active? (orchestrator/milestone-state.mjs) ----
const AW = S.AWAITING_ACCEPTANCE
const as = (status, only = () => true) => GATES.map((g) => (only(g) ? { ...g, status } : g))
const closedAll = as('closed')
/** A register in which every gate is closed except the named ones, which wait for their acceptance. */
const waiting = (...ids) => closedAll.map((g) => (ids.includes(g.id) ? { ...g, status: AW } : g))
const rec = (milestone, ids = [], over = {}) => ({ milestone, effect: 'activate', gates: ids.map((gate) => ({ gate })), ...over })
/** A branded activation source as the later record module makes it: `records` = {M1: record, ...}. */
const source = (records) => { const s = { current: (m) => records[m] ?? null }; ACTIVATION_SOURCE_BRAND.add(s); return s }
const all = source({ M1: rec('M1'), M2: rec('M2'), M3: rec('M3') })

test('today no milestone is active: no source, no awaiting gate, 31 unsatisfied gates in the register', () => {
  for (const m of M.MILESTONES) { assert.equal(S.milestoneActive(m), false, m); assert.equal(S.milestoneActive(m, all), false, `${m}: valid records do not help while gates are open`) }
  const s = S.milestoneState('M1', all); assert.deepEqual(s.problems, []); assert.deepEqual(s.open, GATES.filter((g) => M.classOf('gate', g.id) === 'M1' && !gateSatisfied(g)).map((g) => g.id)); assert.equal(s.open.length, 17)
  assert.ok(!GATES.some((g) => g.status === AW), 'no gate awaits acceptance'); assert.equal(GATES.filter((g) => !gateSatisfied(g)).length, 31)
})

test('M1 needs a current record AND all M1 gates; gates of M2, M3 and capability gates do not hold it up', () => {
  assert.equal(S.milestoneActive('M1', all, closedAll), true); assert.deepEqual(S.milestoneState('M1', null, closedAll).problems, ['MILESTONE.NO_CURRENT_RECORD:M1'])
  assert.equal(S.milestoneActive('M1', all, as('closed', (g) => M.classOf('gate', g.id) === 'M1')), true, 'the other gates keep their real status')
  for (const id of M.gatesOf('M1')) for (const status of ['open', 'prepared', 'risk_accepted', AW, undefined, 'Closed']) {
    const s = S.milestoneState('M1', all, closedAll.map((g) => (g.id === id ? { ...g, status } : g))); if (id === 'G-PROVIDER-AUTH' && status === 'risk_accepted') { assert.equal(s.active, true, 'its complete risk binding still counts'); continue }
    assert.equal(s.active, false, `${id} ${status}`); assert.deepEqual(s.open, [id])
  }
})

test('the ceiling refuses M2 and M3 even with every gate closed and valid records for them', () => {
  for (const m of ['M2', 'M3']) { const s = S.milestoneState(m, all, closedAll); assert.deepEqual([s.active, s.problems], [false, ['MILESTONE.ABOVE_CEILING']], m); assert.equal(S.milestoneActive(m, all, closedAll), false) }
  for (const m of ['M0', 'M4', 'm1', '', null, undefined, 1, ['M1'], M.OWNER_ONLY, M.CAPABILITY]) assert.equal(S.milestoneActive(m, all, closedAll), false, String(m))
  for (const id of [...M.gatesOf('M2'), ...M.gatesOf('M3'), 'G-UNATTENDED-LONG-WAIT']) { const cls = M.classOf('gate', id); assert.equal(S.gateSatisfiedUnder({ id, status: AW }, source({ [cls]: rec(cls, [id]) })), false, `${id} awaiting above the ceiling`) }
})

test('every combination of ceiling and records: a milestone needs a record for itself and for everything below it', () => {
  const rank = (m) => M.MILESTONES.indexOf(m)
  for (const ceiling of M.MILESTONES) for (const milestone of M.MILESTONES) for (let bits = 0; bits < 8; bits += 1) {
    const have = M.MILESTONES.filter((_, i) => bits & (1 << i)); const src = source(Object.fromEntries(have.map((m) => [m, rec(m)])))
    const want = rank(milestone) <= rank(ceiling) && M.milestonesUpTo(milestone).every((m) => have.includes(m))
    assert.equal(S.evaluateMilestone(milestone, src, closedAll, ceiling).active, want, `${milestone} under ${ceiling} with ${have}`)
    assert.equal(S.evaluateMilestone(milestone, src, as('closed', (g) => g.id !== 'G-WORKER-ACCOUNT'), ceiling).active, false, 'an open M1 gate holds up every milestone')
  }
})

test('awaiting_acceptance counts only while a record of the gate\'s own milestone names exactly the awaiting gates', () => {
  const two = ['G-REMOTE-READER', 'G-TELEGRAM-LIVE']; const reg = waiting(...two); const state = (r) => S.milestoneState('M1', source({ M1: r }), reg)
  assert.equal(state(rec('M1', two)).active, true); assert.equal(state(rec('M1', [...two].reverse())).active, true, 'the order does not matter')
  assert.equal(S.milestoneActive('M1', null, reg), false); assert.equal(liveExecutionAllowed(reg).allowed, false, 'the old rule knows no awaiting gate')
  for (const [name, ids] of [['one missing', [two[0]]], ['one extra', [...two, 'G-ISSUER-KEYS']], ['a double name', [two[0], two[0]]], ['a third double', [...two, two[0]]], ['none', []], ['another gate', [two[0], 'G-ISSUER-KEYS']]]) {
    const s = state(rec('M1', ids)); assert.equal(s.active, false, name); assert.ok(s.problems.includes('MILESTONE.RECORD_GATES_MISMATCH:M1'), name) }
  assert.equal(S.milestoneActive('M1', source({ M1: rec('M1', ['G-ISSUER-KEYS']) }), closedAll), false, 'a record that names a closed gate')
  const g = { id: two[0], status: AW }
  assert.equal(S.gateSatisfiedUnder(g, source({ M1: rec('M1', two) })), true); assert.equal(S.gateSatisfiedUnder(g, source({ M1: rec('M1', [two[1]]) })), false); assert.equal(S.gateSatisfiedUnder(g), false)
  for (const status of ['open', 'prepared']) assert.equal(S.gateSatisfiedUnder({ id: two[0], status }, source({ M1: rec('M1', two) })), false, `${status} with a record that names it`)
})

test('only a branded source counts, and only its current, activating record of the right milestone', () => {
  for (const bad of [{ current: () => rec('M1') }, Object.create(all), { ...all }, rec('M1'), true, 'M1', 0, [], () => rec('M1'), undefined]) assert.equal(S.milestoneActive('M1', bad, closedAll), false, String(bad))
  for (const [name, r] of [['deactivated', rec('M1', [], { effect: 'deactivate' })], ['no effect', rec('M1', [], { effect: undefined })], ['of M2', rec('M2')], ['no gate list', rec('M1', [], { gates: undefined })], ['a text', 'M1'], ['true', true], ['undefined', undefined]]) {
    assert.deepEqual(S.milestoneState('M1', source({ M1: r }), closedAll).problems, ['MILESTONE.NO_CURRENT_RECORD:M1'], name) }
  let current = rec('M1'); const live = { current: () => current }; ACTIVATION_SOURCE_BRAND.add(live)
  assert.equal(S.milestoneActive('M1', live, closedAll), true); current = null; assert.equal(S.milestoneActive('M1', live, closedAll), false, 'asked again on every call')
  assert.deepEqual(GATES.filter((g, i, a) => S.gateSatisfiedUnder(g, i, a)).map((g) => g.id), GATES.filter((g) => gateSatisfied(g)).map((g) => g.id), 'an index as second argument (filter) is no source')
})

test('a register that does not match the table refuses every milestone', () => {
  const bad = { missing: closedAll.slice(1), extra: [...closedAll, { id: 'G-NEW', status: 'closed' }], double: [...closedAll, closedAll[0]], empty: [], nothing: null, text: 'closed', hole: [...closedAll, null] }
  for (const [name, gates] of Object.entries(bad)) { const s = S.milestoneState('M1', all, gates); assert.equal(s.active, false, name); assert.ok(s.problems.length > 0, name) }
})

test('milestone-state.mjs: pure, frozen answers, and nobody but the tests names another ceiling or adds a source', () => {
  const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const rel = (f) => path.relative(V3, f).split(path.sep).join('/')
  const files = readdirSync(V3, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => path.join(e.parentPath, e.name)).filter((f) => !/^(tests|node_modules)\//.test(rel(f)))
  assert.ok(files.length > 150); const users = (word) => files.filter((f) => readFileSync(f, 'utf8').includes(word)).map(rel).filter((f) => !f.startsWith('ops/sim/')).sort()
  assert.deepEqual(users('evaluateMilestone'), ['orchestrator/milestone-state.mjs']); assert.deepEqual(users('ACTIVATION_SOURCE_BRAND'), ['orchestrator/effects/brands.mjs', 'orchestrator/effects/effect-gate.mjs', 'orchestrator/live/activation-record.mjs', 'orchestrator/milestone-state.mjs', 'transports/activation-guard.mjs'], 'only the record module makes an activation source; the gate, the decision and the service guard ask for the mark')
  for (const f of ['orchestrator/effects/effect-gate.mjs', 'transports/activation-guard.mjs']) assert.doesNotMatch(readFileSync(path.join(V3, f), 'utf8'), /ACTIVATION_SOURCE_BRAND\.add/, f)
  assert.deepEqual(users('INSTALLED_ACTIVATION_BRAND'), ['orchestrator/effects/brands.mjs', 'orchestrator/live/activation-record.mjs', 'orchestrator/live/adapter-ports.mjs'], 'the mark of an installed source: made by the record module, read by the ports')
  assert.deepEqual(users('liveExecutionAllowed'), ['orchestrator/activation-gates.mjs', 'transports/acceptance-scope.mjs'], 'doc 94 D3: the old rule (every gate) decides nothing any more; the second file names it in a comment only')
  const src = readFileSync(path.join(V3, 'orchestrator/milestone-state.mjs'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(src, /\bimport\s*\(|process\.|Date\.|Math\.|globalThis|node:/); assert.doesNotMatch(src, /BRAND\.add/)
  const s = S.milestoneState('M1'); for (const x of [s, s.open, s.problems]) assert.ok(Object.isFrozen(x))
})
