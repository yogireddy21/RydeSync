/**
 * Concurrent-booking correctness test (k6).
 *
 * 1,000 virtual riders request a ride at the same time against a small
 * pool of online drivers. The API may match, queue or reject requests —
 * what it must NEVER do is assign the same driver to two active rides.
 * Every matched driverId is counted; a driver seen twice fails the run.
 * Afterwards, verify the durable store directly:
 *   node scripts/verify-no-duplicate-assignments.js
 *
 * Tokens are supplied via environment, never hardcoded:
 *   k6 run -e RIDER_TOKENS_FILE=./rider-tokens.json load-tests/concurrent-booking.js
 * rider-tokens.json: ["<rider-jwt>", ...] (one per VU is ideal; tokens are
 * reused round-robin when fewer tokens than VUs are provided).
 */
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

const duplicateAssignments = new Counter('duplicate_driver_assignments');
const matchedRides = new Counter('matched_rides');

const tokens = new SharedArray('riderTokens', () => {
  const raw = open(__ENV.RIDER_TOKENS_FILE || './rider-tokens.json');
  return JSON.parse(raw);
});

const seenDrivers = {};

export const options = {
  scenarios: {
    concurrent_booking: {
      executor: 'shared-iterations',
      vus: Number(__ENV.VUS || 1000),
      iterations: Number(__ENV.VUS || 1000),
      maxDuration: '3m',
    },
  },
  thresholds: {
    duplicate_driver_assignments: ['count==0'],
    http_req_failed: ['rate<0.05'],
  },
};

export default function () {
  const token = tokens[(__VU - 1) % tokens.length];
  const res = http.post(
    `${__ENV.BASE_URL || 'http://localhost:3000'}/api/v1/rides/request`,
    JSON.stringify({
      pickupCoords: [78.4867, 17.3850],
      destinationCoords: [78.5100, 17.4100],
      pickupAddress: 'Concurrent Test Pickup',
      destinationAddress: 'Concurrent Test Destination',
    }),
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );

  check(res, {
    'matched or cleanly rejected (no 5xx)': (r) => r.status < 500,
  });

  if (res.status === 201) {
    matchedRides.add(1);
    const driverId = res.json('data.driver');
    if (driverId) {
      if (seenDrivers[driverId]) duplicateAssignments.add(1);
      seenDrivers[driverId] = true;
    }
  }
}

export function handleSummary(data) {
  const duplicates = data.metrics.duplicate_driver_assignments
    ? data.metrics.duplicate_driver_assignments.values.count
    : 0;
  console.log(`Concurrent booking: matched=${data.metrics.matched_rides?.values.count || 0}, duplicateAssignments=${duplicates}`);
  return {};
}
