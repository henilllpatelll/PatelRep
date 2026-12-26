// D3.3 Subscription Governor + stream telemetry. Provider responses are RECORDED-SHAPE or SYNTHETIC fixtures; no quota is burned to test them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { admitAiWork, classifyModel, classifyObservation, extraUsageFromRateLimits, GOVERNOR_DEFAULTS as G, lifecycleFor, nextGovernorState, normalizeAuthStatus, STATES } from '../runtime/subscription-governor.mjs'
import { CLI_BUILTIN_PLUGINS, contextUtilization, createTelemetry, feedLine, verifyInit } from '../runtime/session-telemetry.mjs'
import { applyEvent, createTask, loadLifecycle } from '../lifecycle/lifecycle.mjs'
import { buildProvisionScript, buildUserData, SANITIZER_PY } from '../infra/cloud-init.mjs'
import { layout } from '../infra/layout.mjs'
import { streamSha256 } from '../infra/provision.mjs'
import { evalLoginResidue, GUEST, homeDriveOf, KEPT_JSON_KEYS, parseSurvey, plantedCredentials, PLANTS, PLANT_PY, plantScript, runLoginResidue, SURVEY_PY, SURVEY_VERSION, surveyScript } from '../isolation/login-residue.mjs'
import { probeSubscription } from '../isolation/subscription-probe.mjs'
import { CREDENTIAL_CONTENT } from '../orchestrator/snapshot.mjs'
import { buildQemuArgs, quoteWindowsArg } from '../runtime/qemu-args.mjs'
import { openEgressChannel } from '../runtime/vm-controller.mjs'

const NOW = Date.parse('2026-11-24T21:00:00Z')
const FIXTURE = readFileSync(new URL('./fixtures/stream-observed-shape.jsonl', import.meta.url), 'utf8')
const telemetryOf = (text) => { const t = createTelemetry(); for (const l of text.split('\n').filter(Boolean)) feedLine(t, l); return t }
const OBSERVED_AUTH = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max', planTier: 'max_5x', loginExpiresAt: '2026-12-22T08:46:11.014Z', email: 'x@example.invalid', orgId: 'synthetic' }
const rl = (o) => ({ status: 'allowed', resets_at: null, rate_limit_type: 'five_hour', utilization: null, overage_enabled: null, overage_status: null, overage_disabled_reason: null, is_using_overage: null, error_code: null, windows: {}, ...o })

test('auth normalization: the observed official-CLI shape → claude_max_5x with its basis; identifying fields are never copied', () => {
  const f = normalizeAuthStatus(OBSERVED_AUTH, { now: NOW })
  assert.equal(f.verified, true); assert.equal(f.source, 'claude_subscription_oauth'); assert.equal(f.plan, 'claude_max_5x')
  assert.match(f.plan_basis, /undocumented/)
  assert.ok(!JSON.stringify(f).includes('example.invalid'))
})

test('auth source confusion: API key, helper, long-lived token, third-party, unknown plan, Ultra/Max 20x, expiry → never verified', () => {
  for (const authMethod of ['api_key', 'api_key_helper', 'oauth_token', 'third_party', 'none', undefined]) {
    const f = normalizeAuthStatus({ ...OBSERVED_AUTH, authMethod }, { now: NOW }); assert.equal(f.verified, false, String(authMethod)); assert.equal(f.source, null)
  }
  assert.equal(normalizeAuthStatus({ ...OBSERVED_AUTH, apiProvider: 'bedrock' }, { now: NOW }).verified, false)
  for (const planTier of ['max_20x', 'ultra', 'MAX_5X', '', undefined]) assert.equal(normalizeAuthStatus({ ...OBSERVED_AUTH, planTier }, { now: NOW }).plan, null, String(planTier))
  assert.equal(normalizeAuthStatus({ ...OBSERVED_AUTH, subscriptionType: 'pro', planTier: 'pro' }, { now: NOW }).plan, null, 'only the pair actually observed is normalized')
  const exp = normalizeAuthStatus({ ...OBSERVED_AUTH, loginExpiresAt: '2026-11-01T00:00:00Z' }, { now: NOW })
  assert.ok(exp.problems.includes('AUTH.LOGIN_EXPIRED')); assert.equal(exp.verified, false)
  assert.equal(normalizeAuthStatus('not json', { now: NOW }).verified, false)
  assert.equal(normalizeAuthStatus({ ...OBSERVED_AUTH, loggedIn: false }, { now: NOW }).verified, false)
})

test('extra usage: any enabled/active signal wins; "off" needs the documented field or the exact observed triple; otherwise unverified', () => {
  assert.equal(extraUsageFromRateLimits([]).enabled, null)
  assert.equal(extraUsageFromRateLimits([rl({ overage_status: 'rejected', overage_disabled_reason: 'org_level_disabled', is_using_overage: false })]).enabled, false)
  assert.equal(extraUsageFromRateLimits([rl({ overage_enabled: false })]).enabled, false)
  assert.equal(extraUsageFromRateLimits([rl({ overage_status: 'rejected', overage_disabled_reason: 'out_of_credits', is_using_overage: false })]).enabled, null, 'out of credits is not "disabled"')
  assert.equal(extraUsageFromRateLimits([rl({ overage_status: 'rejected', overage_disabled_reason: 'org_level_disabled', is_using_overage: null })]).enabled, null)
  for (const o of [{ overage_enabled: true }, { is_using_overage: true }, { overage_status: 'allowed' }, { overage_status: 'allowed_warning' }, { rate_limit_type: 'overage' }])
    assert.equal(extraUsageFromRateLimits([rl({ overage_enabled: false }), rl(o)]).enabled, true, JSON.stringify(o))
})

test('stream telemetry from the observed shape: init, limits, context utilization; message TEXT is never retained', () => {
  const t = telemetryOf(FIXTURE)
  assert.equal(t.init.apiKeySource, 'none'); assert.equal(t.init.claude_code_version, '2.1.331')
  assert.equal(t.result.estimated_list_cost_usd, 0.00049409)
  assert.equal(t.result.per_model['claude-haiku-5-5'].cost_basis, 'list')
  const c = contextUtilization(t)
  assert.equal(c.used_tokens, 3082); assert.equal(c.window_tokens, 1000000); assert.equal(c.utilization, 0.0031); assert.match(c.context_basis, /contextWindow/)
  assert.ok(!JSON.stringify({ ...t, models: [...t.models], unknown_types: [...t.unknown_types] }).includes('SYNTHETIC-NOT-A-REAL-CREDENTIAL'), 'credential-shaped content must not survive into telemetry')
})

test('context utilization is never invented', () => {
  const t = createTelemetry()
  assert.equal(contextUtilization(t).utilization, null)
  feedLine(t, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } } }))
  const c = contextUtilization(t); assert.equal(c.utilization, null); assert.equal(c.context_basis, 'CONTEXT_WINDOW_NOT_REPORTED'); assert.equal(c.used_tokens, 15)
  assert.equal(contextUtilization(t, { knownContextWindow: 200000 }).utilization, 0.0001)
  feedLine(t, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10 } } }))
  assert.equal(contextUtilization(t).context_basis, 'USAGE_INCOMPLETE')
  feedLine(t, '{not json'); assert.equal(t.malformed, 1)
})

test('init verification kills on API-key source, wrong permission mode, unexpected MCP/plugin/tool, version drift', () => {
  const init = telemetryOf(FIXTURE).init
  const expect = { permissionMode: 'dontAsk', version: '2.1.331', mcpServers: [], tools: [] }
  assert.deepEqual(verifyInit(init, expect), [])
  assert.match(verifyInit({ ...init, apiKeySource: 'ANTHROPIC_API_KEY' }, expect)[0], /AUTH.API_KEY_SOURCE_ACTIVE/)
  assert.ok(verifyInit({ ...init, permissionMode: 'bypassPermissions' }, expect)[0].startsWith('SESSION.PERMISSION_MODE_MISMATCH'))
  assert.deepEqual(verifyInit({ ...init, mcp_servers: ['evil'] }, expect), ['SESSION.UNEXPECTED_MCP_SERVER'])
  assert.deepEqual(verifyInit({ ...init, plugins: [{ name: 'x', source: 'x@market' }] }, expect), ['SESSION.UNEXPECTED_PLUGIN'])
  assert.deepEqual(verifyInit({ ...init, tools: ['Bash'] }, expect), ['SESSION.UNEXPECTED_TOOL'])
  assert.deepEqual(verifyInit({ ...init, claude_code_version: '9.9.9' }, expect), ['SESSION.VERSION_MISMATCH'])
  assert.deepEqual(verifyInit(null, expect), ['SESSION.INIT_MISSING'])
})

