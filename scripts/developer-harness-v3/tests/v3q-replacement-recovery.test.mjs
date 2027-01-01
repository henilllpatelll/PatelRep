// Gamma closeout §3 (owner decision 2026-12-16) — REPLACEMENT-WORKER RECOVERY in the LIVE-MODE control path (tests/support/live-recovery-world.mjs: the live engine over the composed assembly; the REAL supervisor
// handlers behind the REAL account service, IPC and the worker account's generation fence; a disposable worker whose fresh overlay DISCARDS the old one). In-place verification stays first; only a worktree that is
// GONE is restored, and only from the checkpoint's own artifacts: the safe snapshot and the unpublished guest commits, both bound into the checkpoint digest BEFORE the old overlay was discarded. Covered: nonempty
// snapshots and unpublished commits, interrupted restoration, corrupt and missing artifacts, unauthorized content and destinations, a changed worker identity, stale generations, repeated recovery and replay, and a
// preservation that cannot be verified (the worker is kept intact). Hermetic; this is NOT live acceptance and closes no gate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { runSessionStage } from '../orchestrator/session-runner.mjs'
import { reportIncident, superviseIncident } from '../orchestrator/recovery-supervisor.mjs'
import { commitsRef, snapshotDigestOf } from '../orchestrator/snapshot.mjs'
import { buildRestorePackage, bundleFacts, commitsBundleProblem } from '../orchestrator/live/restore-artifact.mjs'
import { checkBundleBytes } from '../runtime/artifact-transfer.mjs'
import { SPEC, implementingTask, liveWorld, supported } from './support/live-recovery-world.mjs'

const sha = (b) => createHash('sha256').update(b).digest('hex')
const write = (wt, rel, text) => { mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true }); writeFileSync(path.join(wt, rel), text) }
const kinds = (h, id) => h.ledger.recoveryHistory(id).map((r) => r.kind)
const ctx = () => ({ signal: new AbortController().signal, generation: Number.MAX_SAFE_INTEGER })
const SCOPE = Object.freeze({ allowed_paths: ['apps/mobile/**'], denied_paths: [] })
async function ticks(e, n, until = () => false) { for (let i = 0; i < n; i += 1) { const r = await e.tick(); if (until(r)) return r } return null }

/** one real unit, then the session leaves an UNPUBLISHED commit (no candidate derived) and nonempty uncommitted work (new, STAGED-only, credential-shaped, out of scope); its stop is proven and the slot released */
async function sessionWithWork(W, C, id, { tag = 'a', commit = true } = {}) {
  const { h, f } = W; const e = C.engine
  const acq = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); assert.ok(acq.ok, acq.code)
  const task = h.ledger.getTask(id); assert.equal((await e.adapters.worker.ensure(task)).ok, true); assert.equal((await e.adapters.git.prepareWorktree(task, {})).ok, true)
  h.ledger.markExecutionRunning(acq.lease.execution_id)
  assert.equal((await e.adapters.session.runUnit({ task, lease: acq.lease, route: SPEC.route, prompt: 'work LIMIT', resume: false, readonly: false, limits: { maxTurns: 20, timeoutMs: 60_000 }, stage: 'implementing' })).status, 'unit_limit')
  const wt = f.worktree(id)
  if (commit) { write(wt, `apps/mobile/committed-${tag}.txt`, `committed by the session (${tag})\n`); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', `session commit ${tag}`]) } // G1: commit:false = uncommitted work only (the worker head stays the base)
  const head = f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim()
  write(wt, 'apps/mobile/feature.txt', `uncommitted feature ${tag}\n`); write(wt, 'apps/mobile/staged.txt', `staged only ${tag}\n`); f.git(wt, ['add', 'apps/mobile/staged.txt'])
  write(wt, 'apps/mobile/.env', 'API_KEY=abcdefghijklmnopqrstuvwxyz0123456789\n'); write(wt, 'README.md', 'base\nan out-of-scope edit\n')
  const t = await e.adapters.worker.terminateSession(acq.lease, { undispatched: false }); assert.equal(t.verified, true); assert.ok(h.ledger.closeLease(acq.lease, { terminationVerified: true, endReason: 'completed' }).ok)
  return { wt, head, tag }
}
function assertRestored(W, s, why) {
  const { f } = W; const wt = s.wt
  assert.equal(f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), s.head, `${why}: the unpublished worker head`)
  assert.equal(readFileSync(path.join(wt, `apps/mobile/committed-${s.tag}.txt`), 'utf8'), `committed by the session (${s.tag})\n`, `${why}: the committed content`)
  assert.equal(readFileSync(path.join(wt, 'apps/mobile/feature.txt'), 'utf8'), `uncommitted feature ${s.tag}\n`, `${why}: uncommitted work`)
  assert.equal(readFileSync(path.join(wt, 'apps/mobile/staged.txt'), 'utf8'), `staged only ${s.tag}\n`, `${why}: staged-only work`)
  assert.equal(existsSync(path.join(wt, 'apps/mobile/.env')), false, `${why}: quarantined content is never restored`); assert.equal(readFileSync(path.join(wt, 'README.md'), 'utf8'), 'base\n', `${why}: out of scope never restored`)
  assert.equal(f.git(wt, ['diff', '--cached', '--quiet']).code, 0, `${why}: the index is the worker head`)
}
/** the worker is replaced through the REAL recovery supervisor (live): preserve (commits too) -> quarantine -> golden -> host-proven stop -> reprovision; the old overlay and its worktree are discarded */
async function replaced(W, C, id) {
  const n = (k, f = () => true) => W.h.ledger.recoveryHistory(id).filter((r) => r.kind === k && f(r.detail)).length
  const r0 = n('worker_replaced'); const q0 = n('quarantined', (d) => d.kind === 'worker')
  W.h.clock.advance(60_000) // past the minimum back-off a previous successful replacement keeps (review S-6)
  reportIncident(W.h.ledger, id, { kind: 'worker_contaminated', code: 'WORKER.ATTESTATION_MISMATCH', stage: 'implementing' })
  await ticks(C.engine, 3, () => n('worker_replaced') > r0 || n('quarantined', (d) => d.kind === 'worker') > q0)
  return { cp: W.h.ledger.latestCheckpoint(id), replacedOk: n('worker_replaced') > r0 }
}
const restoreIncidents = (h, id) => h.ledger.recoveryHistory(id).filter((r) => r.kind === 'incident_reported' && r.detail.kind === 'restore_failed').length

