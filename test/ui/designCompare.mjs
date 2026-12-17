// The tracker window against the design ("Portal and tracker",
// Tracker.dc.html): each of the design's states is played on the real
// index.html + renderer.js in Chromium (Firebase and the Electron bridge
// faked, the clock moved), then every control and line of text is measured
// from the app's column and compared with the design's. Screenshots of both
// go to screenshots/design/.
//
// Run (the design served locally, see README):
//   DESIGN_URL=http://127.0.0.1:4801 PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs \
//     node test/ui/designCompare.mjs [state …]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { layoutDiffs, layoutOf } from "./layoutCompare.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
const DESIGN = (process.env.DESIGN_URL || "http://127.0.0.1:4801").replace(/\/$/, "");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = path.join(ROOT, "screenshots/design");
fs.mkdirSync(OUT, { recursive: true });
const MIN = 60_000;

// The design's sample tickets, as the portal sends them.
const T = (id, identifier, title, project, status, group) => ({
  id, identifier, title, url: `https://linear.app/x/issue/${identifier}`,
  status: { name: status, type: "started", color: { "In Progress": "#f2c94c", "In Review": "#4cb782", Todo: "#e5e7eb", Ongoing: "#a1a1aa" }[status] },
  project: { id: project, name: project }, group,
});
const TICKETS = [
  T("i218", "INC-218", "Weekly hours: person week panel", "Portal", "In Progress", "inProgress"),
  T("i215", "INC-215", "Attendance export to CSV", "Portal", "In Progress", "inProgress"),
  T("i194", "INC-194", "Tracker: manual time entry", "Tracker", "In Review", "inProgress"),
  T("i232", "INC-232", "Monthly review: reminder email copy", "Portal", "Todo", "upNext"),
  T("i226", "INC-226", "Leave requests: calendar view", "Portal", "Todo", "upNext"),
  T("i81", "INC-81", "FACS – Daily hours log", "FACS", "Ongoing", "dailyLogs"),
  T("i80", "INC-80", "Business – Daily hours log", "Business", "Ongoing", "dailyLogs"),
];

