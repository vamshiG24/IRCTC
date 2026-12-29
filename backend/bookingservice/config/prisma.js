const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const config = require('./index');
if (!config.databaseUrl) throw new Error('Set DATABASE_URL in bookingservice/.env');

const prisma =
  globalThis.bookingServicePrisma ||
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 5000,
      max: 10,
    }),
  });

globalThis.bookingServicePrisma = prisma;
module.exports = prisma;