test('Replacement recovery, live mode: unpublished commits and nonempty uncommitted work are preserved BEFORE the overlay is discarded; the replaced worker is restored from the checkpoint\'s own artifacts, confirmed by the controller, and the stage completes without any external effect', { skip: !supported }, async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main)
    const s = await sessionWithWork(W, C, id)
    const { cp, replacedOk } = await replaced(W, C, id); assert.equal(replacedOk, true, kinds(h, id).join())
    assert.match(cp.reason, /^WORKER_PRESERVATION:WORKER_REPLACEMENT:worker_contaminated$/) // S8: the worker-wide preservation names its cause; assert.equal(cp.verified, 1); assert.equal(cp.payload.worker_head_sha, s.head)
    assert.equal(cp.payload.commits?.head_sha, s.head, 'the unpublished commits are bound into the checkpoint'); const store = path.join(h.dirs.snapshots, commitsRef(cp.payload.commits.sha256))
    assert.ok(existsSync(store) && sha(readFileSync(store)) === cp.payload.commits.sha256, 'and kept in the controller store by their digest')
    const facts = bundleFacts(readFileSync(store)); assert.deepEqual([facts.prerequisites, facts.refs.map((r) => r.sha)], [[W.main], [s.head]], 'exactly base..worker head')
    assert.equal(existsSync(s.wt), false, 'the old overlay (and its worktree) is gone'); assert.ok(W.calls.includes('worker_lifecycle.stop_worker') && W.calls.includes('worker_lifecycle.reprovision_overlay'))
    const out = await runSessionStage(e, id, SPEC); assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300))
    assertRestored(W, s, 'into the replaced worker'); assert.equal(h.ledger.getCheckpoint(cp.checkpoint_id).verified, 1, 'never consumed')
    assert.equal(restoreIncidents(h, id), 0, 'no restore incident'); for (const bad of ['checkpoint_unusable', 'checkpoint_none_recoverable', 'uncommitted_work_not_preserved']) assert.ok(!kinds(h, id).includes(bad), bad)
    assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM action_intents WHERE task_id=?').get(id).c, 0, 'no external effect'); assert.ok(W.calls.every((c) => /^(session_execution|worker_lifecycle|worker_git|worker_tests|owner_notifier)\./.test(c)), 'no publisher, reader, merger or releaser was ever called')
  } finally { await W.close() }
})

test('Replacement recovery interrupted, live mode: a crash while building or while moving the restored worktree leaves NO partial task worktree and never supersedes the checkpoint; the next attempt restores it', { skip: !supported }, async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
    const { h, f } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main)
    const s = await sessionWithWork(W, C, id); const { cp } = await replaced(W, C, id)
    const stage = f.worktree(`${id}\n#replacement-staging`); const git0 = f.backend.git; const move0 = f.backend.moveTree
    for (const crash of ['checkout-index', 'move']) {
      if (crash === 'checkout-index') f.backend.git = async (cwd, a, o) => { if (a.includes('checkout-index')) { f.backend.git = git0; throw Object.assign(new Error('GIT.CRASHED'), { code: 'GIT.CRASHED' }) } return git0(cwd, a, o) }
      else f.backend.moveTree = async () => { f.backend.moveTree = move0; throw Object.assign(new Error('FIXTURE.CRASHED'), { code: 'FIXTURE.CRASHED' }) }
      const out = await runSessionStage(e, id, SPEC)
      assert.equal(out.status, 'failed', `${crash}: ${JSON.stringify(out).slice(0, 200)}`); assert.equal(existsSync(s.wt), false, `${crash}: no partial task worktree`); assert.equal(existsSync(stage), true, `${crash}: only the supervisor's own staging directory remains`)
      assert.equal(h.ledger.latestCheckpoint(id).checkpoint_id, cp.checkpoint_id, `${crash}: no (empty) checkpoint supersedes the one that holds the work`); assert.deepEqual(h.ledger.liveLeases(), [], `${crash}: the undispatched session's slot is reclaimed`)
    }
    const out = await runSessionStage(e, id, SPEC); assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300)); assertRestored(W, s, 'after two interrupted restorations'); assert.equal(existsSync(stage), false, 'the leftover staging was discarded')
  } finally { await W.close() }
})

test('Replacement recovery refuses what it cannot prove, live mode: a corrupt or missing artifact in the controller store makes the checkpoint unusable (recorded, kept, never claimed restored); a package altered in transit is refused by digest and the checkpoint is untouched', { skip: !supported }, async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main)
    const s = await sessionWithWork(W, C, id); const { cp } = await replaced(W, C, id)
    // altered in transit, still a well-formed package (one base64 character of a file's content swapped for another): only the package digest refuses it — a transfer problem (retried), the checkpoint stays verified
    W.served.wrap = (hs) => ({ ...hs, worker_git: { ...hs.worker_git, put_restore_chunk: async (a, c) => { const s0 = Buffer.from(a.chunk_b64, 'base64').toString('latin1'); const i = s0.indexOf('"content_b64":"') + 15
      const s1 = i >= 15 ? `${s0.slice(0, i)}${s0[i] === 'A' ? 'B' : 'A'}${s0.slice(i + 1)}` : s0; return hs.worker_git.put_restore_chunk({ ...a, chunk_b64: Buffer.from(s1, 'latin1').toString('base64') }, c) } } })
    const t1 = await runSessionStage(e, id, SPEC); W.served.wrap = null
    assert.equal(t1.status, 'failed'); assert.equal(restoreIncidents(h, id), 0, 'not a restore incident'); assert.equal(h.ledger.getCheckpoint(cp.checkpoint_id).verified, 1); assert.equal(existsSync(s.wt), false, 'nothing restored')
    // the bound commits bundle corrupted in the controller store: the checkpoint does not verify, so it is never restored — recorded and kept for the owner; the stage continues WITHOUT claiming the work
    const store = path.join(h.dirs.snapshots, commitsRef(cp.payload.commits.sha256)); const good = readFileSync(store); const bad = Buffer.from(good); bad[bad.length - 5] ^= 0x40; writeFileSync(store, bad)
    const t2 = await runSessionStage(e, id, SPEC); assert.equal(t2.status, 'done', JSON.stringify(t2).slice(0, 200))
    const un = h.ledger.recoveryHistory(id).find((r) => r.kind === 'checkpoint_unusable' && r.detail.checkpoint_id === cp.checkpoint_id); assert.ok(un, 'the unusable checkpoint is recorded'); assert.ok(un.detail.problems.includes('CHECKPOINT.COMMITS_CORRUPT'), un.detail.problems.join())
    assert.equal(W.f.git(s.wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), W.main, 'never claimed: the worker head was not reproduced'); assert.equal(existsSync(path.join(s.wt, 'apps/mobile/feature.txt')), false)
    assert.ok(h.ledger.getCheckpoint(cp.checkpoint_id) && existsSync(store) && existsSync(path.join(h.dirs.snapshots, cp.snapshot_ref, 'manifest.json')), 'the checkpoint and its artifacts are kept')
    writeFileSync(store, good); rmSync(path.join(h.dirs.snapshots, commitsRef(cp.payload.commits.sha256))) // missing entirely
    assert.ok((await import('../orchestrator/context-renewal.mjs')).verifyCheckpoint(h.ledger, cp.checkpoint_id, { snapshotDir: (r) => path.join(h.dirs.snapshots, r) }).problems.includes('CHECKPOINT.COMMITS_MISSING'), 'a missing bundle is never assumed')
  } finally { await W.close() }
})

