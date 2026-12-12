// Phase 0.2 Phase E (PR-A): production migration authorization and boundary. Synthetic fixtures only (shared with the v5 suites in
// production-migration-boundary-fixtures.mjs): real temporary git repositories (candidate commits as data), the real drift evaluator
// on synthetic history, and fake GitHub / psql / CLI. Nothing here connects to a database, GitHub or the network.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import {
  APPROVAL_ENVIRONMENT, assertEnvironmentProtection, assertMigrationBlob, assertRunApproved, filesFingerprint, historyFingerprint, sha256Hex,
} from './production-migration-authorization.mjs'
import { COMMANDS, EVIDENCE_ROLE_QUERY, assertEvidenceRole, createGit, readCandidateMigrations } from './production-migration-boundary.mjs'
import {
  AFTER_C, APPROVED, BASE, IDENTITY, LIVE, NOW, REMOTE, REQUIRED_KEYS, ROLE_OK, SQL, WITH_C, applyEnv, approvalJob, deps, digest, entryFor, env, fixture,
  gateEnv, migrations, preflight, protectedEnvironment, recordIo, refuses, registry, repository, withRole,
} from './production-migration-boundary-fixtures.mjs'

// ---- positive controls -----------------------------------------------------------------------------------------------------

test('POSITIVE: an exact reviewed authorization passes the preflight with pinned, ordered evidence', () => {
  const fx = fixture()
  const p = preflight(fx)
  assert.equal(p.pending, 'true')
  assert.equal(p.state, 'pending')
  assert.equal(p.authorization_id, 'prod-003-r1')
  assert.equal(p.pending_files, '003_c.sql')
  assert.equal(p.history_fingerprint, historyFingerprint(REMOTE))
  assert.equal(p.pending_fingerprint, filesFingerprint([{ filename: '003_c.sql', sha256: digest('003_c.sql') }]))
  assert.equal(p.control_plane_sha, fx.M)
  assert.equal(p.release_sha, fx.C)
  assert.equal(p.release_tree_sha, fx.repo.tree(fx.C))
  assert.equal(p.run_attempt, '1')
  // The approver sees exactly what will be applied: files, raw digests, authorization, history and the approval deadline.
  const { d, calls } = deps(fx)
  COMMANDS.preflight(env(fx), d)
  const summary = calls.summary.join('\n')
  for (const part of ['prod-003-r1', '`003_c.sql`', digest('003_c.sql'), historyFingerprint(REMOTE), fx.C, 'before 2026-12-03T15:45:00.000Z']) assert.ok(summary.includes(part), part)
})

test('POSITIVE: the approved apply re-proves everything and applies exactly the authorized allowance', () => {
  const fx = fixture()
  const p = preflight(fx)
  const { d, calls } = deps(fx)
  COMMANDS.apply(applyEnv(fx, p), d)
  assert.equal(calls.runApply.length, 1)
  assert.deepEqual(calls.runApply[0].allowance, { id: 'prod-003-r1', files: [{ filename: '003_c.sql', sha256: digest('003_c.sql') }] })
  assert.equal(calls.runApply[0].expectedHistoryFingerprint, historyFingerprint(REMOTE))
  assert.equal(calls.verifyApplied, 1)
  assert.equal(calls.beforeMutation, 1, 'the final pre-mutation verification ran before the push')
  const out = calls.outputs[0]
  assert.equal(out.state, 'applied_verified')
  assert.equal(out.applied_fingerprint, p.pending_fingerprint)
  assert.equal(out.post_history_fingerprint, historyFingerprint(AFTER_C))
  assert.equal(out.approvers, 'owner')
})

test('POSITIVE: nothing pending needs no authorization; with a current durable schema verification the gate verifies it fresh (none_pending_verified)', () => {
  const fx = fixture({ entries: null })
  const records = recordIo(fx)
  const p = preflight(fx, { deps: { remote: AFTER_C, records } })
  assert.equal(p.state, 'none_pending')
  assert.equal(p.pending_fingerprint, '')
  assert.equal(p.schema_verification, 'verified')
  assert.equal(p.database_identity, IDENTITY)
  const { d, calls } = deps(fx, { remote: AFTER_C, records })
  COMMANDS.gate(env(fx, gateEnv(p, { result: 'skipped' })), d)
  assert.equal(calls.outputs[0].state, 'none_pending_verified')
  assert.equal(calls.outputs[0].schema_source, 'durable_record')
})

