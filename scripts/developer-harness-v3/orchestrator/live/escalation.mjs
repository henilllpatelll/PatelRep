// Developer Harness V3 (V3 activation, Track C) — OWNER ESCALATION AND NOTIFICATION interfaces for the live assembly. Telegram (or any carrier) stays a CARRIER: static text, no execution, no signing, no link that
// performs an action (doc 63 §8). Two interfaces:
//   * `createOwnerNotifier` — the engine's `notifier.send(row)` for outbox rows (owner blocks, suspensions, incidents, milestones): it sends ONE static notice built here from an allowlisted kind label, the task id,
//     sanitized reason codes and the outbox id — never a free-text field from a candidate, a session, a model or a remote answer — through the owner_notifier port (G-TELEGRAM-LIVE) with the controller's notifier
//     scope token and generation. It reports delivered only on the carrier's explicit `delivered:true` (the outbox retries otherwise);
//   * `escalateAssemblyRefusal` — an assembly that refuses at start-up has no engine and no outbox; its refusal codes are still delivered to the owner (best effort, the same static rules).
// Pure apart from the injected port; no file, network or process module.
const KIND = /^[a-z][a-z0-9_]{0,39}$/
const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const ID = /^[A-Za-z0-9_.:-]{1,80}$/
export const NOTICE_MAX_BYTES = 1024

/** @returns {string} the only text a carrier ever receives for `row` */
export function staticNotice(row, { live = true } = {}) {
  const kind = KIND.test(row?.kind ?? '') ? row.kind.replace(/_/g, ' ') : 'event'
  const p = row?.payload && typeof row.payload === 'object' ? row.payload : {}
  const task = ID.test(String(row?.task_id ?? p.task_id ?? '')) ? String(row.task_id ?? p.task_id) : null
  const codes = [...new Set([p.code, ...(Array.isArray(p.codes) ? p.codes : []), row?.code].filter((c) => typeof c === 'string' && CODE.test(c)))].slice(0, 5)
  const lines = [`PatelRep Developer Harness V3: ${kind}`, live ? null : '[SIMULATED]', task ? `Task ${task}` : null, codes.length ? `Codes: ${codes.join(', ')}` : null, 'Open the dashboard for details and the required owner action.', Number.isSafeInteger(row?.outbox_id) ? `#ev${row.outbox_id}` : null]
  let text = lines.filter(Boolean).join('\n'); while (Buffer.byteLength(text) > NOTICE_MAX_BYTES) text = text.slice(0, -16)
  return text
}

/** @param {{port:{call:Function}, custody:{credentialFor:Function}, generation:()=>object, live?:boolean}} o */
export function createOwnerNotifier({ port, custody, generation, live = true }) {
  return Object.freeze({
    async send(row) {
      let credential; try { credential = custody.credentialFor('notifier') } catch { return false }
      let r; try { r = await port.call('send_notice', { text: staticNotice(row, { live }), dedupe_key: ID.test(String(row?.dedupe_key ?? '')) ? String(row.dedupe_key) : null }, { credential, generation: generation() }) } catch { return false }
      return r?.status === 200 && r.body?.delivered === true && Object.keys(r.body).length === 1
    },
  })
}

/** Deliver an assembly refusal (no engine exists yet). @returns {Promise<boolean>} */
export async function escalateAssemblyRefusal(notifier, problems) {
  const codes = (Array.isArray(problems) ? problems : []).map((p) => String(p).split(':')[0]).filter((c) => CODE.test(c))
  try { return (await notifier.send({ kind: 'live_assembly_refused', payload: { codes: [...new Set(codes)].slice(0, 5) } })) === true } catch { return false }
}
