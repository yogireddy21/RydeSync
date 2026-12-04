/**
 * Kafka benchmark: measures produce throughput, end-to-end consume
 * throughput, and consumer-group lag. Target from the project spec:
 * 1,000+ events/sec with bounded lag.
 *
 * Usage:
 *   KAFKA_ENABLED=true KAFKA_BROKERS=localhost:9092 \
 *   BENCH_EVENTS=20000 BENCH_PARTITIONS=3 node scripts/benchmark-kafka.js
 *
 * Requires a running broker (see docker-compose.yml). Prints one JSON
 * summary line so results can be pasted into the README / CI logs.
 */
require('dotenv').config();
const { Kafka } = require('kafkajs');
const { buildEventEnvelope } = require('../src/events/producer');
const { EVENT_TYPES } = require('../src/events/topics');

const RUN_ID = Date.now();
const TOPIC = `rydesync.benchmark.events.${RUN_ID}`;
const GROUP = `rydesync-benchmark-${RUN_ID}`;
const totalEvents = Number(process.env.BENCH_EVENTS || 10000);
const batchSize = Number(process.env.BENCH_BATCH || 500);

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

const run = async () => {
  const kafka = new Kafka({
    clientId: 'rydesync-benchmark',
    brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
  });
  const admin = kafka.admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic: TOPIC, numPartitions: 3 }] });

  // --- consume side, started first so no event is missed -----------------
  const consumer = kafka.consumer({ groupId: GROUP });
  await consumer.connect();
  await consumer.subscribe({ topic: TOPIC, fromBeginning: true });
  let consumed = 0;
  const consumeLatencies = [];
  const done = new Promise((resolve) => {
    consumer.run({
      eachMessage: async ({ message }) => {
        const event = JSON.parse(message.value.toString());
        consumeLatencies.push(Date.now() - new Date(event.occurredAt).getTime());
        consumed += 1;
        if (consumed >= totalEvents) resolve();
      },
    });
  });

  // --- produce side -------------------------------------------------------
  const producer = kafka.producer();
  await producer.connect();
  const produceStart = Date.now();
  for (let sent = 0; sent < totalEvents; sent += batchSize) {
    const messages = [];
    for (let i = 0; i < Math.min(batchSize, totalEvents - sent); i += 1) {
      const envelope = buildEventEnvelope({
        type: EVENT_TYPES.RIDE_COMPLETED,
        key: `bench-ride-${sent + i}`,
        payload: { seq: sent + i },
      });
      messages.push({ key: envelope.eventId, value: JSON.stringify(envelope) });
    }
    await producer.send({ topic: TOPIC, messages });
  }
  const produceMs = Date.now() - produceStart;
  await producer.disconnect();

  // --- lag snapshot while consuming --------------------------------------
  const offsets = await admin.fetchOffsets({ groupId: GROUP, topics: [TOPIC] });
  const lag = offsets.flatMap((t) => t.partitions).reduce((sum, p) => {
    const high = Number(p.high);
    const offset = Number(p.offset);
    if (!Number.isFinite(high) || !Number.isFinite(offset) || offset < 0) return sum;
    return sum + Math.max(0, high - offset);
  }, 0);

  await done;
  const consumeMs = Date.now() - produceStart;
  consumeLatencies.sort((a, b) => a - b);

  await consumer.disconnect();
  await admin.disconnect();

  console.log(JSON.stringify({
    benchmark: 'kafka',
    events: totalEvents,
    produceEventsPerSec: Math.round(totalEvents / (produceMs / 1000)),
    endToEndEventsPerSec: Math.round(totalEvents / (consumeMs / 1000)),
    consumeLatencyMs: {
      p50: percentile(consumeLatencies, 50),
      p95: percentile(consumeLatencies, 95),
      p99: percentile(consumeLatencies, 99),
    },
    consumerLagAtSnapshot: lag,
    targetEventsPerSec: 1000,
    targetMet: totalEvents / (consumeMs / 1000) >= 1000,
  }, null, 2));
};

run().catch((err) => {
  console.error(`logName=kafkaBenchmarkFailed, error=${err.message}`);
  process.exit(1);
});
