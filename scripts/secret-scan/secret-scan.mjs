#!/usr/bin/env node
// PatelRep secret scan CLI. Scans every tracked file of one exact commit for privileged credentials.
//
//   node scripts/secret-scan/secret-scan.mjs [--repo <dir>] [--rev <commit>] [--trusted-copy-of <dir>] [--verbose] [--print-fingerprints]
//
// Exit 0: no unexcepted privileged credential. Exit 1: privileged findings (values withheld). Exit 2: anything else
// (usage, git, exceptions file, internal error) - the scan fails closed and prints only a fixed error code.
// --trusted-copy-of <dir>: this scanner runs from a trusted checkout OUTSIDE --repo (Staging Candidate); the scan refuses to
//   run from inside the scanned repository and reports every difference between the scanned commit's <dir> and this copy.
// --print-fingerprints: local only (refused when CI or GITHUB_ACTIONS is set): prints the fingerprint an exception needs.
//   CI logs of this public repository never show one, because a hash of a weak secret can be guessed offline.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXCEPTIONS_FILE, ScanError, loadExceptions, scanRepository } from './scanner.mjs'

const FLAGS = { '--repo': 'value', '--rev': 'value', '--trusted-copy-of': 'value', '--verbose': 'switch', '--print-fingerprints': 'switch' }

export function parseArgs(argv) {
  const opts = { repo: '.', rev: 'HEAD', trustedCopyOf: null, verbose: false, printFingerprints: false }
  const given = new Set()
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (!Object.hasOwn(FLAGS, flag)) throw new ScanError('usage.unknown_argument')
    if (given.has(flag)) throw new ScanError('usage.repeated_argument')
    given.add(flag)
    if (FLAGS[flag] === 'switch') { opts[flag === '--verbose' ? 'verbose' : 'printFingerprints'] = true; continue }
    const value = argv[i + 1]
    if (typeof value !== 'string' || value === '' || value.startsWith('--')) throw new ScanError('usage.missing_value')
    i += 1
    if (flag === '--repo') opts.repo = value
    else if (flag === '--rev') opts.rev = value
    else opts.trustedCopyOf = value
  }
  return opts
}

// C0/C1 controls plus the Unicode line and paragraph separators (built from code points: never written raw in this source).
const UNPRINTABLE = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}${String.fromCharCode(0x2028, 0x2029)}]`, 'g')
/** Printable form of a repository path: control characters escaped; a withheld path is never shown. */
const showPath = (f) => (f.path === null ? `entry #${f.entry} (path withheld: it contains a credential)` : f.path.replace(UNPRINTABLE, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`))
const where = (f) => (f.where === 'line' ? `${showPath(f)}:${f.line}:${f.column}` : `${showPath(f)} (${f.where})`)
const annotationProperty = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C')
const tally = (list) => [...list.reduce((m, f) => m.set(f.rule, (m.get(f.rule) ?? 0) + 1), new Map())].sort(([a], [b]) => (a < b ? -1 : 1)).map(([rule, n]) => `${rule} x${n}`).join(', ')

export function formatReport(report, { verbose = false, annotate = false, printFingerprints = false } = {}) {
  const lines = []
  lines.push(`secret-scan: ruleset v${report.ruleset}; exceptions sha256:${report.exceptionsDigest.slice(0, 16)} (${report.exceptionCount} reviewed)`)
  lines.push(`secret-scan: commit ${report.commit}: ${report.files} tracked files, ${report.bytes} bytes scanned`)
  for (const notice of report.notices) {
    lines.push(`secret-scan: NOTICE ${notice}`)
    if (annotate) lines.push(`::warning title=secret-scan::${annotationProperty(notice)}`)
  }
  for (const f of report.findings) {
    const occurrences = f.occurrences > 1 ? ` x${f.occurrences}` : ''
    lines.push(`FINDING ${f.severity} ${f.rule} ${where(f)}${occurrences} - ${f.reason} (value withheld)${printFingerprints ? ` ${f.fingerprint}` : ''}`)
    if (annotate) {
      const file = f.path === null ? '' : `file=${annotationProperty(showPath(f))},${f.where === 'line' ? `line=${f.line},col=${f.column},` : ''}`
      lines.push(`::error ${file}title=secret-scan::${annotationProperty(`${f.rule}: ${f.reason} (value withheld)`)}`)
    }
  }
  if (report.excepted.length) lines.push(`secret-scan: excepted by reviewed exceptions: ${[...new Set(report.excepted.map((f) => f.exception))].sort().join(', ')} (${report.excepted.length} finding(s))`)
  lines.push(`secret-scan: public identifiers (not secrets): ${report.publicFindings.length}${report.publicFindings.length ? ` - ${tally(report.publicFindings)}` : ''}`)
  lines.push(`secret-scan: inert values (synthetic, placeholder, local or demo): ${report.inertFindings.length}${report.inertFindings.length ? ` - ${tally(report.inertFindings)}` : ''}`)
  if (verbose) {
    for (const f of report.publicFindings) lines.push(`PUBLIC ${f.rule} ${where(f)} - ${f.reason}`)
    for (const f of report.inertFindings) lines.push(`INERT ${f.rule} ${where(f)} - ${f.reason}`)
    for (const f of report.excepted) lines.push(`EXCEPTED ${f.exception} ${f.rule} ${where(f)}`)
  }
  for (const id of report.unusedExceptions) lines.push(`secret-scan: WARNING exception ${id} matches nothing at this commit (remove it once the value is gone)`)
  lines.push(report.findings.length
    ? `secret-scan: FAIL - ${report.findings.length} privileged finding(s); values withheld. Remove each value and rotate it if it was ever a real credential. A false positive needs a narrowly scoped, independently reviewed exception in scripts/secret-scan/exceptions.json.`
    : 'secret-scan: PASS - no unexcepted privileged credential')
  return lines
}

export function runCli(argv, { write = (s) => process.stdout.write(s), env = process.env, exceptionsFile = EXCEPTIONS_FILE } = {}) {
  const out = (line) => write(`${line}\n`)
  try {
    const opts = parseArgs(argv)
    if (opts.printFingerprints && (env.CI || env.GITHUB_ACTIONS)) throw new ScanError('usage.fingerprints_are_local_only')
    const report = scanRepository({ repo: opts.repo, rev: opts.rev, exceptions: loadExceptions(exceptionsFile), trustedCopyOf: opts.trustedCopyOf })
    for (const line of formatReport(report, { verbose: opts.verbose, annotate: env.GITHUB_ACTIONS === 'true', printFingerprints: opts.printFingerprints })) out(line)
    return report.findings.length ? 1 : 0
  } catch (error) {
    // Only a fixed code: never an error message, which could carry file content, a path or a value.
    const code = error instanceof ScanError ? error.code : `internal.${/^[A-Za-z]{1,40}$/.test(error?.name ?? '') ? error.name : 'Error'}`
    out(`secret-scan: ERROR ${code} - nothing was certified; failing closed`)
    return 2
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = runCli(process.argv.slice(2))