const line = (o) => JSON.stringify(o)
// Real streams always start with system/init; synthetic fragments get the observed init prepended unless the test is about its absence.
const INIT_LINE = JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none', model: 'claude-haiku-5-5', tools: [], mcp_servers: [], plugins: [] })
const classify = (text, extra = {}) => classifyObservation({ telemetry: telemetryOf(text.startsWith('{"type":"system","subtype":"init"') || extra.noInit ? text : `${INIT_LINE}\n${text}`), ...extra }, { now: NOW })

test('classification covers every governor state', () => {
  assert.equal(classify(FIXTURE).state, 'available')
  const exhausted = classify(line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1795563600, rateLimitType: 'five_hour' } }) + '\n' + line({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 429 }))
  assert.equal(exhausted.state, 'exhausted'); assert.equal(exhausted.resets_at_ms, 1795563600000); assert.equal(exhausted.reset_basis, 'provider_reported_resetsAt')
  const noReset = classify(line({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 429 }))
  assert.equal(noReset.state, 'exhausted'); assert.equal(noReset.resets_at_ms, null); assert.equal(noReset.reset_basis, 'NOT_REPORTED')
  assert.equal(classify(line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', utilization: 0.85 } }) + '\n' + line({ type: 'result', subtype: 'success', is_error: false })).state, 'approaching')
  assert.equal(classify(line({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 401 })).state, 'auth_expired')
  assert.equal(classify(line({ type: 'system', subtype: 'api_retry', error: 'billing_error', error_status: 402 })).state, 'unauthorized_billing')
  assert.equal(classify(line({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 529 })).state, 'provider_unavailable')
  assert.equal(classify('', { network: 'unreachable' }).state, 'network_unavailable')
  assert.equal(classify('').state, 'unknown')
  assert.equal(classify(line({ type: 'result', subtype: 'weird', is_error: true })).state, 'unknown')
  assert.equal(classify(line({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' })).state, 'unauthorized_billing')
  assert.equal(classify(line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: true } })).state, 'unauthorized_billing')
  assert.equal(classifyObservation({ auth: normalizeAuthStatus({ ...OBSERVED_AUTH, planTier: 'zzz' }, { now: NOW }) }, { now: NOW }).state, 'auth_unverified')
  assert.equal(classifyObservation({ auth: normalizeAuthStatus({ ...OBSERVED_AUTH, authMethod: 'api_key' }, { now: NOW }) }, { now: NOW }).state, 'unauthorized_billing')
  assert.equal(classifyObservation({ auth: normalizeAuthStatus({ ...OBSERVED_AUTH, loginExpiresAt: '2020-01-01T00:00:00Z' }, { now: NOW }) }, { now: NOW }).state, 'auth_expired')
})

test('waiting schedule: provider reset + margin; unknown reset → bounded exponential backoff with jitter; never aggressive polling', () => {
  const rng = () => 0.5
  const ex = nextGovernorState(null, { state: 'exhausted', reason_codes: [], resets_at_ms: NOW + 3600000 }, { now: NOW, rng })
  assert.equal(ex.next_eligible_at, NOW + 3600000 + G.reset_safety_margin_ms + G.reset_jitter_ms / 2)
  assert.deepEqual(ex.lifecycle, { state: 'waiting_subscription', reason: 'SUBSCRIPTION_LIMIT' })
  let s = null; const waits = []
  for (let i = 0; i < 6; i += 1) { s = nextGovernorState(s, { state: 'exhausted', reason_codes: [], resets_at_ms: null }, { now: NOW, rng }); waits.push(s.next_eligible_at - NOW) }
  assert.deepEqual(waits, [15, 30, 60, 60, 60, 60].map((m) => m * 60000))
  const lo = nextGovernorState(null, { state: 'unknown', reason_codes: [] }, { now: NOW, rng: () => 0 })
  const hi = nextGovernorState(null, { state: 'unknown', reason_codes: [] }, { now: NOW, rng: () => 0.9999 })
  assert.ok(lo.next_eligible_at - NOW >= G.min_retry_interval_ms && hi.next_eligible_at - NOW <= G.backoff_base_ms * 1.2 + 1)
  const past = nextGovernorState(null, { state: 'exhausted', reason_codes: [], resets_at_ms: NOW - 10 * 3600000 }, { now: NOW, rng })
  assert.ok(past.next_eligible_at >= NOW + G.min_retry_interval_ms, 'a stale reset time cannot cause immediate retries')
  for (const st of ['auth_expired', 'auth_unverified', 'unauthorized_billing']) { const x = nextGovernorState(null, { state: st, reason_codes: [] }, { now: NOW, rng }); assert.equal(x.next_eligible_at, null); assert.equal(x.owner_attention, true) }
  let u = null; for (let i = 0; i < G.unknown_escalation_count; i += 1) u = nextGovernorState(u, { state: 'unknown', reason_codes: [] }, { now: NOW, rng })
  assert.equal(u.owner_attention, true)
})

test('lifecycle mapping uses only D3.2 reasons, quota is never a blocker, and the reducer accepts every mapping', () => {
  const lc = loadLifecycle()
  for (const st of STATES) {
    const m = lifecycleFor(st)
    if (m.state === 'running') continue
    assert.ok(lc.recoverable_states[m.state].reasons.includes(m.reason), `${st} → ${m.state}/${m.reason}`)
    const task = createTask({ task_id: 't1' })
    const r = applyEvent(lc, { ...task, state: 'implementing' }, { event_id: 'e1', idempotency_id: 'i1', task_id: 't1', kind: 'transition', to: m.state, reason_code: m.reason, expected_revision: 0, fencing_token: 1 })
    assert.equal(r.ok, true, `${st}: ${r.problems}`)
  }
  assert.equal(lifecycleFor('exhausted').state, 'waiting_subscription')
})

test('AI admission: extra usage must be verified off; shared GitHub-workflow headroom; eligibility time respected', () => {
  const base = nextGovernorState(null, classify(FIXTURE), { now: NOW, rng: () => 0.5 })
  assert.equal(base.extra_usage.enabled, false); assert.deepEqual(admitAiWork(base, { now: NOW }), { admit: true, codes: [] })
  assert.deepEqual(admitAiWork({ ...base, extra_usage: { enabled: null } }, { now: NOW }).codes, ['AUTH.EXTRA_USAGE_UNVERIFIED'])
  assert.deepEqual(admitAiWork({ ...base, extra_usage: { enabled: true } }, { now: NOW }).codes, ['AUTH.EXTRA_USAGE_ENABLED'])
  const hot = { ...base, windows: { seven_day: { utilization: 0.9 } } }
  assert.equal(admitAiWork(hot, { now: NOW, priority: 'maintenance' }).admit, false)
  assert.equal(admitAiWork(hot, { now: NOW, priority: 'security' }).admit, true)
  assert.equal(admitAiWork({ ...base, state: 'exhausted', next_eligible_at: NOW + 1 }, { now: NOW }).admit, false)
  assert.equal(admitAiWork({ ...base, next_eligible_at: NOW + 1 }, { now: NOW }).admit, false)
  assert.equal(admitAiWork(null, { now: NOW }).admit, false)
  const later = nextGovernorState(base, { state: 'available', reason_codes: [], extra_usage: { enabled: null } }, { now: NOW + G.extra_usage_fact_ttl_ms + 1, rng: () => 0.5 })
  assert.equal(later.extra_usage.enabled, null, 'a verified-off fact expires and must be re-established')
})

test('model availability changes are detected; nothing falls back to a paid model', () => {
  assert.deepEqual(classifyModel('haiku', telemetryOf(FIXTURE)), { available: true, code: null, ran: 'claude-haiku-5-5' })
  const gone = telemetryOf(line({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', apiKeySource: 'none' }) + '\n' + line({ type: 'result', is_error: true, subtype: 'error_during_execution', api_error_status: 404 }))
  assert.equal(classifyModel('opus', gone).available, false)
  assert.equal(classifyModel('sonnet', telemetryOf(FIXTURE)).code, 'MODEL.RESOLVED_DIFFERENTLY')
  assert.equal(classifyModel('x', createTelemetry()).code, 'MODEL.NOT_REPORTED')
})

test('remediation: extra-usage TTL is enforced at admission, waiting states retry once eligible, implausible resets are ignored', () => {
  const ok = { schema: 'x', state: 'available', next_eligible_at: NOW, windows: {}, extra_usage: { enabled: false, verified_at: NOW - 1000 } }
  assert.equal(admitAiWork(ok, { now: NOW }).admit, true)
  assert.deepEqual(admitAiWork({ ...ok, extra_usage: { enabled: false, verified_at: NOW - G.extra_usage_fact_ttl_ms } }, { now: NOW }).codes, ['AUTH.EXTRA_USAGE_UNVERIFIED'], 'a stale record cannot admit')
  assert.deepEqual(admitAiWork({ ...ok, extra_usage: { enabled: false } }, { now: NOW }).codes, ['AUTH.EXTRA_USAGE_UNVERIFIED'])
  assert.deepEqual(admitAiWork({ ...ok, extra_usage: { enabled: false, verified_at: NOW + 60000 } }, { now: NOW }).codes, ['AUTH.EXTRA_USAGE_UNVERIFIED'], 'a future timestamp is not trusted')
  const ex = { ...ok, state: 'exhausted', next_eligible_at: NOW + 60000 }
  assert.equal(admitAiWork(ex, { now: NOW }).admit, false)
  assert.deepEqual(admitAiWork(ex, { now: NOW + 60000 }), { admit: true, codes: ['SUBSCRIPTION.RETRY_ATTEMPT'], retry_of: 'exhausted' })
  for (const st of ['auth_expired', 'auth_unverified', 'unauthorized_billing', 'bogus']) assert.equal(admitAiWork({ ...ok, state: st, next_eligible_at: null }, { now: NOW + 1e9 }).admit, false, st)
  const far = classify(line({ type: 'system', subtype: 'init', apiKeySource: 'none' }) + '\n' + line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(NOW / 1000) + 30 * 86400 } }))
  assert.equal(far.state, 'exhausted'); assert.equal(far.resets_at_ms, null); assert.equal(far.reset_basis, 'IMPLAUSIBLE_RESET_IGNORED')
})

test('remediation: a stream without init is never "available"; neutral launcher kills leave the governor unchanged', () => {
  const noInit = classify(FIXTURE.split('\n').slice(1).join('\n'), { noInit: true })
  assert.equal(noInit.state, 'unknown'); assert.deepEqual(noInit.reason_codes, ['SESSION.INIT_MISSING'])
  const killed = classifyObservation({ telemetry: telemetryOf(FIXTURE.split('\n')[0]), killedReason: 'LAUNCH.CANCELLED' }, { now: NOW })
  assert.equal(killed.state, null)
  const prev = nextGovernorState(null, classify(FIXTURE), { now: NOW, rng: () => 0.5 })
  const after = nextGovernorState(prev, killed, { now: NOW + 5000, rng: () => 0.5 })
  assert.equal(after.state, prev.state); assert.equal(after.attempts, prev.attempts); assert.equal(after.updated_at, NOW + 5000)
  assert.equal(classifyObservation({ telemetry: telemetryOf(''), killedReason: 'LAUNCH.INIT_MISSING' }, { now: NOW }).state, 'unknown')
  assert.deepEqual(verifyInit(telemetryOf(FIXTURE).init, undefined), ['SESSION.EXPECTATION_MISSING'])
  assert.deepEqual(verifyInit({ ...telemetryOf(FIXTURE).init, mcp_servers: null }, { mcpServers: [] }), ['SESSION.UNEXPECTED_MCP_SERVER'], 'a missing field is a mismatch')
})

test('BUILT-IN PLUGINS: only the two guards of the exact pinned CLI version, by name and source; every other, look-alike, repeated or unreported plugin is refused whatever the caller expects', () => {
  const init = telemetryOf(FIXTURE).init; const guard = (n) => ({ name: `cc-plugin-${n}`, source: `cc-plugin-${n}@builtin` }); const both = [guard('sec-default'), guard('privacy')]
  const see = (plugins, expect = { version: '2.1.331' }) => verifyInit({ ...init, plugins }, expect); const REFUSED = ['SESSION.UNEXPECTED_PLUGIN']
  for (const ok of [[], both, [both[0]], [both[1]]]) assert.deepEqual(see(ok), [])
  for (const n of ['agents-md', 'telemetry', 'plugin-authoring', 'easel']) assert.deepEqual(see([...both, guard(n)]), REFUSED, `${n} is off in the managed settings, so listing it is a mismatch`)
  for (const p of [{ name: 'x', source: 'x@market' }, { ...both[0], source: 'cc-plugin-sec-default@market' }, { ...both[0], source: 'cc-plugin-sec-default@builtin2' }, { ...both[0], source: 'evil@cc-plugin-sec-default@builtin' }, { name: 'evil', source: both[0].source }, { ...both[0], source: both[1].source }, { ...both[0], source: '?' }]) assert.deepEqual(see([p]), REFUSED, JSON.stringify(p))
  assert.deepEqual(see([both[0], both[0]]), REFUSED, 'a repeated entry hides a second plugin'); for (const missing of [null, undefined]) assert.deepEqual(see(missing), REFUSED, 'a missing field is a mismatch')
  // the telemetry parser keeps 100 entries at most: nothing can hide behind them, because 100 entries must repeat an allowed name and a repeat is refused
  const long = telemetryOf(JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '2.1.331', apiKeySource: 'none', plugins: [...Array(100).fill(both[0]), { name: 'x', source: 'x@market' }] })).init; assert.equal(long.plugins.length, 100); assert.deepEqual(verifyInit(long, { version: '2.1.331' }), REFUSED)
  // another version, no version or an inherited name has no row: nothing is allowed there
  for (const version of ['2.1.332', '2.1.33', undefined, 'constructor']) assert.deepEqual(verifyInit({ ...init, claude_code_version: version, plugins: both }, { version }), REFUSED, String(version))
  assert.ok(Object.isFrozen(CLI_BUILTIN_PLUGINS) && Object.values(CLI_BUILTIN_PLUGINS).every(Object.isFrozen))
})

