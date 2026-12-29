// Milestone 1 package 1 (doc 94 §2 and §7 test 1, 2): the milestone table is complete against the REAL inventories, the ceiling is M1, and nothing above the ceiling is ever allowed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadContractFile } from '../authority/contract.mjs'
import { GATES, gateSatisfied } from '../orchestrator/activation-gates.mjs'
import { DELIVERY_OPS, EXTENSION_DOMAINS, EXTENSION_GRANTS } from '../orchestrator/issuer/delivery-issuer.mjs'
import { OPS } from '../orchestrator/issuer/issuer-core.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'
import * as M from '../orchestrator/milestones.mjs'

// The four gates of doc 94 that the table already names and the register does not carry yet. The commit that adds them to activation-gates.mjs empties this list.
const NOT_YET_REGISTERED = ['G-OWNER-ACCEPTANCE-CHECKPOINT', 'G-PRODUCTION-AUTHORIZATION-CHECKPOINT', 'G-RELEASE-RECOVERY-AUTHORITY', 'G-RESTORE-SEAL-BOUNDARY']
const contract = loadContractFile()
const actions = Object.entries(contract.actions).filter(([, a]) => a.class !== 'prohibited').map(([k]) => k)
const prohibited = Object.entries(contract.actions).filter(([, a]) => a.class === 'prohibited').map(([k]) => k)
const evidence = Array.isArray(contract.evidence_types) ? contract.evidence_types : Object.keys(contract.evidence_types)
const issuerOps = [...new Set([...Object.values(OPS).flat(), ...Object.values(DELIVERY_OPS).flat(), ...Object.keys(EXTENSION_GRANTS)])]
const docs = EXTENSION_DOMAINS.map((d) => d.replace('patelrep-developer-harness-v3-', '').trim())

test('every gate has exactly one class; only the four announced gates are not in the register yet', () => {
  const ids = GATES.map((g) => g.id); assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(NOT_YET_REGISTERED.filter((id) => ids.includes(id)), [], 'a registered gate leaves NOT_YET_REGISTERED')
  assert.deepEqual(M.tableProblems('gate', [...ids, ...NOT_YET_REGISTERED]), [])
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
  for (const o of ['issue_merge_receipt', 'issue_release_decision', 'issue_release_admission', 'issue_release_receipt', 'issue_production_verification', 'issue_recovery_admission', 'issue_recovery_receipt', 'observe_production', 'observe_merge_order']) assert.equal(M.ceilingAllows('issuer_operation', o), false, o)
  for (const [p, o] of [['merger', 'merge_pull'], ['releaser', 'dispatch_workflow'], ['recovery', 'dispatch_workflow'], ['production_reader', 'read_runs'], ['production_reader', 'read_artifacts'], ['production_reader', 'read_runtime'], ['release_range', 'read_commits']]) assert.equal(M.ceilingAllows('port', p, o), false, `${p}.${o}`)
})

test('what Milestone 1 needs is not refused by the ceiling', () => {
  for (const a of ['publish_candidate_branch', 'open_draft_pull_request', 'mark_pull_request_ready', 'rerun_ci_jobs', 'dispatch_staging_candidate', 'verify_delivery_eligibility', 'send_notification']) assert.equal(M.ceilingAllowsAction(a), true, a)
  assert.equal(M.ceilingAllows('port', 'release_range', 'read_main'), true)
  assert.deepEqual(Object.keys(LIVE_PORTS).filter((id) => !M.portsWithinCeiling().includes(id)), ['merger', 'releaser', 'recovery', 'production_reader'])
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
