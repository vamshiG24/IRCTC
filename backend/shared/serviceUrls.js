function withServiceHost(value, hostname, port) {
  if (!value || !hostname) return value;
  const url = new URL(value);
  url.hostname = hostname;
  if (port) url.port = String(port);
  return url.toString();
}

module.exports = { withServiceHost };
