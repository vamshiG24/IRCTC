const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const config = require('./index');

if (!config.databaseUrl) {
  throw new Error('Set DATABASE_URL in the environment or userservice/.env');
}

// Reuse the same client and connection pool, including across module reloads.
const prisma =
  globalThis.userServicePrisma ||
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 5000,
    }),
  });

globalThis.userServicePrisma = prisma;

module.exports = prisma;
