// D3.8 evidence tool (NOT part of CI, NOT production code): proves each new SECURITY test detects its failure mode. It copies scripts/developer-harness-v3 + docs/developer-harness-v3 to a
// temp tree, applies ONE small defect at a time, runs the named test file and requires it to FAIL; the unmutated copy must PASS. The repository is never modified.
//   node scripts/developer-harness-v3/ops/sim/mutation-check.mjs [out.json]
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
export const MUTATIONS = [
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
  ['M14 429 does not pause the batch', 'ops/notify/delivery.mjs', "if (Number(L.meta('tg:paused_until') ?? 0) > now) {", "if (false) {", 'd38-notify'],
  ['M15 fan-out idempotence removed', 'ops/notify/fanout.mjs', "if (prior) return { ok: true, duplicate: true, state: prior.state, audience: prior.audience }", "", 'd38-notify'],
  ['M16 invalidated evidence shown as current', 'ops/projection/tasks.mjs', "if (row.invalidated_at !== null) return 'invalidated'", "", 'd38-projection'],
  ['M17 unmeasured utilization leaks', 'ops/projection/tasks.mjs', "utilization: measured ? d.utilization : null, renew", "utilization: d.utilization, renew", 'd38-projection'],
  ['M18 secret redaction disabled', 'ops/redact.mjs', "for (const re of VALUE_PATTERNS) s = s.replace(re, REDACTED)", "", 'd38-projection'],
  ['M19 crash mid-job not counted', 'ops/maintenance.mjs', "this.#finish(j, s, { ok: false, code: 'JOB.INTERRUPTED' }, false); n += 1", "n += 1", 'd38-maintenance'],
  ['M20 job error message kept', 'ops/maintenance.mjs', "`JOB.THREW:${clean(e?.code ?? 'ERROR')}`", "`JOB.THREW:${clean(e?.message)}`", 'd38-maintenance'],
]

export function run(only = null) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dh38-mut-')); const base = path.join(tmp, 'scripts/developer-harness-v3'); const results = []
  try {
    cpSync(path.join(ROOT, 'scripts/developer-harness-v3'), base, { recursive: true }); cpSync(path.join(ROOT, 'docs/developer-harness-v3'), path.join(tmp, 'docs/developer-harness-v3'), { recursive: true })
    const test = (name) => spawnSync(process.execPath, ['--test', '--test-timeout=90000', '--test-concurrency=1', path.join(base, `tests/${name}.test.mjs`)], { cwd: tmp, encoding: 'utf8', timeout: 300_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_NO_WARNINGS: '1' } })
    for (const [label, rel, find, repl, suite] of MUTATIONS) {
      if (only && !only.includes(label.slice(0, 3))) continue
      const file = path.join(base, rel); const orig = readFileSync(file, 'utf8')
      if (!orig.includes(find)) { results.push({ label, suite, outcome: 'NOT_APPLIED' }); continue }
      writeFileSync(file, orig.replace(find, () => repl)); const r = test(suite); writeFileSync(file, orig)
      const fails = /^ℹ fail (\d+)/m.exec(r.stdout ?? '')?.[1]; results.push({ label, suite, outcome: r.status !== 0 ? 'DETECTED' : 'SURVIVED', exit_status: r.status, failing_tests: Number(fails ?? NaN) })
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
  return results
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = run(process.argv[3] ? process.argv[3].split(',') : null); const out = { generated_by: 'D3.8 mutation check (SIMULATED evidence)', results: res, detected: res.filter((r) => r.outcome === 'DETECTED').length, total: res.length }
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(out, null, 1)); process.stdout.write(`${JSON.stringify(out, null, 1)}\n`); process.exit(res.every((r) => r.outcome === 'DETECTED') ? 0 : 1)
}
