import type { Migration } from './migrate.js';

/**
 * Control database schema (runner-owned metadata). Plain SQL migrations with checksums (ADR-0006).
 * Once a migration ships it is immutable: change the schema with a new migration.
 * Queue / workflow / schedule tables are added by their own phases (12.x).
 * All timestamps are UTC RFC 3339 with milliseconds (24 chars); JSON columns are validated.
 */
const INIT = `
-- Single-row workspace metadata. runner_epoch increments each time a runner acquires the workspace lock
-- (fencing token for diagnostics and stale-writer detection).
CREATE TABLE workspace_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  workspace_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  format_version INTEGER NOT NULL,
  name TEXT,
  runner_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  disabled_at TEXT CHECK (disabled_at IS NULL OR length(disabled_at) = 24)
) STRICT;

CREATE TABLE roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1))
) STRICT;

INSERT INTO roles (id, name, description, builtin) VALUES
  ('role_owner', 'owner', 'Full control of the workspace', 1),
  ('role_developer', 'developer', 'Builds and links apps; reviews plans', 1),
  ('role_member', 'member', 'Uses installed apps within granted permissions', 1),
  ('role_viewer', 'viewer', 'Read-only access within granted permissions', 1);

CREATE TABLE role_assignments (
  user_id TEXT NOT NULL REFERENCES users(id),
  role_id TEXT NOT NULL REFERENCES roles(id),
  assigned_at TEXT NOT NULL CHECK (length(assigned_at) = 24),
  PRIMARY KEY (user_id, role_id)
) STRICT;

-- Only a hash of the bearer token is stored; the token itself is shown once to its holder.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('browser', 'cli-exchange')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  expires_at TEXT NOT NULL CHECK (length(expires_at) = 24),
  last_used_at TEXT CHECK (last_used_at IS NULL OR length(last_used_at) = 24),
  consumed_at TEXT CHECK (consumed_at IS NULL OR length(consumed_at) = 24),
  revoked_at TEXT CHECK (revoked_at IS NULL OR length(revoked_at) = 24)
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);

-- App and service principals (non-human actors).
CREATE TABLE principals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('app', 'service')),
  name TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  disabled_at TEXT CHECK (disabled_at IS NULL OR length(disabled_at) = 24)
) STRICT;

-- Default deny: access exists only if a non-revoked grant says so. Revocation is a timestamp, not a delete.
CREATE TABLE grants (
  id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('role', 'user', 'installation', 'service')),
  subject_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  operations TEXT NOT NULL CHECK (json_valid(operations) AND json_type(operations) = 'array'),
  fields TEXT CHECK (fields IS NULL OR (json_valid(fields) AND json_type(fields) = 'array')),
  row_predicate TEXT CHECK (row_predicate IS NULL OR json_valid(row_predicate)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  created_by TEXT NOT NULL,
  revoked_at TEXT CHECK (revoked_at IS NULL OR length(revoked_at) = 24)
) STRICT;
CREATE INDEX grants_subject ON grants(subject_kind, subject_id) WHERE revoked_at IS NULL;
CREATE INDEX grants_resource ON grants(resource) WHERE revoked_at IS NULL;

-- Logical databases. filename is a stable internal name (never derived from the alias).
CREATE TABLE logical_databases (
  id TEXT PRIMARY KEY,
  alias TEXT NOT NULL UNIQUE CHECK (alias GLOB '[a-z]*' AND alias NOT GLOB '*[^a-z0-9_-]*' AND length(alias) <= 48),
  filename TEXT NOT NULL UNIQUE CHECK (filename NOT GLOB '*[^A-Za-z0-9_.-]*' AND filename NOT LIKE '%..%'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT;

-- Published schema definitions are immutable (enforced by trigger below). Drafts may change until published.
CREATE TABLE schema_versions (
  schema_id TEXT NOT NULL,
  version TEXT NOT NULL,
  definition_digest TEXT NOT NULL CHECK (definition_digest GLOB 'sha256:*'),
  definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
  dependencies_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(dependencies_json)),
  status TEXT NOT NULL CHECK (status IN ('draft', 'published')),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  PRIMARY KEY (schema_id, version)
) STRICT;
CREATE TRIGGER schema_versions_immutable_update BEFORE UPDATE ON schema_versions
WHEN OLD.status = 'published'
BEGIN SELECT RAISE(ABORT, 'published schema versions are immutable'); END;
CREATE TRIGGER schema_versions_immutable_delete BEFORE DELETE ON schema_versions
WHEN OLD.status = 'published'
BEGIN SELECT RAISE(ABORT, 'published schema versions are immutable'); END;

-- Binding of a schema version to a database plus its physical generation (separate from the definition).
CREATE TABLE schema_deployments (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES logical_databases(id),
  schema_id TEXT NOT NULL,
  version TEXT NOT NULL,
  physical_generation INTEGER NOT NULL CHECK (physical_generation >= 1),
  fingerprint TEXT NOT NULL,
  applied_migration_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(applied_migration_ids)),
  deployed_at TEXT NOT NULL CHECK (length(deployed_at) = 24),
  FOREIGN KEY (schema_id, version) REFERENCES schema_versions(schema_id, version),
  UNIQUE (database_id, schema_id, physical_generation)
) STRICT;

-- App versions and artifacts are content-addressed and immutable.
CREATE TABLE app_versions (
  app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  artifact_digest TEXT NOT NULL CHECK (artifact_digest GLOB 'sha256:*'),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  PRIMARY KEY (app_id, version)
) STRICT;
CREATE TRIGGER app_versions_immutable_update BEFORE UPDATE ON app_versions
BEGIN SELECT RAISE(ABORT, 'app versions are immutable'); END;
CREATE TRIGGER app_versions_immutable_delete BEFORE DELETE ON app_versions
BEGIN SELECT RAISE(ABORT, 'app versions are immutable'); END;

-- One installed (non-uninstalled) version per app per workspace.
CREATE TABLE installations (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'uninstalled')),
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  installed_at TEXT NOT NULL CHECK (length(installed_at) = 24),
  FOREIGN KEY (app_id, version) REFERENCES app_versions(app_id, version)
) STRICT;
CREATE UNIQUE INDEX installations_one_live_per_app ON installations(app_id) WHERE status <> 'uninstalled';

CREATE TABLE functions (
  function_id TEXT NOT NULL,
  version TEXT NOT NULL,
  app_id TEXT NOT NULL,
  app_version TEXT NOT NULL,
  input_schema_json TEXT NOT NULL CHECK (json_valid(input_schema_json)),
  output_schema_json TEXT NOT NULL CHECK (json_valid(output_schema_json)),
  effects_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(effects_json)),
  retry_json TEXT CHECK (retry_json IS NULL OR json_valid(retry_json)),
  deadline_ms INTEGER CHECK (deadline_ms IS NULL OR deadline_ms BETWEEN 1 AND 900000),
  PRIMARY KEY (function_id, version),
  FOREIGN KEY (app_id, app_version) REFERENCES app_versions(app_id, version)
) STRICT;

CREATE TABLE interface_versions (
  interface_id TEXT NOT NULL,
  version TEXT NOT NULL,
  definition_digest TEXT NOT NULL CHECK (definition_digest GLOB 'sha256:*'),
  definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  PRIMARY KEY (interface_id, version)
) STRICT;

CREATE TABLE extensions (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  app_version TEXT NOT NULL,
  interface_id TEXT NOT NULL,
  interface_range TEXT NOT NULL,
  slot TEXT NOT NULL,
  definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  position INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (app_id, app_version) REFERENCES app_versions(app_id, version)
) STRICT;

-- Release snapshots are immutable once prepared; the active pointer is a single row updated atomically.
CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  previous_release_id TEXT REFERENCES releases(id),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  snapshot_digest TEXT NOT NULL CHECK (snapshot_digest GLOB 'sha256:*'),
  state TEXT NOT NULL CHECK (state IN ('prepared', 'active', 'superseded', 'failed')),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  activated_at TEXT CHECK (activated_at IS NULL OR length(activated_at) = 24)
) STRICT;
CREATE TRIGGER releases_snapshot_immutable BEFORE UPDATE OF snapshot_json, snapshot_digest, previous_release_id, created_at ON releases
BEGIN SELECT RAISE(ABORT, 'release snapshots are immutable'); END;
CREATE TRIGGER releases_no_delete BEFORE DELETE ON releases
BEGIN SELECT RAISE(ABORT, 'releases are retained'); END;

CREATE TABLE active_release (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  release_id TEXT NOT NULL REFERENCES releases(id)
) STRICT;

-- Append-only audit trail. Details must already be redacted by the writer.
CREATE TABLE audit_records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL CHECK (length(at) = 24),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'service', 'app', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL,
  resource TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'denied', 'failure')),
  correlation_id TEXT,
  details_json TEXT CHECK (details_json IS NULL OR json_valid(details_json))
) STRICT;
CREATE INDEX audit_at ON audit_records(at);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_records
BEGIN SELECT RAISE(ABORT, 'audit records are append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_records
BEGIN SELECT RAISE(ABORT, 'audit records are append-only'); END;
`;