test('Replacement recovery admits only authorized task artifacts on the attested replacement: unauthorized content, a forged or foreign package, a present worktree, another instance and malformed references are refused and nothing is written', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { f } = W; const hs = W.handlers.worker_supervisor; const t = 't-forged'
    await hs.worker_lifecycle.ensure_worker({ task_id: t }, ctx()); const inst = (await hs.worker_lifecycle.worker_attestation({ task_id: t }, ctx())).body.attestation.vm_instance_id
    const files = [{ path: 'apps/mobile/a.txt', mode: '100644', content: Buffer.from('a\n') }]
    const { snapshotDigestOf } = await import('../orchestrator/snapshot.mjs')
    const digest = snapshotDigestOf({ base_sha: W.main, head_sha: null, files, scope: SCOPE }).digest; const cpd = 'c'.repeat(64)
    const ref = (o = {}) => ({ checkpoint_digest: cpd, snapshot_digest: digest, base_sha: W.main, head_sha: null, worker_head_sha: null, vm_instance_id: inst, scope: { ...SCOPE }, commits: null, ...o })
    const send = async (fs, r = ref(), { task = t, checkpoint = cpd } = {}) => {
      const pk = buildRestorePackage({ task_id: task, checkpoint_digest: checkpoint, files: fs, commits: null }); assert.ok(pk.ok, pk.code)
      for (let i = 0; i < pk.chunks.length; i += 1) await hs.worker_git.put_restore_chunk({ task_id: t, checkpoint_digest: r.checkpoint_digest, package_sha256: pk.sha256, index: i, total: pk.chunks.length, chunk_b64: pk.chunks[i] }, ctx())
      return (await hs.worker_git.restore_replacement({ task_id: t, ref: r, package: { sha256: pk.sha256, bytes: pk.bytes, chunks: pk.chunks.length } }, ctx())).body
    }
    const none = () => assert.equal(existsSync(f.worktree(t)), false, 'nothing written')
    for (const [extra, code] of [[{ path: 'docs/outside.txt', mode: '100644', content: Buffer.from('x\n') }, 'SNAPSHOT.REPLACEMENT_UNAUTHORIZED_FILE'], [{ path: 'apps/mobile/.env', mode: '100644', content: Buffer.from('API_KEY=abcdefghijklmnopqrstuvwxyz0123456789\n') }, 'SNAPSHOT.REPLACEMENT_UNAUTHORIZED_FILE'],
      [{ path: 'apps/mobile/key.txt', mode: '100644', content: Buffer.from(`-----BEGIN ${'PRIVATE'} KEY-----\nx\n`) }, 'SNAPSHOT.REPLACEMENT_UNAUTHORIZED_FILE']]) { assert.deepEqual(await send([...files, extra]), { ok: false, code }, extra.path); none() }
    assert.equal(snapshotDigestOf({ base_sha: W.main, head_sha: null, files: [...files, { path: 'apps/mobile/notes.txt', mode: '100644', content: Buffer.from(`-----BEGIN ${'PRIVATE'} KEY-----\nx\n`) }], scope: SCOPE }).ok, false, 'no checkpoint digest can ever cover credential content (two independent rules refuse it)')
    assert.deepEqual(await send([{ ...files[0], content: Buffer.from('b\n') }]), { ok: false, code: 'SNAPSHOT.REPLACEMENT_SNAPSHOT_MISMATCH' }, 'content that is not the checkpoint'); none()
    assert.deepEqual(await send(files, ref(), { task: 't-other' }), { ok: false, code: 'REPLACEMENT.PACKAGE_NOT_FOR_THIS_CHECKPOINT' }, 'a package built for another task'); none()
    assert.deepEqual(await send(files, ref({ worker_head_sha: 'e'.repeat(40), commits: { sha256: 'd'.repeat(64), bytes: 10 } })), { ok: false, code: 'SNAPSHOT.REPLACEMENT_COMMITS_MISMATCH' }, 'a worker head without its commits'); none()
    assert.deepEqual(await send(files, ref({ base_sha: 'f'.repeat(40) })), { ok: false, code: 'SNAPSHOT.REPLACEMENT_SNAPSHOT_MISMATCH' }, 'another base (the digest binds it)'); none()
    assert.equal(buildRestorePackage({ task_id: t, checkpoint_digest: cpd, files: [{ path: '../escape.txt', mode: '100644', content: Buffer.from('x') }], commits: null }).code, 'REPLACEMENT.PACKAGE_MALFORMED', 'a path outside the worktree is never packaged')
    const forged = Buffer.from(JSON.stringify({ schema: 'patelrep.developer-harness-v3.replacement-restore', version: 1, task_id: t, checkpoint_digest: cpd, files: [{ path: '../escape.txt', mode: '100644', content_b64: 'eA==' }], commits_b64: null }))
    await hs.worker_git.put_restore_chunk({ task_id: t, checkpoint_digest: cpd, package_sha256: sha(forged), index: 0, total: 1, chunk_b64: forged.toString('base64') }, ctx())
    assert.deepEqual((await hs.worker_git.restore_replacement({ task_id: t, ref: ref(), package: { sha256: sha(forged), bytes: forged.length, chunks: 1 } }, ctx())).body, { ok: false, code: 'REPLACEMENT.PACKAGE_MALFORMED' }, 'and never parsed from a forged package'); none()
    await assert.rejects(hs.worker_git.restore_replacement({ task_id: t, ref: ref({ vm_instance_id: 'another-instance' }), package: { sha256: 'a'.repeat(64), bytes: 10, chunks: 1 } }, ctx()), /WORKER\.INSTANCE_CHANGED/, 'only the attested replacement instance')
    for (const bad of [ref({ extra: 1 }), ref({ snapshot_digest: null }), ref({ scope: { allowed_paths: 'apps/**' } }), ref({ commits: { sha256: 'd'.repeat(64), bytes: 1 } })]) await assert.rejects(hs.worker_git.restore_replacement({ task_id: t, ref: bad, package: { sha256: 'a'.repeat(64), bytes: 10, chunks: 1 } }, ctx()), /SUPERVISOR\.ARGS_INVALID/)
    assert.deepEqual(await send(files), { ok: true, head_sha: null, base_sha: W.main, tree_digest: null, snapshot_digest: digest, checkpoint_digest: cpd }, 'the authorized package restores'); assert.equal(readFileSync(path.join(f.worktree(t), 'apps/mobile/a.txt'), 'utf8'), 'a\n')
    const before = readFileSync(path.join(f.worktree(t), 'apps/mobile/a.txt')); write(f.worktree(t), 'apps/mobile/later.txt', 'later work\n')
    assert.deepEqual(await send(files), { ok: false, code: 'REPLACEMENT.WORKTREE_PRESENT' }, 'a replayed restore never overwrites a present worktree'); assert.ok(existsSync(path.join(f.worktree(t), 'apps/mobile/later.txt')) && readFileSync(path.join(f.worktree(t), 'apps/mobile/a.txt')).equals(before))
  } finally { await W.close() }
})

