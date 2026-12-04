const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` with bounded retries and exponential backoff.
 * Total attempts = maxRetries + 1. The final error is re-thrown so the
 * caller (Kafka consumer) can route the message to the dead-letter topic
 * instead of retrying forever and blocking the partition.
 */
const withBoundedRetry = async (fn, {
  maxRetries = 3,
  baseDelayMs = 200,
  sleep = defaultSleep,
  onRetry = null,
} = {}) => {
  if (typeof fn !== 'function') throw new TypeError('withBoundedRetry requires a function');
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('maxRetries must be a non-negative integer');
  }
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries) break;
      const delayMs = baseDelayMs * (2 ** attempt);
      if (onRetry) onRetry(err, attempt + 1, delayMs);
      await sleep(delayMs);
    }
  }
  throw lastError;
};

module.exports = { withBoundedRetry };
