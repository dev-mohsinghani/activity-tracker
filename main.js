"use strict";

const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  desktopCapturer,
  Notification,
  dialog,
  nativeImage,
  powerMonitor,
  screen,
  shell,
  systemPreferences,
} = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const Store = require("electron-store");
const { autoUpdater } = require("electron-updater");
// "dev" for the Dev build (scripts/set-flavor.mjs): the separate "Activity
// Tracker Dev" app on the Dev Firebase project and Dev portal. It doesn't
// open at login, and it updates from the Dev builds only (its own update
// address, electron-builder.dev.yml).
const IS_DEV_BUILD = require("./flavor.json").flavor === "dev";
// Its own data folder (sign-in, saved session, settings), never the real
// app's: set before anything reads it (the store, the single-instance lock).
if (IS_DEV_BUILD) app.setPath("userData", path.join(app.getPath("appData"), "Activity Tracker Dev"));
const { execFile } = require("child_process");
const util = require("util");
const crypto = require("crypto");
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");
const { CognitoIdentityClient } = require("@aws-sdk/client-cognito-identity");
const {
  fromCognitoIdentityPool,
} = require("@aws-sdk/credential-provider-cognito-identity");
const execFilePromise = util.promisify(execFile);
const { EventQueue } = require("./eventQueue.js");
const { PictureStore } = require("./pictureStore.js");

const store = new Store();
const isDev = !app.isPackaged;
// Developer tools could change what the tracker sends, so the app people
// install doesn't have them. The Dev build and `npm start` do.
const HAS_DEV_TOOLS = IS_DEV_BUILD || isDev;

let mainWindow = null;
let tray = null;
let windowsApi = null;
let activeWinLoadError = null;
let updateCheckInterval = null;

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/* ─── Diagnostics logger ──────────────────────────────────────────────────
 * Lightweight, dependency-free error logger. Writes timestamped lines to
 * <userData>/logs/tracker.log (rotated at ~1MB) and keeps the most recent
 * error in memory so the renderer can surface it. Best-effort: it must never
 * throw into the caller, and it never logs image data or credentials.
 */
const LOG_MAX_BYTES = 1024 * 1024;
let logFilePath = null;
let lastError = null;
let lastLogSignature = null;
let lastLogAtMs = 0;

function getLogFilePath() {
  if (logFilePath) return logFilePath;
  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    logFilePath = path.join(logDir, "tracker.log");
  } catch (error) {
    console.error("Failed to prepare log directory:", error);
    logFilePath = null;
  }
  return logFilePath;
}

async function rotateLogIfNeeded(filePath) {
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.size > LOG_MAX_BYTES) {
      await fs.promises.rename(filePath, `${filePath}.1`);
    }
  } catch (error) {
    // File may not exist yet — nothing to rotate.
  }
}

async function logError(scope, error) {
  const message =
    error?.message || (typeof error === "string" ? error : String(error));
  lastError = { scope, message, at: new Date().toISOString() };

  // Throttle identical repeats so a persistent error can't flood the file.
  const signature = `${scope}:${message}`;
  const now = Date.now();
  if (signature === lastLogSignature && now - lastLogAtMs < 5 * 60 * 1000) {
    return;
  }
  lastLogSignature = signature;
  lastLogAtMs = now;

  const filePath = getLogFilePath();
  if (!filePath) return;
  try {
    await rotateLogIfNeeded(filePath);
    await fs.promises.appendFile(
      filePath,
      `[${lastError.at}] [${scope}] ${message}\n`,
    );
  } catch (writeError) {
    console.error("Failed to write to log file:", writeError);
  }
}

function sendDiagnostic(scope, message) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) {
    return;
  }
  mainWindow.webContents.send("diagnostic", {
    scope,
    message,
    at: new Date().toISOString(),
  });
}

// Races a promise against a timer so a wedged native/OS call (e.g. an
// AppleScript Apple Events request stuck in a TCC negotiation on an
// ad-hoc-signed build) can never hang a permission check forever.
function withTimeout(promise, ms, fallbackValue, scope) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      void logError(scope, new Error(`Timed out after ${ms}ms`));
      resolve(fallbackValue);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function sendUpdateStatus(status, detail = null) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) {
    return;
  }

  mainWindow.webContents.send("update-status", {
    status,
    detail,
  });
}

async function checkForUpdatesSafe() {
  if (isDev) return null;

  try {
    return await autoUpdater.checkForUpdates();
  } catch (error) {
    const message = error?.message || String(error);
    console.error("Auto-update check failed:", message);
    void logError("auto-update", error);
    sendUpdateStatus("error", message);
    return null;
  }
}

