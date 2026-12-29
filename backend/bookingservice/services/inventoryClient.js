const CircuitBreaker = require('opossum');

// Calls the inventory service to hold, confirm and release seats. The circuit breaker stops
// calling it for a while after repeated failures.
function createInventoryClient({ config, fetcher = fetch }) {
  // Sends one command and turns an error answer into an exception.
  async function call({ id, action, body }) {
    const response = await fetcher(
      new URL('/internal/bookings/' + id + '/' + action, config.inventoryServiceUrl),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Booking-Service-Key': config.bookingInventorySecret,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(7000),
      },
    );

    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw new Error('Inventory response too large');
      chunks.push(Buffer.from(chunk));
    }

    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      throw new Error('Invalid inventory response');
    }

    if (!response.ok) {
      throw Object.assign(new Error('Inventory command failed'), { statusCode: response.status });
    }

    if (!value.data || value.data.holdId !== id || typeof value.data.status !== 'string') {
      throw new Error('Invalid hold response');
    }

    return value.data;
  }

  const breaker = new CircuitBreaker(call, {
    timeout: false,
    errorThresholdPercentage: 50,
    volumeThreshold: 5,
    resetTimeout: 5000,
    // A 4xx answer such as "seat already taken" is a normal result, not a sign that the service is
    // down.
    errorFilter: (error) => error.statusCode >= 400 && error.statusCode < 500,
  });

  return {
    // Reserves the seats for a few minutes.
    hold: (id, body) => breaker.fire({ id, action: 'hold', body }),
    // Turns the hold into a booking after payment.
    confirm: (id, userId) => breaker.fire({ id, action: 'confirm', body: { userId } }),
    // Gives the seats back.
    release: (id, userId) => breaker.fire({ id, action: 'release', body: { userId } }),
    // Stops the breaker timers.
    close: () => breaker.shutdown(),
    // Describes the circuit breaker.
    state: () => (breaker.opened ? 'open' : 'closed'),
  };
}

module.exports = { createInventoryClient };
