const SECRET_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|auth[_-]?mode|authorization|cookie|credential|private[_-]?key|sub(?:scription)?[_-]?url|hotkeys?)/i;
const SECRET_VALUE_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
];

export function redactString(input) {
  if (typeof input !== 'string') return input;
  let out = input;
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, '<REDACTED>');
  }
  return out;
}

export function redactDeep(value, depth = 0) {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '<REDACTED>';
    } else {
      out[k] = redactDeep(v, depth + 1);
    }
  }
  return out;
}
