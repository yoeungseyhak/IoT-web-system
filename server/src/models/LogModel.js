/**
 * LogModel — Centralized activity logging helper.
 */
const LogModel = {
  record(db, { userId = null, username = 'system', action, deviceId = null, deviceName = null, details = '' }) {
    db.prepare(
      'INSERT INTO logs (user_id, username, action, device_id, device_name, details) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(userId, username, action, deviceId, deviceName, details);
  }
};

module.exports = LogModel;
