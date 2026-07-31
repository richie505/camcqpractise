// public/js/app.js
const BANK_PAGE_SIZE = 40;
const QUESTION_TYPES = ['Direct', 'Assertion-Reason', 'Matching', 'Chronology', 'Multi-Statement'];
const ROOT_CAUSE_TAGS = [
  'Type A: Knowledge Gap',
  'Type B: Revision Void',
  'Type C: Logic Fail',
  'Type D: Trick Failure',
  'Type E: Silly Mistake',
];

let currentUser = null;
let questions = []; // full list visible to the user, as returned by GET /api/questions
let session = null; // { queue: [ids], idx }
let lastRenderedStreak = null;

// ---------- tiny helpers ----------

function escapeHtml(s) {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg, isError) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.toggle('err', !!isError);
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2200);
}
function difficultyTagClass(diff) {
  if (diff === 'Easy') return 'diff-easy';
  if (diff === 'Hard') return 'diff-hard';
  return 'diff-medium';
}

// ---------- lenient JSON parsing for pasted/uploaded bulk-import batches ----------
//
// LLM-generated and hand-typed batches routinely contain a handful of
// near-JSON mistakes — a quoted phrase inside a question ("Mound of the
// Dead.") whose inner quotes weren't escaped, a trailing comma left over
// from reordering an array, a raw line break pasted straight from a doc
// instead of \n, or curly "smart" quotes from a word processor standing in
// for the real delimiters. Rather than making the user hunt for a stray
// character by column number, try a plain parse first and only fall back to
// a single string-aware repair pass — which tracks whether it's inside a
// JSON string so it never mangles legitimate content — when that fails.

function repairAndParseJSON(raw) {
  let text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;

  try {
    return { data: JSON.parse(text), fixes: [], error: null, finalText: text };
  } catch (e) {
    // fall through to the repair pass below
  }

  // Smart quotes are only a problem when they stand in for a JSON delimiter
  // (usually the whole file got auto-"curly-fied" by a word processor).
  // Swapping them for straight quotes everywhere is safe here because this
  // branch only runs after a plain parse already failed, and the result is
  // re-validated by JSON.parse below plus a preview the user reviews before
  // confirming import.
  let smartQuoteFixCount = 0;
  text = text.replace(/[“”]/g, () => { smartQuoteFixCount++; return '"'; });
  text = text.replace(/[‘’]/g, "'");

  let quoteFixCount = 0;
  let commaFixCount = 0;
  let controlCharFixCount = 0;
  let out = '';
  let inString = false;
  let escapeNext = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (!inString) {
      if (ch === '"') { inString = true; escapeNext = false; out += ch; continue; }
      if (ch === ',') {
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text[j] === '}' || text[j] === ']') { commaFixCount++; continue; } // drop trailing comma
      }
      out += ch;
      continue;
    }

    // inString
    if (escapeNext) { out += ch; escapeNext = false; continue; }
    if (ch === '\\') { out += ch; escapeNext = true; continue; }
    if (ch === '"') {
      // Decide whether this is the real closing quote or an unescaped quote
      // embedded in the text (e.g. quoting a phrase): a real closing quote
      // is followed (after whitespace) by a structural character.
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      const nextCh = text[j];
      if (nextCh === undefined || ',:]}'.includes(nextCh)) {
        out += ch;
        inString = false;
      } else {
        out += '\\"';
        quoteFixCount++;
      }
      continue;
    }
    if (ch === '\n') { out += '\\n'; controlCharFixCount++; continue; }
    if (ch === '\r') { controlCharFixCount++; continue; } // paired with the \n above
    if (ch === '\t') { out += '\\t'; controlCharFixCount++; continue; }
    out += ch;
  }

  const fixes = [];
  if (smartQuoteFixCount) fixes.push(`${smartQuoteFixCount} curly "smart" quote${smartQuoteFixCount > 1 ? 's' : ''}`);
  if (quoteFixCount) fixes.push(`${quoteFixCount} unescaped quote${quoteFixCount > 1 ? 's' : ''} inside text`);
  if (commaFixCount) fixes.push(`${commaFixCount} trailing comma${commaFixCount > 1 ? 's' : ''}`);
  if (controlCharFixCount) fixes.push(`${controlCharFixCount} raw line break/tab${controlCharFixCount > 1 ? 's' : ''} inside text`);

  try {
    return { data: JSON.parse(out), fixes, error: null, finalText: out };
  } catch (e) {
    return { data: null, fixes, error: e, finalText: out };
  }
}

// Turns a "... at position N" JSON.parse error into a line/column plus a
// short snippet with a caret, so the user can find the exact spot instead
// of counting characters by hand.
function locateJsonErrorContext(text, message) {
  const m = /position (\d+)/.exec(message);
  if (!m) return null;
  const pos = parseInt(m[1], 10);
  const before = text.slice(0, pos);
  const line = before.split('\n').length;
  const lastNL = before.lastIndexOf('\n');
  const col = pos - lastNL;
  const start = Math.max(0, pos - 40);
  const end = Math.min(text.length, pos + 40);
  return { line, col, snippet: text.slice(start, end), caretPos: pos - start };
}

// ---------- API wrapper ----------

async function api(path, { method = 'GET', body } = {}) {
  const opts = {
    method,
    credentials: 'include',
    headers: { 'X-App-Request': '1' },
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch('/api' + path, opts);
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    if (data && data.needsVerification) err.needsVerification = true;
    throw err;
  }
  return data;
}

// ---------- boot ----------

(async function init() {
  const params = new URLSearchParams(location.search);
  const verified = params.has('verified');
  const verifyError = params.has('verify_error');
  if (verified || verifyError) {
    history.replaceState(null, '', location.pathname);
  }

  try {
    const { user } = await api('/auth/me');
    currentUser = user;
    await enterApp();
  } catch (e) {
    showAuthScreen();
    if (verified) toast('Email confirmed — sign in to continue.');
    if (verifyError) toast('That confirmation link is invalid or has expired. Request a new one below.', true);
  }
})();

function showAuthScreen() {
  document.getElementById('app-header').classList.add('hidden');
  document.getElementById('bottom-tabs').classList.remove('authed');
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  document.getElementById('panel-auth').classList.add('active');
  showAuthTabs();
}

function showAuthTabs() {
  document.getElementById('verify-pending').classList.add('hidden');
  document.getElementById('auth-tabs-wrap').classList.remove('hidden');
}

function showVerifyPending(email) {
  document.getElementById('auth-tabs-wrap').classList.add('hidden');
  const pending = document.getElementById('verify-pending');
  pending.classList.remove('hidden');
  pending.dataset.email = email || '';
  document.getElementById('verify-pending-text').textContent = email
    ? `We've sent a confirmation link to ${email}. Click it to activate your account.`
    : "We've sent a confirmation link to your email. Click it to activate your account.";
}

async function enterApp() {
  document.getElementById('app-header').classList.remove('hidden');
  const isAdmin = currentUser.role === 'admin';
  document.getElementById('nav-admin-top').classList.toggle('hidden', !isAdmin);
  document.getElementById('nav-admin-bottom').classList.toggle('hidden', !isAdmin);
  document.getElementById('bottom-tabs').classList.add('authed');
  updateWhoAmI();
  buildOptInputs('opt-inputs', 'correct-opt');
  buildOptInputs('adm-opt-inputs', 'adm-correct-opt');
  await loadQuestions();
  await refreshDashboard();
  gotoPanel('practice');
}

