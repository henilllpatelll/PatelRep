// Developer Harness V2 — DH-03 definition of the V2 enforcement set and its reviewed integrity pins (shared, side-effect free).
//
// ONE definition, two readers:
//   * context/enforcement-integrity.test.mjs (CI, the candidate's own copy): the working tree, read defensively from the filesystem;
//   * ci/trusted-provenance.mjs (Staging Candidate, trusted main's copy): the exact candidate commit, read as git objects.
// The set is: FIXED members, every DIRS match (non-recursive, exact set equality) and the full relative-import closure of
// ENTRY_POINTS. Digests are LF-normalized sha256 (bypass-digest.contentDigest: CRLF -> LF), i.e. NORMALIZED working-tree integrity,
// not literal byte identity: a CRLF checkout of the same content has the same digest. (Literal historical byte identity is a
// different fact, checked on raw git blobs by ci/historical-provenance.mjs.)
//
// ROOT_FILES define or check the pins and therefore cannot pin themselves: this module (it holds PINS) and the integrity test. They
// are excluded from the digested set; the trusted Staging Candidate verifier compares the candidate's copies with trusted main's
// copies instead, so a change to them is a protected change like any other (it needs a reviewed authorization on main).
// NOT pinned (changes often, owner-maintained): CLAUDE.md, .claude/rules/*, .wolf/OPENWOLF.md, .mcp.json, and the authorization
// register docs/developer-harness-v2/protected-transitions.json (only trusted main's copy of the register is ever read).
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { contentDigest } from '../bypass-digest.mjs'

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
  // DH-01 (Phase D): reviewed source of the user-level launch guard; the owner installs it from trusted main.
  Object.freeze({ dir: 'scripts/developer-harness-v2/launch-guard', match: /^[^/]+\.mjs$/ }),
])
/** Files that define or check the pins (cannot pin themselves); verified against trusted main's copies by the Staging Candidate. */
export const ROOT_FILES = Object.freeze(['scripts/developer-harness-v2/context/enforcement-integrity.test.mjs', 'scripts/developer-harness-v2/context/enforcement-set.mjs'])
/** The exact import specifiers of the root module reachable from an entry point (checked by the integrity test; its relative import is pinned). */
export const ROOT_FILE_IMPORTS = Object.freeze({ 'scripts/developer-harness-v2/context/enforcement-set.mjs': Object.freeze(['node:fs', 'node:path', '../bypass-digest.mjs']) })
/** Entry points whose relative-import closure is part of the set (the trusted Staging Candidate verifier included). */
export const ENTRY_POINTS = Object.freeze(['scripts/developer-harness-v2/ci/run-ci-suites.mjs', 'scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs',
  'scripts/developer-harness-v2/ci/trusted-provenance.mjs', '.claude/hooks/policy-hook.mjs', '.claude/hooks/local-hook.mjs'])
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
/**
 * Every repository module reachable from ENTRY_POINTS through string-literal relative imports (static, re-export or dynamic). A ROOT_FILE
 * is recorded when reached but not descended into: it is compared whole with trusted main's copy, and its own imports are pinned by
 * ROOT_FILE_IMPORTS (this module's source holds the walker's patterns, which a scan would misread as imports).
 */
