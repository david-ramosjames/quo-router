import assert from "node:assert/strict";
import {
  normalizeCallbackEscalation,
  isBusinessHours,
  nextLeadCallsAssignees,
  nextLegalAssistantAssignees,
  nextWebformAssignees,
  nextAfterHoursAssignees,
  nextWeekendAssignees,
  nextOffHoursAssignees,
  lateNightMorningOpenerKind,
  formatCallbackRequest,
  formatAfterHoursCallbackRequest,
  formatWeekendCallbackRequest,
  formatOffHoursCallbackRequest,
  formatManagerEscalation,
  replyMeansStop,
  replyMeansBusy,
  reactionMeansStop,
  WEBFORM_ESCALATION_INTERVAL_SECONDS,
} from "./callback-escalation.js";

const cfg = normalizeCallbackEscalation({
  managers: ["UJON1", "UJAY2"],
  intervalSeconds: 50,
});
assert.equal(cfg.intervalSeconds, 50);
assert.deepEqual(cfg.managers, ["UJON1", "UJAY2"]);
assert.equal(cfg.businessStartMin, 7 * 60);
assert.equal(cfg.businessEndMin, 18 * 60);

const friMorning = new Date("2026-11-06T14:30:00Z"); // Fri 08:30 CT
const friNight = new Date("2026-11-06T23:30:00Z"); // Fri 17:30 CT — still before 6pm
const friLate = new Date("2026-11-07T00:30:00Z"); // Fri 18:30 CT
const saturday = new Date("2026-11-07T16:00:00Z");
assert.equal(isBusinessHours(cfg, friMorning), true);
assert.equal(isBusinessHours(cfg, friNight), true);
assert.equal(isBusinessHours(cfg, friLate), false);
assert.equal(isBusinessHours(cfg, saturday), false);

const firm = {
  phoneStaff: [
    { name: "Stephany", slackUserId: "USTEPH", role: "la", tier: "primary" },
    { name: "Liz", slackUserId: "ULIZ", role: "la", tier: "primary" },
    { name: "Jissela", slackUserId: "UJIS", role: "la", tier: "primary" },
    { name: "Valeria", slackUserId: "UVAL", role: "la", tier: "secondary" },
    { name: "Claudia", slackUserId: "UCLAUD", role: "la", tier: "secondary" },
    { name: "Roman", slackUserId: "UROM", role: "intake" },
    { name: "Andrea", slackUserId: "UAND", role: "intake" },
  ],
  callbackEscalation: cfg,
};

const allFree = firm.phoneStaff.map((p) => ({ ...p, state: "available", tag: true }));

const lead0 = nextLeadCallsAssignees(firm, allFree, { step: 0, rotation: 0 });
assert.equal(lead0.kind, "request");
assert.equal(lead0.people.length, 2);
assert.equal(lead0.people.filter((p) => p.role === "la").length, 1);
assert.equal(lead0.people.filter((p) => p.role === "intake").length, 1);

// Andrea / Roman (both intake) must alternate across misses — including when
// Roman is on the outbound topic for the day.
const intakeOutSnap = allFree.map((p) => (
  p.slackUserId === "UROM" ? { ...p, dutySection: "outbound" } : p
));
const intakeA = nextLeadCallsAssignees(firm, intakeOutSnap, { step: 0, rotation: 0 })
  .people.find((p) => p.role === "intake");
const intakeB = nextLeadCallsAssignees(firm, intakeOutSnap, { step: 0, rotation: 1 })
  .people.find((p) => p.role === "intake");
assert.ok(intakeA && intakeB);
assert.notEqual(intakeA.slackUserId, intakeB.slackUserId);
assert.deepEqual(
  [intakeA.slackUserId, intakeB.slackUserId].sort(),
  ["UAND", "UROM"].sort(),
);
const intakeC = nextLeadCallsAssignees(firm, intakeOutSnap, { step: 0, rotation: 2 })
  .people.find((p) => p.role === "intake");
assert.equal(intakeC.slackUserId, intakeA.slackUserId);

