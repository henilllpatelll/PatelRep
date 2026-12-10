// D3.9 bounded engineering — permanent mutations for every control D3.9 adds (NOT production code, NOT part of CI). Same format as mutations-final.mjs:
// [label, file relative to scripts/developer-harness-v3, exact text to find (must occur ONCE), replacement defect, the suite that must fail].
// Each mutation re-introduces the ORIGINAL defect (or the narrowest regression) of one D3.9 correction; the named suite must pass unmutated and fail mutated (ops/sim/mutation-check.mjs classifyOutcome).
export const D39_MUTATIONS = [
  // ---- D3.8 closeout H3: legacy simulated-incident compatibility
  ["M81 H3: an open incident from a LEGACY record keeps the legacy key space (a reminder collides with a legacy key and is delayed 24 h)", "ops/telegram/inbound-health.mjs", "r.key_ns = v.key_ns === UPGRADE_NS || (legacy && r.incident !== null) ? UPGRADE_NS : null", "r.key_ns = v.key_ns === UPGRADE_NS ? UPGRADE_NS : null", 'd39-h3-legacy-incident'],
  // ---- D3.9 evidence integrity: an interrupted mutated suite is not a detection
  ["M82 evidence: a mutated suite killed by the timeout (status null) counts as DETECTED", "ops/sim/mutation-check.mjs", "  if (interrupted(mutated)) return 'INTERRUPTED'\n", "", 'd39-evidence'],
]
