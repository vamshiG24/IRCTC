const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const config = require('./index');

if (!config.databaseUrl) throw new Error('Set DATABASE_URL in adminservice/.env');

const prisma =
  globalThis.adminServicePrisma ||
  new PrismaClient({
    adapter: new PrismaPg({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5000 }),
  });

globalThis.adminServicePrisma = prisma;
module.exports = prisma;
