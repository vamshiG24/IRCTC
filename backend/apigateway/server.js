require('./config');
const { workerCount, launch } = require('../shared/httpCluster');
const workers = workerCount(process.env.GATEWAY_WORKERS || process.env.WEB_CONCURRENCY || '1');
if (workers === 1) {
  require('./httpServer');
} else {
  launch({
    service: 'apigateway',
    workers,
    workerFile: require.resolve('./httpServer'),
    logger: require('./config/logger'),
  });
}