// Wednesday 18 Nov 2026 (Pakistan time), as in the design.
const at = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+05:00`);
const WED = "2026-11-18";
// The portal's week: earlier days' minutes and every day's goal.
const week = (date, mins, todayIdx, opts = {}) => ({
  today: date, required: true, weeklyHours: opts.weekly || 40, usualStartMin: opts.usual ?? 605,
  days: ["Mon", "Tue", "Wed", "Thu", "Fri"].map((label, k) => {
    const off = (opts.off || []).includes(k);
    // Today's numbers as the portal has them (used when no session runs).
    const t = k === todayIdx ? opts.today || { active: 0, manual: 0 } : null;
    return { date: `d${k}`, label, today: k === todayIdx, future: k > todayIdx, minutes: k < todayIdx ? mins[k] || 0 : t ? t.active + t.manual : 0, active: t?.active ?? 0, manual: t?.manual ?? 0, goal: off ? 0 : opts.dayTarget || 480, off };
  }),
});
// A finished session today with this much active time.
const ended = (id, date, from, minutes) => ({ id, start: at(date, from), minutes });
const STANDUP = { from: "10:05", to: "10:17", note: "Stand-up call" };

// The design's states. start: when the session starts, run: how long it runs
// (h:mm:ss), then what else happens.
const BASE = {
  date: WED, user: "Zoya", week: week(WED, [492, 465], 2), ticket: "i218",
  endedSessions: [ended("e1", WED, "08:00", 125), ended("e2", WED, "10:17", 3)],
  manual: [STANDUP], manualAllowed: true, start: "12:38", run: "2:02:15",
};
const STATES = {
  tracking: {},
  start: { now: "09:52", ticket: null, start: null, endedSessions: [], manual: [] },
  paused: { pauseFor: 6 },
  ended: { week: week(WED, [492, 465], 2, { today: { active: 474, manual: 27 } }), endedSessions: [ended("e1", WED, "08:00", 125), ended("e2", WED, "10:17", 3), ended("e3", WED, "12:38", 202), ended("e4", WED, "16:15", 144)], manual: [STANDUP, { from: "16:00", to: "16:15", note: "INC-215 · Attendance export to CSV", t: "i215" }], start: null, now: "19:05", endedAt: "19:05" },
  login: { signedOut: true },
  todayDone: { run: "5:42:09", endedSessions: [ended("e1", WED, "07:00", 158), ended("e2", WED, "10:17", 3)] },
  fridayAlmost: { date: "2026-11-20", week: week("2026-11-20", [470, 465, 455, 454], 4), endedSessions: [ended("e1", "2026-11-20", "07:00", 243)], manual: [{ from: "12:00", to: "12:12", note: "Stand-up call" }], start: "13:18", run: "3:51:40", ticket: "i215" },
  weekDone: { date: "2026-11-20", week: week("2026-11-20", [492, 501, 510, 478], 4), endedSessions: [ended("e1", "2026-11-20", "09:00", 165)], manual: [{ from: "12:00", to: "12:12", note: "Stand-up call" }], start: "13:18", run: "5:27:02", ticket: "i215" },
  behind: { date: "2026-11-19", week: week("2026-11-19", [380, 350, 410], 3), endedSessions: [ended("e1", "2026-11-19", "09:00", 114)], manual: [{ from: "12:00", to: "12:12", note: "Stand-up call" }], start: "14:05", run: "1:04:51" },
  partTime: { date: "2026-11-17", user: "Ayaz", week: week("2026-11-17", [0], 1, { off: [0, 3], dayTarget: 240, weekly: 12 }), endedSessions: [], manual: [], start: "11:00", run: "2:30:11", ticket: "i81" },
  picker: { then: "picker" },
  note: { then: "note" },
  manual: { then: "manual" },
  manualAdded: { then: "manualAdded" },
  manualOff: { manualAllowed: false, manual: [], endedSessions: [ended("e1", WED, "08:00", 140)] },
  offline: { then: "offline" },
  linearError: { then: "linearError", loginAt: "09:12" }, // the list from 9:12 AM, then Linear is down
  update: { then: "update" },
  permission: { then: "permission" },
};

// Firebase, faked: what the renderer imports from firebase.js.
const FAKE_FIREBASE = `
const S = () => globalThis.__scenario;
export async function loginUser() {}
export async function logoutUser() {}
export function onAuthChange(cb) {
  setTimeout(() => cb(S().signedOut ? null : { uid: "u1", email: S().user.toLowerCase() + "@example.com", displayName: S().user, metadata: {}, getIdToken: async () => "token" }), 0);
  return () => {};
}
export async function endOldSession() {}
export const TRACKER_SETTINGS_DEFAULTS = Object.freeze({ manualTimeAllowed: false, screenshotIntervalMin: 10, idleThresholdMin: 15 });
export function watchTrackerSettings(uid, cb) { setTimeout(() => cb({ manualTimeAllowed: S().manualAllowed, screenshotIntervalMin: 30, idleThresholdMin: 15 }), 0); return () => {}; }
`;

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGNkYGD4z8DAwMDEAAMAKQcCAc0u5bUAAAAASUVORK5CYII=";
const hms = (s) => s.split(":").reduce((a, x) => a * 60 + +x, 0);

async function openMine(browser, name) {
  const sc = { ...BASE, ...STATES[name] };
  // The real window's content is the design's 400 × 720.
  const ctx = await browser.newContext({ viewport: { width: 400, height: 720 }, timezoneId: "Asia/Karachi" });
  const page = await ctx.newPage();
  const startMs = sc.start ? at(sc.date, sc.start) : at(sc.date, sc.now || "09:00");
  await page.clock.install({ time: sc.loginAt ? at(sc.date, sc.loginAt) : startMs });
  sc.manualEntries = sc.manual.map((m) => ({ id: m.note, start: at(sc.date, m.from), end: at(sc.date, m.to), minutes: (at(sc.date, m.to) - at(sc.date, m.from)) / MIN, note: m.t ? m.note : m.note, t: m.t || null }));
  // Today as the portal has it when the tracker opens, and the last End here.
  const worked = sc.endedSessions.reduce((n, e) => n + e.minutes, 0);
  sc.week = { ...sc.week, todayManual: sc.manualEntries.map((m) => ({ ...m, start: new Date(m.start).toISOString(), end: new Date(m.end).toISOString() })), days: sc.week.days.map((d) => (d.today ? { ...d, active: worked } : d)) };
  if (sc.endedAt) sc.endedAtMs = at(sc.date, sc.endedAt);
  await page.addInitScript(({ sc, tickets, png }) => {
    globalThis.__scenario = sc;
    const store = new Map(sc.endedAtMs ? [["work", { v: 1, uid: "u1", status: "stopped", endedAt: sc.endedAtMs }]] : []);
    const unsent = { waiting: 0, pieces: [], refused: [], pictures: 0 };
    let updateCb = null;
    window.__fireUpdate = (v) => updateCb?.({ status: "downloaded", detail: v });
    window.__perm = { screenRecording: true, accessibility: true };
    window.__linearFail = false;
    window.tracker = {
      platform: sc.then === "permission" ? "darwin" : "win32",
      storeGet: async (k) => store.get(k) ?? null,
      storeSet: async (k, v) => (v == null ? store.delete(k) : store.set(k, v)),
      getIdleTime: async () => 0,
      getIdleState: async () => "active",
      takeScreenshot: async () => {
        if (!window.__perm.screenRecording) throw new Error("Screen recording permission is not allowed");
        return [{ dataUrl: png, width: 2, height: 2, screenName: "Screen 1" }];
      },
      getActivityContexts: async () => ({ active: { summary: "Code" }, perScreen: [] }),
      getActivityContext: async () => ({ summary: "Code" }),
      getAppVersion: async () => "1.0.12",
      getLinearTickets: async () => (window.__linearFail ? { ok: false, code: "linear_unavailable", message: "down" } : { ok: true, tickets, fetchedAt: new Date().toISOString() }),
      getTrackerWeek: async () => ({ ok: true, week: sc.week }),
      portalTime: async () => ({ ok: true, diff: 0 }),
      uptimeSeconds: () => Date.now() / 1000,
      queueAdd: async () => unsent,
      queueStatus: async () => unsent,
      queueChecked: async () => {},
      pictureAdd: async () => unsent,
      sendUnsent: async () => ({ ok: true, code: "", covered: 0, life: Date.now(), days: {}, unsent }),
      showNotification: async () => {},
      logEvent: async () => {},
      checkPermissions: async () => ({ ...window.__perm }),
      openPermissionSettings: async () => {},
      openAccessibilitySettings: async () => {},
      relaunchApp: async () => {},
      openLogFile: async () => {},
      quitAndInstall: async () => true,
      checkForUpdates: async () => null,
      onUpdateStatus: (cb) => (updateCb = cb),
      onDiagnostic() {}, onPowerEvent() {}, onQuitAsked() {}, onWindowHidden() {},
      on() { return () => {}; },
      invoke: async () => null,
      quitReady() {},
      getLastError: async () => null,
    };
  }, { sc, tickets: TICKETS, png: PNG });
  await page.route("https://tracker.local/**", async (route) => {
    const rel = new URL(route.request().url()).pathname.slice(1) || "index.html";
    if (rel === "firebase.js") return route.fulfill({ body: FAKE_FIREBASE, contentType: "text/javascript" });
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: "" });
    const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png" }[path.extname(file)] || "application/octet-stream";
    return route.fulfill({ body: fs.readFileSync(file), contentType: type });
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("https://tracker.local/index.html");
  await page.evaluate(() => document.fonts.ready);
  if (sc.signedOut) return { page, ctx, sc, errors };
  await page.waitForSelector("#dashboard-view.active");
  await page.clock.runFor(1000);
  if (sc.loginAt) {
    await page.evaluate(() => (window.__linearFail = true));
    await page.clock.runFor(startMs - at(sc.date, sc.loginAt) - 1000);
  }

  if (sc.ticket) {
    await page.click("#ticket-field");
    await page.click(`.ticket-row[data-id="${sc.ticket}"]`);
  }
  if (sc.start) {
    // After a session that ended earlier today, it's "Start a new session".
    await page.click((await page.locator("#start-btn").isVisible()) ? "#start-btn" : "#new-session-btn");
    await page.waitForFunction(() => !document.getElementById("stop-btn").hidden);
    // Screen recording turned off after Start: the screenshots fail.
    if (sc.then === "permission") await page.evaluate(() => (window.__perm = { screenRecording: false, accessibility: true }));
    // The design shows its sample time plus the one tick it makes on load.
    await page.clock.runFor(hms(sc.run) * 1000 - 1000);
  } else if (sc.now) {
    await page.clock.runFor(Math.max(0, at(sc.date, sc.now) - startMs));
  }
  if (sc.pauseFor) {
    await page.click("#stop-btn");
    await page.clock.runFor(sc.pauseFor * MIN);
  }
  if (sc.then === "picker") await page.click("#ticket-field");
  if (sc.then === "note") {
    await page.click("#ticket-note-toggle");
    await page.fill("#ticket-note-input", "Client call prep for Saka");
  }
  if (sc.then === "manual" || sc.then === "manualAdded") {
    await page.click("#manual-add-btn");
    await page.fill("#manual-from", "11:00");
    await page.fill("#manual-to", "12:15");
    await page.selectOption("#manual-for", "i218");
    if (sc.then === "manualAdded") {
      await page.click("#manual-save");
      await page.clock.runFor(300);
    }
  }
  if (sc.then === "offline") await ctx.setOffline(true);
  if (sc.then === "linearError") {
    await page.click("#ticket-field");
    await page.clock.runFor(500);
  }
  if (sc.then === "update") await page.evaluate(() => window.__fireUpdate("1.0.9"));
  await page.clock.runFor(200);
  if (process.env.DUMP) console.log("toasts:", await page.locator(".toast").allInnerTexts());
  if (process.env.DUMP) console.log(await page.evaluate(() => ({ main: document.getElementById("main").scrollTop, mainH: document.getElementById("main").scrollHeight + "/" + document.getElementById("main").clientHeight, active: document.activeElement?.id, menu: document.getElementById("ticket-menu").getBoundingClientRect().bottom })));
  return { page, ctx, sc, errors };
}

async function openDesign(browser, name) {
  const file = name === "tracking" ? "Tracker.dc.html" : `Tracker${name[0].toUpperCase()}${name.slice(1)}.dc.html`;
  const page = await browser.newPage({ viewport: { width: 400, height: 720 } });
  await page.clock.install(); // the design's timer stays at its sample time
  await page.goto(`${DESIGN}/${file}`);
  await page.waitForSelector(".tt");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(800);
  // The app keeps its name (Aasil, 1 Dec 2026): the design's "Team Tracker"
  // reads "Activity Tracker" in the window.
  await page.evaluate(() => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (n.textContent === "Team Tracker") n.textContent = "Activity Tracker";
    // And the app's logo instead of the design's placeholder ring (Aasil).
    for (const ring of [...document.querySelectorAll(".tt svg")].filter((x) => x.querySelector('circle[stroke="#00a56a"]') && x.closest(".tt > header, .tt > div:first-child, header"))) {
      const img = document.createElement("img");
      img.width = ring.width.baseVal.value;
      img.height = ring.height.baseVal.value;
      ring.replaceWith(img);
    }
  });
  return page;
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(STATES);
const browser = await chromium.launch();
let failed = 0;
for (const name of names) {
  const mine = await openMine(browser, name);
  if (process.env.WINDOW) {
    await mine.page.screenshot({ path: path.join(OUT, `${name}-window.png`) });
    await mine.ctx.close();
    continue;
  }
  const design = await openDesign(browser, name);
  await mine.page.screenshot({ path: path.join(OUT, `${name}-mine.png`), clip: { x: 0, y: 0, width: 400, height: 720 } });
  await design.screenshot({ path: path.join(OUT, `${name}-design.png`) });
  // "Updated 4m ago" depends on when the list loaded: the design's sample.
  await mine.page.evaluate(() => {
    const s = document.getElementById("ticket-synced");
    if (s?.textContent.startsWith("Updated")) s.textContent = "Updated 4m ago";
  });
  // The running seconds tick: compare the timer's place, not its value.
  const steady = (l) => l.map((x) => (x.startsWith("text:") ? x.replace(/\d+:\d\d:\d\d/g, "H:MM:SS") : x));
  const a = steady(await layoutOf(mine.page, [".tt"], ".tt"));
  const b = steady(await layoutOf(design, [".tt"], ".tt"));
  const diffs = layoutDiffs(a, b, 12);
  if (process.env.DUMP) for (let i = 0; i < Math.max(a.length, b.length); i++) console.log(`${a[i] === b[i] ? " " : "≠"} ${String(b[i]).slice(0, 70).padEnd(70)} | ${String(a[i]).slice(0, 70)}`);
  const ok = !diffs.length && !mine.errors.length;
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✘"} ${name}${mine.errors.length ? `  page errors: ${mine.errors.join(" | ")}` : ""}`);
  if (diffs.length) console.log(diffs.join("\n"));
  await mine.ctx.close();
  await design.close();
}
await browser.close();
console.log(`${names.length - failed}/${names.length} states match`);
process.exit(failed ? 1 : 0);
