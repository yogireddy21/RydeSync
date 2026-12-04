/**
 * PostgreSQL schema for RydeSync.
 *
 * MongoDB remains the system of record for rides/users. PostgreSQL owns the
 * one invariant MongoDB cannot enforce atomically across documents:
 * "a driver has at most one active assignment, and a ride has at most one
 * active driver". That invariant lives in the two partial unique indexes
 * below, so duplicate assignment is impossible even if two API instances
 * race past the Redis lock at the same instant.
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS driver_assignments (
  id              BIGSERIAL PRIMARY KEY,
  ride_id         TEXT NOT NULL,
  driver_id       TEXT NOT NULL,
  rider_id        TEXT,
  status          TEXT NOT NULL DEFAULT 'MATCHED'
                  CHECK (status IN ('MATCHED', 'ACCEPTED', 'RELEASED', 'COMPLETED', 'CANCELLED')),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One active assignment per driver (the anti-duplicate-assignment guarantee).
CREATE UNIQUE INDEX IF NOT EXISTS uq_driver_active_assignment
  ON driver_assignments (driver_id)
  WHERE status IN ('MATCHED', 'ACCEPTED');

-- One active driver per ride.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ride_active_assignment
  ON driver_assignments (ride_id)
  WHERE status IN ('MATCHED', 'ACCEPTED');

CREATE INDEX IF NOT EXISTS idx_driver_assignments_ride
  ON driver_assignments (ride_id, created_at DESC);

-- Kafka idempotency: an event_id is claimed exactly once; redeliveries of the
-- same event (consumer rebalance, crash before offset commit) are skipped.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id     TEXT PRIMARY KEY,
  topic        TEXT NOT NULL,
  event_type   TEXT,
  outcome      TEXT NOT NULL DEFAULT 'PROCESSED',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

module.exports = { SCHEMA_SQL };
