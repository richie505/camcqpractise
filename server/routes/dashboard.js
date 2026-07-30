// server/routes/dashboard.js
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { todayStr, addDays } = require('../utils/srs');
const { ROOT_CAUSE_TAGS } = require('../utils/validators');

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
    .prepare('SELECT id, subject, question_type FROM questions WHERE is_shared = 1 OR owner_id = ?')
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

  // Accuracy per question_type — surfaces patterns like "consistently
  // failing Assertion-Reason" that a plain subject breakdown can't show.
  const byQuestionType = new Map();
  visibleQuestions.forEach((q) => {
    const type = q.question_type || 'Direct';
    if (!byQuestionType.has(type)) byQuestionType.set(type, { attempts: 0, correct: 0 });
    const p = progressByQ.get(q.id);
    if (p) {
      const t = byQuestionType.get(type);
      t.attempts += p.attempts;
      t.correct += p.correct;
    }
  });
  const questionTypeBreakdown = [...byQuestionType.entries()]
    .filter(([, t]) => t.attempts > 0)
    .map(([questionType, t]) => ({
      questionType,
      attempts: t.attempts,
      accuracyPct: t.attempts ? Math.round((t.correct / t.attempts) * 100) : null,
    }));

  // How many currently-tagged mistakes fall under each root-cause bucket,
  // restricted to questions this user can actually see.
  const rootCauseCounts = new Map(ROOT_CAUSE_TAGS.map((tag) => [tag, 0]));
  db.prepare(
    `SELECT p.root_cause_tag AS tag, COUNT(*) AS n
     FROM progress p
     JOIN questions q ON q.id = p.question_id
     WHERE p.user_id = ? AND p.root_cause_tag IS NOT NULL AND (q.is_shared = 1 OR q.owner_id = ?)
     GROUP BY p.root_cause_tag`
  )
    .all(userId, userId)
    .forEach((row) => rootCauseCounts.set(row.tag, row.n));
  const rootCauseBreakdown = [...rootCauseCounts.entries()].map(([tag, count]) => ({ tag, count }));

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
    questionTypeBreakdown,
    rootCauseBreakdown,
    reviewList: reviewRows.map((r) => ({ id: r.id, subject: r.subject, question: r.question.slice(0, 120) })),
  });
});

module.exports = router;
