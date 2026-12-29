// Swaps the host and port of a URL. The same .env then works on the laptop (localhost) and inside
// Docker (service names).
function withServiceHost(value, hostname, port) {
  if (!value || !hostname) return value;
  const url = new URL(value);
  url.hostname = hostname;
  if (port) url.port = String(port);
  return url.toString();
}

module.exports = { withServiceHost };
