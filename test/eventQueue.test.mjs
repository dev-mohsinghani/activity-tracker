// What's waiting to be sent (eventQueue.js, pictureStore.js): nothing lost,
// nothing counted twice, whatever the portal or the disk does. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { EventQueue } = require("../eventQueue.js");
const { PictureStore } = require("../pictureStore.js");

const MIN = 60e3;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "queue-test-"));
let n = 0;
const closed = (s, e, t = "t1") => ({ event: { id: `e${++n}`, type: "block.closed", at: e, device: "pc", block: { id: `b${n}`, k: "a", s, e, t } } });
// A portal that keeps what it takes; `rule` may turn a request or event down.
const portal = (rule = () => null) => {
  const got = [];
  const calls = [];
  return {
    got, calls,
    post: async (events) => {
      calls.push(events.map((e) => e.id));
      const turned = rule(events, calls.length);
      if (turned?.offline || turned?.status) return { ok: false, ...turned };
      const refused = events.filter((e) => turned?.[e.id]).map((e) => ({ id: e.id, reason: turned[e.id] }));
      const bad = new Set(refused.map((r) => r.id));
      const have = new Set(got.map((e) => e.id));
      const fresh = events.filter((e) => !bad.has(e.id) && !have.has(e.id));
      got.push(...structuredClone(fresh));
      return {
        ok: true, status: 200,
        body: { now: 1, accepted: fresh.map((e) => e.id), duplicates: events.filter((e) => have.has(e.id)).map((e) => e.id), refused, days: {} },
      };
    },
  };
};

test("saved before it's sent; sent in order, 50 at a time; gone once the portal has it", async () => {
  const dir = tmp();
  const items = Array.from({ length: 120 }, (_, i) => closed(i * MIN, (i + 1) * MIN));
  new EventQueue(dir).add("u1", items);
  const q = new EventQueue(dir); // the app was closed in between
  assert.equal(q.status("u1").waiting, 120);
  const p = portal();
  const res = await q.send("u1", p.post);
  assert.equal(res.ok, true);
  assert.equal(res.covered, 120 * MIN);
  assert.deepEqual(p.calls.map((c) => c.length), [50, 50, 20]);
  assert.deepEqual(p.got.map((e) => e.id), items.map((i) => i.event.id));
  assert.equal(new EventQueue(dir).status("u1").waiting, 0);
});

test("offline: everything stays; the answer got lost: sent again, counted once", async () => {
  const q = new EventQueue(tmp());
  q.add("u1", [closed(0, MIN), closed(MIN, 2 * MIN)]);
  assert.equal((await q.send("u1", portal(() => ({ offline: true })).post)).code, "offline");
  assert.equal(q.status("u1").waiting, 2);
  const p = portal();
  await p.post(q.load("u1").items.map((i) => i.event)); // it arrived, the answer didn't
  await q.send("u1", p.post);
  assert.equal(p.got.length, 2);
  assert.equal(q.status("u1").waiting, 0);
});

test("refused: kept, shown with its time and reason, and never sent again", async () => {
  const dir = tmp();
  const q = new EventQueue(dir);
  const [a, b] = [closed(0, 200 * MIN), closed(200 * MIN, 260 * MIN)];
  q.add("u1", [a, b]);
  const p = portal(() => ({ [a.event.id]: "too_old" }));
  assert.equal((await q.send("u1", p.post)).ok, true);
  const { waiting, refused } = new EventQueue(dir).status("u1");
  assert.equal(waiting, 0);
  assert.deepEqual(refused.map((r) => [r.s, r.e, r.reason]), [[0, 200 * MIN, "too_old"]]);
  await q.send("u1", p.post);
  assert.equal(p.calls.length, 1);
});

test("from the future: kept, tried again later, and the rest goes on", async () => {
  let now = 1e12;
  const q = new EventQueue(tmp(), { now: () => now });
  const [a, b] = [closed(0, MIN), closed(MIN, 2 * MIN)];
  q.add("u1", [a, b]);
  let ahead = true;
  const p = portal(() => (ahead ? { [a.event.id]: "future" } : null));
  await q.send("u1", p.post);
  assert.deepEqual(p.got.map((e) => e.id), [b.event.id]);
  assert.equal(q.status("u1").waiting, 1);
  assert.equal(q.status("u1").refused.length, 0);
  ahead = false;
  now += 6 * MIN;
  await q.send("u1", p.post);
  assert.equal(q.status("u1").waiting, 0);
});

