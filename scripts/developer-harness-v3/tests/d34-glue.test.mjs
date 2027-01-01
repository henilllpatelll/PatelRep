// D3.4 wiring of the D3.3 components (trusted launcher, governors, recovery primitives) and the activation-gate register.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createD33Adapters, planSession } from '../orchestrator/d33-adapters.mjs'
import { Engine } from '../orchestrator/engine.mjs'
import { GATES, gateSatisfied, liveExecutionAllowed, renderRegister } from '../orchestrator/activation-gates.mjs'
import { buildTrustedLaunch, buildWorkerEnvironment, MANAGED_SETTINGS } from '../runtime/launcher.mjs'
import { admitAiWork, GOVERNOR_DEFAULTS, normalizeAuthStatus, isSubscriptionStateRecord } from '../runtime/subscription-governor.mjs'
import { routeStage } from '../orchestrator/routing.mjs'
import { buildPolicy, NOW, trustedFor } from './helpers.mjs'
import { fileURLToPath } from 'node:url'
import { D33_THRESHOLDS as RESOURCE_DEFAULTS } from '../runtime/resource-governor.mjs'
import { loadContractFile } from '../authority/contract.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { APPROVED_CLOSED, BATCH_A_CLI_VERSION, BATCH_A_CLOSED, BATCH_A_CLOSURE_RECORD, BATCH_A_NOT_CLOSED, CLOSURE_SETS, D36_CLOSED, D36_CLOSURE_RECORD, D36_RETAINED_PREPARED, D36_TRUSTED_MAIN, HISTORICAL_REGISTER, LOGIN_CLOSED, LOGIN_CLOSURE_RECORD, MILESTONE_ADDED, P9_CLOSED, P9_CLOSURE_RECORD, POST_CLOSURE_TEXT_AMENDMENTS, RISK_ACCEPTED, RISK_CLOSED, RISK_RECORD, TRACKED_CONDITIONS, WORKER_CLOSED, WORKER_CLOSURE_RECORD, WORKER_NOT_CLOSED, closedIds, closureSetOf, entryDigest, entryDigestWithoutStatusAndClosure, historicalCounts, CRED_CLOSED, CRED_CLOSURE_RECORD } from './d36-closure-fixture.mjs'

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

test('activation-gate register: complete, unique, honest (only the evidence-bound owner-approved closure sets are closed), every brief item present, and rendered for the docs', () => {
  assert.equal(new Set(GATES.map((g) => g.id)).size, GATES.length); assert.ok(GATES.every((g) => ['open', 'prepared', 'closed', 'risk_accepted'].includes(g.status) && g.title && g.d34 && g.owner_step && g.source))
  // D3.6 formal closure (doc 77): before, `0 closed` ("D3.4 closes no gate"). D3.4 code still closes none (historical register: 0 closed); the ONLY closed gates are the owner-reviewed D3.6 set
  // and the owner-reviewed worker-gate set (doc 79)
  assert.equal(historicalCounts().closed, 0, 'D3.4 (and every phase through D3.9) closed no gate'); assert.deepEqual(closedIds(GATES), [...APPROVED_CLOSED], 'exactly the approved closure sets (doc 77, doc 79)'); assert.equal(liveExecutionAllowed().allowed, false)
  const required = ['WORKER-ACCOUNT', 'FULL-WORKER', 'CRED-ISOLATION', 'EGRESS-FIREWALL', 'PROVIDER-AUTH', 'OWNER-AUTH', 'EXTRA-USAGE', 'ISSUER-KEYS', 'ATTESTATION', 'V3-CI', 'NEIGHBOR-TEST', 'RESIDUALS', 'D33-FOLLOWUPS', 'V2-PROVENANCE-FETCH']
  for (const r of required) assert.ok(GATES.some((g) => g.id === `G-${r}`), `G-${r} present`)
  assert.ok(GATES.every((g) => (APPROVED_CLOSED.includes(g.id) ? g.status === 'closed' : Object.hasOwn(RISK_ACCEPTED, g.id) ? g.status === 'risk_accepted' : g.status === 'open' || g.status === 'prepared')), 'every gate outside the approved sets is still open or prepared'); assert.equal(renderRegister().split('\n').length, GATES.length + 2)
  assert.ok(GATES.find((g) => g.id === 'G-PROVIDER-AUTH').d34.includes('NOT a grant'))
})

