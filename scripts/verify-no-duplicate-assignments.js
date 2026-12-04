/**
 * Verifies the PostgreSQL anti-duplicate guarantee after a concurrent
 * booking run (see load-tests/concurrent-booking.js):
 * exits non-zero if any driver or ride has more than one active assignment.
 *
 * Usage: POSTGRES_ENABLED=true PGPASSWORD=... node scripts/verify-no-duplicate-assignments.js
 */
require('dotenv').config();
const { createPostgresPool, initPostgresSchema } = require('../src/config/postgres');

const CHECKS = [
  {
    name: 'driversWithMultipleActiveAssignments',
    sql: `SELECT COUNT(*)::int AS count FROM (
            SELECT driver_id FROM driver_assignments
             WHERE status IN ('MATCHED','ACCEPTED')
             GROUP BY driver_id HAVING COUNT(*) > 1
          ) d`,
  },
  {
    name: 'ridesWithMultipleActiveAssignments',
    sql: `SELECT COUNT(*)::int AS count FROM (
            SELECT ride_id FROM driver_assignments
             WHERE status IN ('MATCHED','ACCEPTED')
             GROUP BY ride_id HAVING COUNT(*) > 1
          ) r`,
  },
];

const run = async () => {
  const pool = createPostgresPool();
  try {
    await initPostgresSchema(pool);
    const summary = {};
    let failed = false;
    for (const check of CHECKS) {
      const { rows } = await pool.query(check.sql);
      summary[check.name] = rows[0].count;
      if (rows[0].count > 0) failed = true;
    }
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM driver_assignments WHERE status IN ('MATCHED','ACCEPTED')`
    );
    summary.activeAssignments = rows[0].count;
    console.log(JSON.stringify({ verification: 'no-duplicate-assignments', ...summary }, null, 2));
    if (failed) {
      console.error('logName=duplicateAssignmentsFound');
      process.exit(1);
    }
  } finally {
    await pool.end();
  }
};

run().catch((err) => {
  console.error(`logName=duplicateCheckFailed, error=${err.message}`);
  process.exit(1);
});