test('POSITIVE: release sequencing preflight -> approved apply -> read-only contracts -> record -> gate yields applied_verified', () => {
  const fx = fixture()
  const p = preflight(fx)
  assert.equal(p.schema_verification, 'apply')
  const job = approvalJob(fx, p)
  assert.equal(job.outputs.schema_state, 'verified')
  assert.equal(job.calls.writes.length, 1, 'exactly one durable record is written for upload')
  const gate = deps(fx, { remote: AFTER_C })
  COMMANDS.gate(env(fx, gateEnv(p, { result: 'success', ...job.outputs })), gate.d)
  assert.equal(gate.calls.outputs[0].state, 'applied_verified')
  assert.equal(gate.calls.outputs[0].schema_source, 'this_run')
})

test('POSITIVE: non-mutating evidence collection verifies the least-privilege role; a compatible rollback is CLEAN', () => {
  const fx = fixture()
  const { d, calls } = deps(fx)
  COMMANDS['evidence-role-check'](env(fx), d)
  assert.match(calls.logs.join('\n'), /least-privilege read-only role/)
  assert.deepEqual(calls.outputs, [{ verdict: 'verified', database_identity: IDENTITY }], 'the role check also proves the identity is readable (review A-4)')
  const rollback = deps(fx, { remote: AFTER_C })
  COMMANDS['rollback-compatibility'](env(fx), rollback.d)
  assert.deepEqual(rollback.calls.outputs, [{ verdict: 'clean', target_sha: fx.C }])
  assert.equal(calls.runApply.length + rollback.calls.runApply.length, 0)
})

// ---- mandatory refusals --------------------------------------------------------------------------------------------------

test('REFUSE: missing production migration authorization (no registry on trusted main, or an empty one)', () => {
  refuses(() => preflight(fixture({ entries: null })), /no reviewed authorization registry .* pending production migrations stay blocked/)
  refuses(() => preflight(fixture({ entries: () => [] })), /no reviewed authorization names release/)
})

test('REFUSE: incorrect candidate SHA and authorization for another release', () => {
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, { release_sha: f.A })] })), /no reviewed authorization names release/)
  const fx = fixture()
  const sideline = fx.repo.commit({ ...BASE, ...WITH_C, 'apps/x.txt': 'other' }, fx.A)
  refuses(() => preflight(fx, { env: { TARGET_SHA: sideline } }), /not an ancestor of the trusted control plane/)
  refuses(() => preflight(fx, { env: { TARGET_SHA: 'abc' } }), /full commit SHAs/)
})

test('REFUSE: wrong tree, PR or repository bound in the authorization', () => {
  for (const [patch, pattern] of [
    [{ release_tree_sha: '1'.repeat(40) }, /candidate tree is not the authorized tree/],
    [{ pr_number: 41 }, /release PR #42 is not the authorized PR #41/],
    [{ repository: 'someone/else' }, /names another repository/],
  ]) refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, patch)] })), pattern)
})

test('REFUSE: incorrect trusted control-plane SHA (tooling changed after review, unrelated commit, wrong checkout, non-main ref, main advanced)', () => {
  refuses(() => preflight(fixture({ between: { 'scripts/tool.mjs': 'export const v = 2\n' } })), /changed outside the authorization records .*scripts\/tool\.mjs/)
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, { control_plane_sha: 'e'.repeat(40) })] })), /does not descend from the authorized control-plane commit/)
  const fx = fixture()
  refuses(() => preflight(fx, { env: { GITHUB_SHA: fx.C } }), /trusted checkout is not the run's own commit/)
  refuses(() => preflight(fx, { env: { GITHUB_REF: 'refs/heads/claude/recovery-123' } }), /only from refs\/heads\/main/)
  refuses(() => preflight(fx, { deps: { mainTip: fx.C } }), /main advanced since this run started/)
  // The authorization records themselves may change after the reviewed control-plane commit; nothing else.
  assert.equal(preflight(fixture({ between: { 'docs/production-reviews/note.md': '# more\n' } })).authorization_id, 'prod-003-r1')
})

