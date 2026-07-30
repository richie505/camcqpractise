# Current Affairs MCQ Practice — standalone app

This is a full rewrite of your prototype into a real, self-hosted web app:

- A proper database (SQLite — a single file, no separate server to install)
- User accounts with sign-up / sign-in (passwords are hashed, never stored in plain text)
- **Email confirmation on sign-up** — new accounts get a "confirm your account" email
  before they can sign in (optional — see section 5)
- Every user's practice history and account are private to them
- Each user can **import or add their own MCQs** and practice on just their own data
- The **first person to create an account automatically becomes the admin** and can also
  maintain a shared question bank that every signed-in user can practice from
- The same look, feel, and features as your prototype (streaks, daily goal, spaced
  repetition, marking questions for review, bulk JSON import, edit history, etc.)
- Mobile-friendly — works as a normal responsive site on a phone browser, with a
  bottom tab bar in place of the desktop nav
- Built to handle a **large question bank** (tens of thousands of MCQs) without slowing
  down — see section 6

Nothing here needs Claude or claude.ai to run — it's an ordinary Node.js web app you can
run on your own laptop, or put on a small always-on server so your audience can use it.

---

## 1. What you need installed once

- **Node.js** version 18 or newer (20 or 22 recommended). Download from
  https://nodejs.org — pick the "LTS" version and click through the installer.
  To check it worked, open a terminal (Command Prompt / Terminal app) and type:
  ```
  node --version
  ```
  You should see something like `v22.x.x`.

That's the only thing you need to install on your computer. Everything else the app
needs gets downloaded automatically in the next step.

## 2. Running it on your own computer (for trying it out)

1. Unzip the project folder somewhere, e.g. your Desktop.
2. Open a terminal **inside that folder**. (On Windows: open the folder in File
   Explorer, click the address bar, type `cmd`, press Enter. On Mac: right-click the
   folder → "New Terminal at Folder", or open Terminal and `cd` into it.)
3. Install the app's dependencies (only needed once):
   ```
   npm install
   ```
4. Create your settings file:
   ```
   cp .env.example .env
   ```
   (On Windows, if `cp` doesn't work, just duplicate `.env.example` in File Explorer
   and rename the copy to `.env`.)
5. Open `.env` in any text editor and set `JWT_SECRET` to a long random string. You can
   generate one by running:
   ```
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```
   and pasting the output after `JWT_SECRET=`.
6. Start the app:
   ```
   npm start
   ```
7. Open your browser to **http://localhost:3000**. Create your account — you'll
   automatically become the admin. Everyone else who signs up after you is a normal user.

To stop the app, go back to the terminal and press `Ctrl + C`.

Your data (accounts, questions, progress) is stored in `data/app.db`. As long as you
keep that file, your data is safe even if you stop and restart the app. Back it up the
same way you'd back up any file (copy it somewhere safe now and then).

## 3. Putting it online so your audience can use it

Running it on your own laptop only works while your laptop is on and connected. To make
it available to your UPSC/APPSC audience at all times, you need to run it on a small
server that's always on. The easiest options that don't require deep technical
knowledge:

- **Render.com** or **Railway.app** — both let you deploy a Node.js app by connecting
  a GitHub repository, with a free or very cheap tier. You set the same environment
  variables from `.env` (especially `JWT_SECRET`, and set `NODE_ENV=production`,
  `COOKIE_SECURE=true`, `TRUST_PROXY=1`) in their dashboard instead of a local file.
- A basic VPS (e.g. a small DigitalOcean/Hetzner box) if you want more control — install
  Node.js on it, copy the project over, and run it behind a reverse proxy like `nginx`
  or `caddy` for HTTPS.

One thing to know: **SQLite stores everything in a single file on disk.** That's simple
and reliable for a personal or small-audience app, but most free hosting platforms
"sleep" your app and can wipe its disk between deploys. If you outgrow that, ask
whoever helps you deploy it about switching to a small managed Postgres database — the
`server/db.js` file is the only place that would need changing.

## 4. How the accounts and data work

- **Sign up / sign in** — normal email + password. Passwords are hashed with bcrypt
  before they're ever stored; the app never sees or stores your plain password after
  that moment.
- **My Questions** (every user) — add single questions or bulk-import a JSON file of
  your own. These are private: only you can see or practice them, and only you can
  edit or delete them.
- **Admin** (only the first account, or anyone you promote — see below) — manages a
  **shared** question bank that every signed-in user can practice from, plus an
  anonymised "hardest questions" report and a list of registered users.
- **Practice, Dashboard** — same as your prototype: streaks, a daily goal ring,
  accuracy by subject, spaced-repetition "due today" scheduling, and a "marked for
  review" list.
- **Mistake diagnostics** — every question can carry a **question type** (Direct,
  Assertion-Reason, Matching, Chronology, Multi-Statement) and an optional **trick
  used** note, both set when the question is added or imported. Whenever you answer
  wrong during practice, you can tag *why* you missed it (Knowledge Gap, Revision
  Void, Logic Fail, Trick Failure, Silly Mistake) right there on the spot — one
  current tag per question, updated each time you re-diagnose it. The Dashboard
  shows accuracy broken down by question type and a count of your root-cause tags,
  so patterns like "I keep failing Assertion-Reason on Logic Fail" become visible
  instead of staying a hunch.

### Promoting another account to admin

