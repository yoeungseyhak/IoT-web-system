const { safeJsonParse, toJsonString } = require('../utils/json');

/**
 * DeviceModel — Centralized serialization and SQLite queries for devices.
 */
const DeviceModel = {
  serialize(row, automation = null) {
    if (!row) return null;
    const numericPin =
      row.pin === null || row.pin === undefined || row.pin === ''
        ? null
        : Number(row.pin);
    const result = {
      ...row,
      pin: Number.isFinite(numericPin) ? numericPin : null,
      disabled: Boolean(row.disabled),
      state: safeJsonParse(row.state, {}),
      pending_sync: safeJsonParse(row.pending_sync, null)
    };
    if (automation !== undefined) {
      result.automation = automation;
    }
    return result;
  },

  findAllWithControllers(db, getAutomationFn) {
    const rows = db.prepare(`
      SELECT d.*, c.name as controller_name
      FROM devices d
      LEFT JOIN controllers c ON d.controller_id = c.id
      ORDER BY d.id
    `).all();
    return rows.map((row) =>
      DeviceModel.serialize(row, typeof getAutomationFn === 'function' ? getAutomationFn(row.id) : null)
    );
  },

  findById(db, id) {
    return db.prepare('SELECT * FROM devices WHERE id = ?').get(id) || null;
  },

  findByIdWithController(db, id, getAutomationFn) {
    const row = db.prepare(`
      SELECT d.*, c.name as controller_name
      FROM devices d
      LEFT JOIN controllers c ON d.controller_id = c.id
      WHERE d.id = ?
    `).get(id);
    if (!row) return null;
    return DeviceModel.serialize(row, typeof getAutomationFn === 'function' ? getAutomationFn(row.id) : null);
  },

  updateState(db, id, newState, { clearPendingSync = true } = {}) {
    const serialized = toJsonString(newState, '{}');
    if (clearPendingSync) {
      db.prepare('UPDATE devices SET state = ?, pending_sync = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(serialized, id);
    } else {
      db.prepare('UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(serialized, id);
    }
  },

  updateDetails(db, id, { name, pin, controllerId, disabled }) {
    db.prepare('UPDATE devices SET name = ?, pin = ?, controller_id = ?, disabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(name, pin, controllerId, disabled ? 1 : 0, id);
  }
};

module.exports = DeviceModel;