test('REFUSE: changed migration contents, additional, omitted and reordered migrations', () => {
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, { files: [{ filename: '003_c.sql', sha256: 'a'.repeat(64) }] })] })), /003_c\.sql differs from its authorized digest/)
  const four = { ...BASE, ...migrations('001_a.sql', '002_b.sql', '003_c.sql', '004_d.sql') }
  refuses(() => preflight(fixture({ candidateFiles: four, extraM: migrations('004_d.sql') })), /unauthorized file\(s\): 004_d\.sql/)
  const both = [{ filename: '003_c.sql', sha256: digest('003_c.sql') }, { filename: '004_d.sql', sha256: digest('004_d.sql') }]
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, { files: both })] })), /omit authorized file\(s\): 004_d\.sql/)
  // A reordered record is malformed by construction: files must be the strictly ascending pending order.
  refuses(() => preflight(fixture({ candidateFiles: four, extraM: migrations('004_d.sql'), entries: (f) => [entryFor(f, { files: [...both].reverse() })] })), /strictly ascending pending order/)
})

test('REFUSE: expired, not-yet-valid, revoked and ambiguous (unrevoked replacement) authorizations', () => {
  refuses(() => preflight(fixture(), { deps: { now: Date.parse('2026-12-08T00:00:00Z') } }), /expired at 2026-12-08T00:00:00Z/)
  refuses(() => preflight(fixture(), { deps: { now: Date.parse('2026-12-02T23:59:59Z') } }), /not valid yet/)
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, { revoked_at: '2026-12-03T06:00:00Z' })] })), /every authorization for release .* is revoked/)
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f), entryFor(f, { id: 'prod-003-r2' })] })), /more than one live authorization/)
  const replaced = fixture({ entries: (f) => [entryFor(f, { revoked_at: '2026-12-03T06:00:00Z' }), entryFor(f, { id: 'prod-003-r2' })] })
  assert.equal(preflight(replaced).authorization_id, 'prod-003-r2', 'a revoked entry plus its replacement is accepted')
})

test('REFUSE: changed production migration history (preflight and apply)', () => {
  const fx = fixture()
  refuses(() => preflight(fx, { deps: { remote: [REMOTE[0], { version: '002', name: 'renamed' }] } }), /history differs from the history the authorization was reviewed against/)
  const p = preflight(fx)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { remote: [REMOTE[0], { version: '002', name: 'renamed' }] }).d), /history differs/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { remote: [{ version: '000', name: 'z' }, ...REMOTE] }).d), /production has migrations the candidate does not contain/)
})

