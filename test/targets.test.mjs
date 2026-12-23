// The rings, coaching line and Mon–Fri strip, against the design's own
// scenarios (Tracker.dc.html). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, COLORS, daysFromWeek, hm, shares, split, t12, targets } from "../targets.js";

// The design's helper: minutes for Mon–Fri up to today, an 8h goal a day.
const wk = (mins, todayIdx, opts = {}) =>
  ["Mon", "Tue", "Wed", "Thu", "Fri"].map((label, k) => {
    const off = (opts.off || []).includes(k);
    return { label, min: k <= todayIdx ? mins[k] || 0 : 0, tgt: off ? 0 : opts.dayTarget || 480, today: k === todayIdx, future: k > todayIdx, off };
  });

// How much of a ring is coloured, in percent.
const filled = (r) => Math.round(r.arcs.reduce((n, a) => n + parseFloat(a.dash), 0) / (2 * Math.PI * 48) * 100);

test("formats", () => {
  assert.equal(hm(957), "15h 57m");
  assert.equal(hm(480), "8h");
  assert.equal(hm(12), "12m");
  assert.equal(clock(2 * 3600 + 2 * 60 + 15), "2:02:15");
  assert.equal(t12(18 * 60 + 40), "6:40 PM");
  assert.equal(t12(9 * 60 + 5), "9:05 AM");
});

test("morning, not started: 39% of the week, a calm start line", () => {
  const t = targets(wk([492, 465, 0], 2), { state: "notStarted", nowMin: 9 * 60 + 52 });
  assert.deepEqual(t.rings.map((r) => [r.label, r.pct, r.value, r.of, r.sub]), [
    ["Today", "0", "0m", "/ 8h", "8h to go"],
    ["This week", "39", "15h 57m", "/ 40h", "24h 3m to go"],
  ]);
  assert.equal(t.coach.text, "Pick a ticket and start. Today's goal is 8h; 15h 57m done this week so far.");
  assert.equal(t.rings[1].hasTick, true); // where you'd be: 16h of 40h
  assert.equal(t.rings[1].tickDeg, "144.0");
  assert.deepEqual(t.week.map((d) => d.value), ["8:12", "7:45", "—", "8h", "8h"]);
});

test("tracking: on pace, finishing time", () => {
  const t = targets(wk([492, 465, 262], 2), { state: "running", nowMin: 14 * 60 + 40 });
  assert.equal(t.coach.text, "On pace for the week. 3h 38m to go today, so around 6:20 PM if you keep going.");
});

test("over the goal: the ring is full, the extra is said in words", () => {
  const t = targets(wk([492, 465, 515], 2), { state: "running", nowMin: 18 * 60 + 20 });
  assert.equal(t.rings[0].sub, "+35m extra");
  assert.equal(filled(t.rings[0]), 100);
  assert.equal(t.coach.text, "Today's goal is met, 35m extra so far. Extra today means a lighter Friday.");
});

test("Friday: day done, week almost", () => {
  const t = targets(wk([470, 465, 455, 454, 486], 4), { state: "running", nowMin: 17 * 60 + 10 });
  assert.equal(t.coach.text, "Today's goal is done. Just 1h 10m more and you close the week at 40h. You're at 97%.");
});

test("week complete", () => {
  const t = targets(wk([492, 501, 510, 478, 504], 4), { state: "running", nowMin: 18 * 60 + 45 });
  assert.equal(t.coach.text, "Week complete, 1h 25m over your 40h. Anything more is a bonus: log it, then enjoy the weekend.");
  assert.equal(t.rings[1].sub, "+1h 25m extra");
});

test("behind: said in words and a catch-up plan; amber in a ring is idle", () => {
  const t = targets(wk([380, 350, 410, 190], 3), { state: "running", nowMin: 15 * 60 + 10 });
  assert.equal(t.rings[1].sub, "17h 50m to go");
  assert.deepEqual(t.rings[1].arcs.map((a) => a.color), [COLORS.active]);
  assert.equal(t.coach.text, "A slow start to the week: 5h under. 17h 50m left over 2 days, about 8h 55m a day. Doable.");
});

