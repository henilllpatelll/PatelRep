// D3.8 evidence tool (NOT part of CI, NOT production code): proves each new SECURITY test detects its failure mode. It copies scripts/developer-harness-v3 + docs/developer-harness-v3 to a
// temp tree, applies ONE small defect at a time, runs the named test file and requires it to FAIL; the unmutated copy must PASS. The repository is never modified.
//   node scripts/developer-harness-v3/ops/sim/mutation-check.mjs [out.json]
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureProvenance, sealArtifact } from './provenance.mjs'
import { FINAL_MUTATIONS } from './mutations-final.mjs'
import { D39_MUTATIONS } from './mutations-d39.mjs'
import { D39R_MUTATIONS, D39R_SIGNATURES } from './mutations-d39r.mjs'
import { AMENDMENTS } from './mutation-amendments.mjs'
import { D39R2_AMENDMENTS } from './mutation-amendments-d39r2.mjs'
import { D39R2_MUTATIONS, D39R2_SIGNATURES, D39R2_SIGNATURE_ADDITIONS } from './mutations-d39r2.mjs'
import { EXPECTED_FAILURES } from './mutation-signatures.mjs'
import { GAMMA_MUTATIONS, GAMMA_SIGNATURES } from './mutations-gamma.mjs'
import { AUTHORITY_CONFIGS, resolveAuthorityConfig } from '../../orchestrator/sim/authority-state.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
/**
 * E-10: the files OUTSIDE the two copied trees that a mutation suite's import graph needs. PR-alpha's orchestrator/sim/sim-production.mjs imports the REAL workflow verifier
 * scripts/production-v3-request.mjs; without it 42 of the 49 suites failed to LOAD in the copy (ERR_MODULE_NOT_FOUND), so their mutations were BASELINE_RED (never verified) while the
 * in-place suites stayed green. Each file is copied byte-for-byte to the same relative path (its own imports resolve into the copied dh3 tree, so a mutated dh3 module is seen exactly as in
 * place); a missing one is refused before anything runs. tests/d38-ci-mutation-check pins this list to the suites' actual cross-tree imports.
 */
