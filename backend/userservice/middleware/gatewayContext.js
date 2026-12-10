const config = require('../config');
const { createGatewayContext } = require('../../shared/gatewayIdentity');

module.exports = createGatewayContext(config);
