const config = require('./config');
const logger = require('./config/logger');
const { elastic } = require('./config/elasticsearch');
const { createPrimaryClient, bindShutdown } = require('../shared/clusterWorker');
const primary = createPrimaryClient();
const index = require('./services/indexStore').createIndexStore(elastic, config.indexPrefix);
const queries = require('./services/search').createSearchQueries(index, { maxAgeSeconds: config.inventoryMaxAgeSeconds, online: primary.inventoryReady });
let server;
async function shutdown() { if (server?.listening) await new Promise(resolve => server.close(resolve)); primary.close(); await elastic.close(); }
bindShutdown(shutdown);
server = require('./app').createApp({ config, logger, runtime: { ready: primary.ready, reindex: () => primary.call('reindex'), queries } }).listen(config.port);
server.on('error', () => { logger.error('Search HTTP worker failed'); shutdown().finally(() => process.exit(1)); });
