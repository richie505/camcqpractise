// server/routes/dashboard.js
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { todayStr, addDays } = require('../utils/srs');

const router = express.Router();
router.use(requireAuth);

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

router.get('/', (req, res) => {
  const userId = req.user.id;
  const visibleQuestions = db
    .prepare('SELECT id, subject FROM questions WHERE is_shared = 1 OR owner_id = ?')
    .all(userId);
  const totalVisible = visibleQuestions.length;

  const progressRows = db.prepare('SELECT * FROM progress WHERE user_id = ?').all(userId);
  const progressByQ = new Map(progressRows.map((p) => [p.question_id, p]));

  let totalAttempts = 0;
  let totalCorrect = 0;
  progressRows.forEach((p) => {
    totalAttempts += p.attempts;
    totalCorrect += p.correct;
  });

  const today = todayStr();
  const doneToday = db.prepare('SELECT count FROM daily_log WHERE user_id = ? AND date = ?').get(userId, today);
  const goal = req.user.daily_goal || 15;

  let dueCount = 0;
  visibleQuestions.forEach((q) => {
    const p = progressByQ.get(q.id);
    if (!p || p.attempts === 0) dueCount++;
    else if (p.sr_due_date && p.sr_due_date <= today) dueCount++;
  });

  const bySubject = new Map();
  visibleQuestions.forEach((q) => {
    if (!bySubject.has(q.subject)) bySubject.set(q.subject, { attempts: 0, correct: 0 });
    const p = progressByQ.get(q.id);
    if (p) {
      const s = bySubject.get(q.subject);
      s.attempts += p.attempts;
      s.correct += p.correct;
    }
  });
  const subjectBreakdown = [...bySubject.entries()].map(([subject, s]) => ({
    subject,
    attempts: s.attempts,
    accuracyPct: s.attempts ? Math.round((s.correct / s.attempts) * 100) : null,
  }));

  const reviewRows = db
    .prepare(
      `SELECT q.id, q.subject, q.question FROM progress p
       JOIN questions q ON q.id = p.question_id
       WHERE p.user_id = ? AND p.marked = 1 AND (q.is_shared = 1 OR q.owner_id = ?)`
    )
    .all(userId, userId);

  res.json({
    totalVisible,
    totalAttempts,
    accuracyPct: totalAttempts ? Math.round((totalCorrect / totalAttempts) * 100) : null,
    streak: computeStreak(userId),
    dailyGoal: goal,
    doneToday: doneToday ? doneToday.count : 0,
    dueCount,
    subjectBreakdown,
    reviewList: reviewRows.map((r) => ({ id: r.id, subject: r.subject, question: r.question.slice(0, 120) })),
  });
});

module.exports = router;
