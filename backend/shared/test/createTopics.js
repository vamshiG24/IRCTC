// Creates Kafka topics for a test and waits until Kafka can really use them.
//
// kafkajs has a `waitForLeaders` option, but it gives up if it asks about a new topic a moment
// before Kafka knows it. That made tests fail at random, so this helper keeps asking instead.

const { setTimeout: sleep } = require('node:timers/promises');

const MAX_WAIT_MS = 15000;
const RETRY_EVERY_MS = 100;

// Kafka's codes for "this topic is still being set up": unknown topic, and no leader yet.
const NOT_READY_CODES = [3, 5];

// Says whether every partition of the topics has a leader, which means they can be used.
async function topicsAreReady(admin, names) {
  try {
    const { topics } = await admin.fetchTopicMetadata({ topics: names });
    return topics.every((topic) => topic.partitions.every((partition) => partition.leader >= 0));
  } catch (error) {
    if (NOT_READY_CODES.includes(error.code)) return false;
    throw error;
  }
}

// Creates the topics with a connected kafkajs admin client and waits until they are ready.
async function createTopics(admin, topics) {
  await admin.createTopics({ waitForLeaders: false, topics });

  const names = topics.map(({ topic }) => topic);
  const deadline = Date.now() + MAX_WAIT_MS;
  while (!(await topicsAreReady(admin, names))) {
    if (Date.now() > deadline) throw new Error(`Kafka topics not ready: ${names.join(', ')}`);
    await sleep(RETRY_EVERY_MS);
  }
}

module.exports = { createTopics };
