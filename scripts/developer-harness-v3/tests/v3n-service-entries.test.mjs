// Gamma E-13 closeout — the READER and NOTIFIER services' live entries (transports/reader/reader-service.mjs, transports/notifier/notifier-service.mjs): the counterparts of the worker supervisors' serveSupervisors,
// so C-19 can launch every E-13 acceptance surface through a reviewed entry. Controlled fixtures only (tests/support/service-live-entry.mjs as a CHILD process whose runtime pin is itself, the stub pipe-helper
// kernel, GitHub and Telegram doubles): this is NOT live acceptance (no account, credential, binary, service or network exists here) and closes no gate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES, liveExecutionAllowed } from '../orchestrator/activation-gates.mjs'
import { serveReader } from '../transports/reader/reader-service.mjs'
import { serveNotifier } from '../transports/notifier/notifier-service.mjs'
import { inertWorker } from './support/inert-worker.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Gamma closeout §4 (M439): a failing entry's diagnostics name only its outcome and a DOMAIN code (dotted), never the child's raw error text — a Node error string echoed into an assertion message reads as a module-load
 *  failure to the mutation checker (ops/sim/mutation-check.mjs LOAD_FAILURE) and turns a detected mutant into INVALID_MUTATION. The assertions themselves are unchanged. */
const brief = (x) => `ok=${x?.ok} code=${/^[A-Z][A-Z0-9_]*\.[A-Z0-9_.:-]{1,79}$/.test(x?.code ?? '') ? x.code : 'none'} acceptance=${x?.acceptance} error=${x?.error === undefined ? 'none' : 'present'} unreadable=${x?.unreadable === true}`
/** the live-entry child with ONLY the environment its runtime pin names */
const entry = (mode) => new Promise((resolve) => {
  const env = { ...Object.fromEntries(['SystemRoot', 'TEMP', 'TMP'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])), PATH: path.dirname(process.execPath) }
  const c = spawn(process.execPath, [path.join(V3, 'tests/support/service-live-entry.mjs'), mode], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); let o = ''; let e = ''
  c.stdout.on('data', (d) => { o += d }); c.stderr.on('data', (d) => { e += d }); const t = setTimeout(() => c.kill(), 120_000)
  c.on('exit', () => { clearTimeout(t); try { resolve(JSON.parse(o.trim().split('\n').pop())) } catch { resolve({ unreadable: true, stderr: e.slice(0, 1500), stdout: o.slice(0, 300) }) } })
})

test('E-13 reader live entry: runtime validated against the signed pin, the reader assembly in its own account, the controller surface and — only when configured — the acceptance surface through the pinned helper; acceptance reads are the reader\'s own, observe_main never unsigned', async () => {
  const s = await entry('reader'); assert.equal(s.ok, true, brief(s)); assert.equal(s.acceptance, true)
  assert.equal(s.main.complete, true, JSON.stringify(s.main)); assert.equal(s.main.measured, s.reader_sid, 'the reader account, measured by the pinned helper')
  assert.equal(s.main.bodies[0].main, 'a'.repeat(40), 'the reader\'s own read'); assert.deepEqual(s.merge.calls, [['read_merge_strategy', 'refused', 'MILESTONE.ABOVE_CEILING']], 'a gate of a later milestone')
  assert.deepEqual(s.rows, ['answered'], 'the service\'s own evidence row')
  assert.ok(s.github.some((x) => x === 'POST /app/installations/77/access_tokens') && s.github.includes('GET /repos/henilllpatelll/PatelRep/git/ref/heads/main') && !s.github.some((x) => x.includes('/rulesets')), 'read with the reader account\'s OWN App credential')
  assert.deepEqual(s.observe.calls, [['observe_main', 'failed', 'READER.ISSUER_NOT_CONFIGURED']], 'no issuer configured: after a fresh read, observe_main is refused by the entry\'s issuer stand-in, never answered unsigned')
  assert.equal(s.controller_surface.complete, false, 'the controller-facing endpoint never admits the acceptance principal'); assert.notEqual(s.controller_surface.calls[0]?.[1], 'answered')
  const none = await entry('reader-none'); assert.equal(none.ok, true, brief(none)); assert.equal(none.acceptance, false); assert.equal(none.main.complete, false, 'no acceptance surface unless configured')
  const np = await entry('reader-no-principal'); assert.deepEqual([np.ok, np.code], [false, 'ACCEPTANCE.PRINCIPAL_NOT_PROVISIONED'], 'configured but not servable: nothing is served')
  const bi = await entry('reader-bad-issuer'); assert.deepEqual([bi.ok, bi.code], [false, 'READER.POLICY_NOT_PINNED'], 'the reader issuer only under the pinned policy')
})