function scheduleAutoUpdateChecks() {
  clearInterval(updateCheckInterval);
  updateCheckInterval = setInterval(() => {
    void checkForUpdatesSafe();
  }, UPDATE_CHECK_INTERVAL_MS);
}

function configureAutoUpdates() {
  if (isDev) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => {
    sendUpdateStatus("checking");
  });

  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus("available", info?.version || null);
  });

  autoUpdater.on("update-not-available", () => {
    sendUpdateStatus("not-available");
  });

  autoUpdater.on("download-progress", (progress) => {
    sendUpdateStatus("downloading", {
      percent: Number(progress?.percent || 0),
      transferred: progress?.transferred || 0,
      total: progress?.total || 0,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    const version = info?.version || "latest";
    const body = `Version ${version} is ready. Restart the tracker to install it.`;

    sendUpdateStatus("downloaded", version);
    if (Notification.isSupported()) {
      new Notification({
        title: "Activity Tracker update ready",
        body,
      }).show();
    } else {
      void dialog.showMessageBox({
        type: "info",
        title: "Activity Tracker update ready",
        message: body,
      });
    }
  });

  autoUpdater.on("error", (error) => {
    const message = error?.message || String(error);
    console.error("Auto-update error:", message);
    void logError("auto-update", error);
    sendUpdateStatus("error", message);
  });

  void checkForUpdatesSafe();
  scheduleAutoUpdateChecks();
}

// Quit from the tracker's own menus is a person saying they're done: the window
// ends the work (like End) and sends it, then the app closes. Every other way
// out (shutdown, restart, an update, a crash) does nothing here: the note on
// this computer says the work was running, and the next launch goes on from it
// (workLog.js). That's the same on Mac and Windows, and needs no internet.
const QUIT_TIMEOUT_MS = 5000;
let quitAsked = false;
function quitByPerson() {
  if (quitAsked) return;
  quitAsked = true;
  const leave = () => {
    clearTimeout(timer);
    app.quit();
  };
  const timer = setTimeout(leave, QUIT_TIMEOUT_MS);
  ipcMain.once("quit-ready", leave);
  if (!mainWindow || mainWindow.isDestroyed()) leave();
  else mainWindow.webContents.send("quit-asked");
}

async function getMacOSWindows() {
  try {
    const script = `
      set output to ""
      tell application "System Events"
        repeat with appProcess in (processes where background only is false)
          set appName to name of appProcess
          try
            repeat with appWindow in (windows of appProcess)
              set windowTitle to name of appWindow
              set windowPos to position of appWindow
              set windowSize to size of appWindow
              set x to item 1 of windowPos
              set y to item 2 of windowPos
              set w to item 1 of windowSize
              set h to item 2 of windowSize
              set output to output & appName & "|" & windowTitle & "|" & x & "|" & y & "|" & w & "|" & h & linefeed
            end repeat
          end try
        end repeat
      end tell
      return output
    `;

    const { stdout } = await execFilePromise("osascript", ["-e", script], {
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    const windowLines = stdout.trim().split("\n");

    const windows = [];
    for (const line of windowLines) {
      if (!line.trim()) continue;
      const parts = line.split("|");
      if (parts.length === 6) {
        try {
          windows.push({
            owner: {
              name: parts[0].trim(),
              processName: parts[0].trim(),
            },
            title: parts[1].trim(),
            bounds: {
              x: parseInt(parts[2]) || 0,
              y: parseInt(parts[3]) || 0,
              width: parseInt(parts[4]) || 0,
              height: parseInt(parts[5]) || 0,
            },
          });
        } catch (e) {
          // Skip parsing errors for individual windows
        }
      }
    }

    return windows;
  } catch (error) {
    console.error("Failed to get macOS windows:", error);
    return [];
  }
}

async function getWindowsApi() {
  if (windowsApi) return windowsApi;

  if (process.platform === "win32") {
    const module = await import("get-windows");
    windowsApi = {
      activeWindow: module.activeWindow,
      openWindows: module.openWindows,
    };
  } else if (process.platform === "darwin") {
    let getActiveWindow;
    try {
      const module = await import("active-win");
      getActiveWindow = module.default || module;
      activeWinLoadError = null;
    } catch (error) {
      activeWinLoadError = error?.message || String(error);
      await logError("active-win-load", error);
      getActiveWindow = async () => undefined;
    }
    windowsApi = {
      activeWindow: async () => getActiveWindow(),
      openWindows: async () => {
        try {
          return await getMacOSWindows();
        } catch (error) {
          console.error("Failed to get macOS open windows:", error);
          return [];
        }
      },
    };
  } else {
    const module = await import("active-win");
    const getActiveWindow = module.default || module;
    windowsApi = {
      activeWindow: async () => getActiveWindow(),
      openWindows: async () => [],
    };
  }

  return windowsApi;
}

function extractFileNameFromTitle(title = "") {
  const prefix = String(title).split(" - ")[0]?.trim();
  if (!prefix) return null;
  const candidate = prefix.split(/[\\/]/).pop()?.trim();
  if (!candidate) return null;
  if (!/\.[a-z0-9]{1,8}$/i.test(candidate)) return null;
  return candidate;
}

function buildActivityContext(activeWindow) {
  const rawAppName =
    activeWindow?.owner?.name || activeWindow?.owner?.processName || null;
  const rawTitle = activeWindow?.title || null;

  const appName = rawAppName || "Unknown app";
  const windowTitle = rawTitle || "Unknown window";
  const fileName = extractFileNameFromTitle(rawTitle || "");
  const lowerTitle = windowTitle.toLowerCase();
  const lowerAppName = appName.toLowerCase();
  const titleAlreadyHasApp =
    lowerTitle === lowerAppName || lowerTitle.endsWith(` - ${lowerAppName}`);

  let summary;
  if (!rawAppName && !rawTitle) {
    // Nothing usable came back (no focused window / detection failed).
    summary = "Unknown activity";
  } else if (fileName) {
    summary = `${fileName} ${appName}`;
  } else if (!rawTitle) {
    // App is known but the window title is unavailable (e.g. Screen Recording
    // permission not effective) — show the app name alone rather than
    // "Unknown window <App>".
    summary = appName;
  } else if (titleAlreadyHasApp) {
    summary = windowTitle;
  } else {
    summary = `${windowTitle} ${appName}`;
  }

  return {
    summary,
    appName,
    windowTitle,
    fileName,
    degraded: !rawAppName || !rawTitle,
  };
}

function pointInBounds(point, bounds) {
  if (!point || !bounds) return false;
  return (
    point.x >= bounds.x &&
    point.y >= bounds.y &&
    point.x < bounds.x + bounds.width &&
    point.y < bounds.y + bounds.height
  );
}

function getWindowCenter(windowInfo) {
  const bounds = windowInfo?.bounds;
  if (!bounds) return null;
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
}

function matchWindowForDisplay(windowList, displayBounds) {
  return windowList.find((windowInfo) => {
    if (!windowInfo?.title || !windowInfo?.owner) return false;
    const center = getWindowCenter(windowInfo);
    return pointInBounds(center, displayBounds);
  });
}

async function buildPerScreenActivityContext(displayIds = []) {
  const api = await getWindowsApi();
  const [activeWindow, allOpenWindows] = await Promise.all([
    api.activeWindow(),
    api.openWindows(),
  ]);

  const activeContext = buildActivityContext(activeWindow);
  const openWindows = Array.isArray(allOpenWindows) ? allOpenWindows : [];
  const displayIdSet = new Set((displayIds || []).filter(Boolean).map(String));

  const displays = screen
    .getAllDisplays()
    .filter((display) =>
      displayIdSet.size === 0 ? true : displayIdSet.has(String(display.id)),
    );

  const perScreen = displays.map((display, index) => {
    const matchedWindow = matchWindowForDisplay(openWindows, display.bounds);
    const context = matchedWindow
      ? buildActivityContext(matchedWindow)
      : activeContext;

    return {
      displayId: String(display.id),
      screenName: `Screen ${index + 1}`,
      ...context,
    };
  });

  return {
    active: activeContext,
    perScreen,
  };
}

if (!isDev) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
  }

  app.on("second-instance", () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    // The design's size (Tracker.dc.html: 400 × 720), as content size so
    // window borders (Windows) don't take from it. On a screen too short for
    // it, as tall as the screen allows (the middle then scrolls, no bar).
    useContentSize: true,
    width: 400,
    height: Math.min(720, screen.getPrimaryDisplay().workAreaSize.height - 40),
    resizable: false,
    backgroundColor: "#0b0b0c", // the design's background, no white flash
    // Mac: the click that brings the window to the front also counts, so Start
    // works the first time. The page ignores it on everything else.
    acceptFirstMouse: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      devTools: HAS_DEV_TOOLS,
      // Hidden or covered, the timer, idle check and screenshots go on.
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  mainWindow.loadFile("index.html");

  // Closing the window only hides it: tracking goes on, and the icon in the
  // menu bar (Windows: the tray) opens it again.
  mainWindow.on("close", (event) => {
    if (app.isQuitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
    mainWindow.webContents.send("window-hidden");
  });
  // Windows is shutting down or signing out: let it.
  mainWindow.on("session-end", () => {
    app.isQuitting = true;
  });
}

// The usual menus (copy and paste need them on a Mac), with our own Quit.
function createMenu() {
  const quit = { label: "Quit Activity Tracker", accelerator: "CmdOrCtrl+Q", click: quitByPerson };
  const isMac = process.platform === "darwin";
  // The usual View menu without its developer tools item.
  const view = {
    label: "View",
    submenu: [
      { role: "reload" },
      { role: "forceReload" },
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ],
  };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      isMac
        ? {
            label: app.name,
            submenu: [{ role: "about" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, quit],
          }
        : { label: "File", submenu: [{ role: "close" }, { type: "separator" }, quit] },
      { role: "editMenu" },
      HAS_DEV_TOOLS ? { role: "viewMenu" } : view,
      { role: "windowMenu" },
    ]),
  );
}

function createTray() {
  // macOS draws tray images at their own size, so the 512px app icon filled
  // the menu bar. Use a menu-bar-sized template image there instead: the
  // "Template" suffix makes macOS tint it for light/dark menu bars, and the
  // @2x file is picked up automatically on Retina screens.
  const trayIconName =
    process.platform === "win32"
      ? "icon.ico"
      : process.platform === "darwin"
        ? "trayTemplate.png"
        : "icon.png";
  let icon = nativeImage.createFromPath(
    path.join(__dirname, "assets", trayIconName),
  );
  if (process.platform === "darwin") {
    icon.setTemplateImage(true);
  }
  if (icon.isEmpty()) {
    icon = nativeImage.createFromDataURL(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQAABjE+ibYAAAAASUVORK5CYII=",
    );
  }

  tray = new Tray(icon);
  tray.setToolTip("Team Tracker");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "Open",
        click: () => {
          mainWindow.show();
          mainWindow.focus();
        },
      },
      { type: "separator" },
      {
        label: "Quit",
        click: quitByPerson,
      },
    ]),
  );
  tray.on("click", () => {
    mainWindow.show();
    mainWindow.focus();
  });
}

