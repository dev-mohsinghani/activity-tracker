import {
  loginUser,
  logoutUser,
  onAuthChange,
  endOldSession,
  TRACKER_SETTINGS_DEFAULTS,
  watchTrackerSettings,
} from "./firebase.js";
import { mergeWindows } from "./manualOverride.js";
import { createTicketPicker } from "./ticketPicker.js";
import { clock, daysFromWeek, hm, t12, targets } from "./targets.js";
import { firebaseConfig, IS_DEV_BUILD, s3Config } from "./config.js";
import {
  dayKey,
  isNote,
  noteTask,
  pickTicketFields,
  rememberNote,
  STALE_MS,
  taskSnapshot,
  ticketChanged,
} from "./tickets.js";
import { createWorkLog, dayStart } from "./workLog.js";

let currentUser = null;
// What the timer is doing (workLog.js). Saved on this computer every 15
// seconds and on every change; each change is also an event for the portal.
let work = null;
let timerInterval = null;
let screenshotTimeout = null;
let idlePollInterval = null;
// Today's manual time entries: [{ id, start: Date, end: Date, minutes, note, t }].
let manualEntries = [];

// The Linear ticket being worked on ("Working on" menu), or a note when there
// is no ticket (type "note", see noteTask). One of the two is needed to Start.
// { uid, id, identifier, title, url, status, project, group, pickedDay };
// kept in the store until logout, and dropped the next day once no session
// is running. ticketList is the last list loaded from the portal.
let selectedTicket = null;
// "No ticket? Write a note": the note box is shown instead of the ticket
// field. noteDraft is what's typed. A note becomes the task only when the
// person confirms it: "Add note" (or Enter), "Save" after "Edit", or picking
// it from "Today's notes" in the menu. Typing alone never changes the task.
let noteMode = false;
let noteDraft = "";
let noteEditing = false; // "Edit" was clicked on the current note
let noteAdding = false; // "New note" was clicked while a note is the task
// Today's notes on this computer ({ uid, day, notes }, see rememberNote).
let todayNotes = { uid: null, day: null, notes: [] };
let ticketList = { uid: null, tickets: [], fetchedAtMs: null };
let ticketsLoading = false;
let ticketsError = null;
let deviceId = null;
let appVersion = null;

const working = () => !!work && work.state.status !== "stopped";
const paused = () => work?.state.status === "paused";
const isIdle = () => work?.state.open?.k === "i";

// ─── The clock ──────────────────────────────────────────────────────────────
// Times are in the portal's time: this computer's clock plus `clockOffset`.
// The portal is asked once each time the app opens. A clock changed while the
// app runs is noticed by the time since the computer started, which doesn't
// change with it (and, unlike a timer, goes on during sleep).
const CLOCK_SLACK_MS = 30 * 1000; // small differences don't matter
let clockOffset = 0;
let clockChecked = false;
let bootAtMs = null;
let lastDiff = 0;
const now = () => Date.now() + clockOffset;

function noticeClockChange() {
  const uptime = Number(window.tracker.uptimeSeconds?.());
  if (!Number.isFinite(uptime)) return;
  const bootAt = Date.now() - uptime * 1000;
  if (bootAtMs !== null && Math.abs(bootAt - bootAtMs) > CLOCK_SLACK_MS) {
    clockOffset -= bootAt - bootAtMs;
    void window.tracker.logEvent?.("clock", `the computer's clock changed by ${Math.round((bootAt - bootAtMs) / 1000)}s`);
    void window.tracker.storeSet("clockOffset", clockOffset);
  }
  bootAtMs = bootAt;
}

// Before anything is sent: compares the clocks, and moves what was noted since
// the app opened, once. After that a saved time never changes.
async function checkClock() {
  if (clockChecked) return true;
  const answer = await window.tracker.portalTime();
  if (!answer?.ok) return false;
  if (clockChecked) return true;
  const off = answer.diff - clockOffset;
  lastDiff = Math.abs(off) > CLOCK_SLACK_MS ? off : 0;
  saveWork(); // what's noted so far goes to the queue first, then it's moved
  clockOffset += lastDiff;
  clockChecked = true;
  if (lastDiff) void window.tracker.logEvent?.("clock", `off by ${Math.round(lastDiff / 1000)}s from the portal's`);
  void window.tracker.storeSet("clockOffset", clockOffset);
  if (currentUser) {
    void window.tracker.queueChecked(currentUser.uid, lastDiff);
    work?.shift(lastDiff);
    saveWork();
  }
  return true;
}

// ─── Saving and sending ─────────────────────────────────────────────────────
// Everything goes to this computer first, then to the portal.
const ALIVE_AFTER_MS = 10 * 60 * 1000;
const RETRY_MS = [15e3, 30e3, 60e3, 2 * 60e3, 5 * 60e3];
let unsent = { waiting: 0, pieces: [], pictures: 0, refused: [], adding: [], removing: [], manual: [] };
let sending = null;
let sendAgain = false;
let retries = 0;
let retryTimer = null;
let sendFailed = ""; // why the last try didn't work: "offline", "error", …
let lastLifeMs = 0; // when the portal last heard that this timer runs

// The portal's numbers for today, from its last answer: { uid, date, active,
// covered, atMs }. `covered`: how far this computer's work is in them.
let portalDay = null;

const addToQueue = (items) => {
  const { uid } = currentUser;
  return window.tracker.queueAdd(uid, items).then((status) => {
    if (currentUser?.uid !== uid) return;
    setUnsent(status);
  });
};

// The events first, then the note: if the app dies in between, a block is
// sent twice at most, never lost.
function saveWork() {
  if (!work || !currentUser) return;
  const items = work.take();
  if (items.length) {
    void addToQueue(items);
    sendSoon();
  }
  void window.tracker.storeSet("work", work.state);
  rememberLastWork();
}

let sendSoonTimer = null;
function sendSoon() {
  clearTimeout(sendSoonTimer);
  sendSoonTimer = setTimeout(() => void sendUnsent(), 300);
}

function sendUnsent({ alive = null } = {}) {
  if (sending) {
    sendAgain = true;
    return sending;
  }
  sending = sendOnce(alive)
    .catch((err) => {
      console.error("Sending failed:", err);
      return { ok: false, code: "error" };
    })
    .then((result) => {
      sending = null;
      clearTimeout(retryTimer);
      sendFailed = result.ok ? "" : result.code || "error";
      if (result.ok) {
        retries = 0;
        if (sendAgain) {
          sendAgain = false;
          return sendUnsent();
        }
      } else if (currentUser) {
        sendAgain = false;
        retryTimer = setTimeout(() => void sendUnsent({ alive: dueAlive() }), RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]);
      }
      renderSync();
      if (unsent.removing.length) renderManualTime(); // "Removing…" or "when you're online"
      return result;
    });
  return sending;
}

async function sendOnce(alive) {
  const user = currentUser;
  if (!user) return { ok: true };
  const offline = { ok: false, code: "offline" };
  if (!(await closeOldSession(user.uid))) return offline;
  if (!(await checkClock())) return offline;
  let result = offline;
  for (const fresh of [false, true]) {
    let idToken;
    try {
      idToken = await user.getIdToken(fresh);
    } catch {
      return offline;
    }
    result = await window.tracker.sendUnsent({
      uid: user.uid,
      idToken,
      alive,
      s3: { ...s3Config, projectId: firebaseConfig.projectId },
    });
    if (result.code !== "signed_out") break; // else once more with a new sign-in
  }
  if (currentUser?.uid !== user.uid) return { ok: true };
  if (!result.ok && result.code !== "offline") {
    void window.tracker.logEvent?.("send", `not sent: ${result.code} ${result.status || ""} ${result.message || ""}`);
  }
  applyAnswer(result);
  return result;
}

function setUnsent(status) {
  if (!status) return;
  const before = unsent.refused.length;
  const wasRemoving = unsent.removing;
  unsent = status;
  if (unsent.refused.length !== before) renderRefused();
  if (wasRemoving.length || unsent.removing.length) renderManualTime();
  renderSync();
}

function applyAnswer(result) {
  if (result.life) lastLifeMs = Math.max(lastLifeMs, result.life);
  const today = getPkDateString(new Date(now()));
  const covered = Math.max(result.covered || 0, portalDay?.covered || 0);
  const day = result.days?.[today];
  if (day) {
    portalDay = { uid: currentUser.uid, date: today, active: day.active, idle: day.idle || 0, covered, atMs: Date.now() };
    // The portal's entries, plus those it hasn't answered yet. One being
    // removed goes away here, together with the new totals.
    const known = new Set(day.manualEntries.map((m) => m.id));
    const removed = manualEntries.some((m) => !known.has(m.id) && unsent.removing.includes(m.id));
    setManualEntries(today, [
      ...day.manualEntries.map((m) => ({ id: m.id, start: m.s, end: m.e, note: m.note, t: m.t })),
      ...manualEntries.filter((m) => !known.has(m.id) && result.unsent?.adding.includes(m.id)),
    ]);
    if (removed) showToast("Manual time removed");
  } else if (portalDay) portalDay.covered = covered;
  applyPastDays(result, today);
  // An entry the portal refused doesn't count (its time shows as not sent).
  const gone = new Set((result.unsent?.refused || []).map((r) => r.entry).filter(Boolean));
  if (manualEntries.some((m) => gone.has(m.id))) setManualEntries(manualDate, manualEntries.filter((m) => !gone.has(m.id)));
  if (result.covered || day) void window.tracker.storeSet("portalDay", portalDay);
  setUnsent(result.unsent);
  renderTodayTotalTime();
  renderManualDay();
}

window.addEventListener("online", () => {
  retries = 0;
  if (manualDay) {
    void loadManualHours();
    if (manualPast.get(manualDay)?.state === "unknown") void loadManualDay(manualDay);
  }
  void sendUnsent();
});

// Every 15 seconds while signed in: saves the note, and notices midnight and
// time the computer was asleep.
const TICK_MS = 15 * 1000;
function tick() {
  if (!work || !currentUser || restoring) return;
  noticeClockChange();
  const what = work.tick(now());
  if (what) {
    saveWork();
    afterChange();
    if (what === "ended") forgetYesterdaysPick();
  } else if (working()) saveWork();
  if (!working()) void startNewDay();
  else if (work.state.away) void checkPresence();
  if (!work.state.away && !sendFailed) {
    // After a failure the retries say it.
    const alive = dueAlive();
    if (alive) void sendUnsent({ alive });
  }
}
// "Still here", when the portal has heard nothing for 10 minutes.
const dueAlive = () =>
  work && working() && !work.state.away && now() - lastLifeMs >= ALIVE_AFTER_MS ? work.alive(now()) : null;
setInterval(tick, TICK_MS);

let restoring = false;

// Set by admins in the portal (trackerSettings/{uid}); defaults until loaded.
let trackerSettings = { ...TRACKER_SETTINGS_DEFAULTS };
let stopSettingsWatch = null;
const getIdleThresholdMs = () => trackerSettings.idleThresholdMin * 60 * 1000;
const getScreenshotBlockMs = () =>
  trackerSettings.screenshotIntervalMin * 60 * 1000;
// getIdleTime() has whole-second resolution and the Windows probe takes a
// moment, so "last input" can look a few seconds later than it really was.
const IDLE_INPUT_TOLERANCE_MS = 5 * 1000;

const loginView = document.getElementById("login-view");
const dashView = document.getElementById("dashboard-view");
const emailInput = document.getElementById("email");
const passInput = document.getElementById("password");
const loginBtn = document.getElementById("login-btn");
const loginError = document.getElementById("login-error");
const welcomeMsg = document.getElementById("welcome-msg");
const timerDisplay = document.getElementById("timer-display");
const startBtn = document.getElementById("start-btn");
const stopBtn = document.getElementById("stop-btn");
const endBtn = document.getElementById("end-btn");
const statusText = document.getElementById("status-text");
const todayActiveTime = document.getElementById("today-active-time");
const toastArea = document.getElementById("toast-area");
const logoutBtn = document.getElementById("logout-btn");
const rememberCheckbox = document.getElementById("remember-me");
const openLogBtn = document.getElementById("open-log-btn");
const $ = (id) => document.getElementById(id);
// The Dev build says so, so it's never mistaken for the real tracker.
if (IS_DEV_BUILD) {
  document.title = "Activity Tracker Dev";
  for (const id of ["dev-badge", "dev-badge-login"]) $(id).hidden = false;
}
const picker = createTicketPicker({
  // A row of "Today's notes" goes back to that note.
  onPick: (ticket) => void (isNote(ticket) ? pickNote(ticket.title) : pickTicket(ticket)),
  onReload: () => void loadTickets({ force: true }),
  onOpen: () => void loadTickets(),
  onNoteMode: (on) => setNoteMode(on),
  onNoteInput: (text) => {
    noteDraft = text;
    renderTicketPicker();
  },
  onNoteSubmit: (text) => void pickNote(text),
  onNoteEdit: () => {
    if (!isNote(selectedTicket)) return;
    noteEditing = true;
    noteDraft = selectedTicket.title;
    renderTicketPicker();
    picker.focusNote?.();
  },
  // "New note": an empty box for another note; the current one stays the
  // task until the new one is added.
  onNoteNew: () => openNewNote(),
  onNoteCancel: () => {
    noteEditing = false;
    noteAdding = false;
    noteDraft = "";
    renderTicketPicker();
  },
});
let updateIsReadyToInstall = false;
let permissionCheck = null;

