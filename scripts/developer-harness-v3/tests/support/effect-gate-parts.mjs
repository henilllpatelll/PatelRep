// TEST-ONLY: the three older members of an effect gate (a real containment switch in a temporary directory, a restore seal gate that counts how often the reader is asked, a simulated exclusion).
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EmergencyContainment } from '../../orchestrator/containment/containment.mjs'
import { mintSimulatedExclusion } from '../../orchestrator/exclusion/trusted-exclusion.mjs'
import { RestoreSealGate } from '../../orchestrator/restore/restore-seal.mjs'

export function gateParts() {
  const d = mkdtempSync(path.join(os.tmpdir(), 'dh3-gate-')); EmergencyContainment.initialize(d); const file = path.join(d, 'kill-switch'); const x = mintSimulatedExclusion(); let asked = 0
  const sealGate = Object.assign(Object.create(RestoreSealGate.prototype), { ensure: async () => { asked += 1; return { ok: true } }, guard: () => ({ ok: true }) })
  return { containment: new EmergencyContainment({ file }), sealGate, exclusion: () => x, engage: () => writeFileSync(file, '{}'), asked: () => asked }
}
