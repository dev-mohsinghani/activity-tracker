// Real days of work against the actual renderer.js, with Firebase, the window
// and the portal faked, on a moved clock. The queue (eventQueue.js) and the
// waiting screenshots (pictureStore.js) are the real ones, on a temporary disk.
// Run: npm test
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createPortal } from "./portalStub.mjs";
const require = createRequire(import.meta.url);
const { EventQueue } = require("../eventQueue.js");
const { PictureStore } = require("../pictureStore.js");

const H = 3600e3;
const MIN = 60e3;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-test-"));
const rendererSrc = fs.readFileSync(new URL("../renderer.js", import.meta.url), "utf8");

fs.writeFileSync(path.join(dir, "firebase.js"), `
const fb = () => globalThis.__fb;
export async function loginUser() {}
export async function logoutUser() { fb().signedOut = true; await fb().authCb(null); }
export function onAuthChange(cb) { fb().authCb = cb; return () => {}; }
export function endOldSession(id, data) {
  if (fb().offline) return new Promise(() => {}); // Firestore waits for the internet
  fb().ended = { id, ...data };
  return Promise.resolve();
}
export const TRACKER_SETTINGS_DEFAULTS = Object.freeze({ manualTimeAllowed: false, manualPastWeeks: false, screenshotIntervalMin: 10, idleThresholdMin: 15 });
export function watchTrackerSettings(userId, onChange) {
  fb().settingsCb = onChange;
  if (!fb().offline) onChange({ ...TRACKER_SETTINGS_DEFAULTS, ...(fb().settings || {}) });
  return () => {};
}
`);
for (const f of ["manualOverride.js", "targets.js", "config.js", "flavor.js", "tickets.js", "workLog.js"]) {
  fs.copyFileSync(new URL(`../${f}`, import.meta.url), path.join(dir, f));
}
// Fake ticket menu: the test picks through fb.picker.onPick and sees what
// the menu would draw in fb.pickerState.
fs.writeFileSync(path.join(dir, "ticketPicker.js"), `
export function createTicketPicker(opts) {
  globalThis.__fb.picker = opts;
  return {
    update(state) { globalThis.__fb.pickerState = state; },
    open() { globalThis.__fb.pickerOpened = (globalThis.__fb.pickerOpened || 0) + 1; },
    close() {},
    focusNote() { globalThis.__fb.noteFocused = (globalThis.__fb.noteFocused || 0) + 1; },
  };
}
`);

console.log = () => {};
// Images "load" straight away.
globalThis.Image = class { set src(_) { setImmediate(() => this.onload?.()); } };
const errors = [];
console.error = (...a) => /no screens in test/.test(a.map((x) => x?.message || x).join(" ")) || errors.push(a.map((x) => x?.stack || String(x)).join(" "));
globalThis.requestAnimationFrame = () => {};

const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// Open Linear tickets as the portal returns them.
const ticket = (id, identifier, title, status, type, group) => ({
  id, identifier, title, url: `https://linear.app/x/issue/${identifier}`,
  status: { name: status, type, color: "#f2c94c" }, project: { id: "p1", name: "Portal" }, group,
});
const TICKETS = [
  ticket("iss-218", "INC-218", "Weekly hours: person week panel", "In Progress", "started", "inProgress"),
  ticket("iss-215", "INC-215", "Attendance export to CSV", "Todo", "unstarted", "upNext"),
];
const pick = async (t) => { fb.picker.onPick(t); await settle(); };
// The note box: switch to it, type, "Add note" (or "Save"), "Edit", "Cancel".
const noteMode = async (on = true) => { fb.picker.onNoteMode(on); await settle(); };
const typeNote = async (text) => { fb.picker.onNoteInput(text); await flush(5); };
const addNote = async (text) => { fb.picker.onNoteInput(text); fb.picker.onNoteSubmit(text); await settle(); };
const editNote = async () => { fb.picker.onNoteEdit(); await flush(5); };
const cancelNote = async () => { fb.picker.onNoteCancel(); await flush(5); };
const newNote = async () => { fb.picker.onNoteNew(); await flush(5); };
// A row of "Today's notes" in the menu.
const pickNote = async (title) => {
  const row = (fb.pickerState.notes || []).find((n) => n.title === title);
  assert.ok(row, `"${title}" is in today's notes`);
  fb.picker.onPick(row);
  await settle();
};
let launches = 0;
let fb;

function fakeElement(id) {
  const classes = new Set();
  return {
    id, handlers: {}, style: {}, dataset: {}, attrs: {}, textContent: "", innerHTML: "", value: "", title: "", disabled: false, hidden: false, children: [],
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
    addEventListener(type, fn) { this.handlers[type] = fn; },
    appendChild() {}, remove() {}, append(...x) { this.children.push(...x); }, replaceChildren(...x) { this.children = x; }, setAttribute(name, v) { this.attrs[name] = v; },
    reset() {}, focus() {},
    querySelector() { return fakeElement(); }, closest() { return null; },
    // Enough of a canvas for a screenshot to be "encoded".
    getContext: () => ({ drawImage() {} }),
    toBlob: (cb) => cb({ size: 1, arrayBuffer: async () => new ArrayBuffer(4) }),
  };
}

// The computer's clock may be wrong: real time is Date.now() + fb.clockWrongMs.
const realNow = () => Date.now() + (fb.clockWrongMs || 0);
const todayKey = () => new Date(realNow() + 5 * H).toISOString().slice(0, 10);

// Starts a fresh app process: new DOM, new renderer module, same disk.
async function launch(atMs, { uid = "u1" } = {}) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: atMs });
  fb.run = (fb.run || 0) + 1;
  const run = fb.run;
  fb.signedOut = false;
  const els = {};
  globalThis.document = {
    getElementById: (id) => (els[id] ??= fakeElement(id)),
    createTextNode: (t) => ({ textContent: t }),
    addEventListener() {},
    createElement: () => { const e = fakeElement(); (fb.created ||= []).push(e); return e; },
  };
  const queue = new EventQueue(path.join(fb.disk, "events"));
  const pictures = new PictureStore(path.join(fb.disk, "pictures"));
  const status = (who) => ({ ...queue.status(who), pictures: pictures.list(who).length });
  const post = async (events) => {
    (fb.requests ||= []).push(events.length);
    if (fb.offline) return { ok: false, offline: true };
    if (fb.portalStatus) return { ok: false, status: fb.portalStatus, body: {} };
    return { ok: true, status: 200, body: fb.portal.take(events, realNow()) };
  };
  const listeners = {};
  const windowListeners = {};
  // A closed app writes nothing any more.
  const alive = (fn) => async (...a) => (fb.run === run ? fn(...a) : new Promise(() => {}));
  const bootedAt = fb.bootedAt ?? atMs - 60e3;
  globalThis.window = {
    addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
    confirm: () => true,
    tracker: {
      platform: fb.platform || "win32",
      storeGet: alive(async (k) => structuredClone(fb.store.get(k)) ?? null),
      storeSet: alive(async (k, v) => { if (v == null) fb.store.delete(k); else fb.store.set(k, structuredClone(v)); }),
      getIdleTime: async () => Math.floor((Date.now() - fb.lastInputMs) / 1000),
      uptimeSeconds: () => (Date.now() - bootedAt - (fb.clockChangedMs || 0)) / 1000,
      portalTime: async () => (fb.offline ? { ok: false } : { ok: true, diff: fb.clockWrongMs || 0 }),
      queueAdd: alive(async (who, items) => { queue.add(who, structuredClone(items)); return status(who); }),
      queueStatus: alive(async (who) => status(who)),
      queueChecked: alive(async (who, diff) => { queue.checked(who, diff); pictures.checked(who, diff); }),
      pictureAdd: alive(async (who, item, files) => {
        pictures.add(who, { file: crypto.randomUUID(), day: "2026-09-15", item: structuredClone(item) }, files);
        return status(who);
      }),
      sendUnsent: alive(async ({ uid: who, idToken, alive: ping }) => {
        assert.equal(idToken, `id-token-${who}`);
        const r = await queue.send(who, post, ping);
        if (r.ok && pictures.list(who).length) {
          await pictures.send(who, async ({ file }) => ({ thumb: `thumb/${file}`, full: `full/${file}` }), { add: (w, [{ event, fix }]) => queue.add(w, [{ event: { ...event, shot: { ...event.shot, img: undefined } }, fix }]) });
          const more = await queue.send(who, post);
          r.covered = Math.max(r.covered, more.covered);
          r.life = Math.max(r.life, more.life);
          Object.assign(r.days, more.days);
        }
        return structuredClone({ ...r, unsent: status(who) });
      }),
      getTrackerWeek: async () => (fb.week ? { ok: true, week: fb.week } : { ok: false, code: "offline" }),
      getTrackerDay: async (token, date) => {
        assert.equal(token, `id-token-${uid}`);
        (fb.dayCalls ||= []).push(date || "hours");
        await fb.dayGate;
        return fb.offline ? { ok: false, code: "offline" } : { ok: true, day: structuredClone(fb.portal.dayAnswer(date, realNow())) };
      },
      takeScreenshot: async () => {
        fb.shots = (fb.shots || 0) + 1;
        if (!fb.captureOk) throw new Error("no screens in test");
        return [{ dataUrl: "data:image/png;base64,AA", width: 100, height: 50, screenName: "Screen 1" }];
      },
      getActivityContexts: async () => ({ active: { summary: "Test app", appName: "Test", windowTitle: "Window" }, perScreen: [] }),
      getAppVersion: async () => "1.0.13",
      checkPermissions: async () => { await fb.permissionGate; return { screenRecording: true, accessibility: true, idleTime: true }; },
      getLinearTickets: async (token) => {
        (fb.ticketCalls ||= []).push(token);
        return fb.linear || { ok: true, tickets: TICKETS };
      },
      showNotification: async (title) => void (fb.notes ||= []).push(title),
      logEvent: async () => {},
      onUpdateStatus() {}, onDiagnostic() {},
      onPowerEvent: (cb) => { listeners.power = cb; },
      onQuitAsked: (cb) => { listeners.quit = cb; },
      onWindowHidden: (cb) => { listeners.hidden = cb; },
      quitReady: () => { fb.quitAt = Date.now(); },
    },
  };
  Object.defineProperty(globalThis, "navigator", { value: { get onLine() { return !fb.offline; } }, configurable: true });
  const file = path.join(dir, `renderer-${++launches}.mjs`);
  fs.writeFileSync(file, rendererSrc);
  await import(pathToFileURL(file).href);
  void fb.authCb({ uid, email: `${uid}@test`, getIdToken: async () => `id-token-${uid}` });
  await settle();
  if (fb.offline) await advance(6e3, { working: false }); // the clock check gives up after 5 s
  await settle();
  // Most scenarios are about time, not tickets: pick one unless told not to.
  if (fb.autoPick !== false && !fb.pickerState.selected) await pick(TICKETS[0]);
  return {
    els,
    text: (id) => els[id].textContent,
    state: () => fb.store.get("work"),
    pending: (who = uid) => status(who),
    power: async (name) => { listeners.power(name); await settle(); },
    quit: async () => { listeners.quit(); await settle(); },
    hide: async () => { listeners.hidden(); await settle(); },
    online: async () => { fb.offline = false; windowListeners.online.forEach((fn) => fn()); await settle(); },
    click: async (id) => {
      const el = els[id];
      if (el.disabled) return;
      (el.onclick || el.handlers.click)();
      await settle();
    },
  };
}

