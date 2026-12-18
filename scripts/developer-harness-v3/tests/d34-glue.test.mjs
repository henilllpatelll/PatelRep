// D3.4 wiring of the D3.3 components (trusted launcher, governors, recovery primitives) and the activation-gate register.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createD33Adapters, planSession } from '../orchestrator/d33-adapters.mjs'
import { Engine } from '../orchestrator/engine.mjs'
import { GATES, liveExecutionAllowed, renderRegister } from '../orchestrator/activation-gates.mjs'
import { buildTrustedLaunch, buildWorkerEnvironment, MANAGED_SETTINGS } from '../runtime/launcher.mjs'
import { normalizeAuthStatus, isSubscriptionStateRecord } from '../runtime/subscription-governor.mjs'
import { routeStage } from '../orchestrator/routing.mjs'
import { buildPolicy, NOW, trustedFor } from './helpers.mjs'
import { fileURLToPath } from 'node:url'
import { loadContractFile } from '../authority/contract.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { D36_CLOSED, D36_CLOSURE_RECORD, D36_EVIDENCE_IDS, D36_RESIDUALS, D36_RETAINED_PREPARED, D36_SECTIONS, D36_TRUSTED_MAIN, HISTORICAL_REGISTER, POST_CLOSURE_TEXT_AMENDMENTS, closedIds, entryDigest, entryDigestWithoutStatusAndClosure, historicalCounts } from './d36-closure-fixture.mjs'

