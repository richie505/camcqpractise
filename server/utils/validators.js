// server/utils/validators.js
// Small, dependency-free validators. Kept simple and explicit rather than
// pulling in a schema library, since the shapes here are small and stable.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const QUESTION_TYPES = ['Matching', 'Assertion-Reason', 'Chronology', 'Multi-Statement', 'Direct'];
const ROOT_CAUSE_TAGS = [
  'Type A: Knowledge Gap',
  'Type B: Revision Void',
  'Type C: Logic Fail',
  'Type D: Trick Failure',
  'Type E: Silly Mistake',
];

function isValidEmail(email) {
  return typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email);
}

function isValidPassword(password) {
  return typeof password === 'string' && password.length >= 8 && password.length <= 200;
}

function isNonEmptyString(v, maxLen = 2000) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
}

// Validates the shape used both by the single-add form and bulk import.
// Returns an array of human-readable problems; empty array means valid.
function validateQuestionInput(item) {
  const reasons = [];
  if (!item || typeof item !== 'object') {
    return ['not an object'];
  }
  if (!isNonEmptyString(item.question, 4000)) reasons.push('missing or too-long question text');
  if (!Array.isArray(item.options) || item.options.length < 2 || item.options.length > 6) {
    reasons.push('needs an options array with 2 to 6 choices');
  } else {
    if (item.options.some((o) => typeof o !== 'string' || !o.trim() || o.length > 1000)) {
      reasons.push('one or more options is blank or too long');
    }
    let correctIndex = item.correctIndex;
    if (typeof correctIndex === 'string' && /^\d+$/.test(correctIndex.trim())) {
      correctIndex = parseInt(correctIndex.trim(), 10);
    }
    if (typeof correctIndex !== 'number' || !Number.isInteger(correctIndex)) {
      reasons.push('correctIndex must be a whole number');
    } else if (correctIndex < 0 || correctIndex >= item.options.length) {
      reasons.push('correctIndex is out of range for its options');
    }
  }
  if (item.explanation != null && (typeof item.explanation !== 'string' || item.explanation.length > 4000)) {
    reasons.push('explanation is too long');
  }
  if (item.difficulty != null && !['Easy', 'Medium', 'Hard'].includes(item.difficulty)) {
    reasons.push('difficulty must be Easy, Medium, or Hard');
  }
  if (item.questionType != null && !QUESTION_TYPES.includes(item.questionType)) {
    reasons.push('questionType must be one of: ' + QUESTION_TYPES.join(', '));
  }
  if (item.hackedTrickUsed != null && (typeof item.hackedTrickUsed !== 'string' || item.hackedTrickUsed.length > 500)) {
    reasons.push('hackedTrickUsed is too long');
  }
  return reasons;
}

module.exports = {
  isValidEmail,
  isValidPassword,
  isNonEmptyString,
  validateQuestionInput,
  QUESTION_TYPES,
  ROOT_CAUSE_TAGS,
};