const ADD_SCHEMA_CREATED_BY = `
ALTER TABLE schema_versions ADD COLUMN created_by TEXT NOT NULL DEFAULT 'system';
`;

/**
 * Data-migration journal (05.05–05.07) plus deployment activation status.
 * status on schema_deployments: only one 'active' per (database_id, schema_id) is meaningful;
 * older rows are 'superseded', rolled-back targets stay as 'forensic' so generation numbers
 * remain reserved and tables can be kept for recovery.
 */
const DATA_MIGRATION_JOURNAL = `
ALTER TABLE schema_deployments ADD COLUMN status TEXT NOT NULL DEFAULT 'active';

UPDATE schema_deployments
SET status = 'superseded'
WHERE EXISTS (
  SELECT 1 FROM schema_deployments AS newer
  WHERE newer.database_id = schema_deployments.database_id
    AND newer.schema_id = schema_deployments.schema_id
    AND newer.physical_generation > schema_deployments.physical_generation
);

CREATE TABLE migration_runs (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES logical_databases(id),
  schema_id TEXT NOT NULL,
  from_version TEXT NOT NULL,
  to_version TEXT NOT NULL,
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  target_generation INTEGER NOT NULL CHECK (target_generation >= 1),
  source_fingerprint TEXT NOT NULL,
  target_fingerprint TEXT NOT NULL,
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
  status TEXT NOT NULL CHECK (status IN (
    'running', 'completed', 'failed', 'rolled_back', 'interrupted'
  )),
  current_step TEXT CHECK (
    current_step IS NULL OR current_step IN (
      'backup', 'expand', 'backfill', 'validate', 'activate', 'contract'
    )
  ),
  backup_path TEXT,
  target_deployment_id TEXT,
  source_deployment_id TEXT NOT NULL,
  lock_held_ms INTEGER,
  post_activate_checksums_json TEXT CHECK (
    post_activate_checksums_json IS NULL OR json_valid(post_activate_checksums_json)
  ),
  error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  options_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(options_json)),
  set_id TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  completed_at TEXT CHECK (completed_at IS NULL OR length(completed_at) = 24)
) STRICT;
CREATE INDEX migration_runs_db ON migration_runs(database_id, status);
CREATE INDEX migration_runs_set ON migration_runs(set_id) WHERE set_id IS NOT NULL;

CREATE TABLE migration_steps (
  run_id TEXT NOT NULL REFERENCES migration_runs(id),
  step TEXT NOT NULL CHECK (step IN (
    'backup', 'expand', 'backfill', 'validate', 'activate', 'contract'
  )),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'started', 'completed', 'failed', 'skipped'
  )),
  started_at TEXT CHECK (started_at IS NULL OR length(started_at) = 24),
  completed_at TEXT CHECK (completed_at IS NULL OR length(completed_at) = 24),
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  PRIMARY KEY (run_id, step)
) STRICT;

CREATE TABLE migration_sets (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN (
    'running', 'completed', 'failed', 'interrupted'
  )),
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
  error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  completed_at TEXT CHECK (completed_at IS NULL OR length(completed_at) = 24)
) STRICT;
`;

