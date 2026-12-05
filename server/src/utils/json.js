/**
 * Safe JSON utilities for SQLite TEXT columns and WebSocket payloads.
 */

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toJsonString(value, fallback = '{}') {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

module.exports = {
  safeJsonParse,
  toJsonString
};