function enableAutoLaunch() {
  try {
    app.setLoginItemSettings({
      openAtLogin: true,
      enabled: true,
      path: process.execPath,
      args: [],
      openAsHidden: false,
    });
  } catch (error) {
    console.error("Failed to enable auto-launch on startup:", error);
  }
}

async function probeScreenSources() {
  try {
    const sources = await withTimeout(
      desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 1, height: 1 },
      }),
      5000,
      [],
      "probeScreenSources",
    );
    return Boolean(sources && sources.length > 0);
  } catch (error) {
    console.error("Screen recording probe failed:", error);
    return false;
  }
}

// Authoritative screen-recording status. On macOS we trust
// systemPreferences.getMediaAccessStatus("screen") for whether the permission
// was granted, and use the desktopCapturer probe to detect whether it is
// actually *effective* yet. A freshly granted Screen Recording permission is
// not effective (for desktopCapturer or active-win) until the app relaunches.
async function getScreenRecordingStatus() {
  const probeEffective = await probeScreenSources();

  if (process.platform !== "darwin") {
    return {
      status: probeEffective ? "granted" : "denied",
      granted: probeEffective,
      effective: probeEffective,
      needsRelaunch: false,
    };
  }

  let status = "unknown";
  try {
    status = systemPreferences.getMediaAccessStatus("screen");
  } catch (error) {
    console.error("Failed to read screen media access status:", error);
  }

  const granted = status === "granted";
  const effective = granted && probeEffective;
  const needsRelaunch = granted && !probeEffective;

  return { status, granted, effective, needsRelaunch };
}

