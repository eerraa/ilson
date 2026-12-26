// Optional v5 extension. Only the first managed writer installs these tables.
import type { DatabaseSync } from 'node:sqlite'
import { addColumns } from '../core/schema.ts'

export { hasTable } from '../state.ts'

export function requireWriter(db: DatabaseSync) {
  if (!db.isTransaction) throw new Error('No open transaction')
}

const definitions = `
CREATE TABLE IF NOT EXISTS managed_bindings (
  run_id TEXT PRIMARY KEY CHECK (length(run_id) BETWEEN 1 AND 128),
  parent_run_id TEXT CHECK (parent_run_id IS NULL OR (length(parent_run_id) BETWEEN 1 AND 128 AND parent_run_id <> run_id)),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  parent_relation TEXT CHECK (parent_relation IS NULL OR parent_relation='replacement'),
  grant_digest TEXT NOT NULL CHECK(length(grant_digest)=64),
  resume_epoch INTEGER NOT NULL,
  budget_digest TEXT NOT NULL CHECK(length(budget_digest)=64),
  verifier_epoch INTEGER,
  verifier_ref TEXT,
  verifier_generation TEXT,
  spec_ref TEXT,
  required_checks TEXT NOT NULL CHECK(json_valid(required_checks)),
  trusted_verifiers TEXT NOT NULL CHECK(json_valid(trusted_verifiers)),
  local_spec_digest TEXT,
  session_attempt TEXT,
  exchange_connection TEXT,
  exchange_agent TEXT,
  exchange_generation TEXT,
  exchange_epoch INTEGER,
  exchange_dir TEXT,
  connection TEXT NOT NULL REFERENCES connections(id),
  worker_agent TEXT NOT NULL CHECK (length(worker_agent) BETWEEN 1 AND 40 AND worker_agent NOT GLOB '*[^a-z0-9-]*'),
  verifier_connection TEXT REFERENCES connections(id),
  verifier_agent TEXT CHECK (verifier_agent IS NULL OR (length(verifier_agent) BETWEEN 1 AND 40 AND verifier_agent NOT GLOB '*[^a-z0-9-]*')),
  verifier_detached INTEGER NOT NULL DEFAULT 0 CHECK (verifier_detached IN (0, 1)),
  generation TEXT NOT NULL CHECK (length(generation) BETWEEN 1 AND 128),
  mode TEXT NOT NULL CHECK (mode IN ('mcp', 'pi_bridge')),
  verify_mode TEXT NOT NULL CHECK (verify_mode IN ('required', 'optional', 'none')),
  spec_hash TEXT CHECK (verify_mode <> 'required' OR (spec_hash IS NOT NULL AND length(spec_hash) = 64)),
  deadline INTEGER NOT NULL CHECK (deadline > 0),
  status TEXT NOT NULL CHECK (status IN (
    'bound', 'running', 'awaiting_approval', 'awaiting_decision',
    'review_candidate', 'blocked', 'interrupted', 'uncertain', 'completed', 'revoked'
  )),
  -- Pinned once. A different private directory cannot start another history.
  session_dir_real TEXT,
  session_file TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((parent_run_id IS NULL) = (parent_relation IS NULL)),
  CHECK (verifier_detached=0 OR (verifier_connection IS NULL AND status IN ('blocked','completed','revoked'))),
  CHECK ((verifier_connection IS NULL) = (verifier_agent IS NULL)),
  CHECK (verifier_connection IS NULL OR verifier_connection <> connection),
  CHECK (
    verify_mode = 'none'
    OR verifier_connection IS NOT NULL
    OR (verifier_detached = 1 AND status IN ('blocked', 'completed', 'revoked'))
  ),
  CHECK ((session_dir_real IS NULL) = (session_file IS NULL))
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS managed_bindings_single_replacement
  ON managed_bindings(parent_run_id) WHERE parent_relation='replacement';

CREATE UNIQUE INDEX IF NOT EXISTS managed_bindings_active_worker
  ON managed_bindings(connection, worker_agent)
  WHERE status NOT IN ('completed', 'revoked');

CREATE INDEX IF NOT EXISTS managed_bindings_verifier_conn
  ON managed_bindings(verifier_connection)
  WHERE verifier_connection IS NOT NULL;

CREATE TABLE IF NOT EXISTS managed_budgets (
  run_id TEXT PRIMARY KEY REFERENCES managed_bindings(run_id),
  parent_run_id TEXT,
  scope_hash TEXT CHECK (scope_hash IS NULL OR length(scope_hash) = 64),
  generation TEXT NOT NULL CHECK (length(generation) BETWEEN 1 AND 128),
  initial_follow_ups INTEGER NOT NULL CHECK (initial_follow_ups >= 0),
  initial_review_cap INTEGER NOT NULL CHECK (initial_review_cap IN (0, 1)),
  initial_check_cap INTEGER NOT NULL CHECK (initial_check_cap >= 0),
  initial_deadline INTEGER NOT NULL CHECK (initial_deadline > 0),
  effective_deadline INTEGER NOT NULL CHECK (effective_deadline > 0 AND effective_deadline <= initial_deadline),
  follow_ups_used INTEGER NOT NULL DEFAULT 0 CHECK (follow_ups_used >= 0 AND follow_ups_used <= initial_follow_ups),
  reviews_used INTEGER NOT NULL DEFAULT 0 CHECK (reviews_used >= 0 AND reviews_used <= initial_review_cap),
  checks_used INTEGER NOT NULL DEFAULT 0 CHECK (checks_used >= 0 AND (initial_check_cap IS NULL OR checks_used <= initial_check_cap)),
  last_attempt_id TEXT NOT NULL CHECK (length(last_attempt_id) BETWEEN 1 AND 128),
  uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1)),
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS managed_budget_deductions (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 160),
  run_id TEXT NOT NULL REFERENCES managed_budgets(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (kind IN ('follow_up', 'review', 'check', 'legacy_review_sync', 'uncertain_mark')),
  delta INTEGER NOT NULL CHECK (delta >= 0),
  base_revision TEXT,
  input_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS managed_budget_deductions_run
  ON managed_budget_deductions(run_id, created_at);

CREATE TABLE IF NOT EXISTS managed_resume_requests (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 160),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  expected_attempt_id TEXT NOT NULL CHECK (length(expected_attempt_id) BETWEEN 1 AND 128),
  new_attempt_id TEXT NOT NULL CHECK (length(new_attempt_id) BETWEEN 1 AND 128),
  decision_ref TEXT NOT NULL UNIQUE,
  reason TEXT NOT NULL CHECK (reason IN (
    'interruption_cleared', 'explicit_uncertain_resume', 'decision_resolved', 'follow_up_approved'
  )),
  explicit_ack INTEGER NOT NULL DEFAULT 0 CHECK (explicit_ack IN (0, 1)),
  created_at INTEGER NOT NULL,
  CHECK (new_attempt_id <> expected_attempt_id),
  UNIQUE (run_id, new_attempt_id)
) STRICT;

CREATE TABLE IF NOT EXISTS managed_checks (
  request_id TEXT NOT NULL UNIQUE CHECK(length(request_id) BETWEEN 1 AND 160),
  logical_check_id TEXT NOT NULL,
  check_no INTEGER NOT NULL CHECK(check_no>0),
  verifier_generation TEXT NOT NULL,
  verifier_ref TEXT NOT NULL,
  journal_path_sha256 TEXT NOT NULL,
  journal_identity TEXT NOT NULL,
  check_args_json TEXT NOT NULL CHECK(json_valid(check_args_json)),
  build_args_json TEXT CHECK(build_args_json IS NULL OR json_valid(build_args_json)),
  check_id TEXT PRIMARY KEY CHECK (length(check_id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  submission_id TEXT NOT NULL CHECK (length(submission_id) BETWEEN 1 AND 128),
  submission_root_digest TEXT NOT NULL CHECK (length(submission_root_digest) = 64),
  verifier_connection_key TEXT NOT NULL CHECK (length(verifier_connection_key) = 12),
  verifier_agent TEXT NOT NULL CHECK (length(verifier_agent) BETWEEN 1 AND 40),
  check_spec_hash TEXT NOT NULL CHECK (length(check_spec_hash) = 64),
  check_op TEXT NOT NULL CHECK (length(check_op) BETWEEN 1 AND 256),
  expected_check_fingerprint TEXT NOT NULL CHECK (length(expected_check_fingerprint) = 64),
  check_job TEXT,
  build_op TEXT CHECK (build_op IS NULL OR length(build_op) BETWEEN 1 AND 256),
  expected_build_fingerprint TEXT CHECK (expected_build_fingerprint IS NULL OR length(expected_build_fingerprint) = 64),
  build_job TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'prepared', 'running', 'passed', 'failed', 'missing', 'blocked', 'interrupted', 'awaiting_decision'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, attempt_id, submission_id, check_spec_hash, logical_check_id, check_no),
  UNIQUE (run_id, attempt_id, check_op)
) STRICT;
CREATE INDEX IF NOT EXISTS managed_checks_active
  ON managed_checks(run_id, attempt_id)
  WHERE status IN ('prepared', 'running');

CREATE TABLE IF NOT EXISTS verification_receipts (
  receipt_id TEXT PRIMARY KEY CHECK (length(receipt_id) = 64),
  check_id TEXT NOT NULL UNIQUE REFERENCES managed_checks(check_id),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  submission_id TEXT NOT NULL CHECK (length(submission_id) BETWEEN 1 AND 128),
  submission_root_digest TEXT NOT NULL CHECK (length(submission_root_digest) = 64),
  verifier_connection_key TEXT NOT NULL CHECK (length(verifier_connection_key) = 12),
  verifier_agent TEXT NOT NULL CHECK (length(verifier_agent) BETWEEN 1 AND 40),
  check_spec_hash TEXT NOT NULL CHECK (length(check_spec_hash) = 64),
  check_op TEXT NOT NULL,
  check_job TEXT,
  check_fingerprint TEXT NOT NULL CHECK (length(check_fingerprint) = 64),
  build_op TEXT,
  build_job TEXT,
  build_fingerprint TEXT CHECK (build_fingerprint IS NULL OR length(build_fingerprint) = 64),
  revision TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN (
    'passed', 'failed', 'missing', 'blocked', 'interrupted', 'awaiting_decision'
  )),
  coverage_json TEXT NOT NULL CHECK (json_valid(coverage_json)),
  verified_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS verification_receipts_run
  ON verification_receipts(run_id, attempt_id, verified_at DESC);

CREATE TABLE IF NOT EXISTS host_events_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_id TEXT NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (kind IN (
    'approval_requested', 'approval_resolved', 'decision_needed', 'review_candidate',
    'follow_up_recommended', 'blocked', 'budget_exhausted', 'execution_interrupted'
  )),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(CAST(payload_json AS BLOB))<=4096),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  created_at INTEGER NOT NULL,
  acked_at INTEGER,
  dedupe_key TEXT,
  gap INTEGER NOT NULL DEFAULT 0 CHECK(gap IN (0,1)),
  conflict INTEGER NOT NULL DEFAULT 0 CHECK (conflict IN (0, 1)),
  UNIQUE (run_id, attempt_id, dedupe_key),
  UNIQUE (run_id, attempt_id, seq)
) STRICT;
CREATE INDEX IF NOT EXISTS host_events_unacked
  ON host_events_outbox(run_id, attempt_id, seq) WHERE acked_at IS NULL;
CREATE TABLE IF NOT EXISTS managed_command_receipts (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 160),
  command TEXT NOT NULL CHECK (command IN (
    'managed-bind', 'managed-resume', 'managed-unbind',
    'managed-decision', 'verify-prepare', 'verify-finalize'
  )),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  input_sha256 TEXT NOT NULL CHECK (length(input_sha256) = 64),
  response_json TEXT NOT NULL CHECK (json_valid(response_json)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS managed_attempts (
  attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_seq>=0),
  prior_json TEXT CHECK(prior_json IS NULL OR json_valid(prior_json)),
  exchange_path_key TEXT UNIQUE, exchange_grant_key TEXT UNIQUE
) STRICT;

CREATE TABLE IF NOT EXISTS managed_activity (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL, boot TEXT NOT NULL, monitor_key TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS managed_acceptance (
  query_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL, proof_json TEXT NOT NULL CHECK(json_valid(proof_json)),
  status TEXT NOT NULL CHECK(status IN ('pending','cancel_requested','cancelled','completed','accepted_unsettled')),
  acceptance_id TEXT UNIQUE
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS managed_acceptance_lock ON managed_acceptance(run_id)
  WHERE status IN ('pending','cancel_requested');

CREATE TABLE IF NOT EXISTS managed_approval_refs (
  approval_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL, approval_ref TEXT UNIQUE NOT NULL, outcome TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS managed_retired_ids (
  digest TEXT PRIMARY KEY
) STRICT;

-- No connection or binding FK. Keep the owner's loss record after cleanup,
-- without retaining event bodies, credentials or local connection identifiers.
CREATE TABLE IF NOT EXISTS host_event_losses (
  loss_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  first_seq INTEGER NOT NULL CHECK(first_seq>0), last_seq INTEGER NOT NULL CHECK(last_seq>=first_seq),
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)), events_digest TEXT NOT NULL,
  discarded_at INTEGER NOT NULL, UNIQUE(run_id,attempt_id,first_seq)
) STRICT;

-- One automatic dot transport session per attempt. The local channel ID is kept
-- only as a digest. Open while the SDK session, its lock or a held reply may live.
CREATE TABLE IF NOT EXISTS managed_dot_sessions (
  attempt_id TEXT PRIMARY KEY CHECK (length(attempt_id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  conn_key TEXT NOT NULL UNIQUE CHECK (length(conn_key) = 64),
  peer_ref TEXT NOT NULL CHECK (length(peer_ref) BETWEEN 1 AND 128),
  files_digest TEXT NOT NULL CHECK (length(files_digest) = 64),
  pin TEXT NOT NULL CHECK (length(pin) = 64),
  boot TEXT,
  state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'aborted')),
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  CHECK ((state = 'open') = (closed_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS managed_dot_sessions_open
  ON managed_dot_sessions(run_id) WHERE state = 'open';
`
const managedTables = [...definitions.matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm)].map(m => m[1]!)

// True while any table below is missing, so a table added by an update reaches a home that already
// has the others. New columns come from core/schema.ts.
export function needsManagedTables(db: DatabaseSync) {
  return Number(db.prepare(`SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN
    (${managedTables.map(() => '?')})`).get(...managedTables)!.n) < managedTables.length
}

export function ensureManagedTables(db: DatabaseSync) {
  requireWriter(db)
  // Upgrade the optional extension in the writer transaction, preserving even
  // pending locks. The standalone database schema and read paths stay unchanged.
  const old = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='managed_acceptance'").get()
  const upgrade = old && !String(old.sql).includes("'accepted_unsettled'")
  if (upgrade) db.exec(`DROP INDEX IF EXISTS managed_acceptance_lock;
    ALTER TABLE managed_acceptance RENAME TO managed_acceptance_before_settlement`)
  db.exec(definitions)
  if (upgrade) db.exec(`INSERT INTO managed_acceptance(query_id,run_id,attempt_id,proof_json,status,acceptance_id)
    SELECT query_id,run_id,attempt_id,proof_json,status,acceptance_id FROM managed_acceptance_before_settlement;
    DROP TABLE managed_acceptance_before_settlement`)
  addColumns(db)
}
