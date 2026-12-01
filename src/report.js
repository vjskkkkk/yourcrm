/**
 * Daily Business Review — the data layer.
 * ======================================
 * Pure functions over the records the CRM already holds (leads, their execution
 * schedules, the shared to-do list, projects, members). No I/O, no Worker
 * bindings, no Date.now() inside the maths — `now` is always passed in, so a
 * report can be rebuilt for any moment and the tests are deterministic.
 *
 * Deliberately NOT here: the narrative commentary that a human writes in the
 * Word version of the DBR (who said what on a call, per-project prose,
 * attendance). The app holds no such data and inventing it would make the
 * report a liability. Every number below traces to a record.
 *
 * The one soft spot is section 7. The paper DBR buckets future prospects by
 * expected close date ("within 30 days"), which the CRM does not store. We
 * bucket by pipeline stage instead and label it as such, rather than guessing a
 * date and presenting it as forecast.
 */

/* ---------- stage model ----------
   Mirrors STAGES in public/index.html. Kept as its own copy because the board
   is a single-file app with inline script and nothing to import from. If a
   stage is ever added there, add it here too — assertStagesMatch() in the tests
   fails loudly when the two drift. */
export const STAGES = [
  { n: 1, name: "Incoming Lead", group: "Intake" },
  { n: 2, name: "Shared with Team", group: "Intake" },
  { n: 3, name: "Design Preparation", group: "Design & Quote" },
  { n: 4, name: "Quote Preparation", group: "Design & Quote" },
  { n: 5, name: "Quote Shared + Filed", group: "Design & Quote" },
  { n: 6, name: "Quote with Client", group: "Client" },
  { n: 7, name: "Negotiation", group: "Client" },
  { n: 8, name: "Final Revision", group: "Client" },
  { n: 9, name: "Closed", group: "Closed" },
];
export const FINAL_STAGE = 9;
export const QUOTE_STAGE = 6;
const SLA_DAYS = { simple: { amber: 2, yellow: 3, orange: 4, red: 5 }, complex: { amber: 3, yellow: 5, orange: 6, red: 8 } };
const COMPLEXITY_THRESHOLD = { "Sports Infra": 2500000, Terralux: 2500000 };

export const stageName = (n) => (STAGES.find((s) => s.n === Number(n)) || {}).name || `Stage ${n}`;
const isArchived = (l) => !!(l && l.archived);
const isOpen = (l) => l.stage < FINAL_STAGE || (l.stage === FINAL_STAGE && !l.outcome);
const isComplex = (l) => (Number(l.value) || 0) > (COMPLEXITY_THRESHOLD[l.product] ?? Infinity);
const num = (v) => (Number(v) || 0);

export function slaLevel(l, now) {
  const end = l.quotedAt ? new Date(l.quotedAt).getTime() : now.getTime();
  const days = (end - new Date(l.createdAt).getTime()) / 86400000;
  const t = isComplex(l) ? SLA_DAYS.complex : SLA_DAYS.simple;
  if (days >= t.red) return "red";
  if (days >= t.orange) return "orange";
  if (days >= t.yellow) return "yellow";
  if (days >= t.amber) return "amber";
  return "green";
}
export const SLA_WORD = { green: "on time", amber: "watch", yellow: "slipping", orange: "late", red: "overdue", neutral: "not tracked" };

/* ---------- India Standard Time ----------
   IST is a fixed +05:30 with no daylight saving, so a plain offset is exact and
   avoids dragging Intl timezone data into a Worker. Every "today" in the report
   is an IST day, because that is the day the team worked. */
export const IST_OFFSET_MS = 330 * 60 * 1000;
export function istParts(d) {
  const t = new Date(d.getTime() + IST_OFFSET_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), hh: t.getUTCHours(), mm: t.getUTCMinutes() };
}
const pad = (n) => String(n).padStart(2, "0");
/** "YYYY-MM-DD" for the IST calendar day containing `d`. Sortable and comparable
 *  to the "YYYY-MM-DD" strings that <input type="date"> produces. */