// Lets promises run, and the short wait before sending pass.
async function settle() {
  await flush(40);
  mock.timers.tick(400);
  await flush(40);
}

// Advance the clock. While working, the user touches the keyboard constantly.
async function advance(ms, { working }) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (working) fb.lastInputMs = Date.now();
    mock.timers.tick(Math.min(5000, end - Date.now()));
    await flush(4);
  }
  if (working) fb.lastInputMs = Date.now();
}
// The computer sleeps: the clock goes on, nothing in the app does.
const sleep = (untilMs) => mock.timers.setTime(untilMs);

const at = (day, h, m = 0) => new Date(2026, 8, day, h, m).getTime(); // September 2026, local time
const key = (ms) => new Date(ms + 5 * H).toISOString().slice(0, 10);
const mins = (ms) => Math.round(ms / MIN);
const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
const blocks = () => fb.portal.blocks().filter((b) => b.e - b.s > 45e3).map((b) => `${b.k} ${hhmm(b.s + 30e3)}-${hhmm(b.e + 30e3)} ${b.t}`);
const sent = (type) => fb.portal.events.filter((e) => e.type === type);
const day = (ms) => fb.portal.day(key(ms));
// The bottom row: "3h 35m" active, idle or manual, in minutes.
const shown = (app, what) => {
  const [, h, m] = /^(?:(\d+)h)? ?(?:(\d+)m)?$/.exec(app.text(`today-${what}-time`));
  return (Number(h) || 0) * 60 + (Number(m) || 0);
};
const autoStartOn = (sinceMs = at(1, 9)) => ({ store: new Map([["autoStart", { uid: "u1", since: key(sinceMs) }]]) });
const near = (a, b, slack, what) => assert.ok(Math.abs(a - b) <= slack, `${what}: ${a} isn't near ${b}`);

function reset(more = {}) {
  fb = globalThis.__fb = { store: new Map(), lastInputMs: 0, portal: createPortal(), disk: fs.mkdtempSync(path.join(os.tmpdir(), "tracker-disk-")), ...more };
  errors.length = 0;
}
const begin = async (ms, more) => {
  reset(more);
  fb.lastInputMs = ms;
  const app = await launch(ms);
  await app.click("start-btn");
  return app;
};

// ─── A: a normal day ────────────────────────────────────────────────────────

test("A: a day with a break: the portal has exactly what was worked, and the window agrees", async () => {
  const app = await begin(at(15, 9));
  await advance(2 * H, { working: true });
  await app.click("stop-btn");
  assert.equal(app.text("state-text"), "On a break");
  await advance(30 * MIN, { working: false });
  await app.click("stop-btn");
  await advance(1 * H, { working: true });
  await app.click("end-btn");
  near(mins(day(at(15, 9)).active), 180, 0, "active");
  assert.equal(app.text("today-active-time"), "3h");
  assert.equal(app.text("sync-text"), "Synced");
  assert.equal(app.els["day-summary"].hidden, false, "Day wrapped");
  assert.deepEqual(fb.portal.refused, []);
  assert.deepEqual(errors, []);
});

test("A: away from the keyboard: idle from the last input, then active again", async () => {
  const app = await begin(at(15, 9));
  await advance(60 * MIN, { working: true });
  await advance(40 * MIN, { working: false });
  await advance(20 * MIN, { working: true });
  await app.click("end-btn");
  const d = day(at(15, 9));
  near(mins(d.idle), 40, 1, "idle");
  near(mins(d.active), 80, 1, "active");
  near(shown(app, "active"), 80, 1, "active in the window");
  near(shown(app, "idle"), 40, 1, "idle in the window");
  assert.equal(shown(app, "active") + shown(app, "idle"), Math.round((d.active + d.idle) / MIN), "they add up");
});

test("A: a 2-minute screen lock counts as 2 minutes idle", async () => {
  const app = await begin(at(15, 9));
  await advance(1 * H, { working: true });
  await app.power("lock-screen");
  await advance(2 * MIN, { working: false });
  await app.power("unlock-screen");
  await advance(1 * H, { working: true });
  await app.click("end-btn");
  near(day(at(15, 9)).idle / 1000, 120, 10, "idle seconds");
});

test("A: the live total never counts the same minute twice while answers come in", async () => {
  fb = null;
  const app = await begin(at(15, 9), { captureOk: true });
  for (let m = 5; m <= 120; m += 5) {
    await advance(5 * MIN, { working: true });
    if (m === 60) await pick(TICKETS[1]);
    const text = app.text("today-active-time");
    const [, h, mm] = /^(?:(\d+)h)? ?(?:(\d+)m)?$/.exec(text);
    near((Number(h) || 0) * 60 + (Number(mm) || 0), m, 1, `after ${m} minutes`);
  }
  assert.deepEqual(errors, []);
});

test("A: the admin's settings are used, and kept for opening without internet", async () => {
  const app = await begin(at(15, 9), { settings: { idleThresholdMin: 30 } });
  await advance(10 * MIN, { working: true });
  await app.click("end-btn");
  fb.offline = true;
  fb.lastInputMs = at(15, 10);
  const app2 = await launch(at(15, 10));
  await app2.click("start-btn");
  await advance(20 * MIN, { working: false });
  assert.equal(app2.state().open.k, "a", "20 minutes isn't idle at a 30-minute limit");
  await advance(11 * MIN, { working: false });
  assert.equal(app2.state().open.k, "i");
});

// ─── B: shutdown, restart, crash, sleep: the same rule on every computer ────

for (const platform of ["win32", "darwin"]) {
  test(`B (${platform}): restarted during the day: goes on by itself, without a question`, async () => {
    await begin(at(15, 9), { platform });
    await advance(2 * H, { working: true });
    fb.autoPick = false;
    fb.lastInputMs = at(15, 11, 5);
    const app = await launch(at(15, 11, 5));
    assert.equal(app.state().status, "running");
    assert.equal(app.els["still-ticket"].hidden, true);
    await advance(1 * H, { working: true });
    await app.click("end-btn");
    near(mins(day(at(15, 9)).active), 180, 1, "active");
    assert.deepEqual(fb.portal.refused, []);
  });

  test(`B (${platform}): off overnight: yesterday is right, with auto-start, today starts at the first input and asks`, async () => {
    await begin(at(15, 9), { platform, ...autoStartOn() });
    await advance(8 * H, { working: true });
    fb.autoPick = false;
    const app = await launch(at(16, 8)); // the app opens, nobody is there yet
    assert.equal(app.state().away, true);
    assert.equal(day(at(16, 8)).active, 0);
    await advance(10 * MIN, { working: false });
    assert.equal(app.state().away, true);
    await advance(30 * MIN, { working: true });
    assert.equal(app.els["still-ticket"].hidden, false, "Still working on this?");
    await app.click("still-yes");
    assert.equal(app.els["still-ticket"].hidden, true);
    await app.click("end-btn");
    near(mins(day(at(15, 9)).active), 480, 1, "yesterday");
    near(mins(day(at(16, 9)).active), 30, 1, "today");
    assert.equal(day(at(16, 9)).idle, 0);
  });

  test(`B (${platform}): paused at shutdown never starts by itself; ended waits for Start`, async () => {
    const app = await begin(at(15, 9), { platform });
    await advance(1 * H, { working: true });
    await app.click("stop-btn");
    fb.autoPick = false;
    fb.lastInputMs = at(15, 10, 30);
    const same = await launch(at(15, 10, 30));
    assert.equal(same.state().status, "paused", "the same day it's still a break");
    fb.lastInputMs = at(16, 9);
    const next = await launch(at(16, 9));
    await advance(5 * MIN, { working: true });
    assert.equal(next.state().status, "stopped");
    assert.equal(next.text("start-btn-text"), "Choose a ticket to start");
    near(mins(day(at(15, 9)).active), 60, 0, "active");
    assert.equal(day(at(16, 9)).active, 0);
  });
}