test('REFUSE: candidate-controlled executable content, links, nested paths and substituted copies', () => {
  const bad = (entry, pattern) => {
    const repo = repository()
    const A = repo.commit({ ...BASE, ...LIVE })
    const C = repo.commit({ ...BASE, ...LIVE, ...entry }, A)
    const M = repo.commit({ ...BASE, ...LIVE }, C)
    repo.checkout(M)
    refuses(() => readCandidateMigrations(createGit(repo.dir), { candidateSha: C, trustedSha: M }), pattern)
  }
  bad({ 'supabase/migrations/003_c.sql': { mode: '100755', content: SQL['003_c.sql'] } }, /not a regular non-executable file \(mode 100755\)/)
  bad({ 'supabase/migrations/003_c.sql': { mode: '120000', content: '../../scripts/tool.mjs' } }, /not a regular non-executable file \(mode 120000\)/)
  bad({ 'supabase/migrations/nested/003_c.sql': SQL['003_c.sql'] }, /not a migration file directly under supabase\/migrations/)
  bad({ 'supabase/migrations/run.sh': 'echo hi\n' }, /not a migration file directly under supabase\/migrations/)
  bad({ 'supabase/migrations/003_c.sql': SQL['003_c.sql'] }, /not byte-identical to trusted main's copy/)
  const repo = repository()
  const A = repo.commit({ ...BASE })
  const C = repo.commit({ 'supabase/config.toml': 'x', 'supabase/migrations': { mode: '120000', content: '/etc' } }, A)
  const M = repo.commit({ ...BASE, ...LIVE }, C)
  repo.checkout(M)
  refuses(() => readCandidateMigrations(createGit(repo.dir), { candidateSha: C, trustedSha: M }), /is not a plain directory/)
})

test('REFUSE: candidate-controlled configuration or import substitution never reaches the privileged path', () => {
  // An older release candidate rewrote the boundary, the evaluator, the config, its own registry copy and npm configuration;
  // reviewed main later restored them (the authorization's control-plane commit). Only the candidate's migration files are read
  // (as blobs, byte-identical to main's); registries, config and code come from trusted main.
  const evil = { ...BASE, ...WITH_C, 'scripts/production-migration-boundary.mjs': 'process.exit(0)\n', 'scripts/check-db-drift.mjs': 'export const x = 1\n',
    'supabase/config.toml': 'db_url = "postgres://evil"\n', 'supabase/production-reviewed-migrations.json': registry([{ id: 'self' }]), '.npmrc': 'registry=https://evil.example\n' }
  const fx = fixture({ candidateFiles: evil, between: { 'scripts/tool.mjs': BASE['scripts/tool.mjs'] }, entries: (f) => [entryFor(f, { control_plane_sha: f.mid })] })
  assert.equal(preflight(fx).authorization_id, 'prod-003-r1', 'the candidate\'s own registry copy authorizes nothing')
  const read = readCandidateMigrations(createGit(fx.repo.dir), { candidateSha: fx.C, trustedSha: fx.M })
  assert.deepEqual(read.files.map((file) => file.filename), ['001_a.sql', '002_b.sql', '003_c.sql'])
  const self = fixture({ candidateFiles: { ...BASE, ...WITH_C, 'supabase/production-reviewed-migrations.json': registry([]) }, entries: null })
  refuses(() => preflight(self), /no reviewed authorization registry/)
})

test('the real repository tree reads cleanly and every migration meets the digest contract (255 is committed with CRLF)', () => {
  const git = createGit(process.cwd())
  const head = git(['rev-parse', 'HEAD']).trim()
  const read = readCandidateMigrations(git, { candidateSha: head, trustedSha: head })
  assert.ok(read.files.length >= 190, `read ${read.files.length} migration files`)
  // 236-262 are still pending in production (design record: production history head 235), so each must be authorizable.
  for (const file of read.files) assert.equal(assertMigrationBlob(file.filename, file.bytes), file.sha256, file.filename)
  const crlf = read.files.find((file) => file.filename === '255_agent_worker_database_identity.sql')
  assert.ok(crlf && crlf.bytes.includes(0x0d), '255 carries CR bytes')
  assert.notEqual(crlf.sha256, sha256Hex(Buffer.from(crlf.bytes.toString('utf8').replace(/\r\n/g, '\n'))), 'raw-blob digest, never the LF-normalized one')
})

test('POSITIVE/REFUSE: CRLF files never block a release; a CRLF pending file is bound by its raw bytes only', () => {
  const crlfHistory = { ...BASE, ...WITH_C, 'supabase/migrations/002_b.sql': 'create table b (id int);\r\n' }
  const repo = repository()
  const A = repo.commit({ ...BASE, ...LIVE, 'supabase/migrations/002_b.sql': crlfHistory['supabase/migrations/002_b.sql'] })
  const C = repo.commit(crlfHistory, A)
  const fx = { repo, A, C }
  fx.M = repo.commit({ ...crlfHistory, 'supabase/production-reviewed-migrations.json': registry([entryFor(fx)]), 'docs/production-reviews/prod-003-r1.md': '# r\n' }, C)
  repo.checkout(fx.M)
  assert.equal(preflight(fx).authorization_id, 'prod-003-r1')
  const pendingCrlf = { ...BASE, ...LIVE, 'supabase/migrations/003_c.sql': 'create table c (id int);\r\n' }
  const raw = sha256Hex(Buffer.from(pendingCrlf['supabase/migrations/003_c.sql']))
  const ok = fixture({ candidateFiles: pendingCrlf, extraM: { 'supabase/migrations/003_c.sql': pendingCrlf['supabase/migrations/003_c.sql'] }, entries: (f) => [entryFor(f, { files: [{ filename: '003_c.sql', sha256: raw }] })] })
  assert.equal(preflight(ok).pending_files, '003_c.sql')
  const normalized = fixture({ candidateFiles: pendingCrlf, extraM: { 'supabase/migrations/003_c.sql': pendingCrlf['supabase/migrations/003_c.sql'] }, entries: (f) => [entryFor(f, { files: [{ filename: '003_c.sql', sha256: digest('003_c.sql') }] })] })
  refuses(() => preflight(normalized), /003_c\.sql differs from its authorized digest/)
  // The rest of the contract still applies to every pending file at the boundary (mutation-proof): a BOM is refused.
  const bom = { ...BASE, ...LIVE, 'supabase/migrations/003_c.sql': '﻿create table c (id int);\n' }
  const withBom = fixture({ candidateFiles: bom, extraM: { 'supabase/migrations/003_c.sql': bom['supabase/migrations/003_c.sql'] }, entries: (f) => [entryFor(f, { files: [{ filename: '003_c.sql', sha256: sha256Hex(Buffer.from(bom['supabase/migrations/003_c.sql'])) }] })] })
  refuses(() => preflight(withBom), /003_c\.sql starts with a byte-order mark/)
})

test('REFUSE: the target guard, the role check and the trusted checkout protect every command', () => {
  const fx = fixture()
  const p = preflight(fx)
  const wrongHost = { PRODUCTION_EXPECTED_DATABASE_HOST: 'db.other.example' }
  refuses(() => preflight(fx, { env: wrongHost }), /Refusing production action/)
  refuses(() => COMMANDS.gate(env(fx, wrongHost), deps(fx).d), /Refusing production action/)
  refuses(() => COMMANDS['rollback-compatibility'](env(fx, wrongHost), deps(fx, { remote: AFTER_C }).d), /Refusing production action/)
  const guarded = deps(fx)
  refuses(() => COMMANDS.apply(applyEnv(fx, p, wrongHost), guarded.d), /Refusing production action/)
  assert.equal(guarded.calls.runApply.length, 0)
  const badRole = { role: withRole({ no_table_write: false }) }
  refuses(() => preflight(fx, { deps: badRole }), /no_table_write/)
  refuses(() => COMMANDS['rollback-compatibility'](env(fx), deps(fx, { ...badRole, remote: AFTER_C }).d), /no_table_write/)
  refuses(() => preflight(fx, { env: { RELEASE_PR_NUMBER: '' } }), /release PR number is unavailable/)
  execFileSync('git', ['-C', fx.repo.dir, 'config', 'core.autocrlf', 'false'])
  writeFileSync(join(fx.repo.dir, 'scripts', 'tool.mjs'), 'export const v = 666\n')
  refuses(() => preflight(fx), /trusted checkout is modified/)
})

test('REFUSE: apply re-checks the approval environment and refuses a run that is not CLEAN or not fully recorded afterwards', () => {
  const fx = fixture()
  const p = preflight(fx)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { environment: (name) => ({ ...protectedEnvironment(name), can_admins_bypass: true }) }).d), /production-migration-approval must not allow administrators/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { branchPolicies: [{ name: 'main', type: 'branch' }, { name: '*', type: 'branch' }] }).d), /exactly the branch main/)
  const unrecorded = deps(fx, { runApply: (options) => ({ applied: options.allowance.files.map((file) => file.filename) }) })
  refuses(() => COMMANDS.apply(applyEnv(fx, p), unrecorded.d), /not CLEAN after the apply/)
  assert.deepEqual(unrecorded.calls.outputs, [])
})