test('E-13 notifier live entry: runtime validated, its OWN durable generation fence, the controller surface and — only when configured — the acceptance surface; the ONE fixed notice to the enrolled chat', async () => {
  const s = await entry('notifier'); assert.equal(s.ok, true, brief(s)); assert.equal(s.acceptance, true)
  assert.equal(s.notice.complete, true, JSON.stringify(s.notice)); assert.deepEqual(s.notice.bodies[0], { delivered: true }); assert.deepEqual(s.rows, ['answered'])
  assert.deepEqual(s.sent, [{ host: 'api.telegram.org', chat: 4242 }], 'exactly one notice, to the configured owner chat only')
  assert.equal(s.controller_surface.complete, false, 'the controller-facing endpoint never admits the acceptance principal'); assert.equal(s.sent.length, 1)
  const none = await entry('notifier-none'); assert.equal(none.ok, true); assert.equal(none.acceptance, false); assert.equal(none.notice.complete, false)
  const np = await entry('notifier-no-principal'); assert.deepEqual([np.ok, np.code], [false, 'ACCEPTANCE.PRINCIPAL_NOT_PROVISIONED'])
})
test('E-13 notifier live entry under the policy of M1 (15 roles, none above the ceiling): it serves and delivers the notice; without its own account (within M1) the service itself refuses (doc 94 D6)', async () => {
  const roles = ['acceptance_client', 'controller', 'delivery_verifier', 'issuer_generation', 'issuer_independent_review', 'issuer_restore_admission', 'issuer_revocation', 'issuer_security_review', 'issuer_task_ingress', 'issuer_tests', 'issuer_trusted_publisher', 'notifier', 'publisher', 'review_supervisor', 'worker_supervisor']
  const s = await entry('notifier-m1'); assert.equal(s.ok, true, brief(s)); assert.deepEqual(s.policy_roles, roles, 'the policy used has exactly the 15 roles of M1, none of merge, production_release, production_recovery')
  assert.equal(s.notice.complete, true, JSON.stringify(s.notice)); assert.deepEqual(s.notice.bodies[0], { delivered: true }); assert.deepEqual(s.sent, [{ host: 'api.telegram.org', chat: 4242 }])
  const m = await entry('notifier-m1-missing'); assert.deepEqual([m.ok, m.code], [false, 'PIPE.ROLE_NOT_PROVISIONED'], brief(m)); assert.equal(m.policy_roles.length, 14); assert.equal(m.policy_roles.includes('notifier'), false); assert.equal(m.sent, undefined, 'nothing was served, nothing sent')
})

test('E-13 service entries fail closed before anything is served: a non-policy authority, an unvalidated runtime, an unprovisioned or misconfigured account; the production layer stays inactive', async () => {
  const f = inertWorker(); try {
    assert.deepEqual(await serveReader({ authority: {} }), { ok: false, code: 'READER.AUTHORITY_NOT_POLICY' }); assert.deepEqual(await serveNotifier({ authority: {} }), { ok: false, code: 'NOTIFIER.AUTHORITY_NOT_POLICY' })
    assert.equal((await serveReader({ authority: f.authority, config: {} })).code, 'RUNTIME.NOT_VALIDATED', 'the synthetic runtime pin is not this process'); assert.equal((await serveNotifier({ authority: f.authority })).code, 'RUNTIME.NOT_VALIDATED')
  } finally { f.close() }
  // Gamma closeout §4 (M443): past a VALID runtime (the child entry's pin is itself), an account the signed policy provisions for another role is refused by the entry's own account check, before any assembly or
  // pipe exists — the precise code and no assembly problems (a later assembly refusal would be another, weaker reason)
  const wa = await entry('reader-wrong-account'); assert.deepEqual([wa.ok, wa.code, wa.problems, wa.acceptance], [false, 'READER.ACCOUNT_NOT_PROVISIONED', null, null], brief(wa))
  const before = GATES.map((g) => `${g.id}:${g.status}`).join(); assert.equal(liveExecutionAllowed().allowed, false); assert.equal(GATES.map((g) => `${g.id}:${g.status}`).join(), before, 'no gate changed')
})