export const EXTERNAL_CLOSURE = Object.freeze(['scripts/production-v3-request.mjs'])
/** The HISTORICAL registry M01-M201 exactly as recorded (never edited; see mutation-amendments.mjs for recorded amendments). */
export const HISTORICAL_MUTATIONS = [
  ['M01 owner key pin removed', 'ops/owner/decision.mjs', "if (!this.ownerKeyIds.has(env.signature?.key_id))", "if (false && !this.ownerKeyIds.has(env.signature?.key_id))", 'd38-owner-decision'],
  ['M02 stale-state re-verification removed', 'ops/owner/decision.mjs', "if (t.state_revision !== ch.state_revision || t.fencing_token !== ch.fencing_token || d.blocker_ref !== ch.blocker_ref) throw new Refuse('OWNER.STALE_STATE')", "", 'd38-owner-decision'],
  ['M03 restore-epoch binding removed', 'ops/owner/decision.mjs', "if (ch.restore_epoch !== restoreEpoch(L)) problems.push('OWNER.CHALLENGE_PREDATES_RESTORE')", "", 'd38-owner-decision'],
  ['M04 DB-level owner-action enforcement disabled', 'orchestrator/ledger/schema-v6.mjs', "(SELECT value FROM meta WHERE key = 'ops:owner_decision_enforced') = '1'\n  AND NOT EXISTS", "(SELECT value FROM meta WHERE key = 'ops:owner_decision_enforced') = '2'\n  AND NOT EXISTS", 'd38-owner-decision'],
  ['M05 challenge single-consumption guard removed', 'ops/owner/decision.mjs', "if (ch.status !== 'open') throw new Refuse(`OWNER.CHALLENGE_NOT_OPEN:${ch.status}`)", "", 'd38-owner-decision'],
  ['M06 Telegram private-chat check removed', 'ops/telegram/bot.mjs', "if (msg.chat?.type !== 'private' || msg.chat.id !== this.ownerChatId || msg.chat.id !== msg.from.id) return", "if (false) return", 'd38-telegram'],
  ['M07 Telegram duplicate suppression removed', 'ops/telegram/bot.mjs', "if (prior.status !== 'accepted') return 'duplicates'", "", 'd38-telegram'],
  ['M08 callback MAC not checked', 'ops/telegram/bot.mjs', "return want.length === got.length && timingSafeEqual(want, got) ? m[1] : null", "return m[1]", 'd38-telegram'],
  ['M09 dashboard Host check removed', 'ops/dashboard/server.mjs', "if (!allowed.hosts.has(String(req.headers.host ?? '').toLowerCase()))", "if (false)", 'd38-dashboard'],
  ['M10 dashboard CSRF check removed', 'ops/dashboard/server.mjs', "if (!sessions.checkCsrf(sid, b.form.get('csrf')))", "if (false)", 'd38-dashboard'],
  ['M11 HTML escaping removed', 'ops/redact.mjs', "export const escapeHtml = (x) => String(x ?? '').replace(", "export const escapeHtml = (x) => String(x ?? '').replace(/^$/, '').replace(/a^/g, ''); const _unused = (x) => String(x ?? '').replace(", 'd38-dashboard'],
  ['M12 ambiguous resend cap raised', 'ops/notify/delivery.mjs', "maxAmbiguousResends: 1", "maxAmbiguousResends: 100", 'd38-notify'],
  ['M13 restart treats `sending` as unsent', 'ops/notify/delivery.mjs', "SET state='ambiguous', last_code='RESTART_DURING_SEND', next_attempt_at=?, updated_at=? WHERE transport='telegram' AND state='sending'\").run(now + this.cfg.ambiguousHoldMs, now)", "SET state='pending', last_code='RESTART', next_attempt_at=?, updated_at=? WHERE transport='telegram' AND state='sending'\").run(now, now)", 'd38-notify'],
  ['M14 an unusable (paused / down) transport still sends', 'ops/notify/delivery.mjs', "if (!usable(readHealth(L), now)) {", "if (false) {", 'd38-notify'],
  ['M15 fan-out idempotence removed', 'ops/notify/fanout.mjs', "if (prior) return { ok: true, duplicate: true, state: prior.state, audience: prior.audience }", "", 'd38-notify'],
  ['M16 invalidated evidence shown as current', 'ops/projection/tasks.mjs', "if (row.invalidated_at !== null) return 'invalidated'", "", 'd38-projection'],
  ['M17 unmeasured utilization leaks', 'ops/projection/tasks.mjs', "utilization: measured ? d.utilization : null, renew", "utilization: d.utilization, renew", 'd38-projection'],
  ['M18 secret redaction disabled', 'ops/redact.mjs', "for (const re of VALUE_PATTERNS) s = s.replace(re, REDACTED)", "", 'd38-projection'],
  ['M19 crash mid-job not counted', 'ops/maintenance.mjs', "this.#finish(j, s, { ok: false, code: 'JOB.INTERRUPTED' }, false); n += 1", "n += 1", 'd38-maintenance'],
  ['M20 job error message kept', 'ops/maintenance.mjs', "`JOB.THREW:${clean(e?.code ?? 'ERROR')}`", "`JOB.THREW:${clean(e?.message)}`", 'd38-maintenance'],
  // ---- D3.8 remediation controls (numbered after the original 20; each defect makes the NAMED remediation suite fail)
  ['M21 V7 database owner-authorization triggers disabled', 'orchestrator/ledger/schema-v7.mjs', "const ENF = \"(SELECT value FROM meta WHERE key = 'ops:owner_decision_enforced') = '1'\"", "const ENF = \"(SELECT value FROM meta WHERE key = 'ops:owner_decision_enforced') = '2'\"", 'd38-rem-owner'],
  ['M22 engine resume needs no authenticated owner action', 'orchestrator/suspension.mjs', "if (typeof ownerActionId !== 'string' || !ownerActionId || typeof L.ownerActionVerifier !== 'function' || L.ownerActionVerifier(taskId, ownerActionId) !== true) return { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] }", "", 'd38-rem-owner'],
  ['M23 start-up fails OPEN without a decision verifier', 'ops/controller-start.mjs', ": installDenyAll(L, 'NO_OWNER_DECISIONS_CONFIGURED')", ": { enforced: true, mode: 'enforcing' }", 'd38-rem-owner'],
  ['M24 duplicate acknowledgement ignores the envelope digest', 'ops/owner/decision.mjs', "if (!same) throw new Refuse('OWNER.DUPLICATE_ENVELOPE_MISMATCH')", "", 'd38-rem-owner'],
  ['M25 owner-key revocation not enforced', 'ops/owner/decision.mjs', "if (this.L.meta(REVOKED(env.signature.key_id))) throw new Refuse('OWNER.KEY_REVOKED')", "", 'd38-rem-owner'],
  ['M26 challenge consumable without real evidence', 'orchestrator/ledger/schema-v7.mjs', 'AND NOT EXISTS (SELECT 1 FROM evidence e WHERE e.evidence_id = NEW.evidence_id', 'AND NOT EXISTS (SELECT 1 FROM evidence e WHERE 1 = 1 OR e.evidence_id = NEW.evidence_id', 'd38-rem-owner'],
  ['M27 maintenance circuit terminal again', 'ops/maintenance.mjs', "      if (now < s.circuit_opened_at + this.#cooldown(s.circuit_opens)) return { run: false, why: 'CIRCUIT_OPEN' }", "      if (s.circuit_opens > 5) return { run: false, why: 'CIRCUIT_TERMINAL' }\n      if (now < s.circuit_opened_at + this.#cooldown(s.circuit_opens)) return { run: false, why: 'CIRCUIT_OPEN' }", 'd38-rem-maintenance'],
  ['M28 a failing verdict counts as approval', 'ops/projection/tasks.mjs', "counts_as_approval: status === 'usable' && applicability !== 'other_candidate' && outcome === 'satisfying'", "counts_as_approval: status === 'usable' && applicability !== 'other_candidate'", 'd38-rem-projection'],
  ['M29 owner-held task not resolvable', 'ops/owner/challenge.mjs', "export const isOwnerBlocked = (t) => t.state === 'blocked' || t.lifecycle?.owner_hold === true", "export const isOwnerBlocked = (t) => t.state === 'blocked'", 'd38-rem-projection'],
  ['M30 maintenance pass reported as engine progression', 'ops/projection/system.mjs', "const e = comp.engine; const bad", "const e = comp.engine.status === 'unknown' ? comp.maintenance : comp.engine; const bad", 'd38-rem-maintenance'],
  ['M31 a transport never declared down after repeated failures', 'ops/notify/health.mjs', "const down = trial || failures >= maxAttempts || now - started >= cfg.outageWindowMs || DOWNISH.includes(h.state)", "const down = trial || DOWNISH.includes(h.state)", 'd38-rem-notify'],
  ['M32 consolidation absorbs into already-SENT leads', 'ops/notify/fanout.mjs', "const live = cls.group_key === BILLING_GROUP ? BILLING_LIVE : UNSENT", "const live = BILLING_LIVE", 'd38-rem-notify'],
  ['M33 a critical event is suppressed over budget', 'ops/notify/fanout.mjs', "if (!isCritical(cls.severity)) {", "if (true) {", 'd38-rem-notify'],
  ['M34 recovery summary never produced', 'ops/notify/recovery.mjs', "if (h.summary_due === 1) {", "if (false) {", 'd38-rem-notify'],
  ...FINAL_MUTATIONS, // D3.8 final targeted remediation (M35-M80)
  ...D39_MUTATIONS, // D3.9 bounded engineering (M81-)
]
const sha = (s) => createHash('sha256').update(s).digest('hex')
/** D3.9-R A8: apply RECORDED amendments. Each must quote its historical tuple EXACTLY and keep its label and suite; anything else throws (no silent redefinition). */
export function applyAmendments(hist, amendments) {
  const byId = new Map(hist.map((m, i) => [/^(M\d+)/.exec(m[0])[1], i])); const out = hist.map((m) => [...m])
  for (const a of amendments) {
    const i = byId.get(a.id); if (i === undefined) throw new Error(`MUTATION.AMENDMENT_UNKNOWN_ID:${a.id}`)
    if (JSON.stringify(hist[i]) !== JSON.stringify(a.original)) throw new Error(`MUTATION.AMENDMENT_ORIGINAL_MISMATCH:${a.id}`)
    if (a.amended[0] !== a.original[0] || a.amended[4] !== a.original[4] || typeof a.reason !== 'string' || a.reason.length < 20) throw new Error(`MUTATION.AMENDMENT_INVALID:${a.id}`)
    out[i] = [...a.amended]
  }
  return out
}
/** Signature amendments (a test title changed by D3.9-R; the defect and the test are the same). Recorded, never silent. */
export const SIGNATURE_AMENDMENTS = Object.freeze({
  M152: Object.freeze({ expected: ['trusted runtime: the pinned Node version AND executable (path + raw-byte sha256)'], reason: 'the d39-trusted-controls runtime test was renamed by D3.9-R A5 (positive allowlists, executable digest); same test, same assertion on the closure digest' }),
  M153: Object.freeze({ expected: ['trusted runtime: the pinned Node version AND executable (path + raw-byte sha256)'], reason: 'same test renamed by D3.9-R A5; the forbidden-name assertions are unchanged' }),
  M154: Object.freeze({ expected: ['trusted runtime: the pinned Node version AND executable (path + raw-byte sha256)'], reason: 'same test renamed by D3.9-R A5; the Node-version assertion is unchanged' }),
  M194: Object.freeze({ expected: ['D3.9-R A3 defense in depth: when the external witness is REPLACED by a fresh one'], reason: 'M194: the ledger-side head memory is no longer the FIRST check in the historical test (the external witness answers first since D3.9-R A3); the invariant is exercised by the defense-in-depth test with a replaced witness. Declared AFTER the D3.9-R checkpoint-2 incremental run showed UNRELATED_FAILURE (the test existed before that run); must be re-verified by the next run' }),
  M195: Object.freeze({ expected: ['D3.9-R A3 defense in depth: when the external witness is REPLACED by a fresh one'], reason: 'M195: the ledger-side head memory is no longer the FIRST check in the historical test (the external witness answers first since D3.9-R A3); the invariant is exercised by the defense-in-depth test with a replaced witness. Declared AFTER the D3.9-R checkpoint-2 incremental run showed UNRELATED_FAILURE (the test existed before that run); must be re-verified by the next run' }),
  M196: Object.freeze({ expected: ['D3.9-R A3 defense in depth: when the external witness is REPLACED by a fresh one'], reason: 'M196: the ledger-side head memory is no longer the FIRST check in the historical test (the external witness answers first since D3.9-R A3); the invariant is exercised by the defense-in-depth test with a replaced witness. Declared AFTER the D3.9-R checkpoint-2 incremental run showed UNRELATED_FAILURE (the test existed before that run); must be re-verified by the next run' }),
  M197: Object.freeze({ expected: ['D3.9-R A3 defense in depth: when the external witness is REPLACED by a fresh one'], reason: 'M197: the ledger-side head memory is no longer the FIRST check in the historical test (the external witness answers first since D3.9-R A3); the invariant is exercised by the defense-in-depth test with a replaced witness. Declared AFTER the D3.9-R checkpoint-2 incremental run showed UNRELATED_FAILURE (the test existed before that run); must be re-verified by the next run' }),
})
/** The EFFECTIVE registry: the historical definitions with the recorded amendments applied, then the D3.9-R set (M202-). */
// D3.9-R2: a SECOND recorded amendment layer (mutation-amendments-d39r2.mjs) for anchors D3.9-R2 rewrote; each quotes the EFFECTIVE tuple it replaces (provenance chain: historical -> D3.9-R -> D3.9-R2)
// D3.9-R2 (doc 71): the new D3.9-R2 set (M265-) is appended AFTER the amendment layers (no amendment can target it)
export const MUTATIONS = [...applyAmendments([...applyAmendments(HISTORICAL_MUTATIONS, AMENDMENTS), ...D39R_MUTATIONS], D39R2_AMENDMENTS), ...D39R2_MUTATIONS, ...GAMMA_MUTATIONS] // Gamma (C-10): appended after D3.9-R2, never amending a historical entry
export const AMENDED_IDS = Object.freeze(new Set([...AMENDMENTS.map((a) => a.id), ...D39R2_AMENDMENTS.map((a) => a.id)]))
/** The expected failure signature of a mutation id (declared before any run). */
export const expectedFor = (id) => {
  const base = SIGNATURE_AMENDMENTS[id]?.expected ?? EXPECTED_FAILURES[id] ?? D39R_SIGNATURES[id] ?? D39R2_SIGNATURES[id] ?? GAMMA_SIGNATURES[id] ?? null
  return base && D39R2_SIGNATURE_ADDITIONS[id] ? Object.freeze([...base, ...D39R2_SIGNATURE_ADDITIONS[id]]) : base // closeout (doc 72 §3): additive only — the original signature stays first and unchanged
}
const LOAD_FAILURE = /ERR_MODULE_NOT_FOUND|Cannot find module|does not provide an export named|ERR_INVALID_ARG|(SyntaxError[\s\S]{0,400}(compileSourceTextModule|ModuleLoader|ModuleJob))/
/**
 * D3.9-R A8 (SEC-10 / EVD-3) — the STRENGTHENED classification. A nonzero exit alone is never a detection:
 *   BASELINE_INTERRUPTED / BASELINE_RED   the unmodified control did not pass (nothing about the mutation is known)
 *   INTERRUPTED                           the mutated run was killed (timeout / signal)
 *   INFRASTRUCTURE_FAILURE                the mutated run could not be spawned (or errored for a reason other than a timeout)
 *   SURVIVED                              the mutated suite passed
 *   INVALID_MUTATION                      the mutated code did not load (syntax / module error) or the suite failed only at file level
 *   DETECTED                              at least one EXPECTED test (the intended invariant) failed
 *   UNRELATED_FAILURE                     the suite failed, but none of the expected tests
 *   UNSIGNED_FAILURE                      the suite failed and the mutation has no declared signature (never counted as detected)
 */
