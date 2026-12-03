// Phase 0.2 Phase E (PR-B): ONE definition of the repository paths that no automated publisher or merge path may
// write. Pure, no I/O. Shared by the Release Engineer auto-merge classifier, the Release Engineer and Feature Builder
// publishers and the dependency orchestrator policy, so the four automated write paths cannot drift apart.
//
// Categories (first match wins):
//   production-authorization      production migration registry, recovery floor, pinned production evidence, every
//                                 other supabase/production* record, supabase/config.toml and production review records
//   approval-record               staging approval records (reviewed-migration registry and preview records)
//   developer-harness-enforcement the V2/V3 harness contracts (including the protected-transition register), harness
//                                 scripts, agent configuration and instructions, git hooks and .gitattributes
//   github-automation             everything under .github (workflows, CODEOWNERS, Dependabot and orchestrator policy)
//
// AUTHORIZATION_CATEGORIES are the records that approve automation itself: an automated path that could write them could
// authorize its own changes. Every publisher refuses them, and every automated merge path classifies them human-only.
// The authority stays with GitHub (rulesets, environments, the human merge); this list only keeps automation away.

const IGNORABLE = /[­​-‏‪-‮⁠-⁤⁪-⁯﻿]/g

/**
 * Canonical lower-case form of a repository path: backslashes as separators, empty and `.` segments dropped, Unicode NFC,
 * case folded through upper case (ſ -> s, ı -> i), ignorable code points removed and trailing dots/spaces of each segment
 * removed (a Windows checkout treats `AGENTS.md.` and `AGENTS.md ` as AGENTS.md). Every alias of a path classifies as it.
 */
export const canonicalPath = (file) => String(file).normalize('NFC').replace(IGNORABLE, '').replace(/\\/g, '/')
  .split('/').filter((s) => s !== '' && s !== '.').map((s) => (s === '..' ? s : s.replace(/[. ]+$/, ''))).filter(Boolean).join('/').toUpperCase().toLowerCase()

const under = (p, dir) => p === dir || p.startsWith(`${dir}/`)
const base = (p) => p.slice(p.lastIndexOf('/') + 1)

/** Ordered [category, predicate(canonicalPath)] rules. Deliberately broad: a false positive only means a human writes it. */
export const HUMAN_ONLY_RULES = Object.freeze([
  ['production-authorization', (p) => p.startsWith('supabase/production') || p === 'supabase/config.toml' || under(p, 'docs/production-reviews')],
  // Includes the staging trusted control plane's other protected records (scripts/staging-trusted-control-plane.mjs): the
  // grandfathered-duplicate coverage probes and the immutable released-migration baseline (a new migration never edits it).
  ['approval-record', (p) => p === 'supabase/staging-reviewed-migrations.json' || under(p, 'docs/staging-previews') ||
    p === 'supabase/staging-duplicate-coverage.json' || p === 'supabase/migration-manifest.json'],
  ['developer-harness-enforcement', (p) =>
    under(p, 'docs/developer-harness-v2') || under(p, 'docs/developer-harness-v3') || p.startsWith('scripts/developer-harness') ||
    under(p, '.claude') || under(p, '.githooks') || under(p, '.husky') || under(p, '.vscode') || under(p, '.wolf') ||
    under(p, 'graphify-out') || p === '.mcp.json' || ['agents.md', 'claude.md', '.gitattributes'].includes(base(p))],
  ['github-automation', (p) => under(p, '.github')],
])

/**
 * Records that approve automation itself (see the header), plus `unresolvable-path`: a path that names no single repository
 * file (empty after canonicalization, or containing a `..` segment, which git never records) could alias any of them.
 */
export const AUTHORIZATION_CATEGORIES = Object.freeze(['unresolvable-path', 'production-authorization', 'approval-record', 'developer-harness-enforcement'])

/** @returns {string|null} the human-only category of one path, or null. A non-string or empty input throws (fail closed). */
export function humanOnlyCategory(file) {
  if (typeof file !== 'string' || file === '') throw new Error('automation path policy: path must be a non-empty string')
  const p = canonicalPath(file)
  if (p === '' || p.split('/').includes('..')) return 'unresolvable-path'
  for (const [category, matches] of HUMAN_ONLY_RULES) if (matches(p)) return category
  return null
}

/**
 * Paths whose NEW mode is a symbolic link (120000) or a gitlink/submodule (160000), from
 * `git diff --cached --raw --no-renames -z <base>` output. A link can point anywhere (a protected path, outside the tree), so
 * no automated publisher publishes one; any unparseable record throws (fail closed).
 */
export function linkPathsFromRawZ(rawOutput) {
  const parts = String(rawOutput ?? '').split('\0')
  if (parts.at(-1) === '') parts.pop()
  const links = []
  for (let i = 0; i < parts.length; i += 2) {
    const meta = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{7,64} [0-9a-f]{7,64} [A-Z][0-9]{0,3}$/.exec(parts[i] ?? '')
    const file = parts[i + 1]
    if (!meta || !file) throw new Error('automation path policy: unparseable raw diff record')
    if (meta[2] === '120000' || meta[2] === '160000') links.push(file)
  }
  return links
}

/**
 * First path (in order) whose category is in `categories`; renames must pass BOTH names.
 * @param {Iterable<string|null|undefined>} paths  null/undefined entries (an absent previous name) are skipped
 * @returns {{path: string, category: string}|null}
 */
export function findHumanOnlyPath(paths, categories = AUTHORIZATION_CATEGORIES) {
  for (const file of paths) {
    if (file == null) continue
    const category = humanOnlyCategory(file)
    if (category && categories.includes(category)) return { path: file, category }
  }
  return null
}
