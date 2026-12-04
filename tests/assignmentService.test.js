/**
 * Unit tests for the PostgreSQL assignment service, using a fake pool that
 * simulates transactions and unique-violation errors. Real-Postgres
 * behaviour is verified by scripts/verify-no-duplicate-assignments.js and
 * the docker-compose integration run.
 */
process.env.POSTGRES_ENABLED = 'true';
process.env.PGPASSWORD = process.env.PGPASSWORD || 'test-only-placeholder';

const { createAssignmentService } = require('../src/services/assignmentService');

const makeFakePool = ({ existingByKey = null, insertError = null } = {}) => {
  const client = {
    queries: [],
    released: false,
    query: jest.fn(async (sql) => {
      client.queries.push(sql);
      if (sql.includes('WHERE idempotency_key')) {
        return existingByKey
          ? { rowCount: 1, rows: [existingByKey] }
          : { rowCount: 0, rows: [] };
      }
      if (sql.startsWith('INSERT') && insertError) throw insertError;
      return { rowCount: 1, rows: [] };
    }),
    release: jest.fn(() => { client.released = true; }),
  };
  return { client, pool: { connect: jest.fn(async () => client), query: jest.fn(async () => ({ rowCount: 1, rows: [] })) } };
};

describe('assignmentService.assignDriver', () => {
  test('commits and reports a durable assignment on success', async () => {
    const { pool, client } = makeFakePool();
    const service = createAssignmentService({ pool });
    const result = await service.assignDriver({ rideId: 'ride1', driverId: 'driver1', riderId: 'rider1' });
    expect(result).toEqual({ assigned: true, durable: true, duplicate: false, reason: null });
    expect(client.queries[0]).toBe('BEGIN');
    expect(client.queries).toContain('COMMIT');
    expect(client.released).toBe(true);
  });

  test('driver unique-violation rolls back and reports DRIVER_BUSY', async () => {
    const err = new Error('duplicate key');
    err.code = '23505';
    err.constraint = 'uq_driver_active_assignment';
    const { pool, client } = makeFakePool({ insertError: err });
    const service = createAssignmentService({ pool });
    const result = await service.assignDriver({ rideId: 'ride2', driverId: 'driver1' });
    expect(result.assigned).toBe(false);
    expect(result.reason).toBe('DRIVER_BUSY');
    expect(client.queries).toContain('ROLLBACK');
    expect(client.released).toBe(true);
  });

  test('ride unique-violation reports RIDE_ALREADY_ASSIGNED', async () => {
    const err = new Error('duplicate key');
    err.code = '23505';
    err.constraint = 'uq_ride_active_assignment';
    const { pool } = makeFakePool({ insertError: err });
    const service = createAssignmentService({ pool });
    const result = await service.assignDriver({ rideId: 'ride1', driverId: 'driver2' });
    expect(result).toMatchObject({ assigned: false, reason: 'RIDE_ALREADY_ASSIGNED' });
  });

  test('same idempotency key returns the original assignment as duplicate', async () => {
    const { pool } = makeFakePool({ existingByKey: { ride_id: 'ride1', driver_id: 'driver1' } });
    const service = createAssignmentService({ pool });
    const result = await service.assignDriver({
      rideId: 'ride1', driverId: 'driver1', idempotencyKey: 'assign:ride1:driver1',
    });
    expect(result).toEqual({ assigned: true, durable: true, duplicate: true, reason: null });
  });

  test('idempotency key reused for a different ride is rejected', async () => {
    const { pool } = makeFakePool({ existingByKey: { ride_id: 'other', driver_id: 'driver9' } });
    const service = createAssignmentService({ pool });
    const result = await service.assignDriver({
      rideId: 'ride1', driverId: 'driver1', idempotencyKey: 'assign:ride1:driver1',
    });
    expect(result).toMatchObject({ assigned: false, reason: 'IDEMPOTENCY_KEY_REUSED' });
  });

  test('rejects empty rideId / driverId at the boundary', async () => {
    const { pool } = makeFakePool();
    const service = createAssignmentService({ pool });
    await expect(service.assignDriver({ rideId: '', driverId: 'd1' })).rejects.toThrow('rideId');
    await expect(service.assignDriver({ rideId: 'r1', driverId: ' ' })).rejects.toThrow('driverId');
  });

  test('non-unique database errors are re-thrown, not swallowed', async () => {
    const { pool } = makeFakePool({ insertError: new Error('connection reset') });
    const service = createAssignmentService({ pool });
    await expect(service.assignDriver({ rideId: 'r1', driverId: 'd1' })).rejects.toThrow('connection reset');
  });
});

describe('assignmentService.transitionAssignment', () => {
  test('rejects invalid target status', async () => {
    const { pool } = makeFakePool();
    const service = createAssignmentService({ pool });
    await expect(
      service.transitionAssignment({ rideId: 'r1', driverId: 'd1', status: 'MATCHED' })
    ).rejects.toThrow('Invalid assignment status');
  });
});

describe('postgres schema', () => {
  test('declares both partial unique indexes and processed_events', () => {
    const { SCHEMA_SQL } = require('../src/db/postgres/schema');
    expect(SCHEMA_SQL).toContain('uq_driver_active_assignment');
    expect(SCHEMA_SQL).toContain('uq_ride_active_assignment');
    expect(SCHEMA_SQL).toContain("WHERE status IN ('MATCHED', 'ACCEPTED')");
    expect(SCHEMA_SQL).toContain('processed_events');
    expect(SCHEMA_SQL).toContain('idempotency_key TEXT NOT NULL UNIQUE');
  });
});
