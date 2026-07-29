// server/middleware/security.js
const rateLimit = require('express-rate-limit');

// --- CSRF mitigation -------------------------------------------------------
// The app's own frontend JS sets this header on every fetch() call (see
// public/js/app.js). Cross-site form submissions can't set a custom header,
// and cross-site fetch() calls can't set one against us either without
// triggering a CORS preflight that we don't allow — so any state-changing
// request lacking this header is refused outright. Combined with the
// session cookie's SameSite=Lax attribute, this covers the app against
// classic and blind CSRF without needing a separate per-form token.
function requireAppHeader(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.get('X-App-Request') !== '1') {
    return res.status(403).json({ error: 'Request rejected (missing app header).' });
  }
  next();
}

// Generous overall ceiling so the app stays usable, but caps abuse.
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
});

// Tight limiter for login/register to slow down credential stuffing and
// brute-force guessing. Keyed on IP; small-scale app, so this is sufficient.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
});

module.exports = { requireAppHeader, generalLimiter, authLimiter };
