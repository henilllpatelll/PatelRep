// D3.9-R2 (R4: N-7, M2, EVD-1 / EVD-2) evidence tool (NOT production code, NOT part of CI): run V3 suites under ONE explicitly labelled authority configuration in a DISPOSABLE, VERIFIED EXPORT of the exact HEAD.
// D3.9-R2 closeout (C1, doc 72 §2): the export is `git archive` -> extraction -> blob-by-blob verification (ops/sim/disposable-export.mjs). The earlier version CLONED the repository with a `core.hooksPath` override
// outside trustedGit; that mechanism is removed and a regression test (d39r2-security-evidence) keeps it out of the evidence tooling.
//   node scripts/developer-harness-v3/ops/sim/authority-configs.mjs <out.json> <p8|p8v2|integrated> [all|suite,suite,...]
//   p8          the historical reconstruction (default harness configuration) in an export of HEAD
//   p8v2        the admission-bound reconstruction (DH3_AUTHORITY_CONFIG=p8v2) in an export of HEAD
//   integrated  the chain P8v2 -> P9 -> P11 -> R31r1 APPLIED IN THE EXPORT (digests and order verified first; the export must then be recognized by digest as post_integration) and every suite run on that export's
//               OWN authority (DH3_AUTHORITY_CONFIG=integrated: nothing reconstructed). The repository is never written; the export is disposable. This is NOT an authoritative post-integration run (separately authorized).
// Isolation: every suite child runs in the owned export directory with a REBUILT minimal environment whose TEMP / TMP / HOME / USERPROFILE point INTO the owned directory (removed afterwards); no inherited credentials.
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveGit, trustedGit } from '../../authority/trusted-git.mjs'
import { D39_CHAIN, authorityState } from '../../orchestrator/sim/authority-state.mjs'
import { verifyD39Chain } from '../../orchestrator/sim/proposal-chain.mjs'
import { discover, minimalEnv } from '../../ci/run-v3-suites.mjs'
import { candidateIdentity, captureProvenance, sealArtifact } from './provenance.mjs'
import { exportCommit, materializeRepository } from './disposable-export.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
/** The A4 restoration and A9 release suites (doc 71 §R4) — the default selection. */
export const A4_A9_SUITES = Object.freeze(['d39r-restore-integrity', 'd39r2-restore-authority', 'd39-f1-restore-seal', 'd39r-release-liveness', 'd39r2-release-operations', 'd39-r49-effect-resolution', 'd39-r50-kept-documents', 'd39-r53-receipt-integrity', 'd39-r54-merge-order', 'd39-r58-range-authentication', 'd39-release-residuals'])
const CONFIGS = Object.freeze(['p8', 'p8v2', 'integrated'])