// ---- residue check with the REAL login (isolation/login-residue.mjs, dh3 verify-login-residue) ----
const clone = (x) => JSON.parse(JSON.stringify(x)); const LR_H = (c) => c.repeat(64); const LR_CRED = '/home/worker/.claude/.credentials.json'
const lrHit = (p, kinds, uid = 1001) => ({ path: p, kinds, uid, mode: 0o600 })
const lrEntry = (p, type, mode = 0o600) => ({ path: p, type, mode, uid: 1001, nlink: 1, xattrs: 0 })
const lrScan = (hits, o = {}) => ({ files: 900, unreadable: 0, oversize: [], errors: [], hits, ...o })
const LR_CLEAN_HOME = [lrEntry('.bashrc', 'file', 0o644), lrEntry('.claude', 'dir', 0o700), lrEntry('.claude.json', 'file'), lrEntry('.claude/.credentials.json', 'file'), lrEntry('.profile', 'file', 0o644), lrEntry('.tmp', 'dir', 0o700)]
const LR_OWN_KEYS = [lrHit('/etc/ssh/ssh_host_ed25519_key', ['private_key'], 0), lrHit('/etc/ssh/ssh_host_rsa_key', ['private_key'], 0), lrHit('/var/lib/cloud/instances/dh3-w1-1/user-data.txt', ['private_key'], 0)]
/** What a correct guest reports: the four surveys and the host facts of one good run. */
function goodResidue() {
  const base = { survey_version: SURVEY_VERSION, truncated: false, login: { keys: ['claudeAiOauth'], digest: LR_H('a'), token_fields: 2 }, state: { keys: ['numStartups', 'oauthAccount', 'userID'], account_digest: LR_H('b') },
    home: LR_CLEAN_HOME, work: [], skel: ['.bashrc', '.profile'].map((name, i) => ({ name, digest: LR_H(`${i}`), home: LR_H(`${i}`) })), home_self: { mode: 0o700, uid: 1001, xattrs: [] }, marker: true, complete: true }
  const login = lrHit(LR_CRED, ['login_value', 'name']); const roots = [LR_H('1'), LR_H('2')]
  const asRoot = { ...base, uid: 0, root_targets: roots, scan: lrScan([...LR_OWN_KEYS, login]) }
  const planted = { ...base, uid: 1001, root_targets: null, state: { ...base.state, keys: [...base.state.keys, PLANTS.json_key] }, home_self: { ...base.home_self, xattrs: [PLANTS.home_xattr] }, skel: base.skel.map((e) => (e.name === PLANTS.skel_file ? { ...e, home: LR_H('f') } : e)),
    home: [...LR_CLEAN_HOME, ...Object.keys(PLANTS.home_files).map((f) => lrEntry(f, 'file')), ...PLANTS.home_links.map((f) => lrEntry(f, 'link')), lrEntry(PLANTS.home_fifo, 'other')],
    work: [lrEntry('task', 'dir', 0o755), ...Object.keys(PLANTS.work_files).map((f) => lrEntry(f, 'file'))], scan: lrScan([login, ...plantedCredentials().map((f) => lrHit(f, ['content', 'name']))], { unreadable: 40 }) }
  return clone({ baseline: asRoot, planted, after: asRoot, afterWorker: { ...base, uid: 1001, root_targets: null, scan: lrScan([login], { unreadable: 40 }) },
    authBefore: true, authAfter: true, loginDiskUnchanged: true, copyRemoved: true, homeWasCopy: true, goldenReadOnly: true })
}
const lrFail = (patch, ...codes) => { const o = goodResidue(); patch(o); const r = evalLoginResidue(o); assert.equal(r.verdict, 'FAIL', codes.join()); assert.deepEqual(r.problems, codes.map((c) => `LOGIN_RESIDUE.${c}`)); return r }

