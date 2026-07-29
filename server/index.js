// server/index.js
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');

const config = require('./config');
const { requireAppHeader, generalLimiter } = require('./middleware/security');

const authRoutes = require('./routes/auth');
const questionRoutes = require('./routes/questions');
const dashboardRoutes = require('./routes/dashboard');
const progressRoutes = require('./routes/progress');
const adminRoutes = require('./routes/admin');

const app = express();

// If you deploy behind a reverse proxy (nginx, Render, Railway, etc.), set
// TRUST_PROXY=1 in .env so secure cookies and rate limiting see the real
// client IP/protocol instead of the proxy's.
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
      },
    },
  })
);
// gzip/deflate responses — matters most for the questions list once the
// bank grows into the thousands of rows.
app.use(compression());
// Bulk JSON imports of a few thousand MCQs at once can run several MB.
app.use(express.json({ limit: '20mb' }));
app.use(cookieParser());
app.use(generalLimiter);
app.use('/api', requireAppHeader);

app.use('/api/auth', authRoutes);
app.use('/api/questions', questionRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/progress', progressRoutes);
app.use('/api/admin', adminRoutes);

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Central error handler — keeps stack traces out of responses.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

app.listen(config.port, () => {
  console.log(`Current Affairs MCQ app listening on http://localhost:${config.port}`);
});
