const http = require('node:http');
const https = require('node:https');
const CircuitBreaker = require('opossum');

const REQUEST_HEADERS = new Set([
  'accept', 'accept-language', 'content-type', 'cookie', 'origin', 'referer', 'user-agent',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'cache-control', 'pragma', 'if-none-match', 'if-modified-since',
  'idempotency-key',
  'x-razorpay-signature', 'x-razorpay-event-id',
]);
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function createUserServiceProxy({ config, logger, serviceName = 'User service' }) {
  const target = new URL(config.userServiceUrl);
  const transport = target.protocol === 'https:' ? https : http;
  const agent = new transport.Agent({ keepAlive: true, maxSockets: config.upstreamMaxConcurrent });

  function requestUpstream({ method, path, headers, body, signal, timeoutMs = config.upstreamTimeoutMs }) {
    return new Promise((resolve, reject) => {
      const outgoing = transport.request({
        protocol: target.protocol, hostname: target.hostname, port: target.port,
        method, path, headers, agent, signal,
      });
      let response;
      const timer = setTimeout(() => {
        finish(Object.assign(new Error('Upstream timeout'), { code: 'ETIMEDOUT' }));
        response?.destroy();
        outgoing.destroy();
      }, timeoutMs);
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        error ? reject(error) : resolve(result);
      };
      outgoing.on('error', (error) => finish(error));
      outgoing.on('response', (incoming) => {
        response = incoming;
        const chunks = [];
        let bytes = 0;
        incoming.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > config.upstreamMaxResponseBytes) {
            finish(Object.assign(new Error('Upstream response too large'), { code: 'ERESPONSELIMIT' }));
            incoming.destroy();
            outgoing.destroy();
          } else chunks.push(chunk);
        });
        incoming.on('error', (error) => finish(error));
        incoming.on('aborted', () => finish(Object.assign(new Error('Upstream response interrupted'), { code: 'ECONNRESET' })));
        incoming.on('end', () => {
          const result = { status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks) };
          if (result.status >= 500) finish(Object.assign(new Error('Upstream server error'), { code: 'EUPSTREAM', response: result }));
          else finish(null, result);
        });
      });
      outgoing.end(body);
    });
  }

  const breaker = new CircuitBreaker(requestUpstream, {
    name: serviceName, timeout: false,
    errorThresholdPercentage: config.circuitErrorThresholdPercent,
    volumeThreshold: config.circuitMinRequests,
    resetTimeout: config.circuitResetTimeoutMs,
    rollingCountTimeout: config.circuitWindowMs,
    rollingCountBuckets: 10,
    capacity: config.upstreamMaxConcurrent,
    errorFilter: (error) => error.code === 'ABORT_ERR',
  });
  for (const event of ['open', 'halfOpen', 'close']) breaker.on(event, () => {
    logger.warn(serviceName+' circuit changed', { state: event });
  });

  function state() { return breaker.opened ? 'open' : breaker.halfOpen ? 'half-open' : 'closed'; }

  function forwardResponse(res, result) {
    const connectionTokens = new Set(String(result.headers.connection || '').toLowerCase().split(',').map((item) => item.trim()));
    for (const [name, value] of Object.entries(result.headers)) {
      if (value !== undefined && !HOP_HEADERS.has(name) && !connectionTokens.has(name) &&
          !name.startsWith('access-control-') && !['content-length', 'x-request-id', 'x-powered-by'].includes(name)) {
        if (name === 'ratelimit' || name === 'ratelimit-policy') res.append(name, value);
        else res.setHeader(name, value);
      }
    }
    res.status(result.status);
    res.end(result.body);
  }

  async function middleware(req, res) {
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    const headers = {};
    const connectionTokens = new Set(String(req.headers.connection || '').toLowerCase().split(',').map((item) => item.trim()));
    for (const [name, value] of Object.entries(req.headers)) {
      if (REQUEST_HEADERS.has(name) && !connectionTokens.has(name)) headers[name] = value;
    }
    headers['x-request-id'] = req.requestId;
    headers['x-gateway-key'] = config.gatewaySharedSecret;
    if (req.auth) {
      headers['x-user-id'] = req.auth.userId;
      headers['x-session-id'] = req.auth.sessionId;
      if(req.auth.role==='ADMIN') headers['x-user-role']='ADMIN';
    }
    headers['x-forwarded-for'] = req.ip;
    headers['x-forwarded-proto'] = req.protocol;
    headers['x-forwarded-host'] = new URL(config.apiOrigin).host;
    const body = Buffer.isBuffer(req.body) ? req.body : undefined;
    if (body) headers['content-length'] = String(body.length);
    try {
      const result = await breaker.fire({ method: req.method, path: req.originalUrl, headers, body, signal: controller.signal });
      if (!res.destroyed) forwardResponse(res, result);
    } catch (error) {
      if (res.destroyed || controller.signal.aborted) return;
      if (error.response) return forwardResponse(res, error.response);
      const unavailable = ['EOPENBREAKER', 'ESEMLOCKED'].includes(error.code);
      const status = unavailable ? 503 : error.code === 'ETIMEDOUT' ? 504 : 502;
      if (unavailable) res.set('Retry-After', String(Math.ceil(config.circuitResetTimeoutMs / 1000)));
      logger.warn(serviceName+' request failed', { requestId: req.requestId, statusCode: status, circuit: state() });
      res.status(status).json({ error: { message: status === 504 ? serviceName+' timed out' : serviceName+' is temporarily unavailable' } });
    } finally { res.removeListener('close', cancel); }
  }

  async function checkHealth() {
    try {
      const result = await requestUpstream({ method: 'GET', path: config.upstreamHealthPath || '/health', headers: { 'x-gateway-key': config.gatewaySharedSecret }, timeoutMs: Math.min(2000, config.upstreamTimeoutMs) });
      return result.status === 200;
    } catch { return false; }
  }
  async function authorization(req) {
    const controller=new AbortController();
    const cancel=()=>controller.abort();req.once('aborted',cancel);
    try {
      return await breaker.fire({method:'GET',path:'/internal/auth/authorization',signal:controller.signal,headers:{
        'x-gateway-key':config.gatewaySharedSecret,'x-user-id':req.auth.userId,'x-session-id':req.auth.sessionId,'x-request-id':req.requestId,
      }});
    } finally {req.removeListener('aborted',cancel);}
  }
  function close() { breaker.shutdown(); agent.destroy(); }
  return { middleware, state, checkHealth, authorization, close, breaker };
}

module.exports = { createUserServiceProxy };