test("part-time: days off are marked, not judged", () => {
  const t = targets(wk([0, 150], 1, { off: [0, 3], dayTarget: 240 }), { state: "running", nowMin: 13 * 60 + 30 });
  assert.deepEqual(t.rings.map((r) => r.value + " " + r.of), ["2h 30m / 4h", "2h 30m / 12h"]);
  assert.deepEqual(t.week.map((d) => d.value), ["Off", "2:30", "4h", "Off", "4h"]);
});

test("paused and ended lines", () => {
  assert.equal(targets(wk([492, 465, 262], 2), { state: "paused", nowMin: 0 }).coach.text, "Breaks are fine. 3h 38m left for today when you're back.");
  assert.equal(targets(wk([492, 465, 501], 2), { state: "ended", nowMin: 0 }).endLine, "+21m over your 8h goal");
});

test("the portal's week, with today's live minutes", () => {
  const week = { days: [
    { label: "Mon", minutes: 300, goal: 360, today: false, future: false, off: false },
    { label: "Tue", minutes: 10, goal: 360, today: true, future: false, off: false },
    { label: "Wed", minutes: 0, goal: 0, today: false, future: true, off: true },
  ] };
  assert.deepEqual(daysFromWeek(week, { min: 95 }).map((d) => [d.min, d.tgt]), [[300, 360], [95, 360], [0, 0]]);
  assert.equal(daysFromWeek(null, { min: 1 }), null);
});

test("weekend: the Today ring shows the time with no goal; the week stays Mon–Fri", () => {
  const t = targets(wk([480, 480, 480, 480, 480], 5), { state: "running", nowMin: 11 * 60, weekendDay: { min: 95, idle: 10, manual: 0 } });
  assert.deepEqual([t.rings[0].value, t.rings[0].of, t.rings[0].pct, t.rings[0].sub], ["1h 35m", "", "–", "Weekend"]);
  assert.equal(t.rings[1].value, "40h");
  assert.match(t.coach.text, /^Weekend\. Time you track today is saved \(1h 35m so far\)/);
  assert.equal(t.week.length, 5);
});

test("no goal (not required to track): hours only, no coaching line", () => {
  const days = wk([300, 200, 50], 2).map((d) => ({ ...d, tgt: 0 }));
  const t = targets(days, { state: "running", nowMin: 15 * 60, noGoal: true });
  assert.deepEqual(t.rings.map((r) => [r.value, r.of, r.pct, r.sub]), [["50m", "", "–", "No goal"], ["9h 10m", "", "–", "No goal"]]);
  assert.equal(t.coach, null);
  assert.deepEqual(t.week.map((d) => d.value), ["5:00", "3:20", "0:50", "—", "—"]);
  assert.equal(t.endLine, "");
});

// ─── Active, idle and manual ────────────────────────────────────────────────

test("the three always add up to the total, also when the portal rounded them apart", () => {
  for (const d of [{ min: 280, idle: 35, manual: 30 }, { min: 100, idle: 40, manual: 61 }, { min: 5 }, { min: 0 }, { min: 30, idle: 30, manual: 1 }]) {
    const parts = split(d);
    assert.equal(parts.reduce((n, p) => n + p.min, 0), d.min);
    assert.ok(parts.every((p) => p.min >= 0));
  }
});

const mixed = (over = {}) => {
  const days = wk([480, 455, 280], 2);
  Object.assign(days[0], { idle: 50 });
  Object.assign(days[1], { idle: 45, manual: 30 });
  Object.assign(days[2], { idle: 35, manual: 30, ...over });
  return days;
};

test("a ring: green, amber and blue after each other, and the numbers for the hover", () => {
  const [today, week] = targets(mixed(), { state: "running", nowMin: 15 * 60 }).rings;
  assert.deepEqual(today.arcs.map((a) => a.color), [COLORS.active, COLORS.idle, COLORS.manual]);
  assert.equal(filled(today), 58); // 4h 40m of 8h
  const len = today.arcs.map((a) => parseFloat(a.dash));
  assert.ok(Math.abs(-today.arcs[2].offset - len[0] - len[1]) < 0.2, "each begins where the last one ends");
  assert.equal(today.tip, "4h 40m of 8h · 58%");
  assert.deepEqual(today.parts.map((p) => [p.name, hm(p.min)]), [["Active", "3h 35m"], ["Idle", "35m"], ["Manual", "30m"]]);
  assert.deepEqual(week.parts.map((p) => hm(p.min)), ["17h 5m", "2h 10m", "1h"]);
  assert.equal(today.aria, "Today: 4h 40m of 8h · 58%. 3h 20m to go. active 3h 35m 77%, idle 35m 12%, manual 30m 11%");
});