test('login residue rule: one correct run passes; each missing or wrong host fact, login fact or survey fails with exactly its own code', () => {
  const good = evalLoginResidue(goodResidue()); assert.deepEqual([good.verdict, good.problems], ['PASS', []])
  assert.deepEqual(good.evidence.worker_readable_credentials, [`${LR_CRED} (login_value+name)`]); assert.deepEqual(good.evidence.root_only_credentials.length, 3, 'the guest\'s own host key copies are listed, not hidden')
  assert.equal(good.evidence.planted_before_discard, 13); assert.equal(good.evidence.login_kept_unchanged, true)
  for (const x of [undefined, null, {}]) assert.equal(evalLoginResidue(x).verdict, 'FAIL', 'no facts are never a pass')
  // facts the host measures itself: anything but `true` fails
  for (const [k, code] of [['loginDiskUnchanged', 'LOGIN_DISK_CHANGED'], ['copyRemoved', 'COPY_NOT_REMOVED'], ['homeWasCopy', 'HOME_NOT_THE_COPY'], ['goldenReadOnly', 'GOLDEN_WRITABLE']]) for (const v of [false, undefined, 'true']) lrFail((o) => { o[k] = v }, code)
  // each survey must be there and must come from the right user: the worker's view must not be taken from root, or the other way round
  for (const [k, n] of [['baseline', 'baseline'], ['planted', 'planted'], ['after', 'after'], ['afterWorker', 'after_worker']]) { lrFail((o) => { o[k] = null }, `SURVEY_INVALID:${n}`); lrFail((o) => { o[k].uid = o[k].uid === 0 ? 1001 : 0 }, `SURVEY_INVALID:${n}`) }
  // the login: real before, usable and unchanged after
  lrFail((o) => { o.authBefore = false }, 'NO_VERIFIED_LOGIN'); lrFail((o) => { o.baseline.login.token_fields = 0 }, 'NO_VERIFIED_LOGIN')
  lrFail((o) => { o.authAfter = false }, 'LOGIN_NOT_USABLE_AFTER')
  lrFail((o) => { o.after.login.digest = LR_H('c') }, 'LOGIN_CHANGED'); lrFail((o) => { o.after.login = null }, 'LOGIN_CHANGED'); lrFail((o) => { o.baseline.login = null }, 'NO_VERIFIED_LOGIN', 'LOGIN_CHANGED')
  lrFail((o) => { o.after.state.account_digest = LR_H('c') }, 'ACCOUNT_CHANGED')
  lrFail((o) => { o.after.login.keys = ['claudeAiOauth', 'other'] }, 'LOGIN_EXTRA_KEYS')
})

test('login residue rule: the positive control needs every plant and every planted credential; the home after the discard is exactly the sanitizer\'s', () => {
  for (const f of [...Object.keys(PLANTS.home_files), ...PLANTS.home_links, PLANTS.home_fifo]) lrFail((o) => { o.planted.home = o.planted.home.filter((e) => e.path !== f) }, 'PLANT_NOT_VERIFIED')
  for (const f of Object.keys(PLANTS.work_files)) lrFail((o) => { o.planted.work = o.planted.work.filter((e) => e.path !== f) }, 'PLANT_NOT_VERIFIED')
  lrFail((o) => { o.planted.state.keys = ['oauthAccount'] }, 'PLANT_NOT_VERIFIED'); lrFail((o) => { o.planted.home.find((e) => e.path === PLANTS.home_links[0]).type = 'file' }, 'PLANT_NOT_VERIFIED')
  lrFail((o) => { o.planted.home_self.xattrs = [] }, 'PLANT_NOT_VERIFIED'); lrFail((o) => { o.planted.skel = o.after.skel }, 'PLANT_NOT_VERIFIED')
  for (const f of [...plantedCredentials(), LR_CRED]) lrFail((o) => { o.planted.scan.hits = o.planted.scan.hits.filter((h) => h.path !== f) }, 'SCAN_CONTROL_FAILED')
  lrFail((o) => { o.planted.scan.hits.find((h) => h.path === LR_CRED).kinds = ['name'] }, 'SCAN_CONTROL_FAILED')
  // anything extra, of another type, of another owner or with a second name is residue
  const r = lrFail((o) => { o.after.home.push(lrEntry('.residue', 'file')) }, 'RESIDUE'); assert.deepEqual(r.evidence.residue_found, ['/home/worker/.residue'])
  lrFail((o) => { o.after.work.push(lrEntry('task', 'dir')) }, 'RESIDUE'); lrFail((o) => { o.after.home.find((e) => e.path === '.bashrc').type = 'link' }, 'RESIDUE')
  lrFail((o) => { o.after.home.find((e) => e.path === '.bashrc').uid = 0 }, 'RESIDUE'); lrFail((o) => { o.after.home.find((e) => e.path === '.bashrc').nlink = 2 }, 'RESIDUE')
  // a kept file whose name is allowed: its content and attributes are not; and the home folder itself, which is emptied but never deleted
  assert.deepEqual(lrFail((o) => { o.after.skel[0].home = LR_H('f') }, 'RESIDUE').evidence.residue_found, ['/home/worker/.bashrc (content)']); lrFail((o) => { o.after.skel[1].home = null }, 'RESIDUE'); lrFail((o) => { o.after.home[0].xattrs = 1 }, 'RESIDUE')
  for (const [k, v] of [['xattrs', ['user.dh3_residue']], ['xattrs', ['system.posix_acl_default']], ['mode', 0o755], ['uid', 0]]) lrFail((o) => { o.after.home_self[k] = v }, 'HOME_FOLDER_ATTRIBUTES')
  lrFail((o) => { o.after.home.find((e) => e.path === '.claude/.credentials.json').mode = 0o644 }, 'LOGIN_FILE_MODE'); lrFail((o) => { o.after.home.find((e) => e.path === '.claude').mode = 0o755 }, 'LOGIN_FILE_MODE')
  lrFail((o) => { o.after.state.keys.push('projects') }, 'JSON_ALLOWLIST_NOT_APPLIED'); lrFail((o) => { o.after.state = null; o.baseline.state = null }, 'JSON_ALLOWLIST_NOT_APPLIED')
  lrFail((o) => { o.after.marker = false }, 'SANITIZER_MARKER_MISSING')
  lrFail((o) => { o.after.root_targets[0] = LR_H('3') }, 'ROOT_TARGETS_CHANGED'); lrFail((o) => { o.after.root_targets = null; o.baseline.root_targets = null }, 'ROOT_TARGETS_CHANGED'); lrFail((o) => { o.after.root_targets = ['x', 'y']; o.baseline.root_targets = ['x', 'y'] }, 'ROOT_TARGETS_CHANGED')
})

