const config = require('../config');
const { ACCESS_TOKEN_SECONDS, REFRESH_TOKEN_SECONDS } = require('./tokens');

function cookieOptions(path) {
  return {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'lax',
    path,
  };
}

function setAuthCookies(res, tokens) {
  res.set('Cache-Control', 'no-store');
  res.cookie('accessToken', tokens.accessToken, {
    ...cookieOptions('/'), maxAge: ACCESS_TOKEN_SECONDS * 1000,
  });
  res.cookie('refreshToken', tokens.refreshToken, {
    ...cookieOptions('/api/v1/auth'), maxAge: REFRESH_TOKEN_SECONDS * 1000,
  });
}

function clearAuthCookies(res) {
  res.set('Cache-Control', 'no-store');
  res.clearCookie('accessToken', cookieOptions('/'));
  res.clearCookie('refreshToken', cookieOptions('/api/v1/auth'));
}

module.exports = { setAuthCookies, clearAuthCookies };
