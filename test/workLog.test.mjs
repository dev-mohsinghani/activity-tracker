// The timer's rules (workLog.js): what is saved and sent for every way of
// starting, stopping and leaving. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkLog } from "../workLog.js";

const MIN = 60e3;
const H = 60 * MIN;
const at = (day, h, m = 0, s = 0) => new Date(2026, 8, day, h, m, s).getTime(); // September 2026, local time
const T1 = { key: "t1", type: "linear", title: "One", identifier: "INC-1" };
const T2 = { key: "t2", type: "linear", title: "Two", identifier: "INC-2" };
let n = 0;
const make = (saved) => createWorkLog({ uid: "u1", saved, device: "pc", app: "1.0.13", newId: () => `id${++n}` });
const started = (t = at(15, 9)) => {
  const log = make();
  log.checked();
  log.start(t, T1);
  return log;
};
// Ticks every 15 seconds, like the app.
const run = (log, from, to) => {
  let what = "";
  for (let t = from; t <= to; t += 15e3) what = log.tick(t) || what;
  return what;
};
// The app was closed and opened again: the note comes back from the disk.
const reopened = (log, t, { checked = true } = {}) => {
  log.take();
  const next = make(JSON.parse(JSON.stringify(log.state)));
  next.reopen(t);
  if (checked) next.checked();
  return next;
};
const kinds = (items) => items.map(({ event: e }) => (e.block ? `${e.type} ${e.block.k}` : e.type));
const span = (b) => `${b.k} ${new Date(b.s).toTimeString().slice(0, 5)}-${new Date(b.e).toTimeString().slice(0, 5)}${b.t ? ` ${b.t}` : ""}`;

test("start, idle, back, pause, resume, end: blocks follow each other without gaps or overlaps", () => {
  const log = started();
  log.idle(at(15, 10, 15), at(15, 10));
  log.active(at(15, 10, 20));
  log.pause(at(15, 11));
  log.resume(at(15, 11, 30), T1);
  log.end(at(15, 12));
  assert.deepEqual(log.state.blocks.map(span), ["a 09:00-10:00 t1", "i 10:00-10:20 t1", "a 10:20-11:00 t1", "a 11:30-12:00 t1"]);
  const items = log.take();
  assert.deepEqual(kinds(items), [
    "task.changed", "block.started a", "block.closed a", "block.started i", "block.closed i", "block.started a",
    "block.closed a", "block.started a", "block.closed a",
  ]);
  assert.equal(items.find((i) => i.event.why === "pause").event.block.e, at(15, 11));
  assert.equal(new Set(items.map((i) => i.event.id)).size, items.length);
  assert.equal(log.state.endedAt, at(15, 12));
  assert.equal(log.elapsed(at(15, 13)), 2.5 * H);
});

test("a closed block starts and ends with the same id, so the portal sees one block", () => {
  const log = started();
  const [, start] = log.take();
  log.end(at(15, 10));
  const [end] = log.take();
  assert.equal(start.event.block.id, end.event.block.id);
});

test("shutdown, crash, dead battery or update, same day: ended at the last save, goes on when they're back, no question", () => {
  const log = started();
  run(log, at(15, 9), at(15, 11));
  const next = reopened(log, at(15, 11, 5));
  assert.equal(next.state.status, "running");
  assert.equal(next.state.away, true);
  const [end] = next.take();
  assert.equal(end.event.block.e, at(15, 11));
  assert.deepEqual(next.comeBack(at(15, 11, 6), T1), { asks: false });
  assert.deepEqual(kinds(next.take()), ["block.started a"]); // the ticket's details are known already
  next.end(at(15, 12));
  assert.equal(next.elapsed(at(15, 12)), 2 * H + 54 * MIN, "the timer goes on, without the gap");
});

test("the next morning: yesterday ends at its last save, the new day starts at the first input and asks", () => {
  const log = started();
  run(log, at(15, 9), at(15, 18));
  const next = reopened(log, at(16, 9));
  assert.deepEqual(next.comeBack(at(16, 9, 1), T1), { asks: true });
  assert.equal(next.state.ask.from, at(16, 9, 1));
  assert.equal(next.state.from, at(16, 9, 1));
  assert.equal(next.elapsed(at(16, 9, 11)), 10 * MIN);
  const items = next.take();
  assert.equal(items[0].event.block.e, at(15, 18));
  assert.deepEqual(kinds(items), ["block.closed a", "task.changed", "block.started a"], "the new day gets the ticket's details");
});

