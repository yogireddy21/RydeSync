const logger = require('../utils/logger');

/**
 * Atomic "claim" store for Kafka idempotency.
 * claim(eventId) returns true exactly once per eventId; every redelivery of
 * the same event returns false and the handler is skipped. Backed by the
 * PostgreSQL `processed_events` primary key when a pool is supplied
 * (durable across consumer restarts), otherwise by an in-process Map
 * (single-instance / tests only — documented, not silently weaker in prod
 * because Postgres is enabled whenever Kafka is enabled in deployment).
 */
const createIdempotencyStore = ({ pool = null } = {}) => {
  const seen = new Map();

  const claim = async (eventId, { topic = 'unknown', eventType = null } = {}) => {
    if (typeof eventId !== 'string' || eventId.trim() === '') {
      throw new TypeError('eventId must be a non-empty string');
    }
    if (pool) {
      const result = await pool.query(
        `INSERT INTO processed_events (event_id, topic, event_type)
         VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING`,
        [eventId, topic, eventType]
      );
      return result.rowCount === 1;
    }
    if (seen.has(eventId)) return false;
    seen.set(eventId, Date.now());
    return true;
  };

  const has = async (eventId) => {
    if (pool) {
      const result = await pool.query(
        'SELECT 1 FROM processed_events WHERE event_id = $1',
        [eventId]
      );
      return result.rowCount > 0;
    }
    return seen.has(eventId);
  };

  const size = () => seen.size;

  return { claim, has, size };
};

let defaultStore = null;
const getDefaultIdempotencyStore = (pool) => {
  if (!defaultStore) {
    defaultStore = createIdempotencyStore({ pool: pool || null });
    if (!pool) logger.debug('logName=idempotencyStoreInMemory');
  }
  return defaultStore;
};

module.exports = { createIdempotencyStore, getDefaultIdempotencyStore };