test("B: 'Still working on this?' answered with another ticket: the time since the start moves there", async () => {
  await begin(at(15, 9), autoStartOn());
  await advance(1 * H, { working: true });
  fb.autoPick = false;
  fb.lastInputMs = at(16, 9);
  const app = await launch(at(16, 9));
  await advance(12 * MIN, { working: true });
  await app.click("still-change");
  assert.equal(fb.pickerOpened, 1);
  await pick(TICKETS[1]);
  assert.equal(app.els["still-ticket"].hidden, true);
  await advance(10 * MIN, { working: true });
  await app.click("end-btn");
  assert.deepEqual(blocks(), ["a 09:00-10:00 iss-218", "a 09:00-09:22 iss-215"]);
});

test("B: lid closed overnight with the timer running: every worked hour is kept, the night isn't counted", async () => {
  for (const wakeFirst of [true, false]) {
    const app = await begin(at(15, 9), autoStartOn());
    await advance(8 * H, { working: true });
    await app.power("suspend");
    sleep(at(16, 9));
    if (wakeFirst) await app.power("resume");
    else await advance(16e3, { working: false });
    assert.equal(app.state().away, true);
    await advance(20 * MIN, { working: true });
    assert.equal(app.els["still-ticket"].hidden, false);
    await app.click("end-btn");
    near(mins(day(at(15, 9)).active), 480, 1, "yesterday");
    assert.equal(mins(day(at(15, 9)).idle), 0);
    near(mins(day(at(16, 9)).active), 20, 1, "today");
  }
});

test("B: lid closed over lunch: a gap, then it goes on without a question", async () => {
  const app = await begin(at(15, 9));
  await advance(3 * H, { working: true });
  sleep(at(15, 13));
  await app.power("unlock-screen"); // unlocking means they're here
  assert.equal(app.state().away, false);
  assert.equal(app.els["still-ticket"].hidden, true);
  await advance(1 * H, { working: true });
  await app.click("end-btn");
  assert.deepEqual(blocks(), ["a 09:00-12:00 iss-218", "a 13:00-14:00 iss-218"]);
});

test("B: working past midnight is split there; nobody there at midnight waits for them", async () => {
  const app = await begin(at(15, 23));
  await advance(70 * MIN, { working: true });
  assert.equal(app.state().ask, null);
  assert.deepEqual(blocks(), ["a 23:00-00:00 iss-218"]);
  await app.click("end-btn");
  assert.deepEqual(blocks(), ["a 23:00-00:00 iss-218", "a 00:00-00:10 iss-218"]);

  const app2 = await begin(at(17, 22), autoStartOn());
  await advance(3 * H, { working: false });
  assert.equal(app2.state().away, true);
  assert.equal(blocks().some((b) => b.startsWith("i 00:")), false, "no idle time on the new day");
});

// ─── Auto-start (account menu): how a new day begins ────────────────────────

// Tuesday 15 September with an hour of work on the second ticket, then End.
const workedAndEnded = async (more = {}) => {
  reset({ autoPick: false, ...more });
  fb.lastInputMs = at(15, 9);
  const app = await launch(at(15, 9));
  await pick(TICKETS[1]);
  await app.click("start-btn");
  await advance(1 * H, { working: true });
  await app.click("end-btn");
  return app;
};
// The portal's week, today being `ms`.
const weekAt = (ms, today = {}) => ({
  today: key(ms), mon: key(ms), required: true, weeklyHours: 40, usualStartMin: null,
  days: [{ date: key(ms), label: "Wed", today: true, future: false, minutes: 0, active: 0, idle: 0, manual: 0, goal: 480, off: false, ...today }],
});
const openOn = async (ms, more = {}) => {
  Object.assign(fb, { lastInputMs: ms, week: weekAt(ms) }, more);
  const app = await launch(ms);
  await advance(1 * MIN, { working: true });
  return app;
};

test("S: off (the default): work cut off yesterday stays yesterday's, and today waits for Start", async () => {
  for (const open of [true, false]) {
    let app = await begin(at(15, 9));
    await advance(2 * H, { working: true });
    fb.autoPick = false;
    if (open) sleep(at(16, 9)); // the lid was closed, the app stayed open
    else app = await launch(at(16, 9));
    await advance(5 * MIN, { working: true });
    assert.equal(app.state().status, "stopped");
    assert.equal(app.text("start-btn-text"), "Choose a ticket to start");
    near(mins(day(at(15, 9)).active), 120, 1, "yesterday");
    assert.equal(day(at(16, 9)).active, 0);
    assert.deepEqual(fb.portal.refused, []);
    // And it starts like any day.
    await pick(TICKETS[0]);
    await app.click("start-btn");
    assert.equal(app.els["still-ticket"].hidden, true);
    await advance(10 * MIN, { working: true });
    await app.click("end-btn");
    near(mins(day(at(16, 9)).active), 10, 0, "today");
  }
});

test("S: on: the next day starts on the last ticket, also after End, says so and asks", async () => {
  await workedAndEnded(autoStartOn());
  const app = await openOn(at(16, 9));
  assert.equal(app.state().status, "running");
  assert.equal(app.els["still-ticket"].hidden, false);
  assert.deepEqual(fb.notes, ["Tracking started"]);
  await pick(TICKETS[0]); // "Change": the time since the start moves
  await advance(9 * MIN, { working: true });
  await app.click("end-btn");
  assert.deepEqual(blocks(), ["a 09:00-10:00 iss-215", "a 09:00-09:10 iss-218"]);
  // Ended today: it doesn't start a second time.
  await advance(5 * H, { working: true });
  assert.equal(app.state().status, "stopped");
  assert.deepEqual(errors, []);
});

test("S: on, with the app left open overnight: starts when they're back, not before", async () => {
  const app = await workedAndEnded(autoStartOn());
  fb.week = weekAt(at(16, 9));
  await advance(20 * H, { working: false }); // 6 AM, nobody there
  assert.equal(app.state().status, "stopped");
  await advance(1 * MIN, { working: true });
  assert.equal(app.state().status, "running");
});

test("S: on: ended just before midnight and still at the computer: no new day yet", async () => {
  reset({ ...autoStartOn(), autoPick: false });
  fb.lastInputMs = at(15, 23);
  const app = await launch(at(15, 23));
  await pick(TICKETS[0]);
  await app.click("start-btn");
  await advance(50 * MIN, { working: true });
  await app.click("end-btn");
  await advance(2 * H, { working: true });
  assert.equal(app.state().status, "stopped");
});

test("S: on: at the computer at night, nothing starts before 6 AM; from 6 AM it does", async () => {
  for (const ended of [true, false]) {
    for (const restarted of [true, false]) {
      const what = `${ended ? "after End" : "cut off"}, ${restarted ? "restarted" : "left on"}`;
      let app = ended ? await workedAndEnded(autoStartOn()) : await begin(at(15, 9), autoStartOn());
      if (!ended) await advance(1 * H, { working: true });
      fb.autoPick = false;
      if (restarted) app = await openOn(at(16, 1, 11));
      else {
        await advance(at(16, 1, 11) - Date.now(), { working: false });
        fb.week = weekAt(at(16, 1, 11));
      }
      await advance(at(16, 5, 59) - Date.now(), { working: true });
      assert.equal(app.state().status, "stopped", what);
      assert.equal(day(at(16, 5)).active, 0, what);
      assert.deepEqual(fb.notes ?? [], [], what);
      await advance(2 * MIN, { working: true });
      assert.equal(app.state().status, "running", what);
      assert.equal(app.els["still-ticket"].hidden, false, what);
      await app.click("end-btn");
      assert.match(blocks().at(-1), /^a 06:00-/, what);
      assert.deepEqual(fb.portal.refused, [], what);
    }
  }
});

test("S: on: work past midnight goes on, and the morning after it still starts", async () => {
  for (const byHand of [false, true]) {
    let app;
    if (byHand) {
      await workedAndEnded(autoStartOn());
      app = await openOn(at(16, 0, 10));
      await pick(TICKETS[0]);
      await app.click("start-btn");
    } else {
      app = await begin(at(15, 22), autoStartOn());
      await advance(130 * MIN, { working: true });
      fb.week = weekAt(at(16, 0, 10));
    }
    assert.equal(app.state().status, "running");
    assert.equal(app.els["still-ticket"].hidden, true, "not asked at midnight");
    await advance(20 * MIN, { working: true });
    await app.click("end-btn");
    fb.autoPick = false;
    await advance(1 * H, { working: true });
    assert.equal(app.state().status, "stopped", "End means the evening is over");
    sleep(at(16, 10));
    await advance(1 * MIN, { working: true });
    assert.equal(app.state().status, "running", "10 AM is a new day");
    await app.click("end-btn");
    await advance(6 * H, { working: true });
    assert.equal(app.state().status, "stopped", "once a day");
    near(mins(day(at(16, 9)).active), byHand ? 21 : 31, 1, "the hours stay on their own calendar day");
  }
});

test("S: on: at the computer on a weekend night: nothing until Monday morning", async () => {
  await begin(at(18, 9), autoStartOn());
  await advance(1 * H, { working: true });
  fb.autoPick = false;
  for (const ms of [at(19, 23, 30), at(20, 1), at(20, 9), at(21, 1)]) {
    assert.equal((await openOn(ms)).state().status, "stopped", new Date(ms).toString());
  }
  assert.equal((await openOn(at(21, 9))).state().status, "running");
});

test("S: turned on at night: starts that morning", async () => {
  await workedAndEnded();
  const app = await openOn(at(16, 1));
  await app.click("auto-start-btn");
  await advance(1 * H, { working: true });
  assert.equal(app.state().status, "stopped");
  assert.equal((await openOn(at(16, 9))).state().status, "running");
});

