require('dotenv').config();
const http = require('http');
const mongoose = require('mongoose');
const app = require('./src/app');
const { connectDatabase, getRedisClient } = require('./src/config/database');
const { connectPostgres, closePostgres } = require('./src/config/postgres');
const { initKafka, shutdownKafka } = require('./src/events');
const { persistLocationsToMongo } = require('./src/services/driverService');
const setupSocket = require('./src/sockets/socketHandler');
const logger = require('./src/utils/logger');
const env = require('./src/config/env');
const { computeSurgeForAllZones } = require('./src/services/surgeService');
const { Server } = require('socket.io');
require('./src/jobs/paymentWorker');
require('./src/jobs/notificationWorker');

const intervals = [];
let httpServer = null;

const startServer = async () => {
  await connectDatabase();
  // Optional durable stores: Postgres (assignments) + Kafka (events).
  // Each fails fast at startup when enabled but misconfigured.
  await connectPostgres();
  await initKafka();

  httpServer = http.createServer(app);

  const io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });

  // Make io accessible in routes/controllers if needed
  app.set('io', io);

  setupSocket(io);

  // Persist driver locations every 30 seconds
  intervals.push(setInterval(async () => {
    try {
      await persistLocationsToMongo();
    } catch (err) {
      logger.error(`logName=locationPersistenceFailed, error=${err.message}`);
    }
  }, 30000));

  intervals.push(setInterval(async () => {
    try {
      await computeSurgeForAllZones();
    } catch (err) {
      logger.error(`logName=surgeComputationFailed, error=${err.message}`);
    }
  }, 10000));

  httpServer.listen(env.PORT, () => {
    logger.info(`logName=serverStarted, port=${env.PORT}, mode=${env.NODE_ENV}`);
  });
};

const shutdown = async (signal) => {
  logger.info(`logName=serverShuttingDown, signal=${signal}`);
  intervals.forEach(clearInterval);
  try {
    await shutdownKafka();
    await closePostgres();
    if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
    await mongoose.disconnect();
    try {
      await getRedisClient().quit();
    } catch (err) {
      logger.warn(`logName=redisCloseFailed, error=${err.message}`);
    }
    process.exit(0);
  } catch (err) {
    logger.error(`logName=serverShutdownFailed, error=${err.message}`);
    process.exit(1);
  }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startServer().catch((err) => {
  logger.error(`logName=serverStartFailed, error=${err.message}`);
  process.exit(1);
});
