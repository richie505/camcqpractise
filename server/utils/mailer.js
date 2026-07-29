// server/utils/mailer.js
// Thin wrapper around nodemailer for account-verification emails. When SMTP
// isn't configured (see config.js), sendVerificationEmail becomes a no-op
// so the rest of the app doesn't need to know or care.
const nodemailer = require('nodemailer');
const config = require('../config');

let transporter = null;
function getTransporter() {
  if (!config.mailConfigured) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: { user: config.smtp.user, pass: config.smtp.pass },
    });
  }
  return transporter;
}

async function sendVerificationEmail(user, rawToken) {
  const t = getTransporter();
  if (!t) return { sent: false, reason: 'not configured' };

  const link = `${config.appUrl}/api/auth/verify?token=${encodeURIComponent(rawToken)}`;
  await t.sendMail({
    from: config.smtp.from,
    to: user.email,
    subject: 'Confirm your Current Affairs Recall account',
    text: `Hi ${user.name},\n\nConfirm your email to activate your account:\n${link}\n\nThis link expires in 24 hours. If you didn't create this account, you can ignore this email.`,
    html: `
      <p>Hi ${escapeHtml(user.name)},</p>
      <p>Confirm your email to activate your Current Affairs Recall account:</p>
      <p><a href="${link}" style="display:inline-block;background:#1c2a44;color:#efeae0;padding:10px 20px;border-radius:4px;text-decoration:none;">Confirm my email</a></p>
      <p>Or paste this link into your browser:<br>${link}</p>
      <p style="color:#6b6b63;font-size:12.5px;">This link expires in 24 hours. If you didn't create this account, you can ignore this email.</p>
    `,
  });
  return { sent: true };
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

module.exports = { sendVerificationEmail };