test("one event the portal can't handle: the others are sent, that one waits", async () => {
  const q = new EventQueue(tmp());
  const items = Array.from({ length: 60 }, (_, i) => closed(i * MIN, (i + 1) * MIN));
  q.add("u1", items);
  const bad = items[37].event.id;
  const p = portal((events) => (events.some((e) => e.id === bad) ? { status: 500, body: {} } : null));
  const res = await q.send("u1", p.post);
  assert.equal(p.got.length, 59);
  assert.equal(q.status("u1").waiting, 1);
  assert.equal(q.status("u1").refused.length, 0, "never counted as refused");
  assert.equal(res.ok, true);
});

test("the portal itself is down, or an older one: nothing is set aside or lost, few requests", async () => {
  for (const status of [500, 400, 404]) {
    const q = new EventQueue(tmp());
    q.add("u1", Array.from({ length: 50 }, (_, i) => closed(i * MIN, (i + 1) * MIN)));
    const p = portal(() => ({ status, body: {} }));
    const res = await q.send("u1", p.post);
    assert.equal(res.ok, false);
    assert.ok(p.calls.length <= 3, `${p.calls.length} requests`);
    assert.equal(q.load("u1").items.filter((i) => i.after).length, 0);
    assert.equal(q.status("u1").waiting, 50);
  }
});

test("signed out, or too many requests: stops at once", async () => {
  for (const status of [401, 429, 503]) {
    const q = new EventQueue(tmp());
    q.add("u1", [closed(0, MIN), closed(MIN, 2 * MIN)]);
    const p = portal(() => ({ status, body: {} }));
    const res = await q.send("u1", p.post);
    assert.equal(res.code, status === 401 ? "signed_out" : "error");
    assert.equal(p.calls.length, 1);
    assert.equal(q.status("u1").waiting, 2);
  }
});

test("each person's work is apart", async () => {
  const q = new EventQueue(tmp());
  q.add("u1", [closed(0, MIN)]);
  q.add("u2", [closed(0, MIN)]);
  const p = portal();
  await q.send("u2", p.post);
  assert.equal(p.got.length, 1);
  assert.equal(q.status("u1").waiting, 1);
});

test("something added while sending isn't lost", async () => {
  const q = new EventQueue(tmp());
  q.add("u1", [closed(0, MIN)]);
  const p = portal();
  let once = true;
  await q.send("u1", async (events) => {
    if (once) q.add("u1", [closed(MIN, 2 * MIN)]);
    once = false;
    return p.post(events);
  });
  assert.equal(p.got.length, 2);
});

test("alive: only when nothing else is waiting, and never kept", async () => {
  const q = new EventQueue(tmp());
  const alive = { id: "alive1", type: "alive", at: 5 * MIN, device: "pc", open: null };
  const p = portal();
  assert.equal((await q.send("u1", p.post, alive)).life, 5 * MIN);
  q.add("u1", [closed(0, MIN)]);
  await q.send("u1", p.post, { ...alive, id: "alive2" });
  assert.deepEqual(p.got.map((e) => e.type), ["alive", "block.closed"]);
  await q.send("u1", portal(() => ({ offline: true })).post, { ...alive, id: "alive3" });
  assert.equal(q.status("u1").waiting, 0);
});

test("manual time and ticket details don't count as a sign that the timer runs", async () => {
  const q = new EventQueue(tmp());
  q.add("u1", [{ event: { id: "m1", type: "manual.added", at: 9 * MIN, device: "pc", entry: { id: "x", s: 0, e: MIN, note: "" } } }]);
  assert.equal((await q.send("u1", portal().post)).life, 0);
});

test("the status lists waiting manual time with its times, also what's being removed", () => {
  const dir = tmp();
  const entry = { id: "x", s: 0, e: MIN, note: "call" };
  new EventQueue(dir).add("u1", [
    { event: { id: "m1", type: "manual.added", at: 9 * MIN, device: "pc", entry } },
    { event: { id: "m2", type: "manual.removed", at: 9 * MIN, device: "pc", entry: { id: "y", s: 0 } } },
  ]);
  assert.deepEqual(new EventQueue(dir).status("u1").manual, [{ ...entry, removed: false }, { id: "y", s: 0, removed: true }]);
});

