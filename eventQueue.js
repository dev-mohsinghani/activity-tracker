"use strict";

// Everything the portal should know, saved on this computer before it's sent.
// One file per person, so nobody's work is ever sent under another sign-in.
// An event leaves the file only when the portal has answered for it: taken,
// or refused (then it moves to `refused`, which is shown and never deleted).
// Sending twice is safe: the portal counts an event once by its id.
const fs = require("fs");
const path = require("path");

const BATCH = 50; // the portal's limit
const ASIDE_MS = 60 * 60 * 1000; // an event the portal can't handle waits this long
const FUTURE_MS = 5 * 60 * 1000;
const MINUTE = 60 * 1000;

// Written next to the file and then renamed, so a crash leaves the old or the
// new file, never half of one.
function writeSafely(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

// How far the portal knows this computer's work once it has the event.
const coveredBy = (e) =>
  e.type === "block.closed" ? e.block.e
    : e.type === "block.started" || e.type === "alive" ? e.at
      : e.type === "screenshot.added" ? e.shot.at
        : 0;

// Moves the event times that were noted before the clock was checked.
function shiftEvent({ event, fix }, diff) {
  if (fix.includes("at")) event.at += diff;
  if (fix.includes("s")) event.block.s += diff;
  if (fix.includes("e")) event.block.e += diff;
  if (fix.includes("shot")) {
    event.shot.at += diff;
    for (const w of event.shot.win || []) {
      w.s += diff;
      w.e += diff;
    }
  }
}

class EventQueue {
  constructor(dir, { log = () => {}, now = Date.now } = {}) {
    this.dir = dir;
    this.log = log;
    this.now = now;
    this.people = new Map();
  }

  file(uid) {
    return path.join(this.dir, `${encodeURIComponent(uid)}.json`);
  }

  load(uid) {
    if (this.people.has(uid)) return this.people.get(uid);
    let data = { items: [], refused: [] };
    const file = this.file(uid);
    if (fs.existsSync(file)) {
      try {
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!Array.isArray(saved.items) || !Array.isArray(saved.refused)) throw new Error("not a queue file");
        data = saved;
      } catch (error) {
        // Never overwritten: kept aside for a person to look at.
        const aside = `${file}.unreadable-${this.now()}`;
        fs.renameSync(file, aside);
        this.log(`Couldn't read the unsent work; kept as ${path.basename(aside)}: ${error.message}`);
      }
    }
    this.people.set(uid, data);
    return data;
  }

  save(uid) {
    writeSafely(this.file(uid), JSON.stringify(this.load(uid)));
  }

  // items: [{ event, fix? }]
  add(uid, items) {
    if (!uid || !items?.length) return;
    this.load(uid).items.push(...items.map(({ event, fix }) => ({ event, ...(fix?.length ? { fix } : {}) })));
    this.save(uid);
  }

  // The clock was off by `diff`: once, then the times are never touched again.
  // diff 0: the times were right.
  checked(uid, diff) {
    const { items } = this.load(uid);
    if (!items.some((i) => i.fix)) return;
    for (const item of items) {
      if (!item.fix) continue;
      if (diff) shiftEvent(item, diff);
      delete item.fix;
      delete item.after;
    }
    this.save(uid);
  }

  // Sends what's waiting, oldest first. `post(events)` answers
  // { ok, status, body } or { ok: false, offline: true }. `alive` is sent only
  // when nothing else is waiting; it isn't kept, because the next one says the
  // same. One send at a time per person.
  async send(uid, post, alive = null) {
    const data = this.load(uid);
    const result = { ok: true, code: "", covered: 0, life: 0, days: {}, taken: 0 };
    let size = BATCH;
    let works = false; // the portal took something in this round
    let alone = []; // events that failed on their own, in a row
    let sentAlive = false;
    for (;;) {
      const ready = data.items.filter((i) => !(i.after > this.now()));
      let batch = ready.slice(0, size).map((i) => i.event);
      if (!batch.length) {
        if (!alive || sentAlive || result.taken) break;
        batch = [alive];
        sentAlive = true;
      }
      const res = await post(batch);
      if (!res.ok) {
        result.ok = false;
        result.code = res.offline ? "offline" : res.status === 401 ? "signed_out" : "error";
        result.status = res.status;
        if (sentAlive || res.offline || [401, 408, 429, 503].includes(res.status)) break;
        // The whole request was turned down: one event may be the reason. Try
        // one alone, which shows whether the portal works at all, and then
        // smaller pieces. One that fails alone waits while the rest goes on.
        if (batch.length > 1) {
          size = works ? Math.ceil(batch.length / 2) : 1;
          continue;
        }
        alone.push(batch[0].id);
        if (alone.length >= 2) {
          // Not this event then: the portal itself is in trouble.
          for (const i of data.items) if (alone.includes(i.event.id)) delete i.after;
          this.save(uid);
          break;
        }
        const item = data.items.find((i) => i.event.id === batch[0].id);
        item.after = this.now() + ASIDE_MS;
        this.log(`Event ${item.event.type} set aside for an hour: ${res.status} ${res.body?.message || ""}`);
        this.save(uid);
        continue;
      }
      result.ok = true;
      result.code = "";
      alone = [];
      works = true;
      size = Math.min(BATCH, size * 2);
      const took = this.answered(uid, batch, res.body, result);
      if (sentAlive) break;
      if (!took) break; // the portal answered for none of them: try later
    }
    return result;
  }

  // Removes exactly the events the portal answered for.
  answered(uid, batch, body, result) {
    const data = this.load(uid);
    const taken = new Set([...(body.accepted || []), ...(body.duplicates || [])]);
    const refused = new Map((body.refused || []).map((r) => [r.id, r.reason]));
    let handled = 0;
    for (const event of batch) {
      if (taken.has(event.id)) {
        result.taken++;
        result.covered = Math.max(result.covered, coveredBy(event));
        if (event.type !== "task.changed" && !event.type.startsWith("manual.")) result.life = Math.max(result.life, coveredBy(event));
      }
    }
    data.items = data.items.filter((item) => {
      const { id } = item.event;
      if (taken.has(id)) {
        handled++;
        return false;
      }
      if (!refused.has(id)) return true;
      handled++;
      const reason = refused.get(id);
      if (reason === "future") {
        item.after = this.now() + FUTURE_MS;
        return true;
      }
      data.refused.push({ event: item.event, reason, at: this.now() });
      this.log(`Event ${item.event.type} refused: ${reason}`);
      return false;
    });
    Object.assign(result.days, body.days || {});
    result.now = body.now;
    if (handled) this.save(uid);
    return handled;
  }

  // What the window shows.
  status(uid) {
    const { items, refused } = this.load(uid);
    const span = (e) => (e.type === "block.closed" ? e.block.e - e.block.s : e.type === "manual.added" ? e.entry.e - e.entry.s : 0);
    // A block sent again with another ticket is one block.
    const pieces = new Map();
    for (const { event: e } of items) if (span(e)) pieces.set(e.block?.id || e.entry.id, { s: e.block?.s ?? e.entry.s, e: e.block?.e ?? e.entry.e, manual: !!e.entry });
    return {
      waiting: items.length,
      // Manual entries whose adding or removing the portal hasn't answered yet.
      adding: items.filter((i) => i.event.type === "manual.added").map((i) => i.event.entry.id),
      removing: items.filter((i) => i.event.type === "manual.removed").map((i) => i.event.entry.id),
      // The same with their times, for the list of a day in the manual time window.
      manual: items.filter((i) => i.event.type.startsWith("manual.")).map(({ event: e }) => ({ ...e.entry, removed: e.type === "manual.removed" })),
      pieces: [...pieces.values()],
      refused: refused
        .filter((r) => span(r.event) >= MINUTE)
        .map((r) => ({
          id: r.event.id,
          s: r.event.block?.s ?? r.event.entry.s,
          e: r.event.block?.e ?? r.event.entry.e,
          manual: !!r.event.entry,
          entry: r.event.entry?.id,
          reason: r.reason,
        })),
    };
  }
}

module.exports = { EventQueue, writeSafely, shiftEvent };
