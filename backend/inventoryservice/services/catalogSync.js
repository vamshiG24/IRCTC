const { validateEvent } = require('./catalogValidation');
const shared = require('../../shared/snapshotSync');

// Copies the admin catalogue into the inventory database and records the first success,
// which the service needs before it reports itself ready.
function createCatalogSync({ prisma, ...options }) {
  // Saves the time of the last complete copy.
  async function markComplete(value) {
    await prisma.inventoryCheckpoint.upsert({
      where: { key: 'initial_sync_completed' },
      create: { key: 'initial_sync_completed', value },
      update: { value },
    });
  }

  return shared.createCatalogSync({ ...options, validateEvent, markComplete });
}

module.exports = { createCatalogSync };
