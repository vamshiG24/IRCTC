const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const config = require('./config');
const { corsOptions } = require('./config/cors');
const logger = require('./config/logger');
const { connectRedis, redisClient } = require('./config/redis');
const { connectKafka, disconnectKafka } = require('./config/kafka');
const { startWelcomePublisher } = require('./events/welcomeOutbox');
const { startAccountDeletionWorker } = require('./events/accountDeletions');
const prisma = require('./config/prisma');
const { encryptionKey } = require('../shared/notifications');
const reqLogger = require('./middleware/reqLogger');
const errorHandler = require('./middleware/errorHandler');
const authRoutes = require('./routes/auth.route');
const userRoutes = require('./routes/user.route');
const gatewayContext = require('./middleware/gatewayContext');

const app = express();
const port = config.port;
let server;
let stopWelcomePublisher;
let stopAccountDeletionWorker;
let stopping = false;

app.set('trust proxy', config.gatewayTrustedProxy);
app.use(gatewayContext);
app.use(reqLogger);
app.use(helmet());
app.use(cors(corsOptions));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

app.get('/', (req, res) => {
  res.json({ message: 'IRCTC user service is running' });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'userservice' });
});

app.use('/internal', require('./routes/internal.route'));
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);

if (config.nodeEnv !== 'production') {
  app.use('/auth/google-test', require('./routes/googleTest.route'));
}

app.use(errorHandler);

function handleStartupError(error) {
  logger.error('Failed to start user service', { error: error.message, stack: error.stack });
  process.exit(1);
}

async function startServer() {
  if (config.requireGateway && (!config.gatewaySharedSecret || config.gatewaySharedSecret.length < 32)) {
    throw new Error('Set GATEWAY_SHARED_SECRET before requiring gateway access');
  }
  encryptionKey(config.notificationEncryptionKey);
  await connectRedis();
  await connectKafka();

  server = app.listen(port);

  server.on('listening', () => {
    stopWelcomePublisher = startWelcomePublisher();
    stopAccountDeletionWorker = startAccountDeletionWorker();
    logger.info(`User service running at http://localhost:${port}`);
  });

  server.on('error', handleStartupError);
}

startServer().catch(handleStartupError);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  if (stopWelcomePublisher) await stopWelcomePublisher();
  if (stopAccountDeletionWorker) await stopAccountDeletionWorker();
  await disconnectKafka();
  await prisma.$disconnect();
  if (redisClient.isOpen) await redisClient.close();
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  shutdown().catch(() => { logger.error('User service shutdown failed'); process.exitCode = 1; });
});