/**
 * Phase 08 registry persistence: content-addressed artifacts, manifest digests,
 * environment-scoped release pointers, activation journal, and in-flight pins.
 * Existing `app_versions` / `releases` / `active_release` / `installations` remain;
 * this migration extends them without rewriting prior SQL.
 */
const APP_REGISTRY = `
ALTER TABLE app_versions ADD COLUMN manifest_digest TEXT
  CHECK (manifest_digest IS NULL OR manifest_digest GLOB 'sha256:*');

CREATE TABLE artifacts (
  digest TEXT PRIMARY KEY CHECK (digest GLOB 'sha256:*'),
  relative_path TEXT NOT NULL CHECK (length(relative_path) BETWEEN 1 AND 512),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT;

-- Environment-scoped active pointer (complements singleton active_release for local default).
CREATE TABLE release_pointer (
  environment_id TEXT PRIMARY KEY CHECK (length(environment_id) BETWEEN 1 AND 128),
  release_id TEXT NOT NULL REFERENCES releases(id),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;

CREATE TABLE activation_journal (
  id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES releases(id),
  from_release_id TEXT REFERENCES releases(id),
  environment_id TEXT NOT NULL CHECK (length(environment_id) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK (state IN (
    'planned', 'migrating', 'verified', 'activated', 'failed', 'rolled_back'
  )),
  plan_digest TEXT CHECK (plan_digest IS NULL OR plan_digest GLOB 'sha256:*'),
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;
CREATE INDEX activation_journal_release ON activation_journal(release_id, state);
CREATE INDEX activation_journal_open ON activation_journal(environment_id, state)
  WHERE state IN ('planned', 'migrating', 'verified', 'failed');

CREATE TABLE release_pins (
  release_id TEXT PRIMARY KEY REFERENCES releases(id),
  pin_count INTEGER NOT NULL DEFAULT 0 CHECK (pin_count >= 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;
`;

