const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const config = require('./index');
if (!config.databaseUrl) throw new Error('Set DATABASE_URL in paymentservice/.env');

const prisma =
  globalThis.paymentServicePrisma ||
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 5000,
      max: 10,
    }),
  });

globalThis.paymentServicePrisma = prisma;
module.exports = prisma;