function updateWhoAmI() {
  document.getElementById('whoami').innerHTML =
    `Hi, ${escapeHtml(currentUser.name)} <span class="streak-badge" id="streak-badge">🔥 – day streak</span>`;
}

// ---------- auth screen wiring ----------

document.getElementById('tab-login').addEventListener('click', () => switchAuthTab('login'));
document.getElementById('tab-register').addEventListener('click', () => switchAuthTab('register'));
function switchAuthTab(which) {
  document.getElementById('tab-login').classList.toggle('active', which === 'login');
  document.getElementById('tab-register').classList.toggle('active', which === 'register');
  document.getElementById('form-login').classList.toggle('active', which === 'login');
  document.getElementById('form-register').classList.toggle('active', which === 'register');
  document.getElementById('auth-error').innerHTML = '';
}

document.getElementById('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  try {
    const { user } = await api('/auth/login', { method: 'POST', body: { email, password } });
    currentUser = user;
    document.getElementById('auth-error').innerHTML = '';
    await enterApp();
  } catch (err) {
    if (err.status === 403 && err.needsVerification) {
      document.getElementById('auth-error').innerHTML = '';
      showVerifyPending(email);
      return;
    }
    document.getElementById('auth-error').innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  }
});

document.getElementById('form-register').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('reg-name').value.trim();
  const email = document.getElementById('reg-email').value.trim();
  const password = document.getElementById('reg-password').value;
  const dailyGoal = parseInt(document.getElementById('reg-goal').value, 10) || 15;
  try {
    const result = await api('/auth/register', { method: 'POST', body: { name, email, password, dailyGoal } });
    document.getElementById('auth-error').innerHTML = '';
    if (result.needsVerification) {
      showVerifyPending(result.email);
      return;
    }
    currentUser = result.user;
    await enterApp();
  } catch (err) {
    document.getElementById('auth-error').innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  }
});

