import { legalAssistantFromTranscript, isLegalAssistantSeat } from "./shared-seat.js";

const staff = [
  { name: "Jackie Alonzo" },
  { name: "Roman Martinez" },
  { name: "Andrea Alvarado" },
];

const cases = [
  ["seat name", isLegalAssistantSeat("Legal Assistant") === true],
  ["other seat", isLegalAssistantSeat("Intake Specialist") === false],
  [
    "jackie intro",
    legalAssistantFromTranscript("+15127643037: Thank you for calling Ramos James Law.\n+15127643037: This is Jackie.\n+15127643037: How can I assist you?", staff) === "Jackie Alonzo",
  ],
  [
    "jackie with firm",
    legalAssistantFromTranscript("+15127643037: This is Jackie with Ramos James Law.", staff) === "Jackie Alonzo",
  ],
  [
    "roman intro",
    legalAssistantFromTranscript("+15127643037: This is Roman. How can I help?", staff) === "Roman Martinez",
  ],
  [
    "caller name only",
    legalAssistantFromTranscript("+15128162762: I'm sorry, miss Jackie.", staff) === null,
  ],
  [
    "both intros",
    legalAssistantFromTranscript("This is Jackie. This is Roman.", staff) === null,
  ],
  [
    "full name",
    legalAssistantFromTranscript("This is Jackie Alonzo.", staff) === "Jackie Alonzo",
  ],
];

let failed = 0;
for (const [label, ok] of cases) {
  if (!ok) {
    failed += 1;
    console.error(`FAIL ${label}`);
  }
}
if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log(`ok ${cases.length}`);