/**
 * Durable function-invocation idempotency (09.04).
 * Scope = installation + function id/version + actor kind/id + key.
 * Status machine: in_progress → completed | failed_ambiguous.
 * Leftover in_progress rows after a crash are marked failed_ambiguous on maintain() — never auto-retried.
 */
const FUNCTION_IDEMPOTENCY = `
CREATE TABLE function_idempotency (
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 128),
  function_id TEXT NOT NULL CHECK (length(function_id) BETWEEN 1 AND 200),
  function_version TEXT NOT NULL CHECK (length(function_version) BETWEEN 1 AND 64),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'service', 'system')),
  actor_id TEXT NOT NULL CHECK (length(actor_id) <= 128),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 256),
  input_digest TEXT NOT NULL CHECK (input_digest GLOB 'sha256:*'),
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed_ambiguous')),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  expires_at TEXT NOT NULL CHECK (length(expires_at) = 24),
  PRIMARY KEY (
    installation_id, function_id, function_version, actor_kind, actor_id, idempotency_key
  )
) STRICT;
CREATE INDEX function_idempotency_expires ON function_idempotency(expires_at);

INSERT OR IGNORE INTO grants
  (id, subject_kind, subject_id, resource, operations, fields, row_predicate, created_at, created_by, revoked_at)
VALUES
  (
    'grant_builtin_developer_functions',
    'role',
    'developer',
    'workspace/functions',
    '["read"]',
    NULL,
    NULL,
    '2026-01-01T00:00:00.000Z',
    'system',
    NULL
  );
`;

/**
 * Phase 12 — durable events, jobs, and schedules (control plane).
 * Business-DB outbox remains in each logical database (`_platform_outbox`); this migration
 * holds delivery/lease/dead-letter/job/schedule state only. Payloads are bounded; no secrets.
 */
