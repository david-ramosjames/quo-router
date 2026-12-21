// Callback escalation for missed / Sona notices in #lead-calls and
// #legalassistant-phone. Status lists stay untagged; these posts ask specific
// people to call back, then widen the ask every intervalSeconds until someone
// handles it or managers are tagged.

import {
  DEFAULT_PHONE_STAFF_TZ,
  WEEKEND_COVERAGE_START_MIN,
  zonedDayMinutes,
  countsTowardAvailableMissed,
  personRingsOnLine,
  isWeekendCoverageHours,
  isOnShift,
} from "./phone-staff.js";

export const DEFAULT_ESCALATION_INTERVAL_SECONDS = 50;
/** Web form / chat callback ladder: one person at a time, slower than missed-call tags. */
export const WEBFORM_ESCALATION_INTERVAL_SECONDS = 120;

const STOP_REPLY = /\b(handling|not needed|calling)\b/i;
/** Replier is busy — skip them on later tags, but keep escalating to others. */
const BUSY_REPLY = /\b(already\s+)?(on\s+a\s+call|in\s+a\s+call|on\s+the\s+phone)\b|\b(busy|tied\s+up)\b/i;
const CHECK_REACTIONS = new Set([
  "white_check_mark",
  "heavy_check_mark",
  "checked",
  "ballot_box_with_check",
]);

export const CALLBACK_STOP_HINT =
  `_React :white_check_mark: or reply *handling* / *on it* if you're taking this — that stops further tags._`;

function isOurEscalationHint(text) {
  const raw = String(text || "");
  return /stops further tags/i.test(raw) || /please call back now/i.test(raw);
}

/** True when a human reply means stop escalating (ignore our own hint text). */
export function replyMeansStop(text) {
  if (isOurEscalationHint(text)) return false;
  return STOP_REPLY.test(String(text || ""));
}

/** True when a human reply means "I'm busy — don't tag me again". */
export function replyMeansBusy(text) {
  if (isOurEscalationHint(text)) return false;
  if (replyMeansStop(text)) return false;
  return BUSY_REPLY.test(String(text || ""));
}

export function normalizeCallbackEscalation(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const days = Array.isArray(src.businessDays)
    ? [...new Set(src.businessDays.map(Number).filter((d) => d >= 0 && d <= 6))].sort((a, b) => a - b)
    : [1, 2, 3, 4, 5];
  let startMin = Number(src.businessStartMin);
  let endMin = Number(src.businessEndMin);
  if (!Number.isFinite(startMin)) startMin = 7 * 60;
  if (!Number.isFinite(endMin)) endMin = 18 * 60;
  let intervalSeconds = Number(src.intervalSeconds);
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 10) {
    intervalSeconds = DEFAULT_ESCALATION_INTERVAL_SECONDS;
  }
  const managers = [...new Set(
    (Array.isArray(src.managers) ? src.managers : String(src.managersText || "").split(/[,\s]+/))
      .map((id) => String(id || "").trim())
      .filter((id) => /^U[A-Z0-9]+$/i.test(id)),
  )];
  return {
    enabled: src.enabled !== false,
    intervalSeconds,
    managers,
    timezone: String(src.timezone || DEFAULT_PHONE_STAFF_TZ).trim() || DEFAULT_PHONE_STAFF_TZ,
    businessDays: days.length ? days : [1, 2, 3, 4, 5],
    businessStartMin: startMin,
    businessEndMin: endMin,
  };
}

export function isBusinessHours(config, now = new Date()) {
  const cfg = normalizeCallbackEscalation(config);
  const { day, minutes } = zonedDayMinutes(now, cfg.timezone);
  if (!cfg.businessDays.includes(day)) return false;
  if (cfg.businessEndMin > cfg.businessStartMin) {
    return minutes >= cfg.businessStartMin && minutes < cfg.businessEndMin;
  }
  return minutes >= cfg.businessStartMin || minutes < cfg.businessEndMin;
}

function byRotation(pool, usedIds, count, rotation) {
  if (!pool.length || count <= 0) return [];
  const available = pool.filter((p) => !usedIds.has(p.slackUserId));
  if (!available.length) return [];
  const start = available.length ? (rotation % available.length) : 0;
  const ordered = available.slice(start).concat(available.slice(0, start));
  return ordered.slice(0, count);
}