/**
 * D3.9-R2 (N-10) — the STRENGTHENED intended-failure match:
 *   * a failing test counts only when its title EQUALS a declared signature or starts with it AND that signature names exactly ONE test of the suite (`titles`, read from the unmutated run) — a prefix shared by several
 *     tests is AMBIGUOUS_SIGNATURE (never a detection); the former reverse match (a short failing name that prefixes the signature) is gone;
 *   * the intended test must fail BY AN ASSERTION (`causes`, parsed from the reporter): an expected test that failed only through a TypeError / ReferenceError / timeout / loader or any other non-assertion error is
 *     INCIDENTAL_FAILURE, never a detection; other tests failing beside it are recorded as COLLATERAL (the detection stands, the count is reported).
 * Without `titles` / `causes` (unit use) the respective check is not applied.
 */
export function classifyMutation({ baseline, mutated, expected, failing = [], stdout = '', titles = null, causes = null }) {
  const legacy = classifyOutcome(baseline, mutated)
  if (legacy === 'BASELINE_INTERRUPTED' || legacy === 'BASELINE_RED') return legacy
  if (legacy === 'INTERRUPTED') return mutated?.signal || /ETIMEDOUT/.test(String(mutated?.error?.code ?? mutated?.error ?? '')) || (!mutated?.error && mutated?.status == null) ? 'INTERRUPTED' : 'INFRASTRUCTURE_FAILURE'
  if (legacy === 'SURVIVED') return 'SURVIVED'
  const fileLevelOnly = failing.length === 0 || failing.every((n) => /\.test\.mjs$/.test(n))
  if (LOAD_FAILURE.test(stdout) || fileLevelOnly) return 'INVALID_MUTATION'
  if (!Array.isArray(expected) || expected.length === 0) return 'UNSIGNED_FAILURE'
  const intended = intendedFailures({ expected, failing, titles })
  if (!intended.length) return failing.some((n) => expected.some((e) => matchesSignature(n, e))) ? 'AMBIGUOUS_SIGNATURE' : 'UNRELATED_FAILURE'
  return !causes || intended.some((n) => causes.get(n) === 'assertion') ? 'DETECTED' : 'INCIDENTAL_FAILURE'
}
export const matchesSignature = (n, e) => n === e || n.startsWith(e)
/** The failing tests that are the INTENDED ones: matching a signature that names exactly one title of the suite (when the titles are known). */
export function intendedFailures({ expected, failing, titles = null }) {
  const unique = (e) => !Array.isArray(titles) || titles.filter((t) => matchesSignature(t, e)).length === 1
  return failing.filter((n) => expected.some((e) => matchesSignature(n, e) && unique(e)))
}
const TITLE_LINE = /^\s*[✔✖] (.+?) \(\d+(?:\.\d+)?ms\)(?: # .*)?$/
/** Every test title the spec reporter printed (passing and failing), truncated like the failing names. */
export const titlesOf = (out) => [...new Set(String(out ?? '').split(/\r?\n/).map((l) => TITLE_LINE.exec(l)?.[1]?.slice(0, 140)).filter(Boolean))]
/** title -> 'assertion' | 'incidental' | 'error': the class of the FIRST error the reporter printed under each failing test. */
export function failureCauses(out) {
  const causes = new Map(); let cur = null
  for (const l of String(out ?? '').split(/\r?\n/)) {
    const m = /^\s*✖ (.+?) \(\d+(?:\.\d+)?ms\)$/.exec(l); if (m) { cur = m[1].slice(0, 140); continue }
    if (cur === null || causes.has(cur)) continue
    const e = /^\s+\[?([A-Za-z]*Error)\b(?: \[([A-Z_]+)\])?/.exec(l); if (!e) continue
    causes.set(cur, e[1] === 'AssertionError' || e[2] === 'ERR_ASSERTION' ? 'assertion' : /^(TypeError|ReferenceError|RangeError|SyntaxError|EvalError|URIError)$/.test(e[1]) || /^ERR_(TEST_FAILURE|MODULE|REQUIRE|IMPORT|UNKNOWN_FILE)/.test(e[2] ?? '') ? 'incidental' : 'error')
  }
  return causes
}
export const OUTCOMES = Object.freeze(['DETECTED', 'SURVIVED', 'INVALID_MUTATION', 'UNRELATED_FAILURE', 'UNSIGNED_FAILURE', 'INFRASTRUCTURE_FAILURE', 'INTERRUPTED', 'BASELINE_RED', 'BASELINE_INTERRUPTED', 'NOT_APPLIED', 'AMBIGUOUS_MATCH', 'NOT_EXECUTED', 'AMBIGUOUS_SIGNATURE', 'INCIDENTAL_FAILURE'])

/**
 * D3.9 evidence integrity: classify ONE mutation run. Only a suite that ran to completion GREEN unmutated and ran to completion RED mutated is DETECTED. A run killed by the timeout or failing to spawn (status null /
 * error) is INTERRUPTED — previously `null !== 0` counted it as DETECTED. A red or interrupted baseline proves nothing about the mutation (BASELINE_RED / BASELINE_INTERRUPTED; previously reported as SURVIVED).
 * @param {{status:number|null, error?:unknown}} baseline  @param {{status:number|null, error?:unknown}} mutated  @returns {'DETECTED'|'SURVIVED'|'INTERRUPTED'|'BASELINE_RED'|'BASELINE_INTERRUPTED'}
 */
export function classifyOutcome(baseline, mutated) {
  const interrupted = (r) => !r || r.status === null || r.status === undefined || Boolean(r.error)
  if (interrupted(baseline)) return 'BASELINE_INTERRUPTED'
  if (baseline.status !== 0) return 'BASELINE_RED'
  if (interrupted(mutated)) return 'INTERRUPTED'
  return mutated.status !== 0 ? 'DETECTED' : 'SURVIVED'
}

/** A mutation's id is the leading `M<digits>` of its label (never a fixed-width slice: M100 must not collide with M10). */
export const idOf = (label) => /^(M\d+)\b/.exec(label)?.[1] ?? null
/**
 * D3.8 CI-4: a mutation SELECTION must never be vacuous. `null` = every mutation. Otherwise a non-empty, comma-separated list of ids that each exist in the registry, with no duplicates and no blanks; anything else is a
 * problem and NOTHING runs (an empty or unmatched selection used to run zero mutations and exit 0, i.e. report success for work that was never done).
 * @param {string|string[]|null} sel  @param {Array} all  @returns {{ok:boolean, only:string[]|null, problems:string[]}}
 */
export function parseSelection(sel, all = MUTATIONS) {
  if (sel === null || sel === undefined) return { ok: true, only: null, problems: [] }
  const ids = Array.isArray(sel) ? sel : String(sel).split(','); const known = new Set(all.map(([l]) => idOf(l))); const problems = []
  if (ids.length === 0 || ids.every((x) => String(x).trim() === '')) return { ok: false, only: [], problems: ['MUTATION.SELECTION_EMPTY'] }
  const seen = new Set()
  for (const raw of ids) {
    const id = String(raw).trim()
    if (id === '') problems.push('MUTATION.SELECTION_BLANK_ENTRY')
    else if (!/^M\d{2,4}$/.test(id)) problems.push(`MUTATION.SELECTION_INVALID_ID:${id.slice(0, 20)}`)
    else if (!known.has(id)) problems.push(`MUTATION.SELECTION_UNKNOWN_ID:${id}`)
    else if (seen.has(id)) problems.push(`MUTATION.SELECTION_DUPLICATE_ID:${id}`)
    seen.add(id)
  }
  return { ok: problems.length === 0, only: problems.length === 0 ? [...seen] : ids.map((x) => String(x).trim()), problems }
}
/** @returns {boolean} true ONLY when something ran: at least one result, exactly the selected mutations, and every one of them DETECTED. An empty result set is never a success. */
export const allDetected = (results, expected) => Array.isArray(results) && results.length > 0 && results.length === expected && results.every((r) => r.outcome === 'DETECTED')

/** The authority configuration the LAST run() used (resolved from the copied tree's digest-recognized state, or the validated explicit value). */
let LAST_RUN_CONFIG = null
export const authorityConfigOf = () => LAST_RUN_CONFIG
/** @param {string[]|null} only mutation ids (e.g. ['M21']); null runs EVERY mutation. An invalid selection throws before anything is copied or run. */
export function run(only = null, { authorityConfig } = {}) {
  const sel = parseSelection(only, MUTATIONS); if (!sel.ok) throw new Error(`MUTATION.SELECTION_INVALID: ${sel.problems.join(',')}`)
  // D3.9-F1 (doc 76 §7): the suites' authority configuration is EXPLICIT: a validated `authorityConfig` is the only variable added to the child environment; absent, the suites resolve it from the digest-recognized state of the
  // copied tree (an integrated checkout is `integrated`, never an implicit P8). The resolved configuration is returned by authorityConfigOf() for the sealed record.
  if (authorityConfig !== undefined && !AUTHORITY_CONFIGS.includes(authorityConfig)) throw new Error(`AUTHORITY_CONFIG.UNKNOWN:${String(authorityConfig).slice(0, 20)}`)
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dh38-mut-')); const base = path.join(tmp, 'scripts/developer-harness-v3'); const results = []
  try {
    cpSync(path.join(ROOT, 'scripts/developer-harness-v3'), base, { recursive: true }); cpSync(path.join(ROOT, 'docs/developer-harness-v3'), path.join(tmp, 'docs/developer-harness-v3'), { recursive: true })
    for (const f of EXTERNAL_CLOSURE) { const src = path.join(ROOT, f); if (!existsSync(src)) throw new Error(`MUTATION.EXTERNAL_CLOSURE_MISSING:${f}`); cpSync(src, path.join(tmp, f)) } // E-10
    const resolved = resolveAuthorityConfig({ root: tmp, requested: authorityConfig }); if (!resolved.ok) throw new Error(`AUTHORITY_CONFIG.REFUSED:${resolved.code}`)
    const testEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_NO_WARNINGS: '1', ...(authorityConfig !== undefined ? { DH3_AUTHORITY_CONFIG: authorityConfig } : {}) }
    const test = (name) => spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-timeout=90000', '--test-concurrency=1', path.join(base, `tests/${name}.test.mjs`)], { cwd: tmp, encoding: 'utf8', timeout: 300_000, env: testEnv })
    LAST_RUN_CONFIG = { state: resolved.state, config: resolved.config, source: resolved.source }
    // each suite is run UNMUTATED once: a mutation only counts as DETECTED when the suite passed before it and fails with it (a suite that was already red proves nothing)
    const baseline = {}; const names = (out) => [...new Set([...(out ?? '').matchAll(/^✖ (.+?) \(\d+(?:\.\d+)?ms\)$/gm)].map((m) => m[1].slice(0, 140)))]; let aborted = null
    for (const [label, rel, find, repl, suite] of MUTATIONS) {
      const id = idOf(label); if (only && !only.includes(id)) continue
      const common = { id, label, suite, amended: AMENDED_IDS.has(id), expected: expectedFor(id), anchor_sha256: sha(find) }
      if (aborted) { results.push({ ...common, outcome: 'NOT_EXECUTED', reason: aborted }); continue }
      const file = path.join(base, rel); const orig = readFileSync(file, 'utf8'); const hits = orig.split(find).length - 1
      if (hits !== 1) { results.push({ ...common, outcome: hits === 0 ? 'NOT_APPLIED' : 'AMBIGUOUS_MATCH', matches: hits }); continue }
      if (!(suite in baseline)) { const b = test(suite); baseline[suite] = { status: b.status, error: b.error ? String(b.error.code ?? 'SPAWN_ERROR') : null, titles: titlesOf(b.stdout) } } // D3.9-R2 (N-10): the suite's titles, for unique-signature matching
      const mutatedSrc = orig.replace(find, () => repl); writeFileSync(file, mutatedSrc); const r = test(suite); writeFileSync(file, orig)
      const restored = sha(readFileSync(file, 'utf8')) === sha(orig); if (!restored) aborted = `RESTORATION_FAILED:${id}` // every later result would run on an unknown tree: stop
      const failing = names(r.stdout); const fails = /^ℹ fail (\d+)/m.exec(r.stdout ?? '')?.[1]; const causes = failureCauses(r.stdout)
      const outcome = restored ? classifyMutation({ baseline: baseline[suite], mutated: { status: r.status, signal: r.signal, error: r.error }, expected: common.expected, failing, stdout: r.stdout ?? '', titles: baseline[suite].titles, causes }) : 'INFRASTRUCTURE_FAILURE'
      const intended = intendedFailures({ expected: common.expected ?? [], failing, titles: baseline[suite].titles })
      results.push({ ...common, outcome, legacy_exit_code_outcome: classifyOutcome(baseline[suite], r), applications: 1, changed: mutatedSrc !== orig, restored, baseline_exit_status: baseline[suite].status, exit_status: r.status, signal: r.signal ?? null, failing_tests: Number(fails ?? NaN), failing_test_names: failing.slice(0, 20),
        intended_failures: intended.slice(0, 10), intended_causes: intended.slice(0, 10).map((n) => causes.get(n) ?? 'unknown'), collateral_failures: failing.filter((n) => !intended.includes(n)).length, match: intended.some((n) => common.expected?.includes(n)) ? 'exact' : intended.length ? 'unique_prefix' : 'none' })
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
  return results
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // D3.9-F1: an optional `--authority-config=<integrated|p8|p8v2>` flag (validated; anything else exits 2 before any copy or run); the positional arguments are unchanged: [out.json] [selection]
  const cfgFlag = process.argv.slice(2).find((a) => a.startsWith('--authority-config=')); const authorityConfig = cfgFlag === undefined ? undefined : cfgFlag.slice('--authority-config='.length)
  if (authorityConfig !== undefined && !AUTHORITY_CONFIGS.includes(authorityConfig)) { process.stderr.write(`${JSON.stringify({ ok: false, problems: [`AUTHORITY_CONFIG.UNKNOWN:${authorityConfig.slice(0, 20)}`] })}\n`); process.exit(2) }
  const pos = process.argv.slice(2).filter((a) => !a.startsWith('--authority-config='))
  const sel = parseSelection(pos.length > 1 ? pos[1] : null) // an explicit but empty / unknown / duplicate selection is refused (exit 2) BEFORE any provenance, copy or run
  if (!sel.ok) { process.stderr.write(`${JSON.stringify({ ok: false, problems: sel.problems })}\n`); process.exit(2) }
  const only = sel.only; const startedAt = new Date().toISOString(); const planned = only ? only.length : MUTATIONS.length
  const prov = captureProvenance({ command: ['node', 'scripts/developer-harness-v3/ops/sim/mutation-check.mjs', ...process.argv.slice(2)], kind: only ? 'incremental_mutation_run' : 'full_mutation_run', mutations_run: only ? MUTATIONS.filter(([l]) => only.includes(idOf(l))).map(([l]) => l) : MUTATIONS.map(([l]) => l), startedAt })
  const res = run(only, { authorityConfig }); const counts = Object.fromEntries(OUTCOMES.map((o) => [o, res.filter((r) => r.outcome === o).length]))
  const out = sealArtifact(prov, { authority_config: authorityConfigOf(), generated_by: 'D3.8 mutation check, D3.9-R intended-invariant classification (SIMULATED evidence)', classification: 'D3.9-R2 N-10: DETECTED only when a declared expected test (exact title, or a prefix naming exactly one title of the suite) failed BY AN ASSERTION; not comparable with the historical exit-code totals nor with the D3.9-R prefix classification', scope: only ? 'INCREMENTAL: only the listed mutations; this is NOT a full-run result' : 'FULL: every mutation in MUTATIONS (historical with recorded amendments + D3.9-R)', results: res, counts, detected: counts.DETECTED, amended_detected: res.filter((r) => r.amended && r.outcome === 'DETECTED').length, total: res.length })
  if (pos[0]) writeFileSync(pos[0], JSON.stringify(out, null, 1)); process.stdout.write(`${JSON.stringify(out, null, 1)}\n`); process.exit(allDetected(res, planned) ? 0 : 1)
}
