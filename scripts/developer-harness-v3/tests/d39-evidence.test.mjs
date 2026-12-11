// D3.9 — evidence integrity for the mutation registry. SIMULATED; pure functions and the repository's own registry files, nothing external runs.
//
// ORIGINAL DEFECT (found while preparing D3.9 evidence): ops/sim/mutation-check.mjs reported `baseline === 0 && r.status !== 0 ? 'DETECTED' : 'SURVIVED'`. spawnSync reports status null for a suite KILLED by its
// timeout (or one that failed to spawn), and `null !== 0` is true, so an INTERRUPTED mutated run counted as a detection; a red baseline was reported as "SURVIVED". The D3.9 evidence rules require detected,
// undetected, invalid, interrupted and unexecuted mutations to be distinguished. FIX: classifyOutcome().
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MUTATIONS, allDetected, classifyOutcome, idOf } from '../ops/sim/mutation-check.mjs'
import { D39_MUTATIONS } from '../ops/sim/mutations-d39.mjs'
const HISTORICAL_D39_SHA256 = 'c788e9886e1703a2b750e49e8902d47bb3d2e668f0d9afc7046211662477cd92' // D3.9-R A8: computed from mutations-d39.mjs, which is byte-identical to candidate 4ea066a7 (git diff 4ea066a7 -- ops/sim/mutations-d39.mjs is empty)

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('classifyOutcome: only green-baseline + completed-red mutated is DETECTED; a killed / unspawnable mutated run is INTERRUPTED; a red or interrupted baseline is never a detection; none of those pass allDetected', () => {
  const ok = { status: 0 }; const red = { status: 1 }; const killed = { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) }; const noSpawn = { status: null, error: new Error('ENOENT') }
  assert.equal(classifyOutcome(ok, red), 'DETECTED'); assert.equal(classifyOutcome(ok, ok), 'SURVIVED')
  assert.equal(classifyOutcome(ok, killed), 'INTERRUPTED', 'a timeout is not a detection (previously DETECTED)'); assert.equal(classifyOutcome(ok, noSpawn), 'INTERRUPTED'); assert.equal(classifyOutcome(ok, { status: null }), 'INTERRUPTED')
  assert.equal(classifyOutcome(ok, { status: 1, error: new Error('x') }), 'INTERRUPTED', 'an error object always means the run did not complete normally')
  assert.equal(classifyOutcome(red, red), 'BASELINE_RED'); assert.equal(classifyOutcome(red, ok), 'BASELINE_RED'); assert.equal(classifyOutcome(killed, red), 'BASELINE_INTERRUPTED'); assert.equal(classifyOutcome(undefined, red), 'BASELINE_INTERRUPTED')
  for (const o of ['INTERRUPTED', 'BASELINE_RED', 'BASELINE_INTERRUPTED', 'SURVIVED']) assert.equal(allDetected([{ outcome: 'DETECTED' }, { outcome: o }], 2), false, o)
})

test('the D3.9 mutation set is pinned: M81 onward, contiguous after the D3.8 registry, every entry names an existing D3.9 suite, applies exactly once and changes its file', async () => {
  // the 98 definitions of the first D3.9 checkpoint (88cceafd: D3.8 M01-M80 + D3.9 M81-M98) are PINNED byte-for-byte; later definitions may only be APPENDED, contiguously
  // D3.9-R2 (intentional): the pin is taken over the HISTORICAL definitions (byte-identical files); the EFFECTIVE registry may differ only by RECORDED amendments (M45 since D3.9-R2), each quoting the historical tuple
  const { HISTORICAL_MUTATIONS: HIST, AMENDED_IDS: AM } = await import('../ops/sim/mutation-check.mjs')
  const pinned = createHash('sha256').update(JSON.stringify(HIST.slice(0, 98))).digest('hex'); assert.equal(pinned, '36d6757758697ecb65e7b1f99fda2bf238d935edc732e5a6aaf94a4d151b20cf', 'M01-M98 are unchanged since the first D3.9 checkpoint')
  for (let i = 0; i < 98; i += 1) if (JSON.stringify(MUTATIONS[i]) !== JSON.stringify(HIST[i])) assert.ok(AM.has(/^M\d+/.exec(MUTATIONS[i][0])[0]), `${MUTATIONS[i][0]}: only a recorded amendment may differ`)
  assert.ok(D39_MUTATIONS.length >= 18); const ids = D39_MUTATIONS.map(([l]) => idOf(l)); assert.deepEqual(ids, Array.from({ length: D39_MUTATIONS.length }, (_, i) => `M${81 + i}`))
  assert.deepEqual(MUTATIONS.slice(80, 80 + D39_MUTATIONS.length).map(([l]) => l), D39_MUTATIONS.map(([l]) => l), 'appended after the D3.8 registry, in order (labels never change, also when a definition is amended)')
  // D3.9-R A8 (intentional): the HISTORICAL definitions stay byte-identical (pinned below); what must apply to the CURRENT tree is the EFFECTIVE definition (historical, or its recorded amendment — mutation-amendments.mjs)
  assert.equal(createHash('sha256').update(JSON.stringify(D39_MUTATIONS)).digest('hex'), HISTORICAL_D39_SHA256, 'the historical D3.9 registry M81-M201 is unchanged since candidate 4ea066a7')
  for (const [label, rel, find, repl, suite] of MUTATIONS.slice(80, 80 + D39_MUTATIONS.length)) {
    assert.match(suite, /^d39-/, `${label}: protected by a D3.9 suite`); assert.ok(existsSync(path.join(V3, 'tests', `${suite}.test.mjs`)), `${label}: suite exists`)
    const src = readFileSync(path.join(V3, rel), 'utf8'); assert.equal(src.split(find).length - 1, 1, `${label}: find text occurs once in ${rel}`); assert.notEqual(find, repl)
  }
})