test('REFUSE: unresolved production rows, unverified attestations and incomplete duplicate coverage', () => {
  const fx = fixture()
  for (const [patch, pattern] of [
    [(live) => ({ ...live, evaluation: { ...live.evaluation, unresolvedRemoteRows: [{ version: '20260101000000', name: 'x' }] } }), /1 unresolved production migration row/],
    [(live) => ({ ...live, knownHistory: { rows: [{ remoteId: '20260517181733' }] } }), /attestations are not all verified/],
    [(live) => ({ ...live, evaluation: { ...live.evaluation, duplicateCoverage: { incompleteGroups: [{ version: '042' }], groups: [] } } }), /duplicate migration coverage is incomplete/],
  ]) {
    refuses(() => preflight(fx, { deps: { live: patch } }), pattern)
    refuses(() => COMMANDS['rollback-compatibility'](env(fx), deps(fx, { remote: AFTER_C, live: patch }).d), pattern)
  }
})

test('REFUSE: a post-dated authorization, and an approval environment nobody but the dispatcher could approve', () => {
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, { approved_at: '2026-12-03T08:00:00Z' })] })), /dated after the main commit that introduced it/)
  refuses(() => preflight(fixture({ entries: (f) => [entryFor(f, { approved_at: '2026-12-02T23:00:00Z' })] })), /predates its reviewed control-plane commit/)
  // Team reviewers count as possible approvers for the deadlock check, but never as the only proof of a named reviewer.
  const withTeam = (name) => ({ ...protectedEnvironment(name), protection_rules: name === APPROVAL_ENVIRONMENT ? [{ type: 'required_reviewers', prevent_self_review: true, reviewers: ['owner', 'team:ops'] }] : [] })
  assert.equal(preflight(fixture(), { env: { GITHUB_TRIGGERING_ACTOR: 'owner' }, deps: { environment: withTeam } }).state, 'pending')
  const teamOnly = (name) => ({ ...protectedEnvironment(name), protection_rules: name === APPROVAL_ENVIRONMENT ? [{ type: 'required_reviewers', reviewers: ['team:ops'] }] : [] })
  refuses(() => preflight(fixture(), { deps: { environment: teamOnly } }), /must require at least one named reviewer/)
  const selfOnly = (name) => ({ ...protectedEnvironment(name), protection_rules: name === APPROVAL_ENVIRONMENT ? [{ type: 'required_reviewers', prevent_self_review: true, reviewers: ['owner'] }] : [] })
  refuses(() => preflight(fixture(), { env: { GITHUB_TRIGGERING_ACTOR: 'owner' }, deps: { environment: selfOnly } }), /prevents self-review and its only reviewer dispatched this run/)
  const twoReviewers = (name) => ({ ...selfOnly(name), protection_rules: name === APPROVAL_ENVIRONMENT ? [{ type: 'required_reviewers', prevent_self_review: true, reviewers: ['owner', 'second'] }] : [] })
  assert.equal(preflight(fixture(), { env: { GITHUB_TRIGGERING_ACTOR: 'owner' }, deps: { environment: twoReviewers } }).state, 'pending')
})

