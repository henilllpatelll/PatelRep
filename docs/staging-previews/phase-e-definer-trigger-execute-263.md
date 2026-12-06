# Staging preview review: migration 263

Registry entry: phase-e-definer-trigger-execute-263.

Merging this registry entry records the review only.
It applies nothing to any database.

## Pinned candidate

- Product PR: #282, open draft, targeting main.
- Repository: henilllpatelll/PatelRep.
- Branch: security/phase-e-migration-263
- Pinned head SHA: f4e7e21383e5a5775bde75093803d162bd5f828a
- Expected staging history head: 262.
- Expected history name: agent_verified_human_identity.
- Review window: 2026-12-06T18:22:45Z to 2026-12-13T18:22:45Z (seven days).

## Approved migration

Filename: 263_definer_trigger_function_execute_owner_only.sql

SHA-256: 1193d72f8bf951b9fe9698fe3552f4346b135f500fff20ecd5a6a74b8526067f

Exactly one migration is approved. The pinned file contains
the independently reviewed SQL without modification.

## Purpose and scope

Restrict execution of public SECURITY DEFINER trigger
functions to their owners.

The migration changes function execution privileges only.
It changes no function body, owner, trigger definition,
table definition or application row.

Existing triggers remain attached and can continue firing
under the established PostgreSQL trigger execution semantics.

The reviewed known targets are:

- public.sync_work_order_vendor_cost()
- public.guard_inspection_room_state()

The SQL also covers any other SECURITY DEFINER trigger
function in public, subject to the reviewed preconditions.

## Accepted evidence

- Independently reviewed migration compatibility tests: 13/13.
- Independently reviewed probe tests: 8/8.
- Local PostgreSQL 17.6 and 18.1 coverage.
- Frozen migration digest verified.
- Product PR CI run 47682822240: passed.
- Mobile CI run 47682822217: passed.
- Database migration replay and schema contracts: passed.
- Staging Candidate run 47684145465: expected refusal.

The ordinary staging planner classified migration 263 as
security-sensitive (dynamic_sql, security_definer) and
refused it before application. The refusal must remain intact.

## Preconditions

The registry contains four reviewed read-only probes:

1. Staging history is at the reviewed base and 263 is absent.
2. Both known definer trigger functions exist.
3. Every affected function owner is actable.
4. No affected function grants a non-owner grant option.

The preview must stop before application if any probe fails.

## Postconditions

The registry contains three reviewed read-only probes:

1. Affected definer trigger functions grant execution only
   to their owners.
2. The known trigger functions remain attached and enabled.
3. Both known function bodies match their reviewed digests.

All postconditions, migration history verification and the
trusted schema contracts must pass.

## Execution and recovery

Follow docs/STAGING_REVIEWED_MIGRATION_PREVIEW.md.

Before dispatch, confirm a recent restorable staging backup
and the required approval environment protections.

Dispatch only from trusted main with the exact registry ID,
PR number, pinned head and approved migration digest.

The plan is read-only. Application requires a separate
recorded human approval through staging-migration-approval.

No approval is granted by this document.

After application, verify normal staging behavior against
the pinned product PR. Do not rewrite migration history,
reset staging, repair history or modify an applied migration.

Any post-application failure requires staging incident
handling and a separately reviewed forward correction.

Production application and production activation are
not authorized by this review.