test("'Still working on this?': another ticket takes everything since the start, sent again as newer", () => {
  const log = started();
  run(log, at(15, 9), at(15, 18));
  const next = reopened(log, at(16, 9));
  next.comeBack(at(16, 9), T1);
  next.idle(at(16, 9, 30), at(16, 9, 10));
  next.active(at(16, 9, 40));
  next.take();
  const { moved } = next.setTask(at(16, 9, 45), T2);
  assert.equal(moved, 45 * MIN);
  assert.equal(next.state.ask, null);
  assert.deepEqual(next.state.blocks.filter((b) => b.s >= at(16, 0)).map(span), ["a 09:00-09:10 t2", "i 09:10-09:40 t2"]);
  assert.equal(next.state.open.t, "t2");
  const sent = next.take().map((i) => i.event).filter((e) => e.block);
  assert.equal(sent.length, 3);
  for (const e of sent) {
    assert.equal(e.block.t, "t2");
    assert.ok(!e.block.e || e.at > e.block.e, "newer than the block it corrects");
  }
  // Answered: the next change is an ordinary one.
  next.setTask(at(16, 10), T1);
  assert.equal(next.state.blocks.at(-1).t, "t2");
});

test("paused at shutdown: still paused the same day, stopped the next; it never starts by itself", () => {
  const log = started();
  log.pause(at(15, 17));
  assert.equal(reopened(log, at(15, 17, 30)).state.status, "paused");
  const next = reopened(log, at(16, 9));
  assert.equal(next.state.status, "stopped");
  assert.equal(next.state.endedAt, at(15, 17));
  assert.deepEqual(next.comeBack(at(16, 9), T1), { asks: false });
  assert.equal(next.state.open, null);
});

test("ended at shutdown: waits for Start", () => {
  const log = started();
  log.end(at(15, 18));
  const next = reopened(log, at(16, 9));
  assert.equal(next.state.status, "stopped");
  assert.deepEqual(next.take(), []);
});

test("asleep over lunch: a gap, not idle; asleep overnight: a new day", () => {
  const log = started();
  run(log, at(15, 9), at(15, 13));
  assert.equal(log.tick(at(15, 14)), "away");
  assert.equal(log.tick(at(15, 14, 1)), "", "said once");
  log.comeBack(at(15, 14, 2), T1);
  run(log, at(15, 14, 2), at(15, 18));
  assert.deepEqual(log.state.blocks.map(span), ["a 09:00-13:00 t1"]);
  assert.equal(log.tick(at(16, 9)), "away");
  assert.deepEqual(log.state.blocks.map(span), ["a 09:00-13:00 t1", "a 14:02-18:00 t1"], "all worked hours are kept");
  assert.equal(log.comeBack(at(16, 9), T1).asks, true);
});

test("a whole weekend asleep", () => {
  const log = started(at(18, 9)); // Friday
  run(log, at(18, 9), at(18, 19));
  log.tick(at(21, 9));
  assert.equal(log.state.blocks.at(-1).e, at(18, 19));
  assert.equal(log.comeBack(at(21, 9, 1), T1).asks, true);
});

test("working past midnight: split there, carries on, no question", () => {
  const log = started(at(15, 22));
  run(log, at(15, 22), at(16, 1));
  assert.equal(log.state.open.s, at(16, 0));
  assert.equal(log.state.ask, null);
  assert.equal(log.elapsed(at(16, 1)), 1 * H, "the timer is the new day's");
  const closed = log.take().map((i) => i.event).filter((e) => e.type === "block.closed");
  assert.deepEqual(closed.map((e) => [e.block.s, e.block.e]), [[at(15, 22), at(16, 0)]]);
});

test("nobody there at midnight: the day ends, and the next starts with them, asking", () => {
  const log = started(at(15, 20));
  run(log, at(15, 20), at(15, 23));
  log.idle(at(15, 23), at(15, 22, 45));
  assert.equal(run(log, at(15, 23), at(16, 3)), "away");
  assert.deepEqual(log.state.blocks.map(span), ["a 20:00-22:45 t1", "i 22:45-00:00 t1"]);
  assert.equal(log.comeBack(at(16, 9), T1).asks, true);
  assert.equal(log.state.open.s, at(16, 9));
});

test("a pause doesn't last past midnight", () => {
  const log = started(at(15, 20));
  log.pause(at(15, 23));
  assert.equal(run(log, at(15, 23), at(16, 0, 1)), "ended");
  assert.equal(log.state.status, "stopped");
});

test("another ticket splits the block; the same one changes nothing; new details are sent alone", () => {
  const log = started();
  log.take();
  log.setTask(at(15, 10), T2);
  assert.deepEqual(kinds(log.take()), ["task.changed", "block.closed a", "block.started a"]);
  log.setTask(at(15, 10, 5), T2);
  assert.deepEqual(log.take(), []);
  log.setTask(at(15, 10, 6), { ...T2, status: "In Review" });
  assert.deepEqual(kinds(log.take()), ["task.changed"]);
});

