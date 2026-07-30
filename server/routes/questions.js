// server/routes/questions.js
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { validateQuestionInput, isNonEmptyString, QUESTION_TYPES, ROOT_CAUSE_TAGS } = require('../utils/validators');
const { todayStr, monthSlug, updateSR } = require('../utils/srs');

const router = express.Router();
router.use(requireAuth);

// ---------- shared helpers ----------

// Shapes a row from listWithProgressStmt (questions LEFT JOIN progress,
// plus a history-count subquery) into the public API shape. Doing the join
// in SQL — instead of a separate progress + history-count query per
// question — is what keeps this endpoint fast once the bank has tens of
// thousands of rows.
function rowToPublic(row, userId) {
  return {
    id: row.id,
    isMine: row.owner_id === userId,
    isShared: !!row.is_shared,
    subject: row.subject,
    topic: row.topic,
    subtopic: row.subtopic,
    month: row.month,
    monthSlug: row.month_slug,
    difficulty: row.difficulty,
    questionType: row.question_type,
    hackedTrickUsed: row.hacked_trick_used || '',
    question: row.question,
    options: JSON.parse(row.options),
    source: row.source,
    dateAdded: row.date_added,
    historyCount: row.history_count || 0,
    progress: {
      attempts: row.p_attempts || 0,
      correct: row.p_correct || 0,
      wrong: row.p_wrong || 0,
      lastCorrect: row.p_last_correct === null || row.p_last_correct === undefined ? null : !!row.p_last_correct,
      marked: !!row.p_marked,
      dueDate: row.p_sr_due_date || null,
      rootCauseTag: row.p_root_cause_tag || null,
    },
  };
}

function canEdit(user, q) {
  return user.role === 'admin' || q.owner_id === user.id;
}

const getQuestionStmt = db.prepare('SELECT * FROM questions WHERE id = ?');
const getProgressStmt = db.prepare('SELECT * FROM progress WHERE user_id = ? AND question_id = ?');
const getHistoryCountStmt = db.prepare('SELECT COUNT(*) AS n FROM question_history WHERE question_id = ?');

const listWithProgressStmt = db.prepare(`
  SELECT
    q.id, q.owner_id, q.is_shared, q.subject, q.topic, q.subtopic, q.month, q.month_slug,
    q.difficulty, q.question_type, q.hacked_trick_used, q.question, q.options, q.source, q.date_added,
    p.attempts AS p_attempts, p.correct AS p_correct, p.wrong AS p_wrong,
    p.last_correct AS p_last_correct, p.marked AS p_marked, p.sr_due_date AS p_sr_due_date,
    p.root_cause_tag AS p_root_cause_tag,
    (SELECT COUNT(*) FROM question_history h WHERE h.question_id = q.id) AS history_count
  FROM questions q
  LEFT JOIN progress p ON p.question_id = q.id AND p.user_id = ?
  WHERE q.is_shared = 1 OR q.owner_id = ?
  ORDER BY q.id DESC
`);

// ---------- list ----------

router.get('/', (req, res) => {
  const rows = listWithProgressStmt.all(req.user.id, req.user.id);
  res.json({ questions: rows.map((row) => rowToPublic(row, req.user.id)) });
});

// Full record including the answer key — only for the owner or an admin,
// used to pre-fill the edit form (never sent to the practice screen).
router.get('/:id/full', (req, res) => {
  const q = getQuestionStmt.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  if (!canEdit(req.user, q)) return res.status(403).json({ error: 'Not yours to edit.' });
  res.json({
    question: {
      id: q.id,
      subject: q.subject,
      topic: q.topic,
      subtopic: q.subtopic,
      month: q.month,
      difficulty: q.difficulty,
      questionType: q.question_type,
      hackedTrickUsed: q.hacked_trick_used || '',
      question: q.question,
      options: JSON.parse(q.options),
      correctIndex: q.correct_index,
      explanation: q.explanation,
      source: q.source,
      isShared: !!q.is_shared,
    },
  });
});

