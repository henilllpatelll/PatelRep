// D3.8 CI-2: a nested `node --test` run whose result is judged by the SAME strict implementation the protected runner uses (ci/run-v3-suites.mjs: parseCounts + judge + minimalEnv).
// Not a test file. The reporter is stated explicitly (Node 22 defaults to TAP on a pipe, Node 24 to spec: the human-readable `ℹ tests N` summary only exists under `--test-reporter=spec`),
// the result is evaluated on the child's 'close' (every output byte received, not merely 'exit'), and a spawn error, a timeout, a signal or a missing total is a FAILURE, never a pass.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCounts, judge, minimalEnv } from '../ci/run-v3-suites.mjs'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const NESTED_ARGS = Object.freeze(['--test', '--test-reporter=spec', '--test-concurrency=1'])
export const NESTED_TIMEOUT_MS = 10 * 60_000

/** @returns {string[]} problems; empty only when the child ran to completion, exited 0, and its spec summary shows tests > 0, nothing failed / cancelled / skipped, and pass === tests. */
export function judgeNested({ out = '', status = null, error = null, timedOut = false, minTests = 1, mustInclude = [] } = {}) {
  const p = []
  if (error) p.push('NESTED.SPAWN_ERROR')
  if (timedOut) p.push('NESTED.TIMEOUT')
  const counts = parseCounts(out)
  p.push(...judge(counts, typeof status === 'number' ? status : -1)) // a signal-killed child has no numeric status: -1 is a non-zero exit
  // a file that registers NO test is still reported by Node (22 and 24) as `tests 1 / pass 1` (the file itself), so count > 0 cannot detect it: callers state the floor they expect
  if (Number.isFinite(counts.tests) && counts.tests < minTests) p.push(`RESULT.TOO_FEW_TESTS:${counts.tests}<${minTests}`)
  for (const s of mustInclude) if (!out.includes(s)) p.push('RESULT.EXPECTED_TEST_MISSING') // an exact test title that must be reported (a single-test file has no count floor above 1)
  if (!Number.isFinite(counts.cancelled) && !p.includes('RESULT.UNPARSEABLE')) p.push('RESULT.UNPARSEABLE') // the summary must state cancelled too: a cancelled test is never a pass
  return p
}

/** Run one test file of this directory as a nested `node --test` and judge it. `spawnImpl` / `timeoutMs` exist for the focused tests. */
export function runNested(file, env = {}, { timeoutMs = NESTED_TIMEOUT_MS, spawnImpl = spawn, args = NESTED_ARGS, execPath = process.execPath, target = path.join(HERE, file), minTests = 1, mustInclude = [] } = {}) {
  return new Promise((resolve) => {
    let out = ''; let error = null; let timedOut = false; let settled = false; let kill = null
    const finish = (status) => { if (settled) return; settled = true; clearTimeout(kill); resolve({ file, status, out, problems: judgeNested({ out, status, error, timedOut, minTests, mustInclude }), counts: parseCounts(out) }) }
    let child
    try { child = spawnImpl(execPath, [...args, target], { env: { ...minimalEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { error = e; return finish(null) }
    kill = setTimeout(() => { timedOut = true; try { child.kill() } catch { /* already gone */ } }, timeoutMs)
    child.stdout?.on('data', (d) => { out += d }); child.stderr?.on('data', (d) => { out += d })
    child.on('error', (e) => { error = e; finish(null) })
    child.on('close', (code) => finish(code))
  })
}