export function istDayKey(d) {
  const p = istParts(d instanceof Date ? d : new Date(d));
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
export function istDayKeyOffset(d, days) {
  const base = new Date(`${istDayKey(d)}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "23 Sep 2026" — the format the paper DBR uses. */
export function fmtDayKey(key) {
  if (!key) return "—";
  const [y, m, d] = key.split("-");
  return `${d} ${MONTHS[Number(m) - 1] || "?"} ${y}`;
}
const isValidDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/* ---------- money ----------
   Matches fmtINR on the board so the PDF and the screen never disagree. */
export function fmtINR(v) {
  v = Number(v);
  if (!v || isNaN(v)) return "—";
  if (v >= 1e7) return "Rs " + (v / 1e7).toFixed(v % 1e7 ? 2 : 0).replace(/\.00$/, "") + " Cr";
  if (v >= 1e5) return "Rs " + (v / 1e5).toFixed(v % 1e5 ? 1 : 0).replace(/\.0$/, "") + " L";
  return "Rs " + v.toLocaleString("en-IN");
}
/** Full rupees with Indian digit grouping, for the prospects table where the
 *  paper report shows exact figures rather than Cr/L shorthand. */
export function fmtINRFull(v) {
  v = Number(v);
  if (!v || isNaN(v)) return "—";
  return Math.round(v).toLocaleString("en-IN");
}

/* ---------- execution schedules (the Gantt data) ---------- */
/** Flattens one lead's schedule into leaf items. A task with subtasks is a
 *  container: its subtasks are the real work, matching how the board computes
 *  progress (schedLeaves), so the two never report different completion. */
export function scheduleLeaves(lead) {
  const out = [];
  const tasks = (lead.schedule && Array.isArray(lead.schedule.tasks) && lead.schedule.tasks) || [];
  tasks.forEach((t) => {
    const subs = (t.subtasks || []).filter(Boolean);
    if (subs.length) {
      subs.forEach((s) =>
        out.push({ id: s.id, leadId: lead.id, company: lead.company, text: s.text, parent: t.text, start: s.start, end: s.end, done: !!s.done })
      );
    } else {
      out.push({ id: t.id, leadId: lead.id, company: lead.company, text: t.text, parent: null, start: t.start, end: t.end, done: !!t.done });
    }
  });
  return out;
}
export function scheduleProgress(lead) {
  const ls = scheduleLeaves(lead);
  const d = ls.filter((x) => x.done).length;
  return { done: d, total: ls.length, pct: ls.length ? Math.round((d / ls.length) * 100) : 0 };
}
export function scheduleRange(lead) {
  let min = null, max = null;
  scheduleLeaves(lead).forEach((it) => {
    if (!isValidDay(it.start)) return;
    const end = isValidDay(it.end) && it.end >= it.start ? it.end : it.start;
    if (!min || it.start < min) min = it.start;
    if (!max || end > max) max = end;
  });
  return { start: min, end: max };
}
const hasSchedule = (l) => !!(l.schedule && Array.isArray(l.schedule.tasks) && l.schedule.tasks.length);
/** The single definition of "this schedule still represents real work".
 *  Used by the report's project and task sections AND by the calendar sync, so
 *  a lost deal can never leave orphan tasks in either. */
export const isLiveSchedule = (l) => !!l && !isArchived(l) && hasSchedule(l) && l.outcome !== "lost";
const scheduleComplete = (l) => {
  const ls = scheduleLeaves(l);
  return ls.length > 0 && ls.every((x) => x.done);
};

/* ---------- the report ---------- */
/**
 * @param {object} input
 * @param {Array}  input.leads    /api/leads
 * @param {Array}  input.todos    /api/todos
 * @param {Array}  input.projects /api/projects
 * @param {Array}  input.members  /api/members
 * @param {Date}   input.now      the moment the report is for
 */
/**
 * The board's "Pipeline value" (renderInfoPanel in public/index.html: open, unarchived leads, product filter "all"),
 * and which leads count towards it. The BOQ Maker reads this over /api/integration/pipeline to set its quotes total
 * against the board's, so the two must stay the same rule.
 */
export function pipelineSummary(leads = []) {
  const all = leads.filter(Boolean);
  const open = all.filter((l) => !isArchived(l) && isOpen(l));
  const openIds = new Set(open.map((l) => l.id).filter(Boolean));
  return {
    value: open.reduce((s, l) => s + num(l.value), 0),
    openDeals: open.length,
    open: [...openIds],
    closed: all.filter((l) => l.id && !openIds.has(l.id)).map((l) => l.id),
  };
}

export function buildReport({ leads = [], todos = [], projects = [], members = [], now = new Date() } = {}) {
  const today = istDayKey(now);
  const live = leads.filter((l) => !isArchived(l));
  const open = live.filter(isOpen);
  const onDay = (iso) => !!iso && istDayKey(new Date(iso)) === today;

  /* 1-2. headline numbers — the same figures the dashboard's info panel shows,
     so the evening mail and the screen always agree. */
  const won = live.filter((l) => l.outcome === "won");
  const lost = live.filter((l) => l.outcome === "lost");
  const decided = won.length + lost.length;
  const headline = {
    pipelineValue: open.reduce((s, l) => s + num(l.value), 0),
    openDeals: open.length,
    wonCount: won.length,
    wonValue: won.reduce((s, l) => s + num(l.value), 0),
    lostCount: lost.length,
    winRatePct: decided ? Math.round((won.length / decided) * 100) : 0,
    openTasks: todos.filter((t) => !t.done).length,
    overdueSla: open.filter((l) => l.stage < QUOTE_STAGE && slaLevel(l, now) === "red").length,
  };

  /* 3. active projects — leads with a schedule that is not finished. This is the
     paper report's "Active Projects" list, taken from the Gantt rather than typed.
     A won deal belongs here (execution is what follows a win); a lost one never
     does, even if its schedule was drafted before the deal went away. */
  const activeProjects = live
    .filter((l) => isLiveSchedule(l) && !scheduleComplete(l))
    .map((l) => {
      const leavesAll = scheduleLeaves(l);
      const pr = scheduleProgress(l);
      const range = scheduleRange(l);
      const outstanding = leavesAll.filter((x) => !x.done && isValidDay(x.start));
      const overdue = outstanding.filter((x) => (isValidDay(x.end) ? x.end : x.start) < today);
      const dueToday = outstanding.filter((x) => x.start <= today && (isValidDay(x.end) ? x.end : x.start) >= today);
      const next = outstanding.filter((x) => x.start > today).sort((a, b) => a.start.localeCompare(b.start))[0] || null;
      return {
        id: l.id, company: l.company, product: l.product, value: num(l.value),
        owner: l.responsible || "", stage: l.stage, stageName: stageName(l.stage),
        progress: pr, start: range.start, end: range.end,
        overdueCount: overdue.length, dueTodayCount: dueToday.length,
        nextTask: next ? { text: next.text, parent: next.parent, start: next.start } : null,
      };
    })
    .sort((a, b) => b.overdueCount - a.overdueCount || b.value - a.value);

  /* 4. new leads booked today */
  const newLeads = live
    .filter((l) => onDay(l.createdAt))
    .map((l) => leadRow(l, now))
    .sort((a, b) => b.value - a.value);

  /* 5. touched today, excluding the ones created today (they are section 4).
     The CRM keeps no per-stage audit trail, so this honestly reports "worked on
     today, currently at stage X" rather than claiming a stage transition. */
  const movedToday = live
    .filter((l) => onDay(l.updatedAt) && !onDay(l.createdAt))
    .map((l) => leadRow(l, now))
    .sort((a, b) => a.stage - b.stage || b.value - a.value);

  /* 6. Design & Quote — stages 3-5, where the SLA clock is still running */
  const designQuote = open
    .filter((l) => l.stage >= 3 && l.stage <= 5)
    .map((l) => leadRow(l, now))
    .sort((a, b) => SLA_ORDER[b.sla] - SLA_ORDER[a.sla] || b.value - a.value);

  /* 7. priority leads sitting in Negotiation / Final Revision */
  const clientStage = open.filter((l) => l.stage === 7 || l.stage === 8);
  const negotiation = {
    priority: clientStage.filter((l) => l.priority).map((l) => leadRow(l, now)).sort((a, b) => b.value - a.value),
    otherCount: clientStage.filter((l) => !l.priority).length,
    otherValue: clientStage.filter((l) => !l.priority).reduce((s, l) => s + num(l.value), 0),
  };

  /* 8. decided today */
  const closedToday = {
    won: live.filter((l) => l.outcome === "won" && onDay(l.updatedAt)).map((l) => leadRow(l, now)),
    lost: live.filter((l) => l.outcome === "lost" && onDay(l.updatedAt)).map((l) => leadRow(l, now)),
  };

  /* 9. execution tasks across every live schedule */
  const horizon = istDayKeyOffset(now, 7);
  const allLeaves = live.filter(isLiveSchedule).flatMap(scheduleLeaves).filter((x) => !x.done && isValidDay(x.start));
  const endOf = (x) => (isValidDay(x.end) && x.end >= x.start ? x.end : x.start);
  const tasks = {
    overdue: allLeaves.filter((x) => endOf(x) < today).sort((a, b) => endOf(a).localeCompare(endOf(b))),
    today: allLeaves.filter((x) => x.start <= today && endOf(x) >= today).sort((a, b) => a.company.localeCompare(b.company)),
    upcoming: allLeaves.filter((x) => x.start > today && x.start <= horizon).sort((a, b) => a.start.localeCompare(b.start)),
  };

  /* 10. future prospects, bucketed by stage.
     Named by stage, never by a date we do not hold — see the file header. */
  const buckets = [
    { key: "client", label: "With the client (stages 06-08)", match: (l) => l.stage >= 6 && l.stage <= 8 },
    { key: "design", label: "Design & quote in hand (stages 03-05)", match: (l) => l.stage >= 3 && l.stage <= 5 },
    { key: "intake", label: "Early intake (stages 01-02)", match: (l) => l.stage <= 2 },
  ].map((b) => {
    const rows = open.filter(b.match).map((l) => leadRow(l, now)).sort((a, b2) => b2.value - a.value);
    return { key: b.key, label: b.label, rows, total: rows.reduce((s, r) => s + r.value, 0) };
  });
  const prospects = { buckets, total: buckets.reduce((s, b) => s + b.total, 0) };

  /* 11. team activity — what the shared to-do list recorded today */
  const doneToday = todos.filter((t) => t.done && onDay(t.doneAt));
  const byPerson = new Map();
  doneToday.forEach((t) => {
    const who = (t.doneBy || t.author || "Unattributed").trim() || "Unattributed";
    if (!byPerson.has(who)) byPerson.set(who, []);
    byPerson.get(who).push(t.text || "(untitled task)");
  });
  const team = {
    completed: [...byPerson.entries()].map(([name, items]) => ({ name, items })).sort((a, b) => b.items.length - a.items.length),
    completedCount: doneToday.length,
    openCount: todos.filter((t) => !t.done).length,
    addedToday: todos.filter((t) => onDay(t.createdAt)).length,
    memberCount: members.length,
  };

  /* 12. strategy projects, if any are in play */
  const strategy = projects.map((p) => {
    const ms = p.milestones || [];
    const done = ms.filter((m) => m.done).length;
    return { id: p.id, name: p.name || "(untitled)", type: p.type || "", done, total: ms.length, open: ms.length - done };
  });

  return {
    dayKey: today,
    dateLabel: fmtDayKey(today),
    generatedAt: now.toISOString(),
    headline, activeProjects, newLeads, movedToday, designQuote,
    negotiation, closedToday, tasks, prospects, team, strategy,
  };
}

const SLA_ORDER = { red: 5, orange: 4, yellow: 3, amber: 2, green: 1, neutral: 0 };

function leadRow(l, now) {
  const frozen = l.stage >= QUOTE_STAGE;
  const sla = frozen ? "neutral" : slaLevel(l, now);
  const ageDays = Math.max(0, Math.floor((now.getTime() - new Date(l.createdAt).getTime()) / 86400000));
  return {
    id: l.id,
    company: l.company || "(unnamed)",
    product: l.product || "",
    value: num(l.value),
    contact: l.contact || "",
    source: l.source || "",
    owner: l.responsible || "",
    stage: l.stage,
    stageName: stageName(l.stage),
    priority: !!l.priority,
    outcome: l.outcome || "",
    notes: (l.notes || "").trim(),
    openedOn: istDayKey(new Date(l.createdAt)),
    ageDays,
    sla,
    slaWord: SLA_WORD[sla] || "",
    hasSchedule: hasSchedule(l),
  };
}

/** One-line summary for the email body and the PDF strapline. */
export function reportHeadline(r) {
  const bits = [
    `${r.newLeads.length} new lead${r.newLeads.length === 1 ? "" : "s"}`,
    `${r.closedToday.won.length} won`,
    `${r.tasks.today.length} task${r.tasks.today.length === 1 ? "" : "s"} due`,
  ];
  if (r.tasks.overdue.length) bits.push(`${r.tasks.overdue.length} overdue`);
  return bits.join(" · ");
}
