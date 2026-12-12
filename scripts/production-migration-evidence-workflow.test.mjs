import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync('.github/workflows/production-migration-evidence.yml', 'utf8');
const productionRelease = readFileSync('.github/workflows/production-release.yml', 'utf8');
const stagingCandidate = readFileSync('.github/workflows/staging-candidate.yml', 'utf8');

// Phase 0.2 Phase E (PR-A): the audit uses the separate read-only evidence role in its own main-only environment and trusted main's
// checkout; it verifies the role's least privilege before auditing. The write-capable credential never reaches it.
test('production migration evidence workflow is evidence-scoped, read-only, and sanitized', () => {
  assert.match(workflow, /\n {4}environment: production-migration-evidence\n/);
  assert.doesNotMatch(workflow, /\n {4}environment: production\n/);
  assert.match(workflow, /run: test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}\n {10}fetch-depth: 0\n {10}persist-credentials: false/);
  assert.match(workflow, /node scripts\/production-migration-boundary\.mjs evidence-role-check/);
  assert.ok(workflow.indexOf('evidence-role-check') < workflow.indexOf('audit-production-migration-evidence.mjs'), 'the role is verified before the audit reads anything');
  // PR-A v5 (F4): the third use is the optional read-only review-evidence step (same role, same environment, never an authorization).
  assert.equal((workflow.match(/secrets\.PRODUCTION_EVIDENCE_DATABASE_URL/g) ?? []).length, 3);
  // Every database URL the scripts read comes from the evidence secret; the other names appear only in emptiness probes (pinned by
  // checkProductionDatabaseCredentials in production-migration-approval-workflow.test.mjs).
  assert.equal((workflow.match(/PRODUCTION_SUPABASE_DB_URL: \$\{\{/g) ?? []).length, 3);
  assert.equal((workflow.match(/PRODUCTION_SUPABASE_DB_URL: \$\{\{ secrets\.PRODUCTION_EVIDENCE_DATABASE_URL \}\}/g) ?? []).length, 3);
  assert.match(workflow, /candidate_sha:\n {8}description: [^\n]*\n {8}required: false\n {8}type: string\n {8}default: ''/);
  // The production target guard now runs inside the trusted boundary (evidence-role-check) before any database access.
  const boundary = readFileSync('scripts/production-migration-boundary.mjs', 'utf8');
  const roleCheck = boundary.slice(boundary.indexOf('export function evidenceRoleCheck'), boundary.indexOf('export function reviewEvidence'));
  assert.ok(roleCheck.indexOf('targetGuard(ctx, env)') > 0 && roleCheck.indexOf('targetGuard(ctx, env)') < roleCheck.indexOf('evidenceRole(ctx, deps)'));
  // PR-A v5 (F4): review evidence has the same order (target guard, then the role) and never authorizes, applies or records.
  const review = boundary.slice(boundary.indexOf('export function reviewEvidence'), boundary.indexOf('export const COMMANDS'));
  assert.ok(review.indexOf('targetGuard(ctx, env)') > 0 && review.indexOf('targetGuard(ctx, env)') < review.indexOf('evidenceRole(ctx, deps)') && review.indexOf('evidenceRole(ctx, deps)') < review.indexOf('loadCandidate('));
  assert.doesNotMatch(review, /authorize\(|selectAuthorization|runApply|SCHEMA_VERIFICATION_ARTIFACT/);
  assert.match(boundary, /import \{ assertProductionTarget \} from '\.\/production-target-guard\.mjs'/);
  assert.match(workflow, /audit-production-migration-evidence\.mjs --report/);
  assert.match(workflow, /actions\/upload-artifact@v7\b/);
  assert.match(workflow, /if: always\(\)/);
  assert.match(workflow, /if-no-files-found: warn/);
  assert.doesNotMatch(workflow, /supabase db push|migration repair|supabase migration|railway|\b(?:UPDATE|INSERT|DELETE|ALTER|CREATE|DROP)\s+(?:public|storage|supabase_migrations)\./i);
});

test('the investigation workflow does not replace existing release or staging migration gates', () => {
  assert.match(productionRelease, /node scripts\/production-migration-boundary\.mjs preflight/);
  assert.match(productionRelease, /node scripts\/production-migration-boundary\.mjs gate/);
  assert.match(stagingCandidate, /check-db-drift\.mjs --environment staging/);
});
