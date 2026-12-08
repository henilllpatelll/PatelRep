// Developer Harness V3 (D3.8) — ledger schema V6 (operations interface: observations, notification deliveries, inbound transport updates, owner-decision challenges, audit, maintenance).
// ADDITIVE: V1-V5 are byte-for-byte unchanged (their digests are pinned by tests). The only object V6 replaces is the `outbox` table, rebuilt (rows kept, AUTOINCREMENT ids kept) ONLY to WIDEN its
// kind CHECK by two operational kinds, exactly as V2 and V4 did; it happens BEFORE any V6 table that references the outbox exists. Nothing here performs or authorizes an effect.
export const V6 = `
-- two operational outbox kinds: a maintenance circuit exhausted / needing the owner, and the receipt of an authenticated owner decision (widen by rebuild; rows and ids kept)
CREATE TABLE outbox_v6 (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('completion','genuine_blocker','handoff_ready','production_incident','technical_suspension','delivery_status','maintenance_alert','owner_decision')),
  dedupe_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','claimed','sent')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
INSERT INTO outbox_v6 SELECT * FROM outbox;
DROP TABLE outbox;
ALTER TABLE outbox_v6 RENAME TO outbox;

-- normalized, CONTROLLER-ORIGINATED observations the ledger did not previously keep (governor state, context measurement, heartbeat). Append-only: a fact is never rewritten, only superseded by a later row.
-- fresh_until is the observer's own statement of how long the fact may be shown as current; the projection never extends it.
CREATE TABLE controller_observations (
  obs_id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('subscription_governor','resource_governor','context_utilization','controller_heartbeat','notification_transport','ledger_backup')),
  subject TEXT NOT NULL DEFAULT '',
  observed_at INTEGER NOT NULL,
  fresh_until INTEGER,
  payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
) STRICT;
CREATE INDEX controller_observations_kind ON controller_observations(kind, subject, obs_id);
CREATE TRIGGER controller_observations_append_only_u BEFORE UPDATE ON controller_observations BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
CREATE TRIGGER controller_observations_append_only_d BEFORE DELETE ON controller_observations BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;

-- transport-specific delivery state for an outbox event. The outbox says "this event exists"; a delivery row says "what became of it on ONE transport". Never exactly-once: 'ambiguous' is a real state.
CREATE TABLE notification_deliveries (
  delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_id INTEGER NOT NULL REFERENCES outbox(outbox_id),
  transport TEXT NOT NULL CHECK (transport IN ('telegram')),
  audience TEXT NOT NULL CHECK (audience IN ('dashboard_only','owner')),
  severity TEXT NOT NULL CHECK (severity IN ('info','milestone','attention','incident')),
  group_key TEXT,
  group_count INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('not_applicable','pending','claimed','sending','sent','ambiguous','failed','suppressed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  ambiguous_resends INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  claimed_at INTEGER,
  claim_expires_at INTEGER,
  send_started_at INTEGER,
  remote_ref TEXT,
  last_code TEXT,
  suppressed_into INTEGER REFERENCES notification_deliveries(delivery_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (outbox_id, transport)
) STRICT;
CREATE INDEX notification_deliveries_due ON notification_deliveries(transport, state, next_attempt_at);
CREATE INDEX notification_deliveries_group ON notification_deliveries(transport, group_key, state);
CREATE TRIGGER notification_deliveries_identity BEFORE UPDATE OF outbox_id, transport, created_at ON notification_deliveries BEGIN SELECT RAISE(ABORT, 'LEDGER.DELIVERY_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER notification_deliveries_no_delete BEFORE DELETE ON notification_deliveries BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
-- a delivery that reached a terminal state is final (a duplicate fan-out or a late ack can never reopen it)
CREATE TRIGGER notification_deliveries_final BEFORE UPDATE OF state ON notification_deliveries WHEN OLD.state IN ('sent','failed','suppressed','not_applicable') AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT, 'LEDGER.DELIVERY_FINAL'); END;

-- every inbound transport update, recorded BEFORE it is acted on: a replayed or duplicated update id is detected by the primary key, never by memory
CREATE TABLE inbound_updates (
  transport TEXT NOT NULL CHECK (transport IN ('telegram')),
  update_id INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  chat_id INTEGER,
  from_id INTEGER,
  status TEXT NOT NULL CHECK (status IN ('accepted','processed','rejected')),
  reject_code TEXT,
  command TEXT,
  digest TEXT NOT NULL,
  processed_at INTEGER,
  PRIMARY KEY (transport, update_id)
) STRICT;
CREATE TRIGGER inbound_updates_no_delete BEFORE DELETE ON inbound_updates BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
CREATE TRIGGER inbound_updates_identity BEFORE UPDATE OF transport, update_id, received_at, digest ON inbound_updates BEGIN SELECT RAISE(ABORT, 'LEDGER.INBOUND_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER inbound_updates_final BEFORE UPDATE OF status ON inbound_updates WHEN OLD.status IN ('processed','rejected') AND NEW.status <> OLD.status BEGIN SELECT RAISE(ABORT, 'LEDGER.INBOUND_FINAL'); END;
-- the durable long-polling offset; it can only move forward
CREATE TABLE transport_offsets (transport TEXT PRIMARY KEY CHECK (transport IN ('telegram')), next_offset INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TRIGGER transport_offsets_monotonic BEFORE UPDATE OF next_offset ON transport_offsets WHEN NEW.next_offset < OLD.next_offset BEGIN SELECT RAISE(ABORT, 'LEDGER.OFFSET_MONOTONIC'); END;
CREATE TRIGGER transport_offsets_no_delete BEFORE DELETE ON transport_offsets BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;

-- an owner-decision CHALLENGE: the controller's exact statement of what a decision would do. challenge_id IS the owner_action_id (a commitment to challenge_digest), so a signature over the
-- owner_action_id binds task, action, blocker, state revision, policy revision, restore epoch, nonce and expiry without widening the evidence payload.
CREATE TABLE owner_challenges (
  challenge_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  action TEXT NOT NULL CHECK (action IN ('unblock','cancel','resume_suspended')),
  repository TEXT NOT NULL,
  policy_revision TEXT NOT NULL,
  state_revision INTEGER NOT NULL,
  fencing_token INTEGER NOT NULL,
  blocker_ref TEXT NOT NULL,
  restore_epoch TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  challenge_digest TEXT NOT NULL,
  challenge_json TEXT NOT NULL,
  channel TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','consumed','applied','withdrawn')),
  evidence_id TEXT UNIQUE,
  consumed_at INTEGER,
  applied_at INTEGER,
  withdrawn_reason TEXT
) STRICT;
-- at most one live challenge per (task, action): asking again returns / replaces nothing silently
CREATE UNIQUE INDEX one_live_challenge ON owner_challenges(task_id, action) WHERE status IN ('open','consumed');
CREATE TRIGGER owner_challenges_identity BEFORE UPDATE OF challenge_id, task_id, action, repository, policy_revision, state_revision, fencing_token, blocker_ref, restore_epoch, nonce, challenge_digest, challenge_json, channel, issued_at, expires_at ON owner_challenges BEGIN SELECT RAISE(ABORT, 'LEDGER.CHALLENGE_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER owner_challenges_no_delete BEFORE DELETE ON owner_challenges BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
-- open -> consumed -> applied, or open -> withdrawn. Nothing moves backwards; a consumed challenge can never be opened again (no resurrection, no second consumption)
CREATE TRIGGER owner_challenges_transitions BEFORE UPDATE OF status ON owner_challenges WHEN NOT ((OLD.status = 'open' AND NEW.status IN ('consumed','withdrawn')) OR (OLD.status = 'consumed' AND NEW.status = 'applied') OR NEW.status = OLD.status) BEGIN SELECT RAISE(ABORT, 'LEDGER.CHALLENGE_TRANSITION'); END;
CREATE TRIGGER al_owner_challenge_issued AFTER INSERT ON owner_challenges BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('owner_challenge_issued', NEW.challenge_id, NEW.issued_at); END;
CREATE TRIGGER al_owner_challenge_consumed AFTER UPDATE OF status ON owner_challenges WHEN NEW.status = 'consumed' AND OLD.status <> 'consumed' BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('owner_challenge_consumed', NEW.challenge_id, COALESCE(NEW.consumed_at, 0)); END;
CREATE TRIGGER al_owner_challenge_applied AFTER UPDATE OF status ON owner_challenges WHEN NEW.status = 'applied' AND OLD.status <> 'applied' BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('owner_challenge_applied', NEW.challenge_id, COALESCE(NEW.applied_at, 0)); END;

-- DEFENCE IN DEPTH BELOW THE CONTROLLER (G-OWNER-ACTION-EVIDENCE): once the controller has switched enforcement on (meta ops:owner_decision_enforced = 1, set by OwnerDecisions.install on every
-- controller start and sticky afterwards), NO lifecycle event may carry an owner_action_id unless it names a challenge of THAT task that is 'consumed' (an authenticated, single-use owner decision being
-- applied in this very transaction). A bare id is refused by the database itself, whichever process or code path wrote the event.
CREATE TRIGGER task_events_owner_action_authenticated BEFORE INSERT ON task_events WHEN json_extract(NEW.event_json, '$.owner_action_id') IS NOT NULL AND (SELECT value FROM meta WHERE key = 'ops:owner_decision_enforced') = '1'
  AND NOT EXISTS (SELECT 1 FROM owner_challenges c WHERE c.challenge_id = json_extract(NEW.event_json, '$.owner_action_id') AND c.task_id = NEW.task_id AND c.status = 'consumed') BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_ACTION_UNAUTHENTICATED'); END;
CREATE TRIGGER meta_owner_enforcement_sticky_i BEFORE INSERT ON meta WHEN NEW.key = 'ops:owner_decision_enforced' AND NEW.value <> '1' AND EXISTS (SELECT 1 FROM meta WHERE key = 'ops:owner_decision_enforced' AND value = '1') BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_ENFORCEMENT_IS_STICKY'); END;
CREATE TRIGGER meta_owner_enforcement_sticky_u BEFORE UPDATE ON meta WHEN OLD.key = 'ops:owner_decision_enforced' AND OLD.value = '1' AND (NEW.value <> '1' OR NEW.key <> OLD.key) BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_ENFORCEMENT_IS_STICKY'); END;
CREATE TRIGGER meta_owner_enforcement_sticky_d BEFORE DELETE ON meta WHEN OLD.key = 'ops:owner_decision_enforced' AND OLD.value = '1' BEGIN SELECT RAISE(ABORT, 'LEDGER.OWNER_ENFORCEMENT_IS_STICKY'); END;

-- append-only audit of authentication outcomes and every mutation request on the operations interface (reads are not audited; denials and mutations always are)
CREATE TABLE ops_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('dashboard','telegram','maintenance','system')),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok','denied','error')),
  code TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
) STRICT;
CREATE TRIGGER ops_audit_append_only_u BEFORE UPDATE ON ops_audit BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
CREATE TRIGGER ops_audit_append_only_d BEFORE DELETE ON ops_audit BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;

-- deterministic maintenance: persisted schedule, run budget per window and circuit breaker per job. A restart reads these rows; it never resets them.
CREATE TABLE maintenance_jobs (
  job TEXT PRIMARY KEY,
  next_due_at INTEGER NOT NULL,
  last_started_at INTEGER,
  last_finished_at INTEGER,
  last_outcome TEXT CHECK (last_outcome IN ('ok','failed','skipped','refused')),
  last_code TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL DEFAULT 0,
  runs_in_window INTEGER NOT NULL DEFAULT 0,
  total_runs INTEGER NOT NULL DEFAULT 0,
  circuit TEXT NOT NULL DEFAULT 'closed' CHECK (circuit IN ('closed','open')),
  circuit_opened_at INTEGER,
  circuit_opens INTEGER NOT NULL DEFAULT 0,
  circuit_reason TEXT
) STRICT;
CREATE TRIGGER maintenance_jobs_no_delete BEFORE DELETE ON maintenance_jobs BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
INSERT INTO authority_log(kind,ref,at) VALUES ('schema_v6_baseline', 'migration', 0);
`
