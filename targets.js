// The Today and This week rings, the coaching line and the Mon–Fri strip
// (design "Portal and tracker", Tracker.dc.html). A port of the design's own
// rules. Pure: no DOM, no Electron, so it runs in tests.
//
// Hours = active + manual time. A day is
//   { label: "Mon", min, tgt, today, future, off }
// with minutes worked and that day's goal (0 = no goal: day off, holiday,
// leave), from the portal's /api/tracker/week plus the live time today.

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

function ring(label, worked, target, opts) {
  const p = target ? worked / target : 0;
  const met = target > 0 && worked >= target;
  const main = Math.min(1, p);
  const extra = p > 1 ? Math.min(1, p - 1) : 0;
  const r = {
    label,
    value: hm(worked),
    of: target ? `/ ${hm(target)}` : "",
    pct: target ? String(Math.floor(p * 100)) : "–",
    met,
    dash: `${(main * C).toFixed(1)} ${C.toFixed(1)}`,
    hasExtra: extra > 0.004,
    extraDash: `${(extra * C).toFixed(1)} ${C.toFixed(1)}`,
    color: main <= 0 ? "transparent" : opts.behind ? "#f59e0b" : "#00a56a",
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
  r.aria = `${label}: ${hm(worked)}${target ? ` of ${hm(target)}. ${r.sub}` : ""}`;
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
//   weekendMin: minutes tracked today when today is Saturday or Sunday (the
//     strip and the week stay Monday to Friday, like Weekly Hours)
//   noGoal: not required to track (admins, no weekly hours): hours only
export function targets(days, { state, nowMin, weekendMin = null, noGoal = false }) {
  const weekend = weekendMin !== null;
  const today = weekend ? { min: weekendMin, tgt: 0, label: "" } : days.find((d) => d.today) || { min: 0, tgt: 0, label: "" };
  const weekWorked = days.reduce((s, d) => s + d.min, 0);
  const weekTarget = days.reduce((s, d) => s + d.tgt, 0);
  // Where you'd be if every earlier day hit its goal.
  const byNow = days.reduce((s, d) => s + (!d.today && !d.future ? d.tgt : 0), 0);
  const lastDay = days.filter((d) => d.tgt > 0).slice(-1)[0];
  const isLastDay = Boolean(lastDay && lastDay.today);
  const daysLeft = days.filter((d) => (d.today || d.future) && d.tgt > 0).length;

  const behind = !isLastDay && byNow > 0 && weekWorked - today.min < byNow - 60 && weekWorked < weekTarget;
  const behindBy = byNow - (weekWorked - today.min);
  const todayRing = ring("Today", today.min, today.tgt, { offText: noGoal ? "No goal" : weekend ? "Weekend" : "Day off" });
  const weekRing = ring("This week", weekWorked, weekTarget, { tick: byNow + (state === "ended" ? today.tgt : 0), behind, offText: "No goal" });

  // One sentence for this moment.
  const todayLeft = Math.max(0, today.tgt - today.min);
  const weekLeft = Math.max(0, weekTarget - weekWorked);
  let c;
  if (weekend) c = ["cup", "calm", `Weekend. Time you track today is saved${weekendMin ? ` (${hm(weekendMin)} so far)` : ""}; your week goal counts Monday to Friday.`];
  else if (state === "paused") c = ["clock", "calm", `Breaks are fine. ${todayLeft ? `${hm(todayLeft)} left for today when you're back.` : "Today's goal is already done."}`];
  else if (weekWorked >= weekTarget && weekTarget) c = ["spark", "push", `Week complete, ${hm(weekWorked - weekTarget)} over your ${hm(weekTarget)}. Anything more is a bonus: log it, then enjoy the weekend.`];
  else if (isLastDay && today.min >= today.tgt && weekLeft > 0) c = ["flag", "push", `Today's goal is done. Just ${hm(weekLeft)} more and you close the week at ${hm(weekTarget)}. You're at ${Math.floor((weekWorked / weekTarget) * 100)}%.`];
  else if (today.tgt && today.min >= today.tgt) c = ["spark", "good", `Today's goal is met, ${hm(today.min - today.tgt)} extra so far. Extra today means a lighter ${isLastDay ? "weekend" : "Friday"}.`];
  else if (!today.tgt) c = ["cup", "calm", "Day off. Your week goal counts only your working days."];
  else if (behind) c = ["trend", "amber", `A slow start to the week: ${hm(behindBy)} under. ${hm(weekLeft)} left over ${daysLeft} days, about ${hm(weekLeft / daysLeft)} a day. Doable.`];
  else if (state === "notStarted") c = ["flag", "calm", `Pick a ticket and start. Today's goal is ${hm(today.tgt)}; ${hm(weekWorked)} done this week so far.`];
  else c = ["trend", "good", `On pace for the week. ${hm(todayLeft)} to go today, so around ${t12(Math.round((nowMin + todayLeft) / 5) * 5)} if you keep going.`];
  const tone = TONE[c[1]];

  const week = days.map((d) => {
    const p = d.tgt ? d.min / d.tgt : 0;
    const color = d.today ? "#00a56a" : p >= 1 ? "#00a56a" : p >= 0.9 ? "#22c55e" : d.min ? "#f59e0b" : "#3f3f46";
    return {
      label: d.label,
      value: d.off ? "Off" : d.future ? (noGoal ? "—" : hm(d.tgt)) : d.min ? hmShort(d.min) : "—",
      fill: `${d.off || d.future ? 0 : Math.min(1, p) * 100}%`,
      extra: `${p > 1 ? Math.min(0.3, p - 1) * 100 : 0}%`,
      color,
      track: d.off ? "transparent" : "#27272a",
      bg: d.today ? "rgba(0,165,106,0.08)" : "transparent",
      border: d.today ? "rgba(0,165,106,0.45)" : "rgba(255,255,255,0.05)",
      labelColor: d.today ? "#f4f4f5" : "#a1a1aa",
      valueColor: d.future || d.off ? "#71717a" : "#d4d4d8",
      title: `${d.label}: ${d.off ? "regular day off" : d.future ? `goal ${hm(d.tgt)}` : `${hm(d.min)} of ${hm(d.tgt)}`}`,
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
// minutes replaced by the live number on this computer.
export function daysFromWeek(week, todayLiveMin) {
  if (!week?.days?.length) return null;
  return week.days.map((d) => ({
    label: d.label,
    min: d.today ? Math.max(todayLiveMin, 0) : d.future ? 0 : d.minutes,
    tgt: d.goal,
    today: d.today,
    future: d.future,
    off: d.off,
  }));
}
