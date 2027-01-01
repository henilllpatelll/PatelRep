// Developer Harness V3 (G-WORKER-ACCOUNT stage 2, C-M1; its own module since update B, part 5) - the policy's expiry, enforced on every operation of a service. One copy for every account service that serves under a
// signed policy: the supervisors (supervisor/supervisor-service.mjs) and the reader (reader/reader-service.mjs). The periodic check that CLOSES an expired service is service-common.mjs holdService.

/**
 * Policy EXPIRY, enforced here and not by clock arithmetic (account-service.mjs refuses only when clock() > the request's own deadline_at, and a frame may carry deadline_at = MAX_SAFE_INTEGER): once clock() >= notAfter
 *   * a WRITE is refused BEFORE the generation fence admits it (the fence wrapper answers {ok:false, code:'SERVICE.EXPIRED'}, which account-service turns into a certain refusal; nothing is raised or stored);
 *   * every handler (reads too) throws a certain refusal `SERVICE.EXPIRED` before it runs;
 *   * a handler already running gets an AbortSignal that fires at notAfter (bounded by 2^31-1 ms, the setTimeout limit) and its answer, if it still returns one, is replaced by the same code WITHOUT `certain`: the
 *     handler ran, so a write may have had its effect, and "certainly nothing happened" would be false (the controller must reconcile).
 * @returns {{fence:object, handlers:object}} the wrapped pair; with notAfter === null both are returned unchanged
 */
export function expiryGuard({ fence, handlers, notAfter, clock = Date.now }) {
  if (notAfter === null || notAfter === undefined) return { fence, handlers }
  const expired = () => clock() >= notAfter
  const wrapFence = fence ? { admit: (token) => (expired() ? { ok: false, code: 'SERVICE.EXPIRED' } : fence.admit(token)) } : fence // the acceptance surface has no fence
  const wrapped = {}
  for (const [port, ops] of Object.entries(handlers)) {
    wrapped[port] = {}
    for (const [op, h] of Object.entries(ops)) {
      wrapped[port][op] = async (args, ctx = {}) => {
        let ran = false; const refuse = () => Object.assign(new Error('SERVICE.EXPIRED'), { code: 'SERVICE.EXPIRED', ...(ran ? {} : { certain: true }) }) // certain ONLY while the handler was never entered
        if (expired()) throw refuse()
        const ac = new AbortController(); const upstream = ctx.signal
        if (upstream?.aborted) ac.abort(); else upstream?.addEventListener('abort', () => ac.abort(), { once: true })
        // the timer may fire just before clock() reads notAfter: its firing IS the expiry (unless the delay was cut to the setTimeout limit)
        const left = Math.max(0, notAfter - clock()); let cut = false
        const timer = setTimeout(() => { cut = left <= 2 ** 31 - 1; ac.abort() }, Math.min(left, 2 ** 31 - 1)); timer.unref?.()
        try { ran = true; const r = await h(args, { ...ctx, signal: ac.signal }); if (cut || expired()) throw refuse(); return r } finally { clearTimeout(timer) }
      }
    }
  }
  return { fence: wrapFence, handlers: wrapped }
}