There's no button for this yet (to keep the first version simple). If you want a
second admin later, open the database file with any SQLite browser (e.g. the free
"DB Browser for SQLite" app) and run:
```sql
UPDATE users SET role = 'admin' WHERE email = 'their-email@example.com';
```

## 5. Email confirmation on sign-up (optional but recommended)

By default (nothing filled in under `.env`), new accounts are **auto-confirmed** so
the app stays usable without any email setup — good for trying it out locally.

To make sign-up send a real "confirm your account" email before someone can sign in:

1. Turn on 2-Step Verification on the Gmail account you want to send from:
   https://myaccount.google.com/security
2. Create an App Password: https://myaccount.google.com/apppasswords (choose "Mail" /
   "Other", then copy the 16-character password it gives you — this is **not** your
   normal Gmail password).
3. In `.env`, fill in:
   ```
   SMTP_HOST=smtp.gmail.com
   SMTP_USER=your-address@gmail.com
   SMTP_PASS=the 16-character app password
   APP_URL=http://localhost:3000   (or your real domain once deployed)
   ```
4. Restart the app. New sign-ups now get an email with a confirmation link and can't
   sign in until they click it. There's a "Resend confirmation email" button on the
   sign-in screen if the first one doesn't arrive.

Any other SMTP provider (Resend, SendGrid, your host's mail server, etc.) works the
same way — just point `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS` at it.

## 6. Handling a large question bank (tens of thousands of MCQs)

The app is built to stay fast even with a very large shared or personal question bank:

- The practice/question-list API uses a single indexed database query per request
  (not one query per question), so response time stays low as the bank grows.
- Responses are gzip-compressed, which cuts the amount of data sent to the browser
  by roughly 5–10x for a large bank.
- Bulk import accepts a **file upload** (in addition to pasting JSON) and
  automatically splits large files into safe-sized batches — you can drop in a file
  with tens of thousands of questions in one go and it imports in the background,
  showing progress as it goes.

In local testing, importing and then listing a 50,000-question shared bank both
completed in well under a second. The one real-world caveat: every visible question
(shared + yours) is still sent to the browser in one list on login, so on a very slow
mobile connection an extremely large bank will take a few seconds to load the first
time. If you ever need to go well beyond 50,000 questions per user, the next step
would be server-side pagination of that list — ask for help with that if you get
there.

## 7. Security — what's built in, in plain terms

- Passwords are hashed (bcrypt), never stored as plain text.
- New accounts must confirm their email before they can sign in (once SMTP is
  configured — see section 5); confirmation tokens are stored hashed, not in plain
  text, and expire after 24 hours.
- Sign-in sessions are stored in a browser cookie that JavaScript on the page can't
  read (`httpOnly`), which blocks a common way of stealing sessions.
- Every database query uses parameter placeholders, not text-pasted-together SQL —
  this is what prevents "SQL injection" attacks.
- Login, sign-up, and email confirmation are all rate-limited, so repeated
  password-guessing or token-guessing is slowed down. A small set of security headers
  (via the `helmet` library) are turned on by default.
- Every user's questions and progress are checked against who's actually signed in on
  every request — one user's data is never returned to another user.
- A quiz question's correct answer is only sent to your browser *after* you answer,
  not hidden-but-present in the page source beforehand.
- The "resend confirmation email" endpoint gives the same response whether or not an
  account exists, so it can't be used to check who has signed up.

What this is **not**: bank-grade security, and there's no automated email-based
"forgot password" flow yet (you'd reset a forgotten password directly in the database,
or add an email-sending step later — the same SMTP setup from section 5 would power
it). For a personal project serving your audience, this is a solid, sensible baseline
— just make sure to set a real `JWT_SECRET`, use `COOKIE_SECURE=true` once you're on
HTTPS, and keep the `data/app.db` file backed up and out of any public folder.

## 8. Project layout

```
server/
  index.js        — starts the app, wires up security middleware and routes
  db.js            — the database schema (SQLite)
  config.js        — reads settings from .env
  middleware/       — login-check, admin-check, rate limiting, CSRF guard
  routes/           — auth, questions, dashboard, progress, admin
  utils/            — validation helpers, spaced-repetition scheduling, mailer
public/
  index.html        — the page itself
  css/styles.css     — the same visual design as your prototype, plus mobile styles
  js/app.js          — all the frontend logic, talking to the server via /api/...
data/
  app.db            — your database file (created automatically the first time you run it)
```

## 9. If something goes wrong

- **"Cannot find module..."** — you skipped `npm install`. Run it inside the project
  folder.
- **App won't start / mentions JWT_SECRET** — you're in `NODE_ENV=production` without
  setting `JWT_SECRET` in `.env`. Set it (step 5 above) and try again.
- **Signed in on one device, but not another** — that's expected; sessions are tied to
  the browser you signed in on.
- **Forgot your password** — for now, ask whoever manages the server to update your
  password hash directly, or add a proper reset flow if this matters for your
  audience — happy to help build that next.
- **Confirmation emails aren't arriving** — double-check `SMTP_USER`/`SMTP_PASS` in
  `.env` (the password must be the 16-character Gmail *App Password*, not your normal
  password), check spam/junk, and check the server's terminal output for a "Failed to
  send verification email" line with the underlying error.
- **New sign-ups get in immediately without confirming** — that's expected if
  `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` aren't all set in `.env`; the app auto-confirms
  accounts when email isn't configured (see section 5).
