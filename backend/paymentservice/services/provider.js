const { createHmac, timingSafeEqual } = require('node:crypto');

// Checks that a webhook really came from Razorpay.
function verifyWebhook(raw, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return false;
  return timingSafeEqual(
    Buffer.from(signature, 'hex'),
    createHmac('sha256', secret).update(raw).digest(),
  );
}

// Checks the result that the browser sends after paying. A browser can be tampered with, so the
// signature is what counts.
function verifyCheckout(orderId, paymentId, signature, secret) {
  return verifyWebhook(Buffer.from(orderId + '|' + paymentId), signature, secret);
}

// A small client for the Razorpay API in test mode.
function createProvider(config, fetcher = fetch) {
  // Sends one request and turns an error answer into an exception.
  async function call(path, method = 'GET', body, headers = {}) {
    const response = await fetcher('https://api.razorpay.com/v1' + path, {
      method,
      headers: {
        Authorization:
          'Basic ' + Buffer.from(config.keyId + ':' + config.keySecret).toString('base64'),
        'Content-Type': 'application/json',
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Razorpay API unavailable: HTTP ' + response.status);
    }

    const text = await response.text();
    if (text.length > 1000000) throw new Error('Provider response too large');
    return JSON.parse(text);
  }

  return {
    // Opens an order for a booking.
    order: (row) =>
      call('/orders', 'POST', {
        amount: row.amountPaise,
        currency: row.currency,
        receipt: row.attemptId,
        notes: { bookingId: row.bookingId, attemptId: row.attemptId },
      }),
    // Looks up an order.
    getOrder: (id) => call('/orders/' + encodeURIComponent(id)),
    // Looks up a payment.
    payment: (id) => call('/payments/' + encodeURIComponent(id)),
    // Refunds a payment. The idempotency header stops a retry from refunding twice.
    refund: (row) =>
      call(
        '/payments/' + encodeURIComponent(row.paymentReference) + '/refund',
        'POST',
        { amount: row.amountPaise },
        { 'X-Refund-Idempotency': row.refundCommandId },
      ),
    // Looks up a refund.
    refundStatus: (id) => call('/refunds/' + encodeURIComponent(id)),
  };
}

module.exports = { createProvider, verifyWebhook, verifyCheckout };