test('APPROVED CLOSURES (doc 77 D3.6 formal closure, doc 79 worker gates, doc 80 batch A gates, doc 84 owner risk decisions, doc 85 no-release completion, doc 86 login and extra usage, doc 87 credential isolation): exactly the fifteen owner-approved gates are closed, each bound to its evidence; every other historical gate is byte-for-byte the historical entry; the four milestone gates (doc 94) follow them, open; 47 unique; immutable; no gate closes itself; nothing activates; live execution refused while ANY gate is open or prepared', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const byId = (id) => GATES.find((g) => g.id === id)
  // 1. the historical fixture is the pre-closure register every earlier phase asserted: 43 gates, 32 open, 11 prepared, 0 closed (trusted main b9d6abb4)
  assert.deepEqual(historicalCounts(), { total: 43, open: 32, prepared: 11, closed: 0 }); assert.equal(HISTORICAL_REGISTER.trusted_main, D36_TRUSTED_MAIN)
  // 2. all 43 historical gates present, unique, in the historical order, none removed or renamed; after them exactly the four gates of doc 94, open, without any closure or risk evidence
  assert.equal(GATES.length, 47); assert.equal(new Set(GATES.map((g) => g.id)).size, 47); assert.deepEqual(GATES.slice(0, 43).map((g) => g.id), HISTORICAL_REGISTER.rows.map((r) => r[0])); assert.deepEqual(GATES.slice(43).map((g) => g.id), [...MILESTONE_ADDED])
  for (const g of GATES.slice(43)) { assert.equal(g.status, 'open', g.id); assert.deepEqual(Object.keys(g).sort(), ['d34', 'd35', 'id', 'm1', 'owner_step', 'source', 'status', 'title'], g.id) }
  // 3. the exact approved closed set (seven disjoint closure sets, one record each); the designated-but-retained gate stays prepared; the counts after all closures
  assert.deepEqual(CLOSURE_SETS.map((s) => s.record), [D36_CLOSURE_RECORD, WORKER_CLOSURE_RECORD, BATCH_A_CLOSURE_RECORD, RISK_RECORD, P9_CLOSURE_RECORD, LOGIN_CLOSURE_RECORD, CRED_CLOSURE_RECORD]); assert.deepEqual(CLOSURE_SETS.flatMap((s) => s.closed).filter((id) => CLOSURE_SETS.filter((s) => s.closed.includes(id)).length !== 1), [], 'closure sets are disjoint')
  assert.deepEqual([...APPROVED_CLOSED].sort(), [...D36_CLOSED, ...WORKER_CLOSED, ...BATCH_A_CLOSED, ...RISK_CLOSED, ...P9_CLOSED, ...LOGIN_CLOSED, ...CRED_CLOSED].sort()); assert.deepEqual(APPROVED_CLOSED, ['G-FULL-WORKER', 'G-CRED-ISOLATION', 'G-EGRESS-FIREWALL', 'G-OWNER-AUTH', 'G-EXTRA-USAGE', 'G-V3-CI', 'G-NEIGHBOR-TEST', 'G-RESIDUALS', 'G-D33-FOLLOWUPS', 'G-V2-PROVENANCE-FETCH', 'G-TRUSTED-GIT', 'G-CLI-EFFORT', 'G-TECH-SUSPENSION-STATE', 'G-LIFECYCLE-P6', 'G-LIFECYCLE-P9'])
  assert.deepEqual(closedIds(GATES), [...APPROVED_CLOSED]); for (const id of D36_RETAINED_PREPARED) { assert.equal(byId(id).status, 'prepared', `${id} retained prepared (doc 77 §4.6)`); assert.ok(!Object.hasOwn(byId(id), 'closure')) }
  // doc 79 §5 is a HISTORICAL record: a gate it listed as not closed (G-NEIGHBOR-TEST) may have been closed by a LATER closure set (doc 80), so its current status is checked only while no later set closed it
  for (const [id, status] of Object.entries(WORKER_NOT_CLOSED)) { if (APPROVED_CLOSED.includes(id)) { assert.equal(closureSetOf(id).record, BATCH_A_CLOSURE_RECORD, `${id}: closed only by a LATER set`); continue } assert.equal(byId(id).status, Object.hasOwn(RISK_ACCEPTED, id) ? 'risk_accepted' : status, `${id} is not closed by the worker-gate closure (doc 79 §5)`); assert.ok(!Object.hasOwn(byId(id), 'closure')) }
  for (const [id, status] of Object.entries(BATCH_A_NOT_CLOSED)) { if (APPROVED_CLOSED.includes(id)) { assert.ok([LOGIN_CLOSURE_RECORD, CRED_CLOSURE_RECORD].includes(closureSetOf(id).record), `${id}: closed only by a LATER set`); continue } assert.equal(byId(id).status, Object.hasOwn(RISK_ACCEPTED, id) ? 'risk_accepted' : status, `${id} is not closed by the batch A closure (doc 80 §5)`); assert.ok(!Object.hasOwn(byId(id), 'closure')) }
  const by = (s) => GATES.filter((g) => g.status === s).length; assert.deepEqual({ open: by('open'), prepared: by('prepared'), closed: by('closed'), risk_accepted: by('risk_accepted') }, { open: 26, prepared: 5, closed: 15, risk_accepted: 1 })
  // 4. every other gate is UNCHANGED (canonical digest of the whole entry); an approved gate changed ONLY its historical status -> closed (prepared for D3.6, open for the worker gates) and gained its closure binding
  for (const [id, status, digest, digestWithoutStatus] of HISTORICAL_REGISTER.rows) {
    const g = byId(id); const set = closureSetOf(id)
    if (set) { assert.equal(status, set.from, `${id} was ${set.from} before the ${set.name}`); assert.equal(entryDigestWithoutStatusAndClosure(g), digestWithoutStatus, `${id}: nothing but status and closure changed`) }
    else if (Object.hasOwn(RISK_ACCEPTED, id)) { // doc 84 §3: NOT a closure — only the status changed (from open) and the risk binding was added; the requirement and its owner step keep their historical words
      assert.equal(status, 'open'); assert.equal(entryDigestWithoutStatusAndClosure(g), digestWithoutStatus, `${id}: nothing but status and risk_acceptance changed`); assert.deepEqual(g.risk_acceptance, RISK_ACCEPTED[id]); assert.ok(!Object.hasOwn(g, 'closure'), `${id}: no closure evidence`)
    } else if (Object.hasOwn(POST_CLOSURE_TEXT_AMENDMENTS, id)) { // Gamma E-7: exactly ONE reviewed text field changed; restoring its historical value gives back the historical entry byte for byte
      const a = POST_CLOSURE_TEXT_AMENDMENTS[id]; assert.equal(g[a.field], a.amended, `${id}: the amended ${a.field} is exactly the reviewed text`); assert.equal(g.status, status, `${id}: status unchanged`)
      assert.equal(entryDigest({ ...g, [a.field]: a.historical }), digest, `${id}: nothing but ${a.field} changed`); assert.ok(!Object.hasOwn(g, 'closure'), `${id}: an unclosed gate carries no closure evidence`)
      assert.ok(existsSync(path.join(ROOT, a.record.split(' ')[0])), `${id}: the amendment record exists`)
    } else { assert.equal(entryDigest(g), digest, `${id} is byte-for-byte the historical entry`); assert.ok(!Object.hasOwn(g, 'closure'), `${id}: an unclosed gate carries no closure evidence`) }
  }
  assert.deepEqual(Object.keys(POST_CLOSURE_TEXT_AMENDMENTS).filter((id) => APPROVED_CLOSED.includes(id) || Object.hasOwn(RISK_ACCEPTED, id)), [], 'a text amendment never touches a closed or risk-accepted gate')
  // 5. evidence binding: record section that exists, trusted main, live evidence identifiers, residuals kept OPEN and named in that section of the record
  for (const set of CLOSURE_SETS) {
    const doc = readFileSync(path.join(ROOT, set.record), 'utf8')
    for (const id of set.closed) {
      const c = byId(id).closure; assert.deepEqual(Object.keys(c).sort(), ['evidence', 'record', 'residuals_carried', 'trusted_main'], `${id}: closure shape`)
      assert.equal(c.record, `${set.record} ${set.sections[id]}`); assert.equal(c.trusted_main, set.trusted_main); assert.match(c.trusted_main, /^[0-9a-f]{40}$/)
      assert.ok(Array.isArray(c.evidence) && c.evidence.length >= 2 && c.evidence.every((s) => typeof s === 'string' && s.length >= 40), `${id}: evidence entries`)
      for (const e of set.evidence_ids[id]) assert.ok(c.evidence.some((s) => s.includes(e)), `${id}: evidence names ${e}`)
      assert.deepEqual(c.residuals_carried, set.residuals[id], `${id}: residuals carried exactly`)
      const head = `### ${set.sections[id]} ${id}`; const at = doc.indexOf(head); assert.ok(at >= 0 && doc.indexOf(head, at + 1) === -1, `${id}: the record has exactly one section ${head}`)
      const section = doc.slice(at, doc.indexOf('\n### ', at + head.length) === -1 ? undefined : doc.indexOf('\n### ', at + head.length))
      assert.match(section, /\*\*Disposition: CLOSED\*\*/, `${id}: the record section states the disposition`)
      const kept = section.split('\n').filter((l) => l.startsWith('**Residuals kept open:**')); assert.equal(kept.length, 1, `${id}: the record section has exactly one residual line`)
      assert.deepEqual([...kept[0].matchAll(/`(R-\d+|[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)`/g)].map((m) => m[1]), c.residuals_carried, `${id}: the record names EXACTLY the residuals the closure keeps open`)
    }
  }
  assert.match(readFileSync(path.join(ROOT, D36_CLOSURE_RECORD), 'utf8'), /### §4\.6 G-DELIVERY-AUTHORITY[\s\S]*?\*\*Disposition: RETAINED `prepared`\*\*/, 'the record keeps G-DELIVERY-AUTHORITY prepared and says why')
  const workerDoc = readFileSync(path.join(ROOT, WORKER_CLOSURE_RECORD), 'utf8')
  for (const id of Object.keys(WORKER_NOT_CLOSED)) assert.match(workerDoc, new RegExp(`\\| \`${id}\` \\| ${WORKER_NOT_CLOSED[id]} \\|`), `doc 79 §5 keeps ${id} ${WORKER_NOT_CLOSED[id]} (historical text, not edited)`)
  const batchDoc = readFileSync(path.join(ROOT, BATCH_A_CLOSURE_RECORD), 'utf8')
  for (const id of Object.keys(BATCH_A_NOT_CLOSED)) assert.match(batchDoc, new RegExp(`\\| \`${id}\` \\| ${BATCH_A_NOT_CLOSED[id]} \\|`), `doc 80 §5 keeps ${id} ${BATCH_A_NOT_CLOSED[id]}`)
  // G-CLI-EFFORT currency: the closure evidence is for ONE pinned guest binary; a bump of the Claude pin in infra/artifacts.json turns this red until a new capture is recorded (doc 80 §4.2, R-CLI-PIN-CURRENCY)
  const pinned = JSON.parse(readFileSync(path.join(ROOT, 'scripts/developer-harness-v3/infra/artifacts.json'), 'utf8')).artifacts.claude_linux_x64.version
  assert.equal(pinned, BATCH_A_CLI_VERSION, 'the pinned Claude version is the one G-CLI-EFFORT was captured on'); assert.ok(byId('G-CLI-EFFORT').closure.evidence.some((s) => s.includes(`guest binary ${pinned}`)), 'and the closure evidence names that version')
  assert.ok(byId('G-CLI-EFFORT').title.includes(`(${pinned})`), 'the gate title names it too')
  // 6. immutable at runtime (ES modules are strict): no status flip, no edit of a closure's evidence, no new gate
  for (const f of [() => { GATES[0].status = 'closed' }, () => { byId('G-DELIVERY-AUTHORITY').status = 'closed' }, () => { byId('G-V3-CI').status = 'prepared' }, () => { byId('G-V3-CI').closure.trusted_main = 'x' }, () => { byId('G-V3-CI').closure.evidence.push('x') }, () => { byId('G-TRUSTED-GIT').closure.residuals_carried.length = 0 }, () => { GATES.push({ id: 'G-X', status: 'closed' }) }, () => { delete byId('G-LIFECYCLE-P6').closure },
    () => { byId('G-FULL-WORKER').status = 'open' }, () => { byId('G-EGRESS-FIREWALL').closure.evidence[0] = 'x' }, () => { byId('G-EGRESS-FIREWALL').closure.residuals_carried.pop() }, () => { delete byId('G-FULL-WORKER').closure },
    () => { byId('G-CLI-EFFORT').status = 'open' }, () => { byId('G-D33-FOLLOWUPS').closure.evidence[0] = 'x' }, () => { byId('G-NEIGHBOR-TEST').closure.residuals_carried.pop() }, () => { delete byId('G-NEIGHBOR-TEST').closure }, () => { byId('G-CLI-EFFORT').closure.trusted_main = 'x' }, () => { byId('G-LIFECYCLE-P9').status = 'prepared' }, () => { byId('G-LIFECYCLE-P9').closure.residuals_carried.pop() }, () => { byId('G-EXTRA-USAGE').status = 'open' }, () => { byId('G-OWNER-AUTH').closure.evidence[0] = 'x' }, () => { byId('G-EXTRA-USAGE').closure.residuals_carried.pop() }, () => { byId('G-CRED-ISOLATION').status = 'open' }, () => { byId('G-CRED-ISOLATION').closure.residuals_carried.pop() },
    () => { byId('G-PROVIDER-AUTH').status = 'closed' }, () => { byId('G-PROVIDER-AUTH').risk_acceptance.provider_authorization = true }, () => { byId('G-PROVIDER-AUTH').risk_acceptance.residuals_carried.pop() }]) assert.throws(f, TypeError)
  // 7. no gate can close itself: the register is literal data — no import, no environment, clock, randomness or computed status; exactly fifteen literal `closed` statuses and one `risk_accepted`; the decision only reads
  const src = readFileSync(path.join(ROOT, 'scripts/developer-harness-v3/orchestrator/activation-gates.mjs'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.ok(!/^\s*import[\s{*]|\bimport\(|\brequire\(|\bprocess\.|\bglobalThis\b|\bnew Date\b|\bDate\.|\bMath\.|\beval\(|\bnew Function\b/m.test(src), 'the register reads nothing from its environment (no import, environment, clock, randomness or dynamic code)')
  assert.equal((src.match(/status: '(open|prepared|closed|risk_accepted)'/g) ?? []).length, 47, 'every status is a literal'); assert.equal((src.match(/status: 'closed'/g) ?? []).length, APPROVED_CLOSED.length); assert.equal((src.match(/status: 'risk_accepted'/g) ?? []).length, 1); assert.equal((src.match(/status:/g) ?? []).length, 47, 'and no other status assignment exists')
  const copy = GATES.map((g) => ({ ...g })); const before = JSON.stringify(copy); liveExecutionAllowed(copy); assert.equal(JSON.stringify(copy), before, 'liveExecutionAllowed never writes')
  // 8. nothing activates: the shipped contract activates no action
  assert.deepEqual(loadContractFile().activation.active_actions, [])
  // 9. live execution is refused by the real register, and by ANY register in which even one gate is open or prepared
  const g = liveExecutionAllowed(); assert.equal(g.allowed, false); assert.deepEqual(g.open, GATES.filter((x) => !APPROVED_CLOSED.includes(x.id) && !Object.hasOwn(RISK_ACCEPTED, x.id)).map((x) => x.id)); assert.equal(g.open.length, 31)
  for (const x of GATES) for (const s of ['open', 'prepared']) { const r = liveExecutionAllowed(GATES.map((y) => ({ ...y, status: y.id === x.id ? s : 'closed' }))); assert.equal(r.allowed, false, `${x.id} ${s}`); assert.deepEqual(r.open, [x.id]) }
  assert.equal(liveExecutionAllowed(GATES.map((y) => ({ ...y, status: 'closed' }))).allowed, true, 'only an all-closed register would allow it')
  // 9b. closing G-EXTRA-USAGE changes nothing at run time: a fact as old as the one it was closed on admits AI work only for 6 h, then the admission rule refuses it again (doc 86)
  const fact = { schema: 'x', state: 'available', next_eligible_at: null, windows: {}, extra_usage: { enabled: false, verified_at: Date.parse('2026-12-25T06:44:18Z') } }; assert.equal(GOVERNOR_DEFAULTS.extra_usage_fact_ttl_ms, 6 * 3600_000)
  assert.equal(byId('G-EXTRA-USAGE').status, 'closed'); assert.equal(admitAiWork(fact, { now: Date.parse('2026-12-25T12:44:17Z') }).admit, true); assert.deepEqual(admitAiWork(fact, { now: Date.parse('2026-12-25T12:44:18Z') }).codes, ['AUTH.EXTRA_USAGE_UNVERIFIED'])
  // 10. no delivery / credential / production boundary is weakened: every live port still waits on at least one UNCLOSED gate of its own (the publisher keeps G-DELIVERY-AUTHORITY prepared)
  for (const [name, p] of Object.entries(LIVE_PORTS)) assert.ok(p.gates.some((id) => !gateSatisfied(byId(id))), `${name} still has a blocking gate`)
  assert.equal(byId('G-DELIVERY-AUTHORITY').status, 'prepared'); assert.ok(LIVE_PORTS.publisher.gates.includes('G-DELIVERY-AUTHORITY'))
})

test('OWNER RISK ACCEPTANCE (doc 84 §3): only G-PROVIDER-AUTH may be risk_accepted, only with its complete binding, never as authorized; one satisfaction rule; the condition items of doc 81 are attached to their gates', () => {
  const byId = (id) => GATES.find((g) => g.id === id); const P = byId('G-PROVIDER-AUTH'); const r = P.risk_acceptance
  assert.equal(gateSatisfied(P), true); assert.equal(r.provider_authorization, false); assert.equal(P.owner_step, 'an independent decision that the exact architecture is permitted; owner consent is not provider authorization')
  assert.equal(r.statement, 'The provider has not authorized this use. On 2026-12-24 the owner accepted the risk of proceeding on their own subscription. The acceptance covers one session at a time with the unmodified official program, and is reconsidered if the provider objects or restricts the account.')
  // an allowlist: any other status, any other gate, any missing, extra or changed binding field leaves the gate open and live execution refused
  const others = (p) => GATES.map((g) => (g.id === P.id ? p : { ...g, status: 'closed' })); assert.equal(liveExecutionAllowed(others(P)).allowed, true)
  const without = (k) => { const x = { ...r }; delete x[k]; return x }
  const bad = [undefined, null, {}, [], 'accepted', ...Object.keys(r).map(without), { ...r, extra: 1 }, { ...r, provider_authorization: true }, { ...r, provider_authorization: undefined }, { ...r, decided_by: 'controller' }, { ...r, decided_on: 'today' }, { ...r, record: 'chat' }, { ...r, statement: 'authorized' }, { ...r, residuals_carried: [] }]
  for (const b of bad) { const g = { ...P, risk_acceptance: b }; assert.equal(gateSatisfied(g), false, JSON.stringify(b)); assert.deepEqual(liveExecutionAllowed(others(g)), { allowed: false, open: [P.id] }) }
  { const g = { ...P }; delete g.risk_acceptance; assert.equal(gateSatisfied(g), false) }
  for (const g of GATES) if (g.id !== P.id) assert.equal(gateSatisfied({ ...g, status: 'risk_accepted', risk_acceptance: r }), false, `${g.id} can never be risk-accepted`)
  for (const s of ['open', 'prepared', 'accepted', 'CLOSED', 'authorized', '', null, undefined, true]) assert.equal(gateSatisfied({ ...P, status: s }), false, String(s))
  assert.equal(gateSatisfied(undefined), false); assert.equal(gateSatisfied(null), false)
  // the record says the same, and never that the provider authorized anything
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const doc = readFileSync(path.join(ROOT, RISK_RECORD), 'utf8'); assert.ok(doc.includes(r.statement)); assert.match(doc, /### §3 G-PROVIDER-AUTH[\s\S]*?\*\*Disposition: RISK ACCEPTED \(not closed, not authorized\)\*\*/)
  // the acceptance covers ONE session at a time: both limits stay 1 while it is in force
  assert.equal(loadContractFile().limits.max_reasoning_sessions, 1); assert.equal(RESOURCE_DEFAULTS.max_reasoning_sessions, 1)
  // the doc 81 conditions no gate tracked: named by the owner step, and a closure must dispose of each by id
  for (const [id, items] of Object.entries(TRACKED_CONDITIONS)) for (const item of items) {
    assert.ok(new RegExp(`(^|[^A-Z0-9-])${item}([^0-9]|$)`).test(byId(id).owner_step), `${id} names ${item}`)
    if (byId(id).status === 'closed') assert.ok(byId(id).closure.evidence.some((e) => new RegExp(`(^|[^A-Z0-9-])${item}([^0-9]|$)`).test(e)), `${id}: its closure disposes of ${item}`)
  }
})

test('the engine never grants itself authority: routing needs a subscription admit, and a stage that is not AI-routed has no model', () => {
  assert.equal(routeStage({ stage: 'planning', task: { requirements: { text: 'x' }, acceptance: {}, scope: {}, risk_class: 'routine' }, subscription: { admit: false, reason: 'AUTH.EXTRA_USAGE_UNVERIFIED' } }).wait, true)
  assert.ok(readFileSync(new URL('../orchestrator/engine.mjs', import.meta.url), 'utf8').includes("mode !== 'simulated'"))
})
