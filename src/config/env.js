const Joi = require('joi');

const envSchema = Joi.object({
  PORT: Joi.number().default(3000),
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  MONGODB_URI: Joi.string().required(),
  REDIS_URL: Joi.string().allow('').default(''),
  REDIS_HOST: Joi.string().allow('').default(''),
  REDIS_PORT: Joi.number().allow('').default(6379),
  REDIS_PASSWORD: Joi.string().allow('').default(''),
  JWT_SECRET: Joi.string().required(),
  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_ACCESS_EXPIRY: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRY: Joi.string().default('7d'),

  // PostgreSQL — durable driver-assignment store.
  // Disabled by default so local dev / the existing test suite run without
  // Postgres; when enabled the connection is validated at startup (fail fast).
  POSTGRES_ENABLED: Joi.boolean().default(false),
  POSTGRES_URL: Joi.string().allow('').default(''),
  PGHOST: Joi.string().default('localhost'),
  PGPORT: Joi.number().default(5432),
  PGDATABASE: Joi.string().default('rydesync'),
  PGUSER: Joi.string().default('rydesync'),
  PGPASSWORD: Joi.string().allow('').default(''),
  PG_POOL_MAX: Joi.number().integer().min(1).default(10),

  // Kafka — ride/payment event streaming.
  // Disabled by default; when enabled, brokers are validated at startup.
  KAFKA_ENABLED: Joi.boolean().default(false),
  KAFKA_BROKERS: Joi.string().default('localhost:9092'),
  KAFKA_CLIENT_ID: Joi.string().default('rydesync'),
  KAFKA_CONSUMER_GROUP: Joi.string().default('rydesync-ride-events'),
  KAFKA_HANDLER_MAX_RETRIES: Joi.number().integer().min(0).default(3),
  KAFKA_RETRY_BASE_MS: Joi.number().integer().min(1).default(200),
  KAFKA_DLQ_SUFFIX: Joi.string().default('.DLT'),
}).unknown(true);

const { error, value } = envSchema.validate(process.env);

if (error) {
  throw new Error(`Environment validation failed: ${error.message}`);
}

if (value.POSTGRES_ENABLED && !value.POSTGRES_URL && !value.PGPASSWORD) {
  // POSTGRES_URL embeds credentials; without it a password is required so a
  // misconfigured deployment fails at startup instead of on first assignment.
  throw new Error(
    'Environment validation failed: POSTGRES_ENABLED=true requires POSTGRES_URL or PGPASSWORD'
  );
}

module.exports = value;