test("S: on: not on a day off, a holiday or leave; a half day's leave is a working day", async () => {
  for (const [today, status] of [[{ off: true, goal: 0 }, "stopped"], [{ holiday: "Eid", goal: 0 }, "stopped"], [{ leave: "Annual leave", goal: 0 }, "stopped"], [{ leave: "Half day (morning)", goal: 240 }, "running"]]) {
    await workedAndEnded(autoStartOn());
    const app = await openOn(at(16, 9), { week: weekAt(at(16, 9), today) });
    assert.equal(app.state().status, status, JSON.stringify(today));
  }
});

test("S: on: work cut off on Friday doesn't go on at the weekend; Monday starts", async () => {
  await begin(at(18, 9), autoStartOn());
  await advance(1 * H, { working: true });
  fb.autoPick = false;
  const saturday = await openOn(at(19, 11));
  assert.equal(saturday.state().status, "stopped");
  const monday = await openOn(at(21, 9));
  assert.equal(monday.state().status, "running");
  assert.equal(day(at(19, 11)).active, 0);
});

test("S: on, without internet: starts on a working day, not on a regular day off", async () => {
  for (const [off, status] of [[false, "running"], [true, "stopped"]]) {
    await workedAndEnded({ ...autoStartOn(), week: weekAt(at(15, 9), { off }) }); // its one day is labelled Wed
    const app = await openOn(at(16, 9), { offline: true, week: null });
    assert.equal(app.state().status, status);
  }
});

test("S: the last thing was a note: the new day goes on with that note", async () => {
  reset({ ...autoStartOn(), autoPick: false });
  fb.lastInputMs = at(15, 9);
  const app = await launch(at(15, 9));
  await noteMode();
  await addNote("Client call prep");
  await app.click("start-btn");
  await advance(1 * H, { working: true });
  await app.click("end-btn");
  const next = await openOn(at(16, 9));
  assert.equal(next.state().status, "running");
  assert.equal(fb.pickerState.selected.title, "Client call prep");
});

test("S: the switch: works from the next day, is kept, is one person's, and signing out keeps it", async () => {
  const app = await workedAndEnded();
  assert.equal(fb.store.get("autoStart"), undefined);
  await app.click("auto-start-btn");
  assert.deepEqual(fb.store.get("autoStart"), { uid: "u1", since: key(at(15, 9)) });
  await advance(6 * H, { working: true });
  assert.equal(app.state().status, "stopped", "not the day it was turned on");
  await app.click("auto-start-btn");
  assert.equal(fb.store.get("autoStart"), undefined);
  await app.click("auto-start-btn");
  await app.click("logout-btn");
  assert.ok(fb.store.get("autoStart"));
  assert.equal(fb.store.get("lastWork"), undefined);
  Object.assign(fb, { lastInputMs: at(16, 9), week: weekAt(at(16, 9)) });
  await launch(at(16, 9), { uid: "u2" });
  await advance(1 * MIN, { working: true });
  assert.notEqual(fb.store.get("work")?.status, "running", "someone else isn't tracked by it");
});

// What the sheet says; "" when this launch hasn't shown one.
const sheet = (app) => app.els["notice-title"]?.textContent || "";
test("S: turning it on says what it does, also from the link; turning it off says nothing", async () => {
  const app = await workedAndEnded();
  await app.click("auto-start-how");
  assert.equal(sheet(app), "How auto-start works");
  assert.equal(app.text("notice-text"), "Each workday, tracking starts by itself.");
  await app.click("notice-first");
  assert.equal(fb.store.get("autoStart"), undefined, "reading isn't turning on");

  await app.click("auto-start-btn");
  assert.equal(sheet(app), "Auto-start is on");
  assert.equal(app.text("notice-text"), "From your next workday, tracking starts by itself.");
  assert.equal(app.els["notice-sheet"].hidden, false);
  assert.deepEqual(app.els["notice-lines"].children.map((row) => row.children.map((c) => c.textContent)), [
    ["When", "You first use your computer, from 6 AM"],
    ["Ticket", "Your last one. You can change it"],
    ["Skips", "Weekends, days off, holidays and leave"],
    ["Not working?", "Press End. It won't start again that day"],
  ]);
  assert.equal(app.els["notice-second"].hidden, true, "one button");
  await app.click("notice-first");
  assert.equal(app.els["notice-sheet"].hidden, true);

  await app.click("auto-start-btn");
  assert.equal(app.els["notice-sheet"].hidden, true, "turned off");
  assert.equal(fb.store.get("autoStart"), undefined);
});

test("S: already on before the update: the rules show until read, then never again; off: never", async () => {
  await begin(at(15, 9), autoStartOn());
  let app = await openOn(at(15, 12));
  assert.equal(sheet(app), "Auto-start is on", "closed unread, so it's shown again");
  assert.equal(app.text("notice-text"), "Each workday, tracking starts by itself.");
  await app.click("notice-backdrop");
  app = await openOn(at(16, 9));
  assert.equal(sheet(app), "");
  assert.equal(app.state().status, "running", "and it still starts the day");
  assert.equal(fb.store.get("autoStart").since, key(at(1, 9)));

  assert.equal(sheet(await begin(at(15, 9))), "");
});

test("S: read when it was turned on: not shown at the next launch", async () => {
  const app = await workedAndEnded();
  await app.click("auto-start-btn");
  await app.click("notice-first");
  assert.equal(sheet(await openOn(at(16, 9))), "");
});

test("B: Quit from the menu ends the work and sends it; closing the window says it goes on, once", async () => {
  const app = await begin(at(15, 9));
  await advance(1 * H, { working: true });
  await app.hide();
  await app.hide();
  assert.deepEqual(fb.notes, ["Still tracking"]);
  assert.equal(app.state().status, "running");
  await app.quit();
  assert.ok(fb.quitAt);
  assert.equal(app.state().status, "stopped");
  near(mins(day(at(15, 9)).active), 60, 0, "active");
});

test("B: Start pressed while the app is still checking permissions waits for the check and starts", async () => {
  let done;
  reset({ platform: "darwin", permissionGate: new Promise((r) => (done = r)) });
  fb.lastInputMs = at(15, 9);
  const app = await launch(at(15, 9));
  await app.click("start-btn");
  assert.equal(app.text("start-btn-text"), "Starting…");
  done();
  await settle();
  assert.equal(app.state().status, "running");
});

// ─── C: no internet, a portal in trouble, a wrong clock ─────────────────────

test("C: a whole day without internet: nothing is lost, and all of it arrives", async () => {
  const app = await begin(at(15, 9), { offline: true });
  assert.equal(app.state().status, "running", "Start needs no internet");
  await advance(1 * H, { working: true });
  await pick(TICKETS[1]);
  await advance(1 * H, { working: true });
  assert.equal(app.text("sync-text"), "Offline");
  assert.equal(app.text("today-active-time"), "2h");
  await app.click("end-btn");
  assert.equal(fb.portal.events.length, 0);
  await app.online();
  assert.equal(app.pending().waiting, 0);
  assert.equal(app.text("sync-text"), "Synced");
  assert.deepEqual(blocks(), ["a 09:00-10:00 iss-218", "a 10:00-11:00 iss-215"]);
  assert.equal(app.text("today-active-time"), "2h");
});

test("C: Wi-Fi without internet still says Offline", async () => {
  const app = await begin(at(15, 9));
  fb.offline = true; // nothing tells the window
  await pick(TICKETS[1]);
  await settle();
  assert.equal(app.text("sync-text"), "Offline");
  fb.offline = false;
  await advance(1 * MIN, { working: true });
  assert.equal(app.text("sync-text"), "Synced");
});

test("C: shut down offline, opened offline, then online: both days are right", async () => {
  await begin(at(15, 9), { offline: true, ...autoStartOn() });
  await advance(3 * H, { working: true });
  fb.autoPick = false;
  fb.lastInputMs = at(16, 9);
  const app = await launch(at(16, 9));
  assert.equal(app.state().status, "running");
  await advance(1 * H, { working: true });
  await app.online();
  await app.click("end-btn");
  near(mins(day(at(15, 9)).active), 180, 1, "yesterday");
  near(mins(day(at(16, 9)).active), 60, 1, "today");
  assert.deepEqual(fb.portal.refused, []);
});

test("C: the portal fails for a while: it's tried again less and less often, and nothing is lost", async () => {
  const app = await begin(at(15, 9));
  fb.portalStatus = 500;
  fb.requests = [];
  await pick(TICKETS[1]);
  await advance(60 * MIN, { working: true });
  assert.ok(fb.requests.length < 70, `${fb.requests.length} requests in an hour`);
  assert.equal(app.text("sync-text"), "Sending");
  fb.portalStatus = 0;
  await advance(6 * MIN, { working: true });
  await app.click("end-btn");
  assert.equal(app.text("sync-text"), "Synced");
  near(mins(day(at(15, 9)).active), 66, 1, "active");
});

test("C: a clock an hour wrong is corrected before anything is sent", async () => {
  for (const wrong of [-H, H]) {
    reset({ clockWrongMs: -wrong });
    const pc = at(15, 9) + wrong; // what the computer shows at 9:00
    fb.lastInputMs = pc;
    const app = await launch(pc);
    await app.click("start-btn");
    await advance(1 * H, { working: true });
    await app.click("end-btn");
    assert.deepEqual(blocks(), ["a 09:00-10:00 iss-218"]);
    assert.deepEqual(fb.portal.refused, []);
  }
});

