// Registered hook entry for the PatelRep launch guard (DH-01). It always runs main(), so no "am I the main module" path
// comparison can make it a silent no-op through a path alias. Any failure to load or run the guard exits 2 (deny), with a
// fixed message (no error text, which could carry a path).
let code = 2
try {
  const { main } = await import('./patelrep-launch-guard.mjs')
  code = await main(process.argv.slice(2))
} catch {
  process.stderr.write('PatelRep launch guard (DH-01): denied: DH01.GUARD_UNAVAILABLE (the guard module could not be loaded or failed).\n')
  code = 2
}
process.exitCode = code === 0 ? 0 : 2