test('Replacement recovery identity, generation and repetition, live mode: a worker instance that changes before the restore, or a stale generation, restores nothing; a second replacement restores the newer work and commits again', { skip: !supported }, async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true }, supervisorConfig: { maxStartsPerTask: 8 } }); try { // this test starts the worker VM four times
    const { h, f } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main)
    const s = await sessionWithWork(W, C, id); await replaced(W, C, id)
    // the VM restarts between the attestation and the restore (a new instance the controller never attested): refused at the worker, nothing written
    let swapped = false
    W.served.wrap = (hs) => ({ ...hs, worker_git: { ...hs.worker_git, put_restore_chunk: async (a, c) => { if (!swapped) { swapped = true; await hs.worker_lifecycle.stop_worker({}, c); await hs.worker_lifecycle.ensure_worker({ task_id: id }, c) } return hs.worker_git.put_restore_chunk(a, c) } } })
    const t1 = await runSessionStage(e, id, SPEC); W.served.wrap = null; assert.notEqual(t1.status, 'done'); assert.equal(existsSync(s.wt), false, 'nothing restored on an unattested instance')
    // a stale controller generation: refused at the worker's own fence before any chunk is held
    const stale = W.issuer.issue({ ledgerIdentity: W.ledgerIdentity, holder: 'controller' }); const C2 = await W.controller() // a NEWER controller generation is now the worker's
    await C2.engine.adapters.worker.ensure(h.ledger.getTask(id))
    const old = W.directAdapters(() => stale)
    assert.deepEqual(await old.worker.ensure(h.ledger.getTask(id)), { ok: false, code: 'SERVICE.REFUSED.FENCE:GENERATION.STALE' }, 'a stale controller cannot even attest the replacement (refused at the worker\'s own fence)')
    assert.deepEqual(await old.git.prepareWorktree(h.ledger.getTask(id), { snapshotDir: 'x', restore: { checkpoint_digest: 'c'.repeat(64), snapshot_digest: 'd'.repeat(64), base_sha: W.main, head_sha: null, worker_head_sha: null, commits: null } }), { ok: false, code: 'WORKER.NOT_ATTESTED' }, 'so it restores nothing')
    assert.equal(existsSync(s.wt), false)
    // the current controller restores; then more work and a SECOND replacement: the newer commits and work are preserved and restored again
    const ok1 = await runSessionStage(C2.engine, id, SPEC); assert.equal(ok1.status, 'done', JSON.stringify(ok1).slice(0, 200)); assertRestored(W, s, 'first replacement')
    const wt = f.worktree(id); write(wt, 'apps/mobile/committed-b.txt', 'committed by the session (b)\n'); f.git(wt, ['add', 'apps/mobile/committed-b.txt']); f.git(wt, ['commit', '-q', '-m', 'session commit b'])
    const head2 = f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim(); write(wt, 'apps/mobile/feature.txt', 'uncommitted feature b\n')
    const second = await replaced(W, C2, id); assert.equal(second.replacedOk, true); assert.equal(second.cp.payload.commits?.head_sha, head2); assert.equal(existsSync(wt), false)
    assert.equal((await runSessionStage(C2.engine, id, SPEC)).status, 'done')
    assert.equal(f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), head2, 'both unpublished commits reproduced'); assert.equal(readFileSync(path.join(wt, 'apps/mobile/committed-a.txt'), 'utf8'), 'committed by the session (a)\n')
    assert.equal(readFileSync(path.join(wt, 'apps/mobile/feature.txt'), 'utf8'), 'uncommitted feature b\n', 'the newer uncommitted work')
    assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM action_intents WHERE task_id=?').get(id).c, 0, 'no external effect replayed')
  } finally { await W.close() }
})

test('Replacement recovery never discards what it cannot preserve, live mode: unpublished commits that cannot be bundled within the bound keep the old worker INTACT (quarantined, not reprovisioned) and the task technically suspended', { skip: !supported }, async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true }, supervisorConfig: { maxCommitsBytes: 64 } }); try {
    const { h } = W; const C = await W.controller(); const id = implementingTask(h, W.main)
    const s = await sessionWithWork(W, C, id); await replaced(W, C, id)
    assert.ok(kinds(h, id).includes('quarantined')); assert.ok(!kinds(h, id).includes('worker_replaced'), 'never replaced')
    const q = h.ledger.db.prepare("SELECT reason FROM quarantine WHERE task_id=? AND kind='worker'").get(id); assert.equal(q?.reason, 'WORK_PRESERVATION_UNVERIFIED')
    assert.ok(!W.calls.includes('worker_lifecycle.reprovision_overlay'), 'the overlay is not reprovisioned'); assert.equal(W.f.git(s.wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), s.head, 'the worker and its commits are intact')
    assert.ok(h.ledger.recoveryHistory(id).some((r) => r.kind === 'uncommitted_work_not_preserved' && r.detail.problems.some((p) => /COMMITS/.test(p))), 'the reason is recorded')
  } finally { await W.close() }
})