const AUTH = normalizeAuthStatus({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max', planTier: 'max_5x', loginExpiresAt: '2026-12-22T08:46:11.014Z' }, { now: NOW })
const launch = (over = {}) => { const { env, origins } = buildWorkerEnvironment({ proxyUrl: 'http://127.0.0.1:3128', nodeHeapMb: 1024 }); return { ...buildTrustedLaunch({ env, origins, effectiveSettings: { ...MANAGED_SETTINGS }, authFacts: AUTH, extraUsage: { enabled: false, basis: 't' } }), ...over } }
const sonnetHigh = { ai: true, model: 'sonnet', effort: 'high', reason_codes: [] }

test('session invocation goes through the D3.3 launcher AND the D3.2 evaluator: dontAsk only, routed model + effort, never bypass, never a fallback model', () => {
  const p = buildPolicy(); const trusted = trustedFor('orchestrator', { launch: launch() })
  const r = planSession({ policy: p.policy, taskId: 'task-1', trusted, route: sonnetHigh, now: NOW, maxTurns: 20 })
  assert.ok(r.ok, JSON.stringify(r)); assert.equal(r.permission_mode, 'dontAsk'); assert.ok(r.argv.includes('--permission-mode') && r.argv.includes('dontAsk')); assert.deepEqual(r.argv.slice(-2), ['--effort', 'high']); assert.equal(r.argv[r.argv.indexOf('--model') + 1], 'sonnet')
  assert.ok(!r.argv.includes('--dangerously-skip-permissions') && !r.argv.includes('--fallback-model')); assert.equal(r.decision.decision, 'allow'); assert.ok(r.argv.includes('--strict-mcp-config') && r.argv.includes('--safe-mode'))
  // even a policy that ACTIVATES bypass never produces a bypass launch from D3.4 code
  const active = buildPolicy({ activate: ['start_bypass_permissions_session'] }); const a = planSession({ policy: active.policy, taskId: 'task-1', trusted, route: sonnetHigh, now: NOW, maxTurns: 20 })
  assert.ok(a.ok && !a.argv.includes('--dangerously-skip-permissions'))
  assert.equal(planSession({ policy: p.policy, taskId: 'task-1', trusted, route: { ai: true, wait: true, code: 'X' }, now: NOW, maxTurns: 20 }).code, 'PLAN.NOT_A_SESSION_ROUTE'); assert.equal(planSession({ policy: p.policy, taskId: 'task-1', trusted, route: { ...sonnetHigh, effort: 'max' }, now: NOW, maxTurns: 20 }).code, 'ROUTE.UNSUPPORTED_COMBINATION')
  // unverified/billing facts are refused by the evaluator, so no session plan exists
  for (const bad of [{ launch: launch({ auth: null }) }, { launch: launch({ auth: { ...launch().auth, extra_usage_enabled: true } }) }, { launch: launch({ env_names: [...launch().env_names, 'ANTHROPIC_API_KEY'] }) }]) assert.equal(planSession({ policy: p.policy, taskId: 'task-1', trusted: trustedFor('orchestrator', bad), route: sonnetHigh, now: NOW, maxTurns: 20 }).ok, false)
  assert.equal(planSession({ policy: p.policy, taskId: 'task-1', trusted, route: { ...sonnetHigh, model: 'sonnet; rm -rf /' }, now: NOW, maxTurns: 20 }).ok, false)
})

test('D3.3 adapters wire the real components; everything that would run a live session refuses; an engine will not accept them', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dh34-glue-')); const calls = []; let stopped = false
  const A = createD33Adapters({ W: { dir }, cfg: { vm: { name: 'x' }, accel: 'whpx' }, stateDir: dir, sampleHost: async () => ({ available_mb: 5000 }), readVmRecord: () => ({ schema: 'patelrep.developer-harness-v3.vm-supervisor', supervisor_pid: 1, qemu_pid: 2, marker: 'm', state: 'running' }),
    liveness: () => ({ supervisor: !stopped, qemu: !stopped, qemuImage: 'qemu-system-x86_64.exe', reused: false }), killWorkerProcesses: () => { calls.push('kill'); return true }, stopVm: async () => { calls.push('stop'); stopped = true } })
  assert.equal(A.simulated, false); assert.equal((await A.resources.sample()).accel, 'whpx'); assert.equal(A.subscription.load(), null, 'absent governor state => null => the engine blocks, never "available"')
  const rec = { schema: 'patelrep.developer-harness-v3.subscription-governor', state: 'available', next_eligible_at: null, updated_at: 1, extra_usage: { enabled: false, basis: 'b', verified_at: 1 } }; assert.ok(isSubscriptionStateRecord(rec)); A.subscription.save(rec); assert.deepEqual(A.subscription.load(), rec)
  assert.equal((await A.worker.liveness()).liveness.qemu, true); assert.deepEqual(await A.worker.cleanupGuest(), { verified: true }); assert.deepEqual(await A.worker.stopWorker(), { verified: true }); assert.deepEqual(calls, ['kill', 'stop'])
  const bad = createD33Adapters({ W: {}, cfg: { vm: {} }, stateDir: dir, sampleHost: async () => ({}), readVmRecord: () => null, liveness: () => ({}), killWorkerProcesses: () => { throw new Error('ssh down') }, stopVm: async () => { throw new Error('x') } })
  assert.deepEqual(await bad.worker.cleanupGuest(), { verified: false }, 'a failed cleanup is NEVER reported verified'); assert.deepEqual(await bad.worker.stopWorker(), { verified: false }); assert.equal((await bad.worker.liveness()).record, null)
  for (const f of [() => A.session.runUnit(), () => A.git.deriveCandidate(), () => A.tests.run(), () => A.worker.terminateSession(), () => A.worker.ensure()]) await assert.rejects(Promise.resolve().then(f), /LIVE_ADAPTER_NOT_IMPLEMENTED|WORKER_START_REQUIRES_OWNER/)
  assert.throws(() => new Engine({ ledger: {}, policy: {}, adapters: A, snapshotRoot: dir }), /SIMULATED_MODE_REQUIRES_SIMULATED_ADAPTERS/)
})

test('activation-gate register: complete, unique, honest (only the evidence-bound D3.6 formal-closure set is closed), every brief item present, and rendered for the docs', () => {
  assert.equal(new Set(GATES.map((g) => g.id)).size, GATES.length); assert.ok(GATES.every((g) => ['open', 'prepared', 'closed'].includes(g.status) && g.title && g.d34 && g.owner_step && g.source))
  // D3.6 formal closure (doc 77): before, `0 closed` ("D3.4 closes no gate"). D3.4 code still closes none (historical register: 0 closed); the ONLY closed gates are the owner-reviewed D3.6 set
  assert.equal(historicalCounts().closed, 0, 'D3.4 (and every phase through D3.9) closed no gate'); assert.deepEqual(closedIds(GATES), [...D36_CLOSED], 'exactly the D3.6 formal-closure set'); assert.equal(liveExecutionAllowed().allowed, false)
  const required = ['WORKER-ACCOUNT', 'FULL-WORKER', 'CRED-ISOLATION', 'EGRESS-FIREWALL', 'PROVIDER-AUTH', 'OWNER-AUTH', 'EXTRA-USAGE', 'ISSUER-KEYS', 'ATTESTATION', 'V3-CI', 'NEIGHBOR-TEST', 'RESIDUALS', 'D33-FOLLOWUPS', 'V2-PROVENANCE-FETCH']
  for (const r of required) assert.ok(GATES.some((g) => g.id === `G-${r}`), `G-${r} present`)
  assert.ok(GATES.every((g) => (D36_CLOSED.includes(g.id) ? g.status === 'closed' : g.status === 'open' || g.status === 'prepared')), 'every gate outside the approved set is still open or prepared'); assert.equal(renderRegister().split('\n').length, GATES.length + 2)
  assert.ok(GATES.find((g) => g.id === 'G-PROVIDER-AUTH').d34.includes('NOT a grant'))
})

test('D3.6 FORMAL CLOSURE (doc 77): exactly the five owner-approved gates are closed, each bound to its evidence; every other gate is byte-for-byte the historical entry; 43 unique; immutable; no gate closes itself; nothing activates; live execution refused while ANY gate is open or prepared', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const byId = (id) => GATES.find((g) => g.id === id)
  // 1. the historical fixture is the pre-closure register every earlier phase asserted: 43 gates, 32 open, 11 prepared, 0 closed (trusted main b9d6abb4)
  assert.deepEqual(historicalCounts(), { total: 43, open: 32, prepared: 11, closed: 0 }); assert.equal(HISTORICAL_REGISTER.trusted_main, D36_TRUSTED_MAIN)
  // 2. all 43 gates present, unique, in the historical order; nothing added, removed or renamed
  assert.equal(GATES.length, 43); assert.equal(new Set(GATES.map((g) => g.id)).size, 43); assert.deepEqual(GATES.map((g) => g.id), HISTORICAL_REGISTER.rows.map((r) => r[0]))
  // 3. the exact approved closed set; the designated-but-retained gate stays prepared; the counts after closure
  assert.deepEqual(closedIds(GATES), [...D36_CLOSED]); for (const id of D36_RETAINED_PREPARED) { assert.equal(byId(id).status, 'prepared', `${id} retained prepared (doc 77 §4.6)`); assert.ok(!Object.hasOwn(byId(id), 'closure')) }
  const by = (s) => GATES.filter((g) => g.status === s).length; assert.deepEqual({ open: by('open'), prepared: by('prepared'), closed: by('closed') }, { open: 32, prepared: 6, closed: 5 })
  // 4. every other gate is UNCHANGED (canonical digest of the whole entry); an approved gate changed ONLY prepared -> closed and gained its closure binding
  for (const [id, status, digest, digestWithoutStatus] of HISTORICAL_REGISTER.rows) {
    const g = byId(id)
    if (D36_CLOSED.includes(id)) { assert.equal(status, 'prepared', `${id} was prepared before the closure`); assert.equal(entryDigestWithoutStatusAndClosure(g), digestWithoutStatus, `${id}: nothing but status and closure changed`) }
    else if (Object.hasOwn(POST_CLOSURE_TEXT_AMENDMENTS, id)) { // Gamma E-7: exactly ONE reviewed text field changed; restoring its historical value gives back the historical entry byte for byte
      const a = POST_CLOSURE_TEXT_AMENDMENTS[id]; assert.equal(g[a.field], a.amended, `${id}: the amended ${a.field} is exactly the reviewed text`); assert.equal(g.status, status, `${id}: status unchanged`)
      assert.equal(entryDigest({ ...g, [a.field]: a.historical }), digest, `${id}: nothing but ${a.field} changed`); assert.ok(!Object.hasOwn(g, 'closure'), `${id}: an unclosed gate carries no closure evidence`)
      assert.ok(existsSync(path.join(ROOT, a.record.split(' ')[0])), `${id}: the amendment record exists`)
    } else { assert.equal(entryDigest(g), digest, `${id} is byte-for-byte the historical entry`); assert.ok(!Object.hasOwn(g, 'closure'), `${id}: an unclosed gate carries no closure evidence`) }
  }
  assert.deepEqual(Object.keys(POST_CLOSURE_TEXT_AMENDMENTS).filter((id) => D36_CLOSED.includes(id)), [], 'a text amendment never touches a closed gate')
  // 5. evidence binding: record section that exists, trusted main, live evidence identifiers, residuals kept OPEN and named in that section of the record
  const doc = readFileSync(path.join(ROOT, D36_CLOSURE_RECORD), 'utf8')
  for (const id of D36_CLOSED) {
    const c = byId(id).closure; assert.deepEqual(Object.keys(c).sort(), ['evidence', 'record', 'residuals_carried', 'trusted_main'], `${id}: closure shape`)
    assert.equal(c.record, `${D36_CLOSURE_RECORD} ${D36_SECTIONS[id]}`); assert.equal(c.trusted_main, D36_TRUSTED_MAIN)
    assert.ok(Array.isArray(c.evidence) && c.evidence.length >= 2 && c.evidence.every((s) => typeof s === 'string' && s.length >= 40), `${id}: evidence entries`)
    for (const e of D36_EVIDENCE_IDS[id]) assert.ok(c.evidence.some((s) => s.includes(e)), `${id}: evidence names ${e}`)
    assert.deepEqual(c.residuals_carried, D36_RESIDUALS[id], `${id}: residuals carried exactly`)
    const head = `### ${D36_SECTIONS[id]} ${id}`; const at = doc.indexOf(head); assert.ok(at >= 0 && doc.indexOf(head, at + 1) === -1, `${id}: the record has exactly one section ${head}`)
    const section = doc.slice(at, doc.indexOf('\n### ', at + head.length) === -1 ? undefined : doc.indexOf('\n### ', at + head.length))
    assert.match(section, /\*\*Disposition: CLOSED\*\*/, `${id}: the record section states the disposition`)
    const kept = section.split('\n').filter((l) => l.startsWith('**Residuals kept open:**')); assert.equal(kept.length, 1, `${id}: the record section has exactly one residual line`)
    assert.deepEqual([...kept[0].matchAll(/`(R-\d+|[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)`/g)].map((m) => m[1]), c.residuals_carried, `${id}: the record names EXACTLY the residuals the closure keeps open`)
  }
  assert.match(doc, /### §4\.6 G-DELIVERY-AUTHORITY[\s\S]*?\*\*Disposition: RETAINED `prepared`\*\*/, 'the record keeps G-DELIVERY-AUTHORITY prepared and says why')
  // 6. immutable at runtime (ES modules are strict): no status flip, no edit of a closure's evidence, no new gate
  for (const f of [() => { GATES[0].status = 'closed' }, () => { byId('G-DELIVERY-AUTHORITY').status = 'closed' }, () => { byId('G-V3-CI').status = 'prepared' }, () => { byId('G-V3-CI').closure.trusted_main = 'x' }, () => { byId('G-V3-CI').closure.evidence.push('x') }, () => { byId('G-TRUSTED-GIT').closure.residuals_carried.length = 0 }, () => { GATES.push({ id: 'G-X', status: 'closed' }) }, () => { delete byId('G-LIFECYCLE-P6').closure }]) assert.throws(f, TypeError)
  // 7. no gate can close itself: the register is literal data — no import, no environment, clock, randomness or computed status; exactly five literal `closed` statuses; the decision only reads
  const src = readFileSync(path.join(ROOT, 'scripts/developer-harness-v3/orchestrator/activation-gates.mjs'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.ok(!/^\s*import[\s{*]|\bimport\(|\brequire\(|\bprocess\.|\bglobalThis\b|\bnew Date\b|\bDate\.|\bMath\.|\beval\(|\bnew Function\b/m.test(src), 'the register reads nothing from its environment (no import, environment, clock, randomness or dynamic code)')
  assert.equal((src.match(/status: '(open|prepared|closed)'/g) ?? []).length, 43, 'every status is a literal'); assert.equal((src.match(/status: 'closed'/g) ?? []).length, D36_CLOSED.length); assert.equal((src.match(/status:/g) ?? []).length, 43, 'and no other status assignment exists')
  const copy = GATES.map((g) => ({ ...g })); const before = JSON.stringify(copy); liveExecutionAllowed(copy); assert.equal(JSON.stringify(copy), before, 'liveExecutionAllowed never writes')
  // 8. nothing activates: the shipped contract activates no action
  assert.deepEqual(loadContractFile().activation.active_actions, [])
  // 9. live execution is refused by the real register, and by ANY register in which even one gate is open or prepared
  const g = liveExecutionAllowed(); assert.equal(g.allowed, false); assert.deepEqual(g.open, GATES.filter((x) => !D36_CLOSED.includes(x.id)).map((x) => x.id)); assert.equal(g.open.length, 38)
  for (const x of GATES) for (const s of ['open', 'prepared']) { const r = liveExecutionAllowed(GATES.map((y) => ({ ...y, status: y.id === x.id ? s : 'closed' }))); assert.equal(r.allowed, false, `${x.id} ${s}`); assert.deepEqual(r.open, [x.id]) }
  assert.equal(liveExecutionAllowed(GATES.map((y) => ({ ...y, status: 'closed' }))).allowed, true, 'only an all-closed register would allow it')
  // 10. no delivery / credential / production boundary is weakened: every live port still waits on at least one UNCLOSED gate of its own (the publisher keeps G-DELIVERY-AUTHORITY prepared)
  for (const [name, p] of Object.entries(LIVE_PORTS)) assert.ok(p.gates.some((id) => byId(id).status !== 'closed'), `${name} still has an unclosed gate`)
  assert.equal(byId('G-DELIVERY-AUTHORITY').status, 'prepared'); assert.ok(LIVE_PORTS.publisher.gates.includes('G-DELIVERY-AUTHORITY'))
})

test('the engine never grants itself authority: routing needs a subscription admit, and a stage that is not AI-routed has no model', () => {
  assert.equal(routeStage({ stage: 'planning', task: { requirements: { text: 'x' }, acceptance: {}, scope: {}, risk_class: 'routine' }, subscription: { admit: false, reason: 'AUTH.EXTRA_USAGE_UNVERIFIED' } }).wait, true)
  assert.ok(readFileSync(new URL('../orchestrator/engine.mjs', import.meta.url), 'utf8').includes("mode !== 'simulated'"))
})
