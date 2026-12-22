// What the timer is doing, as one note kept on this computer: running, paused
// or stopped, with today's blocks. Every way of starting and stopping goes
// through here, and each change is also an event for the portal (see take()).
// No window, network or clock in this file: the caller passes the time.
//
// The note says "running" until the person ends or pauses. A shutdown, a
// crash, a dead battery, sleep and an update restart therefore all look the
// same: the note says running, but nothing was saved for a while. The work
// then ended at the last saved moment (leave) and goes on when the person is
// back (comeBack). On a new day it only goes on with auto-start (else dayOver),
// and they're asked whether it's still this ticket.

// Nothing saved for this long: the computer was asleep or off.
export const AWAY_AFTER_MS = 2 * 60 * 1000;

export const dayStart = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
export const sameDay = (a, b) => dayStart(a) === dayStart(b);

export const emptyWork = (uid) => ({
  v: 1,
  uid,
  status: "stopped", // "running" | "paused" | "stopped"
  away: false, // running, but nobody is here: goes on at their first input
  open: null, // the block running now: { id, k: "a" | "i", s, t }
  blocks: [], // today's finished blocks: { id, k, s, e, t }
  from: null, // when this stretch of work started (the timer counts from here)
  seen: null, // the last moment saved while running or paused
  pausedAt: null,
  endedAt: null,
  ask: null, // started by itself on a new day: { from }, until it's answered
  told: {}, // ticket details the portal has today, by ticket
  toldAt: null,
  marks: [], // which of the times above were noted with an unchecked clock
});

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