/** Prefer Slack-active people; only pull inactive after that pool is exhausted. */
function byRotationPreferActive(pool, usedIds, count, rotation) {
  if (!pool.length || count <= 0) return [];
  const unused = pool.filter((p) => !usedIds.has(p.slackUserId));
  const active = unused.filter((p) => p.state !== "inactive");
  const inactive = unused.filter((p) => p.state === "inactive");
  const fromActive = byRotation(active, usedIds, count, rotation);
  if (fromActive.length >= count) return fromActive;
  const need = count - fromActive.length;
  const used = new Set([...usedIds, ...fromActive.map((p) => p.slackUserId)]);
  return [...fromActive, ...byRotation(inactive, used, need, rotation)];
}

/**
 * Across ordered pools (e.g. primary then secondary): take every active person
 * first, then inactive — so inactive are last overall, not just within a tier.
 */
function pickPreferActiveAcrossPools(pools, usedIds, count, rotation) {
  if (count <= 0) return [];
  const picked = [];
  const used = new Set(usedIds);
  for (const pool of pools) {
    if (picked.length >= count) break;
    const active = (pool || []).filter((p) => p.state !== "inactive");
    for (const p of byRotation(active, used, count - picked.length, rotation)) {
      picked.push(p);
      used.add(p.slackUserId);
    }
  }
  for (const pool of pools) {
    if (picked.length >= count) break;
    const inactive = (pool || []).filter((p) => p.state === "inactive");
    for (const p of byRotation(inactive, used, count - picked.length, rotation)) {
      picked.push(p);
      used.add(p.slackUserId);
    }
  }
  return picked;
}

function freeFromSnapshot(snapshot) {
  // Active + inactive on duty both escalate; inactive is asked last within each role.
  // Off-topic / lunch / on-call / wrong inbox never enter the tag ladder.
  const line = (snapshot || []).map((r) => r.phoneLineLabel).find(Boolean) || null;
  return (snapshot || []).filter((row) => {
    if (["off_topic", "on_call", "off_line", "status", "off_shift", "unknown"].includes(row.state)) {
      return false;
    }
    if (!(countsTowardAvailableMissed(row) || row.tag)) return false;
    // Roman/Andrea lines=Leads,RGV,Intake — do not @ them on Main / Transfers.
    if (!personRingsOnLine(row, line)) return false;
    return true;
  });
}

function staffByRole(firm, snapshot, role) {
  const free = freeFromSnapshot(snapshot);
  const freeById = new Map(free.map((r) => [String(r.slackUserId || "").toUpperCase(), r]));
  return (firm.phoneStaff || [])
    .filter((p) => p.role === role && freeById.has(String(p.slackUserId || "").toUpperCase()))
    .map((p) => {
      const snap = freeById.get(String(p.slackUserId || "").toUpperCase());
      return { ...p, state: snap?.state || "available" };
    });
}

/**
 * #lead-calls step:
 *   0 → 1 LA + 1 Intake (or 2nd LA if no intake)
 *   1 → 1 LA + 1 Intake (or 2nd LA)
 *   2+ → 1 LA each round
 *   exhausted → managers
 */
export function nextLeadCallsAssignees(firm, snapshot, { usedIds = new Set(), step = 0, rotation = 0 } = {}) {
  const used = new Set(usedIds);
  const las = [
    ...staffByRole(firm, snapshot, "la"),
    // Monday coverage (Ximena) works a normal shift and has no LA/intake role.
    ...freeFromSnapshot(snapshot)
      .filter((r) => r.dutySection === "monday")
      .map((r) => ({
        name: r.name || r.slackUserId,
        slackUserId: r.slackUserId,
        role: "la",
        state: r.state || "available",
      })),
  ];
  const intake = staffByRole(firm, snapshot, "intake");

  if (step <= 1) {
    const picked = [];
    const laPick = byRotationPreferActive(las, used, 1, rotation);
    for (const p of laPick) {
      picked.push(p);
      used.add(p.slackUserId);
    }
    // Intake (Andrea / Roman) rotates independently of LA so outbound-on-topic
    // intake staff still share missed-call tags fairly with inbound intake.
    const intakePick = byRotationPreferActive(intake, used, 1, rotation);
    if (intakePick.length) {
      picked.push(intakePick[0]);
      used.add(intakePick[0].slackUserId);
    } else {
      const secondLa = byRotationPreferActive(las, used, 1, rotation + 1);
      for (const p of secondLa) {
        picked.push(p);
        used.add(p.slackUserId);
      }
    }
    if (picked.length) {
      return { kind: "request", people: picked, usedIds: [...used] };
    }
  } else {
    const laPick = byRotationPreferActive(las, used, 1, rotation + step);
    if (laPick.length) {
      for (const p of laPick) used.add(p.slackUserId);
      return { kind: "request", people: laPick, usedIds: [...used] };
    }
  }

  const managers = (firm.callbackEscalation?.managers || [])
    .filter((id) => !used.has(id))
    .map((slackUserId) => ({ name: slackUserId, slackUserId, role: "manager" }));
  if (!managers.length) return { kind: "done", people: [], usedIds: [...used] };
  return {
    kind: "managers",
    people: managers,
    usedIds: [...used, ...managers.map((m) => m.slackUserId)],
    message: "No phone staff left to ask — please manually tag a paralegal or attorney.",
  };
}