// Intake with lines=Leads,RGV,Intake must not be callback-tagged on Main Line.
// On-call people must not be tagged either.
const mainLineSnap = allFree.map((p) => {
  if (p.slackUserId === "UROM") {
    return {
      ...p,
      ringLineLabels: ["Leads", "RGV", "Intake"],
      phoneLineLabel: "RJL Main Line",
      dutySection: "outbound",
    };
  }
  if (p.slackUserId === "UAND") {
    return {
      ...p,
      ringLineLabels: ["Leads", "RGV", "Intake"],
      phoneLineLabel: "RJL Main Line",
      state: "on_call",
      tag: false,
    };
  }
  return { ...p, phoneLineLabel: "RJL Main Line" };
});
const mainLead = nextLeadCallsAssignees(firm, mainLineSnap, { step: 0, rotation: 0 });
assert.equal(mainLead.people.some((p) => p.slackUserId === "UROM"), false);
assert.equal(mainLead.people.some((p) => p.slackUserId === "UAND"), false);
assert.ok(mainLead.people.some((p) => p.role === "la"));

// Someone free in the original miss snapshot but now on a call must not be tagged.
const romanOnCallSnap = allFree.map((p) => (
  p.slackUserId === "UROM"
    ? { ...p, state: "on_call", tag: false, phoneLineLabel: "Leads" }
    : { ...p, phoneLineLabel: "Leads" }
));
const skipOnCall = nextLeadCallsAssignees(firm, romanOnCallSnap, { step: 0, rotation: 0 });
assert.equal(skipOnCall.people.some((p) => p.slackUserId === "UROM"), false);
assert.ok(skipOnCall.people.some((p) => p.role === "intake" && p.slackUserId === "UAND"));

const noIntakeSnap = allFree.filter((p) => p.role !== "intake");
const leadNoIntake = nextLeadCallsAssignees(firm, noIntakeSnap, { step: 0, rotation: 0 });
assert.equal(leadNoIntake.people.length, 2);
assert.equal(leadNoIntake.people.every((p) => p.role === "la"), true);

let used = new Set(lead0.usedIds);
const lead1 = nextLeadCallsAssignees(firm, allFree, { usedIds: used, step: 1, rotation: 1 });
assert.equal(lead1.kind, "request");
assert.equal(lead1.people.length, 2);
used = new Set(lead1.usedIds);

const lead2 = nextLeadCallsAssignees(firm, allFree, { usedIds: used, step: 2, rotation: 2 });
assert.equal(lead2.kind, "request");
assert.equal(lead2.people.length, 1);
assert.equal(lead2.people[0].role, "la");
used = new Set(lead2.usedIds);

// Exhaust LAs then managers
while (true) {
  const next = nextLeadCallsAssignees(firm, allFree, { usedIds: used, step: 10, rotation: 0 });
  if (next.kind !== "request") {
    assert.equal(next.kind, "managers");
    assert.ok(next.people.some((p) => p.slackUserId === "UJON1"));
    assert.match(next.message, /paralegal or attorney/);
    break;
  }
  used = new Set(next.usedIds);
}

const la0 = nextLegalAssistantAssignees(firm, allFree, { step: 0, rotation: 0 });
assert.equal(la0.kind, "request");
assert.equal(la0.people.length, 2);
assert.equal(la0.people.every((p) => p.role === "la"), true);
assert.equal(la0.people.every((p) => p.tier !== "secondary"), true);

const onlySecondary = allFree.map((p) => (
  p.tier === "primary" ? { ...p, state: "status", statusText: "Lunch", tag: false } : p
));
const laFallback = nextLegalAssistantAssignees(firm, onlySecondary, { step: 0, rotation: 0 });
assert.equal(laFallback.people.length, 2);
assert.equal(laFallback.people.every((p) => p.tier === "secondary"), true);

assert.match(formatCallbackRequest(la0.people), /:rotating_light: <@.+> Please call back now/);
assert.match(formatCallbackRequest(la0.people), /handling/);
assert.match(formatCallbackRequest(la0.people), /on it/);
assert.match(formatCallbackRequest(la0.people), /white_check_mark/);
assert.equal(replyMeansStop(formatCallbackRequest(la0.people)), false);
assert.match(formatManagerEscalation(cfg.managers.map((id) => ({ slackUserId: id })), "No response has been received."), /No response/);
assert.equal(replyMeansStop("handling this one"), true);
assert.equal(replyMeansStop("not needed"), true);
assert.equal(replyMeansStop("calling now"), true);
assert.equal(replyMeansStop("on it"), false); // phrase in hint only — humans still use handling/calling
assert.equal(replyMeansStop("looking into it"), false);
assert.equal(reactionMeansStop("white_check_mark"), true);
assert.equal(reactionMeansStop("thumbsup"), false);
assert.equal(WEBFORM_ESCALATION_INTERVAL_SECONDS, 120);

