const { defineConfig } = require('prisma/config');
const config = require('./config');

module.exports = defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: config.databaseUrl,
  },
});
