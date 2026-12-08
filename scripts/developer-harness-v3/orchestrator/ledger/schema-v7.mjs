// Developer Harness V3 (D3.8 remediation) — ledger schema V7: the database-level owner-authorization boundary, durable notification-transport health, bounded rejected-input counters and the
// widened delivery state machine. ADDITIVE and FORWARD-ONLY: V1-V6 are byte-for-byte unchanged (their digests are pinned by tests); V6 databases written by the reviewed candidate upgrade through
// this migration unchanged. The only object V7 replaces is `notification_deliveries`, rebuilt (rows, ids and links kept) ONLY to widen its state/severity CHECK; nothing references it but itself.
// Nothing here performs or authorizes an effect.

// "enforced" = the sticky D3.8 flag (set by every controller start, never clearable); "a consumed <action> challenge of task X exists" = an authenticated, single-use owner decision is being applied
// in THIS very transaction (a challenge is 'consumed' only between the evidence consumption and the end of the applying transaction; it ends 'applied').
const ENF = "(SELECT value FROM meta WHERE key = 'ops:owner_decision_enforced') = '1'"
const consumed = (task, action) => `EXISTS (SELECT 1 FROM owner_challenges c WHERE c.task_id = ${task} AND c.action = '${action}' AND c.status = 'consumed')`
const keyTask = (prefix) => `substr(NEW.key, ${prefix.length + 1})`
const keyTaskOld = (prefix) => `substr(OLD.key, ${prefix.length + 1})`