test('login residue rule: the login is the only credential; the guest\'s own host key is accepted for root only, and an incomplete scan fails', () => {
  lrFail((o) => { o.afterWorker.scan.hits = [] }, 'LOGIN_NOT_SEEN_BY_SCAN'); lrFail((o) => { o.afterWorker.scan.hits[0].kinds = ['name'] }, 'LOGIN_NOT_SEEN_BY_SCAN')
  lrFail((o) => { o.afterWorker.scan.hits.push(lrHit('/tmp/x.pem', ['name'])) }, 'OTHER_CREDENTIAL_READABLE_BY_WORKER')
  lrFail((o) => { o.afterWorker.scan.hits.push(LR_OWN_KEYS[0]) }, 'OTHER_CREDENTIAL_READABLE_BY_WORKER') // no exception for the worker
  for (const h of [lrHit('/root/.netrc', ['name'], 0), lrHit('/var/lib/cloud/instances/x/user-data.txt', ['content', 'private_key'], 0), lrHit('/var/lib/cloud/x', ['login_value'], 0), lrHit('/etc/ssh/ssh_host_ed25519_key.bak', ['private_key'], 0),
    lrHit('/etc/ssh/deploy_key', ['private_key'], 0), lrHit('/tmp/etc/ssh/ssh_host_ed25519_key', ['private_key'], 0)]) lrFail((o) => { o.after.scan.hits.push(h) }, 'OTHER_CREDENTIAL')
  for (const k of ['after', 'afterWorker']) { lrFail((o) => { o[k].scan.files = 0 }, 'SCAN_INCOMPLETE'); lrFail((o) => { o[k].scan.oversize = ['/tmp/big'] }, 'SCAN_INCOMPLETE'); lrFail((o) => { o[k].scan.errors = ['/tmp/bad'] }, 'SCAN_INCOMPLETE') }
  lrFail((o) => { o.after.scan.unreadable = 1 }, 'SCAN_INCOMPLETE') // root can read everything; the worker cannot, and that is fine
})

test('login residue survey: only a complete, well-formed last line counts; the salt is required; no credential-shaped literal is in the source', () => {
  const s = goodResidue().after; assert.deepEqual(parseSurvey(`noise\n${JSON.stringify(s)}\n`), s)
  assert.equal(parseSurvey(`${JSON.stringify(s)}\nTraceback`), null, 'something after the survey means the script did not end there')
  const bad = [(v) => { delete v.complete }, (v) => { v.complete = false }, (v) => { v.truncated = true }, (v) => { v.survey_version = 0 }, (v) => { v.uid = '0' }, (v) => { delete v.login }, (v) => { v.login.digest = 'x' }, (v) => { v.login.token_fields = '2' }, (v) => { delete v.state },
    (v) => { v.home = null }, (v) => { v.home[0].type = 'socket' }, (v) => { delete v.home[0].nlink }, (v) => { delete v.work }, (v) => { v.skel = null }, (v) => { v.skel[0].digest = null }, (v) => { v.skel[0].home = 'x' }, (v) => { delete v.home_self }, (v) => { v.home_self.xattrs = 1 }, (v) => { delete v.home[0].xattrs }, (v) => { v.marker = 'yes' }, (v) => { v.root_targets = [1] }, (v) => { delete v.scan }, (v) => { v.scan.files = null },
    (v) => { delete v.scan.unreadable }, (v) => { delete v.scan.oversize }, (v) => { v.scan.errors = [1] }, (v) => { v.scan.hits[0].kinds = [] }, (v) => { v.scan.hits = {} }]
  bad.forEach((edit, i) => { const v = clone(s); edit(v); assert.equal(parseSurvey(JSON.stringify(v)), null, `case ${i}`) })
  for (const x of [undefined, null, '', '[]', 'null', '{']) assert.equal(parseSurvey(x), null, String(x))
  for (const x of [undefined, '', 'a'.repeat(63), `${'a'.repeat(63)}'`]) assert.throws(() => surveyScript(x), /LOGIN_RESIDUE\.BAD_SALT/)
  for (const t of [surveyScript(LR_H('0')), plantScript()]) assert.ok(!t.includes('@@') && t.endsWith('\n'))
  assert.deepEqual([...KEPT_JSON_KEYS].sort(), ['autoUpdates', 'firstStartTime', 'hasCompletedOnboarding', 'installMethod', 'lastOnboardingVersion', 'numStartups', 'oauthAccount', 'userID'])
  // the guest's own instance data (root-only copies stay under /var/lib/cloud) holds the host key and nothing else that the scan would report
  const pem = `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----\nAAAA\n-----END OPENSSH ${'PRIVATE'} KEY-----`; const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake x'
  const ud = buildUserData({ name: 'dh3-w1', controllerPublicKey: pub, hostKeyPrivate: pem, hostKeyPublic: pub }); const script = buildProvisionScript({ claudeSha512Hex: 'ab'.repeat(64), claudeVersion: '2.1.0' })
  assert.deepEqual(CREDENTIAL_CONTENT.filter((x) => x.test(ud)).length, 1); assert.ok(/PRIVATE KEY/.test(CREDENTIAL_CONTENT.find((x) => x.test(ud)).source)); assert.ok(!CREDENTIAL_CONTENT.some((x) => x.test(script)))
  assert.match(script, /touch \/etc\/cloud\/cloud-init\.disabled/, 'cloud-init never runs again, so no copy of the host key appears under /run')
})