// ─── Banner: one line under the header (design: offline, update, permission;
// plus the last error). It takes the coaching line's place while shown. The
// most urgent one shows: permission, offline, time not sent, update, error.
const BANNER_ICON = {
  offline: "M3 3l14 14M6.5 9.5A6 6 0 0 1 14 9M3 7a10 10 0 0 1 4-2.4M17 7a10 10 0 0 0-3.6-2.2M8.5 12.5a2.5 2.5 0 0 1 3 0M10 15.5h.01",
  update: "M10 3v9M6 8l4 4 4-4M4 16h12",
  warn: "M10 6v5M10 14h.01M8.6 3.2L2.4 14a1.6 1.6 0 0 0 1.4 2.4h12.4a1.6 1.6 0 0 0 1.4-2.4L11.4 3.2a1.6 1.6 0 0 0-2.8 0z",
};
const BANNER_LOOK = {
  grey: { color: "#d4d4d8", bg: "#18181b", border: "rgba(255,255,255,0.12)" },
  blue: { color: "#93c5fd", bg: "rgba(59,130,246,0.08)", border: "rgba(59,130,246,0.3)" },
  amber: { color: "#fbbf24", bg: "rgba(245,158,11,0.08)", border: "rgba(245,158,11,0.3)" },
  red: { color: "#f87171", bg: "rgba(239,68,68,0.08)", border: "rgba(239,68,68,0.3)" },
};
const banners = { permission: null, offline: null, refused: null, update: null, error: null };
function setBanner(kind, value) {
  banners[kind] = value;
  renderBanner();
}
function renderBanner() {
  const el = $("banner");
  const b = banners.permission || banners.offline || banners.refused || banners.update || banners.error;
  el.hidden = !b;
  renderSync();
  renderTargets();
  if (!b) return;
  const look = BANNER_LOOK[b.look];
  el.style.background = look.bg;
  el.style.border = `1px solid ${look.border}`;
  el.title = b.long || "";
  $("banner-svg").setAttribute("stroke", look.color);
  $("banner-icon").setAttribute("d", BANNER_ICON[b.icon]);
  $("banner-title").textContent = b.title;
  $("banner-title").style.color = look.color;
  if (b.text) $("banner-text").replaceChildren(" · ", b.text);
  else $("banner-text").replaceChildren();
  const action = $("banner-action");
  action.hidden = !b.action;
  action.textContent = b.action || "";
  action.style.color = look.color;
  action.style.border = `1px solid ${look.border}`;
  action.disabled = false;
  action.onclick = b.onAction || null;
}

// Header: Synced only when everything on this computer is in the portal.
function renderSync() {
  const waiting = unsent.waiting + unsent.pictures;
  const [text, color, title] = banners.permission
    ? ["Not saving", "#fbbf24", "Screen recording is off"]
    : banners.offline || (waiting && sendFailed === "offline") // also with Wi-Fi but no internet
      ? ["Offline", "#a1a1aa", "Saved on this computer"]
      : waiting
        ? ["Sending", "#a1a1aa", sendFailed ? "Saved on this computer. Trying again soon." : "Saved on this computer"]
        : unsent.refused.length
          ? ["Not all sent", "#fbbf24", "Some time couldn't be sent"]
          : ["Synced", "#34d399", "Everything is saved to the portal"];
  $("sync-text").textContent = text;
  $("sync-dot").style.background = color;
  $("sync-pill").style.color = color;
  $("sync-pill").title = title;
  $("sync-pill").style.cursor = unsent.refused.length ? "pointer" : "";
}
const onlineChanged = () =>
  setBanner(
    "offline",
    navigator.onLine
      ? null
      : {
          look: "grey",
          icon: "offline",
          title: "Offline",
          text: "saved here, syncs later",
          long: "Your time is saved on this computer and syncs to the portal when you're back online.",
        },
  );
window.addEventListener("online", onlineChanged);
window.addEventListener("offline", onlineChanged);

function showPermissionBanner({ title, text, long, actionText = "Fix it", onAction }) {
  setBanner("permission", {
    look: "amber",
    icon: "warn",
    title,
    text,
    long,
    action: actionText,
    onAction: async () => {
      if (onAction) await onAction();
    },
  });
}

function hidePermissionBanner() {
  setBanner("permission", null);
}

// Only once the update is downloaded: "Update 1.0.12 · session keeps running".
function showUpdateBanner({ version }) {
  updateIsReadyToInstall = true;
  setBanner("update", {
    look: "blue",
    icon: "update",
    title: `Update${version ? ` ${version}` : ""}`,
    text: "session keeps running",
    long: `Version ${version || "(new)"} is ready. Restarting takes a few seconds; your session keeps running and nothing is lost.`,
    action: "Restart",
    onAction: () => void restartForUpdate(),
  });
}

function hideUpdateBanner() {
  updateIsReadyToInstall = false;
  setBanner("update", null);
}

async function restartForUpdate() {
  if (!updateIsReadyToInstall) return;
  const action = $("banner-action");
  action.disabled = true;
  action.textContent = "Restarting…";
  try {
    const result = await window.tracker.quitAndInstall();
    if (!result) throw new Error("quitAndInstall failed");
  } catch (err) {
    console.error("Update restart failed:", err);
    showToast("Could not restart for update. Please close the app manually.");
    renderBanner();
  }
}

// The last error (not in the design): the same banner, with the log file.
function showDiagnostic(message, at = new Date().toISOString()) {
  if (!message) return;
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  setBanner("error", {
    look: "red",
    icon: "warn",
    title: "Something went wrong",
    text: message,
    long: `${message} (${time})`,
    action: "Open log",
    onAction: () => void window.tracker.openLogFile?.(),
  });
}

function hideDiagnostic() {
  setBanner("error", null);
}

function friendlyScreenshotError(err) {
  const msg = (err?.message || String(err || "")).trim();
  if (/permission|not allowed|screen recording|no screen sources/i.test(msg)) {
    return "Screen Recording permission issue — see the banner above.";
  }
  if (/upload/i.test(msg)) {
    return `Upload failed: ${msg}`;
  }
  if (/network|fetch|ENOTFOUND|ETIMEDOUT|ECONN/i.test(msg)) {
    return "Network error while uploading the screenshot.";
  }
  return msg || "Unknown screenshot error.";
}

if (openLogBtn) {
  openLogBtn.addEventListener("click", async () => {
    try {
      await window.tracker.openLogFile();
    } catch (err) {
      console.error("Failed to open log file:", err);
    }
  });
}

if (window.tracker.onDiagnostic) {
  window.tracker.onDiagnostic((payload) => {
    if (!payload?.message) return;
    showDiagnostic(
      friendlyScreenshotError({ message: payload.message }),
      payload.at,
    );
  });
}

// ─── A sheet over the window: unsent time at sign-out, time not sent, how
//     auto-start works ───────────────────────────────────────────────────────
let sheetClosed = null;
function closeSheet() {
  $("notice-sheet").hidden = true;
  const done = sheetClosed;
  sheetClosed = null;
  done?.();
}
function showSheet({ title, text, lines = [], info = false, after = "", buttons, onClose = null }) {
  sheetClosed = onClose;
  $("notice-title").textContent = title;
  $("notice-text").textContent = text;
  $("notice-lines").hidden = !lines.length;
  $("notice-lines").replaceChildren(
    ...lines.map(([what, why]) => {
      const row = document.createElement("div");
      row.className = info ? "notice-line info" : "notice-line";
      const left = document.createElement("b");
      left.textContent = what;
      const right = document.createElement("span");
      right.textContent = why;
      row.append(left, right);
      return row;
    }),
  );
  $("notice-after").hidden = !after;
  $("notice-after").textContent = after;
  for (const [i, id] of ["notice-second", "notice-first"].entries()) {
    const b = buttons[i];
    $(id).hidden = !b;
    if (b) {
      $(id).textContent = b.text;
      $(id).onclick = () => {
        closeSheet();
        b.onClick?.();
      };
    }
  }
  $("notice-sheet").hidden = false;
  (buttons[1] ? $("notice-first") : $("notice-second")).focus();
}
$("notice-backdrop").addEventListener("click", closeSheet);

// Time the portal refused. It stays on this computer. The line goes away once
// it has been read; the header keeps saying "Not all sent".
const REFUSED_WHY = {
  too_old: "Older than 14 days",
  manual_off: "Manual time was turned off before this was sent",
  manual_past: "Too far back for manual time",
  overlap: "Overlaps time already saved",
};
let refusedRead = 0;
const refusedMin = () => unsent.refused.reduce((n, r) => n + (r.e - r.s), 0) / 60000;
function renderRefused() {
  setBanner(
    "refused",
    unsent.refused.length > refusedRead
      ? { look: "amber", icon: "warn", title: `${hm(refusedMin())} couldn't be sent`, action: "Details", onAction: showRefused }
      : null,
  );
}
function showRefused() {
  const day = (ms) => {
    const d = new Date(ms);
    if (dayStart(ms) === dayStart(now())) return "Today";
    return `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}`;
  };
  showSheet({
    title: `${hm(refusedMin())} couldn't be sent`,
    text: "It's kept on this computer.",
    lines: unsent.refused.map((r) => [`${day(r.s)}, ${t12(minOfDay(r.s))} – ${t12(minOfDay(r.e))}`, REFUSED_WHY[r.reason] || "The portal couldn't read it"]),
    after: "Tell your admin.",
    buttons: [{ text: "Close" }],
  });
  refusedRead = unsent.refused.length;
  void window.tracker.storeSet("refusedRead", { uid: currentUser?.uid, count: refusedRead });
  renderRefused();
}
$("sync-pill").addEventListener("click", () => {
  if (unsent.refused.length) showRefused();
});

function resetStuckButtons() {
  try {
    if (!working() && startBtn && startBtn.disabled) {
      resetStartButton();
    }
  } catch (_) {}
}

// ─── Working on: the Linear ticket, or a note ───────────────────────────────
// Start needs a ticket, or an added note in note mode; without one the button
// opens the menu (or goes to the note box).
const canStartWith = () => (noteMode ? isNote(selectedTicket) : !!selectedTicket);

function resetStartButton() {
  startBtn.disabled = false;
  setStartText(
    canStartWith()
      ? "Start"
      : noteMode
        ? "Add a note to start"
        : "Choose a ticket to start",
  );
}
function setStartText(text) {
  $("start-btn-text").textContent = text;
}

// Today's notes for the menu (newest first), as pickable rows.
function notesForMenu() {
  if (!currentUser || todayNotes.uid !== currentUser.uid || todayNotes.day !== dayKey(Date.now())) {
    return [];
  }
  return todayNotes.notes
    .map((n) => noteTask(n.title, currentUser.uid, Date.now()))
    .filter(Boolean);
}

function renderTicketPicker() {
  picker.update({
    tickets: ticketList.tickets,
    selected: selectedTicket,
    fetchedAtMs: ticketList.fetchedAtMs,
    loading: ticketsLoading,
    error: ticketsError,
    required: !canStartWith() && !working(),
    noteMode,
    noteText: noteDraft,
    noteEditing,
    noteAdding,
    notes: notesForMenu(),
  });
}

// The header link: "No ticket? Write a note" / "Pick a ticket instead".
// Switching back to tickets keeps a note that is already the task until a
// ticket is picked.
function setNoteMode(on) {
  noteMode = !!on;
  noteEditing = false;
  noteAdding = false;
  noteDraft = "";
  renderTicketPicker();
  if (!working() && !startBtn.disabled) resetStartButton();
  // A note that is already the task shows as a locked field; else the box.
  if (noteMode && !isNote(selectedTicket)) picker.focusNote?.();
}

function openNewNote() {
  noteMode = true;
  noteEditing = false;
  noteAdding = isNote(selectedTicket); // else the empty box shows anyway
  noteDraft = "";
  renderTicketPicker();
  if (!working() && !startBtn.disabled) resetStartButton();
  picker.focusNote?.();
}

// Makes a confirmed note the task ("Add note", "Save", or a row of today's
// notes). Blank or too long: nothing happens. The same text as the current
// note: nothing changes. Running: the open block ends and a new one starts
// on the note, like a ticket switch.
async function pickNote(text) {
  if (!currentUser) return false;
  const note = noteTask(text, currentUser.uid, Date.now());
  if (!note) {
    renderTicketPicker();
    return false;
  }
  noteMode = true;
  noteEditing = false;
  noteAdding = false;
  noteDraft = "";
  todayNotes = rememberNote(todayNotes, note, currentUser.uid, note.pickedDay);
  void window.tracker.storeSet("todayNotes", todayNotes);
  if (
    selectedTicket?.id === note.id &&
    selectedTicket.title === note.title &&
    selectedTicket.pickedDay === note.pickedDay
  ) {
    renderTicketPicker();
    if (!working() && !startBtn.disabled) resetStartButton();
    return true;
  }
  selectedTicket = note;
  await saveSelectedTicket();
  renderTicketPicker();
  if (!working()) {
    if (!startBtn.disabled) resetStartButton();
    return true;
  }
  followPick();
  return true;
}

function saveSelectedTicket() {
  return window.tracker.storeSet("selectedTicket", selectedTicket);
}

