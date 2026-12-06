// Phase 0.2 Phase E (PR-A v5): F2 final mandatory verification immediately before the mutation, and F4 read-only review
// evidence. Synthetic fixtures only; nothing here connects to a database, GitHub or the network.
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { filesFingerprint, historyFingerprint } from './production-migration-authorization.mjs'
import { COMMANDS, REVIEW_EVIDENCE_ARTIFACT, REVIEW_EVIDENCE_FILE, REVIEW_EVIDENCE_NOTICE } from './production-migration-boundary.mjs'
import {
  APPROVED, BASE, IDENTITY, NOW, REMOTE, SQL, WITH_C, applyEnv, deps, digest, entryFor, env, fixture, gateEnv, preflight, protectedEnvironment, refuses, registry, withRole,
} from './production-migration-boundary-fixtures.mjs'

// ---- F2: the last verification before `db push` -------------------------------------------------------------------------

/** Run preflight, then the approved apply with `change` applied while the workspace is being built (after authorize, before push). */
function applyWithChange(fx, change) {
  const p = preflight(fx)
  let phase = 'before'
  const after = (later, earlier) => () => (phase === 'after' ? later : earlier)
  const overrides = change({ after, fx })
  const run = deps(fx, { ...overrides, duringBuild: (context) => { phase = 'after'; overrides.duringBuild?.(context) } })
  let error = null
  try {
    COMMANDS.apply(applyEnv(fx, p), run.d)
  } catch (caught) {
    error = caught
  }
  return { error, calls: run.calls }
}

const blocked = (name, change, pattern) => test(`F2 REFUSE before mutation: ${name}`, () => {
  const fx = fixture()
  const { error, calls } = applyWithChange(fx, change)
  assert.ok(error, 'the apply refused')
  assert.match(error.message, pattern)
  assert.equal(calls.runApply.length, 1, 'the workspace was built')
  assert.equal(calls.beforeMutation, 0, 'the final check refused, so the push never ran')
  assert.equal(calls.verifyApplied, 0)
  assert.deepEqual(calls.outputs, [], 'no applied_verified evidence')
})

test('F2 POSITIVE: the final check passes when nothing changed and runs exactly once, immediately before the push', () => {
  const fx = fixture()
  const { error, calls } = applyWithChange(fx, () => ({}))
  assert.equal(error, null)
  assert.equal(calls.beforeMutation, 1)
  assert.equal(calls.outputs[0].state, 'applied_verified')
  assert.ok(calls.logs.indexOf('Final pre-mutation verification passed; the verified workspace goes to the CLI now.') < calls.logs.findIndex((line) => line.startsWith('Applied and verified')))
})