export function createWorkLog({ uid, saved, device, app, newId }) {
  const w = saved?.v === 1 && saved.uid === uid ? { ...emptyWork(uid), ...saved } : emptyWork(uid);
  let out = [];
  // Until the computer's clock is checked against the portal's, the times
  // noted are marked: us/ue on a block (its start, its end), `marks` for the
  // note's own, and `fix` on what's sent. shift() then moves exactly those.
  // The marks are saved too: the app may close before the clock is checked.
  let unchecked = true;
  const mark = (name) => {
    w.marks = w.marks.filter((m) => m !== name);
    if (unchecked) w.marks.push(name);
  };
  const set = (name, ms) => {
    w[name] = ms;
    mark(name);
  };

  const emit = (type, at, rest, { known = false, block } = {}) => {
    const event = { id: newId(), type, at: Math.round(at), device, ...(app ? { app } : {}), ...rest };
    const fix = [...(unchecked && !known ? ["at"] : []), ...(block?.us ? ["s"] : []), ...(block?.ue ? ["e"] : [])];
    out.push(fix.length ? { event, fix } : { event });
  };
  const ref = (b) => clean({ id: b.id, k: b.k, s: b.s, e: b.e, t: b.t });
  const lastEnd = () => w.blocks.reduce((m, b) => Math.max(m, b.e), 0);

  // The ticket's details, once a day and whenever they change.
  const tell = (task, at) => {
    if (!task?.key) return;
    if (!w.toldAt || !sameDay(w.toldAt, at)) w.told = {};
    const text = JSON.stringify(task);
    if (w.told[task.key] === text) return;
    w.told[task.key] = text;
    w.toldAt = at;
    emit("task.changed", at, { task });
  };

  const openBlock = (k, s, t, at = s) => {
    // Never before the block it follows, whatever the clock did.
    const start = Math.round(Math.max(s, lastEnd()));
    w.open = clean({ id: newId(), k, s: start, t, us: unchecked || undefined });
    emit("block.started", Math.max(at, start), { block: ref(w.open) }, { block: w.open });
  };
  // known: the end is a saved time from before the app opened.
  const closeBlock = (e, why, known = false) => {
    const b = w.open;
    if (!b) return;
    w.open = null;
    const end = Math.round(Math.max(e, b.s));
    if (end === b.s) {
      // Nothing to count; only say it isn't running any more.
      emit("alive", end, { open: null, ...(why === "pause" ? { paused: true } : {}) }, { known });
      return;
    }
    const done = { ...b, e: end, ...(unchecked && !known ? { ue: true } : {}) };
    w.blocks.push(done);
    emit("block.closed", end, { block: ref(done), why }, { known, block: done });
  };

  const newDay = (fromMs) => {
    w.blocks = w.blocks.filter((b) => b.e > dayStart(fromMs));
    w.ask = null; // a question about the day before
    set("from", fromMs);
  };

  // Time of one kind ("a" active, "i" idle) between two moments, with the given
  // windows (manual time) taken out so nothing is counted twice.
  const between = (kind, s, e, now, without = []) => {
    let ms = 0;
    for (const b of log.all(now)) {
      if (b.k !== kind) continue;
      const from = Math.max(s, b.s);
      const to = Math.min(e, b.e);
      if (to <= from) continue;
      ms += to - from;
      for (const m of without) ms -= Math.max(0, Math.min(to, m.end) - Math.max(from, m.start));
    }
    return Math.max(0, ms);
  };

  const log = {
    state: w,
    // What happened since the last call: [{ event, fix? }], for the queue.
    take: () => out.splice(0),

    // asks: it starts by itself (auto-start), so they're asked about the ticket.
    start(now, task, { asks = false } = {}) {
      if (w.status !== "stopped") return;
      const at = Math.round(Math.max(now, lastEnd()));
      newDay(at);
      w.status = "running";
      w.away = false;
      w.ask = null;
      w.pausedAt = null;
      w.endedAt = null;
      if (asks) {
        w.ask = { from: at };
        mark("ask");
      }
      set("seen", at);
      tell(task, at);
      openBlock("a", at, task?.key);
    },

    // Manual time for a ticket: its details, if the portal doesn't have them.
    mention(now, task) {
      tell(task, now);
    },

    // Another ticket (or newer details of this one).
    setTask(now, task) {
      if (w.status === "stopped" || !task?.key) return { moved: 0 };
      tell(task, now);
      const from = w.ask?.from;
      w.ask = null;
      if (!w.open || w.open.t === task.key) return { moved: 0 };
      if (from === undefined) {
        const { k } = w.open;
        closeBlock(now, "ticket");
        openBlock(k, now, task.key);
        return { moved: 0 };
      }
      // Answering "Still working on this?" with another ticket: everything
      // since it started by itself was on that one. Sent again, newer.
      const at = Math.max(now, lastEnd() + 1, w.open.s);
      let moved = 0;
      for (const b of w.blocks) {
        if (b.s < from || b.t === task.key) continue;
        b.t = task.key;
        moved += b.e - b.s;
        emit("block.closed", at, { block: ref(b), why: "ticket" }, { block: b });
      }
      w.open.t = task.key;
      moved += Math.max(0, now - w.open.s);
      emit("block.started", at, { block: ref(w.open) }, { block: w.open });
      return { moved, from };
    },

    answered() {
      w.ask = null;
    },

    // No keyboard or mouse since `since`.
    idle(now, since) {
      if (w.open?.k !== "a") return;
      const s = Math.min(now, Math.max(since, w.open.s));
      const { t } = w.open;
      closeBlock(s, "idle");
      openBlock("i", s, t, now);
    },
    active(now) {
      if (w.open?.k !== "i") return;
      const { t } = w.open;
      closeBlock(now, "active");
      openBlock("a", now, t);
    },

    pause(now) {
      if (w.status !== "running") return;
      closeBlock(now, "pause");
      w.status = "paused";
      w.away = false;
      set("pausedAt", now);
      set("seen", now);
    },
    resume(now, task) {
      if (w.status !== "paused") return;
      w.status = "running";
      w.pausedAt = null;
      set("seen", now);
      tell(task, now);
      openBlock("a", now, task?.key);
    },
    end(now) {
      if (w.status === "stopped") return;
      const wasOpen = !!w.open;
      const endedAt = wasOpen ? Math.max(now, w.open.s) : (w.pausedAt ?? (lastEnd() || now));
      closeBlock(now, "end");
      if (!wasOpen) emit("alive", now, { open: null }); // no longer paused
      w.status = "stopped";
      w.away = false;
      w.ask = null;
      w.pausedAt = null;
      set("endedAt", endedAt);
    },

    // The computer was asleep or off: the work ended when it was last saved.
    leave(atMs, known = false) {
      if (w.status !== "running" || w.away) return;
      closeBlock(Math.max(atMs, w.open?.s ?? 0), "away", known);
      w.away = true;
    },
    // Away since an earlier day? (A block that ended at midnight belongs to
    // the day before.)
    awaySinceEarlierDay(now) {
      return w.status === "running" && w.away && !sameDay((lastEnd() || w.seen || now) - 1, Math.max(now, lastEnd()));
    },
    // That day's work is over: it already ended when it was last saved.
    dayOver() {
      if (w.status !== "running" || !w.away) return;
      w.status = "stopped";
      w.away = false;
      w.ask = null;
      w.endedAt = lastEnd() || w.seen;
    },
    // The person is back. A new day starts a new stretch and asks.
    comeBack(now, task) {
      if (w.status !== "running" || !w.away) return { asks: false };
      const at = Math.round(Math.max(now, lastEnd()));
      const asks = log.awaySinceEarlierDay(now);
      if (asks) {
        newDay(at);
        w.ask = { from: at };
        mark("ask");
      }
      w.away = false;
      set("seen", at);
      tell(task, at);
      openBlock("a", at, task?.key);
      return { asks };
    },

    // Called often (every 15 seconds): notices time nobody saw, and midnight.
    // Returns "away", "ended" (a pause doesn't last into the next day) or "".
    tick(now) {
      if (w.status === "stopped") return "";
      const seen = w.seen ?? now;
      if (w.status === "paused") {
        if (!sameDay(w.pausedAt ?? seen, now)) {
          w.status = "stopped";
          set("endedAt", w.pausedAt ?? seen);
          w.pausedAt = null;
          return "ended";
        }
        set("seen", now);
        return "";
      }
      if (w.away) return "";
      if (now - seen > AWAY_AFTER_MS) {
        log.leave(seen);
        return "away";
      }
      if (w.open && !sameDay(w.open.s, now)) {
        const midnight = dayStart(now);
        const { k, t } = w.open;
        closeBlock(midnight, "midnight");
        if (k === "i") {
          // Nobody is here at midnight: the new day starts when they are.
          w.away = true;
          set("seen", midnight - 1);
          return "away";
        }
        newDay(midnight);
        openBlock("a", midnight, t);
      }
      set("seen", now);
      return "";
    },

    // "Still here", for when nothing else has happened for a while.
    alive(now) {
      return {
        id: newId(), type: "alive", at: Math.round(now), device, ...(app ? { app } : {}),
        open: w.open ? ref(w.open) : null,
        ...(w.status === "paused" ? { paused: true } : {}),
      };
    },

    // The day of the update: a tracker before this one left its work running
    // (or paused) at atMs. That part is saved the old way; this goes on from it.
    adopt(atMs, paused) {
      Object.assign(w, emptyWork(uid), { status: paused ? "paused" : "running", away: !paused, from: atMs, seen: atMs, pausedAt: paused ? atMs : null });
    },

    // After the app starts: whatever was running stopped when it was last
    // saved, however short the break.
    reopen(now) {
      if (w.status === "running" && !w.away) log.leave(w.seen ?? now, !w.marks.includes("seen"));
      return log.tick(now);
    },

    // The portal's clock was asked and this computer's is off by `diff`:
    // moves the times noted since the app opened, once.
    shift(diff) {
      for (const b of w.blocks) {
        if (b.us) b.s += diff;
        if (b.ue) b.e += diff;
      }
      if (w.open?.us) w.open.s += diff;
      for (const name of w.marks) {
        if (name === "ask") {
          if (w.ask) w.ask.from += diff;
        } else if (w[name] !== null) w[name] += diff;
      }
      log.checked();
    },
    checked() {
      unchecked = false;
      w.marks = [];
      for (const b of [...w.blocks, ...(w.open ? [w.open] : [])]) {
        delete b.us;
        delete b.ue;
      }
    },

    // ─── Numbers for the window ───
    all(now) {
      return w.open ? [...w.blocks, { ...w.open, e: Math.max(w.open.s, now) }] : w.blocks;
    },
    // The timer: this stretch's time, without breaks and time away.
    elapsed(now) {
      return log.all(now).filter((b) => b.s >= (w.from ?? 0)).reduce((n, b) => n + (b.e - b.s), 0);
    },
    // Active time between two moments, without the given windows (manual time).
    activeBetween(s, e, now, without = []) {
      return between("a", s, e, now, without);
    },
    // Idle time between two moments (idle now counts toward the day's total).
    idleBetween(s, e, now, without = []) {
      return between("i", s, e, now, without);
    },
    // Clock times for a piece of the timer ("minute 10 to 20"): breaks are cut
    // out, and what hasn't happened yet is taken to run on from now.
    clockTimes(fromMs, toMs, now) {
      const times = [];
      let passed = 0;
      const add = (s, e) => {
        const a = s + Math.max(0, fromMs - passed);
        const z = s + Math.min(e - s, toMs - passed);
        if (z > a) times.push({ s: Math.round(a), e: Math.round(z) });
        passed += e - s;
      };
      for (const b of log.all(now).filter((x) => x.s >= (w.from ?? 0))) add(b.s, b.e);
      if (w.open && toMs > passed) add(Math.max(now, w.open.s), Math.max(now, w.open.s) + (toMs - passed));
      // Touching pieces are one.
      return times.reduce((all, t) => {
        const last = all[all.length - 1];
        if (last && t.s - last.e <= 1) last.e = t.e;
        else all.push({ ...t });
        return all;
      }, []);
    },
  };
  return log;
}
