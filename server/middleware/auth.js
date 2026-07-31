// server/middleware/auth.js
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');

const getUserStmt = db.prepare('SELECT id, name, email, role, daily_goal, disabled FROM users WHERE id = ?');

// Verifies the session cookie and attaches req.user. Rejects with 401 if
// missing/invalid — use on every route that needs to know who's asking.
function requireAuth(req, res, next) {
  const token = req.cookies && req.cookies[config.cookieName];
  if (!token) return res.status(401).json({ error: 'Not signed in.' });

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch (e) {
    res.clearCookie(config.cookieName);
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }

  const user = getUserStmt.get(payload.sub);
  if (!user) {
    res.clearCookie(config.cookieName);
    return res.status(401).json({ error: 'Account no longer exists.' });
  }
  if (user.disabled) {
    res.clearCookie(config.cookieName);
    return res.status(403).json({ error: 'Your account has been suspended. Contact an admin for help.' });
  }

  req.user = user;
  next();
}

// Use after requireAuth to restrict a route to admins only.
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admins only.' });
  }
  next();
}

module.exports = { requireAuth, requireAdmin };