document.getElementById('resend-verify-btn').addEventListener('click', async () => {
  const email = document.getElementById('verify-pending').dataset.email || document.getElementById('login-email').value.trim();
  if (!email) { toast('Enter your email on the sign-in tab first', true); return; }
  try {
    const { message } = await api('/auth/resend-verification', { method: 'POST', body: { email } });
    toast(message || 'If that account exists, a new link is on its way.');
  } catch (err) { toast(err.message, true); }
});
document.getElementById('verify-pending-back-btn').addEventListener('click', () => {
  showAuthTabs();
  switchAuthTab('login');
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  try { await api('/auth/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
  currentUser = null;
  questions = [];
  session = null;
  document.getElementById('login-password').value = '';
  showAuthScreen();
});

// ---------- nav ----------

document.querySelectorAll('nav button[data-panel]').forEach((btn) => {
  btn.addEventListener('click', () => gotoPanel(btn.dataset.panel));
});
function gotoPanel(name) {
  document.querySelectorAll('nav button[data-panel]').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  document.getElementById('panel-' + name).classList.add('active');
  if (name === 'dashboard') refreshDashboard();
  if (name === 'practice') refreshFilters();
  if (name === 'myquestions') mineManager.render();
  if (name === 'admin' && currentUser?.role === 'admin') { sharedManager.render(); loadAnalytics(); loadStats(); loadUsers(); }
}

// ---------- load questions ----------

async function loadQuestions() {
  const { questions: qs } = await api('/questions');
  questions = qs;
  refreshFilters();
}

// ---------- practice ----------

function refreshFilters() {
  const subjSel = document.getElementById('f-subject');
  const currentSubj = subjSel.value;
  const subjects = [...new Set(questions.map((m) => m.subject))].sort();
  subjSel.innerHTML = '<option value="">All subjects</option>' + subjects.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  subjSel.value = currentSubj;
  updateTopicOptions();

  const monthSel = document.getElementById('f-month');
  const currentMonth = monthSel.value;
  const monthMap = new Map();
  questions.forEach((m) => { if (m.month) monthMap.set(m.monthSlug, m.month); });
  monthSel.innerHTML = '<option value="">All months</option>' + [...monthMap.entries()].map(([slug, label]) => `<option value="${escapeHtml(slug)}">${escapeHtml(label)}</option>`).join('');
  monthSel.value = currentMonth;

  const qtypeSel = document.getElementById('f-qtype');
  const currentQtype = qtypeSel.value;
  const qtypes = QUESTION_TYPES.filter((t) => questions.some((m) => (m.questionType || 'Direct') === t));
  qtypeSel.innerHTML = '<option value="">All types</option>' + qtypes.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  qtypeSel.value = currentQtype;
}
function updateTopicOptions() {
  const subj = document.getElementById('f-subject').value;
  const topicSel = document.getElementById('f-topic');
  const current = topicSel.value;
  const topics = [...new Set(questions.filter((m) => !subj || m.subject === subj).map((m) => m.topic))].sort();
  topicSel.innerHTML = '<option value="">All topics</option>' + topics.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  topicSel.value = current;
  updateSubtopicOptions();
}
function updateSubtopicOptions() {
  const subj = document.getElementById('f-subject').value;
  const topic = document.getElementById('f-topic').value;
  const subtopicSel = document.getElementById('f-subtopic');
  const current = subtopicSel.value;
  const subtopics = [...new Set(
    questions
      .filter((m) => (!subj || m.subject === subj) && (!topic || m.topic === topic) && m.subtopic)
      .map((m) => m.subtopic)
  )].sort();
  subtopicSel.innerHTML = '<option value="">All sub-topics</option>' + subtopics.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  subtopicSel.value = current;
}
document.getElementById('f-subject').addEventListener('change', updateTopicOptions);
document.getElementById('f-topic').addEventListener('change', updateSubtopicOptions);

document.getElementById('start-btn').addEventListener('click', () => {
  const subj = document.getElementById('f-subject').value;
  const topic = document.getElementById('f-topic').value;
  const subtopic = document.getElementById('f-subtopic').value;
  const monthSlugFilter = document.getElementById('f-month').value;
  const qtype = document.getElementById('f-qtype').value;
  const mode = document.getElementById('f-mode').value;
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

  let pool = questions.filter((m) =>
    (!subj || m.subject === subj) &&
    (!topic || m.topic === topic) &&
    (!subtopic || m.subtopic === subtopic) &&
    (!monthSlugFilter || m.monthSlug === monthSlugFilter) &&
    (!qtype || (m.questionType || 'Direct') === qtype)
  );
  if (mode === 'unattempted') pool = pool.filter((m) => m.progress.attempts === 0);
  if (mode === 'wrong') pool = pool.filter((m) => m.progress.lastCorrect === false);
  if (mode === 'review') pool = pool.filter((m) => m.progress.marked);
  if (mode === 'due') {
    pool = pool.filter((m) => m.progress.attempts === 0 || (m.progress.dueDate && m.progress.dueDate <= todayStr));
  }
  pool = pool.slice().sort(() => Math.random() - 0.5);

  if (pool.length === 0) { renderEmptySession(mode); return; }
  session = { queue: pool.map((m) => m.id), idx: 0 };
  renderQuestion();
});

function renderEmptySession(mode) {
  const msg = mode === 'due' ? "Nothing's due right now — nice work staying on top of it." : 'No questions match this filter yet.';
  document.getElementById('practice-area').innerHTML = `<div class="empty"><div class="big">📭</div><div>${msg}</div></div>`;
}

function renderQuestion() {
  const area = document.getElementById('practice-area');
  if (!session || session.idx >= session.queue.length) {
    area.innerHTML = `<div class="empty"><div class="big">✅</div><div>Session complete — ${session ? session.queue.length : 0} question(s) reviewed.</div>
      <button class="primary" id="restart-btn">Start another session</button></div>`;
    document.getElementById('restart-btn')?.addEventListener('click', () => document.getElementById('start-btn').click());
    return;
  }
  const m = questions.find((q) => q.id === session.queue[session.idx]);
  if (!m) { session.idx++; renderQuestion(); return; }
  const sessionPct = Math.round((session.idx / session.queue.length) * 100);

  area.innerHTML = `
    <div class="progress-strip">Question ${session.idx + 1} of ${session.queue.length}</div>
    <div class="session-bar-track"><div class="session-bar-fill" id="session-bar-fill"></div></div>
    <div class="question-card">
      <div class="qmeta">${escapeHtml(m.subject)} · ${escapeHtml(m.topic)}${m.subtopic ? ' · ' + escapeHtml(m.subtopic) : ''}${m.month ? ' · ' + escapeHtml(m.month) : ''}${m.source ? ' · ' + escapeHtml(m.source) : ''}${m.questionType && m.questionType !== 'Direct' ? ` · <span class="tag">${escapeHtml(m.questionType)}</span>` : ''}${m.isShared ? ' · <span class="tag shared">shared</span>' : ''}</div>
      <div class="qtext">${escapeHtml(m.question)}</div>
      <div id="opts-wrap"></div>
      <div class="explanation" id="expl-box"></div>
      <div class="srs-note" id="srs-note"></div>
      <div id="rootcause-wrap" class="hidden"></div>
      <div class="qfooter">
        <label class="review-toggle"><input type="checkbox" id="mark-review" ${m.progress.marked ? 'checked' : ''}> Mark for review</label>
        <button class="primary mt-0 hidden" id="next-btn">Next question →</button>
      </div>
    </div>
  `;
  document.getElementById('session-bar-fill').style.width = sessionPct + '%';

  const optsWrap = document.getElementById('opts-wrap');
  m.options.forEach((opt, i) => {
    const b = document.createElement('button');
    b.className = 'option';
    b.textContent = String.fromCharCode(65 + i) + '.  ' + opt;
    b.addEventListener('click', async () => {
      Array.from(optsWrap.children).forEach((el) => (el.disabled = true));
      try {
        const result = await api(`/questions/${m.id}/attempt`, { method: 'POST', body: { selectedIndex: i } });
        Array.from(optsWrap.children).forEach((el, idx2) => {
          if (idx2 === result.correctIndex) el.classList.add('correct');
          else if (idx2 === i) el.classList.add('wrong');
        });
        const explHtml = escapeHtml(result.explanation || 'No explanation added yet.');
        const trickHtml = m.hackedTrickUsed ? `<div class="trick-line">💡 <strong>Trick used:</strong> ${escapeHtml(m.hackedTrickUsed)}</div>` : '';
        document.getElementById('expl-box').innerHTML = explHtml + trickHtml;
        document.getElementById('expl-box').classList.add('show');
        document.getElementById('next-btn').classList.remove('hidden');
        document.getElementById('srs-note').textContent = `Next review suggested: ${result.dueDate}`;

        m.progress.attempts++;
        if (result.correct) m.progress.correct++; else m.progress.wrong++;
        m.progress.lastCorrect = result.correct;
        m.progress.dueDate = result.dueDate;

        if (!result.correct) {
          const wrap = document.getElementById('rootcause-wrap');
          wrap.classList.remove('hidden');
          wrap.innerHTML = `
            <label class="mt-14">Why did you miss this?</label>
            <select id="rootcause-select">
              <option value="">— Tag the reason —</option>
              ${ROOT_CAUSE_TAGS.map((t) => `<option value="${escapeHtml(t)}" ${m.progress.rootCauseTag === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
            </select>`;
          document.getElementById('rootcause-select').addEventListener('change', async (e) => {
            try {
              await api(`/questions/${m.id}/root-cause`, { method: 'PUT', body: { tag: e.target.value || null } });
              m.progress.rootCauseTag = e.target.value || null;
              toast('Tagged');
            } catch (err) { toast(err.message, true); }
          });
        }

        refreshDashboard(true);
      } catch (err) {
        toast(err.message, true);
        Array.from(optsWrap.children).forEach((el) => (el.disabled = false));
      }
    });
    optsWrap.appendChild(b);
  });

  document.getElementById('mark-review').addEventListener('change', async (e) => {
    try {
      await api(`/questions/${m.id}/mark`, { method: 'PUT', body: { marked: e.target.checked } });
      m.progress.marked = e.target.checked;
    } catch (err) { toast(err.message, true); }
  });
  document.getElementById('next-btn').addEventListener('click', () => { session.idx++; renderQuestion(); });
}

document.addEventListener('keydown', (e) => {
  if (!document.getElementById('panel-practice')?.classList.contains('active')) return;
  const optsWrap = document.getElementById('opts-wrap');
  if (!optsWrap || optsWrap.children.length === 0) return;
  const buttons = Array.from(optsWrap.children);
  const answered = buttons[0].disabled;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  if (!answered) {
    if (/^[1-4]$/.test(e.key)) { const idx = parseInt(e.key, 10) - 1; if (idx < buttons.length) buttons[idx].click(); return; }
    if (/^[a-dA-D]$/.test(e.key)) { const idx = e.key.toUpperCase().charCodeAt(0) - 65; if (idx < buttons.length) buttons[idx].click(); return; }
  } else if (e.key === 'Enter' || e.key.toLowerCase() === 'n') {
    document.getElementById('next-btn')?.click();
  }
});

// ---------- dashboard ----------

async function refreshDashboard(quiet) {
  let d;
  try { d = await api('/dashboard'); } catch (e) { if (!quiet) toast(e.message, true); return; }

  const streakBadge = document.getElementById('streak-badge');
  if (streakBadge) {
    const increased = lastRenderedStreak !== null && d.streak > lastRenderedStreak;
    lastRenderedStreak = d.streak;
    streakBadge.textContent = `🔥 ${d.streak} day streak`;
    streakBadge.classList.toggle('pulse', increased);
    if (increased) setTimeout(() => streakBadge.classList.remove('pulse'), 550);
  }

  if (quiet) return; // called after an attempt just to refresh the streak badge

  document.getElementById('stat-total').textContent = d.totalVisible;
  document.getElementById('stat-attempts').textContent = d.totalAttempts;
  document.getElementById('stat-accuracy').textContent = d.accuracyPct === null ? '–' : d.accuracyPct + '%';
  document.getElementById('stat-streak').textContent = d.streak;

  const pct = Math.min(100, Math.round((d.doneToday / d.dailyGoal) * 100));
  document.getElementById('goal-progress-text').textContent = `${d.doneToday} of ${d.dailyGoal} questions today`;
  document.getElementById('goal-bar-fill').style.width = pct + '%';
  document.getElementById('daily-goal-input').value = d.dailyGoal;
  const ring = document.getElementById('goal-ring');
  ring.style.setProperty('--pct', pct);
  ring.classList.toggle('complete', pct >= 100);
  document.getElementById('goal-ring-text').textContent = pct >= 100 ? '✓' : pct + '%';

  document.getElementById('due-count').textContent = d.dueCount;

  const barsWrap = document.getElementById('subject-bars');
  barsWrap.innerHTML = '';
  if (d.subjectBreakdown.length === 0) barsWrap.innerHTML = '<div class="help">Add or import questions to see subject-wise stats.</div>';
  d.subjectBreakdown.forEach((s) => {
    const row = document.createElement('div');
    row.className = 'bar-row';
    row.innerHTML = `<div class="lbl">${escapeHtml(s.subject)}</div><div class="bar-track"><div class="bar-fill"></div></div><div class="bar-pct">${s.accuracyPct === null ? '–' : s.accuracyPct + '%'}</div>`;
    row.querySelector('.bar-fill').style.width = (s.accuracyPct || 0) + '%';
    barsWrap.appendChild(row);
  });

  const qtypeWrap = document.getElementById('qtype-bars');
  qtypeWrap.innerHTML = '';
  if (d.questionTypeBreakdown.length === 0) qtypeWrap.innerHTML = '<div class="help">Practice some questions to see accuracy by question type.</div>';
  d.questionTypeBreakdown.forEach((s) => {
    const row = document.createElement('div');
    row.className = 'bar-row';
    row.innerHTML = `<div class="lbl">${escapeHtml(s.questionType)}</div><div class="bar-track"><div class="bar-fill"></div></div><div class="bar-pct">${s.accuracyPct === null ? '–' : s.accuracyPct + '%'}</div>`;
    row.querySelector('.bar-fill').style.width = (s.accuracyPct || 0) + '%';
    qtypeWrap.appendChild(row);
  });

  const rootCauseWrap = document.getElementById('rootcause-bars');
  rootCauseWrap.innerHTML = '';
  const rootCauseTotal = d.rootCauseBreakdown.reduce((sum, r) => sum + r.count, 0);
  if (rootCauseTotal === 0) {
    rootCauseWrap.innerHTML = '<div class="help">Tag a mistake\'s root cause right after you miss a question during practice.</div>';
  } else {
    d.rootCauseBreakdown.forEach((r) => {
      const pct = Math.round((r.count / rootCauseTotal) * 100);
      const row = document.createElement('div');
      row.className = 'bar-row';
      row.innerHTML = `<div class="lbl">${escapeHtml(r.tag)}</div><div class="bar-track"><div class="bar-fill"></div></div><div class="bar-pct">${r.count}</div>`;
      row.querySelector('.bar-fill').style.width = pct + '%';
      rootCauseWrap.appendChild(row);
    });
  }

  document.getElementById('review-count').textContent = d.reviewList.length;
  const listWrap = document.getElementById('review-list');
  listWrap.innerHTML = '';
  if (d.reviewList.length === 0) listWrap.innerHTML = '<div class="help">Nothing marked for review yet — mark tricky questions while practicing.</div>';
  d.reviewList.forEach((r) => {
    const div = document.createElement('div');
    div.className = 'review-item';
    div.innerHTML = `<span class="qcode">${escapeHtml(r.subject)}</span> — ${escapeHtml(r.question)}`;
    listWrap.appendChild(div);
  });

  document.getElementById('acct-name').value = currentUser.name;
  document.getElementById('acct-goal').value = currentUser.daily_goal;
}

document.getElementById('daily-goal-input').addEventListener('change', async (e) => {
  const val = parseInt(e.target.value, 10) || 15;
  try {
    const { user } = await api('/auth/profile', { method: 'PUT', body: { dailyGoal: val } });
    currentUser = user;
    refreshDashboard();
  } catch (err) { toast(err.message, true); }
});

document.getElementById('acct-save-btn').addEventListener('click', async () => {
  const name = document.getElementById('acct-name').value.trim();
  const dailyGoal = parseInt(document.getElementById('acct-goal').value, 10) || 15;
  try {
    const { user } = await api('/auth/profile', { method: 'PUT', body: { name, dailyGoal } });
    currentUser = user;
    updateWhoAmI();
    toast('Account updated');
  } catch (err) { toast(err.message, true); }
});

document.getElementById('acct-pw-btn').addEventListener('click', async () => {
  const currentPassword = document.getElementById('acct-current-pw').value;
  const newPassword = document.getElementById('acct-new-pw').value;
  try {
    await api('/auth/password', { method: 'PUT', body: { currentPassword, newPassword } });
    document.getElementById('acct-current-pw').value = '';
    document.getElementById('acct-new-pw').value = '';
    toast('Password updated');
  } catch (err) { toast(err.message, true); }
});

// ---------- reusable option-input builder (used by add-single forms) ----------

function buildOptInputs(containerId, radioName, prefill) {
  const wrap = document.getElementById(containerId);
  wrap.innerHTML = '';
  const count = prefill && prefill.options ? Math.max(prefill.options.length, 2) : 4;
  for (let i = 0; i < count; i++) {
    const row = document.createElement('div');
    row.className = 'opt-row';
    const val = prefill && prefill.options ? prefill.options[i] || '' : '';
    const checked = prefill ? prefill.correctIndex === i : i === 0;
    row.innerHTML = `<input type="radio" name="${radioName}" value="${i}" ${checked ? 'checked' : ''}>
      <input type="text" class="opt-text" placeholder="Option ${String.fromCharCode(65 + i)}" value="${escapeHtml(val)}">`;
    wrap.appendChild(row);
  }
}
function collectOptInputs(containerId, radioName) {
  const wrap = document.getElementById(containerId);
  const options = Array.from(wrap.querySelectorAll('.opt-text')).map((i) => i.value.trim());
  const checked = wrap.querySelector(`input[name=${radioName}]:checked`);
  return { options, correctIndex: checked ? parseInt(checked.value, 10) : 0 };
}

// ---------- generic confirm-armed button ----------

function armConfirm(btn, action, confirmText) {
  let armed = false, timer = null;
  btn.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      btn.dataset.originalText = btn.textContent;
      btn.textContent = confirmText || 'Click again to confirm';
      btn.classList.add('confirm-armed');
      timer = setTimeout(() => { armed = false; btn.textContent = btn.dataset.originalText; btn.classList.remove('confirm-armed'); }, 4000);
    } else {
      clearTimeout(timer);
      armed = false;
      btn.textContent = btn.dataset.originalText;
      btn.classList.remove('confirm-armed');
      await action();
    }
  });
}

// ---------- question bank manager factory (used for "mine" and "shared") ----------

function createQuestionManager(cfg) {
  let page = 0;
  const state = { pendingImport: null };

  function visibleRows() {
    return questions.filter(cfg.filterFn);
  }

  function render() {
    const rows = visibleRows();
    document.getElementById(cfg.countId).textContent = rows.length;
    const search = document.getElementById(cfg.searchId).value.toLowerCase();
    const tbody = document.getElementById(cfg.tableId);
    tbody.innerHTML = '';
    const filtered = rows.filter((m) => !search || m.question.toLowerCase().includes(search) || m.subject.toLowerCase().includes(search) || m.topic.toLowerCase().includes(search));
    const totalPages = Math.max(1, Math.ceil(filtered.length / BANK_PAGE_SIZE));
    if (page >= totalPages) page = totalPages - 1;
    if (page < 0) page = 0;
    const pageItems = filtered.slice(page * BANK_PAGE_SIZE, page * BANK_PAGE_SIZE + BANK_PAGE_SIZE);
    document.getElementById(cfg.pageInfoId).textContent = filtered.length
      ? `Showing ${page * BANK_PAGE_SIZE + 1}–${Math.min(filtered.length, page * BANK_PAGE_SIZE + BANK_PAGE_SIZE)} of ${filtered.length}`
      : 'No questions match';
    document.getElementById(cfg.prevBtnId).disabled = page === 0;
    document.getElementById(cfg.nextBtnId).disabled = page >= totalPages - 1;

    pageItems.forEach((m) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="q-text">${escapeHtml(m.question).slice(0, 80)}${m.question.length > 80 ? '…' : ''}${m.historyCount ? ` <span class="tag">v${m.historyCount + 1}</span>` : ''}</td>
        <td><span class="tag">${escapeHtml(m.subject)}</span><span class="tag">${escapeHtml(m.topic)}</span>${m.month ? `<span class="tag">${escapeHtml(m.month)}</span>` : ''}</td>
        <td><span class="tag ${difficultyTagClass(m.difficulty)}">${escapeHtml(m.difficulty || 'Medium')}</span>${m.questionType && m.questionType !== 'Direct' ? `<span class="tag">${escapeHtml(m.questionType)}</span>` : ''}</td>
        <td>${m.progress.attempts}</td>
        <td>
          <button class="icon-btn" data-edit="${m.id}" title="Edit">✎</button>
          ${m.historyCount ? `<button class="icon-btn" data-hist="${m.id}" title="History">🕘</button>` : ''}
          <button class="icon-btn danger" data-del="${m.id}" title="Delete">✕</button>
        </td>`;
      tbody.appendChild(tr);
    });

    tbody.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/questions/${btn.dataset.del}`, { method: 'DELETE' });
          questions = questions.filter((q) => q.id !== parseInt(btn.dataset.del, 10));
          render();
          toast('Deleted');
        } catch (err) { toast(err.message, true); }
      });
    });
    tbody.querySelectorAll('[data-edit]').forEach((btn) => btn.addEventListener('click', () => openEditRow(btn.dataset.edit)));
    tbody.querySelectorAll('[data-hist]').forEach((btn) => btn.addEventListener('click', () => toggleHistoryRow(btn.dataset.hist)));
  }

  async function openEditRow(id) {
    document.querySelectorAll('.edit-row').forEach((r) => r.remove());
    let full;
    try { ({ question: full } = await api(`/questions/${id}/full`)); } catch (err) { toast(err.message, true); return; }

    const tr = document.createElement('tr');
    tr.className = 'edit-row';
    const editOptsId = 'edit-opts-' + id;
    const editRadioName = 'edit-correct-' + id;
    tr.innerHTML = `<td colspan="5"><div class="edit-form">
      <label>Question</label>
      <textarea id="edit-question-${id}" rows="2">${escapeHtml(full.question)}</textarea>
      <label>Options — mark the correct one</label>
      <div id="${editOptsId}"></div>
      <label>Explanation</label>
      <textarea id="edit-explanation-${id}" rows="2">${escapeHtml(full.explanation)}</textarea>
      <div class="row">
        <div><label>Difficulty</label>
          <select id="edit-difficulty-${id}">
            <option value="Easy" ${full.difficulty === 'Easy' ? 'selected' : ''}>Easy</option>
            <option value="Medium" ${(!full.difficulty || full.difficulty === 'Medium') ? 'selected' : ''}>Medium</option>
            <option value="Hard" ${full.difficulty === 'Hard' ? 'selected' : ''}>Hard</option>
          </select>
        </div>
        <div><label>Month</label><input type="text" id="edit-month-${id}" value="${escapeHtml(full.month || '')}"></div>
      </div>
      <div class="row">
        <div><label>Question type</label>
          <select id="edit-qtype-${id}">
            ${QUESTION_TYPES.map((t) => `<option value="${t}" ${(full.questionType || 'Direct') === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
        </div>
        <div><label>Trick used (optional)</label><input type="text" id="edit-trick-${id}" value="${escapeHtml(full.hackedTrickUsed || '')}"></div>
      </div>
      <button class="primary small" id="edit-save-${id}">Save changes</button>
      <button class="ghost mt-16" id="edit-cancel-${id}">Cancel</button>
    </div></td>`;
    document.querySelector(`[data-edit="${id}"]`).closest('tr').after(tr);
    buildOptInputs(editOptsId, editRadioName, full);

    tr.querySelector(`#edit-cancel-${id}`).addEventListener('click', () => tr.remove());
    tr.querySelector(`#edit-save-${id}`).addEventListener('click', async () => {
      const { options, correctIndex } = collectOptInputs(editOptsId, editRadioName);
      if (options.some((o) => !o)) { toast('Options cannot be blank', true); return; }
      const body = {
        question: tr.querySelector(`#edit-question-${id}`).value.trim(),
        options, correctIndex,
        explanation: tr.querySelector(`#edit-explanation-${id}`).value.trim(),
        difficulty: tr.querySelector(`#edit-difficulty-${id}`).value,
        month: tr.querySelector(`#edit-month-${id}`).value.trim(),
        questionType: tr.querySelector(`#edit-qtype-${id}`).value,
        hackedTrickUsed: tr.querySelector(`#edit-trick-${id}`).value.trim(),
      };
      try {
        await api(`/questions/${id}`, { method: 'PUT', body });
        toast('Question updated');
        await loadQuestions();
        render();
      } catch (err) { toast(err.message, true); }
    });
  }

  async function toggleHistoryRow(id) {
    const existing = document.querySelector(`.history-row[data-for="${id}"]`);
    if (existing) { existing.remove(); return; }
    document.querySelectorAll('.history-row').forEach((r) => r.remove());
    let history;
    try { ({ history } = await api(`/questions/${id}/history`)); } catch (err) { toast(err.message, true); return; }
    const tr = document.createElement('tr');
    tr.className = 'history-row';
    tr.dataset.for = id;
    const versions = history.map((h, i) => `<div class="list-row"><strong>v${i + 1}</strong> (edited ${escapeHtml(h.editedOn)}): ${escapeHtml(h.question).slice(0, 100)}</div>`).join('');
    tr.innerHTML = `<td colspan="5">${versions || 'No prior versions'}</td>`;
    document.querySelector(`[data-hist="${id}"]`).closest('tr').after(tr);
  }

  // add single
  document.getElementById(cfg.addBtnId).addEventListener('click', async () => {
    const { options, correctIndex } = collectOptInputs(cfg.optContainerId, cfg.radioName);
    const body = {
      subject: document.getElementById(cfg.f('subject')).value.trim(),
      topic: document.getElementById(cfg.f('topic')).value.trim(),
      subtopic: document.getElementById(cfg.f('subtopic')).value.trim(),
      month: document.getElementById(cfg.f('month')).value.trim(),
      difficulty: document.getElementById(cfg.f('difficulty')).value,
      questionType: document.getElementById(cfg.f('question-type')).value,
      hackedTrickUsed: document.getElementById(cfg.f('trick')).value.trim(),
      question: document.getElementById(cfg.f('question')).value.trim(),
      explanation: document.getElementById(cfg.f('explanation')).value.trim(),
      source: document.getElementById(cfg.f('source')).value.trim(),
      options, correctIndex, shared: cfg.shared,
    };
    if (!body.question || options.some((o) => !o)) { toast('Fill in the question and all options', true); return; }
    try {
      await api('/questions', { method: 'POST', body });
      toast('Question added');
      document.getElementById(cfg.f('question')).value = '';
      document.getElementById(cfg.f('explanation')).value = '';
      document.getElementById(cfg.f('source')).value = '';
      document.getElementById(cfg.f('trick')).value = '';
      buildOptInputs(cfg.optContainerId, cfg.radioName);
      await loadQuestions();
      render();
    } catch (err) { toast(err.message, true); }
  });

  // bulk import — accepts a pasted array or a file, then imports in
  // chunks so a 50,000-question batch doesn't need one giant request.
  const IMPORT_CHUNK_SIZE = 2000;

  function showParsedPreview(arr, fixNote) {
    const previewBox = document.getElementById(cfg.bulkPreviewId);
    state.pendingImport = arr;
    const noteHtml = fixNote ? `<div class="preview-box mb-8">⚠ ${fixNote}</div>` : '';
    previewBox.innerHTML = `${noteHtml}<div class="preview-box">Parsed <strong>${arr.length}</strong> item(s)${arr.length > IMPORT_CHUNK_SIZE ? ` — will import in ${Math.ceil(arr.length / IMPORT_CHUNK_SIZE)} batches of up to ${IMPORT_CHUNK_SIZE}` : ''}. Click confirm to validate against your existing questions and import.
      <br><button class="primary small mt-14" id="${cfg.bulkConfirmId}">Confirm import</button></div>`;
    document.getElementById(cfg.bulkConfirmId).addEventListener('click', runImport);
  }

  function showParseError(msg) {
    document.getElementById(cfg.bulkPreviewId).innerHTML = `<div class="preview-box">${msg}</div>`;
  }

  function parseAndPreview(raw) {
    const previewBox = document.getElementById(cfg.bulkPreviewId);
    if (!raw) { previewBox.innerHTML = ''; state.pendingImport = null; return; }

    const { data, fixes, error, finalText } = repairAndParseJSON(raw);

    if (error) {
      const ctx = locateJsonErrorContext(finalText, error.message);
      let detail = escapeHtml(error.message);
      if (ctx) {
        const marker = ' '.repeat(ctx.caretPos) + '^';
        detail += `<pre class="code-snippet">${escapeHtml(ctx.snippet)}\n${marker}</pre>`;
      }
      showParseError(`Invalid JSON — couldn't parse the batch, even after auto-fixing common issues (unescaped quotes, trailing commas, curly quotes, raw line breaks). Check for a missing comma, an unmatched bracket, or single quotes used instead of double quotes near the marker below.<br>Detail: ${detail}`);
      return;
    }
    if (!Array.isArray(data)) { showParseError('The JSON needs to be an array (starting with <code>[</code>), not a single object.'); return; }

    let fixNote = null;
    if (fixes.length) {
      // Reflect the corrected text back into the input so the user can see
      // exactly what changed (and re-copy it) before confirming import.
      document.getElementById(cfg.bulkInputId).value = finalText;
      fixNote = `Auto-corrected ${fixes.join(', ')} before parsing — review the corrected text above before confirming.`;
    }
    showParsedPreview(data, fixNote);
  }

  async function runImport() {
    const previewBox = document.getElementById(cfg.bulkPreviewId);
    const skipDupes = document.getElementById(cfg.skipDupesId).checked;
    const items = state.pendingImport || [];
    const chunks = [];
    for (let i = 0; i < items.length; i += IMPORT_CHUNK_SIZE) chunks.push(items.slice(i, i + IMPORT_CHUNK_SIZE));

    const totals = { added: 0, dupeCount: 0, invalidCount: 0, invalid: [], dupes: [] };
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (chunks.length > 1) {
          previewBox.innerHTML = `<div class="preview-box">Importing batch ${i + 1} of ${chunks.length}… (${totals.added} imported so far)</div>`;
        }
        const result = await api('/questions/import', { method: 'POST', body: { items: chunks[i], shared: cfg.shared, skipDupes } });
        totals.added += result.added;
        totals.dupeCount += result.dupeCount;
        totals.invalidCount += result.invalidCount;
        totals.invalid.push(...result.invalid.map((e) => ({ ...e, index: e.index + i * IMPORT_CHUNK_SIZE })));
        totals.dupes.push(...result.dupes.map((d) => ({ ...d, index: d.index + i * IMPORT_CHUNK_SIZE })));
      }
      let html = `<div class="preview-box"><strong>${totals.added}</strong> imported, <strong>${totals.dupeCount}</strong> possible duplicate(s), <strong>${totals.invalidCount}</strong> invalid.`;
      const invalidShown = totals.invalid.slice(0, 20);
      const dupesShown = totals.dupes.slice(0, 20);
      if (invalidShown.length) html += `<div class="mt-8">${invalidShown.map((e) => `<div class="err-item">Row ${e.index + 1}: ${escapeHtml(e.reasons.join(', '))}</div>`).join('')}</div>`;
      if (dupesShown.length) html += `<div class="mt-8">${dupesShown.map((d) => `<div class="dup-item">Row ${d.index + 1} looks like a duplicate: "${escapeHtml(d.question.slice(0, 70))}${d.question.length > 70 ? '…' : ''}"</div>`).join('')}</div>`;
      html += '</div>';
      previewBox.innerHTML = html;
      document.getElementById(cfg.bulkInputId).value = '';
      document.getElementById(cfg.bulkFileId).value = '';
      state.pendingImport = null;
      await loadQuestions();
      render();
    } catch (err) {
      toast(err.message, true);
      previewBox.innerHTML += `<div class="preview-box">Import stopped after ${totals.added} question(s) — ${escapeHtml(err.message)}</div>`;
    }
  }

  document.getElementById(cfg.bulkValidateId).addEventListener('click', () => {
    const raw = document.getElementById(cfg.bulkInputId).value.trim();
    if (!raw) {
      // Nothing pasted — most likely they used the file upload instead.
      // Do NOT touch the preview box: if a file was already validated,
      // clicking this button used to silently wipe out its "Confirm
      // import" button with no way to get it back.
      if (!state.pendingImport) toast('Paste a JSON array above, or use the file upload instead.', true);
      return;
    }
    parseAndPreview(raw);
  });
  document.getElementById(cfg.bulkFileId).addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    const readOne = (file) => new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, text: String(reader.result || '').trim() });
      reader.onerror = () => resolve({ name: file.name, text: null });
      reader.readAsText(file);
    });

    // A single file keeps the exact existing behaviour (rich line/column
    // error display, auto-fixed text reflected back into the textarea).
    if (files.length === 1) {
      readOne(files[0]).then(({ text }) => {
        if (text === null) { showParseError("Couldn't read that file."); return; }
        parseAndPreview(text);
      });
      return;
    }

    // Multiple files: each must independently be a JSON array (auto-repair
    // still applies per file). Combine everything that parses into one
    // batch and report which files, if any, failed — one bad file
    // shouldn't block importing the rest.
    Promise.all(files.map(readOne)).then((results) => {
      const combined = [];
      const errors = [];
      let totalFixCount = 0;

      results.forEach(({ name, text }) => {
        if (text === null) { errors.push({ name, message: "Couldn't read the file." }); return; }
        if (!text) { errors.push({ name, message: 'Empty file.' }); return; }
        const { data, fixes, error } = repairAndParseJSON(text);
        if (error) { errors.push({ name, message: error.message }); return; }
        if (!Array.isArray(data)) { errors.push({ name, message: 'Must be a JSON array, not a single object.' }); return; }
        combined.push(...data);
        totalFixCount += fixes.length;
      });

      const okCount = files.length - errors.length;
      let note = `Loaded <strong>${okCount}</strong> of <strong>${files.length}</strong> file(s)${errors.length ? `, <strong>${errors.length}</strong> failed` : ''}.`;
      if (totalFixCount > 0) note += ` Auto-corrected ${totalFixCount} formatting issue(s) across the file(s).`;
      if (errors.length) note += errors.map((f) => `<br>${escapeHtml(f.name)}: ${escapeHtml(f.message)}`).join('');

      if (combined.length === 0) { showParseError(note); return; }
      showParsedPreview(combined, note);
    });
  });
  document.getElementById(cfg.bulkInputId).addEventListener('input', () => {
    const preview = document.getElementById(cfg.bulkPreviewId);
    if (state.pendingImport || preview.innerHTML) {
      state.pendingImport = null;
      preview.innerHTML = '<div class="preview-box">Batch changed — click Validate batch again.</div>';
    }
  });

  document.getElementById(cfg.searchId).addEventListener('input', () => { page = 0; render(); });
  document.getElementById(cfg.prevBtnId).addEventListener('click', () => { page--; render(); });
  document.getElementById(cfg.nextBtnId).addEventListener('click', () => { page++; render(); });

  // Clears a stale "N imported..." (or error) message left over in the
  // bulk-import preview box from a previous batch — called after actions
  // that make the old result text misleading, e.g. wiping the bank.
  function resetBulkPreview() {
    state.pendingImport = null;
    document.getElementById(cfg.bulkPreviewId).innerHTML = '';
  }

  return { render, resetBulkPreview };
}

