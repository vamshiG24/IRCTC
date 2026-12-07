const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const config = require('./config');
const { corsOptions } = require('./config/cors');
const logger = require('./config/logger');
const { connectRedis } = require('./config/redis');
const reqLogger = require('./middleware/reqLogger');
const errorHandler = require('./middleware/errorHandler');
const authRoutes = require('./routes/auth.route');

const app = express();
const port = config.port;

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

app.use('/api/v1/auth', authRoutes);

if (config.nodeEnv !== 'production') {
  app.use('/auth/google-test', require('./routes/googleTest.route'));
}

app.use(errorHandler);

function handleStartupError(error) {
  logger.error('Failed to start user service', { error: error.message, stack: error.stack });
  process.exit(1);
}

async function startServer() {
  await connectRedis();

  const server = app.listen(port);

  server.on('listening', () => {
    logger.info(`User service running at http://localhost:${port}`);
  });

  server.on('error', handleStartupError);
}

startServer().catch(handleStartupError);