router.get('/:id/history', (req, res) => {
  const q = getQuestionStmt.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  if (!canEdit(req.user, q)) return res.status(403).json({ error: 'Not yours to view.' });
  const rows = db
    .prepare('SELECT * FROM question_history WHERE question_id = ? ORDER BY id ASC')
    .all(req.params.id);
  res.json({
    history: rows.map((h) => ({
      question: h.question,
      options: JSON.parse(h.options || '[]'),
      correctIndex: h.correct_index,
      explanation: h.explanation,
      editedOn: h.edited_on,
    })),
  });
});

// ---------- export (backup) ----------

router.get('/export', (req, res) => {
  const scope = req.query.scope === 'shared' && req.user.role === 'admin' ? 'shared' : 'mine';
  const rows =
    scope === 'shared'
      ? db.prepare('SELECT * FROM questions WHERE is_shared = 1').all()
      : db.prepare('SELECT * FROM questions WHERE owner_id = ?').all(req.user.id);
  const clean = rows.map((q) => ({
    subject: q.subject,
    topic: q.topic,
    subtopic: q.subtopic,
    month: q.month,
    difficulty: q.difficulty,
    questionType: q.question_type,
    hackedTrickUsed: q.hacked_trick_used || '',
    question: q.question,
    options: JSON.parse(q.options),
    correctIndex: q.correct_index,
    explanation: q.explanation,
    source: q.source,
  }));
  res.json({ questions: clean });
});

// ---------- add single ----------

const insertQuestionStmt = db.prepare(`
  INSERT INTO questions
    (owner_id, is_shared, subject, topic, subtopic, month, month_slug, difficulty, question_type, hacked_trick_used, question, options, correct_index, explanation, source)
  VALUES (@owner_id, @is_shared, @subject, @topic, @subtopic, @month, @month_slug, @difficulty, @question_type, @hacked_trick_used, @question, @options, @correct_index, @explanation, @source)
`);

function pickQuestionType(v) {
  return QUESTION_TYPES.includes(v) ? v : 'Direct';
}
function pickHackedTrick(v) {
  return typeof v === 'string' ? v.trim().slice(0, 500) : '';
}

router.post('/', (req, res) => {
  const body = req.body || {};
  const reasons = validateQuestionInput(body);
  if (reasons.length) return res.status(400).json({ error: 'Invalid question: ' + reasons.join('; ') });

  const wantsShared = !!body.shared;
  if (wantsShared && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only an admin can add to the shared bank.' });
  }

  const info = insertQuestionStmt.run({
    owner_id: req.user.id,
    is_shared: wantsShared ? 1 : 0,
    subject: isNonEmptyString(body.subject, 200) ? body.subject.trim() : 'General',
    topic: isNonEmptyString(body.topic, 200) ? body.topic.trim() : 'Uncategorised',
    subtopic: typeof body.subtopic === 'string' ? body.subtopic.trim().slice(0, 200) : '',
    month: typeof body.month === 'string' ? body.month.trim().slice(0, 50) : '',
    month_slug: monthSlug(body.month),
    difficulty: body.difficulty || 'Medium',
    question_type: pickQuestionType(body.questionType),
    hacked_trick_used: pickHackedTrick(body.hackedTrickUsed),
    question: body.question.trim(),
    options: JSON.stringify(body.options.map((o) => o.trim())),
    correct_index: typeof body.correctIndex === 'string' ? parseInt(body.correctIndex, 10) : body.correctIndex,
    explanation: typeof body.explanation === 'string' ? body.explanation.trim().slice(0, 4000) : '',
    source: typeof body.source === 'string' ? body.source.trim().slice(0, 300) : '',
  });
  res.status(201).json({ id: info.lastInsertRowid });
});

// ---------- bulk import ----------