test("C: a wrong clock without internet: the times move once when it's back", async () => {
  reset({ clockWrongMs: H, offline: true, captureOk: true });
  const pc = at(15, 9) - H;
  fb.lastInputMs = pc;
  const app = await launch(pc);
  await app.click("start-btn");
  await advance(1 * H, { working: true });
  await pick(TICKETS[1]);
  await app.online();
  await advance(30 * MIN, { working: true });
  await app.click("end-btn");
  assert.deepEqual(blocks(), ["a 09:00-10:00 iss-218", "a 10:00-10:30 iss-215"]);
  for (const s of sent("screenshot.added")) assert.ok(s.shot.at > at(15, 9) && s.shot.at < at(15, 10, 31));
  assert.deepEqual(fb.portal.refused, []);
});

test("C: the clock is changed while working: the work goes on at the right time", async () => {
  for (const change of [-H, H]) {
    const app = await begin(at(15, 9));
    await advance(1 * H, { working: true });
    mock.timers.setTime(Date.now() + change);
    fb.clockChangedMs = change; // the time since the computer started didn't change
    fb.clockWrongMs = -change;
    await advance(1 * H, { working: true });
    await app.click("end-btn");
    assert.deepEqual(blocks(), ["a 09:00-11:00 iss-218"], `changed by ${change / H} h`);
    assert.deepEqual(fb.portal.refused, []);
  }
});

test("C: 'still here' after 10 quiet minutes, running or on a break; none after End", async () => {
  const app = await begin(at(15, 9));
  await advance(65 * MIN, { working: true });
  near(sent("alive").length, 6, 1, "in 65 minutes");
  await app.click("stop-btn");
  const before = sent("alive").length;
  await advance(25 * MIN, { working: false });
  near(sent("alive").length - before, 2, 0, "on a break");
  assert.equal(sent("alive").at(-1).paused, true);
  await app.click("end-btn");
  const ended = sent("alive").length;
  await advance(30 * MIN, { working: false });
  assert.equal(sent("alive").length, ended);
});

test("C: time older than 14 days is refused, kept and shown", async () => {
  const app = await begin(at(1, 9), { offline: true });
  await advance(200 * MIN, { working: true });
  await app.click("end-btn");
  fb.autoPick = false;
  fb.offline = false;
  const app2 = await launch(at(20, 9));
  await advance(20e3, { working: false });
  assert.equal(app2.text("sync-text"), "Not all sent");
  assert.equal(app2.text("banner-title"), "3h 20m couldn't be sent");
  app2.els["banner-action"].onclick();
  assert.equal(app2.els["notice-sheet"].hidden, false);
  const [line] = app2.els["notice-lines"].children;
  assert.deepEqual(line.children.map((c) => c.textContent), ["Tue 1 Sept, 9:00 AM – 12:20 PM", "Older than 14 days"]);
  assert.equal(app2.els["banner"].hidden, true, "read: the line goes");
  assert.equal(app2.pending().refused.length, 1, "but it's kept");
});

// ─── D: people ──────────────────────────────────────────────────────────────

test("D: signing out with everything sent asks nothing; without internet it warns and keeps it", async () => {
  const app = await begin(at(15, 9));
  await advance(30 * MIN, { working: true });
  await app.click("logout-btn");
  assert.equal(fb.signedOut, true);
  near(mins(day(at(15, 9)).active), 30, 0, "ended and sent");

  const app2 = await begin(at(15, 9));
  await advance(15 * MIN, { working: true });
  fb.offline = true;
  await advance(45 * MIN, { working: true });
  await app2.click("logout-btn");
  assert.equal(fb.signedOut, false);
  assert.equal(app2.text("notice-text"), "It stays on this computer. Sign in here within 14 days to send it.");
  assert.match(app2.text("notice-title"), /^\d+m not sent yet$/);
  await app2.click("notice-first"); // Stay signed in
  assert.equal(app2.state().status, "running", "staying changes nothing");
  await app2.click("logout-btn");
  await app2.click("notice-second"); // Sign out
  await advance(6e3, { working: false });
  assert.equal(fb.signedOut, true);

  // Someone else signs in here: nothing of the first person's is sent as theirs.
  fb.offline = false;
  fb.autoPick = false;
  await launch(at(15, 11), { uid: "u2" });
  assert.equal(fb.portal.events.filter((e) => e.type === "block.closed").length, 0);
  // The first person is back.
  await launch(at(15, 12));
  await settle();
  near(mins(day(at(15, 9)).active), 60, 1, "all of it arrived");
});

test("D: someone else signs in while the first one's work was left running: it's ended for them, where it was saved", async () => {
  await begin(at(15, 9));
  await advance(1 * H, { working: true });
  fb.autoPick = false;
  const other = await launch(at(15, 14), { uid: "u2" });
  assert.equal(other.state().status, "stopped");
  assert.equal(other.pending("u1").waiting, 2);
  await launch(at(15, 15));
  await settle();
  near(mins(day(at(15, 9)).active), 60, 1, "active");
});

test("D: the day of the update: the old session is ended the old way first, then the work goes on", async () => {
  reset({ offline: true });
  const s0 = at(15, 9);
  for (const [k, v] of Object.entries({
    sessionId: "old1", sessionUserId: "u1", sessionStartTime: s0, sessionStartedAtMs: s0, sessionPersistedAtMs: at(15, 11), sessionElapsedMs: 0, sessionIdleMs: 20 * MIN,
    sessionSegments: { log: [{ k: "a", s: s0, e: at(15, 10) }, { k: "i", s: at(15, 10), e: at(15, 10, 20) }], open: { k: "a", s: at(15, 10, 20) } },
    selectedTicket: { uid: "u1", ...TICKETS[0], pickedDay: "2026-09-15" },
  })) fb.store.set(k, v);
  fb.lastInputMs = at(15, 11, 10);
  const app = await launch(at(15, 11, 10));
  assert.equal(app.state().status, "running", "it goes on by itself");
  await advance(5 * MIN, { working: true });
  assert.equal(fb.portal.events.length, 0);
  await app.online();
  await advance(6 * MIN, { working: true });
  assert.equal(fb.ended.id, "old1");
  assert.equal(fb.ended.endTime.getTime(), at(15, 11));
  assert.deepEqual([fb.ended.duration, fb.ended.idleTime], [100 * 60, 20 * 60]);
  assert.equal(fb.store.get("sessionId"), undefined);
  await app.click("end-btn");
  assert.deepEqual(blocks(), ["a 11:10-11:21 iss-218"], "only what's new is sent as events");
  // The next launch has nothing old left to do.
  fb.ended = null;
  await launch(at(15, 12));
  assert.equal(fb.ended, null);
});

// ─── E: screenshots ─────────────────────────────────────────────────────────

test("E: each screenshot has its ticket, computer, and the 10 minutes it stands for", async () => {
  const app = await begin(at(22, 9), { captureOk: true });
  await advance(20 * MIN, { working: true });
  await app.click("stop-btn");
  await advance(30 * MIN, { working: false });
  await app.click("stop-btn");
  await pick(TICKETS[1]);
  await advance(20 * MIN, { working: true });
  await app.click("end-btn");
  const shots = sent("screenshot.added").map((e) => e.shot);
  assert.equal(shots.length, 4);
  assert.deepEqual(shots.map((s) => s.t), ["iss-218", "iss-218", "iss-215", "iss-215"]);
  assert.deepEqual(shots.map((s) => s.win.filter((w) => w.e - w.s > MIN).map((w) => `${hhmm(w.s + 30e3)}-${hhmm(w.e + 30e3)}`)), [["09:00-09:10"], ["09:10-09:20"], ["09:50-10:00"], ["10:00-10:10"]]);
  for (const s of shots) assert.ok(s.win.some((w) => s.at >= w.s && s.at <= w.e));
  assert.equal(shots[0].summary, "Screen 1: Test app");
  assert.equal(new Set(fb.portal.events.map((e) => e.device)).size, 1);
});

test("E: a screenshot due at the very end of its 10 minutes still falls inside them", async () => {
  const random = Math.random;
  Math.random = () => 0.99999;
  try {
    const app = await begin(at(22, 9), { captureOk: true });
    await advance(41 * MIN, { working: true });
    await app.click("end-btn");
    const shots = sent("screenshot.added").map((e) => e.shot);
    assert.equal(shots.length, 4);
    for (const s of shots) assert.ok(s.win.some((w) => s.at >= w.s && s.at <= w.e));
  } finally {
    Math.random = random;
  }
});

test("E: the admin's screenshot interval, also when it changes while working", async () => {
  await begin(at(22, 9), { captureOk: true, settings: { screenshotIntervalMin: 5 } });
  await advance(30 * MIN, { working: true });
  near(sent("screenshot.added").length, 6, 1, "every 5 minutes");
  fb.settingsCb({ manualTimeAllowed: false, screenshotIntervalMin: 30, idleThresholdMin: 15 });
  const before = sent("screenshot.added").length;
  await advance(60 * MIN, { working: true });
  near(sent("screenshot.added").length - before, 2, 1, "every 30 minutes");
});

test("E: without internet screenshots wait on this computer and are sent later", async () => {
  const app = await begin(at(22, 9), { captureOk: true, offline: true });
  await advance(60 * MIN, { working: true });
  near(app.pending().pictures, 6, 0, "waiting");
  await app.online();
  assert.equal(app.pending().pictures, 0);
  assert.equal(app.text("sync-text"), "Synced");
  assert.equal(sent("screenshot.added").length, 6);
  await advance(10 * MIN, { working: true });
});

test("E: none on a break or while nobody is there", async () => {
  const app = await begin(at(22, 9), { captureOk: true });
  await app.click("stop-btn");
  await advance(60 * MIN, { working: false });
  assert.equal(fb.shots || 0, 0);
  await app.click("stop-btn");
  await advance(1 * MIN, { working: true });
  sleep(at(22, 13));
  await advance(60 * MIN, { working: false });
  assert.equal(app.state().away, true);
  assert.equal(fb.shots || 0, 0);
});