test("a weekday: coloured by share, never taller than the bar", () => {
  const t = targets(mixed({ min: 880, idle: 95, manual: 150 }), { state: "running", nowMin: 23 * 60 });
  const height = (d) => Math.round(d.fills.reduce((n, f) => n + parseFloat(f.height), 0));
  assert.deepEqual(t.week.map(height), [100, 95, 100, 0, 0]);
  assert.equal(t.week[1].tip, "7h 35m of 8h · 94%");
  assert.equal(t.week[4].tip, "Goal 8h");
  assert.deepEqual(t.week[4].parts, []);
  assert.equal(filled(t.rings[0]), 100);
  assert.equal(t.rings[0].sub, "+6h 40m extra");
});

test("time on a day off is shown, without a goal", () => {
  const t = targets(wk([480, 480, 137], 2, { off: [2] }), { state: "running", nowMin: 12 * 60 });
  assert.deepEqual([t.rings[0].pct, t.rings[0].sub, filled(t.rings[0])], ["–", "Day off", 100]);
  assert.equal(t.week[2].value, "2:17");
  assert.equal(t.week[2].tip, "2h 17m");
  assert.equal(t.week[2].fills.length, 1);
});

test("the hover's percentages: over the goal, no goal, day off, still to come, nothing tracked", () => {
  const t = targets(wk([520, 0, 137, 0, 0], 2, { off: [2, 3] }), { state: "running", nowMin: 12 * 60 });
  assert.deepEqual(t.week.map((d) => d.tip), ["8h 40m of 8h · 108%", "0m of 8h · 0%", "2h 17m", "Day off", "Goal 8h"]);
  assert.deepEqual(t.week.map((d) => d.parts.length), [3, 0, 3, 0, 0]);
  assert.equal(t.rings[0].tip, "2h 17m");
  const none = targets(wk([0], 0), { state: "notStarted", nowMin: 9 * 60 }).rings[0];
  assert.deepEqual([none.tip, none.parts], ["0m of 8h · 0%", []]);
  assert.equal(none.aria, "Today: 0m of 8h · 0%. 8h to go");
});

test("the shares always add up to 100%, and a tiny one isn't 0%", () => {
  const of = (min, idle, manual) => shares(split({ min, idle, manual })).map((p) => p.share);
  assert.deepEqual(of(520, 70, 20), ["83%", "13%", "4%"]);
  assert.deepEqual(of(300, 100, 100), ["34%", "33%", "33%"]);
  assert.deepEqual(of(480, 0, 1), ["100%", "0%", "<1%"]);
  assert.deepEqual(of(60, 0, 0), ["100%", "0%", "0%"]);
  assert.deepEqual(of(0, 0, 0), []);
  for (let min = 1; min < 600; min += 7) {
    const sum = of(min, min / 3, min / 5).reduce((n, x) => n + (x === "<1%" ? 0 : parseInt(x)), 0);
    assert.equal(sum, 100);
  }
});

test("nothing yet: empty rings and bars", () => {
  const t = targets(wk([0], 0), { state: "notStarted", nowMin: 9 * 60 });
  assert.deepEqual(t.rings.map((r) => r.arcs), [[], []]);
  assert.deepEqual(t.week.flatMap((d) => d.fills), []);
});

test("the portal's idle and manual reach the strip; an answer without them is all active", () => {
  const d = (label, more) => ({ label, minutes: 100, goal: 480, today: false, future: false, off: false, ...more });
  const days = daysFromWeek({ days: [d("Mon", { idle: 20, manual: 10 }), d("Tue"), d("Wed", { today: true })] }, { min: 60, idle: 5, manual: 7 });
  assert.deepEqual(days.map((x) => split(x).map((p) => p.min)), [[70, 20, 10], [100, 0, 0], [48, 5, 7]]);
});