blocked('main advanced while the workspace was built', ({ after, fx }) => ({ mainTip: after(fx.C, fx.M) }), /main advanced since this run started/)
blocked('the authorization was revoked on main while the workspace was built', ({ after, fx }) => {
  const revoked = fx.repo.commit({ ...BASE, ...WITH_C, 'supabase/production-reviewed-migrations.json': registry([entryFor(fx, { revoked_at: '2026-12-03T11:00:00Z' })]), 'docs/production-reviews/prod-003-r1.md': '# review\n' }, fx.M)
  return { mainTip: after(revoked, fx.M) }
}, /main advanced since this run started/)
blocked('the authorization expired while the workspace was built (fresh clock)', ({ after }) => ({ now: after(Date.parse('2026-12-08T00:00:01Z'), NOW) }), /older than 240 minutes|expired at 2026-12-08T00:00:00Z/)
test('F2 REFUSE before mutation: the authorization window closed during the final dry run (within the approval-age limit)', () => {
  const short = (f) => [entryFor(f, { expires_at: '2026-12-03T12:30:00Z' })]
  const fx = fixture({ entries: short })
  const { error, calls } = applyWithChange(fx, ({ after }) => ({ now: after(Date.parse('2026-12-03T12:31:00Z'), NOW) }))
  assert.match(error.message, /expired at 2026-12-03T12:30:00Z/)
  assert.equal(calls.beforeMutation, 0)
})
blocked('the approval evidence aged past the limit during the wait', ({ after }) => ({ now: after(NOW + 241 * 60_000, NOW) }), /older than 240 minutes/)
blocked('the approval was rejected while the workspace was built', ({ after }) => ({ approvals: after([...APPROVED, { ...APPROVED[0], state: 'rejected' }], APPROVED) }), /rejected/)
blocked('the approval environment was weakened while the workspace was built', ({ after }) => {
  const weak = { ...protectedEnvironment('production-migration-approval'), can_admins_bypass: true }
  const weakened = after(true, false)
  return { environment: (name) => (weakened() && name === 'production-migration-approval' ? weak : protectedEnvironment(name)) }
}, /must not allow administrators/)
blocked('production history was renamed while the workspace was built', ({ after }) => ({ remoteNow: after([REMOTE[0], { version: '002', name: 'renamed' }], REMOTE) }), /history differs from the history the authorization was reviewed against/)
blocked('an unknown production migration appeared while the workspace was built', ({ after }) => ({ remoteNow: after([...REMOTE, { version: '009', name: 'x' }], REMOTE) }), /production has migrations the candidate does not contain/)
blocked('the pending migration was applied by someone else while the workspace was built', ({ after }) => ({ remoteNow: after([...REMOTE, { version: '003', name: 'c' }], REMOTE) }), /omit authorized file\(s\): 003_c\.sql|differs from what the approver saw/)
blocked('a workspace file was substituted after the second dry run', () => ({ duringBuild: ({ dir }) => writeFileSync(join(dir, '003_c.sql'), 'drop table tenants;\n') }), /003_c\.sql differs from its authorized digest/)
blocked('an extra file was slipped into the workspace', () => ({ duringBuild: ({ dir }) => writeFileSync(join(dir, '004_d.sql'), SQL['004_d.sql']) }), /files the CLI is about to apply include unauthorized file\(s\): 004_d\.sql/)
blocked('the authorized file was removed from the workspace', () => ({ duringBuild: ({ dir }) => rmSync(join(dir, '003_c.sql')) }), /files the CLI is about to apply omit authorized file\(s\): 003_c\.sql/)
blocked('a workspace file was replaced by an empty file', () => ({ duringBuild: ({ dir }) => writeFileSync(join(dir, '003_c.sql'), '') }), /003_c\.sql is empty/)
blocked('a non-SQL entry appeared in the workspace', () => ({ duringBuild: ({ dir }) => writeFileSync(join(dir, 'notes.txt'), 'x') }), /unexpected entry: notes\.txt/)

blocked('the credential reaches another database identity at the last moment (review I-5)', ({ after }) => ({ identity: after({ system_identifier: '7000000000000000999', database: 'postgres' }, { system_identifier: '7000000000000000001', database: 'postgres' }) }), /immediately before the mutation, the credential reaches another database/)
test('F2 REFUSE: apply mode refuses a credential that reaches another database than the preflight verified (before any build)', () => {
  const fx = fixture()
  const p = preflight(fx)
  const run = deps(fx, { identity: { system_identifier: '7000000000000000999', database: 'postgres' } })
  refuses(() => COMMANDS.apply(applyEnv(fx, p), run.d), /reaches another database than the one the preflight verified/)
  assert.equal(run.calls.runApply.length, 0)
})

