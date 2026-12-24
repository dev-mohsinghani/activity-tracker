// A portal for the tests: takes events like POST /api/tracker/events and keeps
// the days. With PORTAL_RULES set to the portal's utils/personDay.ts, the
// portal's own rules are used instead of the short version here:
//   PORTAL_RULES=../items-vuejs/utils/personDay.ts npm test
const H = 3600e3;
const real = process.env.PORTAL_RULES
  ? await import(new URL(process.env.PORTAL_RULES, `file://${process.cwd()}/`).href)
  : null;

const dayOf = (ms) => new Date(ms + 5 * H).toISOString().slice(0, 10);
const startOf = (day) => Date.parse(`${day}T00:00:00Z`) - 5 * H;

export function createPortal() {
  const events = [];
  const refused = [];
  const ids = new Set();
  const records = new Map(); // the real rules' day records
  const manual = new Map();
  let manualAllowed = true;
  let manualDays = 7;

  // The short version: the newest of each block, and what's still open.
  const blocks = () => {
    const done = new Map();
    let open = null;
    for (const e of events) {
      if (e.type === "block.started") open = { ...e.block, seen: e.at };
      if (e.type === "alive") open = e.open ? { ...e.open, seen: e.at } : null;
      if (e.type === "block.closed") {
        done.set(e.block.id, { ...done.get(e.block.id), ...e.block });
        if (open?.id === e.block.id) open = null;
      }
      if (e.type === "screenshot.added" && open) open.seen = Math.max(open.seen, e.shot.at);
    }
    return { done: [...done.values()], open };
  };
  const shortDay = (day) => {
    const { done, open } = blocks();
    const [from, to] = [startOf(day), startOf(day) + 24 * H];
    const all = [...done, ...(open && open.seen > open.s ? [{ ...open, e: open.seen }] : [])]
      .map((b) => ({ ...b, s: Math.max(b.s, from), e: Math.min(b.e, to) }))
      .filter((b) => b.e > b.s);
    const entries = [...manual.values()].filter((m) => dayOf(m.s) === day);
    const sum = (k) => all.filter((b) => b.k === k).reduce((n, b) => n + b.e - b.s - entries.reduce((c, m) => c + Math.max(0, Math.min(b.e, m.e) - Math.max(b.s, m.s)), 0), 0);
    return { active: sum("a"), idle: sum("i"), manual: entries.reduce((n, m) => n + m.e - m.s, 0), manualEntries: entries };
  };
  const realDay = (day) => {
    const rec = records.get(day);
    if (!rec) return { active: 0, idle: 0, manual: 0, manualEntries: [] };
    const t = real.computeTotals(rec);
    return { active: t.a, idle: t.i, manual: t.m, manualEntries: Object.entries(rec.manual).filter(([, m]) => !m.del).map(([id, m]) => ({ id, ...m })) };
  };

  const portal = {
    events,
    refused,
    records,
    day: (day) => (real ? realDay(day) : shortDay(day)),
    blocks: () => (real ? [...records.values()].flatMap((r) => Object.values(r.blocks)).sort((a, b) => a.s - b.s) : blocks().done.sort((a, b) => a.s - b.s)),
    allowManual: (on) => (manualAllowed = on),
    allowPastWeeks: (on) => (manualDays = on ? 21 : 7),
    // Like GET /api/tracker/day.
    dayAnswer(day, nowMs) {
      if (!day) {
        const today = dayOf(nowMs);
        return { today, days: Array.from({ length: 21 }, (_, n) => dayOf(nowMs - n * 24 * H)).map((date) => {
          const d = portal.day(date);
          return { date, ms: d.active + d.idle + d.manual, manual: d.manual };
        }) };
      }
      const entries = portal.day(day).manualEntries;
      const tracked = portal.blocks().filter((b) => dayOf(b.s) === day).map((b) => ({ s: b.s, e: b.e }));
      return { date: day, entries, tracked };
    },
    take(batch, nowMs) {
      const answer = { now: nowMs, accepted: [], duplicates: [], refused: [], days: {} };
      const touched = new Set();
      for (const raw of structuredClone(batch)) {
        const refuse = (reason) => {
          answer.refused.push({ id: raw.id, reason });
          refused.push({ ...raw, reason });
        };
        if (ids.has(raw.id)) {
          answer.duplicates.push(raw.id);
          continue;
        }
        if (real) {
          const parsed = real.parseDayEvent(raw);
          if (parsed.error) { refuse(parsed.error); continue; }
          const late = real.checkTimes(parsed.event, nowMs);
          if (late) { refuse(late); continue; }
          const { results, days } = real.applyEvents([parsed.event], (d) => records.get(d) ?? real.emptyDay("u1", d), { nowMs, manualAllowed, manualDays });
          if (!results[0].ok) { refuse(results[0].reason); continue; }
          for (const [d, rec] of days) {
            records.set(d, rec);
            touched.add(d);
          }
        } else {
          const ends = [raw.at, raw.block?.e, raw.shot?.at, raw.entry?.e].filter(Number.isFinite);
          if (Math.max(...ends) > nowMs + 120e3) { refuse("future"); continue; }
          if (raw.at < nowMs - 14 * 24 * H) { refuse("too_old"); continue; }
          if (raw.type === "block.closed" && (raw.block.e <= raw.block.s || raw.block.e - raw.block.s > 24 * H)) { refuse("invalid"); continue; }
          if (raw.type === "block.closed" && blocks().done.some((b) => b.id !== raw.block.id && Math.min(b.e, raw.block.e) - Math.max(b.s, raw.block.s) > 1000)) { refuse("overlap"); continue; }
          if (raw.type === "manual.added") {
            if (!manualAllowed) { refuse("manual_off"); continue; }
            if (startOf(dayOf(raw.entry.s)) < startOf(dayOf(raw.at)) - (manualDays - 1) * 24 * H) { refuse("manual_past"); continue; }
            manual.set(raw.entry.id, raw.entry);
          }
          if (raw.type === "manual.removed") manual.delete(raw.entry.id);
          for (const ms of [...ends, raw.entry?.s].filter(Number.isFinite)) touched.add(dayOf(ms));
        }
        ids.add(raw.id);
        events.push(raw);
        answer.accepted.push(raw.id);
      }
      for (const d of touched) answer.days[d] = portal.day(d);
      return answer;
    },
  };
  return portal;
}