/**
 * Web form / chat callback ladder (one person per step):
 *   outbound topic → inbound topic → LAs → managers
 * Interval is typically 120s (set on the job by the caller).
 */
export function nextWebformAssignees(firm, snapshot, { usedIds = new Set(), step = 0, rotation = 0 } = {}) {
  const used = new Set(usedIds);
  const free = freeFromSnapshot(snapshot);
  const staffById = new Map(
    (firm.phoneStaff || []).map((p) => [String(p.slackUserId || "").toUpperCase(), p]),
  );
  const asPeople = (rows) => rows.map((r) => {
    const configured = staffById.get(String(r.slackUserId || "").toUpperCase());
    return {
      name: r.name || configured?.name || r.slackUserId,
      slackUserId: r.slackUserId,
      state: r.state || "available",
      role: r.dutySection || configured?.role || "la",
      tier: configured?.tier || null,
      dutySection: r.dutySection || null,
    };
  });

  const outbound = asPeople(free.filter((r) => r.dutySection === "outbound"));
  const inbound = asPeople(free.filter((r) => r.dutySection === "inbound"));
  const las = asPeople(free.filter((r) => {
    if (r.dutySection === "las") return true;
    const configured = staffById.get(String(r.slackUserId || "").toUpperCase());
    if (r.dutySection === "monday") return true;
    return configured?.role === "la" && r.dutySection !== "outbound" && r.dutySection !== "inbound";
  }));

  // Walk sections in order; within a section prefer Slack-active, then inactive.
  for (const pool of [outbound, inbound, las]) {
    const pick = byRotationPreferActive(pool, used, 1, rotation + step);
    if (pick.length) {
      for (const p of pick) used.add(p.slackUserId);
      return { kind: "request", people: pick, usedIds: [...used] };
    }
  }

  const managers = (firm.callbackEscalation?.managers || [])
    .filter((id) => !used.has(id))
    .map((slackUserId) => ({ name: slackUserId, slackUserId, role: "manager" }));
  if (!managers.length) return { kind: "done", people: [], usedIds: [...used] };
  return {
    kind: "managers",
    people: managers,
    usedIds: [...used, ...managers.map((m) => m.slackUserId)],
    message: "No phone staff left to ask on this web lead — please manually tag someone.",
  };
}

/**
 * #legalassistant-phone step:
 *   0 → 2 from primary LAs, fill from secondary
 *   1 → up to 2 more from any LA
 *   2+ → 1 more LA
 *   exhausted → managers
 */
export function nextLegalAssistantAssignees(firm, snapshot, { usedIds = new Set(), step = 0, rotation = 0 } = {}) {
  const used = new Set(usedIds);
  const allLas = staffByRole(firm, snapshot, "la");
  const primary = allLas.filter((p) => p.tier !== "secondary");
  const secondary = allLas.filter((p) => p.tier === "secondary");

  let need = step === 0 ? 2 : step === 1 ? 2 : 1;
  const picked = [];

  if (step === 0) {
    // Active primary → active secondary → inactive primary → inactive secondary.
    for (const p of pickPreferActiveAcrossPools([primary, secondary], used, need, rotation)) {
      picked.push(p);
      used.add(p.slackUserId);
    }
  } else {
    for (const p of byRotationPreferActive(allLas, used, need, rotation + step)) {
      picked.push(p);
      used.add(p.slackUserId);
    }
  }

  if (picked.length) {
    return { kind: "request", people: picked, usedIds: [...used] };
  }

  const managers = (firm.callbackEscalation?.managers || [])
    .filter((id) => !used.has(id))
    .map((slackUserId) => ({ name: slackUserId, slackUserId, role: "manager" }));
  if (!managers.length) return { kind: "done", people: [], usedIds: [...used] };
  return {
    kind: "managers",
    people: managers,
    usedIds: [...used, ...managers.map((m) => m.slackUserId)],
    message: "No response has been received from phone staff.",
  };
}

