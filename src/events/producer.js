const crypto = require('crypto');
const logger = require('../utils/logger');
const { isKafkaEnabled, createKafkaClient } = require('../config/kafka');
const { topicForEventType } = require('./topics');

/** Builds the versioned event envelope every RydeSync event travels in. */
const buildEventEnvelope = ({ type, key = null, payload = {}, eventId = crypto.randomUUID() }) => {
  if (typeof type !== 'string' || type.trim() === '') {
    throw new TypeError('Event type must be a non-empty string');
  }
  return {
    eventId,
    type,
    key,
    occurredAt: new Date().toISOString(),
    version: 1,
    payload,
  };
};

/**
 * Kafka producer wrapper. Injectable (`{ kafkaProducer }`) for tests.
 * When Kafka is disabled, publishEvent is an explicit no-op that reports
 * `{ published: false, disabled: true }` — callers can tell the event was
 * not streamed instead of assuming it was.
 */
const createEventProducer = ({ kafkaProducer = null, enabled = isKafkaEnabled() } = {}) => {
  let connected = false;

  const connect = async () => {
    if (!enabled || connected) return;
    if (!kafkaProducer) throw new Error('No Kafka producer configured');
    await kafkaProducer.connect();
    connected = true;
    logger.info('logName=kafkaProducerConnected');
  };

  const publishEvent = async (type, { key = null, payload = {}, topic = null } = {}) => {
    const envelope = buildEventEnvelope({ type, key, payload });
    if (!enabled) return { published: false, disabled: true, envelope };
    await connect();
    const targetTopic = topic || topicForEventType(type);
    await kafkaProducer.send({
      topic: targetTopic,
      messages: [{
        key: key ? String(key) : envelope.eventId,
        value: JSON.stringify(envelope),
        headers: { eventType: type, eventId: envelope.eventId },
      }],
    });
    logger.debug(`logName=kafkaEventPublished, topic=${targetTopic}, eventType=${type}, eventId=${envelope.eventId}`);
    return { published: true, disabled: false, envelope };
  };

  const disconnect = async () => {
    if (!connected || !kafkaProducer) return;
    await kafkaProducer.disconnect();
    connected = false;
    logger.info('logName=kafkaProducerDisconnected');
  };

  return { connect, publishEvent, disconnect, isConnected: () => connected };
};

let defaultProducer = null;
const getDefaultProducer = () => {
  if (!defaultProducer) {
    const kafkaProducer = isKafkaEnabled() ? createKafkaClient().producer() : null;
    defaultProducer = createEventProducer({ kafkaProducer });
  }
  return defaultProducer;
};

/**
 * Publishes without ever failing the caller's business transaction: a Kafka
 * outage is logged at error level (never silently swallowed) and reported
 * in the return value, while the already-committed ride stays committed.
 */
const publishEventSafely = async (type, options) => {
  try {
    return await getDefaultProducer().publishEvent(type, options);
  } catch (err) {
    logger.error(`logName=kafkaPublishFailed, eventType=${type}, error=${err.message}`);
    return { published: false, disabled: false, error: err };
  }
};

module.exports = { buildEventEnvelope, createEventProducer, getDefaultProducer, publishEventSafely };
