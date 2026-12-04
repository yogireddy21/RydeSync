/**
 * Unit tests for the Kafka layer: envelope, bounded retry, idempotent
 * handlers, and consumer DLQ behaviour. All Kafka/Postgres clients are
 * fakes — throughput, lag and recovery against a real broker are covered
 * by scripts/benchmark-kafka.js.
 */
const { buildEventEnvelope, createEventProducer } = require('../src/events/producer');
const { withBoundedRetry } = require('../src/events/retry');
const { createIdempotencyStore } = require('../src/events/idempotencyStore');
const { createRideEventHandlers } = require('../src/events/handlers');
const { createEventConsumer } = require('../src/events/consumer');
const { EVENT_TYPES } = require('../src/events/topics');

describe('buildEventEnvelope', () => {
  test('wraps payload with eventId, type and timestamp', () => {
    const env = buildEventEnvelope({ type: EVENT_TYPES.RIDE_MATCHED, key: 'ride1', payload: { driverId: 'd1' } });
    expect(env.type).toBe('RIDE_MATCHED');
    expect(env.key).toBe('ride1');
    expect(env.payload).toEqual({ driverId: 'd1' });
    expect(typeof env.eventId).toBe('string');
    expect(env.eventId.length).toBeGreaterThan(10);
  });
  test('rejects an empty event type', () => {
    expect(() => buildEventEnvelope({ type: '' })).toThrow('non-empty');
  });
});

describe('createEventProducer', () => {
  test('disabled producer reports published=false instead of pretending', async () => {
    const producer = createEventProducer({ enabled: false, kafkaProducer: null });
    const result = await producer.publishEvent(EVENT_TYPES.RIDE_REQUESTED, { payload: {} });
    expect(result.published).toBe(false);
    expect(result.disabled).toBe(true);
  });

  test('enabled producer sends a JSON envelope to the ride topic', async () => {
    const fake = { connect: jest.fn(async () => {}), send: jest.fn(async () => {}), disconnect: jest.fn(async () => {}) };
    const producer = createEventProducer({ enabled: true, kafkaProducer: fake });
    const result = await producer.publishEvent(EVENT_TYPES.RIDE_COMPLETED, { key: 'ride9', payload: { fare: 100 } });
    expect(result.published).toBe(true);
    expect(fake.send).toHaveBeenCalledWith(expect.objectContaining({ topic: 'rydesync.ride.events' }));
    const sent = JSON.parse(fake.send.mock.calls[0][0].messages[0].value);
    expect(sent.type).toBe('RIDE_COMPLETED');
    expect(sent.payload.fare).toBe(100);
  });
});

describe('withBoundedRetry', () => {
  test('succeeds after transient failures within the retry budget', async () => {
    let attempts = 0;
    const sleep = jest.fn(async () => {});
    const result = await withBoundedRetry(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('flaky');
      return 'ok';
    }, { maxRetries: 3, baseDelayMs: 10, sleep });
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  test('gives up after maxRetries and re-throws the last error', async () => {
    const sleep = jest.fn(async () => {});
    await expect(withBoundedRetry(async () => { throw new Error('down'); },
      { maxRetries: 2, baseDelayMs: 10, sleep })).rejects.toThrow('down');
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});

describe('idempotent handlers', () => {
  const makeHandlers = (effects) => createRideEventHandlers({
    idempotencyStore: createIdempotencyStore({}),
    effects,
  });
  const effectSet = () => ({
    onRideRequested: jest.fn(async () => {}), onRideMatched: jest.fn(async () => {}),
    onRideAccepted: jest.fn(async () => {}), onRideCompleted: jest.fn(async () => {}),
    onRideCancelled: jest.fn(async () => {}), onDriverLocation: jest.fn(async () => {}),
    onPaymentProcessed: jest.fn(async () => {}),
  });

  test('the same event delivered twice runs its effect exactly once', async () => {
    const effects = effectSet();
    const handlers = makeHandlers(effects);
    const event = { eventId: 'evt-1', type: EVENT_TYPES.RIDE_COMPLETED, payload: {} };
    await expect(handlers.handle(event)).resolves.toEqual({ handled: true, duplicate: false });
    await expect(handlers.handle(event)).resolves.toEqual({ handled: false, duplicate: true });
    expect(effects.onRideCompleted).toHaveBeenCalledTimes(1);
  });

  test('unknown event types are reported, not thrown', async () => {
    const handlers = makeHandlers(effectSet());
    await expect(handlers.handle({ eventId: 'e2', type: 'NOPE' }))
      .resolves.toEqual({ handled: false, duplicate: false, reason: 'UNKNOWN_EVENT_TYPE' });
  });

  test('Postgres-backed store claims an event only when the insert lands', async () => {
    const pool = { query: jest.fn(async () => ({ rowCount: 1 })) };
    const store = createIdempotencyStore({ pool });
    await expect(store.claim('evt-9', { topic: 't', eventType: 'RIDE_MATCHED' })).resolves.toBe(true);
    pool.query.mockResolvedValue({ rowCount: 0 });
    await expect(store.claim('evt-9', { topic: 't', eventType: 'RIDE_MATCHED' })).resolves.toBe(false);
  });
});

describe('consumer dead-letter behaviour', () => {
  test('a handler that keeps failing is retried, then sent to the DLQ', async () => {
    const dlq = [];
    const consumer = createEventConsumer({
      kafkaConsumer: { connect: jest.fn(), subscribe: jest.fn(), run: jest.fn(), disconnect: jest.fn() },
      handlers: { handle: jest.fn(async () => { throw new Error('boom'); }) },
      publishToDlq: async (topic, raw) => { dlq.push({ topic, raw }); },
      maxRetries: 2,
      retryBaseMs: 1,
    });
    const message = { value: Buffer.from(JSON.stringify({ eventId: 'e1', type: 'RIDE_MATCHED' })) };
    const result = await consumer.handleMessage({ topic: 'rydesync.ride.events', partition: 0, message });
    expect(result).toEqual({ handled: false, dlq: true, reason: 'RETRIES_EXHAUSTED' });
    expect(dlq).toHaveLength(1);
    expect(dlq[0].topic).toBe('rydesync.ride.events.DLT');
  });

  test('malformed JSON goes straight to the DLQ', async () => {
    const dlq = [];
    const consumer = createEventConsumer({
      kafkaConsumer: { connect: jest.fn(), subscribe: jest.fn(), run: jest.fn(), disconnect: jest.fn() },
      handlers: { handle: jest.fn(async () => ({ handled: true })) },
      publishToDlq: async (topic, raw) => { dlq.push(topic); },
      maxRetries: 0,
      retryBaseMs: 1,
    });
    const result = await consumer.handleMessage({
      topic: 'rydesync.ride.events', partition: 0, message: { value: Buffer.from('not-json') },
    });
    expect(result.reason).toBe('MALFORMED');
    expect(dlq).toEqual(['rydesync.ride.events.DLT']);
  });
});