const LR_AUTH = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max', planTier: 'max_5x', loginExpiresAt: null })
/** Runs the real step order against a fake worker. `on` overrides or observes single steps; returns the record, the event list and the file facts. */
async function residueRun(on = {}, { prepare = () => {}, id = 'w1', records = 1, lockLeft = false } = {}) {
  const d = mkdtempSync(path.join(os.tmpdir(), 'dh3-lr-')); const L = layout(path.join(d, 'dh3')); const W = L.worker(id); const copy = W.authCopy; const ev = []
  mkdirSync(W.dir, { recursive: true }); writeFileSync(W.golden, 'golden'); writeFileSync(W.auth, 'login disk'); chmodSync(W.golden, 0o444)
  const st = { rec: null, boots: 0, surveys: 0, auths: 0, L, W, copy, ev }; const g = goodResidue(); const order = ['baseline', 'planted', 'after', 'afterWorker']
  const deps = {
    readProvisioned: () => ({ golden_sha256: createHash('sha256').update('golden').digest('hex'), claude_version: '2.1.0', accel: 'tcg' }), streamSha256,
    admitWithin: async () => ({ decision: 'admit', vm_ram_mb: 5120, reason_codes: [] }), liveness: (r) => ({ qemu: r.state === 'running', supervisor: r.state === 'running' }), readVmRecord: () => st.rec,
    qemuImg: (_, args) => { ev.push(['qemu-img', args]); writeFileSync(args.at(-1), 'layer') },
    startTaskWorker: async (_, o) => {
      ev.push(['start', o]); st.boots += 1; const cfg = { marker: `dh3:dh3-${id}:${st.boots}` }; st.rec = { state: 'running', marker: cfg.marker }
      // the builder accepts drive-letter paths only, so the temporary paths (on the Linux CI runner: /tmp/...) are put in after it
      const real = { 'C:\\t\\task.qcow2': W.task, 'C:\\t\\home.qcow2': on.homeDrive?.(st) ?? o.loginCopy }
      const args = buildQemuArgs({ name: `dh3-${id}`, ramMb: o.ramMb, cpus: 2, accel: o.accel, taskDisk: 'C:\\t\\task.qcow2', authDisk: 'C:\\t\\home.qcow2', sshPort: 40000 }).map((a) => a.replace(/(?<=^file=)[^,]+/, (f) => real[f]))
      writeFileSync(path.join(W.dir, 'qemu-cmdline.txt'), args.map(quoteWindowsArg).join(' ')); return { cfg } },
    sshExec: (_, cfg, cmd, o = {}) => {
      assert.equal(cfg?.marker, st.rec?.marker, 'no command goes to a stopped or foreign VM'); const reply = (step, out) => { ev.push([step, cmd]); return on.reply?.(step, st) ?? { code: 0, out, err: '' } }
      if (/auth status --json$/.test(cmd)) { st.auths += 1; return reply(`auth${st.auths}`, LR_AUTH) }
      if (o.input === plantScript()) return reply('plant', 'PLANTED\n')
      if (/python3 -I -$/.test(cmd)) { const n = order[st.surveys]; st.surveys += 1; return reply(n, `${JSON.stringify(on.survey?.(n, g[n]) ?? g[n])}\n`) }
      return reply('prepare', '') },
    stopVm: async (_, cfg) => { ev.push(['stop', cfg.marker]); const r = on.stop?.(st) ?? { stopped: true, method: 'guest_poweroff' }; if (r.stopped) st.rec = { ...st.rec, state: 'exited' }; return r },
    candidateIdentity: () => ({ git_head: 'x', closure: { digest: 'y' } }), pauseMs: 1, ...on.deps?.(st) }
  try {
    st.deps = deps; prepare({ L, W, copy, st })
    const doc = await runLoginResidue(L, { id, log: () => {}, deps }); const runs = existsSync(path.join(L.evidence, 'runs')) ? readdirSync(path.join(L.evidence, 'runs')) : []
    assert.deepEqual(JSON.parse(readFileSync(path.join(L.evidence, 'login-residue.json'), 'utf8')), JSON.parse(JSON.stringify(doc)), 'the record is stored'); assert.equal(runs.length, records); for (const f of runs) assert.match(f, /^login-residue-\d{8}T\d{6}Z(-2)?\.json$/)
    assert.equal(existsSync(W.residueLock), lockLeft, 'the lock is released after every run, and a foreign lock is never removed')
    return { doc, ev, steps: ev.map((e) => e[0]), copyLeft: existsSync(copy), login: existsSync(W.auth) ? readFileSync(W.auth, 'utf8') : null, st, W, copy }
  } finally { chmodSync(W.golden, 0o644); rmSync(d, { recursive: true, force: true }) }
}
const LR_ORDER = ['qemu-img', 'start', 'auth1', 'baseline', 'prepare', 'plant', 'planted', 'stop', 'start', 'after', 'afterWorker', 'auth2', 'stop']

test('login residue run: every boot uses a throw-away layer over the login disk, in the fixed order, and the layer is deleted at the end', async () => {
  const r = await residueRun(); assert.deepEqual([r.doc.verdict, r.doc.reason, r.doc.problems], ['PASS', null, []]); assert.deepEqual(r.steps, LR_ORDER)
  assert.deepEqual(r.ev[0][1], ['create', '-q', '-f', 'qcow2', '-b', r.W.auth, '-F', 'qcow2', r.copy], 'the login disk is only the backing file')
  const starts = r.ev.filter((e) => e[0] === 'start').map((e) => e[1]); assert.equal(starts.length, 2); for (const s of starts) { assert.equal(s.loginCopy, r.copy); assert.equal(s.ramMb, 2048) }
  assert.equal(r.copyLeft, false); assert.equal(r.login, 'login disk')
  const as = (n) => r.ev.find((e) => e[0] === n)[1]; for (const n of ['baseline', 'after']) assert.match(as(n), /^sudo -n python3/); for (const n of ['plant', 'planted', 'afterWorker', 'auth1', 'auth2']) assert.match(as(n), /^sudo -u worker -H env -i /, n)
  // a wrong guest is a FAIL with its evidence, and a leftover layer from a crash is deleted before a new one is made
  const f = await residueRun({ survey: (n, s) => (n === 'after' ? { ...s, home: [...s.home, lrEntry('.residue', 'file')] } : s) }); assert.deepEqual([f.doc.verdict, f.doc.problems, f.copyLeft], ['FAIL', ['LOGIN_RESIDUE.RESIDUE'], false])
  let seen = null; const old = await residueRun({ deps: (st) => ({ admitWithin: async () => { seen ??= readFileSync(st.copy, 'utf8'); return { decision: 'admit', vm_ram_mb: 1536 } } }) }, { prepare: ({ copy }) => writeFileSync(copy, 'old layer') })
  assert.deepEqual([old.doc.verdict, seen], ['PASS', 'layer']); assert.equal(old.ev[1][1].ramMb, 1536, 'never more memory than was admitted')
})

test('login residue run: nothing starts without a provisioned, unchanged and stopped worker with a login', async () => {
  const none = async (reason, on, o) => { const r = await residueRun(on, o); assert.equal(r.doc.verdict, 'NOT_RUN', reason); assert.match(r.doc.reason, new RegExp(`^${reason}`)); assert.ok(!r.steps.includes('plant') && !r.steps.includes('prepare')); assert.equal(r.copyLeft, false); return r }
  for (const [reason, on, o] of [['WORKER.NOT_PROVISIONED', { deps: () => ({ readProvisioned: () => null, candidateIdentity: () => null }) }], ['LOGIN_RESIDUE.NO_LOGIN_DISK', {}, { prepare: ({ W }) => rmSync(W.auth) }],
    ['WORKER.RUNNING_OR_UNKNOWN', {}, { prepare: ({ st }) => { st.rec = { state: 'running', marker: 'dh3:dh3-w1:other' } } }], ['WORKER.RUNNING_OR_UNKNOWN', { deps: () => ({ liveness: () => ({ qemu: null, supervisor: false }) }) }, { prepare: ({ st }) => { st.rec = { state: 'running', marker: 'm' } } }],
    ['WORKER.RUNNING_OR_UNKNOWN', {}, { prepare: ({ W }) => writeFileSync(W.record, '{') }], ['WORKER.GOLDEN_CHANGED_SINCE_PROVISIONING', { deps: () => ({ readProvisioned: () => ({ golden_sha256: LR_H('0') }) }) }]]) assert.deepEqual((await none(reason, on, o)).steps, [], reason)
  const full = await none('RESOURCE\\.', { deps: () => ({ admitWithin: async () => ({ decision: 'defer', reason_codes: ['HOST_MEMORY'] }) }) }); assert.deepEqual(full.steps, ['qemu-img'])
  // a worker without a login is not a failed check, and nothing is planted there
  const g = goodResidue().baseline; const no = await none('LOGIN_RESIDUE.NO_LOGIN', { survey: (n) => (n === 'baseline' ? { ...g, login: null } : null) }); assert.deepEqual(no.steps, ['qemu-img', 'start', 'auth1', 'baseline', 'stop'])
})

