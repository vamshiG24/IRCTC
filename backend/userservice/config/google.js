const { OAuth2Client } = require('google-auth-library');

// Google verifies the signature, issuer, expiry, and configured client audience.
module.exports = new OAuth2Client({ transporterOptions: { timeout: 10000 } });