const EVENTS_JOBS_SCHEDULES = `
CREATE TABLE event_deliveries (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 200),
  event_version TEXT NOT NULL CHECK (length(event_version) BETWEEN 1 AND 64),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND length(payload_json) BETWEEN 2 AND 65536
  ),
  payload_digest TEXT NOT NULL CHECK (payload_digest GLOB 'sha256:*'),
  partition_key TEXT CHECK (partition_key IS NULL OR length(partition_key) BETWEEN 1 AND 256),
  producer_installation_id TEXT CHECK (
    producer_installation_id IS NULL OR length(producer_installation_id) BETWEEN 1 AND 128
  ),
  producer_app_id TEXT CHECK (producer_app_id IS NULL OR length(producer_app_id) BETWEEN 1 AND 200),
  correlation_id TEXT CHECK (correlation_id IS NULL OR length(correlation_id) BETWEEN 1 AND 128),
  causation_id TEXT CHECK (causation_id IS NULL OR length(causation_id) BETWEEN 1 AND 128),
  source TEXT NOT NULL CHECK (source IN ('outbox', 'emit', 'publish-test', 'replay')),
  source_database_id TEXT CHECK (
    source_database_id IS NULL OR length(source_database_id) BETWEEN 1 AND 128
  ),
  outbox_seq INTEGER CHECK (outbox_seq IS NULL OR outbox_seq >= 1),
  subscriber_installation_id TEXT NOT NULL CHECK (length(subscriber_installation_id) BETWEEN 1 AND 128),
  subscriber_app_id TEXT NOT NULL CHECK (length(subscriber_app_id) BETWEEN 1 AND 200),
  handler_function_id TEXT NOT NULL CHECK (length(handler_function_id) BETWEEN 1 AND 200),
  handler_function_version TEXT NOT NULL CHECK (length(handler_function_version) BETWEEN 1 AND 64),
  pinned_event_version TEXT NOT NULL CHECK (length(pinned_event_version) BETWEEN 1 AND 64),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'leased', 'delivered', 'dead_lettered', 'skipped')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 32),
  lease_owner TEXT CHECK (lease_owner IS NULL OR length(lease_owner) BETWEEN 1 AND 128),
  lease_expires_at TEXT CHECK (lease_expires_at IS NULL OR length(lease_expires_at) = 24),
  next_attempt_at TEXT NOT NULL CHECK (length(next_attempt_at) = 24),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 2000),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  delivered_at TEXT CHECK (delivered_at IS NULL OR length(delivered_at) = 24),
  UNIQUE (event_id, subscriber_installation_id)
) STRICT;
CREATE INDEX event_deliveries_claim ON event_deliveries(status, next_attempt_at, partition_key, created_at)
  WHERE status IN ('pending', 'leased');
CREATE INDEX event_deliveries_event ON event_deliveries(event_id);
CREATE INDEX event_deliveries_subscriber ON event_deliveries(subscriber_installation_id, status);

CREATE TABLE dead_letters (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  delivery_id TEXT NOT NULL REFERENCES event_deliveries(id),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 200),
  event_version TEXT NOT NULL CHECK (length(event_version) BETWEEN 1 AND 64),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND length(payload_json) BETWEEN 2 AND 65536
  ),
  subscriber_installation_id TEXT NOT NULL CHECK (length(subscriber_installation_id) BETWEEN 1 AND 128),
  handler_function_id TEXT NOT NULL CHECK (length(handler_function_id) BETWEEN 1 AND 200),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  failure_json TEXT CHECK (failure_json IS NULL OR (
    json_valid(failure_json) AND length(failure_json) <= 8192
  )),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  replayed_at TEXT CHECK (replayed_at IS NULL OR length(replayed_at) = 24)
) STRICT;
CREATE INDEX dead_letters_created ON dead_letters(created_at);
CREATE INDEX dead_letters_event ON dead_letters(event_id);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 128),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 200),
  handler_function_id TEXT NOT NULL CHECK (length(handler_function_id) BETWEEN 1 AND 200),
  handler_function_version TEXT NOT NULL CHECK (length(handler_function_version) BETWEEN 1 AND 64),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND length(payload_json) BETWEEN 2 AND 65536
  ),
  dedupe_key TEXT CHECK (dedupe_key IS NULL OR length(dedupe_key) BETWEEN 1 AND 256),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'leased', 'completed', 'failed', 'cancelled', 'dead_lettered')
  ),
  run_at TEXT NOT NULL CHECK (length(run_at) = 24),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 32),
  concurrency_key TEXT CHECK (concurrency_key IS NULL OR length(concurrency_key) BETWEEN 1 AND 200),
  lease_owner TEXT CHECK (lease_owner IS NULL OR length(lease_owner) BETWEEN 1 AND 128),
  lease_expires_at TEXT CHECK (lease_expires_at IS NULL OR length(lease_expires_at) = 24),
  next_attempt_at TEXT NOT NULL CHECK (length(next_attempt_at) = 24),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 2000),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  completed_at TEXT CHECK (completed_at IS NULL OR length(completed_at) = 24),
  cancelled_at TEXT CHECK (cancelled_at IS NULL OR length(cancelled_at) = 24)
) STRICT;
CREATE UNIQUE INDEX jobs_dedupe ON jobs(installation_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status NOT IN ('cancelled');
CREATE INDEX jobs_claim ON jobs(status, next_attempt_at, run_at)
  WHERE status IN ('pending', 'leased');
CREATE INDEX jobs_app ON jobs(app_id, status);

CREATE TABLE job_attempts (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  started_at TEXT NOT NULL CHECK (length(started_at) = 24),
  finished_at TEXT CHECK (finished_at IS NULL OR length(finished_at) = 24),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('success', 'failure', 'ambiguous')),
  error_json TEXT CHECK (error_json IS NULL OR (
    json_valid(error_json) AND length(error_json) <= 8192
  )),
  UNIQUE (job_id, attempt_number)
) STRICT;
CREATE INDEX job_attempts_job ON job_attempts(job_id);

CREATE TABLE schedules (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 128),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 200),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  expression TEXT NOT NULL CHECK (length(expression) BETWEEN 1 AND 128),
  timezone TEXT NOT NULL DEFAULT 'UTC' CHECK (length(timezone) BETWEEN 1 AND 64),
  handler_function_id TEXT NOT NULL CHECK (length(handler_function_id) BETWEEN 1 AND 200),
  handler_function_version TEXT NOT NULL CHECK (length(handler_function_version) BETWEEN 1 AND 64),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(payload_json) AND length(payload_json) BETWEEN 2 AND 65536
  ),
  missed_fire_policy TEXT NOT NULL DEFAULT 'skip' CHECK (
    missed_fire_policy IN ('skip', 'fire-once', 'catch-up')
  ),
  catch_up_limit INTEGER NOT NULL DEFAULT 10 CHECK (catch_up_limit BETWEEN 1 AND 100),
  overlap_policy TEXT NOT NULL DEFAULT 'skip' CHECK (overlap_policy IN ('skip', 'queue')),
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'deleted')),
  next_fire_at TEXT CHECK (next_fire_at IS NULL OR length(next_fire_at) = 24),
  last_fire_at TEXT CHECK (last_fire_at IS NULL OR length(last_fire_at) = 24),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  UNIQUE (installation_id, name)
) STRICT;
CREATE INDEX schedules_next ON schedules(status, next_fire_at) WHERE status = 'active';

CREATE TABLE schedule_fires (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  schedule_id TEXT NOT NULL REFERENCES schedules(id),
  scheduled_at TEXT NOT NULL CHECK (length(scheduled_at) = 24),
  recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24),
  job_id TEXT CHECK (job_id IS NULL OR length(job_id) BETWEEN 1 AND 128),
  status TEXT NOT NULL CHECK (status IN ('recorded', 'enqueued', 'skipped')),
  UNIQUE (schedule_id, scheduled_at)
) STRICT;
CREATE INDEX schedule_fires_schedule ON schedule_fires(schedule_id, scheduled_at);

INSERT OR IGNORE INTO grants
  (id, subject_kind, subject_id, resource, operations, fields, row_predicate, created_at, created_by, revoked_at)
VALUES
  (
    'grant_builtin_developer_events',
    'role',
    'developer',
    'workspace/events',
    '["read", "admin"]',
    NULL,
    NULL,
    '2026-01-01T00:00:00.000Z',
    'system',
    NULL
  ),
  (
    'grant_builtin_owner_events',
    'role',
    'owner',
    'workspace/events',
    '["read", "admin"]',
    NULL,
    NULL,
    '2026-01-01T00:00:00.000Z',
    'system',
    NULL
  );
`;