async function checkScreenRecordingPermission() {
  const result = await getScreenRecordingStatus();
  return result.effective;
}

async function checkAccessibilityPermission() {
  try {
    const script = `
      tell application "System Events"
        set frontApp to name of first application process whose frontmost is true
        return frontApp
      end tell
    `;
    // timeout/killSignal force-kill osascript if it wedges waiting on a
    // TCC/Apple Events negotiation that never resolves (seen on ad-hoc
    // signed builds) — without this the child process (and this whole
    // check) can hang indefinitely.
    await execFilePromise("osascript", ["-e", script], {
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    return true;
  } catch (error) {
    console.error("Accessibility permission check failed:", error);
    if (error?.killed || error?.signal) {
      await logError(
        "checkAccessibilityPermission",
        new Error(
          "osascript timed out — Automation/Accessibility permission for System Events may be stuck",
        ),
      );
    }
    return false;
  }
}

async function checkIdleTimePermission() {
  try {
    // On macOS, getSystemIdleTime() returns 0 without Input Monitoring permission
    // Take multiple samples to verify it's actually working
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const idleTime = powerMonitor.getSystemIdleTime();
      samples.push(idleTime);
      if (idleTime > 0) {
        // Got a non-zero reading, permission is working
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // All samples returned 0 - likely a permission issue on macOS
    const allZero = samples.every((s) => s === 0);
    if (allZero && process.platform === "darwin") {
      console.error(
        "Idle time returns 0 on macOS - Input Monitoring permission may be missing",
      );
      return false;
    }

    // On Windows and Linux, always return true (we have our own detection or it works)
    return true;
  } catch (error) {
    console.error("Idle time permission check failed:", error);
    return false;
  }
}

async function getWindowsIdleTime() {
  try {
    // Use PowerShell to get idle time on Windows using GetLastInputInfo
    const script = `
      Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public struct LASTINPUTINFO {
        public uint cbSize;
        public uint dwTime;
      }
      public class IdleTime {
        [DllImport("user32.dll")]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
        public static uint GetIdleTime() {
          LASTINPUTINFO info = new LASTINPUTINFO();
          info.cbSize = (uint)Marshal.SizeOf(info);
          if (GetLastInputInfo(ref info)) {
            return ((uint)Environment.TickCount - info.dwTime);
          }
          return 0;
        }
      }
"@
      [IdleTime]::GetIdleTime()
    `;

    const result = await execFilePromise(
      "powershell.exe",
      ["-Command", script],
      { timeout: 5000, killSignal: "SIGKILL" },
    );

    const idleMs = parseInt(result.stdout.trim()) || 0;
    return Math.floor(idleMs / 1000);
  } catch (error) {
    console.error("Failed to get Windows idle time:", error);
    return 0;
  }
}

ipcMain.handle("check-permissions", async () => {
  // Hard backstop: the individual checks below already time out internally,
  // but this guarantees the renderer always gets an answer — never an
  // indefinite hang on the Start button — even if something unanticipated
  // wedges.
  return withTimeout(
    (async () => {
      const screen = await getScreenRecordingStatus();
      const accessibility = await checkAccessibilityPermission();
      const idleTime = await checkIdleTimePermission();
      return {
        screenRecording: screen.effective,
        screenRecordingStatus: screen.status,
        needsRelaunch: screen.needsRelaunch,
        accessibility,
        idleTime,
        platform: process.platform,
      };
    })(),
    10000,
    {
      screenRecording: false,
      screenRecordingStatus: "unknown",
      needsRelaunch: false,
      accessibility: false,
      idleTime: false,
      platform: process.platform,
    },
    "check-permissions",
  );
});

ipcMain.handle("open-permission-settings", async () => {
  if (process.platform === "darwin") {
    try {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      );
    } catch (error) {
      console.error("Failed to open screen recording settings:", error);
    }
  }
});

ipcMain.handle("open-accessibility-settings", async () => {
  if (process.platform === "darwin") {
    try {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
    } catch (error) {
      console.error("Failed to open accessibility settings:", error);
    }
  }
});

ipcMain.handle("open-input-monitoring-settings", async () => {
  if (process.platform === "darwin") {
    try {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
      );
    } catch (error) {
      console.error("Failed to open input monitoring settings:", error);
    }
  }
});

ipcMain.handle("take-screenshot", async () => {
  try {
    // Capture at each monitor's real pixel size. desktopCapturer scales every
    // screen to fit one box (and upscales smaller screens to fill it), so ask
    // for the largest real size and report each screen's real size; the
    // renderer draws each screen back at that size.
    const nativeSizes = new Map(
      screen.getAllDisplays().map((d) => [
        String(d.id),
        {
          width: Math.round(d.size.width * d.scaleFactor),
          height: Math.round(d.size.height * d.scaleFactor),
        },
      ]),
    );
    const sizes = [...nativeSizes.values()];
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: Math.max(...sizes.map((s) => s.width)),
        height: Math.max(...sizes.map((s) => s.height)),
      },
    });
    if (!sources || sources.length === 0)
      throw new Error(
        "No screen sources available. Please grant Screen Recording permission in System Settings > Privacy & Security > Screen Recording.",
      );

    return sources.map((s, index) => {
      const fallbackName = `Screen ${index + 1}`;
      const screenName =
        s.name && s.name !== "Entire Screen" ? s.name : fallbackName;
      const nativeSize = nativeSizes.get(String(s.display_id));

      return {
        screenName,
        displayId: s.display_id ? String(s.display_id) : null,
        dataUrl: s.thumbnail.toDataURL(),
        width: nativeSize?.width ?? null,
        height: nativeSize?.height ?? null,
      };
    });
  } catch (error) {
    // Surface the real reason (permission, no sources, etc.) instead of
    // letting the renderer swallow it into a generic message.
    await logError("take-screenshot", error);
    sendDiagnostic("take-screenshot", error?.message || String(error));
    throw error;
  }
});

