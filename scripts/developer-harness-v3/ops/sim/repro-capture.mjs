// D3.8 final remediation (NF-9) — capture a PRE-FIX REPRODUCTION with provenance. NOT production code, NOT part of CI.
//   node scripts/developer-harness-v3/ops/sim/repro-capture.mjs --commit <sha> --probe <file.mjs> [--probe ...] --out <prefix> [--from <literal> --to-root]
//
// It EXPORTS the named commit (git archive of scripts/developer-harness-v3 and docs/developer-harness-v3 — the repository, its index and its working tree are never touched), copies each probe into a SEPARATE
// directory with its hard-coded `file:///.../scripts/developer-harness-v3/` import root rewritten to the export, runs it with Node, and writes `<prefix>.json`: the probe's output together with the commit identity
// (head, tree), the probe file's own sha256, the exact command, the runtime and the platform. The exported tree is a faithful copy of the commit, so the artifact is a reproduction of THAT commit — it says nothing
// about any later one. The digest in the artifact detects accidental corruption only (see provenance.mjs).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { captureProvenance, sealArtifact } from './provenance.mjs'
import { resolveGit, trustedGit } from '../../authority/trusted-git.mjs'
import { systemTar } from './disposable-export.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

export function reproduce({ commit, probes, root = ROOT, rootLiteral = null }) {
  const g = resolveGit({ forbiddenRoots: [] }); if (!g.ok) throw new Error(`REPRO.${g.code}`)
  const head = trustedGit(g.exe, root, ['rev-parse', `${commit}^{commit}`]).toString().trim(); const tree = trustedGit(g.exe, root, ['rev-parse', `${commit}^{tree}`]).toString().trim()
  const work = mkdtempSync(path.join(os.tmpdir(), 'dh38-repro-')); const tarFile = path.join(work, 'export.tar'); const exportDir = path.join(work, 'export'); mkdirSync(exportDir)
  try {
    try { trustedGit(g.exe, root, ['archive', '--format=tar', '-o', tarFile, head, 'scripts/developer-harness-v3', 'docs/developer-harness-v3']) } catch { throw new Error('REPRO.ARCHIVE_FAILED') } // D3.9-R2 closeout: hardened (trustedGit), never a bare git process
    // relative paths from the work directory: a drive-letter colon in an absolute path is read as a remote host by some tar builds
    const x = spawnSync(systemTar(), ['-xf', 'export.tar', '-C', 'export'], { cwd: work, encoding: 'utf8' }); if (x.status !== 0) throw new Error(`REPRO.EXTRACT_FAILED:${String(x.stderr ?? '').slice(0, 120)}`)
    const exportUrl = `${pathToFileURL(exportDir).href}/scripts/developer-harness-v3/`; const results = []
    for (const probe of probes) {
      const src = readFileSync(probe, 'utf8'); const lit = rootLiteral ?? /file:\/\/\/[^'"`\s]*?scripts\/developer-harness-v3\//.exec(src)?.[0]
      if (!lit) throw new Error('REPRO.NO_IMPORT_ROOT_IN_PROBE')
      const copy = path.join(work, `probe-${results.length}.mjs`); writeFileSync(copy, src.split(lit).join(exportUrl))
      const r = spawnSync(process.execPath, [copy], { cwd: work, encoding: 'utf8', timeout: 300_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_NO_WARNINGS: '1' } })
      let parsed = null; try { parsed = JSON.parse(r.stdout) } catch { parsed = null }
      results.push({ probe: path.basename(probe), probe_sha256: sha256(readFileSync(probe)), exit_status: r.status, output: parsed ?? (r.stdout ?? '').slice(0, 6000), stderr_tail: (r.stderr ?? '').slice(-600) })
    }
    return { identity: { ok: true, head, tree, branch: null, clean: true, dirty_paths: [] }, results }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2); const val = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }; const probes = a.flatMap((x, i) => (x === '--probe' ? [a[i + 1]] : []))
  const commit = val('--commit'); const out = val('--out'); if (!commit || !probes.length || !out) { process.stderr.write('usage: repro-capture.mjs --commit <sha> --probe <file> [--probe <file>] --out <prefix>\n'); process.exit(2) }
  const startedAt = new Date().toISOString(); const { identity, results } = reproduce({ commit, probes })
  const prov = captureProvenance({ command: ['node', 'scripts/developer-harness-v3/ops/sim/repro-capture.mjs', ...a], kind: 'prior_candidate_reproduction', identity, startedAt, subject: 'PRE-FIX reproduction of the named commit (an export of it); NOT a result for any later candidate' })
  const sealed = sealArtifact(prov, { generated_by: 'D3.8 reproduction capture (SIMULATED evidence)', scope: `exported commit ${identity.head}; tree ${identity.tree}`, results })
  writeFileSync(`${out}.json`, JSON.stringify(sealed, null, 1)); process.stdout.write(`${JSON.stringify({ commit: identity.head, tree: identity.tree, probes: results.map((r) => ({ probe: r.probe, exit_status: r.exit_status })) })}\n`)
}
