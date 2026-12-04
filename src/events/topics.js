/** Kafka topic + event-type registry. One place owns every event name. */
const TOPICS = Object.freeze({
  RIDE_EVENTS: 'rydesync.ride.events',
  DRIVER_EVENTS: 'rydesync.driver.events',
  PAYMENT_EVENTS: 'rydesync.payment.events',
});

const EVENT_TYPES = Object.freeze({
  RIDE_REQUESTED: 'RIDE_REQUESTED',
  RIDE_MATCHED: 'RIDE_MATCHED',
  RIDE_ACCEPTED: 'RIDE_ACCEPTED',
  RIDE_COMPLETED: 'RIDE_COMPLETED',
  RIDE_CANCELLED: 'RIDE_CANCELLED',
  DRIVER_LOCATION_UPDATED: 'DRIVER_LOCATION_UPDATED',
  PAYMENT_PROCESSED: 'PAYMENT_PROCESSED',
});

const topicForEventType = (eventType) => {
  if (eventType.startsWith('PAYMENT')) return TOPICS.PAYMENT_EVENTS;
  if (eventType.startsWith('DRIVER')) return TOPICS.DRIVER_EVENTS;
  return TOPICS.RIDE_EVENTS;
};

const ALL_TOPICS = Object.freeze(Object.values(TOPICS));

module.exports = { TOPICS, EVENT_TYPES, ALL_TOPICS, topicForEventType };
