// Developer Harness V3 (update B, code review H-1) — WHAT THE OWNER READS OF contract.live_authority. One text for the two tools that show it: infra/policy-bundle.mjs on the host that builds a policy and
// ops/owner-signer/policy-cli.mjs on the signing device, before the typed phrase.
//
// The host that builds a bundle may be manipulated, so what IT prints proves nothing about the bundle. The signing device therefore shows every value itself, for a first policy and for every renewal, and the owner compares
// it there with what the key, account and measuring tools printed when the values were made. EVERY member of live_authority is shown, complete: a new member needs a line here (a test changes each leaf and wants a difference).
// A free text (a path, the ledger name) is always the last thing on its line, so its content cannot imitate a field that follows it. Pure: no I/O.
import { trustRootFingerprint } from '../authority/trust-root.mjs'
import { noWorkerNotice } from './worker-not-attested.mjs'

/** Text for the owner's review: complete (nothing the owner signs is cut) and with single backslashes; a control, bidirectional or other character outside printable ASCII is shown as <U+....>. So is a real "<", and a
 *  space at the start, at the end or before another space: no value can look like an escaped one, or use blank space to move its own text to a new line of the terminal. */
export const full = (s) => String(s).replace(/[^\x20-\x7e]|<|^ | (?= |$)/g, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`)
const key = (k) => `${full(k.key_id)} | sha256 ${trustRootFingerprint(k.spki)}`
/** Every item in quotes: an item that holds a comma is not two items, and an item "none" is not an empty list. */
const list = (a) => a.map((x) => full(JSON.stringify(x))).join(', ') || 'none'
/** Names that share one value on one line: a value that differs for one name stands out as a line of its own. */
function grouped(pairs) {
  const by = new Map(); for (const [value, name] of pairs) by.set(value, [...(by.get(value) ?? []), name])
  return [...by].map(([value, names]) => `  ${value} | ${names.join(', ')}`)
}

/** What a renewal changes: the place, the old and the new value of everything that differs. Among a hundred lines a key that was swapped beside a wanted change is easily missed. @returns {string[]} */
export function liveAuthorityChanges(before, after, at = 'live_authority') {
  if (before === after) return []
  const branch = (x) => typeof x === 'object' && x !== null; const own = (x, k) => (Object.hasOwn(x, k) ? x[k] : undefined) // a role may be named like a member every object has
  if (branch(before) && branch(after)) return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((k) => liveAuthorityChanges(own(before, k), own(after, k), `${at}.${full(k)}`))
  const show = (x) => (x === undefined ? '(absent)' : full(JSON.stringify(x)))
  return [`  ${at}`, `    was ${show(before)}`, `    now ${show(after)}`]
}

/** @param {object|undefined} la  contract.live_authority of a policy the loader accepts  @returns {string[]} */
export function liveAuthorityLines(la) {
  if (!la) return ['LIVE AUTHORITY  none: no service can start under this policy']
  const { runtime: r, containment: c, derived_tasks: d } = la
  return [
    'AUTHORITY KEYS (key id | sha256 of the DER key)',
    ...la.revocation_authority.keys.map((k) => `  revocation | ${key(k)}`),
    `  generation | ${key(la.generation_authority)}`,
    `  restore admission | ${key(la.restore_admission_authority)}`,
    'ISSUER KEYS (role | key id in the table of trusted keys)',
    ...Object.entries(la.issuer_keys).map(([role, id]) => `  ${full(role)} | ${full(id)}`),
    'ACCOUNTS (account | SID | roles with their handles)',
    `  controller | ${la.accounts.controller_sid}`,
    ...grouped(Object.entries(la.accounts.roles).map(([role, a]) => [`${full(a.account)} | ${a.sid}`, `${full(role)} (${full(a.handle_id)})`])),
    `RUNTIME         Node ${r.node_version} at ${full(r.exec_path)}`,
    `  sha256 ${r.exec_sha256}`,
    `  Node options: ${list(r.exec_argv)}`,
    `  code closure ${r.closure.digest} over ${list(r.closure.paths)}`,
    `  extra environment names allowed: ${list(r.env_allow)}`,
    // ';' on every platform: the pinned host is Windows, the signing device may not be
    ...Object.entries(r.env_values).flatMap(([k, x]) => (k === 'PATH' ? ['  PATH, one entry per line:', ...x.split(';').map((p) => `    ${full(p)}`)] : [`  ${full(k)} = ${full(x)}`])),
    'NATIVE HELPERS',
    ...Object.entries(la.native_helpers).map(([k, h]) => `  ${full(k)} | ${h.sha256} | ${full(h.path)}`),
    'WORKER',
    ...Object.entries(la.worker).map(([k, x]) => `  ${full(k)} = ${full(x) || '(empty)'}`),
    ...noWorkerNotice(la.worker),
    'CONTAINMENT',
    `  switch authority ${c.switch_authority}`,
    `  ledger ${full(c.ledger_identity)}`,
    `  location ${full(c.location)}`,
    'TRANSPORTS (sha256 | module | ports)',
    ...grouped(Object.entries(la.transports.ports).map(([port, t]) => [`${t.sha256} | ${full(t.module)}`, full(port)])),
    ...Object.entries(la.transports.shared).map(([m, digest]) => `  ${digest} | ${full(m)} | shared`),
    `FORWARD FIXES   ${d.enabled ? 'ON' : 'off'} (depth ${d.max_depth}, per incident ${d.max_per_incident}, scope ${full(d.scope)})`,
  ]
}
