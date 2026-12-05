/**
 * ParkingSlotModel — Centralized serialization, stats calculation, and queries for parking slots.
 */
const ParkingSlotModel = {
  serialize(row) {
    if (!row) return null;
    return {
      ...row,
      occupied: row.occupied === 1 || row.occupied === true
    };
  },

  computeStats(slots = []) {
    const total = slots.length;
    const occupied = slots.filter((s) => s.occupied === 1 || s.occupied === true).length;
    const available = Math.max(0, total - occupied);
    return {
      total,
      occupied,
      available,
      isFull: total > 0 && available === 0
    };
  },

  findAllWithControllers(db) {
    const rows = db.prepare(`
      SELECT p.*, c.name as controller_name
      FROM parking_slots p
      LEFT JOIN controllers c ON p.controller_id = c.id
      ORDER BY p.id ASC
    `).all();
    return rows.map(ParkingSlotModel.serialize);
  },

  findById(db, id) {
    return db.prepare('SELECT * FROM parking_slots WHERE id = ?').get(id) || null;
  },

  findByIdWithController(db, id) {
    const row = db.prepare(`
      SELECT p.*, c.name as controller_name
      FROM parking_slots p
      LEFT JOIN controllers c ON p.controller_id = c.id
      WHERE p.id = ?
    `).get(id);
    return ParkingSlotModel.serialize(row);
  },

  updateOccupancy(db, id, occupied) {
    db.prepare('UPDATE parking_slots SET occupied = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(occupied ? 1 : 0, id);
  }
};

module.exports = ParkingSlotModel;