/**
 * Owner configuration for interface composition (Phase 11). Keyed by app id (NOT version) so settings
 * survive upgrades; contributions themselves always come from the active release manifests.
 */
const INTERFACE_COMPOSITION = `
CREATE TABLE contribution_settings (
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 128),
  extension_id TEXT NOT NULL CHECK (length(extension_id) BETWEEN 1 AND 128),
  contribution_id TEXT NOT NULL CHECK (length(contribution_id) BETWEEN 1 AND 64),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort_order INTEGER CHECK (sort_order IS NULL OR sort_order BETWEEN -1000 AND 1000),
  roles_json TEXT CHECK (roles_json IS NULL OR json_valid(roles_json)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  PRIMARY KEY (app_id, extension_id, contribution_id)
) STRICT;

CREATE TABLE interface_implementation_choice (
  interface_id TEXT PRIMARY KEY CHECK (length(interface_id) BETWEEN 1 AND 128),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 128),
  view_id TEXT NOT NULL CHECK (length(view_id) BETWEEN 1 AND 128),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;
`;

/**
 * Phase 13: content-addressed file metadata, scoped download refs, per-installation cache,
 * local notifications, and simulated fixture usage audit.
 */
const CAPABILITIES_STORAGE = `
CREATE TABLE storage_blobs (
  digest TEXT PRIMARY KEY CHECK (digest GLOB 'sha256:*'),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 33554432),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT;

CREATE TABLE storage_files (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 64),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 128),
  digest TEXT NOT NULL REFERENCES storage_blobs(digest),
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 256),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 1 AND 128),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 33554432),
  created_by TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT;
CREATE INDEX storage_files_installation_idx ON storage_files(installation_id);

CREATE TABLE storage_download_refs (
  token_hash TEXT PRIMARY KEY CHECK (token_hash GLOB 'sha256:*'),
  file_id TEXT NOT NULL REFERENCES storage_files(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 64),
  expires_at TEXT NOT NULL CHECK (length(expires_at) = 24),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT;
CREATE INDEX storage_download_refs_expires_idx ON storage_download_refs(expires_at);

CREATE TABLE capability_cache (
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 64),
  cache_key TEXT NOT NULL CHECK (length(cache_key) BETWEEN 1 AND 256),
  value_json TEXT NOT NULL CHECK (json_valid(value_json) AND length(value_json) <= 65536),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 65536),
  expires_at TEXT NOT NULL CHECK (length(expires_at) = 24),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  PRIMARY KEY (installation_id, cache_key)
) STRICT;
CREATE INDEX capability_cache_expires_idx ON capability_cache(expires_at);

CREATE TABLE local_notifications (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 64),
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 64),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 128),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body TEXT CHECK (body IS NULL OR length(body) <= 2000),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  read_at TEXT CHECK (read_at IS NULL OR length(read_at) = 24)
) STRICT;
CREATE INDEX local_notifications_user_idx ON local_notifications(user_id, created_at);

CREATE TABLE capability_fixture_usage (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  capability TEXT NOT NULL CHECK (length(capability) BETWEEN 1 AND 64),
  fixture_id TEXT NOT NULL CHECK (length(fixture_id) BETWEEN 1 AND 128),
  installation_id TEXT CHECK (installation_id IS NULL OR length(installation_id) BETWEEN 1 AND 64),
  app_id TEXT CHECK (app_id IS NULL OR length(app_id) BETWEEN 1 AND 128),
  detail_json TEXT CHECK (detail_json IS NULL OR (json_valid(detail_json) AND length(detail_json) <= 4096)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT;

CREATE TABLE installation_config_versions (
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 64),
  version INTEGER NOT NULL CHECK (version >= 1),
  config_digest TEXT NOT NULL CHECK (config_digest GLOB 'sha256:*'),
  values_json TEXT NOT NULL CHECK (json_valid(values_json)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  PRIMARY KEY (installation_id, version)
) STRICT;
`;