// L1 (A4): a FAILED call of git is never a definite SNAPSHOT.* answer: session-runner makes a restore_failed incident of that and the fallback then drops a good checkpoint (for a replaced worker the only one).
/**
 * the next call of the step is answered with `code` (git: an exit status; 'empty' / 'garbage' = status 0 and an output that is no answer; 'missing' = the definite "<input> missing" of cat-file; 'count1' = the definite "1" of rev-list --count;
 * 'kind@N' = the text of that kind with exit status N (a failed exit status with a text that looks like a real answer: commit, missing, other = a commit of another id, count0, count1); gitBinary: a status or 'garbage' = status 0 and an output that is no object list); returns whether it was hit. Steps: base (the 1st cat-file --batch-check in the staging directory), head (the 2nd), ancestor (rev-list --count), history.
 */
function armStep(W, step, code, stage) {
  const { f } = W; const git0 = f.backend.git; const bin0 = f.backend.gitBinary; let hit = false; let seen = 0
  const batch = (a) => a.includes('cat-file') && a.includes('--batch-check'); const answer = (o) => { const [kind, st] = typeof code === 'string' ? code.split('@') : [null, undefined]; const sha = String(o?.input).trim().replace(/\^\{commit\}$/, ''); const text = { missing: `${String(o?.input).trim()} missing\n`, commit: `${sha} commit 1\n`, other: `${'0'.repeat(40)} commit 1\n`, count1: '1\n', count0: '0\n', empty: '', garbage: 'garbage' }[kind]; return text === undefined ? { code, stdout: Buffer.alloc(0), stderr: '' } : { code: st === undefined ? 0 : Number(st), stdout: Buffer.from(text), stderr: '' } }
  if (step === 'history' && code === 'revlist') f.backend.git = async (cwd, a, o) => { if (!hit && cwd === stage && a.includes('rev-list') && !a.includes('--count')) { hit = true; return { code: 255, stdout: Buffer.alloc(0), stderr: '' } } return git0(cwd, a, o) } // a failed git call INSIDE the history check (it throws)
  else if (step === 'history') f.backend.gitBinary = async (cwd, a, o) => { if (!hit && a.includes('cat-file')) { hit = true; return code === 'garbage' ? { code: 0, stdout: Buffer.from('garbage') } : { code, stdout: Buffer.alloc(0) } } return bin0(cwd, a, o) }
  else f.backend.git = async (cwd, a, o) => { const m = cwd === stage && (step === 'base' ? batch(a) && ++seen === 1 : step === 'head' ? batch(a) && ++seen === 2 : a.includes('rev-list') && a.includes('--count')); if (!hit && m) { hit = true; return answer(o) } return git0(cwd, a, o) }
  return () => hit
}
test('L1 A4 + F2: a failed or unreadable git call while the replacement is judged (the base, the head, the ancestry, the history) is uncertain: no restore incident, the checkpoint stays usable and the next attempt restores; exit status 1 with an empty output is no answer either', async () => {
  for (const step of ['base', 'head', 'ancestor', 'history']) {
    const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
      const { h, f } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main); const s = await sessionWithWork(W, C, id); const { cp } = await replaced(W, C, id)
      const stage = f.worktree(`${id}\n#replacement-staging`); const git0 = f.backend.git; const bin0 = f.backend.gitBinary
      for (const code of step === 'history' ? [128, null, 'garbage', 'revlist'] : [255, null, 128, 1, 'empty', 'garbage', ...(step === 'ancestor' ? ['count0@1', 'count1@1'] : ['commit@1', 'missing@1', 'other'])]) {
        const hit = armStep(W, step, code, stage); const out = await runSessionStage(e, id, SPEC); f.backend.git = git0; f.backend.gitBinary = bin0
        assert.ok(hit(), `${step} ${code}: the failure was injected`); assert.equal(out.status, 'failed', `${step} ${code}: ${JSON.stringify(out).slice(0, 200)}`); assert.equal(restoreIncidents(h, id), 0, `${step} ${code}: no restore incident`)
        assert.ok(!kinds(h, id).includes('checkpoint_unusable'), `${step} ${code}: not unusable`); assert.equal(h.ledger.latestCheckpoint(id).checkpoint_id, cp.checkpoint_id); assert.equal(h.ledger.getCheckpoint(cp.checkpoint_id).verified, 1)
      }
      const out = await runSessionStage(e, id, SPEC); assert.equal(out.status, 'done', `${step}: ${JSON.stringify(out).slice(0, 300)}`); assertRestored(W, s, `${step}: after the failed attempts`)
    } finally { await W.close() }
  }
})
test('L1 F2 (the opposite): the TEXT of a git command that ended with 0 is the definite answer: "<input> missing" (base, head) and a count above 0 (ancestry) are a restore incident, so a real refusal is not turned into a retry', async () => {
  for (const [step, code, expected] of [['base', 'missing', 'SNAPSHOT.REPLACEMENT_BASE_UNAVAILABLE'], ['head', 'missing', 'SNAPSHOT.REPLACEMENT_COMMITS_UNVERIFIED'], ['ancestor', 'count1', 'SNAPSHOT.REPLACEMENT_COMMITS_UNVERIFIED']]) {
    const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
      const { h, f } = W; const C = await W.controller(); const id = implementingTask(h, W.main); await sessionWithWork(W, C, id); const { cp } = await replaced(W, C, id)
      const hit = armStep(W, step, code, f.worktree(`${id}\n#replacement-staging`)); const out = await runSessionStage(C.engine, id, SPEC)
      assert.ok(hit(), `${step}: injected`); assert.deepEqual([out.status, out.incident, out.code], ['incident', 'restore_failed', expected], `${step}: the definite answer is a restore incident`)
      reportIncident(h.ledger, id, { kind: out.incident, code: out.code, stage: 'implementing', detail: { checkpoint_id: cp.checkpoint_id } }); await superviseIncident(C.engine, id)
      assert.equal(h.ledger.getCheckpoint(cp.checkpoint_id).verified, 0, `${step}: the definite refusal drops the checkpoint (the fallback of the supervisor)`)
    } finally { await W.close() }
  }
})