test('F2: the boundary always passes the hook, and the hook is the last statement before the push in the apply module', () => {
  const boundary = readFileSync('scripts/production-migration-boundary.mjs', 'utf8')
  assert.match(boundary, /beforeMutation: \(\{ workspace \}\) => finalPreMutationCheck\(\{ ctx, deps, env, p, candidate, workspace \}\)/)
  const check = boundary.slice(boundary.indexOf('function finalPreMutationCheck'), boundary.indexOf('export function apply('))
  for (const step of ['assertEvidenceAge(', 'protection(deps, APPROVAL_ENVIRONMENT, true)', 'assertRunApproved(', 'targetGuard(', 'evaluate(', 'authorize(', 'workspacePendingFiles(workspace']) assert.ok(check.includes(step), step)
  const applyModule = readFileSync('scripts/production-migration-apply-workspace.mjs', 'utf8')
  const body = applyModule.slice(applyModule.indexOf('export function runApply'), applyModule.indexOf('export function verifyApplied'))
  const hook = body.indexOf('options.beforeMutation({')
  const push = body.indexOf('const result = runCli(')
  assert.ok(hook > body.indexOf('const second = buildVerifiedApplyWorkspace') && hook < push, 'hook after the second dry run and before the push')
  assert.ok(body.slice(push, push + 120).includes("second.context, 'db push',"), 'the next CLI call is the real push')
  assert.equal(body.slice(hook, push).match(/runCli|runSupabase|evaluateLive|copyFileSync|writeFileSync/g), null, 'nothing runs between the hook and the push')
})

test('F2 REFUSE before mutation: the target guard is re-run inside the final check', () => {
  const fx = fixture()
  const p = preflight(fx)
  const e = applyEnv(fx, p)
  let calls = 0
  const run = deps(fx, { duringBuild: () => { e.PRODUCTION_EXPECTED_DATABASE_HOST = 'db.other.example'; calls += 1 } })
  refuses(() => COMMANDS.apply(e, run.d), /Refusing production action/)
  assert.equal(calls, 1)
  assert.equal(run.calls.beforeMutation, 0)
})

// ---- F4: read-only review evidence (never an authorization) ----------------------------------------------------------------

const reviewEnv = (fx, overrides = {}) => env(fx, overrides)

test('F4 POSITIVE: review evidence works with no authorization registry and records exactly what a reviewer needs', () => {
  const fx = fixture({ entries: null })
  const { d, calls } = deps(fx)
  COMMANDS['review-evidence'](reviewEnv(fx, { GITHUB_WORKFLOW_REF: 'henilllpatelll/PatelRep/.github/workflows/production-migration-evidence.yml@refs/heads/main' }), d)
  assert.deepEqual(calls.outputs, [{ verdict: 'review_evidence_only', pending_count: '1', history_fingerprint: historyFingerprint(REMOTE) }])
  assert.equal(calls.writes.length, 1)
  assert.equal(calls.writes[0].directory, REVIEW_EVIDENCE_ARTIFACT)
  assert.equal(calls.writes[0].file, REVIEW_EVIDENCE_FILE)
  const evidence = JSON.parse(calls.writes[0].text)
  assert.equal(evidence.authorizes, false)
  assert.equal(evidence.notice, REVIEW_EVIDENCE_NOTICE)
  assert.match(evidence.notice, /NOT an authorization/)
  assert.deepEqual(evidence.candidate, { commit: fx.C, tree: fx.repo.tree(fx.C), pr_number: 42 })
  assert.equal(evidence.control_plane_sha, fx.M)
  assert.deepEqual(evidence.pending_files, [{ filename: '003_c.sql', sha256: digest('003_c.sql') }])
  assert.equal(evidence.pending_fingerprint, filesFingerprint([{ filename: '003_c.sql', sha256: digest('003_c.sql') }]))
  assert.deepEqual(evidence.production, { status: 'PENDING', history_fingerprint: historyFingerprint(REMOTE), database_identity: IDENTITY })
  assert.equal(evidence.run.id, '1001')
  assert.match(calls.summary.join('\n'), /NOT an authorization/)
  // Optional PR number; a malformed one refuses.
  const noPr = deps(fx)
  COMMANDS['review-evidence'](reviewEnv(fx, { RELEASE_PR_NUMBER: '' }), noPr.d)
  assert.equal(JSON.parse(noPr.calls.writes[0].text).candidate.pr_number, null)
  refuses(() => COMMANDS['review-evidence'](reviewEnv(fx, { RELEASE_PR_NUMBER: '0x1' }), deps(fx).d), /PR number must be a positive integer/)
})

