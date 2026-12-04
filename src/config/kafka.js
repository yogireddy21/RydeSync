const { Kafka, logLevel } = require('kafkajs');
const env = require('./env');
const logger = require('../utils/logger');

const isKafkaEnabled = () => env.KAFKA_ENABLED === true;

const parseBrokers = (raw = env.KAFKA_BROKERS) =>
  String(raw).split(',').map((b) => b.trim()).filter(Boolean);

const createKafkaClient = () => {
  const brokers = parseBrokers();
  if (brokers.length === 0) {
    throw new Error('Environment validation failed: KAFKA_BROKERS must list at least one broker');
  }
  return new Kafka({
    clientId: env.KAFKA_CLIENT_ID,
    brokers,
    logLevel: logLevel.NOTHING,
    retry: { initialRetryTime: 300, retries: 5 },
  });
};

module.exports = { isKafkaEnabled, parseBrokers, createKafkaClient };
