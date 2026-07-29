// server/routes/progress.js
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// Resets the CALLER's own practice history only. This never touches
// agg_stats (shared, cross-user analytics) or anyone else's progress.
router.delete('/reset', (req, res) => {
  const tx = db.transaction((userId) => {
    db.prepare('DELETE FROM progress WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM daily_log WHERE user_id = ?').run(userId);
  });
  tx(req.user.id);
  res.json({ ok: true });
});

router.delete('/reset-review', (req, res) => {
  db.prepare('UPDATE progress SET marked = 0 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

module.exports = router;
