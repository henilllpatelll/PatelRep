// D3.8 remediation (C-L6 / S-I1) — run the pinned V3 suite registry ONCE and retain the result WITH its execution provenance. NOT production code, NOT part of CI.
//   node scripts/developer-harness-v3/ops/sim/evidence-run.mjs <out-prefix>      -> <out-prefix>.txt (raw runner output) and <out-prefix>.json (sealed provenance + per-file counts)
// The artifact states the candidate commit / tree and whether the working tree was clean (a dirty tree is never an exact-candidate result), the node runtime and platform, the exact command, the rebuilt
// minimal environment's variable NAMES, start / finish times and the outcome. It is a LOCAL run: it says so, and it is never presented as protected Linux Node 22 CI.
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureProvenance, sealArtifact } from './provenance.mjs'
import { minimalEnv } from '../../ci/run-v3-suites.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
export function evidenceRun(prefix) {
  const cmd = ['node', 'scripts/developer-harness-v3/ci/run-v3-suites.mjs']; const prov = captureProvenance({ command: cmd, kind: 'full_regression', env: minimalEnv() })
  const r = spawnSync(process.execPath, [cmd[1]], { cwd: ROOT, env: minimalEnv(), encoding: 'utf8', timeout: 3 * 3600_000, maxBuffer: 256 * 1024 * 1024 })
  const out = `${r.stdout ?? ''}${r.stderr ? `\n--- stderr ---\n${r.stderr}` : ''}`; const lines = (r.stdout ?? '').split('\n'); const summary = (() => { try { return JSON.parse(lines.filter((l) => l.startsWith('{')).at(-1) ?? 'null') } catch { return null } })()
  // D3.9-F1 (doc 76 §7): the runner prints one `-- primary|supplementary pass: <label>; authority state=… config=…` header per pass. The PRIMARY pass is the verification; a supplementary (historical) pass is reported SEPARATELY
  // and never added to the totals, so the evidence states which authority configuration each number belongs to. `files` / `totals` below are the primary pass only.
  const passes = []; for (const l of lines) { const h = /^-- (primary|supplementary) pass: (.+?); authority state=(\S+) config=(\S+) \((\w+)\); (\d+) files$/.exec(l); if (h) passes.push({ kind: h[1], label: h[2], state: h[3], config: h[4], source: h[5], planned_files: +h[6], files: [] }); else if (passes.length) { const m = /^(ok  |FAIL) (\S+) tests=(\d+) pass=(\d+) fail=(\d+) skipped=(\d+)(?: config=(\S+))?/.exec(l); if (m) passes.at(-1).files.push({ file: m[2], ok: m[1] === 'ok  ', tests: +m[3], pass: +m[4], fail: +m[5], skipped: +m[6], config: m[7] ?? null }) } }
  const tot = (fs) => ({ tests: fs.reduce((s, f) => s + f.tests, 0), pass: fs.reduce((s, f) => s + f.pass, 0), fail: fs.reduce((s, f) => s + f.fail, 0), skipped: fs.reduce((s, f) => s + f.skipped, 0) })
  const files = passes.length ? passes[0].files : lines.filter((l) => /^(ok  |FAIL) /.test(l)).map((l) => { const m = /^(ok  |FAIL) (\S+) tests=(\d+) pass=(\d+) fail=(\d+) skipped=(\d+)/.exec(l); return m ? { file: m[2], ok: m[1] === 'ok  ', tests: +m[3], pass: +m[4], fail: +m[5], skipped: +m[6] } : null }).filter(Boolean)
  const result = { exit_status: r.status, signal: r.signal ?? null, timed_out: r.error?.code === 'ETIMEDOUT', summary, authority: summary?.authority ?? null, passes: passes.map((p) => ({ kind: p.kind, label: p.label, state: p.state, config: p.config, source: p.source, planned_files: p.planned_files, files_run: p.files.length, totals: tot(p.files) })), files_run: files.length, totals: { tests: files.reduce((s, f) => s + f.tests, 0), pass: files.reduce((s, f) => s + f.pass, 0), fail: files.reduce((s, f) => s + f.fail, 0), skipped: files.reduce((s, f) => s + f.skipped, 0) }, files, outcome: r.status === 0 && summary?.ok === true ? 'PASS' : 'FAIL_OR_INCOMPLETE' }
  writeFileSync(`${prefix}.txt`, out); writeFileSync(`${prefix}.json`, JSON.stringify(sealArtifact(prov, result), null, 1)); return { prov, result }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { process.stderr.write('usage: evidence-run.mjs <out-prefix>\n'); process.exit(2) }
  const { prov, result } = evidenceRun(process.argv[2]); process.stdout.write(`${JSON.stringify({ outcome: result.outcome, totals: result.totals, files: result.files_run, candidate: prov.candidate })}\n`); process.exit(result.outcome === 'PASS' ? 0 : 1)
}
