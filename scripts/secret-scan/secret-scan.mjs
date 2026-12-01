#!/usr/bin/env node
// PatelRep secret scan entry point: scans every tracked file of one exact commit for privileged credentials.
//
//   node scripts/secret-scan/secret-scan.mjs [--repo <dir>] [--rev <commit>] [--trusted-copy-of <dir>] [--verbose] [--print-fingerprints]
//
// This file always runs the scan when executed, however it is reached (symlink, junction, shim): it has no "am I the main
// module" guard that could silently skip the scan and exit 0. Import ./cli.mjs (never this file) for the library.
// Exit codes: 0 clean, 1 privileged findings (values withheld), 2 any error (fails closed). See cli.mjs.
import { runCli } from './cli.mjs'

process.exitCode = runCli(process.argv.slice(2))