// The ticket or note as the portal keeps it.
function taskFor(ticket) {
  if (!ticket) return null;
  const { at: _at, projectId: _p, statusType: _s, ...snapshot } = taskSnapshot(ticket, 0);
  return { key: ticket.id, ...Object.fromEntries(Object.entries(snapshot).filter(([, v]) => v)), title: snapshot.title || "" };
}

// A pick stays for today: yesterday's isn't carried over, unless its work is.
function keepPickToday() {
  if (!selectedTicket) return;
  selectedTicket.pickedDay = dayKey(now());
  void saveSelectedTicket();
}
function forgetYesterdaysPick() {
  if (!selectedTicket || selectedTicket.pickedDay === dayKey(now())) return;
  if (isNote(selectedTicket)) noteMode = false;
  selectedTicket = null;
  void saveSelectedTicket();
  renderTicketPicker();
  if (!startBtn.disabled) resetStartButton();
}

async function pickTicket(ticket) {
  if (!currentUser) return;
  const next = {
    uid: currentUser.uid,
    ...pickTicketFields(ticket),
    pickedDay: dayKey(Date.now()),
  };
  selectedTicket = next;
  noteMode = false; // a ticket ends note mode
  noteEditing = false;
  noteAdding = false;
  await saveSelectedTicket();
  renderTicketPicker();
  if (!working()) {
    if (!startBtn.disabled) resetStartButton();
    return;
  }
  followPick();
}

// Makes the running work follow the picked ticket: the block ends and a new
// one starts on it. As an answer to "Still working on this?", everything since
// the work started by itself moves to it.
function followPick() {
  if (!working() || !selectedTicket) return;
  const { moved, from } = work.setTask(now(), taskFor(selectedTicket));
  saveWork();
  afterChange();
  if (moved >= 60e3) showToast(`${hm(moved / 60000)} since ${t12(minOfDay(from))} moved to ${selectedTicket.identifier || "your note"}`);
}

// The open tickets from Linear, through the portal. Only reloads when asked
// (reload icon), at sign-in, or when the menu opens on an old list.
async function loadTickets({ force = false } = {}) {
  const user = currentUser;
  if (!user || ticketsLoading) return;
  // Opening the menu reloads only an old list; after a failed load the menu
  // shows why, and "Try again" or the reload icon retries.
  const lastTry = ticketsError?.atMs || ticketList.fetchedAtMs;
  if (!force && lastTry && Date.now() - lastTry < STALE_MS) return;

  ticketsLoading = true;
  renderTicketPicker();
  let res;
  try {
    const token =
      typeof user.getIdToken === "function" ? await user.getIdToken() : "";
    res = await window.tracker.getLinearTickets(token);
  } catch (err) {
    res = { ok: false, code: "offline", message: err?.message || "" };
  }
  ticketsLoading = false;
  if (currentUser?.uid !== user.uid) return; // signed out meanwhile

  if (res?.ok) {
    ticketList = {
      uid: user.uid,
      tickets: (res.tickets || []).map(pickTicketFields),
      fetchedAtMs: Date.now(),
    };
    ticketsError = null;
    void window.tracker.storeSet("linearTickets", ticketList);
    await followSelectedTicket();
  } else {
    ticketsError = {
      code: res?.code || "error",
      message: res?.message || "",
      atMs: Date.now(),
    };
    void window.tracker.logEvent?.(
      "linear",
      `tickets not loaded: ${ticketsError.code} ${ticketsError.message}`,
    );
  }
  renderTicketPicker();
}

// A reload shows the picked ticket's newest title and status: the portal
// gets them too, so it shows the status the ticket had that day.
async function followSelectedTicket() {
  if (!selectedTicket || isNote(selectedTicket)) return;
  const latest = ticketList.tickets.find((t) => t.id === selectedTicket.id);
  if (!latest || !ticketChanged(selectedTicket, latest)) return;
  selectedTicket = { ...selectedTicket, ...latest };
  await saveSelectedTicket();
  if (!working()) return;
  work.mention(now(), taskFor(selectedTicket));
  saveWork();
}

// At sign-in: this computer's id, the version, the saved list and the pick.
// Yesterday's pick is dropped unless its work goes on.
async function restoreTicketState(uid) {
  deviceId = await window.tracker.storeGet("deviceId");
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await window.tracker.storeSet("deviceId", deviceId);
  }
  try {
    appVersion = (await window.tracker.getAppVersion?.()) || null;
  } catch (_) {
    appVersion = null;
  }
  const cached = await window.tracker.storeGet("linearTickets");
  ticketList =
    cached?.uid === uid && Array.isArray(cached.tickets)
      ? cached
      : { uid, tickets: [], fetchedAtMs: null };
  ticketsError = null;
  const saved = await window.tracker.storeGet("selectedTicket");
  selectedTicket =
    saved?.uid === uid &&
    saved?.id &&
    (working() || saved.pickedDay === dayKey(now()))
      ? saved
      : null;
  noteMode = isNote(selectedTicket);
  noteDraft = "";
  noteEditing = false;
  noteAdding = false;
  const notes = await window.tracker.storeGet("todayNotes");
  todayNotes =
    notes?.uid === uid && notes?.day === dayKey(Date.now()) && Array.isArray(notes.notes)
      ? notes
      : { uid, day: dayKey(Date.now()), notes: [] };
  renderTicketPicker();
}

function forgetTickets() {
  selectedTicket = null;
  noteMode = false;
  noteDraft = "";
  noteEditing = false;
  noteAdding = false;
  todayNotes = { uid: null, day: null, notes: [] };
  ticketList = { uid: null, tickets: [], fetchedAtMs: null };
  ticketsError = null;
  ticketsLoading = false;
  picker.close();
  renderTicketPicker();
}

window.addEventListener("unhandledrejection", (event) => {
  const msg = event?.reason?.message || String(event?.reason || "unknown");
  console.error("Unhandled rejection:", event?.reason);
  void window.tracker.logEvent?.("unhandledrejection", msg);
  try {
    showDiagnostic(`Unexpected error: ${msg}`);
  } catch (_) {}
  resetStuckButtons();
});

window.addEventListener("error", (event) => {
  const msg = event?.error?.message || event?.message || "unknown";
  console.error("Uncaught error:", event?.error || event?.message);
  void window.tracker.logEvent?.("uncaught-error", msg);
  resetStuckButtons();
});

function getMissingPermissions(result) {
  const missing = [];
  if (!result?.screenRecording) missing.push("Screen Recording");
  if (!result?.accessibility) missing.push("Accessibility");
  return missing;
}

function withTimeout(promise, ms, fallbackValue) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallbackValue), ms)),
  ]);
}

// A check that's already running is shared: Start pressed while the app opens
// waits for it.
function checkMacOSPermissions() {
  permissionCheck ??= checkPermissionsOnce().finally(() => (permissionCheck = null));
  return permissionCheck;
}

async function checkPermissionsOnce() {
  if (window.tracker.platform !== "darwin") {
    hidePermissionBanner();
    return {
      screenRecording: true,
      accessibility: true,
      idleTime: true,
      missing: [],
    };
  }

  try {
    const result = await withTimeout(
      window.tracker.checkPermissions(),
      12000,
      null,
    );
    if (result === null) {
      console.error("Permission check timed out");
      return { timedOut: true, missing: [] };
    }
    const missing = getMissingPermissions(result);

    if (result?.needsRelaunch) {
      showPermissionBanner({
        title: "Relaunch needed",
        text: "screen recording was just allowed",
        long: "Screen Recording was granted but needs an app relaunch to take effect. Relaunch now so screenshots and activity tracking work.",
        actionText: "Relaunch",
        onAction: async () => {
          await window.tracker.relaunchApp();
        },
      });
    } else if (missing.length > 0) {
      showPermissionBanner({
        // The design's wording when Screen Recording is off.
        title: !result?.screenRecording ? "Screen recording off" : "Accessibility off",
        text: !result?.screenRecording ? "time isn't saved" : "idle time isn't detected",
        long: `Missing: ${missing.join(" and ")}. ${!result?.screenRecording ? "Screenshots can't be taken, so time isn't being saved. " : ""}Turn on ${missing.join(" and ")} for Activity Tracker in System Settings.`,
        actionText: "Fix it",
        onAction: async () => {
          if (!result?.screenRecording) {
            await window.tracker.openPermissionSettings();
          }
          if (!result?.accessibility) {
            await window.tracker.openAccessibilitySettings();
          }
        },
      });
    } else {
      hidePermissionBanner();
    }

    return { ...result, missing };
  } catch (err) {
    console.error("Permission check failed:", err);
    return null;
  }
}

window.tracker.onUpdateStatus((payload) => {
  const status = payload?.status;
  if (!status) return;

  // Downloading happens quietly; the banner shows once it's ready.
  if (status === "available" || status === "downloading") return;

  if (status === "downloaded") {
    showUpdateBanner({ version: typeof payload?.detail === "string" ? payload.detail : "" });
    return;
  }

  if (status === "not-available") {
    hideUpdateBanner();
    return;
  }

  if (status === "error") {
    hideUpdateBanner();
    const reason = typeof payload?.detail === "string" ? payload.detail : "";
    showToast(
      reason
        ? `Update failed: ${reason.split("\n")[0].slice(0, 200)}`
        : "Update failed. Will retry automatically.",
    );
  }
});

// Locking the screen starts idle time at the last input; unlocking ends it.
// Going to sleep only saves the moment: what comes after is noticed on waking.
window.tracker.onPowerEvent(async (eventName) => {
  if (!working() || restoring) return;
  if (eventName === "lock-screen" || eventName === "display-sleep") {
    const idleSeconds = Number(await window.tracker.getIdleTime());
    startIdle(Number.isFinite(idleSeconds) ? idleSeconds * 1000 : 0);
    return;
  }
  tick();
  if (eventName === "unlock-screen" || eventName === "display-on") {
    if (work.state.away) {
      if (eventName === "unlock-screen") await checkPresence({ here: true });
    } else if (isIdle()) endIdle();
  }
});

// Quit from the tracker's own menu: the work ends, like End.
window.tracker.onQuitAsked?.(async () => {
  try {
    if (working()) {
      endWork();
      await withTimeout(sendUnsent(), 3000, null);
    }
  } finally {
    window.tracker.quitReady();
  }
});

// Closing the window hides it. Said once, so nobody thinks the work ended.
window.tracker.onWindowHidden?.(async () => {
  if (!working() || (await window.tracker.storeGet("hiddenTold"))) return;
  void window.tracker.storeSet("hiddenTold", true);
  const where = window.tracker.platform === "darwin" ? "menu bar" : "tray";
  void window.tracker.showNotification("Still tracking", `Open the tracker from its icon in the ${where}.`);
});

// Mac: the click that brings the window to the front counts for Start only.
let broughtToFrontAtMs = 0;
window.addEventListener("focus", () => (broughtToFrontAtMs = Date.now()));
document.addEventListener(
  "click",
  (e) => {
    if (window.tracker.platform !== "darwin" || Date.now() - broughtToFrontAtMs > 250 || !e.detail) return;
    if (e.target.closest?.("#start-btn, #new-session-btn")) return;
    e.preventDefault();
    e.stopPropagation();
  },
  true,
);

onAuthChange(async (user) => {
  currentUser = user;
  if (user) {
    const { uid } = user;
    restoring = true; // until the saved work is back, Start waits
    startBtn.disabled = true;
    setStartText("Restoring…");
    try {
      await restoreWork(uid);
      if (currentUser?.uid !== uid) return;
      showDashboard(user);
      await startTrackerSettingsWatch(uid);
      await restoreTrackerWeek(uid);
      await restoreTicketState(uid);
      await restoreAutoStart(uid);
    } finally {
      restoring = false;
    }
    if (currentUser?.uid !== uid) return;
    saveWork();
    afterChange();
    forgetYesterdaysPickIfStopped();
    void sendUnsent();
    void loadTrackerWeek();
    startWeekRefresh();
    void loadTickets({ force: true });
    if (work.state.away) void checkPresence();
    else void startNewDay();
    await checkMacOSPermissions();
  } else {
    stopTrackerSettingsWatch();
    clearTimers();
    clearTimeout(retryTimer);
    work = null;
    portalDay = null;
    autoStart = null;
    lastWork = null;
    autoStartTried = "";
    lastLifeMs = 0;
    sendFailed = "";
    unsent = { waiting: 0, pieces: [], pictures: 0, refused: [], adding: [], removing: [], manual: [] };
    manualHours.clear();
    manualOn.clear();
    refusedRead = 0;
    setBanner("refused", null);
    forgetTickets();
    stopWeekRefresh();
    setInactiveUI();
    showLogin();
    hidePermissionBanner();
  }
});
const forgetYesterdaysPickIfStopped = () => {
  if (!working()) forgetYesterdaysPick();
};