// Uploads one screenshot's versions (thumb/std/full) to S3. The Firebase ID
// token is exchanged at the Cognito Identity Pool for short-lived AWS
// credentials that can only write into this user's own folders, so no AWS
// keys ship with the app. Returns the shared path: <identityId>/<date>/<id>.webp
// ─── What the portal should know ────────────────────────────────────────────
// Kept in <userData>/unsent until it's sent: events (eventQueue.js) and
// screenshots (pictureStore.js).
const unsentDir = path.join(app.getPath("userData"), "unsent");
const logUnsent = (message) => void logError("unsent", message);
const eventQueue = new EventQueue(path.join(unsentDir, "events"), { log: logUnsent });
const pictureStore = new PictureStore(path.join(unsentDir, "pictures"), { log: logUnsent });

const unsentStatus = (uid) => ({ ...eventQueue.status(uid), pictures: pictureStore.list(uid).length });

ipcMain.handle("queue-add", (_e, uid, items) => {
  eventQueue.add(uid, items);
  return unsentStatus(uid);
});
ipcMain.handle("queue-status", (_e, uid) => unsentStatus(uid));
// The computer's clock was compared with the portal's (see "portal-time").
ipcMain.handle("queue-checked", (_e, uid, diff) => {
  eventQueue.checked(uid, diff);
  pictureStore.checked(uid, diff);
});
ipcMain.handle("picture-add", (_e, uid, item, files) => {
  const day = new Date(item.event.shot.at).toISOString().slice(0, 10);
  pictureStore.add(uid, { file: crypto.randomUUID(), day, item }, files);
  return unsentStatus(uid);
});

