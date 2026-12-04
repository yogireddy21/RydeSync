const logger = require('../utils/logger');
const { EVENT_TYPES } = require('./topics');

/**
 * Side effects for ride events. Kept separate from idempotency/retry so
 * each effect is a short, single-purpose, individually testable function.
 * `redis` is optional: when present, per-type counters land in the
 * `rydesync:event_stats` hash (used by benchmarks to verify consumption).
 */
const createEventEffects = ({ redis = null } = {}) => {
  const count = async (field) => {
    if (redis) await redis.hincrby('rydesync:event_stats', field, 1);
  };
  return {
    onRideRequested: async (event) => { await count(EVENT_TYPES.RIDE_REQUESTED); logger.debug(`logName=rideRequestedHandled, eventId=${event.eventId}`); },
    onRideMatched: async (event) => { await count(EVENT_TYPES.RIDE_MATCHED); logger.debug(`logName=rideMatchedHandled, eventId=${event.eventId}`); },
    onRideAccepted: async (event) => { await count(EVENT_TYPES.RIDE_ACCEPTED); logger.debug(`logName=rideAcceptedHandled, eventId=${event.eventId}`); },
    onRideCompleted: async (event) => { await count(EVENT_TYPES.RIDE_COMPLETED); logger.debug(`logName=rideCompletedHandled, eventId=${event.eventId}`); },
    onRideCancelled: async (event) => { await count(EVENT_TYPES.RIDE_CANCELLED); logger.debug(`logName=rideCancelledHandled, eventId=${event.eventId}`); },
    onDriverLocation: async (event) => { await count(EVENT_TYPES.DRIVER_LOCATION_UPDATED); },
    onPaymentProcessed: async (event) => { await count(EVENT_TYPES.PAYMENT_PROCESSED); logger.debug(`logName=paymentHandled, eventId=${event.eventId}`); },
  };
};

const EFFECT_BY_TYPE = {
  [EVENT_TYPES.RIDE_REQUESTED]: 'onRideRequested',
  [EVENT_TYPES.RIDE_MATCHED]: 'onRideMatched',
  [EVENT_TYPES.RIDE_ACCEPTED]: 'onRideAccepted',
  [EVENT_TYPES.RIDE_COMPLETED]: 'onRideCompleted',
  [EVENT_TYPES.RIDE_CANCELLED]: 'onRideCancelled',
  [EVENT_TYPES.DRIVER_LOCATION_UPDATED]: 'onDriverLocation',
  [EVENT_TYPES.PAYMENT_PROCESSED]: 'onPaymentProcessed',
};

/**
 * Dispatch table with idempotency built in: the eventId is claimed before
 * the effect runs, so a redelivered event (rebalance, crash before offset
 * commit) returns `{ handled: false, duplicate: true }` and the effect —
 * counters, notifications, payouts — executes exactly once.
 */
const createRideEventHandlers = ({ idempotencyStore, effects }) => {
  if (!idempotencyStore || typeof idempotencyStore.claim !== 'function') {
    throw new TypeError('createRideEventHandlers requires an idempotencyStore with claim()');
  }
  if (!effects) throw new TypeError('createRideEventHandlers requires effects');

  const handle = async (event, { topic = 'unknown' } = {}) => {
    if (!event || typeof event.type !== 'string') throw new TypeError('Event must have a type');
    const effectName = EFFECT_BY_TYPE[event.type];
    if (!effectName) {
      logger.warn(`logName=kafkaUnknownEventType, eventType=${event.type}, eventId=${event.eventId || 'none'}`);
      return { handled: false, duplicate: false, reason: 'UNKNOWN_EVENT_TYPE' };
    }
    const claimed = await idempotencyStore.claim(event.eventId, { topic, eventType: event.type });
    if (!claimed) {
      logger.debug(`logName=kafkaDuplicateEventSkipped, eventType=${event.type}, eventId=${event.eventId}`);
      return { handled: false, duplicate: true };
    }
    await effects[effectName](event);
    return { handled: true, duplicate: false };
  };

  return { handle };
};

module.exports = { createEventEffects, createRideEventHandlers, EFFECT_BY_TYPE };