test("a damaged file is kept aside, and work goes on", () => {
  const dir = tmp();
  const q = new EventQueue(dir);
  q.add("u1", [closed(0, MIN)]);
  fs.writeFileSync(q.file("u1"), '{"items":[{"ev');
  const logged = [];
  const next = new EventQueue(dir, { log: (m) => logged.push(m) });
  assert.equal(next.status("u1").waiting, 0);
  next.add("u1", [closed(MIN, 2 * MIN)]);
  assert.equal(next.status("u1").waiting, 1);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes("unreadable")).length, 1);
  assert.equal(logged.length, 1);
});

test("the clock was wrong: marked times move once, typed and saved ones don't", () => {
  const q = new EventQueue(tmp());
  const block = { ...closed(0, 10 * MIN), fix: ["at", "e"] };
  const manual = { event: { id: "m2", type: "manual.added", at: MIN, device: "pc", entry: { id: "x", s: 0, e: MIN, note: "" } }, fix: ["at"] };
  q.add("u1", [block, manual]);
  q.checked("u1", 5 * MIN);
  q.checked("u1", 5 * MIN);
  const [b, m] = q.load("u1").items.map((i) => i.event);
  assert.deepEqual([b.at, b.block.s, b.block.e], [15 * MIN, 0, 15 * MIN]);
  assert.deepEqual([m.at, m.entry.s, m.entry.e], [6 * MIN, 0, MIN]);
});

// ─── Screenshots ────────────────────────────────────────────────────────────
const shot = (at) => ({ file: `file-${at}`, day: "2026-09-15", item: { event: { id: `s${at}`, type: "screenshot.added", at, device: "pc", shot: { id: `p${at}`, at, win: [{ s: at, e: at + MIN }] } } } });
const files = [{ version: "thumb", bytes: new Uint8Array([1]) }, { version: "full", bytes: new Uint8Array([1, 2, 3]) }];

test("screenshots: kept with their files, uploaded oldest first, then deleted; the event follows", async () => {
  const dir = tmp();
  const q = new EventQueue(path.join(dir, "events"));
  const store = new PictureStore(path.join(dir, "pictures"));
  store.add("u1", shot(2000), files);
  store.add("u1", shot(1000), files);
  const uploaded = [];
  let online = false;
  const upload = async ({ file, files: f }) => {
    if (!online) throw new Error("offline");
    uploaded.push([file, f.map((x) => `${x.version}:${x.bytes.length}`).join()]);
    return { thumb: `thumb/me/${file}.webp`, full: `full/me/${file}.webp` };
  };
  await assert.rejects(store.send("u1", upload, q));
  assert.equal(store.list("u1").length, 2);
  online = true;
  assert.equal(await store.send("u1", upload, q), 2);
  assert.deepEqual(uploaded, [["file-1000", "thumb:1,full:3"], ["file-2000", "thumb:1,full:3"]]);
  assert.deepEqual(fs.readdirSync(store.folder("u1")), []);
  assert.deepEqual(q.load("u1").items.map((i) => i.event.shot.img.full), ["full/me/file-1000.webp", "full/me/file-2000.webp"]);
});

test("screenshots: at most 300, the oldest go; a damaged one doesn't block the rest; each person's apart", async () => {
  const dir = tmp();
  const store = new PictureStore(dir, { max: 3 });
  for (const t of [1000, 2000, 3000, 4000]) store.add("u1", shot(t), files);
  store.add("u2", shot(1000), files);
  assert.equal(store.list("u1").length, 3);
  assert.ok(store.list("u1")[0].includes("file-2000"));
  fs.rmSync(path.join(store.folder("u1"), `${store.list("u1")[0]}.full.webp`));
  const q = new EventQueue(tmp());
  assert.equal(await store.send("u1", async () => ({}), q), 2);
  assert.equal(fs.readdirSync(store.folder("u1")).length, 0);
  assert.equal(store.list("u2").length, 1);
});

test("screenshots: their times move with the clock too, once", () => {
  const store = new PictureStore(tmp());
  const p = shot(1000);
  p.item.fix = ["at", "shot"];
  store.add("u1", p, files);
  store.checked("u1", MIN);
  store.checked("u1", MIN);
  const { event } = store.read("u1", store.list("u1")[0]).item;
  assert.deepEqual([event.at, event.shot.at, event.shot.win], [1000 + MIN, 1000 + MIN, [{ s: 1000 + MIN, e: 1000 + 2 * MIN }]]);
});