const mineManager = createQuestionManager({
  filterFn: (q) => q.isMine,
  countId: 'mine-bank-count', searchId: 'mine-search', tableId: 'mine-bank-table',
  pageInfoId: 'mine-page-info', prevBtnId: 'mine-prev-btn', nextBtnId: 'mine-next-btn',
  addBtnId: 'add-single-btn', optContainerId: 'opt-inputs', radioName: 'correct-opt',
  bulkInputId: 'bulk-input', bulkFileId: 'bulk-file', bulkValidateId: 'bulk-validate-btn', bulkPreviewId: 'bulk-preview',
  bulkConfirmId: 'bulk-confirm-btn', skipDupesId: 'skip-dupes-check',
  shared: false,
  f: (name) => 'in-' + name,
});

const sharedManager = createQuestionManager({
  filterFn: (q) => q.isShared,
  countId: 'shared-bank-count', searchId: 'shared-search', tableId: 'shared-bank-table',
  pageInfoId: 'shared-page-info', prevBtnId: 'shared-prev-btn', nextBtnId: 'shared-next-btn',
  addBtnId: 'adm-add-single-btn', optContainerId: 'adm-opt-inputs', radioName: 'adm-correct-opt',
  bulkInputId: 'adm-bulk-input', bulkFileId: 'adm-bulk-file', bulkValidateId: 'adm-bulk-validate-btn', bulkPreviewId: 'adm-bulk-preview',
  bulkConfirmId: 'adm-bulk-confirm-btn', skipDupesId: 'adm-skip-dupes-check',
  shared: true,
  f: (name) => 'adm-in-' + name,
});

