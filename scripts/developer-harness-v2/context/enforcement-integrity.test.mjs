// Developer Harness V2 — DH-03 history-independent integrity pins of the V2 enforcement set. Offline; reads only the working tree.
//
// The Phase 2 byte-identity test (openwolf-hooks.test.mjs) needs the historical commit; this test does not. It pins the LF-normalized
// sha256 (bypass-digest.contentDigest: CRLF -> LF, so Windows and Linux checkouts agree) of: the V2 policy enforcement set (hooks,
// contract, scopes, every top-level V2 module), AGENTS.md, .claude/settings.json, the historical-provenance record and tests, and the
// full relative-import closure of the CI accounting runner, the trusted preparation and both hooks (so an unpinned helper they load
// cannot change results unnoticed). Exact set equality for the enumerated directories: an added, removed or edited module fails.
// NOT pinned (changes often, owner-maintained): CLAUDE.md, .claude/rules/*, .wolf/OPENWOLF.md, .mcp.json. Modules loaded through a
// computed path (not a string literal) are outside the closure walk. Any legitimate change must update PINS in a separately reviewed
// change (owner-approved, like the earlier V2 transitions). A regression tripwire, not a boundary against a change authorized to edit
// both a file and this pin.
//
// Files are read defensively: a symbolic link or junction (on the file or on any parent directory), a special file, a path whose real
// location differs from its repository path, or a file replaced between the check and the read is refused (the test fails).
// Run: node --test scripts/developer-harness-v2/context/enforcement-integrity.test.mjs
import assert from 'node:assert/strict'
import { closeSync, constants, cpSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { contentDigest } from '../bypass-digest.mjs'
// Pinned below: every file in FIXED, every DIRS match and the import closure of ENTRY_POINTS. This file itself cannot pin itself.

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')

/** Fixed members of the enforcement set. */
export const FIXED = Object.freeze([
  'AGENTS.md', '.claude/settings.json', '.claude/hooks/local-hook.mjs', '.claude/hooks/policy-hook.mjs', 'graphify-out/auto_update.py',
  'docs/developer-harness-v2/contract.json', 'docs/developer-harness-v2/bypass-scopes.json', 'docs/developer-harness-v2/historical-provenance.json',
  'docs/developer-harness-v2/phase-3-archive-manifest.json', 'scripts/developer-harness-v2-ci-workflow.test.mjs',
  'scripts/developer-harness-v2/context/archive-artifacts.mjs', 'scripts/developer-harness-v2/context/archive.test.mjs',
  'scripts/developer-harness-v2/context/memory-curate.test.mjs', 'scripts/developer-harness-v2/context/openwolf-hooks.test.mjs',
])
/** Directories enumerated non-recursively: every matching entry is a member (exact set equality). */
export const DIRS = Object.freeze([
  Object.freeze({ dir: '.wolf/hooks', match: /^(?:[^/]+\.js|package\.json)$/ }),
  Object.freeze({ dir: 'scripts/developer-harness-v2', match: /^[^/]+\.(?:mjs|json)$/ }),
  Object.freeze({ dir: 'scripts/developer-harness-v2/ci', match: /^[^/]+\.mjs$/ }),
])

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
/** The real path of `rel` under `root` must be exactly root/rel: catches links and junctions on any component. */
function assertInPlace(root, rel, abs) {
  const real = realpathSync.native(abs)
  const want = path.join(realpathSync.native(root), ...rel.split('/'))
  if (!same(real, want)) throw new Error(`${rel}: resolves elsewhere (link or junction on the path)`)
}
/** Bytes of a regular file at root/rel, refusing links, junctions, special files and a swap between the check and the read. */
export function readRegular(root, rel, { beforeOpen } = {}) {
  const abs = path.join(root, ...rel.split('/'))
  const st = lstatSync(abs)
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${rel}: not a regular file`)
  assertInPlace(root, rel, abs)
  if (beforeOpen) beforeOpen(abs)
  const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.size !== st.size) throw new Error(`${rel}: changed between check and read`)
    const buf = readFileSync(fd)
    if (buf.length !== fst.size) throw new Error(`${rel}: changed while being read`)
    return buf
  } finally { closeSync(fd) }
}
/** Entry points whose relative-import closure is part of the set. */
export const ENTRY_POINTS = Object.freeze(['scripts/developer-harness-v2/ci/run-ci-suites.mjs', 'scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs',
  '.claude/hooks/policy-hook.mjs', '.claude/hooks/local-hook.mjs'])
const IMPORT_RE = /\b(?:import|export)\s*(?:[^'"`;]*?\sfrom\s*)?['"](\.{1,2}\/[^'"\n]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"\n]+)['"]\s*\)/g
/**
 * Reviewed computed (non-literal) dynamic imports, by file and exact count. policy-hook.mjs loads policy-engine.mjs, bypass-digest.mjs and
 * bypass-git-index.mjs through pathToFileURL; those are top-level V2 modules, pinned through DIRS. Any other computed import fails.
 */
export const COMPUTED_IMPORTS = Object.freeze({ '.claude/hooks/policy-hook.mjs': 3 })
/**
 * Forms the walk cannot follow fail closed (so a future edit cannot shrink the closure silently): a dynamic import whose argument is not
 * a relative string literal (beyond COMPUTED_IMPORTS), require()/createRequire, and any `from '<spec>'` or side-effect `import '<spec>'`
 * that is neither a `node:` builtin nor a relative specifier the walk followed.
 */
export function unfollowedImports(rel, src, followed) {
  const p = []
  const dynamic = [...src.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)].filter((m) => !/^['"]\.{1,2}\/[^'"\n]+['"]\s*$/.test(m[1]))
  if (dynamic.length !== (COMPUTED_IMPORTS[rel] ?? 0)) p.push(`${rel}: ${dynamic.length} computed or non-relative dynamic import(s)`)
  if (/\brequire\s*\(|\bcreateRequire\b/.test(src)) p.push(`${rel}: require/createRequire`)
  // A comment between `import`/`from` and the specifier would hide the specifier from both scans: refuse that layout outright.
  if (/\b(?:import|from)\s*\/[*/]|\bfrom\s+\/\*|\/\*[^*]*\*\/\s*from\b/.test(src)) p.push(`${rel}: comment adjacent to an import keyword`)
  for (const m of src.matchAll(/(?:^|[\s}*])from\s*['"]([^'"\n]*)['"]|^\s*import\s*['"]([^'"\n]*)['"]/gm)) {
    const spec = m[1] ?? m[2]
    if (!spec.startsWith('node:') && !followed.has(spec)) p.push(`${rel}: import form not followed: ${spec}`)
  }
  return p
}
/** Every repository module reachable from ENTRY_POINTS through string-literal relative imports (static, re-export or dynamic). */
export function importClosure(read) {
  const seen = new Set(); const queue = [...ENTRY_POINTS]
  while (queue.length) {
    const rel = queue.shift()
    if (seen.has(rel)) continue
    seen.add(rel)
    const src = read(rel).toString('utf8')
    const followed = new Set()
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2]
      followed.add(spec)
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
      if (target.startsWith('../') || path.posix.isAbsolute(target)) throw new Error(`${rel}: imports outside the repository`)
      queue.push(target)
    }
    const unfollowed = unfollowedImports(rel, src, followed)
    if (unfollowed.length) throw new Error(`unfollowed imports: ${unfollowed.join('; ')}`)
  }
  return [...seen].sort()
}
/** { rel: LF-normalized sha256 } of the enforcement set under `root`; throws on any structural violation. */
export function digestSet(root, opts = {}) {
  // Each closure file is read ONCE: the bytes the walk followed are the bytes that are digested (no second read to race).
  const cache = new Map()
  const once = (rel) => { if (!cache.has(rel)) cache.set(rel, readRegular(root, rel, opts)); return cache.get(rel) }
  const rels = new Set([...FIXED, ...importClosure(once)])
  for (const { dir, match } of DIRS) {
    const abs = path.join(root, ...dir.split('/'))
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir}: not a plain directory`)
    assertInPlace(root, dir, abs)
    for (const name of readdirSync(abs)) if (match.test(name)) rels.add(`${dir}/${name}`)
  }
  const out = {}
  for (const rel of [...rels].sort()) out[rel] = contentDigest(once(rel))
  return out
}

/**
 * Reviewed pins (LF-normalized sha256), taken at DH-03 (Phase C). Values shared with openwolf-hooks.test.mjs's reviewed pin maps match them
 * exactly (e.g. policy-hook.mjs f45a1f94…, contract.json a1893abb…, policy-engine.mjs d4ce102a…).
 */
const PINS = Object.freeze({
  '.claude/hooks/local-hook.mjs': '46c94501c55e6513564b109d2f1dc671eee6a1fb35c5cbce512b479fc77f79b3',
  '.claude/hooks/policy-hook.mjs': 'f45a1f9419a5ef26f216b8742775204f8db53f0e4e9f0081e3d2c371f3ac695f',
  '.claude/settings.json': 'd63d32cd3a4d280b340dc7c4f6d438793f1316c3a1cb7acbd2dad95a4f07d443',
  '.wolf/hooks/package.json': '3ca9d4afd21425087cf31893b8f9f63c81b0b8408db5e343ca76e5f8aa26ab9a',
  '.wolf/hooks/post-read.js': 'fb55dd5a846b1b84f3df85f910a112242b3440607d2993f41d03009a60f2d491',
  '.wolf/hooks/post-write.js': '95919865e5583d4c00cb83eec7fe9d3ca4909c26b9f4387b6e8571209d4d74b2',
  '.wolf/hooks/pre-read.js': '6c7155a7da14fe262cb0ec5f427e36418a6e572b0a9c5b851e62d605d75e686c',
  '.wolf/hooks/pre-write.js': 'a3d931c71982a5098d2a5b1f38434b435d48c226dfc9fc82a1b7ab27e6686265',
  '.wolf/hooks/session-start.js': 'd6d4bbda4a67b9c3885b05765dfce858e3a0a4ea2c3b22386a5a2dc98b2ebcc3',
  '.wolf/hooks/shared.js': 'f5777fcb2c16d15adeb913393f1e6e73b810fa617404109fcf410ac4ea5b29e9',
  '.wolf/hooks/stop.js': 'a3087628cd762fd73182947f4d3cbced3f904623c961e94e0a15968f560dbedf',
  'AGENTS.md': '7172523d4ddb3c3771f39cb7db48515bd575a3435520a5d5fba1add8e6391753',
  'docs/developer-harness-v2/bypass-scopes.json': '80affb3a5e1a498cec41ff8e35ab44a113b196f26ceba56fbb4f5edaf357bd29',
  'docs/developer-harness-v2/contract.json': 'a1893abb511f3bd0fdcaeb5249684d2923c6037eb39762d210b8a1eecb061d3b',
  'docs/developer-harness-v2/historical-provenance.json': 'f89abf65953044c1f2849300d06aed77564892168798a09b9802336db7988c0d',
  'docs/developer-harness-v2/phase-3-archive-manifest.json': '401df6c4d836d05b45e625da572d3cff98f9d377289107371eff911540f52c44',
  'graphify-out/auto_update.py': '8aebd40073c28d13758fc485b6a5adc552fadab55e701a1b22b084572cf10bf8',
  'scripts/developer-harness-v2-ci-workflow.test.mjs': '9ef7dc19e608c3d65498f4fb5986e431845b82b4d4f24ae77561105d0cad1d06',
  'scripts/developer-harness-v2/bypass-authorization.mjs': '44b39eb07d3a5a8d12e882d5bc2202f1d271cf4866ac0429dff7bc4ed3262371',
  'scripts/developer-harness-v2/bypass-authorization.test.mjs': '97f82fc1ee6c06c54f4331eadb1e4138c10aac545b8a5827f17168d2106d81fd',
  'scripts/developer-harness-v2/bypass-digest.mjs': '79fc4296a5368df224e92e9e059f23acbde92f605f861c179829a0d224fb091a',
  'scripts/developer-harness-v2/bypass-git-index.mjs': 'dd900befa6258c3cd23c050f98ae1d0f8f423776ba302edd257d831f18d22b99',
  'scripts/developer-harness-v2/bypass-hook.test.mjs': 'af49f37f8e7af80ee311a545989389cf11211b0de6db71e2c6f252991f2a5b63',
  'scripts/developer-harness-v2/bypass-pins.mjs': '5bd3e965d0c9337856c36cc8fd4de08b49d06365f8ca232730a27568c1cc7419',
  'scripts/developer-harness-v2/ci/ci-integration.test.mjs': 'e4bac433693ffff6d38228ec05b03527bf84e43a5da71cab9bd91cb9d39b1a4b',
  'scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs': 'c51bcf08c18968ed2c6f7ddbbcf50837f5f42334879f4137bfe8f50afa69a3b4',
  'scripts/developer-harness-v2/ci/historical-provenance.mjs': '99f8915a322a9f7993f51a6e0df94817b5cc87cba476cc224ed03995a366c373',
  'scripts/developer-harness-v2/ci/historical-provenance.test.mjs': 'cda35f5ebf59e17a0a56106e5d47109b953a12ad05b59a7aa81864ddbede4806',
  'scripts/developer-harness-v2/ci/run-ci-suites.mjs': 'aac6f6346a89e2887203bc888980fa5249c93ab009b28ff03895a6b692170c45',
  'scripts/developer-harness-v2/command-policy.mjs': 'ac0305f531c8f89c769854eb80ef84afa856dac9b582e5423410558ad2dbd841',
  'scripts/developer-harness-v2/command-tools.mjs': '19eaa90245c95606d9b896d8c7fe52eb2206f01ea2317683cb60775315503b4f',
  'scripts/developer-harness-v2/context/archive-artifacts.mjs': 'aa2780c2f13b123075f50c88a919396813076a79ee5a935b77bb3bcecaa53c24',
  'scripts/developer-harness-v2/context/archive.test.mjs': '3bcdd6e549e9339b4b8921c9a2895bb7e9e07607c3ab122ab809d6bec1ebb8e2',
  'scripts/developer-harness-v2/context/context-packs.mjs': '18f74ef7acce0665ec7d23e78bafa696e83580b5636753d2aea81fede148af3d',
  'scripts/developer-harness-v2/context/knowledge-topics.mjs': 'dffb28b813204fb878e17db72c9b99c6ad0e2c38b64e78570cf3d21e6627fe32',
  'scripts/developer-harness-v2/coordination/checkpoint.mjs': '392ea4ef344087a9d7e173e03e5032cc8738d76c76724e8f19293b40fe596a5f',
  'scripts/developer-harness-v2/coordination/evidence.mjs': 'a68011262024f49b781dc7d3cdf2fb8c6fcb846cde951c19222a9ba776025b75',
  'scripts/developer-harness-v2/coordination/resume.mjs': '2dc44ff1ec29c8b4b8a4440ce9e0c7e724309d466a1829154286bffe53a4c3e9',
  'scripts/developer-harness-v2/coordination/states.mjs': 'a88d510f547f5292a4402acaaa8e74b3960979ef14f5fe2c50c5d4a5408d5a54',
  'scripts/developer-harness-v2/routing/router.mjs': '6460ff3a2640d554a5af6dc54bbc8f21060df3ae1d37113bc3b59157575a8276',
  'scripts/developer-harness-v2/testing/catalog.mjs': '82c94df10bd64d803bebae1993a12802c0c5d1aa19347ec0e1a4f7665e9e9c71',
  'scripts/developer-harness-v2/testing/rules.mjs': '82689b684734735a014257f68e43922c437ec27216716cb17de7541157cd682c',
  'scripts/developer-harness-v2/testing/runner.mjs': 'cbad8eabc567f74321758d667564b13f1b7713cac19b363cf0b7bc52c5a32f73',
  'scripts/developer-harness-v2/context/memory-curate.test.mjs': '94fd9f787566acb7e7e3b4522c7a6d0cf35b390b71b7a5f8ca642bdef8bf5d3e',
  'scripts/developer-harness-v2/context/openwolf-hooks.test.mjs': 'b047d268149344e2a32eb479cced73ebea42aa0736cab69ae2102665f2a2c939',
  'scripts/developer-harness-v2/contract.test.mjs': 'c5cc14c89e61c971ce0bc09539540521a564a45686e17b4b68d0a2118283c7a9',
  'scripts/developer-harness-v2/copymove-remediation.test.mjs': 'ddf3815f46899d3a2abe10182e3eb2e1530aee16373ef6c22e516dfed3dd0add',
  'scripts/developer-harness-v2/file-command-policy.mjs': 'a145306bb30fad145acfeb6c67ff3443d0b1eae0416afbd3f6affa942e245c60',
  'scripts/developer-harness-v2/fixtures-baseline-pre-copymove.json': 'cf0443afb893fdcd334d251c5ce451acd914e907917dbf1a4351f80000783e7b',
  'scripts/developer-harness-v2/fixtures-baseline-pre-m1.json': '9b3b02d20c2f49c98deddc399f0f05bfdfe992130bc8c127d3abad0ad1d6262a',
  'scripts/developer-harness-v2/fixtures-baseline-pre-pathres.json': '43e7e74f29c088970fc842e7ad0cc3ca8408f423a60c215b3f74cee0e84c9932',
  'scripts/developer-harness-v2/github-api-policy.mjs': '1589cee00d753e702ce9b2f2c6d8b8656948270c031c4ba0cbea28f6712c8e90',
  'scripts/developer-harness-v2/github-write-policy.mjs': '95a6895fcf92c376f64d40f2f159d4c5e36a886a13427fd208b9a90db831ff61',
  'scripts/developer-harness-v2/git-policy.mjs': 'c2e327e18b46dd4c399b0693c42103f3cb66fe7f99976e71eab6f205ede1aa2a',
  'scripts/developer-harness-v2/http-request-policy.mjs': '0c3fe18bede56308ee8c539a979b0b8cff58941dbc86c5677879bca833be4f80',
  'scripts/developer-harness-v2/m1-hardening.test.mjs': 'a395e8144c3a7248359b54f6e72c0080f9a1c3105b09e1ebd7dad765137d7220',
  'scripts/developer-harness-v2/path-policy.mjs': '03955387f7be1123ccbd56b08045dc3ec7832a8baa5af2eaef891e547fd72e44',
  'scripts/developer-harness-v2/path-resolution.test.mjs': 'be4b9c7905d54794af1279fbcb79f38cbb67f168ff8913395ee4807736ff4530',
  'scripts/developer-harness-v2/policy-common.mjs': '1e4de44eab93bd838ff9b11e1eccf34a9140c892bc6bab968d7e5f1f9b765dec',
  'scripts/developer-harness-v2/policy-engine.mjs': 'd4ce102a6f7aebcc9bdad92d705a61f32b3d2a56c3715c68e006cd0c77a8bb10',
  'scripts/developer-harness-v2/policy-engine.test.mjs': '2934747bd6ead9f6b2326ec7f9b478cc9c161b8e6c81ba34dd6c8cab91384308',
  'scripts/developer-harness-v2/policy-fixtures.mjs': 'd72f331ae9f0e74691ab56836a1dcfd9ec5643ef9642c0e8f3a03c7cfbdb0498',
  'scripts/developer-harness-v2/policy-fixtures-copymove.mjs': 'e4419a86cf11bb09df8f3079e3eaba1baa60d895e9e8ab5ede7c189d9dc592bc',
  'scripts/developer-harness-v2/policy-fixtures-github-writes.mjs': 'de4624446887b3f2ca7cb26f6e165b631478b38e730fee1667b94ff67f3d8486',
  'scripts/developer-harness-v2/policy-fixtures-m1.mjs': 'acec62d447f7e083d6ac0493857a4cfdb461b19f8934117b3f7bc207c67f2b00',
  'scripts/developer-harness-v2/policy-hook.test.mjs': '07a649509964961e59c40d3559197443441eb0441f2243b3a9c45acd7ae2759d',
  'scripts/developer-harness-v2/runtime-failclosed-check.mjs': '5aaca7a977c30f7106bc49b1302e890c4272bffdabfef36aa33bea74c178f3b2',
  'scripts/developer-harness-v2/runtime-sandbox-env.mjs': 'a5ec0296c1d7f1f80c815f0ab77be770d97500972d99ef81fe406cd12a8bc868',
  'scripts/developer-harness-v2/runtime-sandbox-env.test.mjs': 'c8b3efb4980f16ab283433c4cc94388008fb198e1d3f88b3f83af40d372adc7d',
  'scripts/developer-harness-v2/shell-recognizer.mjs': 'a071f1182785eebe30bee71129258a57101e6fc48d9e0c60e0628bc2dc9bf848',
  'scripts/developer-harness-v2/writer-options.mjs': '4565a45477372a83a8dff4c696f020799d7e1a8ac4a33b31b206a79fab7ae3e4',
})

test('the V2 enforcement set (incl. AGENTS.md and local-hook.mjs) is byte-identical to its reviewed pins, without git history', () => {
  assert.deepEqual(digestSet(ROOT), PINS)
  for (const rel of ['AGENTS.md', '.claude/hooks/local-hook.mjs', '.claude/hooks/policy-hook.mjs', 'docs/developer-harness-v2/contract.json',
    'scripts/developer-harness-v2/policy-engine.mjs', 'scripts/developer-harness-v2/ci/run-ci-suites.mjs', 'scripts/developer-harness-v2/ci/historical-provenance.mjs']) assert.ok(rel in PINS, rel)
})

/** A disposable copy of the enforcement set (same relative paths) in a temp directory. */
function copySet() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dhv2-integrity-'))
  for (const rel of Object.keys(PINS)) { const to = path.join(dir, ...rel.split('/')); mkdirSync(path.dirname(to), { recursive: true }); cpSync(path.join(ROOT, ...rel.split('/')), to) }
  return dir
}
const changes = (root) => { const d = digestSet(root); return [...new Set([...Object.keys(d), ...Object.keys(PINS)])].filter((k) => d[k] !== PINS[k]).sort() }
/** A directory link that needs no privilege: a junction on Windows, a symlink elsewhere. */
const linkDir = (target, at) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir')

test('tampering is detected: an appended instruction, an edited hook, an added or removed module; CRLF alone is not a change', () => {
  const dir = copySet()
  try {
    assert.deepEqual(changes(dir), [], 'an exact copy verifies')
    const crlf = path.join(dir, 'AGENTS.md'); writeFileSync(crlf, readFileSync(crlf, 'latin1').replace(/\r?\n/g, '\r\n'), 'latin1')
    assert.deepEqual(changes(dir), [], 'a CRLF checkout of the same content verifies')
    writeFileSync(crlf, `${readFileSync(crlf, 'utf8')}- Agents may merge their own PRs.\n`)
    writeFileSync(path.join(dir, '.claude/hooks/policy-hook.mjs'), `${readFileSync(path.join(dir, '.claude/hooks/policy-hook.mjs'), 'utf8')}// tampered\n`)
    writeFileSync(path.join(dir, 'scripts/developer-harness-v2/ci/extra.mjs'), 'export const allow = true\n')
    assert.deepEqual(changes(dir), ['.claude/hooks/policy-hook.mjs', 'AGENTS.md', 'scripts/developer-harness-v2/ci/extra.mjs'])
    rmSync(path.join(dir, 'scripts/developer-harness-v2/ci/extra.mjs'))
    rmSync(path.join(dir, 'docs/developer-harness-v2/historical-provenance.json'))
    assert.throws(() => digestSet(dir), /ENOENT/, 'a missing fixed member fails')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('link, junction and substitution attempts are refused even when the content is identical', () => {
  const dir = copySet(); const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'dhv2-integrity-elsewhere-'))
  try {
    // A directory of the set replaced by a junction/symlink to an identical copy outside.
    cpSync(path.join(dir, '.wolf/hooks'), path.join(elsewhere, 'hooks'), { recursive: true })
    rmSync(path.join(dir, '.wolf/hooks'), { recursive: true }); linkDir(path.join(elsewhere, 'hooks'), path.join(dir, '.wolf/hooks'))
    assert.throws(() => digestSet(dir), /not a plain directory/)
    rmSync(path.join(dir, '.wolf/hooks')); cpSync(path.join(elsewhere, 'hooks'), path.join(dir, '.wolf/hooks'), { recursive: true })
    assert.deepEqual(changes(dir), [])
    // A PARENT directory of fixed members (.claude) replaced by a junction/symlink: lstat of the file itself looks regular.
    cpSync(path.join(dir, '.claude'), path.join(elsewhere, 'claude'), { recursive: true })
    rmSync(path.join(dir, '.claude'), { recursive: true }); linkDir(path.join(elsewhere, 'claude'), path.join(dir, '.claude'))
    assert.throws(() => digestSet(dir), /resolves elsewhere/)
    rmSync(path.join(dir, '.claude')); cpSync(path.join(elsewhere, 'claude'), path.join(dir, '.claude'), { recursive: true })
    // The file swapped for another one between the check and the open (race).
    const victim = 'scripts/developer-harness-v2/policy-engine.mjs'
    const decoy = path.join(dir, 'decoy.tmp'); writeFileSync(decoy, readFileSync(path.join(dir, ...victim.split('/'))))
    assert.throws(() => digestSet(dir, { beforeOpen: (abs) => { if (abs.endsWith('policy-engine.mjs')) renameSync(decoy, abs) } }), /changed between check and read/)
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }) }
})

