const { Pool } = require('pg');
const env = require('./env');
const logger = require('../utils/logger');
const { SCHEMA_SQL } = require('../db/postgres/schema');

let pool = null;

const isPostgresEnabled = () => env.POSTGRES_ENABLED === true;

const buildPoolConfig = () => {
  if (env.POSTGRES_URL) {
    return { connectionString: env.POSTGRES_URL, max: env.PG_POOL_MAX };
  }
  return {
    host: env.PGHOST,
    port: env.PGPORT,
    database: env.PGDATABASE,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    max: env.PG_POOL_MAX,
  };
};

/** Creates a pool without connecting (used by the app and injectable in tests). */
const createPostgresPool = (config = buildPoolConfig()) => new Pool(config);

const initPostgresSchema = async (targetPool) => {
  await targetPool.query(SCHEMA_SQL);
  logger.info('logName=postgresSchemaReady');
};

/**
 * Connects and prepares PostgreSQL at startup. Fail-fast: if Postgres is
 * enabled but unreachable, startup aborts instead of failing on first ride.
 * Returns null when Postgres is disabled (Redis-lock-only mode).
 */
const connectPostgres = async () => {
  if (!isPostgresEnabled()) {
    logger.info('logName=postgresDisabled, mode=redisLockOnly');
    return null;
  }
  pool = createPostgresPool();
  try {
    await pool.query('SELECT 1');
    await initPostgresSchema(pool);
    logger.info(`logName=postgresConnected, database=${env.PGDATABASE}, poolMax=${env.PG_POOL_MAX}`);
    return pool;
  } catch (err) {
    logger.error(`logName=postgresConnectionFailed, error=${err.message}`);
    throw err;
  }
};

const getPostgresPool = () => pool;

const closePostgres = async () => {
  if (!pool) return;
  await pool.end();
  pool = null;
  logger.info('logName=postgresClosed');
};

module.exports = {
  isPostgresEnabled,
  buildPoolConfig,
  createPostgresPool,
  initPostgresSchema,
  connectPostgres,
  getPostgresPool,
  closePostgres,
};