router.post('/import', (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!items) return res.status(400).json({ error: 'Expected { items: [...] }.' });
  if (items.length > 5000) return res.status(400).json({ error: 'Import is limited to 5000 questions per request — the app splits larger batches into several requests automatically.' });

  const wantsShared = !!req.body.shared;
  if (wantsShared && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only an admin can import into the shared bank.' });
  }
  const skipDupes = req.body.skipDupes !== false;

  const existing = new Set(
    db
      .prepare('SELECT question FROM questions WHERE is_shared = 1 OR owner_id = ?')
      .all(req.user.id)
      .map((r) => r.question.trim().toLowerCase().replace(/\s+/g, ' '))
  );
  const seenInBatch = new Set();

  const invalid = [];
  const dupes = [];
  const toInsert = [];

  items.forEach((item, i) => {
    const reasons = validateQuestionInput(item);
    if (reasons.length) {
      invalid.push({ index: i, reasons });
      return;
    }
    const norm = item.question.trim().toLowerCase().replace(/\s+/g, ' ');
    if (existing.has(norm) || seenInBatch.has(norm)) {
      dupes.push({ index: i, question: item.question });
      if (skipDupes) return;
    } else {
      seenInBatch.add(norm);
    }
    toInsert.push(item);
  });

  const insertMany = db.transaction((rowsToInsert) => {
    let added = 0;
    for (const item of rowsToInsert) {
      insertQuestionStmt.run({
        owner_id: req.user.id,
        is_shared: wantsShared ? 1 : 0,
        subject: isNonEmptyString(item.subject, 200) ? item.subject.trim() : 'General',
        topic: isNonEmptyString(item.topic, 200) ? item.topic.trim() : 'Uncategorised',
        subtopic: typeof item.subtopic === 'string' ? item.subtopic.trim().slice(0, 200) : '',
        month: typeof item.month === 'string' ? item.month.trim().slice(0, 50) : '',
        month_slug: monthSlug(item.month),
        difficulty: item.difficulty || 'Medium',
        question_type: pickQuestionType(item.questionType),
        hacked_trick_used: pickHackedTrick(item.hackedTrickUsed),
        question: item.question.trim(),
        options: JSON.stringify(item.options.map((o) => o.trim())),
        correct_index: typeof item.correctIndex === 'string' ? parseInt(item.correctIndex, 10) : item.correctIndex,
        explanation: typeof item.explanation === 'string' ? item.explanation.trim().slice(0, 4000) : '',
        source: typeof item.source === 'string' ? item.source.trim().slice(0, 300) : '',
      });
      added++;
    }
    return added;
  });

  const added = insertMany(toInsert);
  res.json({ added, invalidCount: invalid.length, dupeCount: dupes.length, invalid: invalid.slice(0, 20), dupes: dupes.slice(0, 20) });
});

// ---------- edit / delete ----------

router.put('/:id', (req, res) => {
  const q = getQuestionStmt.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  if (!canEdit(req.user, q)) return res.status(403).json({ error: 'Not yours to edit.' });

  const body = req.body || {};
  const reasons = validateQuestionInput({ ...body, options: body.options || JSON.parse(q.options) });
  if (reasons.length) return res.status(400).json({ error: 'Invalid question: ' + reasons.join('; ') });

  db.prepare(
    `INSERT INTO question_history (question_id, question, options, correct_index, explanation) VALUES (?, ?, ?, ?, ?)`
  ).run(q.id, q.question, q.options, q.correct_index, q.explanation);

  const newMonth = typeof body.month === 'string' ? body.month.trim().slice(0, 50) : q.month;
  db.prepare(
    `UPDATE questions SET question=?, options=?, correct_index=?, explanation=?, difficulty=?, question_type=?, hacked_trick_used=?, month=?, month_slug=? WHERE id=?`
  ).run(
    body.question.trim(),
    JSON.stringify(body.options.map((o) => o.trim())),
    typeof body.correctIndex === 'string' ? parseInt(body.correctIndex, 10) : body.correctIndex,
    typeof body.explanation === 'string' ? body.explanation.trim().slice(0, 4000) : q.explanation,
    body.difficulty || q.difficulty,
    body.questionType != null ? pickQuestionType(body.questionType) : q.question_type,
    body.hackedTrickUsed != null ? pickHackedTrick(body.hackedTrickUsed) : q.hacked_trick_used,
    newMonth,
    monthSlug(newMonth),
    q.id
  );
  res.json({ ok: true });
});

router.delete('/mine', (req, res) => {
  db.prepare('DELETE FROM questions WHERE owner_id = ? AND is_shared = 0').run(req.user.id);
  res.json({ ok: true });
});

