// Developer Harness V3 (D3.8 final remediation) — ledger schema V8: database-level protection for the two things the independent delta review (NF-2, NF-3) showed a SECOND LEDGER HANDLE could still undo, and the
// monotonic-budget invariants that make a budget reset an owner-only act. ADDITIVE and FORWARD-ONLY: V1-V7 are byte-for-byte unchanged (their digests are pinned by tests) and V8 only ADDS triggers; no table is
// rebuilt, no row is read or rewritten. Nothing here performs or authorizes an effect.
//
// WHAT THIS DEFENDS AGAINST, AND WHAT IT DOES NOT. These are guard rails against ordinary and accidental writes through any handle that is bound by the ledger's own triggers (a second `Ledger` handle, a
// maintenance script, a bug in a controller module). They do NOT defend against a hostile controller process that holds the database FILE: such a process can DROP a trigger, edit `meta`, or replace the file
// (R-D38-2 / R-D38-11 — closing that needs the owner's key custody, an independent witness and OS-enforced isolation, all D3.9). The statement "the database refuses X" below always means "a handle that runs
// the schema's triggers refuses X", never "an attacker with the file cannot X".
//
// "enforced" = the sticky D3.8 flag (set at every operational open and every controller start, never clearable); "a consumed <action> challenge of task X exists" = an authenticated, single-use owner decision is
// being applied in THIS very transaction (V7 / doc 50 §5).
const ENF = "(SELECT value FROM meta WHERE key = 'ops:owner_decision_enforced') = '1'"
const consumed = (task, action) => `EXISTS (SELECT 1 FROM owner_challenges c WHERE c.task_id = ${task} AND c.action = '${action}' AND c.status = 'consumed')`

export const V8 = `
-- ============================================================ 1. OWNER KEY REVOCATION IS STICKY (NF-3)
-- A revocation is a row in meta (ops:owner_key_revoked:<key id>). Revocation must not be undone by ordinary controller methods, metadata updates, REPLACE or row deletion — through ANY handle. There is no
-- legitimate path that un-revokes a key (re-enrolment uses a NEW key id), so these triggers do not depend on the enforcement flag. A ledger restored from a backup that PREDATES a revocation cannot know about it:
-- that is handled by trusted revocation reconciliation (OwnerDecisions.reconcileRevocations), not by this table.
CREATE TRIGGER meta_owner_revocation_no_delete BEFORE DELETE ON meta WHEN OLD.key LIKE 'ops:owner_key_revoked:%'
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_REVOCATION_STICKY'); END;
CREATE TRIGGER meta_owner_revocation_no_update BEFORE UPDATE ON meta WHEN OLD.key LIKE 'ops:owner_key_revoked:%'
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_REVOCATION_STICKY'); END;
CREATE TRIGGER meta_owner_revocation_no_replace BEFORE INSERT ON meta WHEN NEW.key LIKE 'ops:owner_key_revoked:%' AND EXISTS (SELECT 1 FROM meta m WHERE m.key = NEW.key)
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_REVOCATION_STICKY'); END;

-- ============================================================ 2. BUDGETS ARE MONOTONIC; EVIDENCE OF SPENT BUDGET IS APPEND-ONLY (NF-2)
-- Automatic bounded recovery only ever moves a per-fingerprint budget FORWARD (recordFailure: attempts + 1, exhausted never 1 -> 0) and clears a task's budgets only (a) while entering a suspension (V7) or
-- (b) through an authenticated unblock / resume decision (V7). V8 adds the missing halves: a budget row can no longer be REWRITTEN downwards or un-exhausted, nor REPLACED by a lower one, without the same
-- authenticated decision. Automatic recovery and transactional updates are unaffected (they only increase attempts).
CREATE TRIGGER retry_budgets_monotonic BEFORE UPDATE ON retry_budgets
  WHEN ${ENF} AND (NEW.attempts < OLD.attempts OR (OLD.exhausted = 1 AND NEW.exhausted = 0) OR NEW.task_id <> OLD.task_id OR NEW.stage <> OLD.stage OR NEW.fingerprint <> OLD.fingerprint)
    AND NOT ${consumed('OLD.task_id', 'resume_suspended')} AND NOT ${consumed('OLD.task_id', 'unblock')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_BUDGET_RESET_UNAUTHENTICATED'); END;
CREATE TRIGGER retry_budgets_no_downward_replace BEFORE INSERT ON retry_budgets
  WHEN ${ENF} AND EXISTS (SELECT 1 FROM retry_budgets r WHERE r.task_id = NEW.task_id AND r.stage = NEW.stage AND r.fingerprint = NEW.fingerprint AND (NEW.attempts < r.attempts OR (r.exhausted = 1 AND NEW.exhausted = 0)))
    AND NOT ${consumed('NEW.task_id', 'resume_suspended')} AND NOT ${consumed('NEW.task_id', 'unblock')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_BUDGET_RESET_UNAUTHENTICATED'); END;

-- The counters that BOUND automatic engineering are derived from these tables (stage failures / remediation cycles / suspensions come from recovery_history, the per-generation session cap from executions, the
-- review-round cap from reviews). Deleting rows would silently reset a budget. No code path deletes or rewrites them and no retention job exists, so with enforcement on the database refuses it. (If a retention or
-- archival path is ever introduced it must be a reviewed, owner-authorized, protected change — it cannot be an ordinary controller write.) Identity columns are immutable; the working columns (status,
-- telemetry, end reason ...) stay writable because the engine updates them.
CREATE TRIGGER recovery_history_append_only_d BEFORE DELETE ON recovery_history WHEN ${ENF}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.RECOVERY_HISTORY_APPEND_ONLY'); END;
CREATE TRIGGER recovery_history_append_only_u BEFORE UPDATE ON recovery_history WHEN ${ENF}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.RECOVERY_HISTORY_APPEND_ONLY'); END;
CREATE TRIGGER executions_no_delete BEFORE DELETE ON executions WHEN ${ENF}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.EXECUTION_HISTORY_APPEND_ONLY'); END;
CREATE TRIGGER executions_identity BEFORE UPDATE OF execution_id, task_id, role, ordinal ON executions WHEN ${ENF}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.EXECUTION_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews WHEN ${ENF}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.REVIEW_HISTORY_APPEND_ONLY'); END;
CREATE TRIGGER reviews_identity BEFORE UPDATE OF review_id, task_id, kind ON reviews WHEN ${ENF}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.REVIEW_IDENTITY_IMMUTABLE'); END;

-- ============================================================ 3. MAINTENANCE INCIDENT IDENTITY (NF-8)
-- A dependency that flaps (fails, recovers, fails again) is ONE incident, not one per opening. The incident is persisted per job so a restart neither forgets it nor re-alerts for it: when it started, how many
-- times its circuit reopened, since when the job has been quiet, and which failure codes the owner has already been told about. Purely additive columns; nothing here touches any engineering budget.
ALTER TABLE maintenance_jobs ADD COLUMN incident_started_at INTEGER;
ALTER TABLE maintenance_jobs ADD COLUMN incident_reopens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE maintenance_jobs ADD COLUMN incident_quiet_since INTEGER;
ALTER TABLE maintenance_jobs ADD COLUMN incident_codes TEXT NOT NULL DEFAULT '[]';

INSERT INTO authority_log(kind,ref,at) VALUES ('schema_v8_baseline', 'migration', 0);
`
