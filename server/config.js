// server/config.js
require('dotenv').config();
const crypto = require('crypto');

const isProd = process.env.NODE_ENV === 'production';

let jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  if (isProd) {
    // Refuse to boot with an unknown secret in production — a missing
    // JWT_SECRET there almost always means someone forgot to configure
    // the environment, and generating a random one would invalidate every
    // session on each restart while giving a false sense of security.
    console.error('FATAL: JWT_SECRET is not set. Set it in your .env file before running in production.');
    process.exit(1);
  }
  jwtSecret = crypto.randomBytes(48).toString('hex');
  console.warn('WARNING: JWT_SECRET not set — using a random development-only secret.');
  console.warn('Sessions will not survive a server restart. Set JWT_SECRET in .env for real use.');
}

// SMTP is optional in development: if nothing is configured, registration
// auto-verifies accounts so the app stays usable without an email account
// on hand. In production, missing SMTP config means verification emails
// silently can't send, so we warn loudly instead of failing quietly.
const mailConfigured = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
if (!mailConfigured) {
  if (isProd) {
    console.warn('WARNING: SMTP_HOST/SMTP_USER/SMTP_PASS not set — verification emails will NOT be sent.');
    console.warn('New accounts will be auto-verified instead. Set SMTP settings in .env to enable real email verification.');
  } else {
    console.warn('SMTP not configured — new accounts will be auto-verified (dev convenience). See .env.example to enable real emails.');
  }
}

module.exports = {
  isProd,
  port: parseInt(process.env.PORT, 10) || 3000,
  jwtSecret,
  jwtExpiresIn: '30d',
  cookieName: 'mcq_session',
  cookieMaxAgeMs: 30 * 24 * 60 * 60 * 1000, // 30 days
  // Only send the cookie over HTTPS once actually deployed behind TLS.
  // Locally over http://localhost this must stay false or the cookie is
  // silently dropped by the browser.
  cookieSecure: process.env.COOKIE_SECURE === 'true',

  mailConfigured,
  smtp: {
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT, 10) || 465,
    secure: process.env.SMTP_SECURE !== 'false', // true by default (port 465)
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
  },
  // Base URL used to build the link inside verification emails, e.g.
  // https://your-domain.com. Falls back to localhost for local dev.
  appUrl: (process.env.APP_URL || `http://localhost:${parseInt(process.env.PORT, 10) || 3000}`).replace(/\/+$/, ''),
};
