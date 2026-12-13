// Developer Harness V3 (V3 activation, Track C) — the CONTRACT for the controller's process-lifetime exclusion helper (G-CONTROLLER-EXCLUSION; doc 63 §2), and the pure evaluation of its result. Like
// native-job-contract.mjs it installs, starts and calls nothing: the helper is a small reviewed native binary (Node cannot open a file with share mode 0, FILE_FLAG_DELETE_ON_CLOSE, or own a named kernel mutex),
// pinned by sha256 in the owner-signed policy. No pin exists today, so no result is ever accepted and acquireOsExclusion() stays fail-closed; the fixture tests feed synthetic results to prove the RULES.
// What a result must prove, measured by the helper from the kernel (never inferred):
//   * it holds `%LOCALAPPDATA%\PatelRep\dh3\controller\controller.lock` with share mode 0 and delete-on-close, for the life of THIS process (holder pid + creation time + account SID = the controller's);
//   * it owns the named mutex `Global\PatelRep-dh3-controller`; WAIT_ABANDONED (`abandoned`) is accepted ONLY as "the previous holder died uncleanly" and makes restart reconciliation MANDATORY before any effect;
//   * a recorded predecessor (pid + creation time) is proven gone (absent, or that pid now has another creation time) — a predecessor merely "expired" is not gone.
export const NATIVE_EXCLUSION_CONTRACT = Object.freeze({
  schema: 'patelrep.developer-harness-v3.native-exclusion-result',
  version: 1,
  mutex_name: 'Global\\PatelRep-dh3-controller',
  result_fields: Object.freeze(['schema', 'version', 'helper_sha256', 'lock_path', 'share_mode', 'delete_on_close', 'mutex_name', 'mutex_state', 'holder', 'predecessor', 'acquired_at']),
  predecessor_proofs: Object.freeze(['process_absent', 'creation_time_differs']),
})
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const sameKeys = (o, keys) => plain(o) && Object.keys(o).sort().join() === [...keys].sort().join()

/**
 * @param {object} result  @param {{pinnedHelperSha256?:string|null, expectedLockPath:string, self:{pid:number, creation_time:number, sid:string}, now:number, maxAgeMs?:number}} o
 * @returns {{ok:true, restartReconciliationRequired:boolean}|{ok:false, code:string}}
 */
export function evaluateExclusionResult(result, { pinnedHelperSha256 = null, expectedLockPath, self, now, maxAgeMs = 60_000 } = {}) {
  try {
    if (!sameKeys(result, NATIVE_EXCLUSION_CONTRACT.result_fields) || result.schema !== NATIVE_EXCLUSION_CONTRACT.schema || result.version !== NATIVE_EXCLUSION_CONTRACT.version) return { ok: false, code: 'EXCLUSION.RESULT_MALFORMED' }
    if (typeof pinnedHelperSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pinnedHelperSha256)) return { ok: false, code: 'EXCLUSION.NATIVE_HELPER_UNPINNED' } // today: always
    if (result.helper_sha256 !== pinnedHelperSha256) return { ok: false, code: 'EXCLUSION.NATIVE_HELPER_NOT_PINNED_IDENTITY' }
    if (typeof expectedLockPath !== 'string' || String(result.lock_path).toLowerCase() !== expectedLockPath.toLowerCase()) return { ok: false, code: 'EXCLUSION.WRONG_LOCK_PATH' }
    if (result.share_mode !== 0 || result.delete_on_close !== true) return { ok: false, code: 'EXCLUSION.LOCK_NOT_EXCLUSIVE' }
    if (result.mutex_name !== NATIVE_EXCLUSION_CONTRACT.mutex_name) return { ok: false, code: 'EXCLUSION.WRONG_MUTEX' }
    if (!['acquired', 'abandoned'].includes(result.mutex_state)) return { ok: false, code: 'EXCLUSION.MUTEX_NOT_OWNED' }
    if (!sameKeys(result.holder, ['pid', 'creation_time', 'sid']) || !plain(self) || result.holder.pid !== self.pid || result.holder.creation_time !== self.creation_time || result.holder.sid !== self.sid) return { ok: false, code: 'EXCLUSION.HOLDER_NOT_THIS_PROCESS' }
    if (result.predecessor !== null) {
      const p = result.predecessor
      if (!sameKeys(p, ['pid', 'creation_time', 'gone', 'proof']) || !Number.isSafeInteger(p.pid) || !Number.isSafeInteger(p.creation_time)) return { ok: false, code: 'EXCLUSION.RESULT_MALFORMED' }
      if (p.gone !== true || !NATIVE_EXCLUSION_CONTRACT.predecessor_proofs.includes(p.proof)) return { ok: false, code: 'EXCLUSION.PREDECESSOR_NOT_PROVEN_GONE' }
    }
    if (!Number.isSafeInteger(result.acquired_at) || !Number.isSafeInteger(now) || result.acquired_at > now + 5_000 || now - result.acquired_at > maxAgeMs) return { ok: false, code: 'EXCLUSION.RESULT_STALE' }
    return { ok: true, restartReconciliationRequired: result.mutex_state === 'abandoned' || result.predecessor !== null }
  } catch { return { ok: false, code: 'EXCLUSION.RESULT_MALFORMED' } }
}
