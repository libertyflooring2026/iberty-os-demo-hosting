'use strict';
/**
 * Safe logger. Redacts anything that looks like a secret so API keys / tokens
 * never land in logs. Use logger.* everywhere instead of console.* for request logs.
 */
const SECRET_KEYS = /(authorization|api[_-]?key|apikey|token|secret|password|passwd|basic)/i;

function redact(value) {
  try {
    if (value == null) return value;
    if (typeof value === 'string') {
      // redact bearer/basic tokens inside header-ish strings
      return value.replace(/(bearer|basic)\s+[A-Za-z0-9._\-=+/]+/gi, '$1 [REDACTED]');
    }
    if (typeof value === 'object') {
      const out = Array.isArray(value) ? [] : {};
      for (const k of Object.keys(value)) {
        out[k] = SECRET_KEYS.test(k) ? '[REDACTED]' : redact(value[k]);
      }
      return out;
    }
    return value;
  } catch (e) {
    return '[unloggable]';
  }
}

function stamp() { return new Date().toISOString(); }

module.exports = {
  info: function (...a) { console.log(stamp(), '[info]', ...a.map(redact)); },
  warn: function (...a) { console.warn(stamp(), '[warn]', ...a.map(redact)); },
  error: function (...a) { console.error(stamp(), '[error]', ...a.map(redact)); },
  redact,
};
