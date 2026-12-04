const logger = require('../utils/logger');
const { getPostgresPool, isPostgresEnabled } = require('../config/postgres');

const UNIQUE_VIOLATION = '23505';

const requireNonEmptyString = (value, field) => {
  if (typeof value !== 'string' || value.trim() === '') {
    const error = new Error(`${field} is required and must be a non-empty string.`);
    error.statusCode = 400;
    throw error;
  }
  return value.trim();
};

const busyReasonFor = (err) => {
  if (err && err.constraint === 'uq_driver_active_assignment') return 'DRIVER_BUSY';
  if (err && err.constraint === 'uq_ride_active_assignment') return 'RIDE_ALREADY_ASSIGNED';
  return 'ASSIGNMENT_CONFLICT';
};

/**
 * Transactional driver assignment backed by PostgreSQL.
 *
 * Why two layers? The Redis SET NX lock in rideService is the fast path
 * (sub-ms, sheds load). This service is the durable guarantee: the insert
 * runs in a transaction against partial unique indexes, so even if two
 * processes hold no common Redis lock, at most one insert can win and the
 * loser gets a unique-violation that is translated into DRIVER_BUSY.
 *
 * Every function is injectable (`createAssignmentService({ pool })`) so it
 * can be unit-tested with a fake pool and run against real Postgres in CI.
 */
const createAssignmentService = ({ pool } = {}) => {
  const resolvePool = () => pool || getPostgresPool();

  const assignDriver = async ({ rideId, driverId, riderId = null, idempotencyKey }) => {
    const ride = requireNonEmptyString(rideId, 'rideId');
    const driver = requireNonEmptyString(driverId, 'driverId');
    const key = requireNonEmptyString(
      idempotencyKey || `assign:${ride}:${driver}`,
      'idempotencyKey'
    );

    const activePool = resolvePool();
    if (!isPostgresEnabled() || !activePool) {
      return { assigned: true, durable: false, duplicate: false, reason: null };
    }

    const client = await activePool.connect();
    try {
      await client.query('BEGIN');

      const existing = await client.query(
        'SELECT ride_id, driver_id FROM driver_assignments WHERE idempotency_key = $1',
        [key]
      );
      if (existing.rowCount > 0) {
        await client.query('COMMIT');
        const row = existing.rows[0];
        const sameAssignment = row.ride_id === ride && row.driver_id === driver;
        return {
          assigned: sameAssignment,
          durable: true,
          duplicate: true,
          reason: sameAssignment ? null : 'IDEMPOTENCY_KEY_REUSED',
        };
      }

      await client.query(
        `INSERT INTO driver_assignments (ride_id, driver_id, rider_id, status, idempotency_key)
         VALUES ($1, $2, $3, 'MATCHED', $4)`,
        [ride, driver, riderId, key]
      );
      await client.query('COMMIT');
      logger.info(`logName=driverAssigned, rideId=${ride}, driverId=${driver}, durable=true`);
      return { assigned: true, durable: true, duplicate: false, reason: null };
    } catch (err) {
      await client.query('ROLLBACK');
      if (err && err.code === UNIQUE_VIOLATION) {
        const reason = busyReasonFor(err);
        logger.warn(`logName=driverAssignmentRejected, rideId=${ride}, driverId=${driver}, reason=${reason}`);
        return { assigned: false, durable: true, duplicate: false, reason };
      }
      logger.error(`logName=driverAssignmentFailed, rideId=${ride}, driverId=${driver}, error=${err.message}`);
      throw err;
    } finally {
      client.release();
    }
  };

  const transitionAssignment = async ({ rideId, driverId, status }) => {
    requireNonEmptyString(rideId, 'rideId');
    requireNonEmptyString(driverId, 'driverId');
    if (!['ACCEPTED', 'RELEASED', 'COMPLETED', 'CANCELLED'].includes(status)) {
      const error = new Error(`Invalid assignment status: ${status}`);
      error.statusCode = 400;
      throw error;
    }
    const activePool = resolvePool();
    if (!isPostgresEnabled() || !activePool) return { updated: false, durable: false };
    const result = await activePool.query(
      `UPDATE driver_assignments
          SET status = $3, updated_at = now()
        WHERE ride_id = $1 AND driver_id = $2 AND status IN ('MATCHED', 'ACCEPTED')`,
      [rideId, driverId, status]
    );
    return { updated: result.rowCount > 0, durable: true };
  };

  const getActiveAssignmentForDriver = async (driverId) => {
    requireNonEmptyString(driverId, 'driverId');
    const activePool = resolvePool();
    if (!isPostgresEnabled() || !activePool) return null;
    const result = await activePool.query(
      `SELECT ride_id, driver_id, status, created_at
         FROM driver_assignments
        WHERE driver_id = $1 AND status IN ('MATCHED', 'ACCEPTED')
        ORDER BY created_at DESC LIMIT 1`,
      [driverId]
    );
    return result.rows[0] || null;
  };

  return { assignDriver, transitionAssignment, getActiveAssignmentForDriver };
};

const defaultService = createAssignmentService();

module.exports = {
  createAssignmentService,
  assignDriver: defaultService.assignDriver,
  transitionAssignment: defaultService.transitionAssignment,
  getActiveAssignmentForDriver: defaultService.getActiveAssignmentForDriver,
};
