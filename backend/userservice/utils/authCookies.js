const config = require('../config');
const { ACCESS_TOKEN_SECONDS, REFRESH_TOKEN_SECONDS } = require('./tokens');

// Safe cookie settings. JavaScript cannot read the cookie, and it needs HTTPS in production.
function cookieOptions(path) {
  return {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'lax',
    path,
  };
}

// Stores both tokens in cookies. The refresh token is sent only to the auth routes, so it is
// exposed less often.
function setAuthCookies(res, tokens) {
  res.set('Cache-Control', 'no-store');
  res.cookie('accessToken', tokens.accessToken, {
    ...cookieOptions('/'),
    maxAge: ACCESS_TOKEN_SECONDS * 1000,
  });
  res.cookie('refreshToken', tokens.refreshToken, {
    ...cookieOptions('/api/v1/auth'),
    maxAge: REFRESH_TOKEN_SECONDS * 1000,
  });
}

// Removes both cookies.
function clearAuthCookies(res) {
  res.set('Cache-Control', 'no-store');
  res.clearCookie('accessToken', cookieOptions('/'));
  res.clearCookie('refreshToken', cookieOptions('/api/v1/auth'));
}

module.exports = { setAuthCookies, clearAuthCookies };
