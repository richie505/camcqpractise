// server/routes/admin.js
const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { todayStr, addDays } = require('../utils/srs');

const router = express.Router();
router.use(requireAuth, requireAdmin);

// ---------- shared helpers ----------

function computeStreak(userId) {
  const rows = db.prepare('SELECT date FROM daily_log WHERE user_id = ?').all(userId);
  const daysWithActivity = new Set(rows.map((r) => r.date));
  let streak = 0;
  let d = todayStr();
  if (!daysWithActivity.has(d)) d = addDays(d, -1);
  while (daysWithActivity.has(d)) {
    streak++;
    d = addDays(d, -1);
  }
  return streak;
}

function countAdmins() {
  return db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
}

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

// ---------- site-wide stats ----------

router.get('/stats', (req, res) => {
  const totals = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM users) AS totalUsers,
        (SELECT COUNT(*) FROM users WHERE role = 'admin') AS totalAdmins,
        (SELECT COUNT(*) FROM users WHERE disabled = 1) AS suspendedUsers,
        (SELECT COUNT(*) FROM questions) AS totalQuestions,
        (SELECT COUNT(*) FROM questions WHERE is_shared = 1) AS sharedQuestions,
        (SELECT COUNT(*) FROM questions WHERE is_shared = 0) AS privateQuestions,
        (SELECT COALESCE(SUM(attempts), 0) FROM progress) AS totalAttempts`
    )
    .get();

  const today = todayStr();
  const activeToday = db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM daily_log WHERE date = ?').get(today).n;
  const activeThisWeek = db
    .prepare('SELECT COUNT(DISTINCT user_id) AS n FROM daily_log WHERE date >= ?')
    .get(addDays(today, -6)).n;

  // Signups per day for the last 14 days — a quick trend line without
  // needing a charting library.
  const since = addDays(today, -13);
  const signupRows = db
    .prepare(`SELECT date(created_at) AS day, COUNT(*) AS n FROM users WHERE date(created_at) >= ? GROUP BY day`)
    .all(since);
  const signupsByDay = new Map(signupRows.map((r) => [r.day, r.n]));
  const signupTrend = [];
  for (let i = 13; i >= 0; i--) {
    const day = addDays(today, -i);
    signupTrend.push({ day, count: signupsByDay.get(day) || 0 });
  }

  res.json({ ...totals, activeToday, activeThisWeek, signupTrend });
});

// ---------- users ----------

router.get('/users', (req, res) => {
  const rows = db
    .prepare(
      `SELECT
        u.id, u.name, u.email, u.role, u.disabled, u.created_at,
        (SELECT COUNT(*) FROM questions q WHERE q.owner_id = u.id AND q.is_shared = 0) AS privateQuestionCount,
        (SELECT COUNT(*) FROM questions q WHERE q.owner_id = u.id AND q.is_shared = 1) AS sharedQuestionCount,
        (SELECT COALESCE(SUM(p.attempts), 0) FROM progress p WHERE p.user_id = u.id) AS totalAttempts,
        (SELECT MAX(date) FROM daily_log dl WHERE dl.user_id = u.id) AS lastActive
      FROM users u
      ORDER BY u.id ASC`
    )
    .all();
  res.json({ users: rows });
});

// Per-user drill-down: aggregate practice stats plus their private
// questions, so an admin can moderate or support a specific account
// without needing raw database access.
router.get('/users/:id/detail', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const user = db
    .prepare('SELECT id, name, email, role, disabled, daily_goal, created_at FROM users WHERE id = ?')
    .get(id);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const progressRows = db.prepare('SELECT attempts, correct, wrong, marked FROM progress WHERE user_id = ?').all(id);
  let totalAttempts = 0, totalCorrect = 0, markedCount = 0;
  progressRows.forEach((p) => {
    totalAttempts += p.attempts;
    totalCorrect += p.correct;
    if (p.marked) markedCount++;
  });

  const privateQuestions = db
    .prepare(
      `SELECT id, subject, topic, difficulty, question, date_added
       FROM questions WHERE owner_id = ? AND is_shared = 0 ORDER BY id DESC LIMIT 500`
    )
    .all(id);

  res.json({
    user,
    stats: {
      totalAttempts,
      accuracyPct: totalAttempts ? Math.round((totalCorrect / totalAttempts) * 100) : null,
      markedCount,
      streak: computeStreak(id),
    },
    privateQuestions: privateQuestions.map((q) => ({
      id: q.id,
      subject: q.subject,
      topic: q.topic,
      difficulty: q.difficulty,
      question: q.question.slice(0, 100),
      dateAdded: q.date_added,
    })),
  });
});

router.put('/users/:id/role', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const role = req.body?.role;
  if (role !== 'admin' && role !== 'user') return res.status(400).json({ error: 'Role must be "admin" or "user".' });

  const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found.' });

  if (role === 'user' && target.role === 'admin') {
    if (id === req.user.id) {
      return res.status(400).json({ error: "You can't remove your own admin access — ask another admin to do it." });
    }
    if (countAdmins() <= 1) return res.status(400).json({ error: "Can't remove the last admin." });
  }

  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  res.json({ ok: true });
});

router.put('/users/:id/disabled', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (id === req.user.id) return res.status(400).json({ error: "You can't suspend your own account." });

  const target = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found.' });

  db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(req.body?.disabled ? 1 : 0, id);
  res.json({ ok: true });
});

router.delete('/users/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (id === req.user.id) return res.status(400).json({ error: "You can't delete your own account." });

  const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.role === 'admin' && countAdmins() <= 1) {
    return res.status(400).json({ error: "Can't delete the last admin." });
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
});

module.exports = router;