// L1 F1: a worktree whose state cannot be read is NOT "gone": the stage ends (no incident, nothing marked unusable or skipped) and the next try restores the preserved commits; only the adapter's positive 'missing' is "gone"
test('L1 F1: with a newest checkpoint and no live head, a state that is neither present nor missing (unknown, a throw, no such member) ends the stage with WORKTREE.STATE_UNKNOWN; the checkpoint stays and the next try restores; missing restores, present with another head is still superseded', async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main); const s = await sessionWithWork(W, C, id); const { cp } = await replaced(W, C, id)
    const g = e.adapters.git; const ws0 = g.worktreeState; const asked = []
    for (const mode of ['unknown', 'throw', 'nomember']) {
      g.worktreeState = mode === 'nomember' ? undefined : async () => { if (/buildPrompt/.test(new Error().stack)) asked.push(mode); if (mode === 'throw') throw new Error('X'); return 'unknown' }
      const prep = []; const prepare0 = g.prepareWorktree; g.prepareWorktree = async (...a) => { prep.push(1); return prepare0.apply(g, a) }
      const out = await runSessionStage(e, id, SPEC); g.prepareWorktree = prepare0
      assert.deepEqual([out.status, out.code], ['failed', 'WORKTREE.STATE_UNKNOWN'], `${mode}: ${JSON.stringify(out).slice(0, 200)}`); assert.equal(prep.length, 0, `${mode}: nothing was prepared`)
      assert.equal(restoreIncidents(h, id), 0, `${mode}: no incident`); assert.ok(!kinds(h, id).includes('checkpoint_unusable'), `${mode}: not marked unusable`); assert.equal(h.ledger.meta(`cp_unusable:${cp.checkpoint_id}`), null, `${mode}: no unusable mark`)
      assert.equal(h.ledger.latestCheckpoint(id).checkpoint_id, cp.checkpoint_id); assert.equal(h.ledger.getCheckpoint(cp.checkpoint_id).verified, 1)
    }
    assert.deepEqual(asked, ['unknown', 'throw'], 'buildPrompt read the state once per stage')
    g.worktreeState = ws0; const out = await runSessionStage(e, id, SPEC); assert.equal(out.status, 'done', `missing: ${JSON.stringify(out).slice(0, 300)}`); assertRestored(W, s, 'the next try restores the preserved commits')
  } finally { await W.close() }
})
test('L1 F1 (the opposite): the adapter saying present (with a live head of null and a checkpoint of another worker head) is still SUPERSEDED, recorded once; with a live head the state is not asked', async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main); await sessionWithWork(W, C, id); const { cp } = await replaced(W, C, id)
    e.adapters.git.worktreeState = async () => 'present'; await runSessionStage(e, id, SPEC)
    const rec = h.ledger.recoveryHistory(id).filter((r) => r.kind === 'checkpoint_unusable'); assert.equal(rec.length, 1); assert.deepEqual(rec[0].detail.problems, ['CHECKPOINT.SUPERSEDED_BY_WORKER_COMMIT']); assert.equal(rec[0].detail.checkpoint_id, cp.checkpoint_id)
    // with a live head that is not null nothing is asked (as before L1): the state call is only needed to tell a replaced worker from a worker that committed
    const g = e.adapters.git; const asked = []; g.worktreeState = async () => { if (/buildPrompt/.test(new Error().stack)) asked.push(1); return 'unknown' }; g.workerHead = async () => ({ head_sha: cp.payload.worker_head_sha })
    await runSessionStage(e, id, SPEC); assert.deepEqual(asked, [], 'a live head: the state is not asked by buildPrompt')
  } finally { await W.close() }
})

test('L1 F4 (A4): a failed call at the SECOND judgement of a replacement restore (after the worktree was moved into place) is uncertain: no restore incident, the checkpoint stays usable, custody stays dirty, and the next try without the failure ends done', async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
    const { h, f } = W; const C = await W.controller(); const id = implementingTask(h, W.main); const s = await sessionWithWork(W, C, id); const { cp } = await replaced(W, C, id)
    const move0 = f.backend.moveTree; const stat0 = f.backend.stat; let moved = false
    f.backend.moveTree = async (...a) => { const r = await move0(...a); if (r === true) moved = true; return r }; f.backend.stat = async (root, rel) => (moved ? { type: 'unknown' } : stat0(root, rel))
    const out = await runSessionStage(C.engine, id, SPEC); f.backend.moveTree = move0; f.backend.stat = stat0
    assert.ok(moved, 'the failure was injected after the move'); assert.equal(out.status, 'failed', JSON.stringify(out).slice(0, 200)); assert.ok(!/^SNAPSHOT\./.test(String(out.code)), `no SNAPSHOT.* answer: ${out.code}`); assert.equal(restoreIncidents(h, id), 0, 'no restore incident')
    assert.ok(!kinds(h, id).includes('checkpoint_unusable')); assert.equal(h.ledger.latestCheckpoint(id).checkpoint_id, cp.checkpoint_id); assert.equal(h.ledger.getCheckpoint(cp.checkpoint_id).verified, 1)
    assert.equal(W.handlers.custody.inventory().tasks.find((x) => x.task_id === id)?.state, 'dirty', 'custody stays dirty')
    const again = await runSessionStage(C.engine, id, SPEC); assert.equal(again.status, 'done', `without the failure: ${JSON.stringify(again).slice(0, 300)}`); assertRestored(W, s, 'the next try without the failure')
  } finally { await W.close() }
})

// L1 G1: the worktree state decides only for a checkpoint that NAMES a worker head. A checkpoint of uncommitted work alone (worker head null) with a live head of null never needs the answer: it is not asked, and the checkpoint restores
test('L1 G1: a checkpoint of uncommitted work only (no worker head) and no live head: the state is not asked (even when it would be unknown) and the checkpoint restores', async () => {
  const W = await liveWorld({ knobs: { overlayDiscards: true } }); try {
    const { h, f } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main); const s = await sessionWithWork(W, C, id, { commit: false }); const { cp } = await replaced(W, C, id)
    assert.equal(cp.payload.worker_head_sha ?? null, null, 'the checkpoint names no worker head'); assert.equal(cp.verified, 1)
    const g = e.adapters.git; const asked = []; g.worktreeState = async () => { if (/buildPrompt/.test(new Error().stack)) asked.push(1); return 'unknown' }
    const out = await runSessionStage(e, id, SPEC); assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300)); assert.deepEqual(asked, [], 'buildPrompt did not ask the state')
    assert.equal(readFileSync(path.join(s.wt, 'apps/mobile/feature.txt'), 'utf8'), 'uncommitted feature a\n', 'the uncommitted work is restored'); assert.equal(f.git(s.wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), W.main, 'the head is the base')
  } finally { await W.close() }
})

