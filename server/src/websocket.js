const { WebSocketServer } = require("ws");
const jwt = require("jsonwebtoken");
const { getDb } = require("./database");
const { toNumericPin, parsePinTokens } = require("./utils/pinValidator");

const webClients = new Set();
// Multiple ESP32 controller connections: Map<controllerId, ControllerSession>
const controllerClients = new Map();

function getControllersStatusList() {
  let dbControllers = [];
  try {
    const db = getDb();
    dbControllers = db
      .prepare(
        "SELECT id, name, description, ip_address FROM controllers ORDER BY id ASC",
      )
      .all();
  } catch (e) {
    console.error("Error fetching controllers from DB:", e);
  }

  const result = dbControllers.map((c) => {
    const live = controllerClients.get(c.id);
    const isOnline = Boolean(live && live.ws && live.ws.readyState === 1);
    return {
      id: c.id,
      name: c.name,
      description: c.description || "",
      online: isOnline,
      ip: (live && live.ip) || c.ip_address || "",
      connectedAt: live ? live.connectedAt : null,
      lastSeen: live ? live.lastSeen : null,
    };
  });

  // Also include any connected controllers that were auto-registered but not in initial DB fetch
  controllerClients.forEach((live, id) => {
    if (
      !result.some((r) => r.id === id) &&
      live.ws &&
      live.ws.readyState === 1
    ) {
      result.push({
        id,
        name: live.name || id,
        description: "Auto-detected ESP32 Controller",
        online: true,
        ip: live.ip || "",
        connectedAt: live.connectedAt,
        lastSeen: live.lastSeen,
      });
    }
  });

  return result;
}

function getDeviceStatus() {
  const activeList = Array.from(controllerClients.values()).filter(
    (c) => c.ws && c.ws.readyState === 1,
  );
  const isAnyOnline = activeList.length > 0;
  const latestSeen = activeList.reduce(
    (max, c) => Math.max(max, c.lastSeen),
    0,
  );

  return {
    online: isAnyOnline,
    lastSeen: latestSeen || Date.now(),
    count: activeList.length,
    controllers: getControllersStatusList(),
  };
}

function setDeviceStatus(online) {
  // Legacy compatibility stub
  broadcastDeviceStatus();
}

function isControllerOnlineForDevice(deviceId) {
  try {
    const db = getDb();
    const dev = db
      .prepare("SELECT controller_id FROM devices WHERE id = ?")
      .get(deviceId);
    if (!dev || !dev.controller_id || dev.controller_id === "all") {
      return Array.from(controllerClients.values()).some(
        (c) => c.ws && c.ws.readyState === 1,
      );
    }
    const client = controllerClients.get(dev.controller_id);
    return Boolean(client && client.ws && client.ws.readyState === 1);
  } catch (e) {
    return Array.from(controllerClients.values()).some(
      (c) => c.ws && c.ws.readyState === 1,
    );
  }
}

function broadcastToAll(message, excludeDevice = false) {
  const msgStr =
    typeof message === "string" ? message : JSON.stringify(message);
  webClients.forEach((client) => {
    if (client.readyState === 1) {
      client.send(msgStr);
    } else if (client.readyState !== 0) {
      webClients.delete(client);
    }
  });

  if (!excludeDevice) {
    controllerClients.forEach((c) => {
      if (c.ws && c.ws.readyState === 1) {
        try {
          c.ws.send(msgStr);
        } catch (e) {}
      }
    });
  }
}

function broadcastDeviceStatus() {
  const status = getDeviceStatus();
  broadcastToAll({
    type: "device-status",
    online: status.online,
    count: status.count,
    controllers: status.controllers,
    lastSeen: status.lastSeen,
  });
  broadcastToAll({
    type: "esp32-status",
    online: status.online,
    count: status.count,
    controllers: status.controllers,
    lastSeen: status.lastSeen,
  });
  broadcastToAll({
    type: "controllers-status",
    online: status.online,
    count: status.count,
    controllers: status.controllers,
  });
}

