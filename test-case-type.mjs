// node test-case-type.mjs
import assert from "node:assert/strict";
import { caseKindFromNarrative, caseTypeFor } from "./case-type.js";

const pitch = "Ximena offered a free consultation for a car accident, job injury, or slip-and-fall case; the caller clarified they were looking for a criminal attorney. Ximena said criminal law is a different practice area.";
assert.equal(caseKindFromNarrative(pitch), "Non-PI Legal Matter");
assert.equal(caseKindFromNarrative("If you were involved in a car accident or job injury or a slip and fall"), null);
assert.equal(caseKindFromNarrative("Caller was rear-ended yesterday and has back pain."), "Auto Accident");
assert.equal(caseKindFromNarrative("Caller was in a car accident and is also going through a divorce."), "Auto Accident");
assert.equal(caseKindFromNarrative("Caller needs help with an immigration case."), "Non-PI Legal Matter");
assert.equal(caseTypeFor({ case_type: "Non-PI Legal Matter" }, "car accident"), "Non-PI Legal Matter");
assert.equal(caseTypeFor({ case_type: null }, "car accident"), null);
assert.equal(caseTypeFor({}, "car accident"), "Auto Accident");
assert.equal(caseTypeFor(null, "car accident"), "Auto Accident");
assert.equal(caseTypeFor({ case_type: "Something else" }, "dog bite"), "Dog Bite");
assert.equal(caseKindFromNarrative("Caller wants help with medical malpractice."), null);
assert.equal(caseKindFromNarrative("Car accident with no injuries."), null);
console.log("ok");
