// server/routes/auth.js
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { authLimiter } = require('../middleware/security');
const { isValidEmail, isValidPassword, isNonEmptyString } = require('../utils/validators');
const { sendVerificationEmail } = require('../utils/mailer');

const router = express.Router();

const countUsersStmt = db.prepare('SELECT COUNT(*) AS n FROM users');
const findByEmailStmt = db.prepare('SELECT * FROM users WHERE email = ?');
const insertUserStmt = db.prepare(
  `INSERT INTO users (name, email, password_hash, role, daily_goal, email_verified) VALUES (?, ?, ?, ?, ?, ?)`
);
const findByIdStmt = db.prepare('SELECT id, name, email, role, daily_goal FROM users WHERE id = ?');
const setVerifyTokenStmt = db.prepare(
  `UPDATE users SET verify_token_hash = ?, verify_token_expires = datetime('now', '+24 hours') WHERE id = ?`
);
const findByVerifyTokenStmt = db.prepare(
  `SELECT * FROM users WHERE verify_token_hash = ? AND verify_token_expires > datetime('now')`
);
// Deliberately doesn't clear the token on success (see the comment in the
// /verify route below) — re-visiting the same link before it expires is
// harmless, since this only ever flips email_verified on, never signs
// anyone in.
const markVerifiedStmt = db.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`);

// Generates a random token, stores only its hash (so a leaked database
// doesn't hand out working verification links), and returns the raw token
// to embed in the email — the only place it exists in plaintext.
function issueVerificationToken(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
  setVerifyTokenStmt.run(hash, userId);
  return rawToken;
}

async function issueAndSendVerification(user) {
  const rawToken = issueVerificationToken(user.id);
  try {
    await sendVerificationEmail(user, rawToken);
  } catch (e) {
    console.error('Failed to send verification email:', e.message);
  }
}

function setSessionCookie(res, userId) {
  const token = jwt.sign({ sub: userId }, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    maxAge: config.cookieMaxAgeMs,
    path: '/',
  });
}

router.post('/register', authLimiter, async (req, res) => {
  const { name, email, password, dailyGoal } = req.body || {};

  if (!isNonEmptyString(name, 100)) return res.status(400).json({ error: 'Please enter your name.' });
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  const existing = findByEmailStmt.get(email.toLowerCase());
  if (existing) return res.status(409).json({ error: 'An account with that email already exists.' });

  const goal = Number.isInteger(dailyGoal) && dailyGoal > 0 && dailyGoal <= 100000 ? dailyGoal : 15;
  const isFirstUser = countUsersStmt.get().n === 0;
  const role = isFirstUser ? 'admin' : 'user';
  const hash = bcrypt.hashSync(password, 12);
  const preVerified = config.mailConfigured ? 0 : 1;

  const info = insertUserStmt.run(name.trim(), email.toLowerCase().trim(), hash, role, goal, preVerified);
  const user = findByIdStmt.get(info.lastInsertRowid);

  if (!config.mailConfigured) {
    // No SMTP set up — behave like before, sign the user straight in.
    setSessionCookie(res, user.id);
    return res.status(201).json({ user });
  }

  await issueAndSendVerification(user);
  res.status(201).json({ needsVerification: true, email: user.email });
});

router.post('/resend-verification', authLimiter, async (req, res) => {
  const { email } = req.body || {};
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });

  // Same response whether the account exists, is already verified, or
  // email sending fails — this endpoint must not leak which emails have
  // accounts.
  const generic = { ok: true, message: "If that account exists and isn't verified yet, we've sent a new link." };

  const row = findByEmailStmt.get(email.toLowerCase().trim());
  if (row && !row.email_verified && config.mailConfigured) {
    await issueAndSendVerification(row);
  }
  res.json(generic);
});

router.get('/verify', (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!token) return res.redirect('/?verify_error=1');

  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const row = findByVerifyTokenStmt.get(hash);
  if (!row) return res.redirect('/?verify_error=1');

  markVerifiedStmt.run(row.id);
  // Deliberately does NOT log the user in here, and deliberately doesn't
  // invalidate the token on success — some mail providers' link-scanners
  // prefetch URLs in emails, which would otherwise silently burn a
  // one-time token before the real user ever clicks it. Re-verifying is
  // harmless; signing in from a bot's prefetch request would not be, so
  // that stays a separate, explicit step the token can't trigger.
  res.redirect('/?verified=1');
});

router.post('/login', authLimiter, (req, res) => {
  const { email, password } = req.body || {};
  if (!isValidEmail(email) || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'Enter your email and password.' });
  }

  const row = findByEmailStmt.get(email.toLowerCase().trim());
  // Deliberately vague on which part was wrong — don't help an attacker
  // enumerate which emails have accounts.
  const invalid = () => res.status(401).json({ error: 'Incorrect email or password.' });
  if (!row) return invalid();

  const ok = bcrypt.compareSync(password, row.password_hash);
  if (!ok) return invalid();

  if (row.disabled) {
    return res.status(403).json({ error: 'Your account has been suspended. Contact an admin for help.' });
  }

  if (!row.email_verified) {
    return res.status(403).json({ error: 'Please verify your email before signing in.', needsVerification: true });
  }

  setSessionCookie(res, row.id);
  res.json({ user: findByIdStmt.get(row.id) });
});

router.post('/logout', (req, res) => {
  res.clearCookie(config.cookieName, { path: '/' });
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

router.put('/profile', requireAuth, (req, res) => {
  const { name, dailyGoal } = req.body || {};
  const current = findByIdStmt.get(req.user.id);
  const newName = isNonEmptyString(name, 100) ? name.trim() : current.name;
  const newGoal = Number.isInteger(dailyGoal) && dailyGoal > 0 && dailyGoal <= 100000 ? dailyGoal : current.daily_goal;
  db.prepare('UPDATE users SET name = ?, daily_goal = ? WHERE id = ?').run(newName, newGoal, req.user.id);
  res.json({ user: findByIdStmt.get(req.user.id) });
});

router.put('/password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(currentPassword || '', row.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  const hash = bcrypt.hashSync(newPassword, 12);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.user.id);
  res.json({ ok: true });
});

module.exports = router;