test('REFUSE: automated requests never apply migrations; unapproved or rejected execution is refused', () => {
  refuses(() => preflight(fixture(), { env: { AUTOMATED: 'true' } }), /automated recovery releases never apply production migrations/)
  const fx = fixture()
  const p = preflight(fx)
  refuses(() => COMMANDS.apply(applyEnv(fx, p, { AUTOMATED: 'true' }), deps(fx).d), /never apply production migrations/)
  for (const approvals of [[], [{ ...APPROVED[0], user: { login: 'mallory' } }], [{ ...APPROVED[0], environments: [{ name: 'production' }] }], [{ ...APPROVED[0], state: 'pending' }]]) {
    refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { approvals }).d), /no approval of production-migration-approval by a configured required reviewer/)
  }
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { approvals: [...APPROVED, { ...APPROVED[0], state: 'rejected' }] }).d), /rejected/)
  const calls = deps(fx, { approvals: [] })
  refuses(() => COMMANDS.apply(applyEnv(fx, p), calls.d), /no approval/)
  assert.equal(calls.calls.runApply.length, 0)
})

test('REFUSE: an approval or evidence environment that does not really gate (bypass, branch policy, reviewers)', () => {
  const base = protectedEnvironment(APPROVAL_ENVIRONMENT)
  const main = [{ name: 'main', type: 'branch' }]
  const check = (environment, policies) => assertEnvironmentProtection(environment, policies, { name: APPROVAL_ENVIRONMENT, requireReviewers: true })
  check(base, main)
  refuses(() => check({ ...base, can_admins_bypass: true }, main), /administrators/)
  refuses(() => check({ ...base, can_admins_bypass: null }, main), /administrators/)
  refuses(() => check({ ...base, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }, []), /custom deployment branch policy/)
  refuses(() => check({ ...base, deployment_branch_policy: null }, []), /custom deployment branch policy/)
  refuses(() => check(base, [...main, { name: 'claude/recovery-*', type: 'branch' }]), /exactly the branch main/)
  refuses(() => check(base, [{ name: 'v*', type: 'tag' }]), /exactly the branch main/)
  refuses(() => check(base, [{ name: 'main', type: 'tag' }]), /exactly the branch main/)
  refuses(() => check(base, [{ name: 'main' }]), /exactly the branch main/)
  refuses(() => check({ ...base, protection_rules: [] }, main), /at least one named reviewer/)
  refuses(() => check({ ...base, protection_rules: [{ type: 'required_reviewers', reviewers: [''] }] }, main), /at least one named reviewer/)
  refuses(() => check({ ...base, name: 'production' }, main), /does not exist/)
  assert.deepEqual(assertRunApproved(APPROVED, base), ['owner'])
  const fx = fixture()
  refuses(() => preflight(fx, { deps: { environment: (name) => ({ ...protectedEnvironment(name), can_admins_bypass: true }) } }), /production-migration-evidence must not allow administrators/)
  refuses(() => preflight(fx, { deps: { environment: (name) => (name === APPROVAL_ENVIRONMENT ? { ...protectedEnvironment(name), protection_rules: [] } : protectedEnvironment(name)) } }), /production-migration-approval must require at least one named reviewer/)
})