export const V7 = `
-- ============================================================ 1. OWNER AUTHORIZATION BELOW THE CONTROLLER (S-M1)
-- A challenge can only be CREATED open, and can only become 'consumed' when it names REAL, consumed, un-invalidated owner_decision evidence of the same task whose signed payload carries
-- exactly this challenge id and action. A caller cannot mint a 'consumed' challenge to unlock the triggers below.
CREATE TRIGGER owner_challenges_insert_open BEFORE INSERT ON owner_challenges WHEN NEW.status <> 'open' OR NEW.evidence_id IS NOT NULL OR NEW.consumed_at IS NOT NULL OR NEW.applied_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'LEDGER.CHALLENGE_MUST_BE_CREATED_OPEN'); END;
CREATE TRIGGER owner_challenges_consume_needs_evidence BEFORE UPDATE OF status ON owner_challenges WHEN NEW.status = 'consumed' AND OLD.status <> 'consumed'
  AND NOT EXISTS (SELECT 1 FROM evidence e WHERE e.evidence_id = NEW.evidence_id AND e.task_id = NEW.task_id AND e.evidence_type = 'owner_decision' AND e.consumed_at IS NOT NULL AND e.invalidated_at IS NULL
    AND json_extract(e.envelope_json, '$.payload.decision.owner_action_id') = NEW.challenge_id AND json_extract(e.envelope_json, '$.payload.decision.action') = NEW.action)
  BEGIN SELECT RAISE(ABORT, 'LEDGER.CHALLENGE_CONSUMPTION_WITHOUT_EVIDENCE'); END;

-- resume_suspended: a TERMINAL suspension (automatic engineering has stopped for good) can be neither cleared, replaced nor downgraded without an authenticated resume decision for that task.
CREATE TRIGGER suspensions_terminal_no_delete BEFORE DELETE ON suspensions WHEN OLD.disposition = 'terminal' AND ${ENF} AND NOT ${consumed('OLD.task_id', 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER suspensions_terminal_no_replace BEFORE INSERT ON suspensions WHEN ${ENF} AND EXISTS (SELECT 1 FROM suspensions s WHERE s.task_id = NEW.task_id AND s.disposition = 'terminal') AND NOT ${consumed('NEW.task_id', 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER suspensions_terminal_no_downgrade BEFORE UPDATE ON suspensions WHEN OLD.disposition = 'terminal' AND (NEW.disposition <> 'terminal' OR NEW.task_id <> OLD.task_id) AND ${ENF} AND NOT ${consumed('OLD.task_id', 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;

-- the FRESH-BUDGET reset itself. These per-task counters are what an owner resume resets; automatic bounded recovery only ever moves them forward:
--   session_offset:<task> / suspension_gen:<task>  start a new generation (fresh session budget)    -> only with a consumed resume_suspended challenge
--   epoch:<task>                                   may rise (a new suspension epoch), never fall    -> a lower value needs the challenge
--   epoch_floor:<task>                             restarts the per-epoch counts: automatic recovery does it while the cool-down suspension it ends still exists (the engine writes the floor
--                                                  BEFORE clearing it); anything else needs the challenge
CREATE TRIGGER meta_budget_generation_i BEFORE INSERT ON meta WHEN (NEW.key LIKE 'session_offset:%' OR NEW.key LIKE 'suspension_gen:%') AND ${ENF}
  AND NOT ${consumed(`CASE WHEN NEW.key LIKE 'session_offset:%' THEN ${keyTask('session_offset:')} ELSE ${keyTask('suspension_gen:')} END`, 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER meta_budget_generation_u BEFORE UPDATE ON meta WHEN (OLD.key LIKE 'session_offset:%' OR OLD.key LIKE 'suspension_gen:%') AND ${ENF}
  AND NOT ${consumed(`CASE WHEN OLD.key LIKE 'session_offset:%' THEN ${keyTaskOld('session_offset:')} ELSE ${keyTaskOld('suspension_gen:')} END`, 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER meta_budget_generation_d BEFORE DELETE ON meta WHEN (OLD.key LIKE 'session_offset:%' OR OLD.key LIKE 'suspension_gen:%') AND ${ENF}
  AND NOT ${consumed(`CASE WHEN OLD.key LIKE 'session_offset:%' THEN ${keyTaskOld('session_offset:')} ELSE ${keyTaskOld('suspension_gen:')} END`, 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER meta_epoch_never_falls_i BEFORE INSERT ON meta WHEN NEW.key LIKE 'epoch:%' AND ${ENF} AND EXISTS (SELECT 1 FROM meta m WHERE m.key = NEW.key AND CAST(NEW.value AS INTEGER) < CAST(m.value AS INTEGER))
  AND NOT ${consumed(keyTask('epoch:'), 'resume_suspended')} BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER meta_epoch_never_falls_u BEFORE UPDATE ON meta WHEN OLD.key LIKE 'epoch:%' AND ${ENF} AND CAST(NEW.value AS INTEGER) < CAST(OLD.value AS INTEGER)
  AND NOT ${consumed(keyTaskOld('epoch:'), 'resume_suspended')} BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER meta_epoch_floor_i BEFORE INSERT ON meta WHEN NEW.key LIKE 'epoch_floor:%' AND ${ENF}
  AND NOT EXISTS (SELECT 1 FROM suspensions s WHERE s.task_id = ${keyTask('epoch_floor:')} AND s.disposition = 'cooling_down') AND NOT ${consumed(keyTask('epoch_floor:'), 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
CREATE TRIGGER meta_epoch_floor_u BEFORE UPDATE ON meta WHEN OLD.key LIKE 'epoch_floor:%' AND ${ENF}
  AND NOT EXISTS (SELECT 1 FROM suspensions s WHERE s.task_id = ${keyTaskOld('epoch_floor:')} AND s.disposition = 'cooling_down') AND NOT ${consumed(keyTaskOld('epoch_floor:'), 'resume_suspended')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_RESUME_UNAUTHENTICATED'); END;
-- per-fingerprint retry budgets are cleared only (a) when a suspension is being entered (the next epoch's fresh per-fingerprint budget: the suspension row already exists) or (b) by an authenticated
-- unblock / resume decision for that task
CREATE TRIGGER retry_budgets_reset_needs_authority BEFORE DELETE ON retry_budgets WHEN ${ENF} AND NOT EXISTS (SELECT 1 FROM suspensions s WHERE s.task_id = OLD.task_id)
  AND NOT ${consumed('OLD.task_id', 'resume_suspended')} AND NOT ${consumed('OLD.task_id', 'unblock')} BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_BUDGET_RESET_UNAUTHENTICATED'); END;
-- a task becomes cancelled (terminal, permanent) only through an authenticated cancel decision
CREATE TRIGGER tasks_cancel_needs_authority BEFORE UPDATE OF cancelled ON tasks WHEN NEW.cancelled = 1 AND OLD.cancelled = 0 AND ${ENF} AND NOT ${consumed('OLD.task_id', 'cancel')}
  BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_CANCEL_UNAUTHENTICATED'); END;

-- ============================================================ 2. NOTIFICATION DELIVERY: parked / undeliverable states (C-H1)
-- notification_deliveries is rebuilt (rows, ids and links kept) ONLY to widen state: 'parked' = the transport is down, the message waits for a health probe WITHOUT consuming attempts; 'undeliverable' = a
-- permanent rejection that the bounded safe fallback could not fix: a persistent, ACTIONABLE undelivered status (shown on the dashboard), never retried unchanged. Columns added: parked_at, first_failure_at,
-- fallback_level (0 = full text, 1 = minimal notice), surfaced_in (the recovery-summary delivery that re-surfaced it).
CREATE TABLE notification_deliveries_v7 (
  delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_id INTEGER NOT NULL REFERENCES outbox(outbox_id),
  transport TEXT NOT NULL CHECK (transport IN ('telegram')),
  audience TEXT NOT NULL CHECK (audience IN ('dashboard_only','owner')),
  severity TEXT NOT NULL CHECK (severity IN ('info','milestone','attention','incident')),
  group_key TEXT,
  group_count INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('not_applicable','pending','claimed','sending','sent','ambiguous','failed','suppressed','parked','undeliverable')),
  attempts INTEGER NOT NULL DEFAULT 0,
  ambiguous_resends INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  claimed_at INTEGER,
  claim_expires_at INTEGER,
  send_started_at INTEGER,
  remote_ref TEXT,
  last_code TEXT,
  suppressed_into INTEGER REFERENCES notification_deliveries_v7(delivery_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  parked_at INTEGER,
  first_failure_at INTEGER,
  fallback_level INTEGER NOT NULL DEFAULT 0 CHECK (fallback_level IN (0,1)),
  surfaced_in INTEGER REFERENCES notification_deliveries_v7(delivery_id),
  UNIQUE (outbox_id, transport)
) STRICT;
INSERT INTO notification_deliveries_v7(delivery_id,outbox_id,transport,audience,severity,group_key,group_count,state,attempts,ambiguous_resends,next_attempt_at,claimed_at,claim_expires_at,send_started_at,remote_ref,last_code,suppressed_into,created_at,updated_at)
  SELECT delivery_id,outbox_id,transport,audience,severity,group_key,group_count,state,attempts,ambiguous_resends,next_attempt_at,claimed_at,claim_expires_at,send_started_at,remote_ref,last_code,suppressed_into,created_at,updated_at FROM notification_deliveries;
DROP TABLE notification_deliveries;
ALTER TABLE notification_deliveries_v7 RENAME TO notification_deliveries;
UPDATE sqlite_sequence SET name = 'notification_deliveries' WHERE name = 'notification_deliveries_v7';
CREATE INDEX notification_deliveries_due ON notification_deliveries(transport, state, next_attempt_at);
CREATE INDEX notification_deliveries_group ON notification_deliveries(transport, group_key, state);
CREATE INDEX notification_deliveries_budget ON notification_deliveries(transport, audience, severity, created_at);
CREATE TRIGGER notification_deliveries_identity BEFORE UPDATE OF outbox_id, transport, created_at ON notification_deliveries BEGIN SELECT RAISE(ABORT, 'LEDGER.DELIVERY_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER notification_deliveries_no_delete BEFORE DELETE ON notification_deliveries BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
CREATE TRIGGER notification_deliveries_final BEFORE UPDATE OF state ON notification_deliveries WHEN OLD.state IN ('sent','failed','suppressed','not_applicable') AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT, 'LEDGER.DELIVERY_FINAL'); END;

-- durable transport health: one row per transport. Outage, probe schedule and the pending recovery summary survive a restart (the old in-meta pause flags did not describe WHY or since when).
CREATE TABLE transport_health (
  transport TEXT PRIMARY KEY CHECK (transport IN ('telegram')),
  state TEXT NOT NULL CHECK (state IN ('healthy','degraded','down','auth_failed','rate_limited','config_rejected','half_open')),
  since INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_failure_at INTEGER,
  last_code TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  outage_started_at INTEGER,
  paused_until INTEGER,
  next_probe_at INTEGER,
  probe_attempts INTEGER NOT NULL DEFAULT 0,
  recovered_at INTEGER,
  summary_due INTEGER NOT NULL DEFAULT 0 CHECK (summary_due IN (0,1)),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER transport_health_no_delete BEFORE DELETE ON transport_health BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;

-- ============================================================ 3. REJECTED / UNAUTHORIZED INPUT: FIXED-CARDINALITY COUNTERS (S-M4)
-- Transport diagnostics for input that did NOT come from the authenticated owner are not security evidence and must not grow with attacker input. They are aggregated into counters whose KEYS come from a
-- fixed vocabulary (reject code, one of 64 hashed sender buckets, one of 168 hour-of-week slots) and the database itself caps the table at 512 rows, whatever the application does.
CREATE TABLE rejected_input_counters (
  transport TEXT NOT NULL CHECK (transport IN ('telegram')),
  kind TEXT NOT NULL CHECK (kind IN ('code','sender_bucket','hour_of_week','total')),
  slot TEXT NOT NULL CHECK (length(slot) <= 40),
  n INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (transport, kind, slot)
) STRICT;
CREATE TRIGGER rejected_input_counters_bounded BEFORE INSERT ON rejected_input_counters WHEN (SELECT COUNT(*) FROM rejected_input_counters) >= 512 BEGIN SELECT RAISE(ABORT, 'LEDGER.COUNTER_TABLE_FULL'); END;
CREATE TRIGGER rejected_input_counters_no_delete BEFORE DELETE ON rejected_input_counters BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;

-- ============================================================ 4. MAINTENANCE: recoverable dependencies are probed, not abandoned (C-M4)
ALTER TABLE maintenance_jobs ADD COLUMN recovery_class TEXT NOT NULL DEFAULT 'probe' CHECK (recovery_class IN ('probe','owner'));
ALTER TABLE maintenance_jobs ADD COLUMN last_alert_at INTEGER;
ALTER TABLE maintenance_jobs ADD COLUMN probes INTEGER NOT NULL DEFAULT 0;
INSERT INTO authority_log(kind,ref,at) VALUES ('schema_v7_baseline', 'migration', 0);
`
