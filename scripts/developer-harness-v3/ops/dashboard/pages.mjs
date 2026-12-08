// Developer Harness V3 (D3.8) — dashboard HTML. SERVER-RENDERED, NO JAVASCRIPT AT ALL (CSP: script-src 'none'): the page cannot execute anything, so a stored-XSS payload in a task title, a codes
// string or a diagnostic has nothing to run. EVERY dynamic value passes through `e()` (HTML escaping) — there is no template path that interpolates raw data; `raw()` exists only for the
// fixed markup this file itself writes. Values were already redacted by the projection; escaping is the second, independent layer.
import { escapeHtml, safeText } from '../redact.mjs'

const e = (x) => escapeHtml(x)
const T = (x, n = 160) => e(safeText(x, n))
export const CSS = `body{font:14px/1.45 system-ui,Segoe UI,sans-serif;margin:0;background:#101418;color:#e6e6e6}header{background:#1b2229;padding:10px 16px;border-bottom:1px solid #2c3640}header b{color:#ffb454}
nav a{color:#8ab4f8;margin-right:12px;text-decoration:none}nav a:hover{text-decoration:underline}main{padding:16px;max-width:1200px}.banner{background:#4a2c00;color:#ffd9a0;padding:6px 16px;font-weight:600}
table{border-collapse:collapse;width:100%;margin:8px 0}th,td{border:1px solid #2c3640;padding:4px 8px;text-align:left;vertical-align:top;word-break:break-word}th{background:#1b2229}
.chip{display:inline-block;border-radius:10px;padding:0 8px;font-size:12px}.c-current{background:#164b2c;color:#9be9b0}.c-stale{background:#5a4300;color:#ffd666}.c-unknown{background:#3a3a3a;color:#ccc}.bad{color:#ff8a80}.good{color:#9be9b0}
h1{font-size:20px}h2{font-size:16px;margin-top:22px;border-bottom:1px solid #2c3640}code,pre{background:#1b2229;padding:2px 4px;border-radius:3px}pre{padding:8px;overflow:auto;white-space:pre-wrap}
input,select,textarea,button{background:#1b2229;color:#e6e6e6;border:1px solid #3a4652;padding:6px;border-radius:4px;font:inherit}textarea{width:100%;min-height:120px}button{cursor:pointer}.note{color:#9aa7b4}`
const LINKS = [['/', 'Overview'], ['/tasks', 'Tasks'], ['/delivery', 'Delivery'], ['/ci', 'CI'], ['/releases', 'Releases'], ['/governors', 'Governors'], ['/context', 'Context'], ['/recovery', 'Recovery'], ['/blockers', 'Blockers'], ['/notifications', 'Notifications'], ['/health', 'Health'], ['/decisions', 'Decisions']]
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : '-')
const age = (ms) => (ms == null ? '' : ms < 90_000 ? `${Math.round(ms / 1000)}s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)}m` : ms < 172_800_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`)

export const chip = (f) => (!f ? '' : f.status === 'current' ? `<span class="chip c-current">current · ${e(age(f.age_ms))} old</span>` : f.status === 'stale' ? `<span class="chip c-stale">STALE · ${e(age(f.age_ms))}</span>` : '<span class="chip c-unknown">unknown</span>')

/** Generic, bounded, escaped rendering of a nested plain value (used for detail panels). */
export function tree(v, depth = 0) {
  if (v === null || v === undefined) return '<span class="note">-</span>'
  if (typeof v === 'boolean') return v ? '<span class="good">yes</span>' : 'no'
  if (typeof v === 'number') return e(v)
  if (typeof v === 'string') return T(v, 300)
  if (depth > 3) return '<span class="note">…</span>'
  if (Array.isArray(v)) return v.length ? `<ul>${v.slice(0, 25).map((x) => `<li>${tree(x, depth + 1)}</li>`).join('')}</ul>` : '<span class="note">none</span>'
  if (typeof v === 'object') { if (typeof v.status === 'string' && 'value' in v && 'as_of' in v) return `${tree(v.value, depth + 1)} ${chip(v)}`; return `<table>${Object.entries(v).slice(0, 40).map(([k, x]) => `<tr><th>${T(k, 60)}</th><td>${tree(x, depth + 1)}</td></tr>`).join('')}</table>` }
  return ''
}
export const table = (head, rows) => `<table><tr>${head.map((h) => `<th>${e(h)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${head.length}" class="note">none</td></tr>`}</table>`
const link = (href, text) => `<a href="${e(href)}">${T(text, 80)}</a>`
const form = (action, csrf, inner) => `<form method="post" action="${e(action)}"><input type="hidden" name="csrf" value="${e(csrf)}">${inner}</form>`

export function layout({ title, body, view, csrf = null, refresh = 0 }) {
  const a = view?.activation
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${T(title, 80)} · PatelRep engineering</title><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${refresh ? `<meta http-equiv="refresh" content="${Math.max(5, Math.floor(refresh))}">` : ''}<link rel="stylesheet" href="/style.css"></head><body>`
    + `<div class="banner">SIMULATED · Developer Harness V3 is INACTIVE · V2 policy, DH-01 and the existing gates remain authoritative · nothing here can merge, release or activate</div>`
    + `<header><b>PatelRep engineering</b> <nav>${LINKS.map(([h, t]) => link(h, t)).join('')}${csrf ? form('/logout', csrf, '<button>log out</button>') : ''}</nav></header><main><h1>${T(title, 80)}</h1>`
    + (view?.snapshot ? `<p class="note">snapshot ${e(iso(view.generated_at))} · authority seq ${e(view.snapshot.authority_seq)} · schema ${e(view.snapshot.schema_version)} · ledger ${T(view.snapshot.ledger_id, 12)}${a ? ` · gates open ${e(a.gates.open)} / prepared ${e(a.gates.prepared)} / closed ${e(a.gates.closed)}` : ''}</p>` : '')
    + `${body}</main></body></html>`
}

export const P = {
  overview: (v) => `<h2>Tasks</h2><p>${e(v.tasks.total)} total — ${Object.entries(v.tasks.by_state).map(([k, n]) => `${T(k, 30)} ${e(n)}`).join(', ') || 'none'}</p>${table(['task', 'state', 'risk', 'head', 'updated'], v.tasks.active.map((t) => [link(`/task?id=${encodeURIComponent(t.task_id)}`, t.task_id), T(t.state, 30), T(t.risk_class, 20), T((t.head_sha ?? '').slice(0, 12), 12), e(iso(t.updated_at))]))}`
    + `<h2>At a glance</h2>${tree({ blockers: v.blockers, recovery: v.recovery, governors: v.governors, controller: v.health.controller, backup: v.health.backup, transport: v.health.transport, outbox: v.health.outbox })}`,
  tasks: (v, q) => (v.error ? `<p class="bad">${T(v.error, 60)}</p>` : `<form method="get" action="/tasks"><label>state <input name="state" value="${e(q?.state ?? '')}" maxlength="32"></label> <button>filter</button></form>${table(['task', 'state', 'priority', 'risk', 'cancelled', 'head', 'created'], v.tasks.map((t) => [link(`/task?id=${encodeURIComponent(t.task_id)}`, t.task_id), T(t.state, 30), e(t.priority), T(t.risk_class, 20), t.cancelled ? 'yes' : 'no', T((t.head_sha ?? '').slice(0, 12), 12), e(iso(t.created_at))]))}${v.next_cursor ? link(`/tasks?cursor=${encodeURIComponent(v.next_cursor)}${q?.state ? `&state=${encodeURIComponent(q.state)}` : ''}`, 'next page →') : ''}<p class="note">${e(v.totals.tasks)} tasks in total</p>`),
  task: (v) => (v.error ? `<p class="bad">${T(v.error, 60)}</p>` : `<h2>State</h2>${tree({ task: v.task, lifecycle: v.lifecycle, dependencies: v.dependencies, owner: v.owner })}<h2>Plan (recorded progress — NOT verification)</h2>${tree(v.plan)}`
    + `<h2>Verification (independent facts for the CURRENT candidate)</h2>${tree({ completion: v.verification.completion, candidate: v.verification.candidate, latest_test_run: v.verification.latest_test_run, reviews: v.verification.reviews })}`
    + `<h2>Evidence</h2>${table(['type', 'status', 'current', 'verdict', 'issuer', 'expires'], v.verification.evidence.map((x) => [T(x.type, 40), `<span class="${x.current ? 'good' : 'bad'}">${T(x.status, 30)}</span>`, x.current ? 'yes' : 'no', T(x.verdict, 20), T(x.issuer, 30), e(iso(x.expires_at))]))}`
    + `<h2>Delivery</h2>${tree(v.delivery)}<h2>Executions</h2>${tree(v.executions)}<h2>Context</h2>${tree(v.context)}<h2>Recovery</h2>${tree(v.recovery)}<h2>Notifications</h2>${tree(v.notifications)}`),
  delivery: (v) => table(['task', 'state', 'PR', 'current milestones', 'eligibility (ledger-derived)', 'unresolved'], v.tasks.map((t) => [link(`/task?id=${encodeURIComponent(t.task_id)}`, t.task_id), T(t.state, 30), e(t.pr_number ?? '-'), T(t.milestones.join(', '), 120), `${T(t.merge_eligibility.status, 30)}<br><span class="note">not permission; re-observed at dispatch</span>`, e(t.unresolved_effects.length)])),
  ci: (v) => `<p>staging owner: ${v.staging_owner ? T(`${v.staging_owner.task_id} (${v.staging_owner.state})`, 80) : 'free'}</p>${table(['task', 'state', 'PR', 'CI basis', 'staging basis', 'last remote observation'], v.tasks.map((t) => [link(`/task?id=${encodeURIComponent(t.task_id)}`, t.task_id), T(t.state, 30), e(t.pr_number ?? '-'), tree(t.ci_basis), tree(t.staging_basis), tree(t.last_remote_observation)]))}`,
  releases: (v) => `<p>production owner: ${v.production_owner ? T(`${v.production_owner.release_id} (${v.production_owner.state})`, 80) : 'none'}</p>${table(['release', 'kind', 'state', 'version', 'target', 'tasks', 'recoveries', 'verified healthy'], v.releases.map((r) => [T(r.release_id, 40), T(r.kind, 12), T(r.state, 24), T(r.version, 20), T((r.target_sha ?? '').slice(0, 12), 12), T(r.tasks.join(', '), 100), e(r.recoveries.length), r.verification.healthy ? '<span class="good">yes</span>' : 'no']))}`,
  governors: (v) => `<h2>Subscription Governor</h2>${tree(v.subscription)}<h2>Resource Governor</h2>${tree(v.resources)}<h2>Slots</h2>${tree(v.slots)}<h2>Waiting</h2>${tree(v.waiting)}`,
  context: (v) => `<p class="note">${T(v.note, 200)}</p>${tree(v.last_24h)}${table(['task', 'latest check', 'renewals', 'checkpoints'], v.active_tasks.map((t) => [T(t.task_id, 40), tree(t.latest_check), e(t.renewal_count), e(t.checkpoints.length)]))}`,
  recovery: (v) => `${tree(v.summary)}<h2>Incidents</h2>${tree(v.incidents)}<h2>Circuits / retries</h2>${tree(v.circuits)}<h2>Suspensions</h2>${tree(v.suspensions)}<h2>Unresolved external effects (never retried until reconciled)</h2>${tree(v.unresolved_effects)}<h2>Quarantine</h2>${tree(v.quarantine)}<h2>Production recoveries</h2>${tree(v.production_recoveries)}<h2>Restore</h2>${tree(v.restore)}`,
  blockers: (v) => `<h2>Genuine owner blockers</h2>${table(['task', 'reason', 'codes', 'since', 'open requests'], v.genuine_owner_blockers.map((b) => [link(`/task?id=${encodeURIComponent(b.task_id)}`, b.task_id), T(b.reason, 40), T(b.codes.join(', '), 120), e(iso(b.since)), e(b.open_challenges.length)]))}<h2>Controller-wide billing re-verification</h2>${tree(v.billing_reverification)}<h2>Exhausted recovery</h2>${tree(v.exhausted_recovery)}<p>${link('/decisions', 'Decisions →')}</p>`,
  notifications: (v) => `<p class="note">${T(v.note, 200)}</p>${tree(v.totals)}${table(['#', 'kind', 'milestone', 'task', 'outbox', 'telegram', 'audience', 'attempts', 'note'], v.events.map((x) => [e(x.outbox_id), T(x.kind, 30), T(x.milestone, 40), T(x.task_id, 30), T(x.outbox_status, 12), T(x.telegram.state, 16), T(x.telegram.audience, 16), e(x.telegram.attempts), T([x.telegram.last_code, x.telegram.grouped ? `x${x.telegram.grouped}` : '', x.telegram.suppressed ? 'consolidated' : ''].filter(Boolean).join(' '), 60)]))}${v.next_cursor ? link(`/notifications?cursor=${encodeURIComponent(v.next_cursor)}`, 'older →') : ''}`,
  health: (v) => `${tree({ controller: v.controller, ledger: v.ledger, backup: v.backup, outbox: v.outbox, transport: v.transport, leases: v.leases })}<h2>Maintenance</h2>${tree(v.maintenance)}`,
  decisions: (v, { csrf, flash = null, issued = null }) => `${flash ? `<p class="${flash.ok ? 'good' : 'bad'}">${T(flash.text, 300)}</p>` : ''}<p class="note">The owner signing key never lives here. This page only PREPARES a request for your independent signing device and CARRIES the signed answer back; the signature, not this login, is what authorizes.</p>`
    + `<h2>1 · Prepare a decision request</h2>${form('/decisions/challenge', csrf, '<label>task <input name="task" maxlength="128" required></label> <label>action <select name="action"><option>unblock</option><option>cancel</option><option>resume_suspended</option></select></label> <button>prepare request</button>')}`
    + (issued ? `<h3>Request</h3><pre>${T(issued.text, 1500)}</pre><p>Challenge document for the signer:</p><pre>${e(issued.wire)}</pre>` : '')
    + `<h2>2 · Submit the signed envelope</h2>${form('/decisions/submit', csrf, '<textarea name="envelope" maxlength="9000" required></textarea><br><button>submit signed decision</button>')}`
    + `<h2>Outstanding</h2>${table(['task', 'action', 'status', 'expires'], v.outstanding_challenges.map((c) => [T(c.task_id, 40), T(c.action, 20), T(c.status, 12), e(iso(c.expires_at))]))}`,
  login: ({ error = null } = {}) => `${error ? `<p class="bad">${T(error, 80)}</p>` : ''}<form method="post" action="/login"><label>owner token <input name="token" type="password" autocomplete="off" maxlength="200" required></label> <button>log in</button></form><p class="note">The token is printed once on the controller's console when the dashboard starts (never logged elsewhere).</p>`,
}