// Seconds since the computer started. Unlike the clock, changing the time
// doesn't change it, and unlike a timer it also runs during sleep.
ipcMain.on("uptime", (event) => {
  event.returnValue = os.uptime();
});

// The portal's time, from the header of a small file on its CDN (no function
// runs and nothing is read). In whole seconds, which is enough.
ipcMain.handle("portal-time", async () => {
  const askedAt = Date.now();
  try {
    const res = await fetch(`${PORTAL_URL}/robots.txt?t=${askedAt}`, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(8000) });
    const ms = Date.parse(res.headers.get("date") || "");
    if (!Number.isFinite(ms)) return { ok: false };
    return { ok: true, diff: Math.round(ms + 500 - (askedAt + Date.now()) / 2) };
  } catch {
    return { ok: false };
  }
});

async function postEvents(idToken, events) {
  try {
    const res = await fetch(`${PORTAL_URL}/api/tracker/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => null);
    // A sign-in page of a hotel or office network also answers 200.
    if (res.ok && !Array.isArray(body?.accepted)) return { ok: false, offline: true };
    return { ok: res.ok, status: res.status, body };
  } catch {
    return { ok: false, offline: true };
  }
}

// Uploads one screenshot's sizes to the person's own place in S3.
function uploader({ region, bucket, identityPoolId, projectId, idToken }) {
  let ready = null;
  return async ({ file, day, files }) => {
    ready ??= (async () => {
      const credentials = await fromCognitoIdentityPool({
        client: new CognitoIdentityClient({ region }),
        identityPoolId,
        logins: { [`securetoken.google.com/${projectId}`]: idToken },
      })();
      return { s3: new S3Client({ region, credentials }), folder: credentials.identityId };
    })();
    const { s3, folder } = await ready;
    const key = (version) => `${version}/${folder}/${day}/${file}.webp`;
    await Promise.all(
      files.map(({ version, bytes }) =>
        s3.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key(version),
            Body: bytes,
            ContentType: "image/webp",
            CacheControl: "private, max-age=31536000, immutable",
          }),
        ),
      ),
    );
    return Object.fromEntries(files.map(({ version }) => [version, key(version)]));
  };
}

// Sends what's waiting: events, then screenshots, then their events.
ipcMain.handle("send-unsent", async (_e, { uid, idToken, alive, s3 }) => {
  const post = (events) => postEvents(idToken, events);
  const result = await eventQueue.send(uid, post, alive);
  if (result.ok && pictureStore.list(uid).length) {
    try {
      await pictureStore.send(uid, uploader({ ...s3, idToken }), eventQueue);
    } catch (error) {
      result.ok = false;
      result.code = "pictures";
      result.message = error?.message || String(error);
      void logError("upload-screenshot", error);
    }
    const more = await eventQueue.send(uid, post);
    result.covered = Math.max(result.covered, more.covered);
    result.life = Math.max(result.life, more.life);
    Object.assign(result.days, more.days);
    if (!more.ok) Object.assign(result, { ok: false, code: more.code, status: more.status });
  }
  return { ...result, unsent: unsentStatus(uid) };
});

// Determine *why* activity detection failed by checking the actual OS
// permission state, instead of fragile string-matching on the error message.
async function buildActivityErrorContext(error) {
  let screenStatus = { granted: true, needsRelaunch: false };
  let accessibility = true;

  if (process.platform === "darwin") {
    try {
      screenStatus = await getScreenRecordingStatus();
    } catch (statusError) {
      console.error("Failed to read screen status for activity:", statusError);
    }
    accessibility = await checkAccessibilityPermission();
  }

  const permissionError =
    process.platform === "darwin" && (!screenStatus.granted || !accessibility);
  const needsRelaunch =
    process.platform === "darwin" && Boolean(screenStatus.needsRelaunch);

  let summary = "Unknown activity";
  let appName = "Unknown app";
  let windowTitle = "Unknown window";

  if (needsRelaunch) {
    summary = "Activity tracking needs an app relaunch to take effect";
    appName = "Relaunch required";
    windowTitle = "Screen Recording permission was just granted";
  } else if (permissionError) {
    const missing = [];
    if (!screenStatus.granted) missing.push("Screen Recording");
    if (!accessibility) missing.push("Accessibility");
    summary = `Activity tracking unavailable — grant ${missing.join(" and ")} permission`;
    appName = "Permission required";
    windowTitle = "Open System Settings > Privacy & Security";
  } else if (activeWinLoadError) {
    summary = "Activity tracking unavailable — window detection failed to load";
  }

  return {
    active: {
      summary,
      appName,
      windowTitle,
      fileName: null,
      permissionError,
      needsRelaunch,
    },
    perScreen: [],
    permissionError,
    needsRelaunch,
  };
}

ipcMain.handle("get-activity-contexts", async (_event, displayIds = []) => {
  try {
    return await buildPerScreenActivityContext(displayIds);
  } catch (error) {
    await logError("get-activity-contexts", error);
    return await buildActivityErrorContext(error);
  }
});

ipcMain.handle("get-activity-context", async () => {
  try {
    const api = await getWindowsApi();
    const activeWindow = await api.activeWindow();
    return buildActivityContext(activeWindow);
  } catch (error) {
    await logError("get-activity-context", error);
    const context = await buildActivityErrorContext(error);
    return context.active;
  }
});

// The portal the tracker talks to: the Dev portal for the Dev build, else
// production (TRACKER_PORTAL_URL overrides either).
const PORTAL_URL = (
  process.env.TRACKER_PORTAL_URL || (IS_DEV_BUILD ? "https://items-vuejs.vercel.app" : "https://portal.incitertech.com")
).replace(/\/+$/, "");

// The signed-in person's open Linear tickets. The portal asks Linear with its
// own key; the tracker only sends the Firebase ID token. Fetched here, not in
// the renderer, because the file:// page can't make cross-origin calls.
// Answers { ok: true, tickets, fetchedAt } or { ok: false, code, message }.
ipcMain.handle("linear-tickets", async (_e, idToken) => {
  if (typeof idToken !== "string" || !idToken) {
    return { ok: false, code: "signed_out", message: "Not signed in" };
  }
  try {
    const res = await fetch(`${PORTAL_URL}/api/linear/my-tickets`, {
      headers: { authorization: `Bearer ${idToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && Array.isArray(body?.tickets)) {
      return { ok: true, tickets: body.tickets, fetchedAt: body.fetchedAt };
    }
    return {
      ok: false,
      status: res.status,
      code: body?.data?.code || (res.status === 401 ? "signed_out" : "error"),
      message: body?.message || `HTTP ${res.status}`,
    };
  } catch (error) {
    await logError("linear-tickets", error);
    return { ok: false, code: "offline", message: error?.message || "Network error" };
  }
});