export function formatCallbackRequest(people) {
  if (!people?.length) return "";
  const lines = people.map((p) => `:rotating_light: <@${p.slackUserId}> Please call back now`);
  lines.push(CALLBACK_STOP_HINT);
  return lines.join("\n");
}

/** 11:00pm — late-night follow tags also include the morning opener. */
export const LATE_NIGHT_FOLLOW_TAG_START_MIN = 23 * 60;

/**
 * After 11pm (and through the overnight after-hours window): weeknights also
 * tag Andrea; Sat/Sun nights also tag Ximena (next morning coverage).
 *
 * Returns "weekday" | "weekend" | null.
 */
export function lateNightMorningOpenerKind(now = new Date(), tz = DEFAULT_PHONE_STAFF_TZ) {
  const { day, minutes } = zonedDayMinutes(now, tz);
  if (minutes >= LATE_NIGHT_FOLLOW_TAG_START_MIN) {
    return day === 0 || day === 6 ? "weekend" : "weekday";
  }
  // Early morning still inside Jackie overnight windows.
  if (day === 1 && minutes < WEEKEND_COVERAGE_START_MIN) return "weekend"; // Mon before 8:30 (Sun night)
  if (day === 0 && minutes < WEEKEND_COVERAGE_START_MIN) return "weekend"; // Sun before 8:30
  if (day === 6 && minutes < 7 * 60) return "weekday"; // Sat before 7am (Fri night)
  if (day >= 2 && day <= 5 && minutes < 7 * 60) return "weekday"; // Tue–Fri before 7am
  return null;
}

function findLateNightMorningOpener(firm, kind) {
  if (!kind) return null;
  const staff = firm.phoneStaff || [];
  const match = kind === "weekend"
    ? (p) => /ximena/i.test(String(p.name || ""))
    : (p) => /andrea/i.test(String(p.name || ""));
  const person = staff.find(match);
  if (!person?.slackUserId) return null;
  return {
    name: person.name || person.slackUserId,
    slackUserId: person.slackUserId,
    role: kind === "weekend" ? "weekend_opener" : "weekday_opener",
    state: "after_hours",
  };
}

function withLateNightMorningOpener(firm, pick, now = new Date()) {
  if (pick?.kind !== "after_hours" || !pick.people?.length) return pick;
  const tz = firm.callbackEscalation?.timezone || DEFAULT_PHONE_STAFF_TZ;
  const kind = lateNightMorningOpenerKind(now, tz);
  const opener = findLateNightMorningOpener(firm, kind);
  if (!opener) return pick;
  const used = new Set((pick.usedIds || []).map((id) => String(id).toUpperCase()));
  if (used.has(String(opener.slackUserId).toUpperCase())) return pick;
  const people = [...pick.people, opener];
  return {
    ...pick,
    people,
    usedIds: people.map((p) => p.slackUserId),
  };
}

/**
 * Outside Mon–Fri 7am–6pm: weekend daytime (Sat/Sun 8:30–6:30) uses topic
 * Weekend coverage; evenings use After Hours (Jackie). One tag, no ladder.
 * After 11pm, after-hours tags also include the morning opener (Andrea / Ximena).
 */
export function nextOffHoursAssignees(firm, snapshot = [], now = new Date()) {
  const tz = firm.callbackEscalation?.timezone || DEFAULT_PHONE_STAFF_TZ;
  if (isWeekendCoverageHours(now, tz)) {
    const weekend = nextWeekendAssignees(firm, snapshot, now);
    if (weekend.people.length) return weekend;
  }
  return nextAfterHoursAssignees(firm, snapshot, now);
}

function weekendPick(people) {
  return {
    kind: "weekend",
    people,
    usedIds: people.map((p) => p.slackUserId),
  };
}

function asWeekendPerson(row) {
  return {
    name: row.name || row.slackUserId,
    slackUserId: row.slackUserId,
    role: "weekend",
    state: row.state || "available",
  };
}