test("E: asleep when a screenshot was due: none is taken on waking up", async () => {
  const { random } = Math;
  Math.random = () => 0.02; // due 10 seconds or so after the computer sleeps
  try {
    const app = await begin(at(22, 9), { captureOk: true });
    await advance(1 * MIN, { working: true });
    sleep(at(22, 13));
    await advance(1 * MIN, { working: false });
    assert.equal(app.state().away, true);
    assert.equal(fb.shots || 0, 0, "captured on waking up");
    await advance(20 * MIN, { working: true });
    assert.ok(fb.shots >= 1, "screenshots go on once they're back");
  } finally {
    Math.random = random;
  }
});

// ─── M: the Linear ticket ("Working on") ────────────────────────────────────

test("M: Start needs a ticket; the portal gets its details, this computer and the version", async () => {
  reset({ autoPick: false });
  fb.lastInputMs = at(22, 9);
  const app = await launch(at(22, 9));
  assert.equal(app.text("start-btn-text"), "Choose a ticket to start");
  assert.equal(fb.pickerState.required, true);
  assert.deepEqual(fb.ticketCalls, ["id-token-u1"], "tickets load once at sign-in, with the login's token");
  await app.click("start-btn");
  assert.equal(app.state().status, "stopped", "started without a ticket");
  assert.equal(fb.pickerOpened, 1, "Start should open the ticket menu");
  await pick(TICKETS[0]);
  assert.equal(app.text("start-btn-text"), "Start");
  await app.click("start-btn");
  const [{ task, device, app: version }] = sent("task.changed");
  assert.deepEqual(task, {
    key: "iss-218", type: "linear", identifier: "INC-218", title: "Weekly hours: person week panel",
    url: "https://linear.app/x/issue/INC-218", project: "Portal", status: "In Progress",
  });
  assert.equal(version, "1.0.13");
  assert.match(device, /^[0-9a-f-]{36}$/);
});

test("M: another ticket splits the block; idle keeps it; on a break it counts from Resume", async () => {
  const app = await begin(at(22, 9));
  await advance(60 * MIN, { working: true });
  await pick(TICKETS[1]);
  await advance(30 * MIN, { working: true });
  await advance(20 * MIN, { working: false });
  await advance(10 * MIN, { working: true });
  await app.click("stop-btn");
  await pick(TICKETS[0]);
  await advance(10 * MIN, { working: false });
  await app.click("stop-btn");
  await advance(10 * MIN, { working: true });
  await pick(TICKETS[0]); // the same one: nothing changes
  await app.click("end-btn");
  assert.deepEqual(blocks(), [
    "a 09:00-10:00 iss-218", "a 10:00-10:30 iss-215", "i 10:30-10:50 iss-215", "a 10:50-11:00 iss-215", "a 11:10-11:20 iss-218",
  ]);
});

test("M: the pick survives a restart the same day, not the next morning", async () => {
  reset({ autoPick: false });
  fb.lastInputMs = at(22, 9);
  const app = await launch(at(22, 9));
  await pick(TICKETS[1]);
  await app.click("start-btn");
  await advance(10 * MIN, { working: true });
  await app.click("end-btn");
  const app2 = await launch(at(22, 15)); // reopened the same afternoon
  assert.equal(fb.pickerState.selected?.id, "iss-215");
  assert.equal(app2.text("start-btn-text"), "Start");
  const app3 = await launch(at(23, 9)); // next morning
  assert.equal(fb.pickerState.selected, null);
  assert.equal(app3.text("start-btn-text"), "Choose a ticket to start");
});

test("M: a reload with a new status reaches the portal and doesn't split the block", async () => {
  await begin(at(22, 9));
  await advance(10 * MIN, { working: true });
  fb.linear = { ok: true, tickets: [{ ...TICKETS[0], status: { name: "In Review", type: "started", color: "#4cb782" } }, TICKETS[1]] };
  fb.picker.onReload();
  await settle();
  assert.equal(sent("task.changed").at(-1).task.status, "In Review");
  assert.equal(sent("block.started").length, 1);
  assert.equal(fb.pickerState.selected.status.name, "In Review");
});

test("M: Linear down keeps the saved list and says why; not in Linear is its own message", async () => {
  reset();
  fb.lastInputMs = at(22, 9);
  await launch(at(22, 9)); // loads and saves the list
  fb.linear = { ok: false, code: "linear_unavailable", message: "Couldn't load tickets from Linear" };
  fb.picker.onReload();
  await flush(30);
  assert.equal(fb.pickerState.tickets.length, 2, "the saved list stays");
  assert.equal(fb.pickerState.error.code, "linear_unavailable");
  assert.equal(fb.pickerState.loading, false);
  fb.linear = { ok: false, code: "not_in_linear", message: "No Linear account uses u1@test" };
  fb.picker.onReload();
  await flush(30);
  assert.equal(fb.pickerState.error.code, "not_in_linear");
});

test("M: logout forgets the pick and the saved list", async () => {
  reset();
  fb.lastInputMs = at(22, 9);
  const app = await launch(at(22, 9));
  assert.ok(fb.store.get("selectedTicket"));
  assert.ok(fb.store.get("linearTickets"));
  await app.click("logout-btn");
  assert.equal(fb.store.get("selectedTicket"), undefined);
  assert.equal(fb.store.get("linearTickets"), undefined);
});

// ─── N: manual time ─────────────────────────────────────────────────────────

test("N: added with or without internet; replaces tracked time; removed gives it back", async () => {
  const app = await begin(at(22, 13), { settings: { manualTimeAllowed: true } });
  await advance(2 * H, { working: true });
  const add = async (from, to, note, forTicket = "note") => {
    app.els["manual-from"].value = from;
    app.els["manual-to"].value = to;
    app.els["manual-note"].value = note;
    app.els["manual-for"].value = forTicket;
    await app.els["manual-form"].handlers.submit({ preventDefault() {} });
    await settle();
  };
  fb.offline = true;
  await add("12:30", "13:30", "  meeting with Zoya ");
  assert.equal(app.text("today-manual-time"), "1h");
  fb.offline = false;
  await advance(1 * MIN, { working: true });
  const [m] = sent("manual.added");
  assert.deepEqual([m.entry.note, mins(m.entry.e - m.entry.s)], ["meeting with Zoya", 60]);
  near(mins(day(at(22, 13)).active), 90, 11, "tracked time it covers is replaced");
  assert.equal(app.text("today-active-time"), "1h 31m");

  await add("09:00", "09:30", "", "iss-215");
  assert.equal(sent("manual.added")[1].entry.t, "iss-215");
  assert.ok(sent("task.changed").some((e) => e.task.key === "iss-215"));

  const del = fb.created.filter((e) => e.className === "manual-item-delete").at(-2);
  del.handlers.click();
  await settle();
  assert.equal(sent("manual.removed").length, 1);
  assert.deepEqual(fb.portal.refused, []);
});

// What the window shows before, during and after the portal's answer.
const manualRow = () => fb.created.filter((e) => e.className === "manual-item").at(-1);
const addManual = async (app, from, to) => {
  app.els["manual-from"].value = from;
  app.els["manual-to"].value = to;
  app.els["manual-note"].value = "call";
  app.els["manual-for"].value = "note";
  await app.els["manual-form"].handlers.submit({ preventDefault() {} });
  await flush(40);
};
const deleteManual = async () => {
  fb.created.filter((e) => e.className === "manual-item-delete").at(-1).handlers.click();
  await flush(40);
};
const today = (app) => ["active", "idle", "manual"].map((what) => shown(app, what));

const DELETES = [
  ["running, over active time", [[3 * H, true]], ["10:00", "11:00"], true],
  ["running, over idle time", [[1 * H, true], [1 * H, false], [1 * H, true]], ["10:00", "11:00"], true],
  ["idle now, over active time", [[2 * H, true], [40 * MIN, false]], ["10:00", "11:00"], false],
  ["idle now, over that idle time", [[2 * H, true], [40 * MIN, false]], ["11:00", "11:40"], false],
  ["back from idle, over that idle time", [[2 * H, true], [40 * MIN, false], [30e3, true]], ["11:00", "11:40"], true],
  ["on a break, over active and idle", [[1 * H, true], [1 * H, false], [1 * H, true]], ["09:30", "10:30"], true, "stop-btn"],
];
for (const [name, work, window, working, click] of DELETES) {
  test(`N: adding and deleting change today once: ${name}`, async () => {
    const app = await begin(at(22, 9), { settings: { manualTimeAllowed: true } });
    for (const [ms, busy] of work) await advance(ms, { working: busy });
    if (click) await app.click(click);
    await settle();
    const start = today(app);
    const same = (a, b, what) => a.forEach((x, n) => near(x, b[n], 1, `${name}: ${what} (${a} vs ${b})`));

    await addManual(app, ...window);
    const added = today(app);
    await settle();
    same(added, today(app), "adding: right before the portal answers");
    await advance(30e3, { working });

    const before = today(app);
    await deleteManual();
    assert.equal(manualRow().children[1].textContent, "Removing…");
    assert.equal(manualRow().children.length, 3, "no second delete");
    assert.deepEqual(today(app), before, "nothing moves until the portal answers");
    await settle();
    same(today(app), start, "back to what was tracked");
    assert.equal(shown(app, "manual"), 0);
    assert.deepEqual(errors, []);
  });
}