/**
 * Phase 12.07 — durable workflow runs, approvals, and timers (control plane).
 * Workflow IR is pinned per definition/run; the portable reducer never evaluates JS.
 */
const WORKFLOWS = `
CREATE TABLE workflow_definitions (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 64),
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 128),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 200),
  release_id TEXT CHECK (release_id IS NULL OR length(release_id) BETWEEN 1 AND 128),
  ir_json TEXT NOT NULL CHECK (json_valid(ir_json) AND length(ir_json) BETWEEN 2 AND 524288),
  ir_digest TEXT NOT NULL CHECK (ir_digest GLOB 'sha256:*'),
  triggers_json TEXT NOT NULL CHECK (json_valid(triggers_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  PRIMARY KEY (id, version, installation_id)
) STRICT;
CREATE INDEX workflow_definitions_app ON workflow_definitions(app_id, id);

CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  workflow_id TEXT NOT NULL CHECK (length(workflow_id) BETWEEN 1 AND 200),
  workflow_version TEXT NOT NULL CHECK (length(workflow_version) BETWEEN 1 AND 64),
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 128),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 200),
  release_id TEXT CHECK (release_id IS NULL OR length(release_id) BETWEEN 1 AND 128),
  ir_digest TEXT NOT NULL CHECK (ir_digest GLOB 'sha256:*'),
  ir_json TEXT NOT NULL CHECK (json_valid(ir_json) AND length(ir_json) BETWEEN 2 AND 524288),
  status TEXT NOT NULL CHECK (
    status IN ('running', 'waiting', 'succeeded', 'failed', 'cancelled')
  ),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('manual', 'event', 'schedule', 'ctx')),
  trigger_event_id TEXT CHECK (trigger_event_id IS NULL OR length(trigger_event_id) BETWEEN 1 AND 128),
  actor_user_id TEXT CHECK (actor_user_id IS NULL OR length(actor_user_id) BETWEEN 1 AND 128),
  input_json TEXT NOT NULL CHECK (json_valid(input_json) AND length(input_json) BETWEEN 2 AND 65536),
  state_json TEXT NOT NULL CHECK (json_valid(state_json) AND length(state_json) BETWEEN 2 AND 1048576),
  result_json TEXT CHECK (result_json IS NULL OR (json_valid(result_json) AND length(result_json) <= 65536)),
  error_json TEXT CHECK (error_json IS NULL OR (json_valid(error_json) AND length(error_json) <= 8192)),
  dedupe_key TEXT CHECK (dedupe_key IS NULL OR length(dedupe_key) BETWEEN 1 AND 256),
  lease_owner TEXT CHECK (lease_owner IS NULL OR length(lease_owner) BETWEEN 1 AND 128),
  lease_expires_at TEXT CHECK (lease_expires_at IS NULL OR length(lease_expires_at) = 24),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  finished_at TEXT CHECK (finished_at IS NULL OR length(finished_at) = 24)
) STRICT;
CREATE UNIQUE INDEX workflow_runs_dedupe ON workflow_runs(installation_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
CREATE INDEX workflow_runs_status ON workflow_runs(status, updated_at);
CREATE INDEX workflow_runs_workflow ON workflow_runs(workflow_id, workflow_version, created_at);

CREATE TABLE workflow_step_results (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  step_id TEXT NOT NULL CHECK (length(step_id) BETWEEN 1 AND 64),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'cancelled')
  ),
  output_json TEXT CHECK (output_json IS NULL OR (json_valid(output_json) AND length(output_json) <= 65536)),
  error_json TEXT CHECK (error_json IS NULL OR (json_valid(error_json) AND length(error_json) <= 8192)),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
  PRIMARY KEY (run_id, step_id, attempt)
) STRICT;

CREATE TABLE workflow_approvals (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  step_id TEXT NOT NULL CHECK (length(step_id) BETWEEN 1 AND 64),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'timed_out', 'cancelled')),
  message_json TEXT CHECK (message_json IS NULL OR (json_valid(message_json) AND length(message_json) <= 8192)),
  timeout_at TEXT CHECK (timeout_at IS NULL OR length(timeout_at) = 24),
  decided_by TEXT CHECK (decided_by IS NULL OR length(decided_by) BETWEEN 1 AND 128),
  comment TEXT CHECK (comment IS NULL OR length(comment) <= 2000),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  decided_at TEXT CHECK (decided_at IS NULL OR length(decided_at) = 24),
  UNIQUE (run_id, step_id)
) STRICT;
CREATE INDEX workflow_approvals_inbox ON workflow_approvals(status, created_at)
  WHERE status = 'pending';

CREATE TABLE workflow_timers (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  step_id TEXT NOT NULL CHECK (length(step_id) BETWEEN 1 AND 64),
  fire_at TEXT NOT NULL CHECK (length(fire_at) = 24),
  status TEXT NOT NULL CHECK (status IN ('pending', 'fired', 'cancelled')),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  UNIQUE (run_id, step_id, fire_at)
) STRICT;
CREATE INDEX workflow_timers_due ON workflow_timers(status, fire_at) WHERE status = 'pending';

INSERT OR IGNORE INTO grants
  (id, subject_kind, subject_id, resource, operations, fields, row_predicate, created_at, created_by, revoked_at)
VALUES
  (
    'grant_builtin_developer_workflows',
    'role',
    'developer',
    'workspace/workflows',
    '["read", "admin"]',
    NULL,
    NULL,
    '2026-01-01T00:00:00.000Z',
    'system',
    NULL
  );
`;

