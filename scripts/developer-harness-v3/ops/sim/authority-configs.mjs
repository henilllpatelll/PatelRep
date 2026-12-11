// D3.9-R2 (R4: N-7, M2, EVD-1 / EVD-2) evidence tool (NOT production code, NOT part of CI): run V3 suites under ONE explicitly labelled authority configuration in a DISPOSABLE LF clone of the exact HEAD.
//   node scripts/developer-harness-v3/ops/sim/authority-configs.mjs <out.json> <p8|p8v2|integrated> [all|suite,suite,...]
//   p8          the historical reconstruction (default harness configuration) in a clone of HEAD
//   p8v2        the admission-bound reconstruction (DH3_AUTHORITY_CONFIG=p8v2) in a clone of HEAD
//   integrated  the chain P8v2 -> P9 -> P11 -> R31r1 APPLIED IN THE CLONE (digests and order verified first; the clone must then be recognized by digest as post_integration) and every suite run on that clone's
//               OWN authority (DH3_AUTHORITY_CONFIG=integrated: nothing reconstructed). The repository is never written; the clone is disposable. This is NOT an authoritative post-integration run (separately authorized).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveGit, trustedGit } from '../../authority/trusted-git.mjs'
import { D39_CHAIN, authorityState } from '../../orchestrator/sim/authority-state.mjs'
import { verifyD39Chain } from '../../orchestrator/sim/proposal-chain.mjs'
import { discover, minimalEnv } from '../../ci/run-v3-suites.mjs'
import { candidateIdentity, captureProvenance, sealArtifact } from './provenance.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
/** The A4 restoration and A9 release suites (doc 71 §R4) — the default selection. */
export const A4_A9_SUITES = Object.freeze(['d39r-restore-integrity', 'd39r2-restore-authority', 'd39-f1-restore-seal', 'd39r-release-liveness', 'd39r2-release-operations', 'd39-r49-effect-resolution', 'd39-r50-kept-documents', 'd39-r53-receipt-integrity', 'd39-r54-merge-order', 'd39-r58-range-authentication', 'd39-release-residuals'])
const CONFIGS = Object.freeze(['p8', 'p8v2', 'integrated'])

export function runConfiguration(config, suites = A4_A9_SUITES, { keep = false } = {}) {
  if (!CONFIGS.includes(config)) throw new Error(`AUTHORITY_CONFIG.UNKNOWN:${config}`)
  const g = resolveGit({ forbiddenRoots: [] }); if (!g.ok) throw new Error(g.code)
  const id = candidateIdentity(ROOT); if (!id.ok) throw new Error(id.code)
  const dir = mkdtempSync(path.join(os.tmpdir(), `dh3r2-cfg-${config}-`)); const git = (...a) => trustedGit(g.exe, dir, a).toString()
  try {
    // the CLONE of the local repository is the one step that needs the file protocol, which trustedGit's hardening forbids on purpose (authority code never fetches); this evidence tool clones its own checkout with
    // hooks disabled and no credentials (doc 70 §10.3 precedent), then runs every other git step through trustedGit inside the disposable clone
    execFileSync(g.exe, ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', '-c', 'credential.helper=', 'clone', '--quiet', '--no-hardlinks', '--no-checkout', ROOT, dir], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, shell: false })
    git('-c', 'core.autocrlf=false', 'checkout', '--quiet', '--detach', id.head)
    const applied = []
    if (config === 'integrated') {
      const pdir = path.join(dir, 'docs/developer-harness-v3/proposals'); const m = JSON.parse(readFileSync(path.join(pdir, 'manifest.json'), 'utf8'))
      const v = verifyD39Chain(m, D39_CHAIN.map((c) => c.id), { dir: pdir }); if (!v.ok) throw new Error(`CHAIN.${v.code}`)
      for (const c of D39_CHAIN) { git('apply', '--whitespace=nowarn', path.join(pdir, c.file)); applied.push({ id: c.id, sha256: m.proposals.find((p) => p.id === c.id).sha256 }) }
    }
    const state = authorityState(dir).state; const want = config === 'integrated' ? 'post_integration' : 'pre_integration'
    if (state !== want) throw new Error(`AUTHORITY_CONFIG.STATE_MISMATCH:${state}`)
    const files = suites === 'all' ? discover(dir).map((f) => f.replace(/\.test\.mjs$/, '')) : suites; const results = []
    for (const s of files) {
      const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', path.join('scripts/developer-harness-v3/tests', `${s}.test.mjs`)], { cwd: dir, env: { ...minimalEnv(), DH3_AUTHORITY_CONFIG: config }, encoding: 'utf8', timeout: 20 * 60_000, maxBuffer: 64 * 1024 * 1024 })
      const n = (k) => Number(new RegExp(`^ℹ ${k} (\\d+)`, 'm').exec(r.stdout ?? '')?.[1] ?? NaN)
      results.push({ suite: s, exit: r.status, signal: r.signal ?? null, tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), failing: [...new Set([...(r.stdout ?? '').matchAll(/^\s*✖ (.+?) \(\d+(?:\.\d+)?ms\)$/gm)].map((x) => x[1].slice(0, 140)))].slice(0, 30) })
    }
    const totals = results.reduce((t, r) => ({ tests: t.tests + (r.tests || 0), pass: t.pass + (r.pass || 0), fail: t.fail + (r.fail || 0), skipped: t.skipped + (r.skipped || 0) }), { tests: 0, pass: 0, fail: 0, skipped: 0 })
    return { config, authority_state: state, chain_applied: applied, clone_head: git('rev-parse', 'HEAD').trim(), suites: files.length, totals, failing_files: results.filter((r) => r.exit !== 0).map((r) => r.suite), results }
  } finally { if (!keep) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, config, sel] = process.argv.slice(2); if (!out || !config) { process.stderr.write('usage: authority-configs.mjs <out.json> <p8|p8v2|integrated> [all|suite,...]\n'); process.exit(2) }
  const suites = !sel ? A4_A9_SUITES : sel === 'all' ? 'all' : sel.split(',')
  const prov = captureProvenance({ command: ['node', 'scripts/developer-harness-v3/ops/sim/authority-configs.mjs', ...process.argv.slice(2)], kind: 'authority_configuration_run', subject: `authority configuration ${config} (disposable clone of HEAD; NOT an authoritative post-integration run)` })
  const res = runConfiguration(config, suites); const sealed = sealArtifact(prov, res)
  writeFileSync(out, JSON.stringify(sealed, null, 1)); process.stdout.write(`${JSON.stringify({ config, totals: res.totals, failing_files: res.failing_files, state: res.authority_state })}\n`); process.exit(res.totals.fail === 0 && res.failing_files.length === 0 ? 0 : 1)
}