/** Sat/Sun daytime: people on shift / listed under topic Weekend. */
export function nextWeekendAssignees(firm, snapshot = [], now = new Date()) {
  const fromSnap = (snapshot || []).filter((r) => {
    if (r.afterHoursDuty || r.state === "after_hours" || r.state === "off_shift" || r.state === "off_topic") {
      return false;
    }
    if (r.dutySection === "weekend") return r.state === "available" || r.state === "inactive";
    return r.state === "available" || r.state === "inactive";
  });
  const weekendOnly = fromSnap.filter((r) => r.dutySection === "weekend");
  const pool = weekendOnly.length ? weekendOnly : fromSnap;
  if (pool.length) return weekendPick(pool.map(asWeekendPerson));

  // Still inside Sat/Sun 8:30–6:30: the weekend person owns the lead even if
  // they are on a call, in a huddle, or otherwise not "available" right now.
  // Do not hand that window to after-hours (Jackie).
  const weekendBusy = (snapshot || []).filter((r) => {
    if (!r?.slackUserId) return false;
    if (r.afterHoursDuty || r.state === "after_hours" || r.state === "off_shift") return false;
    return r.dutySection === "weekend";
  });
  if (weekendBusy.length) return weekendPick(weekendBusy.map(asWeekendPerson));

  const scheduled = (firm.phoneStaff || []).filter((p) => {
    if (!p?.slackUserId || p.afterHours || p.role === "after_hours") return false;
    return isOnShift(p, now);
  });
  if (scheduled.length) {
    return weekendPick(scheduled.map((p) => ({
      name: p.name || p.slackUserId,
      slackUserId: p.slackUserId,
      role: "weekend",
      state: "available",
    })));
  }
  return { kind: "done", people: [], usedIds: [] };
}

/**
 * After-hours coverage (Jackie / topic After Hours): evenings every night.
 * Prefer snapshot after-hours duty, then phoneStaff after-hours flag.
 * After 11pm, also tag the morning opener (Andrea weeknights / Ximena weekends).
 */
export function nextAfterHoursAssignees(firm, snapshot = [], now = new Date()) {
  const fromSnap = (snapshot || []).filter(
    (r) => r.state === "after_hours" || r.afterHoursDuty || r.dutySection === "after_hours",
  );
  let pick;
  if (fromSnap.length) {
    const people = fromSnap.map((r) => ({
      name: r.name || r.slackUserId,
      slackUserId: r.slackUserId,
      role: "after_hours",
      state: "after_hours",
    }));
    pick = {
      kind: "after_hours",
      people,
      usedIds: people.map((p) => p.slackUserId),
    };
  } else {
    const configured = (firm.phoneStaff || []).filter(
      (p) => p.afterHours || p.role === "after_hours",
    );
    if (!configured.length) return { kind: "done", people: [], usedIds: [] };
    const people = configured.map((p) => ({
      name: p.name || p.slackUserId,
      slackUserId: p.slackUserId,
      role: "after_hours",
      state: "after_hours",
    }));
    pick = {
      kind: "after_hours",
      people,
      usedIds: people.map((p) => p.slackUserId),
    };
  }
  return withLateNightMorningOpener(firm, pick, now);
}

export function formatWeekendCallbackRequest(people) {
  if (!people?.length) return "";
  const lines = people.map(
    (p) => `:rotating_light: <@${p.slackUserId}> Weekend coverage — please call this lead back`,
  );
  lines.push(CALLBACK_STOP_HINT);
  return lines.join("\n");
}

export function formatAfterHoursCallbackRequest(people) {
  if (!people?.length) return "";
  const lines = people.map(
    (p) => `:moon: <@${p.slackUserId}> After-hours — please call this lead back`,
  );
  lines.push(CALLBACK_STOP_HINT);
  return lines.join("\n");
}

export function formatOffHoursCallbackRequest(pick) {
  if (pick?.kind === "weekend") return formatWeekendCallbackRequest(pick.people);
  return formatAfterHoursCallbackRequest(pick?.people);
}

export function formatManagerEscalation(people, message) {
  if (!people?.length) return "";
  const tags = people.map((p) => `<@${p.slackUserId}>`).join(" ");
  return `:rotating_light: ${tags} ${message || "Please step in on this callback."}\n${CALLBACK_STOP_HINT}`;
}

export function reactionMeansStop(reaction) {
  const name = String(reaction || "").replace(/^:/, "").replace(/:$/, "");
  return CHECK_REACTIONS.has(name);
}

/** Advance a firm-level rotation counter so picks feel fair over time. */
export function bumpRotation(firm, by = 1) {
  if (!firm) return 0;
  firm.callbackRotation = (Number(firm.callbackRotation) || 0) + by;
  return firm.callbackRotation;
}