// This week's minutes and each day's goal for the Today and This week rings
// (portal GET /api/tracker/week, the Weekly Hours rules). Answers
// { ok: true, week } or { ok: false, code, message }.
ipcMain.handle("tracker-week", async (_e, idToken) => {
  if (typeof idToken !== "string" || !idToken) {
    return { ok: false, code: "signed_out", message: "Not signed in" };
  }
  try {
    const res = await fetch(`${PORTAL_URL}/api/tracker/week`, {
      headers: { authorization: `Bearer ${idToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && Array.isArray(body?.days)) return { ok: true, week: body };
    return { ok: false, status: res.status, code: res.status === 401 ? "signed_out" : "error", message: body?.message || `HTTP ${res.status}` };
  } catch (error) {
    await logError("tracker-week", error);
    return { ok: false, code: "offline", message: error?.message || "Network error" };
  }
});

// For the manual time window (portal GET /api/tracker/day): each day's hours,
// or with a date that day's manual entries and tracked time. Answers
// { ok: true, day } or { ok: false, code, message }.
ipcMain.handle("tracker-day", async (_e, idToken, date) => {
  if (typeof idToken !== "string" || !idToken) {
    return { ok: false, code: "signed_out", message: "Not signed in" };
  }
  try {
    const query = date ? `?date=${encodeURIComponent(date)}` : "";
    const res = await fetch(`${PORTAL_URL}/api/tracker/day${query}`, {
      headers: { authorization: `Bearer ${idToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && Array.isArray(date ? body?.entries : body?.days)) return { ok: true, day: body };
    return { ok: false, status: res.status, code: res.status === 401 ? "signed_out" : "error", message: body?.message || `HTTP ${res.status}` };
  } catch (error) {
    await logError("tracker-day", error);
    return { ok: false, code: "offline", message: error?.message || "Network error" };
  }
});

ipcMain.handle("app-version", () => app.getVersion());

ipcMain.handle("store-get", (_e, key) => store.get(key) ?? null);

ipcMain.handle("store-set", (_e, key, value) => {
  if (value == null) store.delete(key);
  else store.set(key, value);
});

// Lets the renderer append its own timestamped trace lines to tracker.log so
// hard-to-reproduce hangs (e.g. a wedged Firestore write) leave a durable
// breadcrumb trail we can read back later. Bypasses the dedup throttle in
// logError since these are intentional step markers.
ipcMain.handle("log-event", async (_e, scope, message) => {
  const at = new Date().toISOString();
  const filePath = getLogFilePath();
  if (!filePath) return;
  try {
    await fs.promises.appendFile(filePath, `[${at}] [${scope}] ${message}\n`);
  } catch (error) {
    console.error("Failed to write log-event:", error);
  }
});

// Relaunch the app so a freshly granted Screen Recording permission takes
// effect. Work that was running goes on after it.
ipcMain.handle("relaunch-app", () => {
  app.relaunch();
  app.quit();
});

ipcMain.handle("get-last-error", () => lastError);

ipcMain.handle("read-recent-log", async (_e, maxLines = 200) => {
  const filePath = getLogFilePath();
  if (!filePath) return "";
  try {
    const content = await fs.promises.readFile(filePath, "utf8");
    const lines = content.trimEnd().split("\n");
    return lines.slice(-maxLines).join("\n");
  } catch (error) {
    return "";
  }
});

ipcMain.handle("open-log-file", async () => {
  const filePath = getLogFilePath();
  if (!filePath) return false;
  try {
    // Make sure the file exists so the OS can reveal it.
    await fs.promises.appendFile(filePath, "");
    shell.showItemInFolder(filePath);
    return true;
  } catch (error) {
    console.error("Failed to open log file:", error);
    return false;
  }
});

ipcMain.handle("show-notification", (_e, title, body) => {
  if (Notification.isSupported()) new Notification({ title, body }).show();
});

ipcMain.handle("check-for-updates", async () => {
  const result = await checkForUpdatesSafe();
  return Boolean(result);
});

ipcMain.handle("quit-and-install", async () => {
  try {
    // The updater closes the window before it quits: don't hide it then.
    app.isQuitting = true;
    autoUpdater.quitAndInstall();
    return true;
  } catch (error) {
    app.isQuitting = false;
    console.error("Failed to quit and install update:", error);
    return false;
  }
});

const IDLE_THRESHOLD_SEC = 15 * 60;
ipcMain.handle("get-idle-state", () =>
  powerMonitor.getSystemIdleState(IDLE_THRESHOLD_SEC),
);
ipcMain.handle("get-idle-time", async () => {
  let idleSeconds;

  if (process.platform === "win32") {
    // Use Windows-specific idle time detection
    idleSeconds = await getWindowsIdleTime();
  } else {
    // Use Electron's built-in idle time detection for macOS and Linux
    idleSeconds = powerMonitor.getSystemIdleTime();
  }

  console.log(
    "[IDLE DEBUG] Idle time:",
    idleSeconds,
    "seconds (platform:",
    process.platform,
    ")",
  );
  return idleSeconds;
});

app.whenReady().then(() => {
  if (!isDev && !IS_DEV_BUILD) {
    enableAutoLaunch();
  }

  createMenu();
  createWindow();
  configureAutoUpdates();
  if (!isDev) {
    createTray();
  }
});

app.on("before-quit", () => {
  clearInterval(updateCheckInterval);
  updateCheckInterval = null;
  app.isQuitting = true;
});

app.on("window-all-closed", () => {});

app.on("activate", () => {
  if (mainWindow) mainWindow.show();
});

function sendPowerMonitorEvent(eventName) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) {
    return;
  }
  mainWindow.webContents.send("power-monitor-event", eventName);
}

for (const eventName of [
  "suspend",
  "resume",
  "lock-screen",
  "unlock-screen",
  "display-sleep",
  "display-on",
]) {
  powerMonitor.on(eventName, () => sendPowerMonitorEvent(eventName));
}