// Brings back what this computer knows: the clock, the timer's note, what's
// waiting to be sent and today's numbers. Work that was running ended when it
// was last saved; it goes on when the person is there (checkPresence).
async function restoreWork(uid) {
  if (!clockChecked) clockOffset = Number(await window.tracker.storeGet("clockOffset")) || 0;
  noticeClockChange();
  deviceId = await window.tracker.storeGet("deviceId");
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await window.tracker.storeSet("deviceId", deviceId);
  }
  appVersion = (await window.tracker.getAppVersion?.().catch(() => null)) || null;
  // With internet the clock is right before anything is noted.
  await withTimeout(checkClock(), 5000, false);
  const make = (who, saved) => createWorkLog({ uid: who, saved, device: deviceId, app: appVersion, newId: () => crypto.randomUUID() });

  const saved = await window.tracker.storeGet("work");
  if (saved?.uid && saved.uid !== uid && saved.status !== "stopped") {
    // Someone else's work was left running here: ended for them.
    const theirs = make(saved.uid, saved);
    if (clockChecked) theirs.shift(lastDiff);
    theirs.reopen(now());
    theirs.end(now());
    await window.tracker.queueAdd(saved.uid, theirs.take());
  }
  const mine = make(uid, saved);
  await adoptOldSession(uid, mine);
  if (clockChecked) {
    // Times noted before the app closed, with the clock still unchecked.
    mine.shift(lastDiff);
    void window.tracker.queueChecked(uid, lastDiff);
  }
  mine.reopen(now());
  work = mine;

  const day = await window.tracker.storeGet("portalDay");
  portalDay = day?.uid === uid ? day : null;
  const read = await window.tracker.storeGet("refusedRead");
  refusedRead = read?.uid === uid ? read.count : 0;
  setUnsent(await window.tracker.queueStatus(uid));
  renderRefused();
  // Today's entries, so they (and one still being removed) are there without internet.
  const mineToday = await window.tracker.storeGet("manualToday");
  if (mineToday?.uid === uid && mineToday.date === getPkDateString(new Date(now()))) setManualEntries(mineToday.date, mineToday.entries);
}

// ─── The day of the update ──────────────────────────────────────────────────
// A tracker up to 1.0.12 that was cut off left an open session in Firestore.
// It's ended there the way that tracker would have, and nothing new is sent
// before that's done: the portal brings the old part in with the first event.
const OLD_KEYS = [
  "sessionId", "sessionStartTime", "sessionStartedAtMs", "sessionUserId", "sessionElapsedMs", "sessionIdleMs",
  "sessionPaused", "sessionPersistedAtMs", "sessionSegments", "pendingSessionEndAtMs", "workStartedDay",
];
let oldSession = null; // { uid, id, data }

async function adoptOldSession(uid, log) {
  const [id, owner, startedAt, savedAt, pendingEnd, segments, wasPaused, elapsed, idle, adopted] = await Promise.all(
    ["sessionId", "sessionUserId", "sessionStartedAtMs", "sessionPersistedAtMs", "pendingSessionEndAtMs", "sessionSegments", "sessionPaused", "sessionElapsedMs", "sessionIdleMs", "oldSessionAdopted"].map((k) => window.tracker.storeGet(k)),
  );
  oldSession = null;
  if (!id || owner !== uid || !Number(startedAt)) return;
  const start = Number(startedAt);
  // Sessions ended at 23:59:59 of the day they started.
  const lastMoment = dayStart(start + 36 * 3600e3 - (start - dayStart(start))) - 1;
  const end = Math.min(...[Number(savedAt), Number(pendingEnd), lastMoment].filter((x) => x > start), lastMoment);
  const blocks = [...(segments?.log || []), ...(segments?.open ? [{ ...segments.open, e: end }] : [])]
    .filter((b) => b.s < end)
    .map((b) => ({ ...b, e: Math.min(b.e, end) }))
    .filter((b) => b.e > b.s);
  const seconds = (k) => Math.floor(blocks.filter((b) => b.k === k).reduce((n, b) => n + (b.e - b.s), 0) / 1000);
  const idleS = blocks.length ? seconds("i") : Math.floor((Number(idle) || 0) / 1000);
  oldSession = {
    uid,
    id,
    data: {
      startTime: new Date(start),
      endTime: new Date(end),
      duration: blocks.length ? seconds("a") : Math.max(0, Math.floor((Number(elapsed) || 0) / 1000) - idleS),
      idleTime: idleS,
      ...(blocks.length ? { segments: blocks } : {}),
    },
  };
  if (adopted === id) return;
  log.adopt(end, !!wasPaused);
  await window.tracker.storeSet("work", log.state);
  await window.tracker.storeSet("oldSessionAdopted", id);
}

async function closeOldSession(uid) {
  if (!oldSession || oldSession.uid !== uid) return true;
  const { id, data } = oldSession;
  // Offline, Firestore's write waits without an answer: try again later.
  const done = await withTimeout(endOldSession(id, data).then(() => true), 15000, false).catch((err) => {
    console.error("Failed to end the old session:", err);
    return false;
  });
  if (!done) return false;
  for (const key of OLD_KEYS) await window.tracker.storeSet(key, null);
  oldSession = null;
  return true;
}

// The form's Sign in button and Enter in either field.
$("login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void handleLogin();
});

async function handleLogin() {
  const email = emailInput.value.trim();
  const password = passInput.value;
  const remember = rememberCheckbox ? rememberCheckbox.checked : true;

  if (!email || !password) {
    loginError.textContent = "Please enter your email and password.";
    return;
  }

  loginError.textContent = "";
  loginBtn.disabled = true;
  loginBtn.textContent = "Signing in\u2026";

  try {
    await loginUser(email, password, remember);
    // Persist the preference and the email only \u2014 never the password.
    await window.tracker.storeSet("rememberMe", remember);
    await window.tracker.storeSet("savedEmail", remember ? email : null);
  } catch (err) {
    loginError.textContent = friendlyAuthError(err);
  } finally {
    loginBtn.disabled = false;
    loginBtn.textContent = "Sign in";
  }
}

// Time on this computer that the portal doesn't have yet, in minutes.
function unsentMin() {
  const covered = portalDay?.covered || 0;
  const pieces = [...unsent.pieces];
  const open = work?.state.open;
  if (open && !pieces.some((p) => p.s === open.s)) pieces.push({ s: open.s, e: now() });
  return pieces.reduce((n, p) => n + Math.max(0, p.e - (p.manual ? p.s : Math.max(p.s, covered))), 0) / 60000;
}

logoutBtn.addEventListener("click", async () => {
  logoutBtn.disabled = true;
  // Say "still here" first: it shows whether the portal can be reached.
  const result = await withTimeout(sendUnsent({ alive: working() ? work.alive(now()) : null }), 6000, { ok: false });
  logoutBtn.disabled = false;
  if (result.ok && !unsent.waiting && !unsent.pictures) {
    await signOutNow();
    return;
  }
  const min = unsentMin();
  showSheet({
    title: min >= 1 ? `${hm(min)} not sent yet` : "Not everything is sent yet",
    text: "It stays on this computer. Sign in here within 14 days to send it.",
    buttons: [{ text: "Sign out", onClick: () => void signOutNow() }, { text: "Stay signed in" }],
  });
});

async function signOutNow() {
  if (working()) {
    endWork();
    await withTimeout(sendUnsent(), 5000, null);
  }
  try {
    for (const key of ["selectedTicket", "linearTickets", "todayNotes", "trackerWeek", "portalDay", "manualToday", "lastWork"]) {
      await window.tracker.storeSet(key, null);
    }
    await logoutUser();
    showToast("Logged out successfully.");
  } catch (err) {
    console.error("Logout failed:", err);
    showToast("Logout failed. Please try again.");
  }
}

// ─── Start, pause, end ──────────────────────────────────────────────────────
// The only places that change what the timer does. None of them needs the
// internet. afterChange() then sets the window to match.
startBtn.addEventListener("click", async () => {
  if (!work || working()) return;
  void window.tracker.logEvent?.("start", "Start clicked");
  // In note mode an added note is needed; typed but not added: the note box.
  if (noteMode && !isNote(selectedTicket)) {
    picker.focusNote?.();
    return;
  }
  // A ticket (or note) is required, picked today (yesterday's isn't carried over).
  forgetYesterdaysPick();
  if (!selectedTicket) {
    picker.open();
    return;
  }
  await beginWork();
});

// Starts on the picked ticket, once the Mac's permissions are there. asks: it
// starts by itself, so the window asks whether it's still that ticket.
async function beginWork({ asks = false } = {}) {
  startBtn.disabled = true;
  setStartText("Starting…");

  if (window.tracker.platform === "darwin") {
    const perm = await checkMacOSPermissions();
    void window.tracker.logEvent?.("start", `permissions result: ${JSON.stringify(perm)}`);
    const problem = !perm
      ? "Could not verify permissions — please try again."
      : perm.timedOut
        ? "Permission check timed out — please try again."
        : perm.needsRelaunch
          ? "Relaunch required before starting — see the banner above."
          : perm.missing.length
            ? `Can't start — grant: ${perm.missing.join(", ")}.`
            : "";
    if (problem) {
      showToast(problem);
      resetStartButton();
      return false;
    }
  }
  if (!work || working()) return false;
  keepPickToday();
  work.start(now(), taskFor(selectedTicket), { asks });
  saveWork();
  afterChange();
  return true;
}

stopBtn.addEventListener("click", () => {
  if (!working()) return;
  noticeClockChange();
  if (paused()) work.resume(now(), taskFor(selectedTicket));
  else {
    if (isIdle()) work.active(now());
    work.pause(now());
  }
  saveWork();
  afterChange();
});

endBtn.addEventListener("click", endWork);
function endWork() {
  if (!working()) return;
  noticeClockChange();
  work.end(now());
  saveWork();
  afterChange();
}

// Is the person here? Their last input was less than a minute ago.
const HERE_MS = 60 * 1000;
async function personIsHere() {
  const idleSeconds = Number(await window.tracker.getIdleTime().catch(() => 0));
  return !(idleSeconds * 1000 >= HERE_MS);
}

// Work that stopped by itself (sleep, a shutdown, a crash, an update) goes on
// at the next input. On a new day only with auto-start on, on a working day
// from 6 AM; otherwise the day waits for Start.
let askingForDay = false;
async function checkPresence({ here = false } = {}) {
  if (!work?.state.away || restoring || askingForDay) return;
  const log = work;
  const newDay = log.awaySinceEarlierDay(now());
  if (newDay && !autoStartOn()) return waitForStart();
  if (!here && !(await personIsHere())) return;
  if (newDay && beforeDayStarts()) return waitForStart();
  if (newDay) {
    askingForDay = true;
    const goesOn = await isWorkday().finally(() => (askingForDay = false));
    if (work !== log || !log.state.away) return;
    if (!goesOn) return waitForStart();
  }
  comeBack();
}
function waitForStart() {
  work.dayOver();
  saveWork();
  afterChange();
  forgetYesterdaysPick();
}

// The work goes on, on the same ticket. On a new day the window asks whether
// it's still that one.
function comeBack() {
  if (!work?.state.away || restoring) return;
  noticeClockChange();
  const { asks } = work.comeBack(now(), taskFor(selectedTicket));
  keepPickToday();
  saveWork();
  afterChange();
  if (asks) sayStarted();
  else showToast("Tracking again.");
}
// The window may be hidden, and nobody should be tracked without knowing.
function sayStarted() {
  const what = selectedTicket?.identifier || selectedTicket?.title || "your last ticket";
  void window.tracker.showNotification("Tracking started", `On ${what}. Still working on this?`);
}

// ─── Auto-start (the switch in the account menu) ────────────────────────────
// Off until someone turns it on, on this computer, for themselves. On: each
// working day starts on their last ticket at the first input, also after End.
// Never before 6 AM: someone at the computer at night isn't starting their day.
const DAY_STARTS_HOUR = 6;
const beforeDayStarts = () => new Date(now()).getHours() < DAY_STARTS_HOUR;
// Work until 1 AM belongs to the evening before, or the morning wouldn't start.
// For auto-start only: hours stay on their own calendar day.
function workDay(ms) {
  const d = new Date(ms);
  if (d.getHours() < DAY_STARTS_HOUR) d.setDate(d.getDate() - 1);
  return dayKey(d.getTime());
}
let autoStart = null; // { uid, since, told }: turned on that day, so from the next one; told: has read the rules
let lastWork = null; // { uid, day, ticket }: the last day with work, and on what
// Ended this recently (just before midnight, say): the day isn't new yet.
const REST_MS = 4 * 60 * 60 * 1000;
const autoStartOn = () => !!currentUser && autoStart?.uid === currentUser.uid;

async function restoreAutoStart(uid) {
  const [on, last] = await Promise.all(["autoStart", "lastWork"].map((k) => window.tracker.storeGet(k)));
  autoStart = on?.uid === uid ? on : null;
  lastWork = last?.uid === uid ? last : null;
  renderAutoStart();
  // On since before the 6 AM rule: they haven't read what it does.
  if (autoStart && !autoStart.told) showAutoStartRules();
}
function renderAutoStart() {
  $("auto-start-btn").setAttribute("aria-checked", autoStartOn() ? "true" : "false");
}
$("auto-start-btn").addEventListener("click", () => {
  if (!currentUser) return;
  autoStart = autoStartOn() ? null : { uid: currentUser.uid, since: workDay(now()) };
  void window.tracker.storeSet("autoStart", autoStart);
  renderAutoStart();
  if (autoStart) showAutoStartRules("auto-start-btn");
});
$("auto-start-how").addEventListener("click", () => showAutoStartRules("auto-start-how"));

