-- vertebra Postgres schema (DESIGN.md §2.3, §5)
-- One schema per app instance; the tenant table stays outside vertebra.

CREATE TABLE IF NOT EXISTS vertebral_subjects (
  module     TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  state      TEXT NOT NULL,
  fields     JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (module, subject_id)
);

-- outbox: inserted in the SAME transaction as the state write; relay publishes
CREATE TABLE IF NOT EXISTS vertebral_outbox (
  id         BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  actor      JSONB NOT NULL,
  subject_id TEXT NOT NULL,
  ids        JSONB NOT NULL,
  published  BOOLEAN NOT NULL DEFAULT false,
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outbox_unpublished ON vertebral_outbox (id) WHERE NOT published;

-- relay claims with SKIP LOCKED so multiple relays never double-publish
-- SELECT * FROM vertebral_outbox WHERE NOT published ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED;
-- UPDATE vertebral_outbox SET published = true, published_at = now() WHERE id = ANY($1);

-- audit: append-only, enforced by trigger (DESIGN.md §5 — "we just won't" is not enforcement)
CREATE TABLE IF NOT EXISTS vertebral_audit (
  seq      BIGSERIAL PRIMARY KEY,
  at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  action   TEXT NOT NULL,
  actor    JSONB NOT NULL,
  subject  TEXT NOT NULL,
  before   JSONB,
  after    JSONB,
  why      TEXT,
  dry_run  BOOLEAN NOT NULL DEFAULT false
);
CREATE OR REPLACE FUNCTION vertebral_audit_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'vertebral_audit is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON vertebral_audit
  FOR EACH ROW EXECUTE FUNCTION vertebral_audit_immutable();

-- rules runs (DESIGN.md §6): idempotency key + lease + per-step checkpoints
CREATE TABLE IF NOT EXISTS vertebral_runs (
  id            TEXT PRIMARY KEY,          -- hash(rule + subject + sourceEvent)
  rule_id       TEXT NOT NULL,
  subject_id    TEXT NOT NULL,
  source_event  TEXT NOT NULL,
  event         JSONB NOT NULL,
  status        TEXT NOT NULL DEFAULT 'queued',
  steps         JSONB NOT NULL DEFAULT '[]',
  attempts      INT NOT NULL DEFAULT 0,
  locked_by     TEXT,
  locked_until  TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ,
  waiting_on    TEXT,
  waiting_subject TEXT
);