/**
 * ADR-0013 — control-plane API keys. Only the SHA-256 of the full secret is stored; the secret is shown once
 * at creation. Each key maps to a `service` principal (identity is derived from the key at the trusted
 * boundary, never from request payloads). Owners already hold `workspace/*`, so no extra built-in grant is
 * seeded: key management runs over the admin channel.
 */
const API_KEYS = `
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL, -- first 8 chars of the public (non-hash) secret body, for display only
  key_hash TEXT NOT NULL UNIQUE, -- sha256 (hex) of the full secret
  principal_id TEXT NOT NULL REFERENCES principals(id),
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)), -- { "routes": ["*"|ids], "functions": [...] }
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  created_by TEXT NOT NULL,
  last_used_at TEXT CHECK (last_used_at IS NULL OR length(last_used_at) = 24),
  revoked_at TEXT CHECK (revoked_at IS NULL OR length(revoked_at) = 24),
  expires_at TEXT CHECK (expires_at IS NULL OR length(expires_at) = 24)
) STRICT;
CREATE INDEX api_keys_app ON api_keys(app_id) WHERE revoked_at IS NULL;
CREATE INDEX api_keys_hash ON api_keys(key_hash) WHERE revoked_at IS NULL;
`;

export const controlMigrations: readonly Migration[] = [
  { id: '0001_init', sql: INIT },
  { id: '0002_schema_versions_created_by', sql: ADD_SCHEMA_CREATED_BY },
  { id: '0003_data_migration_journal', sql: DATA_MIGRATION_JOURNAL },
  { id: '0004_app_registry', sql: APP_REGISTRY },
  { id: '0005_function_idempotency', sql: FUNCTION_IDEMPOTENCY },
  { id: '0006_events_jobs_schedules', sql: EVENTS_JOBS_SCHEDULES },
  { id: '0007_interface_composition', sql: INTERFACE_COMPOSITION },
  { id: '0008_capabilities_storage', sql: CAPABILITIES_STORAGE },
  { id: '0009_workflows', sql: WORKFLOWS },
  { id: '0010_api_keys', sql: API_KEYS },
];