test('login residue run: nothing is planted unless QEMU was started on the layer; every abort stops the VM, deletes the layer and is never a pass', async () => {
  const abort = async (reason, on, steps) => { const r = await residueRun(on); assert.equal(r.doc.verdict, 'INCOMPLETE', reason); assert.match(r.doc.reason, new RegExp(`^ABORTED:.*${reason}`)); assert.deepEqual(r.steps, steps, reason); assert.equal(r.copyLeft, false, reason); assert.equal(r.st.rec?.state ?? 'exited', 'exited', reason); return r }
  await abort('HOME_NOT_THE_COPY', { homeDrive: (st) => st.W.auth }, ['qemu-img', 'start', 'stop']) // the hazard: the plants would land on the real login disk
  await abort('HOME_NOT_THE_COPY', { homeDrive: (st) => (st.boots === 2 ? st.W.auth : null) }, [...LR_ORDER.slice(0, 9), 'stop'])
  await abort('SURVEY_FAILED:baseline:PermissionError', { reply: (s) => (s === 'baseline' ? { code: 1, out: '', err: 'Traceback\nPermissionError: [Errno 13] secret-looking text' } : null) }, ['qemu-img', 'start', 'auth1', 'baseline', 'stop'])
  await abort('PLANT_FAILED', { reply: (s) => (s === 'plant' ? { code: 1, out: 'NOT PLANTED', err: '' } : null) }, [...LR_ORDER.slice(0, 6), 'stop'])
  const text = JSON.stringify((await abort('SURVEY_FAILED:after:exit 255', { reply: (s) => (s === 'after' ? { code: 255, out: '', err: 'connection secret-looking text' } : null) }, [...LR_ORDER.slice(0, 10), 'stop'])).doc); assert.ok(!text.includes('secret-looking'), 'guest error text is not recorded')
  // a forced stop may lose the plants, so "nothing left" would mean nothing: this is never a pass
  await abort('SHUTDOWN_NOT_CLEAN:supervisor_killed', { stop: () => ({ stopped: true, method: 'supervisor_killed' }) }, LR_ORDER.slice(0, 8))
  await abort('qemu-img failed', { deps: () => ({ qemuImg: () => { throw new Error('qemu-img failed') } }) }, [])
  await abort('RESOURCE\\.', { deps: (st) => ({ admitWithin: async () => (st.boots ? { decision: 'defer', reason_codes: ['HOST_MEMORY'] } : { decision: 'admit', vm_ram_mb: 2048 }) }) }, LR_ORDER.slice(0, 8))
})

test('login residue run: one run at a time, so a second run cannot replace the layer between the two boots of the first', async () => {
  let second = null; let tried = false
  const first = await residueRun({ deps: (st) => ({ admitWithin: async () => { if (st.boots === 1 && !tried) { tried = true; second = await runLoginResidue(st.L, { log: () => {}, deps: st.deps }) } return { decision: 'admit', vm_ram_mb: 2048 } } }) }, { records: 2 })
  assert.deepEqual([second.verdict, second.reason], ['NOT_RUN', 'LOGIN_RESIDUE.ANOTHER_RUN:LOCK.HELD']); assert.deepEqual([first.doc.verdict, first.steps], ['PASS', LR_ORDER], 'the first run keeps its own layer')
  const lock = (pid) => ({ prepare: ({ W }) => writeFileSync(W.residueLock, JSON.stringify({ execution_id: 'login-residue', pid, nonce: 'n' })) })
  const held = await residueRun({}, { ...lock(process.pid), lockLeft: true }); assert.deepEqual([held.doc.verdict, held.steps], ['NOT_RUN', []])
  const unknown = await residueRun({}, { ...lock('x'), lockLeft: true }); assert.deepEqual([unknown.doc.verdict, unknown.steps], ['NOT_RUN', []], 'a lock without a readable holder is never taken over')
  assert.equal((await residueRun({}, lock(2 ** 30))).doc.verdict, 'PASS', 'the lock of a run that no longer exists is taken over')
})

test('login residue run: a changed login disk or a layer that stays behind is a FAIL, also after an abort; only our own VM is stopped', async () => {
  const touch = (st) => writeFileSync(st.W.auth, 'changed'); const code = (r) => [r.doc.verdict, r.doc.problems]
  assert.deepEqual(code(await residueRun({ reply: (s, st) => { if (s === 'plant') touch(st) } })), ['FAIL', ['LOGIN_RESIDUE.LOGIN_DISK_CHANGED']])
  const both = await residueRun({ reply: (s, st) => { if (s !== 'plant') return null; touch(st); return { code: 1, out: '', err: '' } } }); assert.deepEqual(code(both), ['FAIL', ['LOGIN_RESIDUE.LOGIN_DISK_CHANGED']]); assert.match(both.doc.reason, /^ABORTED:LOGIN_RESIDUE\.PLANT_FAILED/)
  assert.deepEqual(code(await residueRun({ reply: (s, st) => { if (s === 'plant') rmSync(st.W.auth) } })), ['FAIL', ['LOGIN_RESIDUE.LOGIN_DISK_CHANGED']], 'a missing login disk is a changed one')
  // the layer holds a copy of the login: when it cannot be deleted, that is reported (a directory in its place stands for a file that is in use)
  const stuck = (st) => { rmSync(st.copy, { force: true }); mkdirSync(st.copy); writeFileSync(path.join(st.copy, 'x'), 'x') }
  assert.deepEqual(code(await residueRun({ reply: (s, st) => { if (s === 'auth2') stuck(st) } })), ['FAIL', ['LOGIN_RESIDUE.COPY_NOT_REMOVED']])
  const old = await residueRun({}, { prepare: ({ st }) => stuck(st) }); assert.deepEqual([old.doc.verdict, old.steps], ['NOT_RUN', []]); assert.match(old.doc.reason, /^LOGIN_RESIDUE\.OLD_COPY_IN_USE/)
  // somebody else started a VM meanwhile: it is not ours and is left alone
  const other = await residueRun({ reply: (s, st) => { if (s !== 'auth2') return null; st.rec = { state: 'running', marker: 'dh3:dh3-w1:other' }; return { code: 0, out: LR_AUTH, err: '' } } })
  assert.equal(other.steps.filter((s) => s === 'stop').length, 1); assert.equal(other.st.rec.state, 'running')
})