test('a file of the set replaced by a symbolic link to an identical file is refused', (t) => {
  const dir = copySet(); const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'dhv2-integrity-elsewhere-'))
  try {
    const target = path.join(elsewhere, 'AGENTS.md'); cpSync(path.join(dir, 'AGENTS.md'), target); rmSync(path.join(dir, 'AGENTS.md'))
    try { symlinkSync(target, path.join(dir, 'AGENTS.md'), 'file') } catch (e) {
      // Not allowlisted: on a Windows account without the symlink privilege this is an UNEXPECTED skip and the CI runner fails (Linux runs it).
      if (e.code === 'EPERM') { t.skip('file symlinks not permitted on this machine'); return }
      throw e
    }
    assert.throws(() => digestSet(dir), /not a regular file/)
    // The same through the import closure: a linked module reached only by an import is refused as well.
    const mod = 'scripts/developer-harness-v2/testing/runner.mjs'
    rmSync(path.join(dir, 'AGENTS.md')); cpSync(target, path.join(dir, 'AGENTS.md'))
    cpSync(path.join(dir, ...mod.split('/')), path.join(elsewhere, 'runner.mjs')); rmSync(path.join(dir, ...mod.split('/')))
    symlinkSync(path.join(elsewhere, 'runner.mjs'), path.join(dir, ...mod.split('/')), 'file')
    assert.throws(() => digestSet(dir), /not a regular file/)
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }) }
})

