import { useState, useEffect, useContext, useCallback, useRef } from "react";
import { AuthContext, WebSocketContext } from "../App";
import { getDevices, getEmergencyStatus, getParkingSlots, updateDevice } from "../api";
import Navbar from "../components/Navbar";
import DeviceCard from "../components/DeviceCard";
import AdminPanel from "../components/AdminPanel";
import ActivityLog from "../components/ActivityLog";
import NotificationCenter from "../components/NotificationCenter";
import ChangePasswordModal from "../components/ChangePasswordModal";
// import AddComponentModal from "../components/AddComponentModal";
import ReportModal from "../components/ReportModal";
// import EmergencyBar from "../components/EmergencyBar";
import ParkingFloor from "../components/ParkingFloor";
import {
  LayoutGrid,
  Users,
  Clock,
  Loader2,
  // Plus,
  WifiOff,
  Car,
  Cpu,
  Lightbulb,
} from "lucide-react";
import toast from "react-hot-toast";

export default function DashboardPage() {
  const { user } = useContext(AuthContext);
  const { controllers = [] } = useContext(WebSocketContext);
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("controls");
  const [notifications, setNotifications] = useState([]);
  const [notifOpen, setNotifOpen] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  // const [addComponentOpen, setAddComponentOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [batchLightsLoading, setBatchLightsLoading] = useState(false);

  // Priority 1: Emergency System State
  const [emergencyState, setEmergencyState] = useState({ mode: "normal" });

  // Priority 2: Parking Slots & Capacity State
  const [parkingSlots, setParkingSlots] = useState([]);
  const [parkingStats, setParkingStats] = useState({
    total: 0,
    occupied: 0,
    available: 0,
    isFull: false,
  });

  const audioCtxRef = useRef(null);
  const lastNotifRef = useRef({});
  const deviceStatesRef = useRef({});
  const deviceNamesRef = useRef({});

  // Fetch devices on mount
  const fetchDevices = useCallback(async () => {
    try {
      const data = await getDevices();
      const devList = data.devices || [];
      devList.forEach((d) => {
        deviceStatesRef.current[d.id] = { ...(d.state || {}) };
        deviceNamesRef.current[d.id] = d.name || d.id;
      });
      setDevices(devList);
    } catch (err) {
      toast.error("Failed to load devices");
    } finally {
      setLoading(false);
    }
  }, []);

  // Fetch emergency & parking data
  const fetchEmergencyAndParking = useCallback(async () => {
    try {
      const [emData, pkData] = await Promise.all([
        getEmergencyStatus().catch(() => null),
        getParkingSlots().catch(() => null),
      ]);
      if (emData) setEmergencyState(emData);
      if (pkData) {
        setParkingSlots(pkData.slots || []);
        setParkingStats(
          pkData.stats || {
            total: 0,
            occupied: 0,
            available: 0,
            isFull: false,
          },
        );
      }
    } catch (e) {
      console.error("Failed to fetch emergency / parking data", e);
    }
  }, []);

  useEffect(() => {
    fetchDevices();
    fetchEmergencyAndParking();

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        fetchDevices();
        fetchEmergencyAndParking();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [fetchDevices, fetchEmergencyAndParking]);

  // Play notification sound using Web Audio API
  const playNotifSound = useCallback(() => {
    if (!soundEnabled) return;
    try {
      if (!audioCtxRef.current) {
        audioCtxRef.current = new (
          window.AudioContext || window.webkitAudioContext
        )();
      }
      const ctx = audioCtxRef.current;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(800, ctx.currentTime);
      osc.frequency.setValueAtTime(600, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.1, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.3);
    } catch (e) {
      /* audio not available */
    }
  }, [soundEnabled]);

  // Send browser notification
  const sendBrowserNotif = useCallback((title, body) => {
    if (Notification.permission === "granted") {
      new Notification(title, { body, icon: "/logo.jpg" });
    }
  }, []);

  // Request notification permission on mount
  useEffect(() => {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission();
    }
  }, []);

  // Listen for WebSocket messages
  useEffect(() => {
    const handler = (e) => {
      const data = e.detail;

      if (data.type === "init-state") {
        const devList = data.devices || [];
        devList.forEach((d) => {
          deviceStatesRef.current[d.id] = { ...(d.state || {}) };
          deviceNamesRef.current[d.id] = d.name || d.id;
        });
        setDevices(devList);
        if (data.emergency) setEmergencyState(data.emergency);
        if (data.parking) {
          setParkingSlots(data.parking.slots || []);
          setParkingStats(
            data.parking.stats || {
              total: 0,
              occupied: 0,
              available: 0,
              isFull: false,
            },
          );
        }
      }

      if (data.type === "device-update") {
        const devId = data.deviceId;
        const incomingState = data.state || {};
        const prevState = deviceStatesRef.current[devId];

        // 1. Strict status change detection: only trigger notification if an actual key changed value!
        let statusChanged = false;
        if (!prevState) {
          // First time seeing this device state, register baseline without sending notification
          deviceStatesRef.current[devId] = { ...incomingState };
        } else {
          for (const key of Object.keys(incomingState)) {
            if (prevState[key] !== incomingState[key]) {
              statusChanged = true;
              break;
            }
          }
        }

        // Always update deviceStatesRef with latest merged state
        deviceStatesRef.current[devId] = {
          ...(deviceStatesRef.current[devId] || {}),
          ...incomingState,
        };

        // Update device state in UI
        setDevices((prev) =>
          prev.map((d) =>
            d.id === devId
              ? { ...d, state: { ...d.state, ...incomingState } }
              : d,
          ),
        );

        // 2. Only send notification once when status ACTUALLY changes and was triggered by external action!
        if (
          statusChanged &&
          data.triggeredBy &&
          data.triggeredBy !== user?.username
        ) {
          const devName = deviceNamesRef.current[devId] || devId;

          let stateDesc = "";
          if (incomingState.on !== undefined) {
            stateDesc = incomingState.on ? "turned ON" : "turned OFF";
          } else if (incomingState.status !== undefined) {
            stateDesc = `is now ${incomingState.status.toUpperCase()}`;
          } else {
            stateDesc = Object.entries(incomingState)
              .map(([k, v]) => `${k}: ${v}`)
              .join(", ");
          }

          const message = `${devName} ${stateDesc}`;
          const now = Date.now();
          const dedupKey = `${devId}-${stateDesc}`;
          const lastTime = lastNotifRef.current[dedupKey] || 0;

          // Prevent duplicate burst within 3000ms
          if (now - lastTime > 3000) {
            lastNotifRef.current[dedupKey] = now;

            // Add to notification list
            const notif = {
              deviceId: devId,
              message,
              triggeredBy: data.triggeredBy,
              timestamp: data.timestamp || now,
              read: false,
            };
            setNotifications((prev) => [notif, ...prev].slice(0, 50));

            toast(message, {
              id: dedupKey,
              icon: devId?.includes("light")
                ? "💡"
                : devId === "boom-gate"
                  ? "🚧"
                  : devId === "rolling-door"
                    ? "🚪"
                    : "🎉",
              duration: 3500,
            });
            playNotifSound();
            sendBrowserNotif(
              "Floor Management",
              `${data.triggeredBy}: ${message}`,
            );
          }
        }
      }

      if (data.type === "automation-update") {
        setDevices((prev) =>
          prev.map((d) =>
            d.id === data.deviceId ? { ...d, automation: data.automation } : d,
          ),
        );
      }

      if (data.type === "devices-changed") {
        if (data.action === "create") {
          deviceStatesRef.current[data.device.id] = { ...(data.device.state || {}) };
          deviceNamesRef.current[data.device.id] = data.device.name || data.device.id;
          setDevices((prev) => [
            ...prev.filter((d) => d.id !== data.device.id),
            data.device,
          ]);
        } else if (data.action === "update") {
          deviceNamesRef.current[data.device.id] = data.device.name || data.device.id;
          setDevices((prev) =>
            prev.map((d) =>
              d.id === data.device.id ? { ...d, ...data.device } : d,
            ),
          );
        } else if (data.action === "delete") {
          delete deviceStatesRef.current[data.deviceId];
          delete deviceNamesRef.current[data.deviceId];
          setDevices((prev) => prev.filter((d) => d.id !== data.deviceId));
        }
      }

      if (data.type === "device-status" || data.type === "esp32-status") {
        // device status is handled in App.jsx context
      }

      if (data.type === "new-report") {
        window.dispatchEvent(new CustomEvent("report-event", { detail: data }));
        if (
          (user?.role === "admin" || user?.role === "superadmin") &&
          data.report?.username !== user?.username
        ) {
          const now = Date.now();
          const dedupKey = `new-report-${data.report?.id}`;
          const lastTime = lastNotifRef.current[dedupKey] || 0;

          if (now - lastTime > 2500) {
            lastNotifRef.current[dedupKey] = now;
            const notif = {
              deviceId: "report",
              message: `⚠️ New Report: "${data.report?.title}" by ${data.report?.username}`,
              triggeredBy: data.report?.username,
              timestamp: data.timestamp || now,
              read: false,
            };
            setNotifications((prev) => [notif, ...prev].slice(0, 50));
            toast(
              `⚠️ New Report: "${data.report?.title}" by ${data.report?.username}`,
              {
                id: dedupKey,
                duration: 6000,
                icon: "⚠️",
              },
            );
            playNotifSound();
            sendBrowserNotif(
              "Floor Management - New Report",
              `${data.report?.username}: ${data.report?.title}`,
            );
          }
        }
      }

      if (data.type === "report-status-update") {
        window.dispatchEvent(new CustomEvent("report-event", { detail: data }));
        const isMyReport =
          user?.id === data.report?.user_id ||
          user?.username === data.report?.username;
        const statusLabel =
          data.report?.status === "resolved"
            ? "RESOLVED"
            : data.report?.status === "in_progress"
              ? "IN PROGRESS"
              : "PENDING";
        if (isMyReport) {
          const now = Date.now();
          const dedupKey = `report-status-${data.report?.id}-${data.report?.status}`;
          const lastTime = lastNotifRef.current[dedupKey] || 0;

          if (now - lastTime > 2500) {
            lastNotifRef.current[dedupKey] = now;
            const notif = {
              deviceId: "report",
              message: `📋 Report "${data.report?.title}" status is now ${statusLabel}`,
              triggeredBy: "Admin",
              timestamp: data.timestamp || now,
              read: false,
            };
            setNotifications((prev) => [notif, ...prev].slice(0, 50));
            toast.success(
              `📋 Report "${data.report?.title}" is now ${statusLabel}!`,
              {
                id: dedupKey,
                duration: 6000,
                icon: "🔔",
              },
            );
            playNotifSound();
            sendBrowserNotif(
              "Floor Management - Report Updated",
              `"${data.report?.title}" is now ${statusLabel}`,
            );
          }
        }
      }

      if (data.type === "report-deleted") {
        window.dispatchEvent(new CustomEvent("report-event", { detail: data }));
      }

      // Priority 1: Emergency System Events
      if (data.type === "emergency-alert") {
        setEmergencyState({
          mode: data.mode,
          triggeredBy: data.triggeredBy,
          timestamp: data.timestamp,
        });
        toast.error(
          data.mode === "evacuate"
            ? `🚨 EMERGENCY EVACUATION TRIGGERED by ${data.triggeredBy}!`
            : `🔒 MASTER LOCKDOWN ACTIVATED by ${data.triggeredBy}!`,
          { duration: 8000 },
        );
        playNotifSound();
        sendBrowserNotif(
          "Floor Management - EMERGENCY ALERT",
          data.mode === "evacuate"
            ? "EVACUATION PROTOCOL ACTIVE"
            : "MASTER LOCKDOWN ACTIVE",
        );
      }

      if (data.type === "emergency-cleared") {
        setEmergencyState({
          mode: "normal",
          clearedBy: data.clearedBy,
          timestamp: data.timestamp,
        });
        toast.success(
          `✅ Emergency status cleared by ${data.clearedBy}. Normal operation resumed.`,
        );
      }

      // Priority 2: Parking Slot Real-Time Telemetry
      if (data.type === "slot-update") {
        setParkingSlots((prev) =>
          prev.map((s) =>
            s.id === data.slotId ? { ...s, occupied: data.occupied } : s,
          ),
        );
        if (data.stats) setParkingStats(data.stats);
      }

      if (data.type === "slots-changed") {
        if (data.action === "create" && data.slot) {
          setParkingSlots((prev) => [
            ...prev.filter((s) => s.id !== data.slot.id),
            data.slot,
          ]);
        } else if (data.action === "delete" && data.slotId) {
          setParkingSlots((prev) => prev.filter((s) => s.id !== data.slotId));
        }
        if (data.stats) setParkingStats(data.stats);
      }
    };

    window.addEventListener("ws-message", handler);
    return () => window.removeEventListener("ws-message", handler);
  }, [user, playNotifSound, sendBrowserNotif]);

  const handleBatchLights = async (on) => {
    const lightDevices = devices.filter((d) => d.type === "light" && !d.disabled);
    if (lightDevices.length === 0) {
      toast.error("No active light devices available");
      return;
    }
    setBatchLightsLoading(true);
    try {
      const results = await Promise.allSettled(
        lightDevices.map((d) => updateDevice(d.id, { on })),
      );
      const succeeded = results.filter((r) => r.status === "fulfilled").length;
      const failed = results.length - succeeded;
      await fetchDevices();
      if (failed === 0) {
        toast.success(`Turned ${on ? "ON" : "OFF"} all ${succeeded} lights`);
      } else if (succeeded > 0) {
        toast.success(`Turned ${on ? "ON" : "OFF"} ${succeeded} lights (${failed} failed)`);
      } else {
        const firstErr = results.find((r) => r.status === "rejected")?.reason?.message;
        toast.error(firstErr || "Failed to update lights");
      }
    } finally {
      setBatchLightsLoading(false);
    }
  };

  const isStaff =
    user?.role === "admin" ||
    user?.role === "superadmin" ||
    user?.username === "admin" ||
    user?.username === "superadmin";

  const tabs = [
    { id: "controls", label: "Controls", icon: LayoutGrid },
    {
      id: "parking",
      label: "Parking",
      icon: Car,
      badge:
        parkingStats.total > 0
          ? parkingStats.isFull
            ? "FULL"
            : `${parkingStats.available} Free`
          : null,
      mobileBadge:
        parkingStats.total > 0
          ? parkingStats.isFull
            ? "!"
            : `${parkingStats.available}`
          : null,
      badgeColor: parkingStats.isFull
        ? "bg-red-500/20 text-red-400 border-red-500/30"
        : "bg-emerald-500/20 text-emerald-400 border-emerald-500/30",
    },
    ...(isStaff ? [{ id: "admin", label: "Admin", icon: Users }] : []),
    { id: "logs", label: "Logs", icon: Clock },
  ];

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-slate-100 transition-colors">
      <Navbar
        notifications={notifications}
        onBellClick={() => {
          setNotifOpen(true);
          setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
        }}
        onChangePassword={() => setPasswordModalOpen(true)}
        onReportIssue={() => setReportOpen(true)}
      />

      {/* Main content */}
      <main className="max-w-7xl mx-auto px-4 pt-20 pb-24 md:pb-8">
        {/* Priority 1: Emergency Protocols Bar & Alarm Overlay */}
        {/* <EmergencyBar
          emergencyState={emergencyState}
          onEmergencyChange={setEmergencyState}
        /> */}

        {/* Tab navigation (desktop) */}
        <div className="hidden md:flex items-center gap-1 mb-6 bg-white dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700/50 rounded-xl p-1 w-fit shadow-sm">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-2 px-5 py-2.5 rounded-lg text-sm font-medium transition-all duration-200 ${
                activeTab === tab.id
                  ? "bg-cyan-50 text-cyan-700 dark:bg-cyan-500/15 dark:text-cyan-400 shadow-sm"
                  : "text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-700/50"
              }`}
            >
              <tab.icon className="w-4 h-4" />
              <span>{tab.label}</span>
              {tab.badge && (
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${tab.badgeColor}`}
                >
                  {tab.badge}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Content */}
        {loading ? (
          <div className="flex items-center justify-center py-24">
            <Loader2 className="w-10 h-10 text-cyan-500 animate-spin" />
          </div>
        ) : (
          <>
            {activeTab === "controls" && (
              <div className="space-y-6">
                {/* Header with All Lights ON/OFF buttons */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                    Components ({devices.length})
                  </h3>
                  <div className="flex items-center gap-2">
                    {devices.some((d) => d.type === "light") && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleBatchLights(true)}
                          disabled={batchLightsLoading || (user?.role !== "superadmin" && user?.can_control === false)}
                          className="flex items-center gap-1.5 px-3.5 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-xl text-xs font-semibold shadow-lg shadow-amber-500/20 active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <Lightbulb className="w-3.5 h-3.5" />
                          All Lights ON
                        </button>
                        <button
                          type="button"
                          onClick={() => handleBatchLights(false)}
                          disabled={batchLightsLoading || (user?.role !== "superadmin" && user?.can_control === false)}
                          className="flex items-center gap-1.5 px-3.5 py-2 bg-slate-700 hover:bg-slate-600 text-slate-100 rounded-xl text-xs font-semibold shadow-sm active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <Lightbulb className="w-3.5 h-3.5" />
                          All Lights OFF
                        </button>
                      </>
                    )}
                    {/* {(user?.role === "admin" || user?.role === "superadmin") && (
                      <button
                        type="button"
                        onClick={() => setAddComponentOpen(true)}
                        className="flex items-center gap-1.5 px-3.5 py-2 bg-cyan-600 hover:bg-cyan-500 text-white rounded-xl text-xs font-semibold shadow-lg shadow-cyan-500/20 active:scale-95 transition-all"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add Component
                      </button>
                    )} */}
                  </div>
                </div>

                {/* Device grid */}
                {devices.length === 0 ? (
                  <div className="bg-white dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700/50 rounded-2xl p-10 text-center space-y-2">
                    <Cpu className="w-10 h-10 text-slate-400 dark:text-slate-500 mx-auto" />
                    <h3 className="text-base font-semibold text-slate-800 dark:text-slate-200">
                      No Devices Registered
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                      Connect an ESP32 controller to register its hardware components automatically, or add a component manually.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 min-w-0 items-stretch">
                    {devices.map((device) => (
                      <DeviceCard
                        key={device.id}
                        device={device}
                        onUpdate={fetchDevices}
                        isParkingFull={parkingStats.isFull}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeTab === "parking" && (
              <div className="space-y-6">
                <ParkingFloor
                  slots={parkingSlots}
                  stats={parkingStats}
                  onSlotUpdated={(slot, stats) => {
                    setParkingSlots((prev) =>
                      prev.map((s) => (s.id === slot.id ? slot : s)),
                    );
                    if (stats) setParkingStats(stats);
                  }}
                  onSlotRemoved={(slotId, stats) => {
                    setParkingSlots((prev) =>
                      prev.filter((s) => s.id !== slotId),
                    );
                    if (stats) setParkingStats(stats);
                  }}
                  onSlotAdded={(slot, stats) => {
                    setParkingSlots((prev) => [...prev, slot]);
                    if (stats) setParkingStats(stats);
                  }}
                />
              </div>
            )}

            {activeTab === "admin" && isStaff && <AdminPanel />}

            {activeTab === "logs" && <ActivityLog />}
          </>
        )}
      </main>

      {/* Mobile bottom tabs */}
      <div className="fixed bottom-0 left-0 right-0 md:hidden bg-slate-900/95 backdrop-blur-md border-t border-slate-800 z-40 shadow-lg">
        <div className="flex items-center justify-between px-2 py-1.5 max-w-md mx-auto">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`relative flex flex-col items-center justify-center flex-1 py-1 px-1 rounded-xl transition-all duration-150 min-w-0 ${
                activeTab === tab.id
                  ? "text-cyan-400 font-semibold"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <div className="relative inline-flex items-center justify-center">
                <tab.icon className="w-5 h-5 flex-shrink-0" />
                {(tab.mobileBadge || tab.badge) && (
                  <span
                    className={`absolute -top-1 -right-2.5 text-[9px] font-bold min-w-[15px] h-[15px] px-1 rounded-full border flex items-center justify-center leading-none shadow-sm ${tab.badgeColor}`}
                  >
                    {tab.mobileBadge || tab.badge}
                  </span>
                )}
              </div>
              <span className="text-[10px] tracking-tight mt-1 block truncate max-w-full">
                {tab.label}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Notification panel */}
      <NotificationCenter
        notifications={notifications}
        isOpen={notifOpen}
        onClose={() => setNotifOpen(false)}
        onClear={() => setNotifications([])}
        soundEnabled={soundEnabled}
        onToggleSound={() => setSoundEnabled(!soundEnabled)}
      />

      {/* Change Password Modal */}
      <ChangePasswordModal
        isOpen={passwordModalOpen}
        onClose={() => setPasswordModalOpen(false)}
      />

      {/* Add Component Modal */}
      {/* <AddComponentModal
        isOpen={addComponentOpen}
        onClose={() => setAddComponentOpen(false)}
      /> */}

      {/* Report Modal */}
      <ReportModal isOpen={reportOpen} onClose={() => setReportOpen(false)} />
    </div>
  );
}
