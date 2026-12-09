const nodemailer = require('nodemailer');
const config = require('./index');

module.exports = nodemailer.createTransport({
  service: 'gmail',
  auth: { user: config.gmailUser, pass: config.gmailAppPassword },
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 20000,
});
