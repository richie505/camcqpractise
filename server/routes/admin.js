// server/routes/admin.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireAdmin);

// Aggregate wrong-answer rate across ALL users, anonymised — only for the
// shared bank, and only once a question has enough attempts to be
// meaningful. No per-user data is exposed here.
router.get('/analytics', (req, res) => {
  const rows = db
    .prepare(
      `SELECT q.id, q.question, a.attempts, a.wrong
       FROM agg_stats a JOIN questions q ON q.id = a.question_id
       WHERE q.is_shared = 1 AND a.attempts >= 3
       ORDER BY (CAST(a.wrong AS REAL) / a.attempts) DESC
       LIMIT 10`
    )
    .all();
  res.json({
    rows: rows.map((r) => ({
      question: r.question.slice(0, 120),
      attempts: r.attempts,
      wrongRatePct: Math.round((r.wrong / r.attempts) * 100),
    })),
  });
});

router.delete('/shared-bank', (req, res) => {
  db.prepare('DELETE FROM questions WHERE is_shared = 1').run();
  res.json({ ok: true });
});

router.get('/users', (req, res) => {
  const rows = db.prepare('SELECT id, name, email, role, created_at FROM users ORDER BY id ASC').all();
  res.json({ users: rows });
});

module.exports = router;