router.delete('/:id', (req, res) => {
  const q = getQuestionStmt.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  if (!canEdit(req.user, q)) return res.status(403).json({ error: 'Not yours to delete.' });
  db.prepare('DELETE FROM questions WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- practice actions ----------

router.put('/:id/mark', (req, res) => {
  const q = getQuestionStmt.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  const marked = !!req.body?.marked;
  db.prepare(
    `INSERT INTO progress (user_id, question_id, marked) VALUES (?, ?, ?)
     ON CONFLICT(user_id, question_id) DO UPDATE SET marked = excluded.marked`
  ).run(req.user.id, q.id, marked ? 1 : 0);
  res.json({ ok: true });
});

// Lets a user diagnose *why* they missed a question (per the "3-Step
// Autopsy Protocol" workflow) — one current tag per (user, question),
// overwritten on re-tagging rather than kept as a full attempt history.
router.put('/:id/root-cause', (req, res) => {
  const q = getQuestionStmt.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  const tag = req.body?.tag;
  if (tag != null && !ROOT_CAUSE_TAGS.includes(tag)) {
    return res.status(400).json({ error: 'Invalid root-cause tag.' });
  }
  db.prepare(
    `INSERT INTO progress (user_id, question_id, root_cause_tag) VALUES (?, ?, ?)
     ON CONFLICT(user_id, question_id) DO UPDATE SET root_cause_tag = excluded.root_cause_tag`
  ).run(req.user.id, q.id, tag || null);
  res.json({ ok: true });
});

router.post('/:id/attempt', (req, res) => {
  const q = getQuestionStmt.get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Question not found.' });
  const options = JSON.parse(q.options);
  const selected = req.body?.selectedIndex;
  if (!Number.isInteger(selected) || selected < 0 || selected >= options.length) {
    return res.status(400).json({ error: 'Invalid option selected.' });
  }

  const isCorrect = selected === q.correct_index;
  const existing = getProgressStmt.get(req.user.id, q.id);
  const srBefore = existing
    ? { interval: existing.sr_interval, ease: existing.sr_ease, reps: existing.sr_reps, dueDate: existing.sr_due_date }
    : { interval: 0, ease: 2.5, reps: 0, dueDate: null };
  const srAfter = updateSR(srBefore, isCorrect);

  const attempts = (existing?.attempts || 0) + 1;
  const correct = (existing?.correct || 0) + (isCorrect ? 1 : 0);
  const wrong = (existing?.wrong || 0) + (isCorrect ? 0 : 1);

  db.prepare(
    `INSERT INTO progress (user_id, question_id, attempts, correct, wrong, last_correct, sr_interval, sr_ease, sr_reps, sr_due_date)
     VALUES (@user_id, @question_id, @attempts, @correct, @wrong, @last_correct, @sr_interval, @sr_ease, @sr_reps, @sr_due_date)
     ON CONFLICT(user_id, question_id) DO UPDATE SET
       attempts=excluded.attempts, correct=excluded.correct, wrong=excluded.wrong,
       last_correct=excluded.last_correct, sr_interval=excluded.sr_interval,
       sr_ease=excluded.sr_ease, sr_reps=excluded.sr_reps, sr_due_date=excluded.sr_due_date`
  ).run({
    user_id: req.user.id,
    question_id: q.id,
    attempts,
    correct,
    wrong,
    last_correct: isCorrect ? 1 : 0,
    sr_interval: srAfter.interval,
    sr_ease: srAfter.ease,
    sr_reps: srAfter.reps,
    sr_due_date: srAfter.dueDate,
  });

  db.prepare(
    `INSERT INTO agg_stats (question_id, attempts, wrong) VALUES (?, 1, ?)
     ON CONFLICT(question_id) DO UPDATE SET attempts = attempts + 1, wrong = wrong + excluded.wrong`
  ).run(q.id, isCorrect ? 0 : 1);

  const today = todayStr();
  db.prepare(
    `INSERT INTO daily_log (user_id, date, count) VALUES (?, ?, 1)
     ON CONFLICT(user_id, date) DO UPDATE SET count = count + 1`
  ).run(req.user.id, today);

  res.json({
    correct: isCorrect,
    correctIndex: q.correct_index,
    explanation: q.explanation,
    dueDate: srAfter.dueDate,
  });
});

module.exports = router;