function showAutoStartRules(openedFrom) {
  const fromTomorrow = autoStart?.since === workDay(now());
  showSheet({
    title: autoStartOn() ? "Auto-start is on" : "How auto-start works",
    text: `${fromTomorrow ? "From your next" : "Each"} workday, tracking starts by itself.`,
    info: true,
    lines: [
      ["When", "You first use your computer, from 6 AM"],
      ["Ticket", "Your last one. You can change it"],
      ["Skips", "Weekends, days off, holidays and leave"],
      ["Not working?", "Press End. It won't start again that day"],
    ],
    buttons: [null, { text: "Got it" }],
    onClose: () => {
      if (autoStartOn() && !autoStart.told) {
        autoStart = { ...autoStart, told: true };
        void window.tracker.storeSet("autoStart", autoStart);
      }
      if (openedFrom) $(openedFrom).focus();
    },
  });
}

function rememberLastWork() {
  if (!working() || work.state.away || !selectedTicket) return;
  const day = workDay(now());
  if (lastWork?.uid === currentUser.uid && lastWork.day === day && lastWork.ticket.id === selectedTicket.id) return;
  lastWork = { uid: currentUser.uid, day, ticket: { ...selectedTicket } };
  void window.tracker.storeSet("lastWork", lastWork);
}

// Not at the weekend, on their day off, a holiday or a full day's leave.
async function isWorkday() {
  const weekday = new Date(now()).getDay();
  if (weekday === 0 || weekday === 6) return false;
  const today = getPkDateString(new Date(now()));
  if (trackerWeek?.today !== today) await withTimeout(weekRequest || loadTrackerWeek(), 10000, null);
  if (trackerWeek?.today === today) {
    const day = trackerWeek.days.find((d) => d.today);
    return !!day && !day.off && !day.holiday && !(day.leave && !day.leave.startsWith("Half day"));
  }
  // Without internet: their regular days off, from the last week known.
  const label = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][weekday];
  return !trackerWeek?.days.find((d) => d.label === label)?.off;
}

let autoStartTried = ""; // the day it was tried: a missing permission isn't asked for again and again
async function startNewDay() {
  if (!work || working() || restoring || askingForDay || startBtn.disabled || noteDraft || !autoStartOn() || !lastWork) return;
  if (beforeDayStarts()) return;
  const log = work;
  const today = workDay(now());
  if (autoStartTried === today || autoStart.since === today || lastWork.day === today) return;
  if (now() - (log.state.endedAt || 0) < REST_MS || !(await personIsHere())) return;
  if (askingForDay) return;
  askingForDay = true;
  const goesOn = await isWorkday().finally(() => (askingForDay = false));
  if (!goesOn || work !== log || working() || startBtn.disabled) return;
  autoStartTried = today;
  if (selectedTicket?.pickedDay !== today) {
    if (isNote(lastWork.ticket)) await pickNote(lastWork.ticket.title);
    else {
      selectedTicket = { ...lastWork.ticket };
      noteMode = false;
      keepPickToday();
      renderTicketPicker();
    }
  }
  if (await beginWork({ asks: true })) sayStarted();
}
$("still-yes").addEventListener("click", () => {
  work?.answered();
  saveWork();
  afterChange();
});
$("still-change").addEventListener("click", () => picker.open());

function startIdle(idleMs) {
  if (!working() || paused() || work.state.open?.k !== "a") return;
  work.idle(now(), now() - Math.max(0, idleMs));
  saveWork();
  afterChange();
}
function endIdle() {
  if (!isIdle()) return;
  work.active(now());
  saveWork();
  afterChange();
}

// Sets the window and the timers to what the work log says.
function afterChange() {
  const running = working() && !paused() && !work.state.away;
  if (running) {
    if (!timerInterval) timerInterval = setInterval(renderTimer, 1000);
    if (!screenshotTimeout) scheduleNextScreenshot();
  } else {
    clearInterval(timerInterval);
    timerInterval = null;
    clearTimeout(screenshotTimeout);
    screenshotTimeout = null;
  }
  if (working() && !paused()) startIdlePoll();
  else stopIdlePoll();
  if (working()) {
    renderTicketPicker();
    stopBtn.disabled = false;
    endBtn.disabled = false;
    renderTimer();
    renderSession();
  } else setInactiveUI();
}

function renderTimer() {
  timerDisplay.textContent = clock(work.elapsed(now()) / 1000);
  renderTodayTotalTime();
}

// Today's manual entries as merged windows (overlaps count once), in ms.
function manualWindows(entries = manualEntries) {
  return mergeWindows(
    entries.map((e) => ({ start: e.start.getTime(), end: e.end.getTime() })),
  );
}

// Today: what the portal has, plus what this computer did since. Manual time
// replaces the tracked time it covers.
function renderTodayTotalTime() {
  if (!todayActiveTime || !work) return;
  const at = now();
  const today = getPkDateString(new Date(at));
  const from = Math.max(portalDay?.covered || 0, dayStart(at));
  const windows = manualWindows();
  const known = portalDay?.date === today ? portalDay : null;
  // An entry the portal hasn't answered yet: its totals still have the time
  // that entry replaces, so take out what this computer tracked there.
  const answered = manualWindows(manualEntries.filter((m) => !unsent.adding.includes(m.id)));
  const replaced = (between) => between(dayStart(at), from, at, answered) - between(dayStart(at), from, at, windows);
  const active = (Math.max(0, (known?.active || 0) - replaced(work.activeBetween)) + work.activeBetween(from, at, at, windows)) / 60000;
  const idle = (Math.max(0, (known?.idle || 0) - replaced(work.idleBetween)) + work.idleBetween(from, at, at, windows)) / 60000;
  // While it runs, whole minutes; after that, rounded like Weekly Hours. The
  // two always add up to the tracked time: the one growing now takes the rest,
  // so the other's number stands still.
  const whole = working() ? Math.floor : Math.round;
  const min = whole(active + idle);
  todayTracked = { min, idle: isIdle() ? min - whole(active) : Math.min(min, whole(idle)) };
  todayActiveTime.textContent = hm(min - todayTracked.idle);
  $("today-idle-time").textContent = hm(todayTracked.idle);
  if (manualTimeValue) manualTimeValue.textContent = hm(todayManualMin());
  renderTargets();
}

const SCREENSHOT_BLOCK_MIN_OFFSET_MS = 1 * 60 * 1000;
// Timers can fire a little late: the picture must still fall in its own block.
const SCREENSHOT_BLOCK_END_MARGIN_MS = 10 * 1000;

function startIdlePoll() {
  if (idlePollInterval) return;
  idlePollInterval = setInterval(async () => {
    if (!working() || paused() || restoring) return;
    if (work.state.away) {
      await checkPresence();
      return;
    }
    try {
      const idleSeconds = Number(await window.tracker.getIdleTime());
      const idleMs = Number.isFinite(idleSeconds) ? idleSeconds * 1000 : 0;
      if (!working() || paused() || work.state.away) return;
      if (idleMs >= getIdleThresholdMs() && !isIdle()) {
        startIdle(idleMs); // idle counts toward the day's total, same as the portal
      } else if (isIdle() && now() - idleMs > work.state.open.s + IDLE_INPUT_TOLERANCE_MS) {
        // Back only once there has been input since idle began. A plain
        // "under 15 min" check would end a screen-lock idle 10s after it starts.
        endIdle();
        showToast("Session active again.");
      }
    } catch (err) {
      console.error("Idle poll error:", err);
    }
  }, 10000);
}

function stopIdlePoll() {
  clearInterval(idlePollInterval);
  idlePollInterval = null;
}

// One screenshot at a random moment of every block (10 minutes unless an
// admin changed it) of the timer's time, so breaks don't count.
let nextScreenshotBlock = null;
function scheduleNextScreenshot() {
  if (screenshotTimeout) clearTimeout(screenshotTimeout);
  screenshotTimeout = null;
  if (!working() || paused() || work.state.away) return;
  const nowElapsed = work.elapsed(now());
  const blockMs = getScreenshotBlockMs();

  const currentBlock = Math.floor(nowElapsed / blockMs);
  const currentBlockStart = currentBlock * blockMs;
  const currentWindowStart = currentBlockStart + SCREENSHOT_BLOCK_MIN_OFFSET_MS;

  const targetBlock =
    nowElapsed < currentWindowStart ? currentBlock : currentBlock + 1;
  const targetBlockStart = targetBlock * blockMs;
  const minOffset = targetBlockStart + SCREENSHOT_BLOCK_MIN_OFFSET_MS;
  const maxOffset = targetBlockStart + blockMs - SCREENSHOT_BLOCK_END_MARGIN_MS;

  const randWindow = Math.max(1, maxOffset - minOffset);
  const targetElapsed = minOffset + Math.floor(Math.random() * randWindow);

  const delay = Math.max(0, targetElapsed - nowElapsed);
  nextScreenshotBlock = {
    blockStartElapsedMs: targetBlockStart,
    blockEndElapsedMs: targetBlockStart + blockMs,
  };
  screenshotTimeout = setTimeout(captureAndSave, delay);
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load screenshot image"));
    img.src = url;
  });
}

// Each screenshot is stored in two sizes: for lists, and as it was. Heights are per monitor, so a
// multi-monitor capture keeps every screen readable. `height: null` = the
// monitor's real size.
const SCREENSHOT_VERSIONS = [
  { name: "thumb", height: 169, quality: 0.5 },
  { name: "full", height: null, quality: 0.8 },
];

// Stitches all screens side by side, each at its real size, and encodes every
// version as WebP. Returns { thumb, full } blobs.
async function buildScreenshotVersions(screens) {
  if (!Array.isArray(screens) || screens.length === 0) {
    throw new Error("No screenshot data received");
  }

  const images = await Promise.all(screens.map((s) => loadImage(s.dataUrl)));
  const sizes = images.map((img, i) => ({
    width: screens[i].width || img.naturalWidth,
    height: screens[i].height || img.naturalHeight,
  }));
  const fullWidth = sizes.reduce((sum, s) => sum + s.width, 0);
  const fullHeight = Math.max(...sizes.map((s) => s.height));

  const versions = {};
  for (const { name, height, quality } of SCREENSHOT_VERSIONS) {
    const scale = height ? Math.min(1, height / fullHeight) : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(fullWidth * scale);
    canvas.height = Math.round(fullHeight * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Failed to prepare screenshot canvas");
    }

    let x = 0;
    images.forEach((img, i) => {
      const width = sizes[i].width * scale;
      ctx.drawImage(img, x, 0, width, sizes[i].height * scale);
      x += width;
    });

    versions[name] = await new Promise((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob ? resolve(blob) : reject(new Error("Failed to encode screenshot")),
        "image/webp",
        quality,
      ),
    );
  }
  return versions;
}

function normalizeCapturedScreens(captureResult) {
  if (!Array.isArray(captureResult)) {
    if (Array.isArray(captureResult?.dataUrls)) {
      return captureResult.dataUrls.map((dataUrl, index) => ({
        screenName: `Screen ${index + 1}`,
        displayId: null,
        dataUrl,
      }));
    }
    return [];
  }

  return captureResult
    .map((item, index) => {
      if (typeof item === "string") {
        return {
          screenName: `Screen ${index + 1}`,
          displayId: null,
          dataUrl: item,
        };
      }

      const dataUrl = item?.dataUrl;
      if (!dataUrl) return null;

      return {
        screenName: item.screenName || `Screen ${index + 1}`,
        displayId: item.displayId ? String(item.displayId) : null,
        dataUrl,
        width: item.width || null,
        height: item.height || null,
      };
    })
    .filter(Boolean);
}

// Online or not, the picture is saved on this computer first and then sent.
async function captureAndSave() {
  // On waking up this can run before the next tick: notice the sleep first, so
  // nothing is captured while nobody is there.
  tick();
  screenshotTimeout = null;
  if (!currentUser || !working() || paused() || work.state.away) return;
  const { uid } = currentUser;
  const takenAt = now();
  const { open } = work.state;
  const block = nextScreenshotBlock;

  try {
    const captureResult = await window.tracker.takeScreenshot();
    if (
      !captureResult ||
      (Array.isArray(captureResult) && captureResult.length === 0)
    ) {
      throw new Error(
        "Screenshot capture returned no data. Please check Screen Recording permission.",
      );
    }
    const capturedScreens = normalizeCapturedScreens(captureResult);
    const versions = await buildScreenshotVersions(capturedScreens);

    const displayIds = capturedScreens
      .map((screen) => screen.displayId)
      .filter(Boolean);
    const activityContexts =
      await window.tracker.getActivityContexts(displayIds);
    const activeContext = activityContexts?.active || {
      summary: "Unknown activity",
    };

    if (activityContexts?.permissionError || activityContexts?.needsRelaunch) {
      await checkMacOSPermissions();
    }

    const perScreenContextMap = new Map(
      (activityContexts?.perScreen || [])
        .filter((item) => item?.displayId)
        .map((item) => [String(item.displayId), item]),
    );

    const screenSummaries = capturedScreens.map((screen) => {
      const perScreen = screen.displayId
        ? perScreenContextMap.get(String(screen.displayId))
        : null;
      const summary =
        perScreen?.summary || activeContext.summary || "Unknown activity";
      return `${screen.screenName}: ${summary}`;
    });
    const combinedSummary = screenSummaries.join(" | ");

    console.log("Screen activities:", screenSummaries);

    const summary = combinedSummary || activeContext.summary || "Unknown activity";
    const event = {
      id: crypto.randomUUID(),
      type: "screenshot.added",
      at: takenAt,
      device: deviceId,
      ...(appVersion ? { app: appVersion } : {}),
      shot: {
        id: crypto.randomUUID(),
        at: takenAt,
        app: String(activeContext.appName || "").slice(0, 120),
        title: String(activeContext.windowTitle || "").slice(0, 300),
        summary: summary.slice(0, 500),
        ...(open?.t ? { t: open.t } : {}),
        ...(open?.k === "i" ? { idle: true } : {}),
        // The time it stands for: removed if an admin deletes it.
        win: work ? work.clockTimes(block.blockStartElapsedMs, block.blockEndElapsedMs, takenAt) : [],
      },
    };
    const files = await Promise.all(
      Object.entries(versions).map(async ([version, blob]) => ({ version, bytes: new Uint8Array(await blob.arrayBuffer()) })),
    );
    const status = await window.tracker.pictureAdd(uid, { event, ...(clockChecked ? {} : { fix: ["at", "shot"] }) }, files);
    if (currentUser?.uid === uid) setUnsent(status);
    sendSoon();

    const timeStr = new Date().toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });

    const activityText = combinedSummary ? ` (${combinedSummary})` : "";
    hideDiagnostic();
    showToast(`Screenshot captured at ${timeStr}${activityText}`);
    await window.tracker.showNotification(
      "Team Tracker",
      `Screenshot captured at ${timeStr}${activityText}`,
    );
  } catch (err) {
    console.error("Screenshot failed:", err);
    const friendly = friendlyScreenshotError(err);
    showToast(`Screenshot failed: ${friendly}`);
    showDiagnostic(friendly);
    // If it looks like a Screen Recording problem, surface the banner too so
    // the user can grant access or relaunch.
    if (
      window.tracker.platform === "darwin" &&
      /permission|not allowed|screen recording|no screen sources/i.test(
        err?.message || "",
      )
    ) {
      await checkMacOSPermissions();
    }
  } finally {
    scheduleNextScreenshot();
  }
}