test('REFUSE: stale approval after an extended wait, and obsolete evidence on a re-run', () => {
  const fx = fixture()
  const p = preflight(fx)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { now: NOW + 241 * 60_000 }).d), /older than 240 minutes/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p, { GITHUB_RUN_ATTEMPT: '2' }), deps(fx).d), /only in the first attempt/)
  for (const patch of [{ run_attempt: '2' }, { control_plane_sha: fx.C }, { release_sha: fx.A }, { history_fingerprint: '' }, { state: 'none_pending' }]) {
    refuses(() => COMMANDS.apply(applyEnv(fx, { ...p, ...patch }), deps(fx).d), /missing, malformed or from another run/)
  }
  refuses(() => COMMANDS.apply(applyEnv(fx, { ...p, evaluated_at: '2026-12-03T13:00:00Z' }), deps(fx).d), /timestamped in the future/)
  refuses(() => COMMANDS.apply(applyEnv(fx, { ...p, evaluated_at: 'yesterday' }), deps(fx).d), /ISO-8601/)
  refuses(() => COMMANDS.apply(applyEnv(fx, { ...p, pending_fingerprint: 'd'.repeat(64) }), deps(fx).d), /differs from what the preflight showed the approver/)
  refuses(() => COMMANDS.apply(applyEnv(fx, { ...p, authorization_id: 'prod-003-r0' }), deps(fx).d), /differs from what the preflight showed the approver/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { remote: AFTER_C }).d), /nothing is pending any more/)
})

test('REFUSE: cancelled, partially failed or unverified apply never records applied_verified', () => {
  const fx = fixture()
  const p = preflight(fx)
  for (const [overrides, pattern] of [
    [{ runApply: () => { throw new Error('CLI push failed with status 1.') } }, /push failed/],
    [{ verifyApplied: () => { throw new Error('Post-apply production drift status is PENDING, not CLEAN.') } }, /not CLEAN/],
    [{ runApply: () => ({ applied: [] }) }, /applied a different ordered set/],
  ]) {
    const run = deps(fx, overrides)
    refuses(() => COMMANDS.apply(applyEnv(fx, p), run.d), pattern)
    assert.deepEqual(run.calls.outputs, [], 'no applied_verified evidence is written')
  }
})

