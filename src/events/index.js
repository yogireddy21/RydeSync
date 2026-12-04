const logger = require('../utils/logger');
const env = require('../config/env');
const { isKafkaEnabled, createKafkaClient } = require('../config/kafka');
const { getPostgresPool } = require('../config/postgres');
const { getRedisClient } = require('../config/database');
const { getDefaultProducer } = require('./producer');
const { createEventConsumer, superviseConsumer } = require('./consumer');
const { createRideEventHandlers, createEventEffects } = require('./handlers');
const { createIdempotencyStore } = require('./idempotencyStore');

let supervisor = null;

/**
 * Starts the Kafka producer + supervised consumer group when enabled.
 * Idempotency is backed by PostgreSQL when available, so deduplication
 * survives consumer restarts; otherwise it falls back to in-process memory.
 */
const initKafka = async () => {
  if (!isKafkaEnabled()) {
    logger.info('logName=kafkaDisabled');
    return null;
  }
  const producer = getDefaultProducer();
  await producer.connect();

  const kafka = createKafkaClient();

  // Topics must exist before the consumer subscribes — on a fresh broker
  // subscribing to a missing topic crashes the group ("does not host this
  // topic-partition"). Create event + DLQ topics up front (idempotent).
  const { ALL_TOPICS } = require('./topics');
  const admin = kafka.admin();
  try {
    await admin.connect();
    await admin.createTopics({
      waitForLeaders: true,
      topics: [...ALL_TOPICS, ...ALL_TOPICS.map((t) => `${t}${env.KAFKA_DLQ_SUFFIX}`)]
        .map((topic) => ({ topic, numPartitions: 3 })),
    });
    logger.info(`logName=kafkaTopicsReady, topics=${ALL_TOPICS.join(',')}`);
  } finally {
    await admin.disconnect();
  }
  const dlqProducer = kafka.producer();
  await dlqProducer.connect();
  const publishToDlq = async (dlqTopic, rawValue) => {
    await dlqProducer.send({ topic: dlqTopic, messages: [{ value: rawValue }] });
    logger.warn(`logName=kafkaMessageSentToDlq, topic=${dlqTopic}`);
  };

  let redis = null;
  try {
    redis = getRedisClient();
  } catch (err) {
    logger.warn(`logName=kafkaHandlersWithoutRedis, error=${err.message}`);
  }

  const handlers = createRideEventHandlers({
    idempotencyStore: createIdempotencyStore({ pool: getPostgresPool() }),
    effects: createEventEffects({ redis }),
  });

  supervisor = await superviseConsumer(async () => createEventConsumer({
    kafkaConsumer: kafka.consumer({
      groupId: env.KAFKA_CONSUMER_GROUP,
      sessionTimeout: 30000,
      heartbeatInterval: 3000,
    }),
    handlers,
    publishToDlq,
  }));
  logger.info(`logName=kafkaInitialised, brokers=${env.KAFKA_BROKERS}, groupId=${env.KAFKA_CONSUMER_GROUP}`);
  return supervisor;
};

const shutdownKafka = async () => {
  if (supervisor) {
    await supervisor.stop();
    supervisor = null;
  }
  await getDefaultProducer().disconnect();
};

module.exports = { initKafka, shutdownKafka };