function showDashboard(user) {
  loginView.classList.remove("active");
  dashView.classList.add("active");
  const name = user.displayName || (user.email || "").split("@")[0];
  welcomeMsg.textContent = user.email;
  $("account-name").textContent = name;
  $("account-btn").textContent = (name || "?").trim().charAt(0).toUpperCase();
  $("account-btn").setAttribute("aria-label", `Account: ${name}. Settings and sign out`);
  void window.tracker.getAppVersion?.().then((v) => ($("app-version").textContent = v ? `Version ${v}` : ""));
  renderHeaderDate();
  onlineChanged();
  renderSession();
}

// "Wednesday 18 Nov"
function renderHeaderDate() {
  const d = new Date();
  const day = d.toLocaleDateString("en-GB", { weekday: "long" });
  const month = d.toLocaleDateString("en-GB", { month: "short" });
  $("date-label").textContent = `${day} ${d.getDate()} ${month}`;
}

// The account button's menu (not in the design): who's signed in, the log,
// Sign out.
function setAccountMenu(open) {
  $("account-menu").hidden = !open;
  $("account-backdrop").hidden = !open;
  $("account-btn").setAttribute("aria-expanded", open ? "true" : "false");
}
$("account-btn").addEventListener("click", () => setAccountMenu($("account-menu").hidden));
$("account-backdrop").addEventListener("click", () => setAccountMenu(false));
$("account-menu").addEventListener("click", (e) => {
  // Auto-start leaves it open, so the change is seen.
  if (e.target.closest("button:not(#auto-start-btn, #auto-start-how)")) setAccountMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  // The sheet lies over the menu, so it closes first.
  if (!$("notice-sheet").hidden) closeSheet();
  else if (!$("account-menu").hidden) setAccountMenu(false);
});
$("new-session-btn").addEventListener("click", () => startBtn.click());

function showLogin() {
  setAccountMenu(false);
  dashView.classList.remove("active");
  loginView.classList.add("active");
  passInput.value = "";
  loginError.textContent = "";
  void prefillRememberedEmail();
}

async function prefillRememberedEmail() {
  try {
    const stored = await window.tracker.storeGet("rememberMe");
    // Default to "on" until the user explicitly opts out, so sessions persist
    // and users don't have to sign in every day.
    const remembered = stored == null ? true : Boolean(stored);
    const savedEmail = await window.tracker.storeGet("savedEmail");
    if (rememberCheckbox) rememberCheckbox.checked = remembered;
    emailInput.value = remembered && savedEmail ? savedEmail : "";
  } catch (err) {
    console.error("Failed to prefill remembered email:", err);
    emailInput.value = "";
  }
}

// ─── Session card (design: Tracking, On a break, Not started; Day wrapped
// after End) ─────────────────────────────────────────────────────────────
const PLAY = "M6 4l10 6-10 6z";
const PAUSE = "M6 4h3v12H6zM11 4h3v12h-3z";
let todayTracked = { min: 0, idle: 0 }; // so far today; min is active + idle

// "running" | "paused" | "notStarted" | "ended" (the targets' moods).
function sessionState() {
  if (working()) return paused() ? "paused" : "running";
  const endedAt = work?.state.endedAt;
  return endedAt && dayStart(endedAt) === dayStart(now()) ? "ended" : "notStarted";
}
const minOfDay = (ms) => {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
};

function renderSession() {
  const state = sessionState();
  const ended = state === "ended";
  $("session-card").hidden = ended;
  $("day-summary").hidden = !ended;
  if (ended) {
    $("still-ticket").hidden = true;
    $("ended-at").textContent = t12(minOfDay(work.state.endedAt));
    renderTargets();
    return;
  }
  const [text, color, dot] =
    state === "running"
      ? ["Tracking", "#34d399", "tt-pulse"]
      : state === "paused"
        ? ["On a break", "#fbbf24", ""]
        : ["Not started", "#a1a1aa", ""];
  $("state-text").textContent = text;
  $("status-text").style.color = color;
  $("state-dot").style.background = color;
  $("state-dot").className = dot;
  let sub = "";
  if (state === "running" && work.state.from) sub = `Since ${t12(minOfDay(work.state.from))}`;
  else if (state === "paused") sub = `Break · ${hm((now() - work.state.pausedAt) / 60000)} so far`;
  else if (state === "notStarted" && Number.isFinite(trackerWeek?.usualStartMin)) sub = `Usually starts ~${t12(trackerWeek.usualStartMin).replace(/ [AP]M$/, "")}`;
  $("session-sub").textContent = sub;
  timerDisplay.style.color = state === "running" ? "#f4f4f5" : state === "notStarted" ? "#52525b" : "#a1a1aa";
  startBtn.hidden = state !== "notStarted";
  stopBtn.hidden = state === "notStarted";
  endBtn.hidden = state === "notStarted";
  $("stop-btn-text").textContent = state === "paused" ? "Resume" : "Pause";
  $("stop-btn-icon").setAttribute("d", state === "paused" ? PLAY : PAUSE);
  // After a new day's automatic start: is it still yesterday's ticket?
  $("still-ticket").hidden = !(state === "running" && work.state.ask);
  $("ticket-section").classList.toggle("asks", !$("still-ticket").hidden);
  renderTargets();
}

function setInactiveUI() {
  timerDisplay.textContent = clock(0);
  renderTicketPicker();
  resetStartButton();
  stopBtn.disabled = true;
  endBtn.disabled = true;
  renderSession();
}

// ─── Targets: Today and This week, the coaching line, Mon–Fri ─────────────
// The week comes from the portal (/api/tracker/week); today's minutes are the
// portal's last answer plus the live time on this computer (active + manual).
let trackerWeek = null;
let weekLoadedAtMs = 0;
let weekTriedAtMs = 0;
let weekTimer = null;

function todayManualMin() {
  return Math.round(manualWindows().reduce((sum, w) => sum + (w.end - w.start), 0) / 60000);
}

let weekRequest = null; // the load on its way, if any
function loadTrackerWeek() {
  const request = readTrackerWeek().finally(() => {
    if (weekRequest === request) weekRequest = null;
  });
  weekRequest = request;
  return request;
}
async function readTrackerWeek() {
  if (!currentUser || !window.tracker.getTrackerWeek) return;
  const askedAt = Date.now();
  weekTriedAtMs = askedAt;
  try {
    const token = await currentUser.getIdToken();
    const res = await window.tracker.getTrackerWeek(token);
    // Two loads can overlap (sign-in, then a change): the newer one wins.
    if (res?.ok && res.week?.days?.length && askedAt >= weekLoadedAtMs) {
      trackerWeek = res.week;
      weekLoadedAtMs = askedAt;
      void window.tracker.storeSet("trackerWeek", { uid: currentUser.uid, week: trackerWeek });
      useWeekForToday(askedAt);
    }
  } catch (err) {
    console.error("Failed to load the week:", err);
  }
  renderSession();
}
// Today as the week's answer has it, unless an event was answered since it was
// asked: those answers are newer and exact (this one is in whole minutes). It
// brings in work on another computer, and manual time when the app opens.
function useWeekForToday(askedAt) {
  const today = trackerWeek.days.find((d) => d.today);
  if ((portalDay?.atMs || 0) >= askedAt) return;
  if (today && Number.isFinite(today.active)) {
    const near = (ms, min) => Math.abs(ms / 60000 - (min || 0)) < 1;
    const same = portalDay?.date === trackerWeek.today && near(portalDay.active, today.active) && near(portalDay.idle, today.idle);
    if (!same) portalDay = { uid: currentUser.uid, date: trackerWeek.today, active: today.active * 60000, idle: (today.idle || 0) * 60000, covered: portalDay?.covered || 0, atMs: askedAt };
  }
  if (Array.isArray(trackerWeek.todayManual) && !unsent.adding.length && !unsent.removing.length) {
    setManualEntries(trackerWeek.today, trackerWeek.todayManual.map((m) => ({ id: m.id, start: Date.parse(m.start), end: Date.parse(m.end), note: m.note, t: m.t })));
  }
  renderTodayTotalTime();
}
// The last week shown, so the rings appear straight away (and offline).
async function restoreTrackerWeek(uid) {
  try {
    const saved = await window.tracker.storeGet("trackerWeek");
    if (saved?.uid === uid && saved.week?.mon) trackerWeek = saved.week;
  } catch (_) {}
}
// Every hour, and when the date changes (checked every 15 seconds,
// which also keeps "Break · Xm so far" current).
function startWeekRefresh() {
  clearInterval(weekTimer);
  weekTimer = setInterval(() => {
    renderHeaderDate();
    if (paused()) renderSession(); // "Break · 6m so far"
    const today = getPkDateString(new Date(now()));
    if (manualDay && manualDaysFor !== today) refreshManualDays();
    const due = Date.now() - weekLoadedAtMs > 60 * 60 * 1000 || (trackerWeek && trackerWeek.today !== today);
    // A failed load (offline) is tried again once a minute, not every tick.
    if (due && Date.now() - weekTriedAtMs > 60 * 1000) void loadTrackerWeek();
  }, 15 * 1000); // often enough for "Break · Xm so far"
}
function stopWeekRefresh() {
  clearInterval(weekTimer);
  weekTimer = null;
  trackerWeek = null;
}

// What shows on hover, in the style of the portal's dashboard charts: hours
// against the goal, then active, idle and manual with their share.
const tipHtml = ({ label, tip, parts }) => {
  const worked = parts.filter((p) => p.min > 0);
  const bar = worked.length ? `<span class="tt-pop-bar">${worked.map((p) => `<span style="flex: ${p.min} 1 0; background: ${p.color}"></span>`).join("")}</span>` : "";
  const rows = parts.map((p) => `<span class="tt-pop-row"><i style="background: ${p.color}"></i>${p.name}<em>${hm(p.min)}</em><span>${p.share.replace("<", "&lt;")}</span></span>`);
  return `<span class="tt-pop" aria-hidden="true"><b>${label}</b><span>${tip}</span>${bar}${rows.join("")}</span>`;
};
const ringHtml = (r) => `
  <div role="img" aria-label="${r.aria.replaceAll("<", "&lt;")}" class="tt-tip" style="display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 10px 8px 10px; border-radius: 14px; background: #141416; border: 1px solid ${r.cardBorder}">
    ${tipHtml(r)}
    <span style="font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: #a1a1aa">${r.label}</span>
    <span style="position: relative; width: 98px; height: 98px">
      <svg viewBox="0 0 120 120" width="98" height="98" aria-hidden="true">
        <circle cx="60" cy="60" r="48" fill="none" stroke="#27272a" stroke-width="11"/>
        ${r.arcs.map((a) => `<circle cx="60" cy="60" r="48" fill="none" stroke="${a.color}" stroke-width="11" stroke-dasharray="${a.dash}" stroke-dashoffset="${a.offset}" transform="rotate(-90 60 60)"/>`).join("")}
        ${r.hasTick ? `<line x1="60" y1="4" x2="60" y2="20" stroke="#f4f4f5" stroke-width="2.5" stroke-linecap="round" transform="rotate(${r.tickDeg} 60 60)"/>` : ""}
      </svg>
      <span style="position: absolute; inset: 0; display: flex; align-items: center; justify-content: center"><span style="display: flex; align-items: baseline; gap: 1px; line-height: 1"><span style="font-size: 24px; font-weight: 700; letter-spacing: -0.02em">${r.pct}</span>${r.of ? '<span style="font-size: 13px; font-weight: 600; color: #a1a1aa">%</span>' : ""}</span></span>
    </span>
    <span style="display: flex; flex-direction: column; align-items: center; gap: 2px; text-align: center"><span style="font-size: 14px; font-weight: 600; color: #f4f4f5">${r.value} <span style="font-weight: 400; color: #a1a1aa">${r.of}</span></span>
      <span style="display: flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; color: ${r.subColor}">${r.met ? '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>' : ""}${r.sub}</span></span>
  </div>`;