// ---------- reset / wipe / export buttons ----------

armConfirm(document.getElementById('reset-progress-btn'), async () => {
  try { await api('/progress/reset', { method: 'DELETE' }); await loadQuestions(); toast('Practice progress and dashboard reset'); refreshDashboard(); }
  catch (err) { toast(err.message, true); }
});
armConfirm(document.getElementById('reset-review-btn'), async () => {
  try { await api('/progress/reset-review', { method: 'DELETE' }); await loadQuestions(); toast('Review flags cleared'); refreshDashboard(); }
  catch (err) { toast(err.message, true); }
});
armConfirm(document.getElementById('wipe-mine-btn'), async () => {
  try {
    await api('/questions/mine', { method: 'DELETE' });
    await loadQuestions();
    mineManager.render();
    mineManager.resetBulkPreview();
    toast('Your questions were deleted');
  } catch (err) { toast(err.message, true); }
});
armConfirm(document.getElementById('wipe-shared-btn'), async () => {
  try {
    await api('/admin/shared-bank', { method: 'DELETE' });
    await loadQuestions();
    sharedManager.render();
    sharedManager.resetBulkPreview();
    toast('Shared bank deleted');
  } catch (err) { toast(err.message, true); }
});

function downloadJson(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
document.getElementById('export-mine-btn').addEventListener('click', async () => {
  try {
    const { questions: qs } = await api('/questions/export?scope=mine');
    if (qs.length === 0) { toast('Nothing to export yet'); return; }
    downloadJson(qs, `my-mcqs-${new Date().toISOString().slice(0, 10)}.json`);
    toast(`Exported ${qs.length} questions`);
  } catch (err) { toast(err.message, true); }
});
document.getElementById('export-shared-btn').addEventListener('click', async () => {
  try {
    const { questions: qs } = await api('/questions/export?scope=shared');
    if (qs.length === 0) { toast('Nothing to export yet'); return; }
    downloadJson(qs, `shared-mcqs-${new Date().toISOString().slice(0, 10)}.json`);
    toast(`Exported ${qs.length} questions`);
  } catch (err) { toast(err.message, true); }
});

// ---------- admin analytics + users ----------

async function loadAnalytics() {
  const tbody = document.getElementById('analytics-table');
  try {
    const { rows } = await api('/admin/analytics');
    tbody.innerHTML = '';
    if (rows.length === 0) { tbody.innerHTML = '<tr><td colspan="3" class="help">Not enough attempts yet across users to show this.</td></tr>'; return; }
    rows.forEach((r) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td class="q-text">${escapeHtml(r.question)}</td><td>${r.attempts}</td><td>${r.wrongRatePct}%</td>`;
      tbody.appendChild(tr);
    });
  } catch (err) { toast(err.message, true); }
}
async function loadStats() {
  try {
    const s = await api('/admin/stats');
    document.getElementById('stat-total-users').textContent = s.totalUsers;
    document.getElementById('stat-total-admins').textContent = s.totalAdmins;
    document.getElementById('stat-suspended-users').textContent = s.suspendedUsers;
    document.getElementById('stat-total-questions').textContent = s.totalQuestions;
    document.getElementById('stat-active-today').textContent = s.activeToday;
    document.getElementById('stat-active-week').textContent = s.activeThisWeek;
    document.getElementById('stat-total-attempts').textContent = s.totalAttempts;
    document.getElementById('stat-question-split').textContent = `${s.sharedQuestions} / ${s.privateQuestions}`;

    const wrap = document.getElementById('signup-bars');
    wrap.innerHTML = '';
    const max = Math.max(1, ...s.signupTrend.map((d) => d.count));
    s.signupTrend.forEach((d) => {
      const row = document.createElement('div');
      row.className = 'bar-row';
      row.innerHTML = `<div class="lbl">${escapeHtml(d.day.slice(5))}</div><div class="bar-track"><div class="bar-fill"></div></div><div class="bar-pct">${d.count}</div>`;
      row.querySelector('.bar-fill').style.width = Math.round((d.count / max) * 100) + '%';
      wrap.appendChild(row);
    });
  } catch (err) { toast(err.message, true); }
}

function userRowHtml(u) {
  const isSelf = u.id === currentUser.id;
  const statusTag = u.disabled
    ? `<span class="tag wrong">Suspended</span>`
    : `<span class="tag diff-easy">Active</span>`;
  const roleTag = `<span class="tag${u.role === 'admin' ? ' shared' : ''}">${u.role}</span>`;

  const actions = [`<button class="icon-btn" data-view-user="${u.id}" title="View activity & questions">👁</button>`];
  if (!isSelf) {
    actions.push(
      `<button class="ghost small" data-role-toggle="${u.id}" data-next-role="${u.role === 'admin' ? 'user' : 'admin'}">${u.role === 'admin' ? 'Remove admin' : 'Make admin'}</button>`
    );
    actions.push(
      `<button class="ghost small" data-suspend-toggle="${u.id}" data-next-disabled="${u.disabled ? '0' : '1'}">${u.disabled ? 'Reactivate' : 'Suspend'}</button>`
    );
    actions.push(
      `<button class="ghost small" data-delete-user="${u.id}" data-question-total="${u.privateQuestionCount + u.sharedQuestionCount}">Delete</button>`
    );
  }

  return `<tr data-user-row="${u.id}">
    <td>${escapeHtml(u.name)}</td>
    <td>${escapeHtml(u.email)}</td>
    <td>${roleTag}</td>
    <td>${statusTag}</td>
    <td>${u.privateQuestionCount} priv / ${u.sharedQuestionCount} shared</td>
    <td>${escapeHtml(u.lastActive || '—')}</td>
    <td>${escapeHtml((u.created_at || '').slice(0, 10))}</td>
    <td class="action-cell">${actions.join('')}</td>
  </tr>`;
}

async function loadUsers() {
  const tbody = document.getElementById('users-table');
  try {
    const { users } = await api('/admin/users');
    tbody.innerHTML = users.map(userRowHtml).join('');

    tbody.querySelectorAll('[data-view-user]').forEach((btn) =>
      btn.addEventListener('click', () => toggleUserDetailRow(btn.dataset.viewUser))
    );
    tbody.querySelectorAll('[data-role-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/admin/users/${btn.dataset.roleToggle}/role`, { method: 'PUT', body: { role: btn.dataset.nextRole } });
          toast('Role updated');
          await loadUsers();
        } catch (err) { toast(err.message, true); }
      });
    });
    tbody.querySelectorAll('[data-suspend-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const disabled = btn.dataset.nextDisabled === '1';
          await api(`/admin/users/${btn.dataset.suspendToggle}/disabled`, { method: 'PUT', body: { disabled } });
          toast(disabled ? 'User suspended' : 'User reactivated');
          await loadUsers();
        } catch (err) { toast(err.message, true); }
      });
    });
    tbody.querySelectorAll('[data-delete-user]').forEach((btn) => {
      const qTotal = btn.dataset.questionTotal;
      armConfirm(
        btn,
        async () => {
          try {
            await api(`/admin/users/${btn.dataset.deleteUser}`, { method: 'DELETE' });
            toast('User deleted');
            await loadUsers();
          } catch (err) { toast(err.message, true); }
        },
        qTotal > 0 ? `Confirm — also deletes ${qTotal} question(s)` : 'Click again to confirm'
      );
    });
  } catch (err) { toast(err.message, true); }
}