export function importClosure(read) {
  const seen = new Set(); const queue = [...ENTRY_POINTS]
  while (queue.length) {
    const rel = queue.shift()
    if (seen.has(rel)) continue
    seen.add(rel)
    if (ROOT_FILES.includes(rel)) continue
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
/**
 * { rel: LF-normalized sha256 } of the enforcement set, from a reader: `read(rel)` returns the bytes of a regular file (throws for anything
 * else, including a missing file); `list(dir)` returns the entry names of a plain directory (throws otherwise). ROOT_FILES are walked
 * (their imports are part of the closure) but never digested here. Each file is read ONCE: the bytes the walk followed are the bytes
 * that are digested.
 */
export function enforcementSet({ read, list }) {
  const cache = new Map()
  const once = (rel) => { if (!cache.has(rel)) cache.set(rel, read(rel)); return cache.get(rel) }
  const rels = new Set([...FIXED, ...importClosure(once)])
  for (const { dir, match } of DIRS) for (const name of list(dir)) if (match.test(name)) rels.add(`${dir}/${name}`)
  for (const r of ROOT_FILES) rels.delete(r)
  const out = {}
  for (const rel of [...rels].sort()) out[rel] = contentDigest(once(rel))
  return out
}

// ── Filesystem reader (working tree) ──────────────────────────────────────────────────────────────────────────────────────────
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
function listPlainDir(root, dir) {
  const abs = path.join(root, ...dir.split('/'))
  const st = lstatSync(abs)
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir}: not a plain directory`)
  assertInPlace(root, dir, abs)
  return readdirSync(abs)
}
/** { rel: LF-normalized sha256 } of the enforcement set under `root` (working tree); throws on any structural violation. */
export const digestSet = (root, opts = {}) => enforcementSet({ read: (rel) => readRegular(root, rel, opts), list: (dir) => listPlainDir(root, dir) })
/** { rel: LF-normalized sha256 } of ROOT_FILES under `root` (working tree, defensive reads). */
export const rootDigests = (root) => Object.fromEntries(ROOT_FILES.map((rel) => [rel, contentDigest(readRegular(root, rel))]))

/**
 * Reviewed pins (LF-normalized sha256), taken at DH-03 (Phase C) and moved here unchanged by the Phase C follow-up. Values shared with
 * openwolf-hooks.test.mjs's reviewed pin maps match them exactly (e.g. policy-hook.mjs f45a1f94…, contract.json 73943d13…).
 * Phase 0.2 Phase E (owner-approved protected transition) re-pinned contract.json, policy-engine.mjs, bypass-authorization.mjs,
 * m1-hardening.test.mjs and openwolf-hooks.test.mjs; predecessors a1893abb…, d4ce102a…, 44b39eb0…, a395e814…, dd195b1a….
 * A legitimate change updates these pins in a separately reviewed, owner-approved commit; on Staging Candidate it additionally needs a
 * matching authorization in trusted main's docs/developer-harness-v2/protected-transitions.json.
 */
export const PINS = Object.freeze({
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
  'docs/developer-harness-v2/bypass-scopes.json': 'eb6af80a8a9cbf6d6d18a91f30fb83965971c01a12fb64204f12984a70caf4f7',
  'docs/developer-harness-v2/contract.json': '73943d13b1b0cba256fb8a8233e0b3ffe5e195e08b895f82dbc9dd24c5bf7803',
  'docs/developer-harness-v2/historical-provenance.json': 'f89abf65953044c1f2849300d06aed77564892168798a09b9802336db7988c0d',
  'docs/developer-harness-v2/phase-3-archive-manifest.json': '401df6c4d836d05b45e625da572d3cff98f9d377289107371eff911540f52c44',
  'graphify-out/auto_update.py': '8aebd40073c28d13758fc485b6a5adc552fadab55e701a1b22b084572cf10bf8',
  'scripts/developer-harness-v2-ci-workflow.test.mjs': '096dc1a776c7727d704a76363eb934de91bb289ca0ef2b766ecbd92edf2ae89a',
  'scripts/developer-harness-v2/bypass-authorization.mjs': '53148bb3ec461039034c6d2a6e3566620f007f8c059b148b1351862b15e05ff3',
  'scripts/developer-harness-v2/bypass-authorization.test.mjs': '97f82fc1ee6c06c54f4331eadb1e4138c10aac545b8a5827f17168d2106d81fd',
  'scripts/developer-harness-v2/bypass-digest.mjs': '79fc4296a5368df224e92e9e059f23acbde92f605f861c179829a0d224fb091a',
  'scripts/developer-harness-v2/bypass-git-index.mjs': 'dd900befa6258c3cd23c050f98ae1d0f8f423776ba302edd257d831f18d22b99',
  'scripts/developer-harness-v2/bypass-hook.test.mjs': 'af49f37f8e7af80ee311a545989389cf11211b0de6db71e2c6f252991f2a5b63',
  'scripts/developer-harness-v2/bypass-pins.mjs': '92b4523140d3fb0268aa9ae25e24a7f9e7d9a67c54c99f4f4e612ac053fb6d9a',
  'scripts/developer-harness-v2/ci/ci-integration.test.mjs': '7da2d0a517da39bc23422acb6610709f2c1866e19cb23989825c8e4e83538310',
  'scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs': 'c51bcf08c18968ed2c6f7ddbbcf50837f5f42334879f4137bfe8f50afa69a3b4',
  'scripts/developer-harness-v2/ci/historical-provenance.mjs': '6087ab27de4ce3312b2c6dd4d7a17bbb937e703cd703906839feb175b7210297',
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
  'scripts/developer-harness-v2/testing/catalog.mjs': '2c4e8fe0f5e8a170567c2551568028af6ef74975038c74d6a0115585a2731408',
  'scripts/developer-harness-v2/testing/rules.mjs': '82689b684734735a014257f68e43922c437ec27216716cb17de7541157cd682c',
  'scripts/developer-harness-v2/testing/runner.mjs': 'cbad8eabc567f74321758d667564b13f1b7713cac19b363cf0b7bc52c5a32f73',
  'scripts/developer-harness-v2/context/memory-curate.test.mjs': '193f2a0692c8d97f1d59be8a4ff3bee01a3dd839831755ce17483a777d5b3fb4',
  'scripts/developer-harness-v2/context/openwolf-hooks.test.mjs': '42c9fe33462a8fff64c7e88ab304760942e84f3ec14feabde4b65ce8e5317c95',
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
  'scripts/developer-harness-v2/m1-hardening.test.mjs': 'c6311052033bebeb07355dfc31bb5b29c17df3645b18d8522bd1c9fca635d604',
  'scripts/developer-harness-v2/path-policy.mjs': '03955387f7be1123ccbd56b08045dc3ec7832a8baa5af2eaef891e547fd72e44',
  'scripts/developer-harness-v2/path-resolution.test.mjs': 'be4b9c7905d54794af1279fbcb79f38cbb67f168ff8913395ee4807736ff4530',
  'scripts/developer-harness-v2/policy-common.mjs': '1e4de44eab93bd838ff9b11e1eccf34a9140c892bc6bab968d7e5f1f9b765dec',
  'scripts/developer-harness-v2/policy-engine.mjs': 'ab3fbeaf73b775f36eed3eeb4a0981b3c4a47a5a2b2802f092596ce2e6a6f52d',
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
  'scripts/developer-harness-v2/ci/historical-reads.test.mjs': '938d5fde987baa1fe22241f348d8081a644bc57949df99b1b225b8fd97912f35',
  'scripts/developer-harness-v2/ci/trusted-provenance.mjs': 'aa297143bd3e0d75a2afc3d3229e37b0d0f6c8647143618f9b73346da05997ba',
  'scripts/developer-harness-v2/ci/trusted-provenance.test.mjs': 'e7cd7f52ac233720752ade98246a3bc9c7c4a83f60b4d8c47bdbcc179ec999c0',
  'scripts/developer-harness-v2/ci/carry-forward.mjs': '914f531f67d216eae1eb624e3b7468edc256ba40f88a7b2ff16971e6f99d48dc',
  'scripts/developer-harness-v2/ci/carry-forward.test.mjs': 'b83d828cc8c3d52fb3c36fcc702506f6bf7917f06c54bd09b24643b82cb35714',
  'scripts/developer-harness-v2/ci/provenance-fixtures.mjs': '5aecb61ad6e7cc727cb283162ebe528162f5baa177bfde3f67d6236ce13226d5',
  'scripts/developer-harness-v2/launch-guard/patelrep-launch-guard.mjs': '109237c30659a041db28dc88956e29cc79f7f47f76e70ba08ec155c12b14c6f4',
  'scripts/developer-harness-v2/launch-guard/patelrep-launch-guard-hook.mjs': '8c4ed3524aa8f94ab23c5f50d7db0d0cadfff555855e075451917b8bfcf2fa18',
  'scripts/developer-harness-v2/launch-guard/patelrep-launch-guard.test.mjs': 'cec4254e0677c69b6480fbd15ab67888e4dd98bb68fca667250245478f1d7340',
  'scripts/developer-harness-v2/launch-guard/register-hooks.mjs': '2f9861ff09f832ce8b6481e094552a99f02bb91550eb4c097b09e903f2979329',
  'scripts/developer-harness-v2/launch-guard/register-hooks.test.mjs': '3bb0238ab4972bd38146550a7fb08d1a69b01e52a6e035a1649cfd3242500905',
})