export function runConfiguration(config, suites = A4_A9_SUITES, { keep = false, root = ROOT } = {}) {
  if (!CONFIGS.includes(config)) throw new Error(`AUTHORITY_CONFIG.UNKNOWN:${config}`)
  const g = resolveGit({ forbiddenRoots: [] }); if (!g.ok) throw new Error(g.code)
  const id = candidateIdentity(root); if (!id.ok) throw new Error(id.code)
  const ex = exportCommit({ root, commit: id.head, prefix: `dh3r2-cfg-${config}-`, git: g }); const dir = ex.dir; const git = (...a) => trustedGit(g.exe, dir, a).toString()
  try {
    const repo = materializeRepository(ex) // the disposable repository: SAME tree id as the source (verified), its own single commit
    const applied = []
    // D3.9-F1 (doc 76 §7): HEAD itself may already BE the integrated authority (the owner-authorized integration landed). The export's state is RECOGNIZED BY DIGEST first; the chain is applied ONLY to a pre-integration export
    // (never twice), and a partially integrated or unknown export is refused. `p8` / `p8v2` historical reconstructions run on either recognized state (the harness reconstructs the historical authority on a disposable copy).
    const exported = authorityState(dir).state; if (exported !== 'pre_integration' && exported !== 'post_integration') throw new Error(`AUTHORITY_CONFIG.STATE_MISMATCH:${exported}`)
    if (config === 'integrated' && exported === 'pre_integration') {
      const pdir = path.join(dir, 'docs/developer-harness-v3/proposals'); const m = JSON.parse(readFileSync(path.join(pdir, 'manifest.json'), 'utf8'))
      const v = verifyD39Chain(m, D39_CHAIN.map((c) => c.id), { dir: pdir }); if (!v.ok) throw new Error(`CHAIN.${v.code}`)
      for (const c of D39_CHAIN) { git('apply', '--whitespace=nowarn', path.join(pdir, c.file)); applied.push({ id: c.id, sha256: m.proposals.find((p) => p.id === c.id).sha256 }) }
    }
    const state = authorityState(dir).state; const want = config === 'integrated' ? 'post_integration' : exported
    if (state !== want) throw new Error(`AUTHORITY_CONFIG.STATE_MISMATCH:${state}`)
    const files = suites === 'all' ? discover(dir).map((f) => f.replace(/\.test\.mjs$/, '')) : suites; const results = []
    const env = { ...minimalEnv(), DH3_AUTHORITY_CONFIG: config, TEMP: ex.tmp, TMP: ex.tmp, HOME: ex.home, USERPROFILE: ex.home }
    for (const s of files) {
      const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', path.join('scripts/developer-harness-v3/tests', `${s}.test.mjs`)], { cwd: dir, env, encoding: 'utf8', timeout: 20 * 60_000, maxBuffer: 64 * 1024 * 1024 })
      const n = (k) => Number(new RegExp(`^ℹ ${k} (\\d+)`, 'm').exec(r.stdout ?? '')?.[1] ?? NaN)
      results.push({ suite: s, exit: r.status, signal: r.signal ?? null, tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), failing: [...new Set([...(r.stdout ?? '').matchAll(/^\s*✖ (.+?) \(\d+(?:\.\d+)?ms\)$/gm)].map((x) => x[1].slice(0, 140)))].slice(0, 30) })
    }
    const totals = results.reduce((t, r) => ({ tests: t.tests + (r.tests || 0), pass: t.pass + (r.pass || 0), fail: t.fail + (r.fail || 0), skipped: t.skipped + (r.skipped || 0) }), { tests: 0, pass: 0, fail: 0, skipped: 0 })
    return { config, authority_state: state, head_authority_state: exported, chain_applied: applied, mechanism: 'git-archive-export', export: { source_head: ex.source.head, source_tree: ex.source.tree, archive_sha256: ex.archive.sha256, archive_bytes: ex.archive.bytes, files_verified: ex.verification.files, tar: ex.tar, disposable_head: repo.head, disposable_tree: repo.tree, tree_equals_source: repo.tree === ex.source.tree }, suites: files.length, totals, failing_files: results.filter((r) => r.exit !== 0).map((r) => r.suite), results }
  } finally { if (!keep) ex.dispose() }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, config, sel] = process.argv.slice(2); if (!out || !config) { process.stderr.write('usage: authority-configs.mjs <out.json> <p8|p8v2|integrated> [all|suite,...]\n'); process.exit(2) }
  const suites = !sel ? A4_A9_SUITES : sel === 'all' ? 'all' : sel.split(',')
  const prov = captureProvenance({ command: ['node', 'scripts/developer-harness-v3/ops/sim/authority-configs.mjs', ...process.argv.slice(2)], kind: 'authority_configuration_run', subject: `authority configuration ${config} (verified git-archive export of HEAD; NOT an authoritative post-integration run)` })
  const res = runConfiguration(config, suites); const sealed = sealArtifact(prov, res)
  writeFileSync(out, JSON.stringify(sealed, null, 1)); process.stdout.write(`${JSON.stringify({ config, totals: res.totals, failing_files: res.failing_files, state: res.authority_state, export: res.export })}\n`); process.exit(res.totals.fail === 0 && res.failing_files.length === 0 ? 0 : 1)
}