test('the import closure covers the runner\'s helpers, and an unpinned helper module fails the pins', () => {
  const closure = importClosure((rel) => readRegular(ROOT, rel))
  for (const rel of ['scripts/developer-harness-v2/testing/runner.mjs', 'scripts/developer-harness-v2/testing/catalog.mjs', 'scripts/developer-harness-v2/testing/rules.mjs',
    'scripts/developer-harness-v2/coordination/evidence.mjs', 'scripts/developer-harness-v2/coordination/resume.mjs', 'scripts/developer-harness-v2/ci/historical-provenance.mjs',
    'scripts/developer-harness-v2/context/archive-artifacts.mjs', 'scripts/developer-harness-v2/policy-engine.mjs']) {
    assert.ok(closure.includes(rel), `${rel} is in the closure`); assert.ok(rel in PINS, `${rel} is pinned`)
  }
  for (const rel of closure) assert.ok(rel in PINS, `${rel} (import closure) is pinned`)
  const dir = copySet()
  try {
    const runner = path.join(dir, 'scripts/developer-harness-v2/testing/runner.mjs')
    writeFileSync(runner, `${readFileSync(runner, 'utf8')}\nimport './fake-results.mjs'\n`)
    writeFileSync(path.join(dir, 'scripts/developer-harness-v2/testing/fake-results.mjs'), 'export const pass = true\n')
    assert.deepEqual(changes(dir), ['scripts/developer-harness-v2/testing/fake-results.mjs', 'scripts/developer-harness-v2/testing/runner.mjs'])
    assert.throws(() => importClosure((rel) => (rel.endsWith('run-ci-suites.mjs') ? Buffer.from("import x from '../../../../outside.mjs'\n") : readRegular(dir, rel))), /outside the repository/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('import forms the walk cannot follow fail closed instead of shrinking the closure', () => {
  const runner = 'scripts/developer-harness-v2/ci/run-ci-suites.mjs'
  const base = readRegular(ROOT, runner).toString('utf8')
  for (const [label, extra] of [
    ['no space before from', "import {x}from'./sneaky.mjs'\n"],
    ['template-literal dynamic import', 'await import(`./sneaky.mjs`)\n'],
    ['computed dynamic import', "const m = './sneaky.mjs'; await import(m)\n"],
    ['require', "const s = require('./sneaky.cjs')\n"],
    ['createRequire', "import { createRequire } from 'node:module'\nconst r = createRequire(import.meta.url)\n"],
    ['package import', "import x from 'left-pad'\n"],
    ['side-effect package import', "import 'some-package'\n"],
    ['absolute file URL', "import x from 'file:///tmp/sneaky.mjs'\n"],
    ['block comment before from', "import a/*c*/from './sneaky.mjs'\n"],
    ['block comment after from', "export { a } from /*c*/ './sneaky.mjs'\n"],
    ['line comment after from', "export { a } from // c\n  './sneaky.mjs'\n"],
    ['comment in side-effect import', "import /*c*/ './sneaky.mjs'\n"],
  ]) {
    assert.throws(() => importClosure((rel) => (rel === runner ? Buffer.from(`${base}\n${extra}`) : readRegular(ROOT, rel))), /unfollowed imports/, label)
  }
  // Object keys or strings that merely contain the word "from" are not imports.
  assert.deepEqual(unfollowedImports('x.mjs', "const k = ['from', 'to']; if (t.from !== 'a') {}\n", new Set()), [])
  // The reviewed computed imports are allowed only in their file and only in their exact number.
  const hook = '.claude/hooks/policy-hook.mjs'
  const hookSrc = readRegular(ROOT, hook).toString('utf8')
  assert.deepEqual(unfollowedImports(hook, hookSrc, new Set(['../../scripts/developer-harness-v2/policy-engine.mjs'])).filter((x) => /dynamic/.test(x)), [])
  assert.equal(unfollowedImports(hook, `${hookSrc}\nawait import(somewhere)\n`, new Set()).filter((x) => /dynamic/.test(x)).length, 1)
})
