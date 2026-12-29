const config = require('../config');
const { producer, connectKafka } = require('../config/kafka');
const { notificationKey } = require('../../shared/notifications');

// Sends an email event to Kafka and waits until it is stored.
async function publishNotification(event) {
  await connectKafka();
  await producer.send({
    topic: config.notificationTopic,
    acks: -1,
    timeout: 10000,
    messages: [{ key: notificationKey(event.data.email), value: JSON.stringify(event) }],
  });
}

module.exports = { publishNotification };