test("N: deleted without internet: stays as it was, also after a restart, until it's sent", async () => {
  let app = await begin(at(22, 9), { settings: { manualTimeAllowed: true } });
  await advance(3 * H, { working: true });
  await app.click("stop-btn");
  await addManual(app, "10:00", "11:00");
  await settle();
  assert.deepEqual(today(app), [120, 0, 60]);
  fb.offline = true;
  await deleteManual();
  await settle();
  assert.deepEqual(today(app), [120, 0, 60]);
  assert.equal(manualRow().children[1].textContent, "Removes when you're online");

  app = await launch(Date.now() + 5 * MIN);
  await settle();
  assert.deepEqual(today(app), [120, 0, 60]);
  assert.equal(manualRow().children[1].textContent, "Removes when you're online");
  await app.online();
  await settle();
  assert.deepEqual(today(app), [180, 0, 0]);
});

test("N: added and deleted without internet: goes at once", async () => {
  const app = await begin(at(22, 9), { settings: { manualTimeAllowed: true } });
  await advance(3 * H, { working: true });
  await app.click("stop-btn");
  await settle();
  fb.offline = true;
  await addManual(app, "10:00", "11:00");
  assert.deepEqual(today(app), [120, 0, 60]);
  await settle();
  await deleteManual();
  assert.deepEqual(today(app), [180, 0, 0]);
  await app.online();
  await settle();
  assert.deepEqual(today(app), [180, 0, 0]);
  assert.deepEqual(fb.portal.refused, []);
});

test("N: what the sheet says it adds leaves out active and idle time", async () => {
  const app = await begin(at(22, 9), { settings: { manualTimeAllowed: true } });
  await advance(1 * H, { working: true });
  await advance(1 * H, { working: false });
  await advance(1 * H, { working: true });
  await app.click("manual-add-btn");
  app.els["manual-from"].value = "08:30";
  app.els["manual-to"].value = "11:00";
  app.els["manual-note"].value = "call";
  app.els["manual-for"].value = "note";
  app.els["manual-from"].handlers.input();
  assert.match(app.text("manual-preview-text"), /already has 2h in that window, which this replaces, so today goes up by 30m/);
});

test("N: turned off before it was sent: refused, taken out of today, shown", async () => {
  const app = await begin(at(22, 13), { settings: { manualTimeAllowed: true }, offline: true });
  app.els["manual-from"].value = "10:00";
  app.els["manual-to"].value = "11:00";
  app.els["manual-note"].value = "call";
  app.els["manual-for"].value = "note";
  fb.settingsCb({ manualTimeAllowed: true, screenshotIntervalMin: 10, idleThresholdMin: 15 });
  await app.els["manual-form"].handlers.submit({ preventDefault() {} });
  await settle();
  assert.equal(app.text("today-manual-time"), "1h");
  fb.portal.allowManual(false);
  await app.online();
  assert.equal(app.text("today-manual-time"), "0m");
  assert.equal(app.text("banner-title"), "1h couldn't be sent");
});

// The day buttons, as "Fri 18 Sep, 7h 44m" with what's pressed and what's low.
const dayButtons = (app) => app.els["manual-days"].children;
const dayLabels = (app) => dayButtons(app).map((b) => b.attrs["aria-label"]);
const pickedDay = (app) => dayButtons(app).find((b) => b.attrs["aria-pressed"] === "true")?.dataset.date;
const pickDay = async (app, date) => {
  const button = dayButtons(app).find((b) => b.dataset.date === date);
  assert.ok(button, `${date} can be picked`);
  button.handlers.click();
  await settle();
};
const manualRows = (app) => app.els["manual-entries-list"]?.children || app.els["manual-list"].children;

test("N: a past day: added, listed and removed; today doesn't move", async () => {
  const app = await begin(at(22, 9), { settings: { manualTimeAllowed: true } }); // a Tuesday
  await advance(2 * H, { working: true });
  await app.click("stop-btn");
  const before = today(app);
  await app.click("manual-add-btn");
  assert.deepEqual(fb.dayCalls, ["hours"]);
  assert.deepEqual(dayLabels(app).map((l) => l.split(",")[0]), ["Wed 16 Sept", "Thu 17 Sept", "Fri 18 Sept", "Sat 19 Sept", "Sun 20 Sept", "Mon 21 Sept", "Today"]);
  assert.equal(dayLabels(app).at(-1), "Today, 2h");
  assert.equal(pickedDay(app), "2026-09-22");
  // Forgotten working days stand out, weekends don't.
  assert.deepEqual(dayButtons(app).map((b) => b.children[2].className === "low"), [true, true, true, false, false, true, false]);
  assert.equal(app.els["manual-earlier"].disabled, true);

  await pickDay(app, "2026-09-18");
  assert.deepEqual(fb.dayCalls, ["hours", "2026-09-18"]);
  assert.equal(app.els["manual-unchecked"].hidden, true);
  app.els["manual-from"].value = "13:00";
  app.els["manual-to"].value = "21:00"; // later than it is now: fine on a past day
  app.els["manual-note"].value = "forgot the tracker";
  app.els["manual-for"].value = "note";
  app.els["manual-from"].handlers.input();
  assert.match(app.text("manual-preview-text"), /^Adds 8h to Fri 18 Sept\./);
  assert.equal(app.text("manual-save"), "Add 8h to Fri 18 Sept");
  await app.els["manual-form"].handlers.submit({ preventDefault() {} });
  await settle();
  const [m] = sent("manual.added");
  assert.deepEqual([m.entry.s, m.entry.e], [at(18, 13), at(18, 21)]);
  assert.deepEqual(today(app), before);

  await app.click("manual-add-btn");
  assert.equal(dayLabels(app)[2], "Fri 18 Sept, 8h");
  assert.equal(manualRows(app).length, 0, "today has none");
  await pickDay(app, "2026-09-18");
  assert.equal(app.text("manual-entries-title"), "Added on Fri 18 Sept");
  assert.equal(manualRows(app).length, 1);
  app.els["manual-from"].value = "20:00";
  app.els["manual-to"].value = "22:00";
  app.els["manual-note"].value = "x";
  app.els["manual-from"].handlers.input();
  assert.match(app.text("manual-preview-text"), /^Overlaps time you already added/);

  await deleteManual();
  assert.equal(manualRows(app)[0].children[1].textContent, "Removing…");
  await settle();
  assert.equal(manualRows(app).length, 0);
  assert.equal(dayLabels(app)[2], "Fri 18 Sept, 0m");
  assert.deepEqual(today(app), before);
  assert.deepEqual(fb.portal.refused, []);
  assert.deepEqual(errors, []);
});

test("N: a past day that was tracked: only the difference counts", async () => {
  const app = await begin(at(21, 9), { settings: { manualTimeAllowed: true } });
  await advance(2 * H, { working: true });
  await app.click("stop-btn");
  sleep(at(22, 9));
  await advance(1 * MIN, { working: true });
  await app.click("manual-add-btn");
  await pickDay(app, "2026-09-21");
  app.els["manual-from"].value = "10:00";
  app.els["manual-to"].value = "13:00";
  app.els["manual-note"].value = "call";
  app.els["manual-for"].value = "note";
  app.els["manual-from"].handlers.input();
  assert.match(app.text("manual-preview-text"), /already has 1h in that window, which this replaces, so Mon 21 Sept goes up by 2h/);
});

test("N: the first look at a day: no message comes and goes, and its list keeps its place", async () => {
  const app = await begin(at(22, 9), { settings: { manualTimeAllowed: true } });
  await app.click("stop-btn");
  await app.click("manual-add-btn");
  await pickDay(app, "2026-09-18");
  await addManual(app, "13:00", "15:00");
  await settle();
  await app.click("manual-add-btn"); // opened again: nothing is known about past days
  const first = (date) => dayButtons(app).find((b) => b.dataset.date === date).handlers.click(); // the portal hasn't answered yet
  first("2026-09-17");
  assert.equal(app.els["manual-unchecked"].hidden, true);
  assert.equal(app.els["manual-entries"].hidden, true, "nothing was added to that day");
  await settle();
  assert.equal(app.els["manual-entries"].hidden, true);
  first("2026-09-18");
  assert.equal(app.els["manual-unchecked"].hidden, true);
  assert.equal(app.els["manual-entries"].hidden, false, "room for the entry");
  assert.deepEqual(manualRows(app).map((r) => r.textContent), ["…"]);
  await settle();
  assert.equal(manualRows(app).length, 1);
  assert.notEqual(manualRows(app)[0].textContent, "…");
});

