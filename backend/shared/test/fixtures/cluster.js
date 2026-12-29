const { launch } = require('../../httpCluster');
let starts = 0;
let healthy = true;
const logger = { info() {}, warn() {}, error() {} };
launch({
  service: 'fixture',
  workers: 2,
  workerFile: require.resolve('./clusterHttp'),
  logger,
  primary: () => ({
    start: async () => {
      starts++;
    },
    health: async () => ({ ready: healthy, inventoryReady: healthy }),
    commands: {
      state: async () => ({ starts }),
      pause: async () => {
        healthy = false;
      },
      resume: async () => {
        healthy = true;
      },
    },
  }),
  onListening: (address) => {
    process.send({ port: address.port });
  },
});