// Expandable per-user row: aggregate practice stats plus a moderation
// table of their private questions (edit reuses the same full-record +
// PUT/DELETE endpoints as the "mine"/"shared" bank managers — an admin
// is already authorized to touch any question, see canEdit() server-side).
async function toggleUserDetailRow(id) {
  const existing = document.querySelector(`.user-detail-row[data-for="${id}"]`);
  if (existing) { existing.remove(); return; }
  await renderUserDetailRow(id);
}

// Unconditionally (re)builds the detail row — used both by the toggle
// above and to refresh the moderation list in place after an edit.
async function renderUserDetailRow(id) {
  document.querySelectorAll('.user-detail-row').forEach((r) => r.remove());

  let detail;
  try { detail = await api(`/admin/users/${id}/detail`); } catch (err) { toast(err.message, true); return; }

  const tr = document.createElement('tr');
  tr.className = 'user-detail-row history-row';
  tr.dataset.for = id;
  const s = detail.stats;
  const qRows = detail.privateQuestions
    .map(
      (q) => `<tr data-mod-row="${q.id}">
        <td class="q-text">${escapeHtml(q.question)}${q.question.length >= 100 ? '…' : ''}</td>
        <td>${escapeHtml(q.subject)} / ${escapeHtml(q.topic)}</td>
        <td><span class="tag ${difficultyTagClass(q.difficulty)}">${q.difficulty}</span></td>
        <td><button class="icon-btn" data-mod-edit="${q.id}" title="Edit">✎</button><button class="icon-btn danger" data-mod-del="${q.id}" title="Delete">✕</button></td>
      </tr>`
    )
    .join('');

  tr.innerHTML = `<td colspan="8">
    <div class="detail-row">
      <strong>${escapeHtml(detail.user.name)}</strong> — ${s.totalAttempts} attempts, ${s.accuracyPct === null ? '–' : s.accuracyPct + '%'} accuracy, ${s.streak}-day streak, ${s.markedCount} marked for review
    </div>
    ${
      detail.privateQuestions.length
        ? `<div class="table-scroll"><table><thead><tr><th>Question</th><th>Subject / Topic</th><th>Difficulty</th><th></th></tr></thead><tbody id="mod-table-${id}">${qRows}</tbody></table></div>`
        : '<div class="help">This user has no private questions.</div>'
    }
  </td>`;
  document.querySelector(`[data-user-row="${id}"]`).after(tr);

  tr.querySelectorAll('[data-mod-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/questions/${btn.dataset.modDel}`, { method: 'DELETE' });
        toast('Question deleted');
        btn.closest('tr').remove();
      } catch (err) { toast(err.message, true); }
    });
  });
  tr.querySelectorAll('[data-mod-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openModerationEditRow(btn.dataset.modEdit, id));
  });
}