test('REFUSE: a rollback target can never introduce a database mutation', () => {
  const fx = fixture()
  const { d, calls } = deps(fx)
  refuses(() => COMMANDS['rollback-compatibility'](env(fx), d), /needs migration\(s\) production never applied \(003_c\.sql\); a rollback never applies migrations/)
  refuses(() => COMMANDS['rollback-compatibility'](env(fx), deps(fx, { remote: [...AFTER_C, { version: '009', name: 'newer' }] }).d), /production has migrations the candidate does not contain \(9\)/)
  refuses(() => COMMANDS['rollback-compatibility'](env(fx, { GITHUB_REF: 'refs/tags/v1.0.0' }), d), /only from refs\/heads\/main/)
  assert.equal(calls.runApply.length, 0)
})

test('REFUSE: the evidence credential must be the least-privilege read-only role', () => {
  const fx = fixture()
  for (const key of REQUIRED_KEYS) {
    refuses(() => COMMANDS['evidence-role-check'](env(fx), deps(fx, { role: withRole({ [key]: false }) }).d), new RegExp(`not the least-privilege read-only role \\(${key}\\)`))
    refuses(() => COMMANDS.gate(env(fx), deps(fx, { role: withRole({ [key]: false }) }).d), new RegExp(key))
  }
  refuses(() => assertEvidenceRole({ ...ROLE_OK, extra: true }), /unexpected shape/)
  refuses(() => assertEvidenceRole({ ...ROLE_OK, required: { ...ROLE_OK.required, extra: true } }), /unexpected shape/)
  refuses(() => COMMANDS['evidence-role-check'](env(fx, { PRODUCTION_EXPECTED_DATABASE_HOST: 'other.example' }), deps(fx).d), /Refusing production action/)
  refuses(() => COMMANDS['evidence-role-check'](env(fx, { PRODUCTION_SUPABASE_DB_URL: '' }), deps(fx).d), /credential for this job is missing/)
  for (const fragment of ['rolbypassrls', 'default_transaction_read_only', "has_table_privilege(c.oid, 'INSERT')", "has_any_column_privilege(c.oid, 'UPDATE')", "has_function_privilege(p.oid, 'EXECUTE')", "has_any_column_privilege(c.oid, 'SELECT')", 'pg_auth_members']) assert.ok(EVIDENCE_ROLE_QUERY.includes(fragment), fragment)
  // Effective privileges (PUBLIC and default ACLs included) everywhere a has_*_privilege function exists; explicit ACLs only for large
  // objects and server parameters, which have none (v5 F5).
  assert.doesNotMatch(EVIDENCE_ROLE_QUERY.split("'no_large_object_grants'")[0] + EVIDENCE_ROLE_QUERY.split("'no_foreign_data_usage'")[1], /aclexplode/, 'effective privileges, not explicit grants only')
  assert.match(EVIDENCE_ROLE_QUERY, /^select json_build_object\(/)
  assert.doesNotMatch(EVIDENCE_ROLE_QUERY, /;|\b(insert\s+into|update\s+\w+\s+set|delete\s+from|create\s|alter\s|drop\s|grant\s|revoke\s)/i)
})

test('materialized candidate files live outside the checkout, in a fresh directory under the runner temp', () => {
  const fx = fixture()
  const e = env(fx)
  COMMANDS.preflight(e, deps(fx).d)
  const made = readdirSync(e.RUNNER_TEMP)
  assert.equal(made.length, 1)
  assert.match(made[0], /^production-candidate-migrations-/)
  assert.deepEqual(readdirSync(join(e.RUNNER_TEMP, made[0])).sort(), ['001_a.sql', '002_b.sql', '003_c.sql'])
  assert.equal(fx.repo.g(['status', '--porcelain']), '', 'the trusted checkout is untouched')
})
