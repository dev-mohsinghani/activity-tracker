"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("tracker", {
  // The renderer is context-isolated (no Node `process`), so surface the
  // platform here where Node globals are available. renderer.js must use
  // window.tracker.platform instead of process.platform.
  platform: process.platform,
  takeScreenshot: () => ipcRenderer.invoke("take-screenshot"),
  // Work waiting to be sent (eventQueue.js, pictureStore.js).
  queueAdd: (uid, items) => ipcRenderer.invoke("queue-add", uid, items),
  queueStatus: (uid) => ipcRenderer.invoke("queue-status", uid),
  queueChecked: (uid, diff) => ipcRenderer.invoke("queue-checked", uid, diff),
  pictureAdd: (uid, item, files) => ipcRenderer.invoke("picture-add", uid, item, files),
  sendUnsent: (request) => ipcRenderer.invoke("send-unsent", request),
  portalTime: () => ipcRenderer.invoke("portal-time"),
  uptimeSeconds: () => ipcRenderer.sendSync("uptime"),
  getActivityContexts: (displayIds) =>
    ipcRenderer.invoke("get-activity-contexts", displayIds),
  getActivityContext: () => ipcRenderer.invoke("get-activity-context"),
  getIdleState: () => ipcRenderer.invoke("get-idle-state"),
  getIdleTime: () => ipcRenderer.invoke("get-idle-time"),
  // Open Linear tickets from the portal, signed in with the Firebase ID token.
  getLinearTickets: (idToken) => ipcRenderer.invoke("linear-tickets", idToken),
  // This week's minutes and goals for the rings, from the portal.
  getTrackerWeek: (idToken) => ipcRenderer.invoke("tracker-week", idToken),
  // Hours of the days manual time can be added to, or one of those days.
  getTrackerDay: (idToken, date) => ipcRenderer.invoke("tracker-day", idToken, date),
  getAppVersion: () => ipcRenderer.invoke("app-version"),
  storeGet: (key) => ipcRenderer.invoke("store-get", key),
  storeSet: (key, value) => ipcRenderer.invoke("store-set", key, value),
  showNotification: (title, body) =>
    ipcRenderer.invoke("show-notification", title, body),
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  quitAndInstall: () => ipcRenderer.invoke("quit-and-install"),
  checkPermissions: () => ipcRenderer.invoke("check-permissions"),
  openPermissionSettings: () => ipcRenderer.invoke("open-permission-settings"),
  openAccessibilitySettings: () =>
    ipcRenderer.invoke("open-accessibility-settings"),
  openInputMonitoringSettings: () =>
    ipcRenderer.invoke("open-input-monitoring-settings"),
  relaunchApp: () => ipcRenderer.invoke("relaunch-app"),
  getLastError: () => ipcRenderer.invoke("get-last-error"),
  readRecentLog: (maxLines) =>
    ipcRenderer.invoke("read-recent-log", maxLines),
  openLogFile: () => ipcRenderer.invoke("open-log-file"),
  logEvent: (scope, message) =>
    ipcRenderer.invoke("log-event", scope, message),
  onDiagnostic: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("diagnostic", listener);
    return () => ipcRenderer.removeListener("diagnostic", listener);
  },
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  onUpdateStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("update-status", listener);
    return () => ipcRenderer.removeListener("update-status", listener);
  },
  onPowerEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("power-monitor-event", listener);
    return () => ipcRenderer.removeListener("power-monitor-event", listener);
  },
  onWindowHidden: (callback) => ipcRenderer.on("window-hidden", () => callback()),
  onQuitAsked: (callback) => ipcRenderer.on("quit-asked", () => callback()),
  quitReady: () => ipcRenderer.send("quit-ready"),
  on: (channel, callback) => {
    const listener = (_event, ...args) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
