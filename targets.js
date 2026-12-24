// The Today and This week rings, the coaching line and the Mon–Fri strip
// (design "Portal and tracker", Tracker.dc.html). A port of the design's own
// rules. Pure: no DOM, no Electron, so it runs in tests.
//
// Hours = active + idle + manual time. A day is
//   { label: "Mon", min, idle, manual, tgt, today, future, off }
// with minutes worked (min, all three together) and that day's goal (0 = no
// goal: day off, holiday, leave), from the portal's /api/tracker/week plus the
// live time today.

export const hm = (m) => {
  m = Math.max(0, Math.round(m));
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return h ? `${h}h${mm ? ` ${mm}m` : ""}` : `${mm}m`;
};
export const hmShort = (m) => {
  m = Math.max(0, Math.round(m));
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}:${mm < 10 ? "0" : ""}${mm}`;
};
// The session timer: "2:02:15".
export const clock = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  return `${h}:${m < 10 ? "0" : ""}${m}:${x < 10 ? "0" : ""}${x}`;
};
// Minutes after midnight -> "2:40 PM".
export const t12 = (m) => {
  m = Math.round(m);
  const h = Math.floor(m / 60) % 24;
  const mm = m % 60;
  return `${h % 12 || 12}:${mm < 10 ? "0" : ""}${mm} ${h >= 12 ? "PM" : "AM"}`;
};

const C = 2 * Math.PI * 48; // ring circumference (r = 48 in a 120 box)

// Green, amber and blue mean the same as in the portal.
export const COLORS = { active: "#00a56a", idle: "#c98500", manual: "#3b82f6" };

// The three parts of some worked minutes. Each number is rounded on its own
// before it gets here, so active is what's left: they always add up to min.
export function split({ min = 0, idle = 0, manual = 0 }) {
  const m = Math.min(min, manual || 0);
  const i = Math.min(min - m, idle || 0);
  return [
    { name: "Active", min: min - m - i, color: COLORS.active },
    { name: "Idle", min: i, color: COLORS.idle },
    { name: "Manual", min: m, color: COLORS.manual },
  ];
}
// Each part's share of the time worked, always 100% together: the parts that
// lost most by rounding down get what's left.
export function shares(parts) {
  const total = parts.reduce((n, p) => n + p.min, 0);
  if (!total) return [];
  const exact = parts.map((p) => (p.min / total) * 100);
  const whole = exact.map(Math.floor);
  const left = 100 - whole.reduce((n, x) => n + x, 0);
  exact
    .map((x, n) => [x - whole[n], n])
    .sort((a, b) => b[0] - a[0])
    .slice(0, left)
    .forEach(([, n]) => whole[n]++);
  return parts.map((p, n) => ({ ...p, share: p.min && !whole[n] ? "<1%" : `${whole[n]}%` }));
}
// "6h 20m of 8h · 79%"; only the hours without a goal.
const ofGoal = (min, goal) => `${hm(min)}${goal ? ` of ${hm(goal)} · ${Math.floor((min / goal) * 100)}%` : ""}`;
const spoken = (parts) => parts.map((p) => `${p.name.toLowerCase()} ${hm(p.min)} ${p.share}`).join(", ");

function ring(label, time, target, opts) {
  const worked = time.min;
  const parts = shares(split(time));
  const p = target ? worked / target : 0;
  const met = target > 0 && worked >= target;
  // Over the goal (or without one) the ring is full, shared by the three.
  const full = target ? Math.min(1, p) : 1;
  let at = 0;
  const arcs = parts
    .filter((x) => x.min > 0)
    .map((x) => {
      const len = (x.min / worked) * full * C;
      const arc = { color: x.color, dash: `${len.toFixed(1)} ${C.toFixed(1)}`, offset: (-at).toFixed(1) };
      at += len;
      return arc;
    });
  const r = {
    label,
    value: hm(worked),
    of: target ? `/ ${hm(target)}` : "",
    pct: target ? String(Math.floor(p * 100)) : "–",
    met,
    arcs,
    parts,
    tip: ofGoal(worked, target),
    cardBorder: met ? "rgba(52,211,153,0.35)" : "rgba(255,255,255,0.06)",
    hasTick: Boolean(opts.tick) && !met && opts.tick < target,
    tickDeg: opts.tick ? ((opts.tick / target) * 360).toFixed(1) : "0",
  };
  if (!target) {
    r.sub = opts.offText || "Day off";
    r.subColor = "#a1a1aa";
  } else if (met) {
    r.sub = worked - target >= 1 ? `+${hm(worked - target)} extra` : "Goal met";
    r.subColor = "#6ee7b7";
  } else {
    r.sub = `${hm(target - worked)} to go`;
    r.subColor = opts.behind ? "#fbbf24" : "#d4d4d8";
  }
  r.aria = [`${label}: ${r.tip}`, target ? r.sub : "", spoken(parts)].filter(Boolean).join(". ");
  return r;
}

export const COACH_ICON = {
  spark: "M10 2.5l1.8 4.7 4.7 1.8-4.7 1.8L10 15.5l-1.8-4.7L3.5 9l4.7-1.8z",
  flag: "M5 17V3.5M5 4h9l-2 3.5L14 11H5",
  trend: "M3 14l5-5 3 3 6-6M12 6h5v5",
  clock: "M10 5v5l3 2M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z",
  cup: "M4 7h10v5a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4zM14 8h1.5a2 2 0 0 1 0 4H14M7 2.5v2M10 2.5v2",
};
const TONE = {
  good: ["#6ee7b7", "rgba(16,185,129,0.08)", "rgba(16,185,129,0.25)"],
  push: ["#a7f3d0", "rgba(16,185,129,0.12)", "rgba(52,211,153,0.45)"],
  calm: ["#a1a1aa", "#141416", "rgba(255,255,255,0.06)"],
  amber: ["#fbbf24", "rgba(245,158,11,0.08)", "rgba(245,158,11,0.28)"],
};

// Everything the Targets section shows.
//   days: Mon–Fri as above (today's min already includes the live time)
//   state: "running" | "paused" | "notStarted" | "ended"
//   nowMin: minutes after midnight now (for "around 6:40 PM")
//   weekendDay: today's { min, idle, manual } when today is Saturday or Sunday
//     (the strip and the week stay Monday to Friday, like Weekly Hours)
//   noGoal: not required to track (admins, no weekly hours): hours only
export function targets(days, { state, nowMin, weekendDay = null, noGoal = false }) {
  const weekend = weekendDay !== null;
  const today = weekend ? { ...weekendDay, tgt: 0, label: "" } : days.find((d) => d.today) || { min: 0, tgt: 0, label: "" };
  const total = (k) => days.reduce((s, d) => s + (d[k] || 0), 0);
  const weekWorked = total("min");
  const weekTarget = days.reduce((s, d) => s + d.tgt, 0);
  // Where you'd be if every earlier day hit its goal.
  const byNow = days.reduce((s, d) => s + (!d.today && !d.future ? d.tgt : 0), 0);
  const lastDay = days.filter((d) => d.tgt > 0).slice(-1)[0];
  const isLastDay = Boolean(lastDay && lastDay.today);
  const daysLeft = days.filter((d) => (d.today || d.future) && d.tgt > 0).length;

  const behind = !isLastDay && byNow > 0 && weekWorked - today.min < byNow - 60 && weekWorked < weekTarget;
  const behindBy = byNow - (weekWorked - today.min);
  const todayRing = ring("Today", today, today.tgt, { offText: noGoal ? "No goal" : weekend ? "Weekend" : "Day off" });
  const weekRing = ring("This week", { min: weekWorked, idle: total("idle"), manual: total("manual") }, weekTarget, { tick: byNow + (state === "ended" ? today.tgt : 0), behind, offText: "No goal" });

  // One sentence for this moment.
  const todayLeft = Math.max(0, today.tgt - today.min);
  const weekLeft = Math.max(0, weekTarget - weekWorked);
  let c;
  if (weekend) c = ["cup", "calm", `Weekend. Time you track today is saved${today.min ? ` (${hm(today.min)} so far)` : ""}; your week goal counts Monday to Friday.`];
  else if (state === "paused") c = ["clock", "calm", `Breaks are fine. ${todayLeft ? `${hm(todayLeft)} left for today when you're back.` : "Today's goal is already done."}`];
  else if (weekWorked >= weekTarget && weekTarget) c = ["spark", "push", `Week complete, ${hm(weekWorked - weekTarget)} over your ${hm(weekTarget)}. Anything more is a bonus: log it, then enjoy the weekend.`];
  else if (isLastDay && today.min >= today.tgt && weekLeft > 0) c = ["flag", "push", `Today's goal is done. Just ${hm(weekLeft)} more and you close the week at ${hm(weekTarget)}. You're at ${Math.floor((weekWorked / weekTarget) * 100)}%.`];
  else if (today.tgt && today.min >= today.tgt) c = ["spark", "good", `Today's goal is met, ${hm(today.min - today.tgt)} extra so far. Extra today means a lighter ${isLastDay ? "weekend" : "Friday"}.`];
  else if (!today.tgt) c = ["cup", "calm", "Day off. Your week goal counts only your working days."];
  else if (behind) c = ["trend", "amber", `A slow start to the week: ${hm(behindBy)} under. ${hm(weekLeft)} left over ${daysLeft} days, about ${hm(weekLeft / daysLeft)} a day. Doable.`];
  else if (state === "notStarted") c = ["flag", "calm", `Pick a ticket and start. Today's goal is ${hm(today.tgt)}; ${hm(weekWorked)} done this week so far.`];
  else c = ["trend", "good", `On pace for the week. ${hm(todayLeft)} to go today, so around ${t12(Math.round((nowMin + todayLeft) / 5) * 5)} if you keep going.`];
  const tone = TONE[c[1]];

  // A day without a goal (off, holiday, leave) is drawn against a usual one.
  const usual = Math.max(...days.map((d) => d.tgt), 0) || 480;
  const week = days.map((d) => {
    const parts = shares(split(d));
    const base = Math.max(d.tgt || usual, d.min);
    const worked = !d.future && d.min > 0;
    const quiet = d.future || (d.off && !worked);
    const what = quiet
      ? d.off
        ? "Day off"
        : d.tgt
          ? `Goal ${hm(d.tgt)}`
          : "No goal"
      : ofGoal(d.min, d.tgt);
    return {
      label: d.label,
      value: worked ? hmShort(d.min) : d.off ? "Off" : d.future ? (noGoal ? "—" : hm(d.tgt)) : "—",
      fills: worked ? parts.filter((p) => p.min > 0).map((p) => ({ color: p.color, height: `${((p.min / base) * 100).toFixed(1)}%` })) : [],
      parts: worked ? parts : [],
      tip: what,
      aria: `${d.label}: ${what}${worked ? `. ${spoken(parts)}` : ""}`,
      track: quiet && d.off ? "transparent" : "#27272a",
      bg: d.today ? "rgba(0,165,106,0.08)" : "transparent",
      border: d.today ? "rgba(0,165,106,0.45)" : "rgba(255,255,255,0.05)",
      labelColor: d.today ? "#f4f4f5" : "#a1a1aa",
      valueColor: quiet ? "#71717a" : "#d4d4d8",
    };
  });

  const endLine = noGoal
    ? ""
    : weekend
      ? "Weekend"
      : today.tgt
    ? today.min >= today.tgt
      ? today.min - today.tgt
        ? `+${hm(today.min - today.tgt)} over your ${hm(today.tgt)} goal`
        : `Right on your ${hm(today.tgt)} goal`
      : `${hm(today.tgt - today.min)} short of your ${hm(today.tgt)} goal`
    : "Day off";

  return {
    rings: [todayRing, weekRing],
    todayRing,
    coach: noGoal ? null : { icon: COACH_ICON[c[0]], text: c[2], color: tone[0], bg: tone[1], border: tone[2] },
    week,
    endLine,
  };
}

// The portal's week (GET /api/tracker/week) as the strip's days, with today's
// numbers ({ min, idle, manual }) replaced by the live ones on this computer.
export function daysFromWeek(week, live) {
  if (!week?.days?.length) return null;
  return week.days.map((d) => ({
    label: d.label,
    ...(d.today
      ? { min: Math.max(live.min, 0), idle: live.idle || 0, manual: live.manual || 0 }
      : d.future
        ? { min: 0, idle: 0, manual: 0 }
        : { min: d.minutes, idle: d.idle || 0, manual: d.manual || 0 }),
    tgt: d.goal,
    today: d.today,
    future: d.future,
    off: d.off,
  }));
}