test('F4 REFUSE: review evidence never authorizes, and the same state still refuses at preflight, apply and gate', () => {
  const fx = fixture({ entries: null })
  const review = deps(fx)
  COMMANDS['review-evidence'](reviewEnv(fx), review.d)
  const evidence = JSON.parse(review.calls.writes[0].text)
  refuses(() => preflight(fx), /no reviewed authorization registry .* pending production migrations stay blocked/)
  // Even fed the evidence's own values as if they were preflight outputs, the apply finds no authorization.
  const forged = { state: 'pending', run_attempt: '1', control_plane_sha: fx.M, release_sha: fx.C, history_fingerprint: evidence.production.history_fingerprint,
    pending_fingerprint: evidence.pending_fingerprint, authorization_id: 'review-evidence', evaluated_at: '2026-12-03T12:00:00Z', schema_verification: 'apply', database_identity: evidence.production.database_identity }
  const apply = deps(fx)
  refuses(() => COMMANDS.apply(applyEnv(fx, forged), apply.d), /no reviewed authorization registry/)
  assert.equal(apply.calls.runApply.length, 0)
  refuses(() => COMMANDS.gate(env(fx, gateEnv({ ...forged, pending: 'true' }, { result: 'skipped' })), deps(fx).d), /not CLEAN/)
  // No boundary command reads the review evidence back.
  const boundary = readFileSync('scripts/production-migration-boundary.mjs', 'utf8')
  assert.equal(boundary.split('REVIEW_EVIDENCE_ARTIFACT').length - 1, 2, 'declared once, written once')
  assert.equal(boundary.split('REVIEW_EVIDENCE_FILE').length - 1, 2, 'declared once, written once')
  for (const name of ['export function preflight', 'function finalPreMutationCheck', 'export function apply(', 'export function schemaRecord', 'export function gate']) {
    const start = boundary.indexOf(name)
    const body = boundary.slice(start, boundary.indexOf('\nexport ', start + 10))
    assert.doesNotMatch(body, /REVIEW_EVIDENCE|review-evidence|reviewEvidence/, `${name} never consults review evidence`)
  }
})

test('F4 REFUSE: review evidence needs trusted main, the evidence environment, the target guard and the least-privilege role', () => {
  const fx = fixture({ entries: null })
  refuses(() => COMMANDS['review-evidence'](reviewEnv(fx, { GITHUB_REF: 'refs/heads/feature' }), deps(fx).d), /only from refs\/heads\/main/)
  refuses(() => COMMANDS['review-evidence'](reviewEnv(fx, { PRODUCTION_EXPECTED_DATABASE_HOST: 'db.other.example' }), deps(fx).d), /Refusing production action/)
  refuses(() => COMMANDS['review-evidence'](reviewEnv(fx), deps(fx, { role: withRole({ no_table_write: false }) }).d), /no_table_write/)
  refuses(() => COMMANDS['review-evidence'](reviewEnv(fx), deps(fx, { environment: (name) => ({ ...protectedEnvironment(name), can_admins_bypass: true }) }).d), /production-migration-evidence must not allow administrators/)
  refuses(() => COMMANDS['review-evidence'](reviewEnv(fx, { TARGET_SHA: 'e'.repeat(40) }), deps(fx).d), /not a commit in the trusted clone/)
  refuses(() => COMMANDS['review-evidence'](reviewEnv(fx), deps(fx, { remote: [...REMOTE, { version: '009', name: 'x' }] }).d), /production has migrations the candidate does not contain/)
})