const dayHtml = (d) => `
  <span role="listitem" aria-label="${d.aria.replaceAll("<", "&lt;")}" class="tt-tip" style="display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px 2px 5px; border-radius: 10px; background: ${d.bg}; border: 1px solid ${d.border}">
    ${tipHtml(d)}
    <span style="font-size: 11px; font-weight: 600; color: ${d.labelColor}">${d.label}</span>
    <span aria-hidden="true" style="display: flex; flex-direction: column-reverse; width: 12px; height: 26px; border-radius: 5px; background: ${d.track}; overflow: hidden">${d.fills.map((f) => `<span style="flex: none; height: ${f.height}; background: ${f.color}"></span>`).join("")}</span>
    <span style="font-size: 11px; color: ${d.valueColor}; white-space: nowrap">${d.value}</span>
  </span>`;

let lastTargetsHtml = "";
function renderTargets() {
  const section = $("targets");
  if (!section) return;
  const manual = todayManualMin();
  const live = { min: todayTracked.min + manual, idle: todayTracked.idle, manual };
  const days = trackerWeek ? daysFromWeek(trackerWeek, live) : null;
  // Day wrapped: today's total even without the week.
  $("summary-today").textContent = hm(live.min);
  if (!days) {
    section.hidden = true;
    $("summary-line").textContent = "";
    return;
  }
  const state = sessionState();
  // Saturday or Sunday: the week has no "today"; the Today ring shows it.
  const weekendDay = days.some((d) => d.today) || ![0, 6].includes(new Date().getDay()) ? null : live;
  const t = targets(days, { state, nowMin: minOfDay(Date.now()), weekendDay, noGoal: !trackerWeek.required });
  section.hidden = false;
  $("summary-line").textContent = t.endLine;
  $("summary-line").style.color = t.todayRing.subColor;
  const html = t.rings.map(ringHtml).join("") + "|" + t.week.map(dayHtml).join("");
  if (html !== lastTargetsHtml) {
    lastTargetsHtml = html;
    $("rings").innerHTML = t.rings.map(ringHtml).join("");
    $("week-strip").innerHTML = t.week.map(dayHtml).join("");
  }
  const coach = $("coach");
  coach.hidden = !$("banner").hidden || !$("still-ticket").hidden || !t.coach;
  if (!t.coach) return;
  coach.style.background = t.coach.bg;
  coach.style.border = `1px solid ${t.coach.border}`;
  coach.querySelector("svg").setAttribute("stroke", t.coach.color);
  $("coach-icon").setAttribute("d", t.coach.icon);
  $("coach-text").textContent = t.coach.text;
}

// The design's toast: a check, or an amber warning for a problem.
const TOAST_BAD = /couldn't|could not|can't|cannot|failed|error|timed out|try again/i;
function showToast(message) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.setAttribute("role", "status");
  const bad = TOAST_BAD.test(message);
  toast.innerHTML = bad
    ? '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="#fbbf24" stroke-width="1.8" aria-hidden="true"><path d="M10 6v5M10 14h.01M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z"/></svg>'
    : '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="#34d399" stroke-width="2" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>';
  toast.appendChild(document.createTextNode(message));
  toastArea.appendChild(toast);

  requestAnimationFrame(() =>
    requestAnimationFrame(() => toast.classList.add("visible")),
  );

  setTimeout(() => {
    toast.classList.remove("visible");
    setTimeout(() => toast.remove(), 350);
  }, 4000);
}

function clearTimers() {
  clearInterval(timerInterval);
  timerInterval = null;
  clearTimeout(screenshotTimeout);
  screenshotTimeout = null;
  stopIdlePoll();
}

function friendlyAuthError(err) {
  const map = {
    "auth/user-not-found": "No account found with this email.",
    "auth/wrong-password": "Incorrect password.",
    "auth/invalid-email": "Invalid email address.",
    "auth/invalid-credential": "Invalid email or password.",
    "auth/too-many-requests": "Too many failed attempts. Try again later.",
    "auth/network-request-failed": "Network error. Check your connection.",
    "auth/user-disabled": "This account has been disabled.",
  };
  return map[err.code] || err.message || "Login failed. Please try again.";
}

// ─── Tracker settings + manual time (INC-192) ───────────────────────────────
// Admins set these per person in the portal (Activity Tracker → Tracker
// settings). They apply without a restart.

const manualTimeValue = document.getElementById("today-manual-time");
const manualList = document.getElementById("manual-list");
const manualAddBtn = document.getElementById("manual-add-btn");
const manualDialog = document.getElementById("manual-dialog");
const manualForm = document.getElementById("manual-form");
const manualFrom = document.getElementById("manual-from");
const manualTo = document.getElementById("manual-to");
const manualFor = document.getElementById("manual-for");
const manualNote = document.getElementById("manual-note");
const manualCancel = document.getElementById("manual-cancel");
const manualSave = document.getElementById("manual-save");

// The portal groups activity by Pakistan-time day.
function getPkDateString(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

// The last settings known are kept on this computer, so opening without
// internet doesn't fall back to the defaults.
async function startTrackerSettingsWatch(userId) {
  if (stopSettingsWatch) stopSettingsWatch();
  stopSettingsWatch = null;
  const saved = await window.tracker.storeGet("trackerSettings");
  if (saved?.uid === userId) applyTrackerSettings({ ...TRACKER_SETTINGS_DEFAULTS, ...saved.settings });
  stopSettingsWatch = watchTrackerSettings(userId, (settings) => {
    if (currentUser?.uid !== userId) return;
    void window.tracker.storeSet("trackerSettings", { uid: userId, settings });
    applyTrackerSettings(settings);
  });
}

function stopTrackerSettingsWatch() {
  if (stopSettingsWatch) stopSettingsWatch();
  stopSettingsWatch = null;
  trackerSettings = { ...TRACKER_SETTINGS_DEFAULTS };
  manualEntries = [];
  closeManualDialog();
  renderManualTime();
}

function applyTrackerSettings(next) {
  const previous = trackerSettings;
  trackerSettings = next;
  console.log("Tracker settings", next);

  // New interval: reschedule the pending screenshot with it.
  if (
    previous.screenshotIntervalMin !== next.screenshotIntervalMin &&
    working() &&
    !paused()
  ) {
    scheduleNextScreenshot();
  }

  if (!next.manualTimeAllowed) closeManualDialog();
  if (manualDay) refreshManualDays();
  renderManualTime();
}

// Today's entries count in the totals even when an admin has turned manual
// time off (it was added before); the setting only decides adding new ones.
let manualDate = null;
function setManualEntries(date, entries) {
  manualDate = date;
  manualEntries = entries
    .map((m) => ({ ...m, start: new Date(m.start), end: new Date(m.end), minutes: Math.round((m.end - m.start) / 60000), note: m.note || "" }))
    .sort((a, b) => a.start - b.start);
  if (currentUser) {
    const kept = manualEntries.map((m) => ({ id: m.id, start: m.start.getTime(), end: m.end.getTime(), note: m.note, ...(m.t ? { t: m.t } : {}) }));
    void window.tracker.storeSet("manualToday", { uid: currentUser.uid, date, entries: kept });
  }
  renderManualTime();
}

function renderManualTime() {
  const show = Boolean(currentUser && trackerSettings.manualTimeAllowed);
  // Footer: the "Manual time" button, or "Manual time is off for you".
  if (manualAddBtn) manualAddBtn.hidden = !show;
  const off = document.getElementById("manual-off");
  if (off) off.hidden = show || !currentUser;
  // A new day: yesterday's entries no longer belong here.
  if (manualDate && manualDate !== getPkDateString(new Date(now()))) {
    manualEntries = [];
    manualDate = null;
  }
  if (manualTimeValue) manualTimeValue.textContent = hm(todayManualMin());
  if (!show || !manualList) return;

  // The sheet's list: what was added to the chosen day.
  const date = manualDay || getPkDateString(new Date(now()));
  const entries = manualEntriesOn(date);
  // While the portal is asked, a day with entries keeps a row for them, so
  // nothing jumps when they arrive.
  const waiting = !entries.length && manualOn.has(date) && manualPast.get(date)?.state === "asking";
  document.getElementById("manual-entries").hidden = !entries.length && !waiting;
  document.getElementById("manual-entries-title").textContent = isToday(date) ? "Added today" : `Added on ${shortDay(date)}`;
  if (waiting) {
    const row = document.createElement("span");
    row.className = "manual-item manual-item-wait";
    row.textContent = "…";
    manualList.replaceChildren(row);
    return;
  }
  manualList.replaceChildren(
    ...entries.map((entry) => {
      const item = document.createElement("span");
      item.className = "manual-item";
      const range = `${t12(minOfDay(entry.start.getTime()))} – ${t12(minOfDay(entry.end.getTime()))}`;
      const when = document.createElement("span");
      when.className = "manual-item-when";
      when.textContent = range;
      const removing = unsent.removing.includes(entry.id);
      const note = document.createElement("span");
      note.className = "manual-item-note";
      note.textContent = removing
        ? sendFailed === "offline" || !navigator.onLine ? "Removes when you're online" : "Removing…"
        : entry.note && entry.t ? entry.note : `Note · ${entry.note}`;
      note.title = entry.note;
      const dur = document.createElement("span");
      dur.className = "manual-item-dur";
      dur.textContent = hm(entry.minutes);
      if (removing) {
        item.append(when, note, dur);
        return item;
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "manual-item-delete";
      remove.setAttribute("aria-label", `Remove ${range}`);
      remove.innerHTML =
        '<svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>';
      remove.addEventListener("click", () => void removeManualEntry(entry));
      item.append(when, note, dur, remove);
      return item;
    }),
  );
}

// ─── Which day manual time is for ───────────────────────────────────────────
// Today and the 6 days before, or 2 weeks more for people an admin allowed. The
// portal has the same limits (utils/personDay.ts) and refuses anything older.
const MANUAL_DAYS = 7;
const MANUAL_DAYS_PAST_WEEKS = 21;
const LOW_DAY_MIN = 4 * 60; // a working day with less stands out
let manualDay = null; // "2026-12-18" while the window is open
let manualPage = 0; // weeks back
let manualDaysFor = null; // the day that was today when the buttons were drawn
let manualOpening = 0;
const manualOn = new Set(); // days with manual time, to keep room for their list
const manualHours = new Map(); // date -> whole minutes, rounded down like the portal's pages
// date -> { state: "asking" | "known" | "unknown", entries, tracked, atMs }
const manualPast = new Map();

const isToday = (date) => date === getPkDateString(new Date(now()));
const dateDaysAgo = (n) => new Date(Date.parse(getPkDateString(new Date(now()))) - n * 864e5).toISOString().slice(0, 10);
const daysAgo = (date) => Math.round((Date.parse(getPkDateString(new Date(now()))) - Date.parse(date)) / 864e5);
const manualDaysAllowed = () => (trackerSettings.manualPastWeeks ? MANUAL_DAYS_PAST_WEEKS : MANUAL_DAYS);
const dayPart = (date, options) => new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }).format(new Date(date));
const shortDay = (date) => `${dayPart(date, { weekday: "short" })} ${dayPart(date, { day: "numeric" })} ${dayPart(date, { month: "short" })}`;
const dayName = (date) => (isToday(date) ? "today" : shortDay(date));
const toManualEntry = (m) => ({ ...m, start: new Date(m.s), end: new Date(m.e), minutes: Math.round((m.e - m.s) / 60000), note: m.note || "" });

// A past day's entries: the portal's, plus those still waiting to be sent.
function manualEntriesOn(date) {
  if (isToday(date)) return manualEntries;
  const known = manualPast.get(date)?.entries || [];
  const ids = new Set([...known.map((m) => m.id), ...unsent.removing]);
  const waiting = unsent.manual.filter((m) => !m.removed && !ids.has(m.id) && getPkDateString(new Date(m.s)) === date);
  return [...known, ...waiting].map(toManualEntry).sort((a, b) => a.start - b.start);
}

async function askPortalForDay(date) {
  const user = currentUser;
  try {
    const res = await window.tracker.getTrackerDay(await user.getIdToken(), date);
    return res?.ok && currentUser?.uid === user.uid ? res.day : null;
  } catch (err) {
    console.error("Failed to load the day:", err);
    return null;
  }
}
const noteManualOn = (date, ms) => (ms > 0 ? manualOn.add(date) : manualOn.delete(date));
async function loadManualHours() {
  const opening = manualOpening;
  const answer = await askPortalForDay();
  if (!answer || opening !== manualOpening) return;
  for (const d of answer.days) {
    manualHours.set(d.date, Math.floor(d.ms / 60000));
    noteManualOn(d.date, d.manual);
  }
  renderManualDays();
}
async function loadManualDay(date) {
  const opening = manualOpening;
  const askedAt = Date.now();
  if (manualPast.get(date)?.state !== "known") manualPast.set(date, { state: "asking", entries: [], tracked: [] });
  renderManualDay();
  const answer = await askPortalForDay(date);
  if (opening !== manualOpening) return;
  const was = manualPast.get(date);
  if (answer && was?.atMs > askedAt) return loadManualDay(date); // it changed while being asked
  if (answer) manualPast.set(date, { state: "known", entries: answer.entries, tracked: answer.tracked });
  else if (was?.state === "asking") manualPast.set(date, { ...was, state: "unknown" });
  renderManualDay();
}