async function openModerationEditRow(qId, userId) {
  document.querySelectorAll('.mod-edit-row').forEach((r) => r.remove());
  let full;
  try { ({ question: full } = await api(`/questions/${qId}/full`)); } catch (err) { toast(err.message, true); return; }

  const tr = document.createElement('tr');
  tr.className = 'mod-edit-row';
  const optsId = 'mod-opts-' + qId;
  const radioName = 'mod-correct-' + qId;
  tr.innerHTML = `<td colspan="4"><div class="edit-form">
    <label>Question</label>
    <textarea id="mod-question-${qId}" rows="2">${escapeHtml(full.question)}</textarea>
    <label>Options — mark the correct one</label>
    <div id="${optsId}"></div>
    <label>Explanation</label>
    <textarea id="mod-explanation-${qId}" rows="2">${escapeHtml(full.explanation)}</textarea>
    <button class="primary small" id="mod-save-${qId}">Save changes</button>
    <button class="ghost mt-16" id="mod-cancel-${qId}">Cancel</button>
  </div></td>`;
  document.querySelector(`[data-mod-row="${qId}"]`).after(tr);
  buildOptInputs(optsId, radioName, full);

  document.getElementById(`mod-cancel-${qId}`).addEventListener('click', () => tr.remove());
  document.getElementById(`mod-save-${qId}`).addEventListener('click', async () => {
    const { options, correctIndex } = collectOptInputs(optsId, radioName);
    if (options.some((o) => !o)) { toast('Options cannot be blank', true); return; }
    const body = {
      question: document.getElementById(`mod-question-${qId}`).value.trim(),
      options, correctIndex,
      explanation: document.getElementById(`mod-explanation-${qId}`).value.trim(),
    };
    try {
      await api(`/questions/${qId}`, { method: 'PUT', body });
      toast('Question updated');
      await renderUserDetailRow(userId); // refresh the moderation list with the new text
    } catch (err) { toast(err.message, true); }
  });
}