// Webform / chat: outbound → inbound → LAs, one at a time.
const webSnap = [
  { name: "Roman", slackUserId: "UROM", state: "available", dutySection: "outbound", tag: true },
  { name: "Andrea", slackUserId: "UAND", state: "available", dutySection: "inbound", tag: true },
  { name: "Stephany", slackUserId: "USTEPH", state: "available", dutySection: "las", tag: true },
  { name: "Liz", slackUserId: "ULIZ", state: "available", dutySection: "las", tag: true },
];
const web0 = nextWebformAssignees(firm, webSnap, { step: 0, rotation: 0 });
assert.equal(web0.kind, "request");
assert.equal(web0.people.length, 1);
assert.equal(web0.people[0].slackUserId, "UROM");
const web1 = nextWebformAssignees(firm, webSnap, { usedIds: new Set(web0.usedIds), step: 1, rotation: 1 });
assert.equal(web1.people[0].slackUserId, "UAND");
const web2 = nextWebformAssignees(firm, webSnap, { usedIds: new Set(web1.usedIds), step: 2, rotation: 2 });
assert.equal(web2.people[0].dutySection, "las");
let webUsed = new Set(web2.usedIds);
while (true) {
  const next = nextWebformAssignees(firm, webSnap, { usedIds: webUsed, step: 10, rotation: 0 });
  if (next.kind !== "request") {
    assert.equal(next.kind, "managers");
    assert.ok(next.people.some((p) => p.slackUserId === "UJON1"));
    break;
  }
  webUsed = new Set(next.usedIds);
}

// Inactive people are asked only after active options in that role are used.
const mixedSnap = allFree.map((p) => (
  p.slackUserId === "USTEPH" || p.slackUserId === "ULIZ" || p.slackUserId === "UJIS"
    ? { ...p, state: "inactive", tag: false }
    : p
));
const laActiveFirst = nextLegalAssistantAssignees(firm, mixedSnap, { step: 0, rotation: 0 });
assert.equal(laActiveFirst.people.length, 2);
assert.equal(laActiveFirst.people.every((p) => p.state !== "inactive"), true);
assert.equal(laActiveFirst.people.every((p) => p.tier === "secondary"), true);

const afterSecondaries = nextLegalAssistantAssignees(firm, mixedSnap, {
  usedIds: new Set(laActiveFirst.usedIds),
  step: 1,
  rotation: 1,
});
assert.ok(afterSecondaries.people.some((p) => p.state === "inactive"));

const afterHoursFirm = {
  phoneStaff: [
    ...firm.phoneStaff,
    { name: "Jackie", slackUserId: "UJAC", role: "after_hours", afterHours: true },
  ],
  callbackEscalation: cfg,
};
const afterHoursPick = nextAfterHoursAssignees(afterHoursFirm, [
  { name: "Jackie", slackUserId: "UJAC", state: "after_hours", afterHoursDuty: true },
]);
assert.equal(afterHoursPick.kind, "after_hours");
assert.equal(afterHoursPick.people[0].slackUserId, "UJAC");
assert.match(formatAfterHoursCallbackRequest(afterHoursPick.people), /After-hours/);
assert.match(formatAfterHoursCallbackRequest(afterHoursPick.people), /<@UJAC>/);
assert.equal(isBusinessHours(cfg, new Date("2026-11-12T00:56:00Z")), false); // Wed 6:56pm CT

assert.equal(replyMeansBusy("already on a call"), true);
assert.equal(replyMeansBusy("I'm on a call"), true);
assert.equal(replyMeansBusy("busy"), true);
assert.equal(replyMeansStop("already on a call"), false);
assert.equal(replyMeansBusy("handling"), false);

const weekendSnap = [
  { name: "Pat", slackUserId: "UPAT", state: "available", dutySection: "weekend" },
  { name: "Jackie", slackUserId: "UJAC", state: "off_shift", afterHoursDuty: false },
];
const weekendPick = nextWeekendAssignees(afterHoursFirm, weekendSnap);
assert.equal(weekendPick.kind, "weekend");
assert.equal(weekendPick.people[0].slackUserId, "UPAT");
assert.match(formatWeekendCallbackRequest(weekendPick.people), /Weekend coverage/);
assert.match(formatOffHoursCallbackRequest(weekendPick), /Weekend coverage/);

const satMorning = new Date("2026-11-28T16:00:00Z"); // Sat 10am CT
const offHoursWeekend = nextOffHoursAssignees(
  { ...afterHoursFirm, callbackEscalation: cfg },
  weekendSnap,
  satMorning,
);
assert.equal(offHoursWeekend.kind, "weekend");
assert.equal(offHoursWeekend.people[0].slackUserId, "UPAT");