test('a VM on a copy of the login disk is marked, gets no network path, and the probe refuses it before it uses the owner\'s attestation', async () => {
  assert.throws(() => openEgressChannel({}, { login_copy: true, ssh_port: 1 }, 3128), /^Error: VM\.LOGIN_COPY_HAS_NO_EGRESS$/)
  const d = mkdtempSync(path.join(os.tmpdir(), 'dh3-lc-'))
  try {
    const L = layout(path.join(d, 'dh3')); const W = L.worker('w1'); mkdirSync(W.dir, { recursive: true }); mkdirSync(L.state, { recursive: true })
    writeFileSync(L.subscription, 'owner attestation'); writeFileSync(path.join(W.dir, 'vm-config.json'), JSON.stringify({ name: 'dh3-w1', ssh_port: 40000, login_copy: true }))
    assert.equal((await probeSubscription(L, { log: () => {} })).code, 'PROBE.WORKER_RUNS_ON_A_LOGIN_COPY'); assert.equal(readFileSync(L.subscription, 'utf8'), 'owner attestation')
  } finally { rmSync(d, { recursive: true, force: true }) }
  // the marker cannot be tested without starting QEMU, so its two links are checked in the source
  const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
  assert.ok(src('infra/provision.mjs').includes('const W = loginCopy === null ? L.worker(id) : { ...L.worker(id), auth: loginCopy, loginCopy: true }')); assert.ok(src('runtime/vm-controller.mjs').includes('...(W.loginCopy === true ? { login_copy: true } : {})'))
  // the mark is on the disk before QEMU can run, so it also holds when the controller dies right after the launch
  const vc = src('runtime/vm-controller.mjs'); const at = (t) => { assert.equal(vc.split(t).length, 2, t); return vc.indexOf(t) }
  assert.ok(at("writeFileSync(path.join(W.dir, 'vm-config.json')") < at('const launch = run(POWERSHELL,'))
  // a copy that a crash left behind is shown by status and deleted by reset, after the verified stop; the login disk itself is never deleted
  const cli = src('bin/dh3.mjs'); assert.match(cli, /login_copy: existsSync\(W\.authCopy\) \? 'PRESENT/); const reset = cli.slice(cli.indexOf('async function cmdReset'), cli.indexOf('async function cmdLogin'))
  assert.ok(reset.indexOf('if (!st.stopped)') > 0 && reset.indexOf('rmSync(W.authCopy') > reset.indexOf('if (!st.stopped)')); assert.ok(!cli.includes('rmSync(W.auth,'))
  const w = layout(path.join(os.tmpdir(), 'dh3')).worker('w1'); assert.equal(new Set([w.auth, w.authCopy, w.task, w.golden]).size, 4); assert.equal(path.dirname(w.authCopy), w.dir)
  // the home drive is read back from the exact command line QEMU gets, quoted or not, and only when there is exactly one
  const line = (auth) => buildQemuArgs({ name: 'dh3-w1', ramMb: 2048, cpus: 2, accel: 'tcg', taskDisk: 'C:\\a b\\task.qcow2', authDisk: auth, sshPort: 40000 }).map(quoteWindowsArg).join(' ')
  for (const f of ['C:\\a b\\copy.qcow2', 'C:\\a\\copy.qcow2']) assert.equal(homeDriveOf(line(f)), f)
  assert.equal(homeDriveOf(line(null)), null); assert.equal(homeDriveOf(`${line('C:\\a.qcow2')} ${line('C:\\b.qcow2')}`), null); assert.equal(homeDriveOf(undefined), null)
})

/** The real survey, plant and sanitizer scripts, end to end, on a temporary tree and the test's own user. `py(script)` runs python3 on Linux. */
function residueEndToEnd(py) {
  const ok = (s, name) => { const r = py(s); assert.equal(r.status, 0, `${name}: ${String(r.stderr).slice(-600)}`); return String(r.stdout) }
  const [top, uid, gid] = JSON.parse(ok(`import json, os, tempfile
top = os.path.realpath(tempfile.mkdtemp(prefix="dh3-lr-"))
def put(p, data, mode=0o600):
    p = os.path.join(top, p); os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f: f.write(data)
    os.chmod(p, mode)
put("home/.claude/.credentials.json", json.dumps({"claudeAiOauth": {"accessToken": "synthetic-access-" + "a" * 24, "refreshToken": "synthetic-refresh-" + "b" * 24, "expiresAt": 1}}))
put("home/.claude.json", json.dumps({"oauthAccount": {"id": "x"}, "userID": "u", "projects": {}, "tipsHistory": {}}))
put("home/.claude/old.log", "x"); put("home/lost+found/x", "x"); put("skel/.bashrc", "# b", 0o644); put("skel/.profile", "# p", 0o644); put("rt/a", "a"); put("rt/b", "b")
put("etc/ca.pem", "-----BEGIN CERTIFICATE-----"); os.makedirs(os.path.join(top, "work/task")); os.chmod(os.path.join(top, "home"), 0o700)
print(json.dumps([top, os.getuid(), os.getgid()]))
`, 'set-up').trim())
  const g = { home: `${top}/home`, work: `${top}/work`, skel: `${top}/skel`, marker: `${top}/marker`, roots: ['home', 'work', 'etc', 'tmp'].map((x) => `${top}/${x}`), root_targets: [`${top}/rt/a`, `${top}/rt/b`] }
  const swap = (s, a, b) => { assert.ok(s.includes(a), `the sanitizer no longer contains ${a}`); return s.replaceAll(a, b) }
  const sanitizer = [['"/home/worker"', JSON.stringify(g.home)], [`"${GUEST.marker}"`, JSON.stringify(g.marker)], ['"/etc/skel"', JSON.stringify(g.skel)], ['UID, UID', `${uid}, ${gid}`]].reduce((s, [a, b]) => swap(s, a, b), SANITIZER_PY)
  const survey = (n) => { const out = ok(surveyScript('5a'.repeat(32), g, { rootUid: uid }), n); assert.ok(!out.includes('synthetic-') && !out.includes('SYNTHETIC0'), 'the survey never prints a value'); const s = parseSurvey(out); assert.ok(s, `${n}: ${out.slice(0, 400)}`); return s }
  const evaluate = (f) => evalLoginResidue({ authBefore: true, authAfter: true, loginDiskUnchanged: true, copyRemoved: true, homeWasCopy: true, goldenReadOnly: true, ...f }, { g, workerUid: uid, rootUid: uid })
  try {
    const baseline = survey('baseline'); assert.equal(baseline.login.token_fields, 2)
    assert.match(ok(plantScript(g), 'plant'), /^PLANTED$/m); const planted = survey('planted')
    const dirty = evaluate({ baseline, planted, after: planted, afterWorker: planted }); assert.equal(dirty.verdict, 'FAIL')
    for (const c of ['RESIDUE', 'JSON_ALLOWLIST_NOT_APPLIED', 'SANITIZER_MARKER_MISSING', 'OTHER_CREDENTIAL', 'OTHER_CREDENTIAL_READABLE_BY_WORKER', 'HOME_FOLDER_ATTRIBUTES']) assert.ok(dirty.problems.includes(`LOGIN_RESIDUE.${c}`), `without the sanitizer: ${c}`)
    // the second boot: a fresh task disk (empty /work) and the sanitizer
    ok(`import shutil\nshutil.rmtree(${JSON.stringify(g.work)})\nimport os\nos.mkdir(${JSON.stringify(g.work)})\n`, 'fresh task disk'); ok(sanitizer, 'sanitizer')
    const after = survey('after'); const r = evaluate({ baseline, planted, after, afterWorker: after }); assert.deepEqual([r.verdict, r.problems], ['PASS', []])
    assert.deepEqual(r.evidence.home_after.sort(), ['.bashrc', '.claude', '.claude.json', '.claude/.credentials.json', '.profile', '.tmp']); assert.deepEqual(r.evidence.json_keys_after, ['oauthAccount', 'userID'])
    // what a sanitizer that keeps an allowed file, or forgets the folder itself, would leave
    ok(`import os\nos.setxattr(${JSON.stringify(g.home)}, "user.note", b"x")\nopen(${JSON.stringify(`${g.home}/.profile`)}, "a").write("x")\n`, 'late change')
    const late = survey('late'); assert.deepEqual(evaluate({ baseline, planted, after: late, afterWorker: late }).problems, ['LOGIN_RESIDUE.RESIDUE', 'LOGIN_RESIDUE.HOME_FOLDER_ATTRIBUTES']); ok(sanitizer, 'sanitizer again')
    // a copy of a login value is found by its value, also as UTF-16, under a harmless name and outside the home
    ok(`import json, os\nt = json.load(open(${JSON.stringify(`${g.home}/.claude/.credentials.json`)}))["claudeAiOauth"]["refreshToken"]\nos.makedirs(${JSON.stringify(`${top}/tmp`)})\nopen(${JSON.stringify(`${top}/tmp/notes`)}, "wb").write(b"x" + t.encode("utf-16-le"))\n`, 'copied value')
    const copied = survey('copied'); assert.deepEqual(copied.scan.hits.find((h) => h.path === `${top}/tmp/notes`)?.kinds, ['login_value'])
    assert.deepEqual(evaluate({ baseline, planted, after: copied, afterWorker: copied }).problems, ['LOGIN_RESIDUE.OTHER_CREDENTIAL_READABLE_BY_WORKER', 'LOGIN_RESIDUE.OTHER_CREDENTIAL'])
  } finally { py(`import shutil\nshutil.rmtree(${JSON.stringify(top)}, ignore_errors=True)\n`) }
}

test('login residue scripts: on Linux the real survey, plant and sanitizer scripts run end to end and pass; elsewhere their safety properties are checked in the text (never skipped)', () => {
  // the survey only reads, and follows no link; the plant never names the login file
  assert.ok(!/O_WRONLY|O_RDWR|O_CREAT|open\([^)]*["'][wax]|unlink|rename|remove|chmod|chown|subprocess|socket/.test(SURVEY_PY)); assert.match(SURVEY_PY, /os\.O_RDONLY \| os\.O_NOFOLLOW \| os\.O_NONBLOCK/)
  assert.ok(!PLANT_PY.includes('.credentials.json') && !Object.keys(PLANTS.home_files).includes('.claude/.credentials.json') && !PLANTS.home_links.includes('.claude/.credentials.json'))
  assert.match(SANITIZER_PY, /h = os\.open\(HOME[^\n]*\n {4}try:\n {8}for a in os\.listxattr\(h\):\n {12}if a\.startswith\(\("user\.", "system\.posix_acl_"\)\): os\.removexattr\(h, a\)/, 'the home folder\'s own attributes are cleared before anything is created in it')
  if (process.platform !== 'linux') return
  residueEndToEnd((input) => spawnSync('python3', ['-I', '-'], { input, encoding: 'utf8', timeout: 120000, env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' } }))
})