test("the clock was wrong when the app opened offline: what it noted moves once, saved times don't", () => {
  const log = started();
  run(log, at(15, 9), at(15, 18));
  const next = reopened(log, at(16, 8), { checked: false }); // the clock is an hour behind
  next.comeBack(at(16, 8), T1);
  next.idle(at(16, 8, 40), at(16, 8, 20));
  const fixes = next.take().map(({ event, fix }) => [event.type, event.block?.e ? "closed" : "", (fix || []).join()]);
  assert.deepEqual(fixes[0], ["block.closed", "closed", ""], "yesterday's end was saved with the right clock");
  assert.deepEqual(fixes.slice(1).map((f) => f[2]), ["at", "at,s", "at,s,e", "at,s"]);
  next.shift(1 * H);
  assert.deepEqual(next.state.blocks.map(span), ["a 09:00-09:20 t1"]);
  assert.equal(next.state.open.s, at(16, 9, 20));
  assert.equal(next.state.ask.from, at(16, 9));
  next.shift(1 * H);
  assert.equal(next.state.open.s, at(16, 9, 20), "only once");
});

test("a block never starts before the last one ended, whatever the clock does", () => {
  const log = started();
  log.setTask(at(15, 10), T2);
  log.setTask(at(15, 9, 30), T1); // the clock went back
  const [a, b] = log.state.blocks;
  assert.equal(a.e, at(15, 10));
  assert.equal(b, undefined, "nothing to count for the second one");
  assert.equal(log.state.open.s, at(15, 10));
});

test("a screenshot's time: breaks are cut out, the rest runs on from now", () => {
  const log = started();
  log.pause(at(15, 9, 5));
  log.resume(at(15, 9, 30), T1);
  assert.deepEqual(log.clockTimes(0, 10 * MIN, at(15, 9, 32)), [
    { s: at(15, 9), e: at(15, 9, 5) },
    { s: at(15, 9, 30), e: at(15, 9, 35) },
  ]);
  log.idle(at(15, 9, 50), at(15, 9, 45)); // touching blocks are one piece
  assert.deepEqual(log.clockTimes(10 * MIN, 25 * MIN, at(15, 9, 50)), [{ s: at(15, 9, 35), e: at(15, 9, 50) }]);
});

test("active time between two moments leaves out idle, breaks and manual time", () => {
  const log = started();
  log.idle(at(15, 10, 20), at(15, 10));
  log.active(at(15, 10, 30));
  const now = at(15, 11);
  assert.equal(log.activeBetween(at(15, 9), now, now), 90 * MIN);
  assert.equal(log.activeBetween(at(15, 9, 30), now, now, [{ start: at(15, 9, 40), end: at(15, 10, 40) }]), 60 * MIN - 30 * MIN);
});

test("idle time between two moments can be summed (idle now counts as work)", () => {
  const log = started();
  log.idle(at(15, 10, 20), at(15, 10)); // idle began at 10:00
  log.active(at(15, 10, 30)); // back at 10:30, so 30 minutes idle
  const now = at(15, 11);
  assert.equal(log.idleBetween(at(15, 9), now, now), 30 * MIN);
  // A manual window over the idle is taken out, so a minute isn't counted twice.
  assert.equal(log.idleBetween(at(15, 9), now, now, [{ start: at(15, 10, 10), end: at(15, 10, 25) }]), 30 * MIN - 15 * MIN);
});

test("alive: what runs now, or that it's paused", () => {
  const log = started();
  assert.equal(log.alive(at(15, 9, 10)).open.s, at(15, 9));
  log.pause(at(15, 10));
  assert.deepEqual([log.alive(at(15, 10, 10)).open, log.alive(at(15, 10, 10)).paused], [null, true]);
});

test("another person's note is never used", () => {
  const log = started();
  const other = createWorkLog({ uid: "u2", saved: log.state, device: "pc", newId: () => "x" });
  assert.equal(other.state.status, "stopped");
});

test("the clock unchecked, then the app closes: the saved note still knows which times to move", () => {
  const log = make();
  log.start(at(16, 8), T1); // an hour behind
  run(log, at(16, 8), at(16, 9));
  log.take();
  const next = make(JSON.parse(JSON.stringify(log.state)));
  next.shift(1 * H); // checked as the app opens, before the note is used
  next.reopen(at(16, 12));
  assert.deepEqual(next.state.blocks.map(span), ["a 09:00-10:00 t1"]);
  const [{ event, fix }] = next.take();
  assert.equal(fix, undefined);
  assert.deepEqual([event.block.s, event.block.e], [at(16, 9), at(16, 10)]);
});

test("a question nobody answered doesn't reach into the next day", () => {
  const log = started(at(15, 9));
  run(log, at(15, 9), at(15, 18));
  const next = reopened(log, at(16, 22));
  next.comeBack(at(16, 22), T1);
  run(next, at(16, 22), at(17, 0, 30));
  assert.equal(next.state.ask, null);
  next.setTask(at(17, 1), T2);
  assert.deepEqual(next.state.blocks.map(span), ["a 00:00-01:00 t1"]);
});