function turnOffDevicesForController(controllerId) {
  try {
    const db = getDb();
    const devices = db
      .prepare("SELECT id, state, type, controller_id FROM devices")
      .all();
    devices.forEach((d) => {
      const matchesController =
        !d.controller_id ||
        d.controller_id === "all" ||
        d.controller_id === controllerId;
      if (matchesController) {
        const state = JSON.parse(d.state || "{}");
        let changed = false;
        if (state.on) {
          state.on = false;
          changed = true;
        }
        if (
          state.status === "open" ||
          state.status === "opened" ||
          state.status === "opening" ||
          state.status === "closing"
        ) {
          state.status = "closed";
          changed = true;
        }
        if (changed) {
          db.prepare(
            "UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          ).run(JSON.stringify(state), d.id);
          broadcastToAll(
            {
              type: "device-update",
              deviceId: d.id,
              state,
              controllerId: d.controller_id || controllerId,
              triggeredBy: "system-offline",
              timestamp: Date.now(),
            },
            true,
          );
        }
      }
    });
  } catch (err) {
    console.error("Error turning off devices for offline controller:", err);
  }
}

const recentAutomationReplayMap = new Map();

function getBaseDeviceId(deviceId, controllerId) {
  let baseDeviceId = deviceId;
  if (controllerId && baseDeviceId.startsWith(`${controllerId}_`)) {
    baseDeviceId = baseDeviceId.substring(controllerId.length + 1);
  } else if (controllerId && baseDeviceId.startsWith(`${controllerId}-`)) {
    baseDeviceId = baseDeviceId.substring(controllerId.length + 1);
  }
  return baseDeviceId;
}

function resolveControllerTzOffset(db, controllerId) {
  try {
    const rows = db.prepare(`
      SELECT a.schedule
      FROM automations a
      JOIN devices d ON a.device_id = d.id
      WHERE a.schedule IS NOT NULL
        AND (d.controller_id = ? OR d.controller_id = '' OR d.controller_id IS NULL OR d.controller_id = 'all')
    `).all(controllerId);
    for (const row of rows) {
      const sched = JSON.parse(row.schedule || "null");
      if (sched && typeof sched.tz_offset === "number" && Number.isFinite(sched.tz_offset)) {
        return sched.tz_offset;
      }
    }
  } catch (e) {}

  if (process.env.DEFAULT_TZ_OFFSET !== undefined) {
    const parsed = parseInt(process.env.DEFAULT_TZ_OFFSET, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return new Date().getTimezoneOffset();
}

function replayPendingSyncForDevice(ws, db, deviceRow, controllerId) {
  if (!deviceRow || !deviceRow.pending_sync || deviceRow.disabled === 1) {
    return false;
  }
  if (!ws || ws.readyState !== 1) return false;

  try {
    const pending = JSON.parse(deviceRow.pending_sync);
    if (!pending || !pending.state) return false;

    const targetControllerId = deviceRow.controller_id || controllerId;
    const baseDeviceId = getBaseDeviceId(deviceRow.id, targetControllerId);

    ws.send(
      JSON.stringify({
        type: "device-update",
        deviceId: baseDeviceId,
        state: pending.state,
        pin: deviceRow.pin || "",
        deviceType: deviceRow.type || "",
        controllerId: targetControllerId,
        triggeredBy: pending.triggeredBy || "Automation",
        timestamp: Date.now(),
      }),
    );

    recentAutomationReplayMap.set(deviceRow.id, Date.now() + 10000);
    db.prepare("UPDATE devices SET pending_sync = NULL WHERE id = ?").run(
      deviceRow.id,
    );

    broadcastToAll(
      {
        type: "device-update",
        deviceId: deviceRow.id,
        state: pending.state,
        pin: deviceRow.pin || "",
        deviceType: deviceRow.type || "",
        controllerId: targetControllerId,
        triggeredBy: pending.triggeredBy || "Automation",
        timestamp: Date.now(),
      },
      true,
    );

    console.log(
      `[WS] Replayed pending automation state for "${deviceRow.id}" to controller "${controllerId}"`,
    );
    return true;
  } catch (err) {
    console.error("Failed to replay pending_sync for device:", deviceRow.id, err);
    return false;
  }
}

function broadcastDeviceUpdate(deviceId, state, triggeredBy) {
  let pin = null;
  let deviceType = "";
  let controllerId = "";
  try {
    const db = getDb();
    const dev = db
      .prepare("SELECT pin, type, controller_id FROM devices WHERE id = ?")
      .get(deviceId);
    if (dev) {
      pin = dev.pin !== null && dev.pin !== undefined && dev.pin !== "" ? Number(dev.pin) : null;
      deviceType = dev.type || "";
      controllerId = dev.controller_id || "";
    }
  } catch (e) {}

  // Compute baseDeviceId for hardware controllers (e.g. "esp32-2_light-1" -> "light-1")
  const baseDeviceId = getBaseDeviceId(deviceId, controllerId);

  const msg = {
    type: "device-update",
    deviceId,
    state,
    pin,
    deviceType,
    controllerId,
    triggeredBy,
    timestamp: Date.now(),
  };
  const msgStr = JSON.stringify(msg);

  // 1. Broadcast to all web clients (keeps namespaced deviceId for UI card targeting)
  webClients.forEach((client) => {
    if (client.readyState === 1) {
      client.send(msgStr);
    } else if (client.readyState !== 0) {
      webClients.delete(client);
    }
  });

  // 2. Prepare message for ESP32 hardware controllers using baseDeviceId
  const controllerMsg = JSON.stringify({
    ...msg,
    deviceId: baseDeviceId,
  });

  // Route command to targeted ESP32 controller (or broadcast to all if unassigned / 'all')
  if (controllerId && controllerId !== "all") {
    const targetController = controllerClients.get(controllerId);
    if (
      targetController &&
      targetController.ws &&
      targetController.ws.readyState === 1
    ) {
      try {
        targetController.ws.send(controllerMsg);
      } catch (e) {}
    } else {
      // Fallback: If designated controller is not connected, broadcast to all active controllers
      controllerClients.forEach((c) => {
        if (c.ws && c.ws.readyState === 1) {
          try {
            c.ws.send(controllerMsg);
          } catch (e) {}
        }
      });
    }
  } else {
    // Unassigned or broadcast to all controllers
    controllerClients.forEach((c) => {
      if (c.ws && c.ws.readyState === 1) {
        try {
          c.ws.send(controllerMsg);
        } catch (e) {}
      }
    });
  }
}

function setupWebSocket(server) {
  const wss = new WebSocketServer({ server });
  const HEARTBEAT_TIMEOUT = parseInt(
    process.env.DEVICE_HEARTBEAT_TIMEOUT ||
      process.env.ESP32_HEARTBEAT_TIMEOUT ||
      "15000",
    10,
  );

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const isDevice =
      req.url.startsWith("/ws/device") ||
      url.searchParams.get("type") === "device" ||
      (!url.searchParams.has("token") &&
        (url.searchParams.has("controllerId") || url.searchParams.has("id")));

    if (isDevice) {
      // ---- Hardware Device Client (Multiple ESP32s supported) ----
      let controllerId =
        url.searchParams.get("id") || url.searchParams.get("controllerId");
      if (!controllerId) {
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length > 2) {
          controllerId = parts[2];
        }
      }
      if (!controllerId && req.headers["x-controller-id"]) {
        controllerId = req.headers["x-controller-id"];
      }

      // Auto-assign next free controller ID if none explicitly specified
      if (!controllerId) {
        const db = getDb();
        try {
          const dbControllers = db
            .prepare("SELECT id FROM controllers ORDER BY id ASC")
            .all();
          for (const c of dbControllers) {
            const existing = controllerClients.get(c.id);
            if (!existing || !existing.ws || existing.ws.readyState !== 1) {
              controllerId = c.id;
              break;
            }
          }
        } catch (e) {}
        if (!controllerId) {
          controllerId = `esp32-${controllerClients.size + 1}`;
        }
      }

      const clientIp = (
        req.headers["x-forwarded-for"] ||
        req.socket.remoteAddress ||
        ""
      ).replace(/^.*:/, "");
      const requestedName =
        url.searchParams.get("name") || `ESP32 (${controllerId})`;

      // Register or update controller in database
      try {
        const db = getDb();
        const existing = db
          .prepare("SELECT id, name FROM controllers WHERE id = ?")
          .get(controllerId);
        if (!existing) {
          db.prepare(
            "INSERT INTO controllers (id, name, description, ip_address) VALUES (?, ?, ?, ?)",
          ).run(
            controllerId,
            requestedName,
            "Auto-registered ESP32 controller",
            clientIp,
          );
        } else {
          db.prepare("UPDATE controllers SET ip_address = ? WHERE id = ?").run(
            clientIp,
            controllerId,
          );
        }
      } catch (dbErr) {
        console.error("Error recording controller in DB:", dbErr);
      }

      // Clean up any stale connection for this controller ID
      if (controllerClients.has(controllerId)) {
        const old = controllerClients.get(controllerId);
        if (old.ws && old.ws !== ws && old.ws.readyState === 1) {
          try {
            old.ws.close(1000, "Replaced by new connection");
          } catch (e) {}
        }
      }

      const controllerObj = {
        id: controllerId,
        name: requestedName,
        ws,
        ip: clientIp,
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        online: true,
      };
      controllerClients.set(controllerId, controllerObj);

      console.log(
        `[WS] ESP32 Controller "${controllerId}" (${requestedName}) connected from ${clientIp}. Total active: ${controllerClients.size}`,
      );
      broadcastDeviceStatus();

      // Sync states and pin mapping to this ESP32 (only devices bound to this controller, or unassigned / 'all')
      const db = getDb();
      try {
        const relevantDevices = db
          .prepare(
            `
                    SELECT id, state, pin, type, controller_id, disabled, pending_sync FROM devices 
                    WHERE controller_id = ? OR controller_id = '' OR controller_id IS NULL OR controller_id = 'all'
                `,
          )
          .all(controllerId);

        relevantDevices.forEach((d) => {
          if (replayPendingSyncForDevice(ws, db, d, controllerId)) {
            return;
          }
          ws.send(
            JSON.stringify({
              type: "device-update",
              deviceId: getBaseDeviceId(d.id, d.controller_id || controllerId),
              state: JSON.parse(d.state || "{}"),
              pin: d.pin !== null && d.pin !== undefined && d.pin !== "" ? Number(d.pin) : null,
              deviceType: d.type || "",
              controllerId: d.controller_id || controllerId,
              triggeredBy: "system-init",
              timestamp: Date.now(),
            }),
          );
        });
      } catch (devErr) {
        console.error("Error syncing devices on controller connect:", devErr);
      }

      // Sync parking slots assigned to this controller (or unassigned / 'all')
      try {
        const relevantSlots = db
          .prepare(
            `
                    SELECT id, name, sensor_pin, sensor_type, occupied, controller_id FROM parking_slots 
                    WHERE controller_id = ? OR controller_id = '' OR controller_id IS NULL OR controller_id = 'all'
                    ORDER BY id ASC
                `,
          )
          .all(controllerId);

        ws.send(
          JSON.stringify({
            type: "slots-init",
            slots: relevantSlots,
            controllerId,
            timestamp: Date.now(),
          }),
        );

        // Immediate clock synchronization to keep controller RTC & daily schedules accurate
        ws.send(
          JSON.stringify({
            type: "time-sync",
            epoch: Math.floor(Date.now() / 1000),
            tzOffset: resolveControllerTzOffset(db, controllerId),
          }),
        );
      } catch (err) {
        console.error(
          "Error syncing parking slots on controller connect:",
          err,
        );
      }

      ws.on("message", (message) => {
        try {
          const data = JSON.parse(message);
          controllerObj.lastSeen = Date.now();

          // Auto-registration and hardware manifest self-discovery
          if (data.type === "register" && data.controllerId) {
            const newId = data.controllerId;
            if (newId !== controllerId) {
              controllerClients.delete(controllerId);
              controllerId = newId;
              controllerObj.id = newId;
              if (data.name) controllerObj.name = data.name;
              controllerClients.set(newId, controllerObj);
              broadcastDeviceStatus();
            } else if (data.name && controllerObj.name !== data.name) {
              controllerObj.name = data.name;
            }

            const db = getDb();

            // 1. Ensure controller is registered in controllers table
            try {
              const existingCtrl = db
                .prepare("SELECT id FROM controllers WHERE id = ?")
                .get(controllerId);
              if (!existingCtrl) {
                db.prepare(
                  "INSERT INTO controllers (id, name, description, ip_address) VALUES (?, ?, ?, ?)",
                ).run(
                  controllerId,
                  controllerObj.name,
                  "Auto-registered ESP32 controller",
                  clientIp,
                );
              } else {
                db.prepare(
                  "UPDATE controllers SET ip_address = ? WHERE id = ?",
                ).run(clientIp, controllerId);
              }
            } catch (ctrlErr) {
              console.error(
                "Error auto-registering controller in DB:",
                ctrlErr,
              );
            }

            // 2. Auto-provision hardware components from manifest
            if (Array.isArray(data.components)) {
              const isPrimary = controllerId === "esp32-1";
              data.components.forEach((comp) => {
                if (!comp || !comp.id) return;
                const targetDevId = isPrimary
                  ? comp.id
                  : `${controllerId}_${comp.id}`;
                const devName = isPrimary
                  ? comp.name || comp.id
                  : `${comp.name || comp.id} (${controllerId})`;
                const devType =
                  comp.type ||
                  (comp.id.includes("gate") ? "boom-gate" : "light");
                const parsedDevPin = toNumericPin(comp.pin);
                const devPin = Number.isNaN(parsedDevPin) ? null : parsedDevPin;
                const devState = JSON.stringify(
                  comp.state ||
                    (devType === "boom-gate"
                      ? { status: "closed" }
                      : { on: false }),
                );

                try {
                  const existingDev = db
                    .prepare(
                      "SELECT id, name, type, pin, state, controller_id, disabled, pending_sync FROM devices WHERE id = ?",
                    )
                    .get(targetDevId);
                  if (!existingDev) {
                    db.prepare(
                      "INSERT INTO devices (id, name, type, pin, state, controller_id) VALUES (?, ?, ?, ?, ?, ?)",
                    ).run(
                      targetDevId,
                      devName,
                      devType,
                      devPin,
                      devState,
                      controllerId,
                    );
                    console.log(
                      `[WS] Auto-registered component "${devName}" (${targetDevId}) for controller "${controllerId}"`,
                    );

                    broadcastToAll(
                      {
                        type: "devices-changed",
                        action: "create",
                        device: {
                          id: targetDevId,
                          name: devName,
                          type: devType,
                          pin: devPin,
                          state:
                            comp.state ||
                            (devType === "boom-gate"
                              ? { status: "closed" }
                              : { on: false }),
                          controller_id: controllerId,
                          controller_name: controllerObj
                            ? controllerObj.name
                            : controllerId,
                          automation: null,
                        },
                      },
                      true,
                    );
                  } else {
                    if (
                      !existingDev.controller_id ||
                      existingDev.controller_id !== controllerId
                    ) {
                      db.prepare(
                        "UPDATE devices SET controller_id = ? WHERE id = ?",
                      ).run(controllerId, targetDevId);
                    }
                    if ((existingDev.pin === null || existingDev.pin === undefined || existingDev.pin === "") && devPin !== null) {
                      db.prepare("UPDATE devices SET pin = ? WHERE id = ?").run(
                        devPin,
                        targetDevId,
                      );
                    }
                    const replayed = replayPendingSyncForDevice(
                      ws,
                      db,
                      { ...existingDev, controller_id: existingDev.controller_id || controllerId },
                      controllerId,
                    );
                    const replayLockUntil = recentAutomationReplayMap.get(targetDevId) || 0;
                    if (comp.state && !replayed && Date.now() > replayLockUntil) {
                      const currState = JSON.parse(existingDev.state || "{}");
                      const keys = Object.keys(comp.state);
                      const isDiff = keys.some(
                        (k) => currState[k] !== comp.state[k],
                      );
                      if (isDiff) {
                        const merged = { ...currState, ...comp.state };
                        db.prepare(
                          "UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                        ).run(JSON.stringify(merged), targetDevId);
                        broadcastToAll(
                          {
                            type: "device-update",
                            deviceId: targetDevId,
                            state: merged,
                            controllerId,
                            triggeredBy: "esp32",
                            timestamp: Date.now(),
                          },
                          true,
                        );
                      }
                    }
                  }
                } catch (compErr) {
                  console.error(
                    `[WS] Error provisioning component ${targetDevId}:`,
                    compErr,
                  );
                }
              });
            }

            // Replay any queued offline automation states for dynamically-added components bound to this controller
            try {
              const pendingRows = db
                .prepare(
                  `
                    SELECT id, state, pin, type, controller_id, disabled, pending_sync FROM devices
                    WHERE pending_sync IS NOT NULL
                      AND (controller_id = ? OR controller_id = '' OR controller_id IS NULL OR controller_id = 'all')
                  `,
                )
                .all(controllerId);
              pendingRows.forEach((row) => replayPendingSyncForDevice(ws, db, row, controllerId));
            } catch (pendErr) {
              console.error("[WS] Error replaying pending controller commands:", pendErr);
            }

            // 3. Auto-provision parking slots from manifest
            if (Array.isArray(data.slots)) {
              const isPrimary = controllerId === "esp32-1";
              data.slots.forEach((slot) => {
                if (!slot || !slot.id) return;
                const targetSlotId = isPrimary
                  ? slot.id
                  : `${controllerId}_${slot.id}`;
                const slotName = isPrimary
                  ? slot.name || slot.id
                  : `${slot.name || slot.id} (${controllerId})`;
                const sensorPin = slot.sensor_pin || "";
                const sensorType = slot.sensor_type || "switch";
                const occupiedVal = slot.occupied ? 1 : 0;

                try {
                  const existingSlot = db
                    .prepare(
                      "SELECT id, name, sensor_pin, sensor_type, occupied, controller_id FROM parking_slots WHERE id = ?",
                    )
                    .get(targetSlotId);
                  if (!existingSlot) {
                    db.prepare(
                      "INSERT INTO parking_slots (id, name, sensor_pin, sensor_type, occupied, controller_id) VALUES (?, ?, ?, ?, ?, ?)",
                    ).run(
                      targetSlotId,
                      slotName,
                      sensorPin,
                      sensorType,
                      occupiedVal,
                      controllerId,
                    );
                    console.log(
                      `[WS] Auto-registered parking slot "${slotName}" (${targetSlotId}) for controller "${controllerId}"`,
                    );

                    const allSlots = db
                      .prepare("SELECT * FROM parking_slots ORDER BY id ASC")
                      .all();
                    const total = allSlots.length;
                    const occupiedCount = allSlots.filter(
                      (s) => s.occupied === 1,
                    ).length;
                    const available = Math.max(0, total - occupiedCount);
                    const stats = {
                      total,
                      occupied: occupiedCount,
                      available,
                      isFull: total > 0 && available === 0,
                    };

                    broadcastToAll(
                      {
                        type: "slots-changed",
                        action: "create",
                        slot: {
                          id: targetSlotId,
                          name: slotName,
                          sensor_pin: sensorPin,
                          sensor_type: sensorType,
                          occupied: Boolean(slot.occupied),
                          controller_id: controllerId,
                          controller_name: controllerObj
                            ? controllerObj.name
                            : controllerId,
                        },
                        stats,
                        timestamp: Date.now(),
                      },
                      true,
                    );
                  } else {
                    if (
                      !existingSlot.controller_id ||
                      existingSlot.controller_id !== controllerId
                    ) {
                      db.prepare(
                        "UPDATE parking_slots SET controller_id = ? WHERE id = ?",
                      ).run(controllerId, targetSlotId);
                    }
                    if (existingSlot.occupied !== occupiedVal) {
                      db.prepare(
                        "UPDATE parking_slots SET occupied = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                      ).run(occupiedVal, targetSlotId);

                      const allSlots = db
                        .prepare("SELECT * FROM parking_slots ORDER BY id ASC")
                        .all();
                      const total = allSlots.length;
                      const occupiedCount = allSlots.filter(
                        (s) => s.occupied === 1,
                      ).length;
                      const available = Math.max(0, total - occupiedCount);
                      const stats = {
                        total,
                        occupied: occupiedCount,
                        available,
                        isFull: total > 0 && available === 0,
                      };

                      broadcastToAll(
                        {
                          type: "slot-update",
                          slotId: targetSlotId,
                          occupied: Boolean(slot.occupied),
                          stats,
                          controllerId,
                          triggeredBy: "esp32",
                          timestamp: Date.now(),
                        },
                        true,
                      );
                    }
                  }
                } catch (slotErr) {
                  console.error(
                    `[WS] Error provisioning parking slot ${targetSlotId}:`,
                    slotErr,
                  );
                }
              });
            }

            // Sync controller clock on successful registration
            try {
              ws.send(
                JSON.stringify({
                  type: "time-sync",
                  epoch: Math.floor(Date.now() / 1000),
                  tzOffset: resolveControllerTzOffset(db, controllerId),
                }),
              );
            } catch (tsErr) {}
          } else if (data.type === "heartbeat") {
            controllerObj.lastSeen = Date.now();
          } else if (data.type === "device-init" && Array.isArray(data.devices)) {
            const db = getDb();
            const isPrimary = controllerId === "esp32-1";
            const controllableCounters = { light: 0, "party-light": 0, "boom-gate": 0 };

            data.devices.forEach((comp) => {
              if (!comp) return;
              const rawType = String(comp.type || "").toLowerCase();
              const label = String(comp.label || "").trim();
              const parsedPin = toNumericPin(comp.pin);
              const devPin = Number.isNaN(parsedPin) ? null : parsedPin;

              // Only auto-provision controllable output devices for the web dashboard
              let webType = null;
              if (rawType === "servo") {
                webType = "boom-gate";
              } else if (rawType === "light") {
                webType = label.toLowerCase().includes("party") ? "party-light" : "light";
              } else {
                return;
              }

              controllableCounters[webType] = (controllableCounters[webType] || 0) + 1;
              const baseId =
                webType === "boom-gate"
                  ? "boom-gate"
                  : webType === "party-light"
                    ? "party-light"
                    : `light-${controllableCounters.light}`;
              const targetDevId = isPrimary ? baseId : `${controllerId}_${baseId}`;
              const devName = isPrimary
                ? label || baseId
                : `${label || baseId} (${controllerId})`;

              const incomingState =
                webType === "boom-gate"
                  ? {
                      status: comp.degree > 0 || comp.on ? "opened" : "closed",
                      degree: typeof comp.degree === "number" ? comp.degree : comp.on ? 90 : 0,
                      on: Boolean(comp.on || comp.degree > 0),
                    }
                  : { on: Boolean(comp.on) };

              try {
                let existingDev = null;
                if (devPin !== null) {
                  existingDev = db
                    .prepare(
                      "SELECT id, name, type, pin, state, controller_id, disabled, pending_sync FROM devices WHERE pin = ? AND controller_id = ?",
                    )
                    .get(devPin, controllerId);
                }
                if (!existingDev) {
                  existingDev = db
                    .prepare(
                      "SELECT id, name, type, pin, state, controller_id, disabled, pending_sync FROM devices WHERE id = ?",
                    )
                    .get(targetDevId);
                }

                if (!existingDev) {
                  db.prepare(
                    "INSERT INTO devices (id, name, type, pin, state, controller_id) VALUES (?, ?, ?, ?, ?, ?)",
                  ).run(
                    targetDevId,
                    devName,
                    webType,
                    devPin,
                    JSON.stringify(incomingState),
                    controllerId,
                  );

                  broadcastToAll(
                    {
                      type: "devices-changed",
                      action: "create",
                      device: {
                        id: targetDevId,
                        name: devName,
                        type: webType,
                        pin: devPin,
                        state: incomingState,
                        controller_id: controllerId,
                        controller_name: controllerObj ? controllerObj.name : controllerId,
                        automation: null,
                      },
                    },
                    true,
                  );
                } else {
                  if (devPin !== null && existingDev.pin !== devPin) {
                    db.prepare("UPDATE devices SET pin = ? WHERE id = ?").run(
                      devPin,
                      existingDev.id,
                    );
                  }
                  const replayed = replayPendingSyncForDevice(
                    ws,
                    db,
                    { ...existingDev, controller_id: existingDev.controller_id || controllerId },
                    controllerId,
                  );
                  const replayLockUntil = recentAutomationReplayMap.get(existingDev.id) || 0;
                  if (!replayed && Date.now() > replayLockUntil) {
                    const currState = JSON.parse(existingDev.state || "{}");
                    const isDiff = Object.keys(incomingState).some(
                      (k) => currState[k] !== incomingState[k],
                    );
                    if (isDiff) {
                      const merged = { ...currState, ...incomingState };
                      db.prepare(
                        "UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                      ).run(JSON.stringify(merged), existingDev.id);
                      broadcastToAll(
                        {
                          type: "device-update",
                          deviceId: existingDev.id,
                          state: merged,
                          controllerId: existingDev.controller_id || controllerId,
                          triggeredBy: "esp32",
                          timestamp: Date.now(),
                        },
                        true,
                      );
                    }
                  }
                }
              } catch (initErr) {
                console.error(`[WS] Error syncing device-init for ${targetDevId}:`, initErr);
              }
            });

            try {
              ws.send(
                JSON.stringify({
                  type: "time-sync",
                  epoch: Math.floor(Date.now() / 1000),
                  tzOffset: resolveControllerTzOffset(db, controllerId),
                }),
              );
            } catch (tsErr) {}
          } else if (data.type === "device-update") {
            const db = getDb();
            const parsedPin = toNumericPin(data.pin);
            const numericPin = Number.isNaN(parsedPin) ? null : parsedPin;
            let existing = null;

            if (numericPin !== null) {
              existing = db
                .prepare(
                  "SELECT id, name, type, pin, state, controller_id FROM devices WHERE pin = ? AND (controller_id = ? OR controller_id = '' OR controller_id IS NULL OR controller_id = 'all') ORDER BY CASE WHEN controller_id = ? THEN 0 ELSE 1 END LIMIT 1",
                )
                .get(numericPin, controllerId, controllerId);
            }
            if (!existing && data.deviceId) {
              const targetId =
                controllerId && controllerId !== "esp32-1"
                  ? `${controllerId}_${data.deviceId}`
                  : data.deviceId;
              existing =
                db.prepare("SELECT id, name, type, pin, state, controller_id FROM devices WHERE id = ?").get(targetId) ||
                db.prepare("SELECT id, name, type, pin, state, controller_id FROM devices WHERE id = ?").get(data.deviceId);
            }

            if (existing && data.state && typeof data.state === "object") {
              const currState = JSON.parse(existing.state || "{}");
              const nextPatch = { ...data.state };
              if (
                (existing.type === "boom-gate" || existing.type === "rolling-door") &&
                nextPatch.status === undefined &&
                (nextPatch.degree !== undefined || nextPatch.on !== undefined)
              ) {
                const isOpen =
                  typeof nextPatch.degree === "number"
                    ? nextPatch.degree > 0
                    : Boolean(nextPatch.on);
                nextPatch.status = isOpen ? "opened" : "closed";
              }
              const merged = { ...currState, ...nextPatch };
              const isDiff = Object.keys(nextPatch).some((k) => currState[k] !== merged[k]);
              if (isDiff) {
                db.prepare(
                  "UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                ).run(JSON.stringify(merged), existing.id);

                try {
                  const stateDesc = Object.entries(nextPatch)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(", ");
                  db.prepare(
                    "INSERT INTO logs (user_id, username, action, device_id, device_name, details) VALUES (?, ?, ?, ?, ?, ?)",
                  ).run(
                    null,
                    `ESP32 (${controllerId})`,
                    "device-update",
                    existing.id,
                    existing.name,
                    `Hardware state changed (${stateDesc})`,
                  );
                } catch (logErr) {}

                broadcastToAll(
                  {
                    type: "device-update",
                    deviceId: existing.id,
                    state: merged,
                    controllerId: existing.controller_id || controllerId,
                    triggeredBy: "esp32",
                    timestamp: Date.now(),
                  },
                  true,
                );
              }
            }
          } else if (data.type === "state-report") {
            let normalizedId = data.deviceId;
            if (normalizedId === "light1") normalizedId = "light-1";
            else if (normalizedId === "light2") normalizedId = "light-2";
            else if (normalizedId === "light3") normalizedId = "light-3";
            else if (normalizedId === "light4") normalizedId = "light-4";
            else if (normalizedId === "light5") normalizedId = "light-5";
            else if (normalizedId === "party") normalizedId = "party-light";
            else if (normalizedId === "gate" || normalizedId === "boomgate")
              normalizedId = "boom-gate";
            else if (
              normalizedId === "relay14" ||
              normalizedId === "switch-hold-relay"
            )
              normalizedId = "relay-14";
            else if (normalizedId === "ldr-relay") normalizedId = "relay-ldr";
            else if (normalizedId === "sound-relay")
              normalizedId = "relay-sound";

            const db = getDb();
            if (normalizedId === "all_lights" || normalizedId === "all") {
              const lights = db
                .prepare(
                  "SELECT id, state, controller_id FROM devices WHERE type = 'light'",
                )
                .all();
              lights.forEach((l) => {
                const currState = JSON.parse(l.state || "{}");
                const keys = Object.keys(data.state || {});
                const isDiff =
                  keys.length === 0 ||
                  keys.some((k) => currState[k] !== data.state[k]);
                if (isDiff) {
                  const merged = { ...currState, ...data.state };
                  db.prepare(
                    "UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                  ).run(JSON.stringify(merged), l.id);
                  broadcastToAll(
                    {
                      type: "device-update",
                      deviceId: l.id,
                      state: merged,
                      controllerId: l.controller_id || controllerId,
                      triggeredBy: "device",
                      timestamp: Date.now(),
                    },
                    true,
                  );
                }
              });
            } else {
              // Find matching device:
              let targetDevId =
                controllerId && controllerId !== "esp32-1"
                  ? `${controllerId}_${normalizedId}`
                  : normalizedId;
              let existing = db
                .prepare(
                  "SELECT id, name, type, pin, state, controller_id FROM devices WHERE id = ?",
                )
                .get(targetDevId);
              if (!existing) {
                existing = db
                  .prepare(
                    "SELECT id, name, type, pin, state, controller_id FROM devices WHERE id = ?",
                  )
                  .get(normalizedId);
                if (existing) targetDevId = existing.id;
              }
              if (!existing && controllerId) {
                existing = db
                  .prepare(
                    "SELECT id, name, type, pin, state, controller_id FROM devices WHERE (id = ? OR id = ?) AND controller_id = ?",
                  )
                  .get(
                    normalizedId,
                    `${controllerId}_${normalizedId}`,
                    controllerId,
                  );
                if (existing) targetDevId = existing.id;
              }

              if (existing) {
                const currState = JSON.parse(existing.state || "{}");
                const keys = Object.keys(data.state || {});
                const isDiff =
                  keys.length === 0 ||
                  keys.some((k) => currState[k] !== data.state[k]);
                const merged = { ...currState, ...data.state };

                if (isDiff) {
                  db.prepare(
                    "UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                  ).run(JSON.stringify(merged), targetDevId);

                  try {
                    const stateDesc = Object.entries(merged)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(", ");
                    db.prepare(
                      "INSERT INTO logs (user_id, username, action, device_id, device_name, details) VALUES (?, ?, ?, ?, ?, ?)",
                    ).run(
                      null,
                      `ESP32 (${controllerId})`,
                      "device-update",
                      targetDevId,
                      existing.name,
                      `Hardware state changed (${stateDesc})`,
                    );
                  } catch (logErr) {}

                  broadcastToAll(
                    {
                      type: "device-update",
                      deviceId: targetDevId,
                      state: merged,
                      controllerId: existing.controller_id || controllerId,
                      triggeredBy: "device",
                      timestamp: Date.now(),
                    },
                    true,
                  );
                }
              } else {
                // Auto-provision newly discovered device on the fly!
                const defaultName = `${normalizedId} (${controllerId})`;
                const defaultType = normalizedId.includes("gate")
                  ? "boom-gate"
                  : "light";
                const defaultPin = null;
                const defaultState = JSON.stringify(data.state || {});
                db.prepare(
                  "INSERT INTO devices (id, name, type, pin, state, controller_id) VALUES (?, ?, ?, ?, ?, ?)",
                ).run(
                  targetDevId,
                  defaultName,
                  defaultType,
                  defaultPin,
                  defaultState,
                  controllerId,
                );

                broadcastToAll(
                  {
                    type: "devices-changed",
                    action: "create",
                    device: {
                      id: targetDevId,
                      name: defaultName,
                      type: defaultType,
                      pin: defaultPin,
                      state: data.state || {},
                      controller_id: controllerId,
                      controller_name: controllerObj
                        ? controllerObj.name
                        : controllerId,
                      automation: null,
                    },
                  },
                  true,
                );
              }
            }
          } else if (
            data.type === "slot-update" ||
            data.type === "parking-slot-report"
          ) {
            const db = getDb();
            const parsedPin = toNumericPin(data.pin);
            const numericPin = Number.isNaN(parsedPin) ? null : parsedPin;
            const rawSlotId = data.slotId || data.id || (numericPin !== null ? `pin-${numericPin}` : "");
            if (!rawSlotId && numericPin === null) return;

            let targetSlotId =
              controllerId && controllerId !== "esp32-1"
                ? `${controllerId}_${rawSlotId}`
                : rawSlotId;
            let existingSlot = null;

            if (numericPin !== null) {
              const candidateSlots = db
                .prepare(
                  "SELECT id, name, sensor_pin, sensor_type, occupied, controller_id FROM parking_slots WHERE controller_id = ? OR controller_id = '' OR controller_id IS NULL OR controller_id = 'all' ORDER BY CASE WHEN controller_id = ? THEN 0 ELSE 1 END, id ASC",
                )
                .all(controllerId, controllerId);
              existingSlot = candidateSlots.find((s) =>
                parsePinTokens(s.sensor_pin || "").tokens.includes(numericPin),
              );
              if (existingSlot) targetSlotId = existingSlot.id;
            }

            if (!existingSlot && (data.slotId || data.id)) {
              existingSlot = db
                .prepare(
                  "SELECT id, name, sensor_pin, sensor_type, occupied, controller_id FROM parking_slots WHERE id = ?",
                )
                .get(targetSlotId);
              if (!existingSlot) {
                existingSlot = db
                  .prepare(
                    "SELECT id, name, sensor_pin, sensor_type, occupied, controller_id FROM parking_slots WHERE id = ?",
                  )
                  .get(rawSlotId);
                if (existingSlot) targetSlotId = existingSlot.id;
              }
              if (!existingSlot && controllerId) {
                existingSlot = db
                  .prepare(
                    "SELECT id, name, sensor_pin, sensor_type, occupied, controller_id FROM parking_slots WHERE (id = ? OR id = ?) AND controller_id = ?",
                  )
                  .get(rawSlotId, `${controllerId}_${rawSlotId}`, controllerId);
                if (existingSlot) targetSlotId = existingSlot.id;
              }
            }

            const occupiedVal = data.occupied ? 1 : 0;

            if (existingSlot) {
              // Update only if occupied state changed
              if (existingSlot.occupied !== occupiedVal) {
                db.prepare(
                  "UPDATE parking_slots SET occupied = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                ).run(occupiedVal, targetSlotId);

                try {
                  const bayStatus = occupiedVal === 1 ? 'Occupied 🚗' : 'Available 🟢';
                  db.prepare(
                    "INSERT INTO logs (user_id, username, action, device_id, device_name, details) VALUES (?, ?, ?, ?, ?, ?)",
                  ).run(
                    null,
                    `Sensor (${existingSlot.sensor_type || 'switch'})`,
                    "slot-update",
                    targetSlotId,
                    existingSlot.name,
                    `Bay status changed to ${bayStatus}`,
                  );
                } catch (logErr) {}

                const allSlots = db
                  .prepare("SELECT * FROM parking_slots ORDER BY id ASC")
                  .all();
                const total = allSlots.length;
                const occupiedCount = allSlots.filter(
                  (s) => s.occupied === 1,
                ).length;
                const available = Math.max(0, total - occupiedCount);
                const stats = {
                  total,
                  occupied: occupiedCount,
                  available,
                  isFull: total > 0 && available === 0,
                };

                broadcastToAll(
                  {
                    type: "slot-update",
                    slotId: targetSlotId,
                    occupied: Boolean(data.occupied),
                    stats,
                    controllerId: existingSlot.controller_id || controllerId,
                    triggeredBy: "esp32",
                    timestamp: Date.now(),
                  },
                  true,
                );
              }
            } else {
              // Auto-provision newly discovered parking slot on the fly!
              const slotName = `${rawSlotId.replace("-", " ").toUpperCase()} (${controllerId})`;
              db.prepare(
                "INSERT INTO parking_slots (id, name, sensor_pin, sensor_type, occupied, controller_id) VALUES (?, ?, ?, ?, ?, ?)",
              ).run(
                targetSlotId,
                slotName,
                "",
                "switch",
                occupiedVal,
                controllerId,
              );

              const allSlots = db
                .prepare("SELECT * FROM parking_slots ORDER BY id ASC")
                .all();
              const total = allSlots.length;
              const occupiedCount = allSlots.filter(
                (s) => s.occupied === 1,
              ).length;
              const available = Math.max(0, total - occupiedCount);
              const stats = {
                total,
                occupied: occupiedCount,
                available,
                isFull: total > 0 && available === 0,
              };

              broadcastToAll(
                {
                  type: "slots-changed",
                  action: "create",
                  slot: {
                    id: targetSlotId,
                    name: slotName,
                    sensor_pin: "",
                    sensor_type: "switch",
                    occupied: Boolean(data.occupied),
                    controller_id: controllerId,
                    controller_name: controllerObj
                      ? controllerObj.name
                      : controllerId,
                  },
                  stats,
                  timestamp: Date.now(),
                },
                true,
              );
            }
          }
        } catch (e) {
          console.error("Device message parse error", e);
        }
      });

      ws.on("close", () => {
        console.log(`[WS] ESP32 Controller "${controllerId}" disconnected.`);
        if (controllerClients.get(controllerId) === controllerObj) {
          controllerClients.delete(controllerId);
          turnOffDevicesForController(controllerId);
          broadcastDeviceStatus();
        }
      });

      ws.on("error", (err) => {
        console.error(
          `[WS] ESP32 Controller "${controllerId}" error:`,
          err.message,
        );
        try {
          ws.close();
        } catch (e) {}
      });
    } else {
      // ---- Web Client ----
      const url = new URL(req.url, `http://${req.headers.host}`);
      const token = url.searchParams.get("token");
      if (!token) {
        ws.close(1008, "Token required");
        return;
      }

      try {
        const user = jwt.verify(
          token,
          process.env.JWT_SECRET || "fallback_secret",
        );
        ws.user = user;
        webClients.add(ws);

        // Send initial state to web client
        const db = getDb();
        const { getAutomation } = require("./automation");
        const { DeviceModel, ParkingSlotModel } = require("./models");
        const parsed = DeviceModel.findAllWithControllers(db, getAutomation);
        const parsedSlots = ParkingSlotModel.findAllWithControllers(db);
        const parkingStats = ParkingSlotModel.computeStats(parsedSlots);
        const emergencyRow = db
          .prepare(
            "SELECT value FROM system_settings WHERE key = 'emergency_mode'",
          )
          .get();
        const emergencyMode = emergencyRow ? emergencyRow.value : "normal";

        ws.send(
          JSON.stringify({
            type: "init-state",
            devices: parsed,
            deviceStatus: getDeviceStatus(),
            controllers: getControllersStatusList(),
            parking: { slots: parsedSlots, stats: parkingStats },
            emergency: { mode: emergencyMode },
          }),
        );

        ws.on("message", (message) => {
          try {
            const data = JSON.parse(message);
            if (data.type === "device-update") {
              const db = getDb();
              db.prepare(
                "UPDATE devices SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
              ).run(JSON.stringify(data.state), data.deviceId);

              broadcastDeviceUpdate(
                data.deviceId,
                data.state,
                ws.user.username,
              );
            }
          } catch (e) {
            console.error("Web client message error", e);
          }
        });

        ws.on("close", () => {
          webClients.delete(ws);
        });
      } catch (err) {
        ws.close(1008, "Invalid token");
      }
    }
  });

  // Check each controller heartbeat independently
  setInterval(() => {
    const now = Date.now();
    let changed = false;
    controllerClients.forEach((controller, id) => {
      if (now - controller.lastSeen > HEARTBEAT_TIMEOUT) {
        console.warn(
          `[WS] Controller "${id}" heartbeat timed out (${now - controller.lastSeen}ms). Disconnecting...`,
        );
        try {
          controller.ws.terminate();
        } catch (e) {}
        controllerClients.delete(id);
        changed = true;
        turnOffDevicesForController(id);
      }
    });
    if (changed) {
      broadcastDeviceStatus();
    }
  }, 5000);
}

module.exports = {
  setupWebSocket,
  broadcastDeviceUpdate,
  broadcastToAll,
  broadcastDeviceStatus,
  getDeviceStatus,
  setDeviceStatus,
  getControllersStatusList,
  isControllerOnlineForDevice,
  getEsp32Status: getDeviceStatus,
  setEsp32Status: setDeviceStatus,
};
