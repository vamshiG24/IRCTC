const express = require('express');
const helmet = require('helmet');
const path = require('node:path');

const router = express.Router();
const publicDirectory = path.join(__dirname, '..', 'public');

router.use(
  helmet.contentSecurityPolicy({
    directives: {
      scriptSrc: ["'self'", 'https://accounts.google.com/gsi/'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://accounts.google.com/gsi/style'],
      connectSrc: ["'self'", 'https://accounts.google.com/gsi/'],
      frameSrc: ['https://accounts.google.com/gsi/'],
    },
  }),
);

// Headers that Google's sign-in popup needs.
router.use((req, res, next) => {
  res.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Cache-Control', 'no-store');
  next();
});
router.use('/assets', express.static(publicDirectory, { index: false, cacheControl: false }));

// The test page itself.
router.get('/', (req, res) =>
  res.sendFile(path.join(publicDirectory, 'google-auth.html'), { cacheControl: false }),
);

module.exports = router;