// The portal answered for days other than today.
function applyPastDays(result, today) {
  const waiting = new Set((result.unsent?.manual || []).map((m) => m.id));
  let inThisWeek = false;
  for (const [date, d] of Object.entries(result.days || {})) {
    if (date === today) continue;
    manualHours.set(date, Math.floor((d.active + (d.idle || 0) + (d.manual || 0)) / 60000));
    noteManualOn(date, d.manual);
    const settled = unsent.manual.filter((m) => !waiting.has(m.id) && getPkDateString(new Date(m.s)) === date);
    if (settled.length && trackerWeek?.days.some((x) => x.date === date)) inThisWeek = true;
    const was = manualPast.get(date);
    if (!was) continue;
    const ids = new Set(d.manualEntries.map((m) => m.id));
    const removed = was.entries.some((m) => !ids.has(m.id) && unsent.removing.includes(m.id));
    manualPast.set(date, { ...was, entries: d.manualEntries, atMs: Date.now() });
    if (!removed) continue;
    showToast(`Manual time removed from ${shortDay(date)}`);
    if (date === manualDay) void loadManualDay(date); // the tracked time it had replaced is back
  }
  if (manualDay) renderManualDays();
  if (inThisWeek) void loadTrackerWeek();
}

function pickManualDay(date) {
  manualDay = date;
  manualPage = Math.floor(daysAgo(date) / 7);
  renderManualDays();
  if (!isToday(date) && !manualPast.has(date)) void loadManualDay(date);
  else renderManualDay();
}
// The date or the person's limit changed while the window is open.
function refreshManualDays() {
  if (daysAgo(manualDay) >= manualDaysAllowed()) manualDay = dateDaysAgo(0);
  pickManualDay(manualDay);
}
function renderManualDay() {
  if (!manualDay) return;
  const state = isToday(manualDay) ? "known" : manualPast.get(manualDay)?.state;
  const box = document.getElementById("manual-unchecked");
  box.hidden = state !== "unknown";
  box.textContent = `Couldn't check ${shortDay(manualDay)}. You can still add time. Overlaps count once.`;
  renderManualTime();
  updateManualPreview();
}

const expectsHours = (date) => {
  const label = dayPart(date, { weekday: "short" });
  const inWeek = trackerWeek?.days.find((d) => d.date === date);
  if (inWeek) return inWeek.goal > 0;
  return trackerWeek?.required !== false && !["Sat", "Sun"].includes(label) && !trackerWeek?.days.find((d) => d.label === label)?.off;
};
function renderManualDays() {
  if (!manualDay) return;
  manualDaysFor = dateDaysAgo(0);
  const pages = manualDaysAllowed() / 7;
  manualPage = Math.min(manualPage, pages - 1);
  const dates = [6, 5, 4, 3, 2, 1, 0].map((n) => dateDaysAgo(manualPage * 7 + n));
  document.getElementById("manual-days-range").textContent = manualPage ? `${shortDay(dates[0])} – ${shortDay(dates[6])}` : "Last 7 days";
  const earlier = document.getElementById("manual-earlier");
  earlier.disabled = manualPage >= pages - 1;
  earlier.title = trackerSettings.manualPastWeeks ? "" : "Ask your admin to allow past weeks";
  document.getElementById("manual-later").disabled = manualPage === 0;
  const box = document.getElementById("manual-days");
  const focused = box.contains?.(document.activeElement) ? document.activeElement.dataset.date : null;
  const buttons = dates.map((date) => {
    const today = isToday(date);
    const min = today ? todayTracked.min + todayManualMin() : manualHours.get(date);
    const known = Number.isFinite(min);
    const workday = expectsHours(date);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "manual-day";
    button.dataset.date = date;
    button.setAttribute("aria-pressed", String(date === manualDay));
    button.setAttribute("aria-label", `${today ? "Today" : shortDay(date)}, ${known ? hm(min) : "hours unknown"}`);
    const hours = document.createElement("span");
    hours.textContent = known && (workday || min >= 1) ? hm(min) : "–";
    if (known && workday && !today && min < LOW_DAY_MIN) hours.className = "low";
    const number = document.createElement("b");
    number.textContent = dayPart(date, { day: "numeric" });
    button.append(today ? "Today" : dayPart(date, { weekday: "short" }), number, hours);
    button.addEventListener("click", () => pickManualDay(date));
    return button;
  });
  box.replaceChildren(...buttons);
  if (focused) buttons.find((b) => b.dataset.date === focused)?.focus();
}
function turnManualPage(by) {
  manualPage += by;
  renderManualDays();
}

// The chosen day at the given "HH:MM" (local time).
function manualAt(hhmm) {
  const [h, m] = String(hhmm || "").split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  const [year, month, day] = (manualDay || dateDaysAgo(0)).split("-").map(Number);
  return new Date(year, month - 1, day, h, m);
}

// Active and idle time inside [s, e): manual time replaces both, so nothing
// counts twice. Today's is this computer's, a past day's is the portal's.
function trackedMsIn(s, e) {
  if (manualDay && !isToday(manualDay)) {
    return (manualPast.get(manualDay)?.tracked || []).reduce((n, b) => n + Math.max(0, Math.min(e, b.e) - Math.max(s, b.s)), 0);
  }
  return work ? work.activeBetween(s, e, now()) + work.idleBetween(s, e, now()) : 0;
}

// The "For" list: a note, then the open tickets (the design's order).
function renderManualFor(defaultValue) {
  const tickets = ticketList.tickets || [];
  const options = [["note", "A note (no ticket)"], ...tickets.map((t) => [t.id, `${t.identifier} · ${t.title}`])];
  manualFor.replaceChildren(
    ...options.map(([value, text]) => {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = text;
      return o;
    }),
  );
  manualFor.value = options.some(([v]) => v === defaultValue) ? defaultValue : "note";
}

// What the sheet would add: { ok, error, len, overlap } (minutes).
function manualCheck() {
  const start = manualAt(manualFrom.value);
  const end = manualAt(manualTo.value);
  const nowMin = minOfDay(Date.now());
  if (!start || !end) return { error: "Pick when you started and finished." };
  const len = Math.round((end - start) / 60000);
  if (len <= 0) return { error: '"To" has to be after "From".' };
  if (end.getTime() > Date.now()) return { error: `Manual time can't go past now (${t12(nowMin)}).` };
  const clash = manualEntriesOn(manualDay || dateDaysAgo(0)).find((x) => start < x.end && x.start < end && !unsent.removing.includes(x.id));
  if (clash) return { error: `Overlaps time you already added (${t12(minOfDay(clash.start.getTime()))} – ${t12(minOfDay(clash.end.getTime()))}).` };
  if (manualFor.value === "note" && !manualNote.value.trim()) return { error: "Add a short note so your admin knows what it was." };
  const overlap = Math.round(trackedMsIn(start.getTime(), end.getTime()) / 60000);
  return { ok: true, start, end, len, overlap };
}

const INFO_ICON = "M10 9v5M10 6h.01M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z";
const WARN_ICON = "M10 6v5M10 14h.01M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z";
function updateManualPreview(message) {
  const c = manualCheck();
  const day = dayName(manualDay || dateDaysAgo(0));
  const preview = document.getElementById("manual-preview");
  document.getElementById("manual-note-field").hidden = manualFor.value !== "note";
  const text = message
    ? message
    : c.ok
      ? c.overlap
        ? `${hm(c.len)} of manual time. The tracker already has ${hm(c.overlap)} in that window, which this replaces, so ${day} goes up by ${hm(c.len - c.overlap)}.`
        : `Adds ${hm(c.len)} to ${day}. Your admin sees it as manual time.`
      : c.error;
  const good = c.ok && !message;
  preview.style.background = good ? "rgba(59,130,246,0.1)" : "rgba(245,158,11,0.08)";
  preview.style.color = good ? "#bfdbfe" : "#fbbf24";
  document.getElementById("manual-preview-icon").setAttribute("d", good ? INFO_ICON : WARN_ICON);
  document.getElementById("manual-preview-text").textContent = text;
  manualSave.setAttribute("aria-disabled", c.ok ? "false" : "true");
  manualSave.style.background = c.ok ? "#3b82f6" : "#27272a";
  manualSave.style.color = c.ok ? "#ffffff" : "#71717a";
  manualSave.style.cursor = c.ok ? "pointer" : "not-allowed";
  manualSave.textContent = c.ok ? `Add ${hm(c.len)}${day === "today" ? "" : ` to ${day}`}` : "Add time";
}

function openManualDialog() {
  if (!trackerSettings.manualTimeAllowed) return;
  manualForm.reset();
  manualSave.disabled = false;
  renderManualFor(selectedTicket && !isNote(selectedTicket) ? selectedTicket.id : "note");
  manualOpening++;
  manualPast.clear();
  pickManualDay(dateDaysAgo(0));
  void loadManualHours();
  manualDialog.hidden = false;
  manualFrom.focus();
}

function closeManualDialog() {
  if (manualDialog) manualDialog.hidden = true;
  manualDay = null;
}

// Saved here and sent like everything else, so it works without internet too.
async function submitManualEntry(event) {
  event.preventDefault();
  if (!currentUser || !work || !trackerSettings.manualTimeAllowed) return;
  const date = manualDay || dateDaysAgo(0);
  if (daysAgo(date) >= manualDaysAllowed()) {
    refreshManualDays();
    updateManualPreview(`${shortDay(date)} is too far back now. Pick another day.`);
    return;
  }
  const c = manualCheck();
  if (!c.ok) {
    updateManualPreview();
    return;
  }
  // For a ticket: the ticket's name as the note, and the ticket saved with it.
  const ticket = manualFor.value === "note" ? null : (ticketList.tickets || []).find((t) => t.id === manualFor.value);
  const note = ticket ? `${ticket.identifier} · ${ticket.title}` : manualNote.value.trim();
  const entry = { id: crypto.randomUUID(), start: c.start.getTime(), end: c.end.getTime(), note, t: ticket?.id };
  manualSave.disabled = true;
  try {
    if (ticket) work.mention(now(), taskFor(ticket));
    saveWork();
    await queueManual("manual.added", { id: entry.id, s: entry.start, e: entry.end, note, ...(ticket ? { t: ticket.id } : {}) });
    if (isToday(date)) setManualEntries(date, [...manualEntries, entry]);
    closeManualDialog();
    renderTodayTotalTime();
    const offline = sendFailed === "offline" || !navigator.onLine;
    showToast(offline ? "Saved. Sends when you're online" : `Added ${hm(c.len - c.overlap)} to ${dayName(date)}`);
  } catch (err) {
    console.error("Failed to add manual time:", err);
    updateManualPreview("Couldn't save. Try again.");
  } finally {
    manualSave.disabled = false;
  }
}

// The times typed are the person's own and are never moved with the clock.
async function queueManual(type, entry) {
  const event = { id: crypto.randomUUID(), type, at: Math.round(now()), device: deviceId, ...(appVersion ? { app: appVersion } : {}), entry };
  await addToQueue([{ event, ...(clockChecked ? {} : { fix: ["at"] }) }]);
  sendSoon();
}

async function removeManualEntry(entry) {
  const range = `${t12(minOfDay(entry.start.getTime()))} – ${t12(minOfDay(entry.end.getTime()))}`;
  if (!window.confirm(`Remove ${range}?`)) return;
  try {
    // Never sent: the portal's totals don't have it, so it can go at once.
    // Otherwise it stays, as "Removing…", until the portal answers with the
    // time it had replaced (applyAnswer): then today changes once.
    const neverSent = unsent.adding.includes(entry.id) && !sending;
    await queueManual("manual.removed", { id: entry.id, s: entry.start.getTime() });
    if (neverSent) {
      if (manualEntries.some((x) => x.id === entry.id)) setManualEntries(manualDate, manualEntries.filter((x) => x.id !== entry.id));
      showToast("Manual time removed");
    }
    renderTodayTotalTime();
    if (!manualDialog.hidden) updateManualPreview();
  } catch (err) {
    console.error("Failed to remove manual time:", err);
    showToast("Couldn't remove it. Try again.");
  }
}

manualAddBtn?.addEventListener("click", openManualDialog);
manualCancel?.addEventListener("click", closeManualDialog);
document.getElementById("manual-close")?.addEventListener("click", closeManualDialog);
document.getElementById("manual-backdrop")?.addEventListener("click", closeManualDialog);
document.getElementById("manual-earlier")?.addEventListener("click", () => turnManualPage(1));
document.getElementById("manual-later")?.addEventListener("click", () => turnManualPage(-1));
manualForm?.addEventListener("submit", submitManualEntry);
for (const el of [manualFrom, manualTo, manualNote]) el?.addEventListener("input", () => updateManualPreview());
manualFor?.addEventListener("change", () => updateManualPreview());
manualDialog?.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeManualDialog();
});
