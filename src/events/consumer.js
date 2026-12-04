const logger = require('../utils/logger');
const env = require('../config/env');
const { isKafkaEnabled, createKafkaClient } = require('../config/kafka');
const { ALL_TOPICS } = require('./topics');
const { withBoundedRetry } = require('./retry');

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One consumer-group member. Guarantees per message:
 *  - bounded retries with exponential backoff (never an infinite loop
 *    blocking a partition),
 *  - after retries are exhausted the raw message is published to
 *    `<topic><DLQ suffix>` and the offset is allowed to commit,
 *  - if even the DLQ publish fails, the error is re-thrown so Kafka
 *    redelivers the message instead of losing it.
 * Handlers themselves are idempotent (see handlers.js), so redelivery is
 * safe — that pair is what makes "crash, restart, resume" correct.
 */
const createEventConsumer = ({
  kafkaConsumer,
  handlers,
  publishToDlq,
  maxRetries = env.KAFKA_HANDLER_MAX_RETRIES,
  retryBaseMs = env.KAFKA_RETRY_BASE_MS,
  dlqSuffix = env.KAFKA_DLQ_SUFFIX,
  topics = ALL_TOPICS,
}) => {
  if (!kafkaConsumer) throw new TypeError('createEventConsumer requires a kafkaConsumer');
  if (!handlers || typeof handlers.handle !== 'function') {
    throw new TypeError('createEventConsumer requires handlers with handle()');
  }
  if (typeof publishToDlq !== 'function') {
    throw new TypeError('createEventConsumer requires a publishToDlq function');
  }

  const handleMessage = async ({ topic, partition, message }) => {
    let event;
    try {
      event = JSON.parse(message.value.toString());
    } catch (err) {
      logger.error(`logName=kafkaMalformedMessage, topic=${topic}, partition=${partition}, error=${err.message}`);
      await publishToDlq(`${topic}${dlqSuffix}`, message.value.toString());
      return { handled: false, dlq: true, reason: 'MALFORMED' };
    }
    try {
      const result = await withBoundedRetry(
        () => handlers.handle(event, { topic }),
        {
          maxRetries,
          baseDelayMs: retryBaseMs,
          onRetry: (err, attempt, delayMs) => logger.warn(
            `logName=kafkaHandlerRetry, topic=${topic}, eventId=${event.eventId}, attempt=${attempt}, delayMs=${delayMs}, error=${err.message}`
          ),
        }
      );
      return { ...result, dlq: false };
    } catch (err) {
      logger.error(`logName=kafkaHandlerExhausted, topic=${topic}, eventId=${event.eventId}, error=${err.message}`);
      await publishToDlq(`${topic}${dlqSuffix}`, message.value.toString());
      return { handled: false, dlq: true, reason: 'RETRIES_EXHAUSTED' };
    }
  };

  const start = async () => {
    await kafkaConsumer.connect();
    for (const topic of topics) {
      await kafkaConsumer.subscribe({ topic, fromBeginning: false });
    }
    await kafkaConsumer.run({ eachMessage: handleMessage });
    logger.info(`logName=kafkaConsumerStarted, groupId=${env.KAFKA_CONSUMER_GROUP}, topics=${topics.join(',')}`);
  };

  const stop = async () => {
    await kafkaConsumer.disconnect();
    logger.info('logName=kafkaConsumerStopped');
  };

  return { start, stop, handleMessage };
};

/**
 * Supervises a consumer: on crash it restarts with exponential backoff up
 * to `maxRestarts`, so a killed worker recovers and resumes from the last
 * committed offset (uncommitted messages are redelivered and deduplicated
 * by the idempotency store). Returns a handle with stop().
 */
const superviseConsumer = async (createConsumer, {
  maxRestarts = 5,
  baseDelayMs = 1000,
  sleep = defaultSleep,
} = {}) => {
  let stopped = false;
  let restarts = 0;
  let current = null;

  const run = async () => {
    while (!stopped) {
      try {
        current = await createConsumer();
        await current.start();
        return; // running; kafkajs keeps the loop alive internally
      } catch (err) {
        if (stopped) return;
        restarts += 1;
        if (restarts > maxRestarts) {
          logger.error(`logName=kafkaConsumerGaveUp, restarts=${restarts}, error=${err.message}`);
          throw err;
        }
        const delayMs = baseDelayMs * (2 ** (restarts - 1));
        logger.error(`logName=kafkaConsumerRestarting, restart=${restarts}, delayMs=${delayMs}, error=${err.message}`);
        await sleep(delayMs);
      }
    }
  };

  await run();
  return {
    stop: async () => {
      stopped = true;
      if (current) await current.stop();
    },
    restartCount: () => restarts,
  };
};

module.exports = { createEventConsumer, superviseConsumer };