const satAfternoon = new Date("2026-12-13T22:51:59Z"); // Sun 4:51pm CT
const busyWeekendFirm = {
  ...afterHoursFirm,
  phoneStaff: [
    ...afterHoursFirm.phoneStaff,
    {
      name: "Ximena Chavez",
      slackUserId: "UXIM",
      windows: [{ days: [0, 6], startMin: 8 * 60 + 30, endMin: 18 * 60 + 30 }],
    },
  ],
  callbackEscalation: cfg,
};
const busyWeekend = nextOffHoursAssignees(
  busyWeekendFirm,
  [
    { name: "Ximena Chavez", slackUserId: "UXIM", state: "on_call", dutySection: "weekend" },
    { name: "Jackie", slackUserId: "UJAC", state: "after_hours", afterHoursDuty: true },
  ],
  satAfternoon,
);
assert.equal(busyWeekend.kind, "weekend");
assert.equal(busyWeekend.people[0].slackUserId, "UXIM");

const scheduledWeekend = nextOffHoursAssignees(
  busyWeekendFirm,
  [{ name: "Jackie", slackUserId: "UJAC", state: "after_hours", afterHoursDuty: true }],
  satAfternoon,
);
assert.equal(scheduledWeekend.kind, "weekend");
assert.equal(scheduledWeekend.people[0].slackUserId, "UXIM");

for (const statusText of ["Lunch", "Break"]) {
  const onBreak = nextOffHoursAssignees(
    busyWeekendFirm,
    [
      { name: "Ximena Chavez", slackUserId: "UXIM", state: "status", statusText, dutySection: "weekend" },
      { name: "Jackie", slackUserId: "UJAC", state: "after_hours", afterHoursDuty: true },
    ],
    satAfternoon,
  );
  assert.equal(onBreak.kind, "weekend", statusText);
  assert.equal(onBreak.people[0].slackUserId, "UXIM", statusText);
}

const satEvening = new Date("2026-11-29T01:00:00Z"); // Sat 7pm CT
const offHoursNight = nextOffHoursAssignees(
  { ...afterHoursFirm, callbackEscalation: cfg },
  [{ name: "Jackie", slackUserId: "UJAC", state: "after_hours", afterHoursDuty: true }],
  satEvening,
);
assert.equal(offHoursNight.kind, "after_hours");
assert.equal(offHoursNight.people[0].slackUserId, "UJAC");
assert.equal(offHoursNight.people.length, 1); // before 11pm — Jackie only

const lateNightFirm = {
  phoneStaff: [
    { name: "Andrea", slackUserId: "UAND", role: "intake" },
    { name: "Ximena Chavez", slackUserId: "UXIM", role: "weekend" },
    { name: "Jackie", slackUserId: "UJAC", role: "after_hours", afterHours: true },
  ],
  callbackEscalation: cfg,
};
const jackieSnap = [{ name: "Jackie", slackUserId: "UJAC", state: "after_hours", afterHoursDuty: true }];

assert.equal(lateNightMorningOpenerKind(new Date("2026-12-09T05:30:00Z")), "weekday"); // Tue 11:30pm CT
assert.equal(lateNightMorningOpenerKind(new Date("2026-12-06T05:30:00Z")), "weekend"); // Sat 11:30pm CT
assert.equal(lateNightMorningOpenerKind(new Date("2026-12-07T12:00:00Z")), "weekend"); // Mon 6am CT (Sun overnight)
assert.equal(lateNightMorningOpenerKind(new Date("2026-12-08T11:00:00Z")), "weekday"); // Tue 5am CT
assert.equal(lateNightMorningOpenerKind(new Date("2026-12-08T01:00:00Z")), null); // Mon 7pm CT

const weeknightLate = nextAfterHoursAssignees(
  lateNightFirm,
  jackieSnap,
  new Date("2026-12-09T05:30:00Z"), // Tue 11:30pm CT
);
assert.equal(weeknightLate.kind, "after_hours");
assert.deepEqual(weeknightLate.people.map((p) => p.slackUserId), ["UJAC", "UAND"]);

const weekendLate = nextAfterHoursAssignees(
  lateNightFirm,
  jackieSnap,
  new Date("2026-12-06T05:30:00Z"), // Sat 11:30pm CT
);
assert.deepEqual(weekendLate.people.map((p) => p.slackUserId), ["UJAC", "UXIM"]);

console.log("test-callback-escalation: ok");
