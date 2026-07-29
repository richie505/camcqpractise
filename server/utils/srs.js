// server/utils/srs.js
// Server-side port of the original client-side date + spaced-repetition helpers.
// Dates are calendar-day strings (YYYY-MM-DD) in the server's local timezone.

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDays(dateStr, n) {
  const [y, m, day] = dateStr.split('-').map(Number);
  const d = new Date(y, m - 1, day);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function monthSlug(month) {
  const m = (month || '').trim();
  if (!m) return 'uncategorized';
  return m.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'uncategorized';
}

// Simplified SM-2. `sr` is {interval, ease, reps, dueDate} pulled from the
// progress row; returns the same shape with updated values.
function updateSR(sr, isCorrect) {
  const quality = isCorrect ? 5 : 2;
  const next = { ...sr };
  if (!isCorrect) {
    next.reps = 0;
    next.interval = 1;
    next.ease = Math.max(1.3, next.ease - 0.2);
  } else {
    next.reps = (next.reps || 0) + 1;
    if (next.reps === 1) next.interval = 1;
    else if (next.reps === 2) next.interval = 6;
    else next.interval = Math.round((next.interval || 1) * next.ease);
    next.ease = Math.max(1.3, next.ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)));
  }
  next.dueDate = addDays(todayStr(), next.interval);
  return next;
}

module.exports = { todayStr, addDays, monthSlug, updateSR };