// L1 G2: the definite "no" answers come from the TEXT of the REAL git, not only from texts a test makes up
test('L1 G2: a base that the mirror does not hold is SNAPSHOT.REPLACEMENT_BASE_UNAVAILABLE through the real git; the texts of the real git for an absent head and for a commit that is no ancestor are exactly the ones the handler accepts', async () => {
  const W = await liveWorld(); try {
    const { f } = W; const hs = W.handlers.worker_supervisor; const t = 't-real-git'
    await hs.worker_lifecycle.ensure_worker({ task_id: t }, ctx()); const inst = (await hs.worker_lifecycle.worker_attestation({ task_id: t }, ctx())).body.attestation.vm_instance_id
    const { snapshotDigestOf } = await import('../orchestrator/snapshot.mjs'); const cpd = 'd'.repeat(64); const absent = '1'.repeat(40)
    assert.notEqual(f.git(f.mirror, ['cat-file', '-e', `${absent}^{commit}`]).code, 0, 'the base is really not in the mirror')
    const ref = { checkpoint_digest: cpd, snapshot_digest: snapshotDigestOf({ base_sha: absent, head_sha: null, files: [], scope: SCOPE }).digest, base_sha: absent, head_sha: null, worker_head_sha: null, vm_instance_id: inst, scope: { ...SCOPE }, commits: null }
    const pk = buildRestorePackage({ task_id: t, checkpoint_digest: cpd, files: [], commits: null }); assert.ok(pk.ok, pk.code)
    for (let i = 0; i < pk.chunks.length; i += 1) await hs.worker_git.put_restore_chunk({ task_id: t, checkpoint_digest: cpd, package_sha256: pk.sha256, index: i, total: pk.chunks.length, chunk_b64: pk.chunks[i] }, ctx())
    const body = (await hs.worker_git.restore_replacement({ task_id: t, ref, package: { sha256: pk.sha256, bytes: pk.bytes, chunks: pk.chunks.length } }, ctx())).body
    assert.deepEqual(body, { ok: false, code: 'SNAPSHOT.REPLACEMENT_BASE_UNAVAILABLE' }); assert.equal(existsSync(f.worktree(t)), false, 'nothing written'); assert.equal(existsSync(f.worktree(`${t}\n#replacement-staging`)), false, 'the staging directory is removed')
    // The early checks (commitsBundleProblem, checkBundleBytes) read only the bundle HEADER (the base as its only prerequisite, HEAD at the worker head), never the pack: a pack that does not hold the named head and a head that
    // does not descend from the base DO reach commitThere and isAncestor (the two N2 tests below send such bundles through the handler). Here the real text of git is proven for the very requests those two questions make.
    const g = async (a, input) => { const r = await f.backend.git(f.mirror, a, { input }); return { code: r.code, out: r.stdout.toString('utf8') } }
    const batch = ['cat-file', '--batch-check']; const other = '2'.repeat(40)
    assert.deepEqual(await g(batch, `${other}^{commit}\n`), { code: 0, out: `${other}^{commit} missing\n` }, 'an absent commit: exit 0 and "<input> missing"')
    assert.match((await g(batch, `${W.main}^{commit}\n`)).out, new RegExp(`^${W.main} commit \\d+\\n$`), 'a present commit: "<sha> commit <size>"')
    const tree = f.git(f.mirror, ['rev-parse', `${W.main}^{tree}`]).stdout.toString().trim()
    const child = f.git(f.mirror, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit-tree', tree, '-p', W.main, '-m', 'x']).stdout.toString().trim(); assert.match(child, /^[0-9a-f]{40}$/)
    assert.deepEqual(await g(['rev-list', '--count', child, `^${W.main}`]), { code: 0, out: '1\n' }, 'a commit that is no ancestor: a count above 0')
    assert.deepEqual(await g(['rev-list', '--count', W.main, `^${child}`]), { code: 0, out: '0\n' }, 'an ancestor: 0')
    assert.equal((await g(['rev-list', '--count', other, `^${W.main}`])).code, 128, 'an unknown object: 128, never a count')
  } finally { await W.close() }
})

// L1 N2: a bundle made by hand. Its HEADER passes both early checks (the base as the only prerequisite, HEAD at the named worker head) while its PACK does not match: the handler's own two questions give the answer, not the early checks and not index-pack
const GIT_STEPS = ['clone', 'cat-file', 'update-ref', 'index-pack', 'rev-list', 'checkout', 'merge-base']
async function craftedReplacement(W, t, { head, pack }) {
  const { f } = W; const hs = W.handlers.worker_supervisor; const stage = f.worktree(`${t}\n#replacement-staging`)
  await hs.worker_lifecycle.ensure_worker({ task_id: t }, ctx()); const inst = (await hs.worker_lifecycle.worker_attestation({ task_id: t }, ctx())).body.attestation.vm_instance_id
  const cpd = 'd'.repeat(64); const bundle = Buffer.concat([Buffer.from(`# v2 git bundle\n-${W.main} base\n${head} HEAD\n\n`, 'latin1'), pack])
  assert.equal(checkBundleBytes(bundle), null, 'the early check of the bundle bytes passes'); assert.equal(commitsBundleProblem(bundle, { base_sha: W.main, head_sha: head }), null, 'the early check of the header passes')
  const ref = { checkpoint_digest: cpd, snapshot_digest: snapshotDigestOf({ base_sha: W.main, head_sha: null, files: [], scope: SCOPE }).digest, base_sha: W.main, head_sha: null, worker_head_sha: head, vm_instance_id: inst, scope: { ...SCOPE }, commits: { bytes: bundle.length, sha256: sha(bundle) } }
  const pk = buildRestorePackage({ task_id: t, checkpoint_digest: cpd, files: [], commits: bundle }); assert.ok(pk.ok, pk.code)
  for (let i = 0; i < pk.chunks.length; i += 1) await hs.worker_git.put_restore_chunk({ task_id: t, checkpoint_digest: cpd, package_sha256: pk.sha256, index: i, total: pk.chunks.length, chunk_b64: pk.chunks[i] }, ctx())
  const steps = []; const git0 = f.backend.git
  f.backend.git = async (cwd, a, o) => { const r = await git0(cwd, a, o); if (cwd === stage) steps.push(`${a.find((x) => GIT_STEPS.includes(x))}:${r.code}`); return r }
  try { const body = (await hs.worker_git.restore_replacement({ task_id: t, ref, package: { sha256: pk.sha256, bytes: pk.bytes, chunks: pk.chunks.length } }, ctx())).body; return { body, steps, stage } } finally { f.backend.git = git0 }
}
function assertRefusedClean(W, t, r) {
  const { f } = W
  assert.deepEqual(r.body, { ok: false, code: 'SNAPSHOT.REPLACEMENT_COMMITS_UNVERIFIED' }); assert.equal(r.steps[0], 'cat-file:0', 'the base question was asked and answered yes'); assert.equal(r.steps[1], 'update-ref:0'); assert.equal(r.steps[2], 'index-pack:0', 'git accepted the pack: the refusal is not a failed index-pack')
  assert.ok(!r.steps.some((s) => s.startsWith('checkout')), 'nothing was checked out'); assert.equal(existsSync(r.stage), false, 'the staging directory is removed'); assert.equal(existsSync(f.worktree(t)), false, 'nothing was written into a worktree')
}
test('L1 N2: a bundle whose header names a head that its pack does not hold is SNAPSHOT.REPLACEMENT_COMMITS_UNVERIFIED from the handler\'s own question about the head (not from an early check or index-pack); no worktree is written', async () => {
  const W = await liveWorld(); try {
    const { f } = W; const t = 't-absent-head'; const head = '1'.repeat(40)
    assert.notEqual(f.git(f.mirror, ['cat-file', '-e', `${head}^{commit}`]).code, 0, 'the head is really not in the mirror')
    const blob = f.git(f.mirror, ['hash-object', '-w', '--stdin'], { input: 'an object that is not the named head\n' }).stdout.toString().trim(); assert.match(blob, /^[0-9a-f]{40}$/)
    const pack = f.git(f.mirror, ['pack-objects', '--stdout'], { input: `${blob}\n` }).stdout; assert.ok(pack.length > 12 && pack.subarray(0, 4).toString('latin1') === 'PACK', 'a real, non-empty pack')
    const r = await craftedReplacement(W, t, { head, pack }); assertRefusedClean(W, t, r)
    assert.deepEqual(r.steps.slice(3), ['cat-file:0'], 'the second question (the head) answered "missing" and nothing was asked after it')
  } finally { await W.close() }
})
test('L1 N2: a bundle whose head is in the pack but does not descend from the base is SNAPSHOT.REPLACEMENT_COMMITS_UNVERIFIED from the handler\'s own question about the ancestry (not from an early check or index-pack); no worktree is written', async () => {
  const W = await liveWorld(); try {
    const { f } = W; const t = 't-no-descendant'
    const tree = f.git(f.mirror, ['rev-parse', `${W.main}^{tree}`]).stdout.toString().trim()
    const orphan = f.git(f.mirror, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit-tree', tree, '-m', 'a root commit: no parent']).stdout.toString().trim(); assert.match(orphan, /^[0-9a-f]{40}$/)
    assert.equal(f.git(f.mirror, ['rev-list', '--count', W.main, `^${orphan}`]).stdout.toString().trim(), '1', 'the base is not reachable from the head')
    const pack = f.git(f.mirror, ['pack-objects', '--revs', '--stdout'], { input: `${orphan}\n` }).stdout; assert.equal(pack.subarray(0, 4).toString('latin1'), 'PACK')
    const r = await craftedReplacement(W, t, { head: orphan, pack }); assertRefusedClean(W, t, r)
    assert.deepEqual(r.steps.slice(3), ['cat-file:0', 'rev-list:0'], 'the head is there (the first question says yes) and the count above 0 (the second question) refuses')
  } finally { await W.close() }
})
test('L1 C3: a restored history that breaks the capture rules is SNAPSHOT.REPLACEMENT_COMMITS_UNSAFE: a commit that changes a path outside the scope is refused after the pack and the ancestry are proven; the stage is removed and no worktree is written', async () => {
  const W = await liveWorld(); try {
    const { f } = W; const t = 't-unsafe-history'
    const blob = f.git(f.mirror, ['hash-object', '-w', '--stdin'], { input: 'outside of the scope\n' }).stdout.toString().trim(); assert.match(blob, /^[0-9a-f]{40}$/)
    const rootEntries = f.git(f.mirror, ['ls-tree', W.main]).stdout.toString(); const tree = f.git(f.mirror, ['mktree'], { input: `${rootEntries}100644 blob ${blob}\tdh3-outside-scope.txt\n` }).stdout.toString().trim(); assert.match(tree, /^[0-9a-f]{40}$/)
    const commit = f.git(f.mirror, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit-tree', tree, '-p', W.main, '-m', 'a change outside the scope']).stdout.toString().trim(); assert.match(commit, /^[0-9a-f]{40}$/)
    const pack = f.git(f.mirror, ['pack-objects', '--revs', '--stdout'], { input: `${commit}\n^${W.main}\n` }).stdout; assert.equal(pack.subarray(0, 4).toString('latin1'), 'PACK')
    const r = await craftedReplacement(W, t, { head: commit, pack })
    assert.deepEqual(r.body, { ok: false, code: 'SNAPSHOT.REPLACEMENT_COMMITS_UNSAFE' }); assert.deepEqual(r.steps.slice(0, 3), ['cat-file:0', 'update-ref:0', 'index-pack:0'], 'the base, the reference and the pack were accepted: the refusal comes from the judgement of the history')
    assert.ok(r.steps.includes('rev-list:0'), 'the ancestry of the head was proven first'); assert.ok(!r.steps.some((s) => s.startsWith('checkout')), 'nothing was checked out'); assert.equal(existsSync(r.stage), false, 'the staging directory is removed'); assert.equal(existsSync(f.worktree(t)), false, 'nothing was written into a worktree')
  } finally { await W.close() }
})
