const http = require('node:http');
const { createPrimaryClient, bindShutdown } = require('../../clusterWorker');
const primary = createPrimaryClient();

const server = http.createServer(async (req, res) => {
  if (req.url === '/crash') {
    res.end(JSON.stringify({ pid: process.pid }));
    setTimeout(() => process.exit(1), 20);
    return;
  }

  try {
    if (req.url.startsWith('/command/')) {
      res.end(JSON.stringify((await primary.call(req.url.slice(9))) ?? null));
    } else {
      res.statusCode = (await primary.ready()) ? 200 : 503;
      res.end(JSON.stringify({ pid: process.pid, ready: await primary.ready() }));
    }
  } catch (error) {
    res.statusCode = error.statusCode || 503;
    res.end('{}');
  }
});

bindShutdown(async () => {
  await new Promise((resolve) => server.close(resolve));
  primary.close();
});
server.listen(0, '127.0.0.1');