test("N: a past day without internet: still added, kept over a restart, sent later", async () => {
  let app = await begin(at(22, 9), { settings: { manualTimeAllowed: true } });
  await app.click("stop-btn");
  fb.offline = true;
  await app.click("manual-add-btn");
  assert.equal(dayLabels(app)[2], "Fri 18 Sept, hours unknown");
  await pickDay(app, "2026-09-18");
  assert.match(app.text("manual-unchecked"), /^Couldn't check Fri 18 Sept\. You can still add time/);
  await addManual(app, "13:00", "15:00");
  await settle();
  assert.equal(shown(app, "manual"), 0);

  app = await launch(Date.now() + 5 * MIN);
  fb.settingsCb({ manualTimeAllowed: true, manualPastWeeks: false, screenshotIntervalMin: 10, idleThresholdMin: 15 });
  await app.click("manual-add-btn");
  await pickDay(app, "2026-09-18");
  assert.equal(manualRows(app).length, 1, "waiting to be sent");
  await app.online();
  await settle();
  assert.equal(app.els["manual-unchecked"].hidden, true);
  assert.equal(manualRows(app).length, 1);
  assert.equal(dayLabels(app)[2], "Fri 18 Sept, 2h");
  assert.equal(mins(day(at(18, 13)).manual), 120);
  assert.deepEqual(fb.portal.refused, []);
});

test("N: past weeks: two more weeks with the switch; turned off while open goes back to today", async () => {
  const settings = { manualTimeAllowed: true, manualPastWeeks: true, screenshotIntervalMin: 10, idleThresholdMin: 15 };
  const app = await begin(at(22, 9), { settings });
  fb.portal.allowPastWeeks(true);
  await app.click("stop-btn");
  await app.click("manual-add-btn");
  await app.click("manual-earlier");
  await app.click("manual-earlier");
  assert.equal(app.els["manual-earlier"].disabled, true);
  assert.equal(app.text("manual-days-range"), "Wed 2 Sept – Tue 8 Sept");
  await pickDay(app, "2026-09-02"); // the 21st day
  await addManual(app, "10:00", "11:00");
  await settle();
  assert.equal(mins(day(at(2, 10)).manual), 60);
  assert.deepEqual(fb.portal.refused, []);

  await app.click("manual-add-btn");
  await app.click("manual-earlier");
  await pickDay(app, "2026-09-10");
  fb.settingsCb({ ...settings, manualPastWeeks: false });
  await settle();
  assert.equal(pickedDay(app), "2026-09-22");
  assert.equal(app.els["manual-earlier"].disabled, true);
});

test("N: midnight while the window is open: the days move on; a day now too far back isn't saved", async () => {
  const app = await begin(at(21, 23, 50), { settings: { manualTimeAllowed: true } });
  await app.click("stop-btn");
  await app.click("manual-add-btn");
  await pickDay(app, "2026-09-15");
  mock.timers.setTime(at(22, 0, 1)); // the timer hasn't noticed yet
  await addManual(app, "10:00", "11:00");
  assert.equal(sent("manual.added").length, 0);
  assert.match(app.text("manual-preview-text"), /Tue 15 Sept is too far back now/);
  assert.equal(pickedDay(app), "2026-09-22");

  await pickDay(app, "2026-09-21");
  await advance(1 * MIN, { working: true });
  assert.equal(pickedDay(app), "2026-09-21", "the chosen day stays");
});

test("N: a past day the portal refuses is shown as not sent, with why", async () => {
  const app = await begin(at(22, 9), { settings: { manualTimeAllowed: true, manualPastWeeks: true } });
  await app.click("stop-btn");
  await app.click("manual-add-btn");
  await app.click("manual-earlier");
  await pickDay(app, "2026-09-10");
  await addManual(app, "10:00", "11:00");
  await settle();
  assert.deepEqual(fb.portal.refused.map((r) => r.reason), ["manual_past"]);
  assert.equal(app.text("banner-title"), "1h couldn't be sent");
});

// ─── O: a note instead of a ticket ──────────────────────────────────────────

test("O: a note is only used once added; Start then works and it's kept like a ticket", async () => {
  reset({ autoPick: false });
  fb.lastInputMs = at(24, 9);
  const app = await launch(at(24, 9));
  await noteMode(true);
  assert.equal(fb.pickerState.noteMode, true);
  assert.equal(fb.noteFocused, 1, "the note box gets the focus");
  assert.equal(app.text("start-btn-text"), "Add a note to start");
  // Typed but not added: Start doesn't create it, it goes back to the box.
  await typeNote("Client call prep");
  assert.equal(app.text("start-btn-text"), "Add a note to start");
  await app.click("start-btn");
  assert.equal(app.state().status, "stopped", "nothing started from a typed-only note");
  assert.equal(fb.noteFocused, 2);
  // Blank can't be added.
  await addNote("   ");
  assert.equal(fb.pickerState.selected, null);
  await addNote("  Client   call prep ");
  assert.equal(fb.pickerState.selected?.type, "note");
  assert.equal(fb.pickerState.noteText, "", "the box is cleared once added");
  assert.equal(app.text("start-btn-text"), "Start");
  await app.click("start-btn");
  const { task } = sent("task.changed")[0];
  assert.match(task.key, /^note-[0-9a-f]+$/);
  assert.deepEqual(task, { key: task.key, type: "note", title: "Client call prep" });
  assert.equal(app.state().open.t, task.key);
});

test("O: while running, typing changes nothing; Edit + Cancel keeps the note; Edit + Save switches", async () => {
  reset({ autoPick: false });
  fb.lastInputMs = at(24, 9);
  const app = await launch(at(24, 9));
  await noteMode(true);
  await addNote("Sprint planning");
  await app.click("start-btn");
  await advance(10 * MIN, { working: true });
  const starts = () => sent("block.started").length;
  await editNote();
  assert.equal(fb.pickerState.noteEditing, true);
  assert.equal(fb.pickerState.noteText, "Sprint planning", "Edit starts from the current note");
  await typeNote("Sprint planning and a typo");
  await cancelNote();
  assert.equal(fb.pickerState.noteEditing, false);
  assert.equal(fb.pickerState.selected.title, "Sprint planning");
  await editNote();
  await addNote("   "); // Save with a blank note: refused, still editing
  await addNote("x".repeat(121)); // too long: refused
  assert.equal(starts(), 1);
  await addNote("Sprint review"); // Save
  assert.equal(starts(), 2);
  assert.deepEqual(sent("task.changed").map((e) => e.task.title), ["Sprint planning", "Sprint review"]);
});

test("O: two notes, a ticket, then back to the first note from Today's notes: its time keeps adding up", async () => {
  reset({ autoPick: false });
  fb.lastInputMs = at(24, 9);
  const app = await launch(at(24, 9));
  await noteMode(true);
  await addNote("Interview prep");
  await app.click("start-btn");
  await advance(30 * MIN, { working: true });
  await newNote();
  assert.equal(fb.pickerState.noteAdding, true, "New note opens an empty box");
  assert.equal(fb.pickerState.noteText, "");
  assert.equal(fb.pickerState.selected.title, "Interview prep", "the current note stays until the new one is added");
  await addNote("Client call");
  await advance(20 * MIN, { working: true });
  await pick(TICKETS[0]);
  assert.equal(fb.pickerState.noteMode, false);
  await advance(20 * MIN, { working: true });
  assert.deepEqual(fb.pickerState.notes.map((n) => n.title), ["Client call", "Interview prep"], "today's notes, newest first");
  await pickNote("Interview prep");
  await advance(15 * MIN, { working: true });
  await app.click("end-btn");
  const id = (title) => sent("task.changed").find((e) => e.task.title === title).task.key;
  const on = (t) => mins(fb.portal.blocks().filter((b) => b.t === t && b.k === "a").reduce((n, b) => n + (b.e - b.s), 0));
  assert.equal(on(id("Interview prep")), 45, "30 + 15 minutes on note A, one task");
  assert.equal(on(id("Client call")), 20);
  assert.equal(on("iss-218"), 20);
});

test("O: today's notes and the added note survive a restart the same day, not the next morning", async () => {
  reset({ autoPick: false });
  fb.lastInputMs = at(24, 9);
  const app = await launch(at(24, 9));
  await noteMode(true);
  await addNote("Team training");
  await app.click("start-btn");
  await advance(10 * MIN, { working: true });
  await app.click("end-btn");
  const app2 = await launch(at(24, 15));
  assert.equal(fb.pickerState.noteMode, true);
  assert.equal(fb.pickerState.selected?.title, "Team training");
  assert.deepEqual(fb.pickerState.notes.map((n) => n.title), ["Team training"]);
  assert.equal(app2.text("start-btn-text"), "Start");
  const app3 = await launch(at(25, 9));
  assert.equal(fb.pickerState.noteMode, false);
  assert.equal(fb.pickerState.selected, null);
  assert.deepEqual(fb.pickerState.notes, [], "a new day starts with no notes");
  assert.equal(app3.text("start-btn-text"), "Choose a ticket to start");
});

test("O: 'Pick a ticket instead' keeps the running note until a ticket is picked; New note + Cancel keeps it too; logout forgets them", async () => {
  reset({ autoPick: false });
  fb.lastInputMs = at(24, 9);
  const app = await launch(at(24, 9));
  await noteMode(true);
  await addNote("Client call");
  await app.click("start-btn");
  await advance(10 * MIN, { working: true });
  await newNote();
  await typeNote("Something else");
  await cancelNote();
  assert.equal(fb.pickerState.noteAdding, false);
  await noteMode(false);
  assert.equal(fb.pickerState.noteMode, false);
  assert.equal(fb.pickerState.selected.type, "note", "still on the note");
  assert.equal(sent("block.started").length, 1);
  await pick(TICKETS[1]);
  assert.equal(app.state().open.t, "iss-215");
  assert.ok(fb.store.get("todayNotes"));
  await app.click("end-btn");
  await app.click("logout-btn");
  assert.equal(fb.store.get("todayNotes"), undefined);
});

// ─── W: the portal's week when the app opens ────────────────────────────────

test("W: today's time from another computer and today's manual time are there when the app opens", async () => {
  reset({ autoPick: false, settings: { manualTimeAllowed: true } });
  const ms = at(22, 15);
  fb.week = {
    today: key(ms), mon: key(ms), required: true, weeklyHours: 40, usualStartMin: null,
    days: [{ date: key(ms), label: "Tue", today: true, future: false, minutes: 150, active: 120, manual: 30, goal: 480, off: false }],
    todayManual: [{ id: "m1", start: new Date(at(22, 10)).toISOString(), end: new Date(at(22, 10, 30)).toISOString(), minutes: 30, note: "call" }],
  };
  fb.lastInputMs = ms;
  const app = await launch(ms);
  assert.equal(app.text("today-active-time"), "2h");
  assert.equal(app.text("today-manual-time"), "30m");
  await pick(TICKETS[0]);
  await app.click("start-btn");
  fb.week = null;
  await advance(5 * MIN, { working: true });
  // The portal in this test doesn't know the other computer, so its answer is
  // only this one's; the real one adds both.
  assert.equal(app.state().status, "running");
});
