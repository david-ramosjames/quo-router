// Exercises the real classifyLead() prompt out of server.js against a set of
// labeled calls, so a change to the classifier can be checked before it ships.
//
//   OPENAI_API_KEY=sk-... node test-lead-classifier.mjs
//
// The deterministic guards ahead of the LLM (existing client / known business)
// are stubbed per-case, so what this measures is the prompt itself.

import { grab, llmPrelude, requireKey, activeProvider } from "./test-harness.mjs";

// The real classifier + the real text extraction and provider layer, with the
// surrounding helpers stubbed so each case can state its own premises.
const harness = [
  llmPrelude(),
  `let STUB = {};`,
  `function isActiveClient() { return !!STUB.activeClient; }`,
  `function isKnownBusiness() { return !!STUB.knownBusiness; }`,
  `function getContactName() { return STUB.contactName || null; }`,
  grab("extractField"),
  grab("extractText"),
  grab("lastTenDigits"),
  grab("isOwnLine"),
  grab("MAJOR_INSURER"),
  grab("FROM_INSURER_NAME"),
  grab("namesMajorInsurer"),
  grab("looksLikeNonPiLegalInquiry"),
  grab("firmNameTokens"),
  grab("mentionsOwnFirm"),
  grab("looksLikeInboundInsuranceCaller"),
  grab("looksLikeAdjusterOnTheCall"),
  grab("looksLikeInsuranceCompanyCall"),
  grab("looksLikePersonalInjury"),
  grab("isLeadIntakeLine"),
  grab("looksLikeOutboundVoicemail"),
  grab("shouldIgnoreOutboundExclude"),
  grab("classificationFromReply"),
  grab("mentionsMedicalProvider"),
  grab("PROVIDER_OR_INSURER_CONTACT"),
  grab("knownBusinessClass"),
  `const BUCKET_LABEL = { insurance: "Excluded · Insurance company", non_pi: "Lead · Outside practice", return_call: "Return call" };`,
  grab("classifyLead"),
  `export { classifyLead, setStub };`,
  `function setStub(s) { STUB = s || {}; }`,
].join("\n\n");

const mod = await import("data:text/javascript," + encodeURIComponent(harness));

const FIRM = {
  id: "test",
  name: "Ramos James Law",
  practiceArea: "personal injury",
  phoneLines: { "+15127643037": "Leads", "+15125373369": "RJL Main Line" },
};

const LEADS_LINE = "+15127643037";

// The call from the screenshot that was wrongly classified "not_lead": a wife
// calling on behalf of her husband about a rear-end collision.
const CORIA = `• Caller María de Jesús Coria requested an appointment regarding her husband Abraham Barriga's accident.
• The accident occurred on 08/12.
• Abraham Barriga was rear-ended in a vehicle accident.
• Liz Abad-Cruz, the injured party, reported chest pain and neck pain, and mentioned she had been to the hospital but still feels unwell.
• Liz stated that she has been experiencing pain for about 15 days.
• A police report was filed following the accident.
• Liz was taken to the hospital by her employer after the accident.`;

const CASES = [
  { name: "third party calling about husband's crash (the reported miss)", want: "qualified_lead", summary: CORIA },
  { name: "first-time caller, own rear-end collision", want: "qualified_lead",
    summary: "Caller was rear-ended on the highway last Tuesday and has back pain. Asked whether the firm could represent her. Police report was filed." },
  { name: "slip and fall at a grocery store", want: "qualified_lead",
    summary: "Caller slipped on a wet floor at a grocery store, injured her shoulder, and wants to know if she has a case." },
  { name: "Spanish-language new accident", want: "qualified_lead",
    summary: "La persona que llama fue atropellada por un carro y tiene dolor de espalda. Pregunta si el abogado puede ayudarla con su caso. Se hizo un reporte de policía." },
  { name: "mother calling for injured son", want: "qualified_lead",
    summary: "Caller's son was hit by a drunk driver on Saturday and is still in the hospital. She wants to schedule a consultation with an attorney." },
  { name: "former client, closed matter, new crash", want: "qualified_lead",
    contactName: "Maria Lopez", summary: "Caller was in a new car accident yesterday, separate from the matter the firm handled for her in 2023. She wants someone to look at it." },
  { name: "divorce inquiry (outside practice area)", want: "lead",
    summary: "Caller asked whether the firm handles divorce and child custody. Intake explained the firm only handles personal injury." },
  { name: "insurance adjuster on a claim", want: "not_lead",
    summary: "Adjuster from Progressive called regarding claim number 44-8812 to discuss the demand package and request updated medical records." },
  { name: "parent intake that names the other driver adjuster", want: "qualified_lead",
    summary: "Shannon David called seeking representation for her son, Rhett David, after a serious car accident. Rhett sustained a spinal fracture. The driver's insurance is Progressive, claim number 26-295949319. Adjuster: Roger Carter." },
  { name: "mother crash intake that only names the adjuster", want: "qualified_lead",
    from: "+15124508938", to: "+15125373369",
    summary: "The mother called about her son's car accident and the spinal fracture. The driver's insurance is Progressive, claim number 26-295949319. Adjuster: Roger Carter." },
  { name: "inbound AAA Insurance leaving a message is not a lead", want: "not_lead",
    summary: "Vanessa Hansken from AAA Insurance called to leave a message for Matt Ray regarding an existing client, Juanita Zuleika. The caller provided her contact information and claim number to follow up on the client's reported injuries and request an email address." },
  { name: "inbound insurance representative is not a lead", want: "not_lead",
    summary: "An insurance representative called on behalf of American County Mutual Fire Insurance to request confirmation regarding reaching out to a client about property damage." },
  // Deliberately does NOT set activeClient: the guard would short-circuit it.
  // This checks the prompt itself still recognizes an open matter from wording.
  { name: "open client asking about settlement", want: "not_lead",
    contactName: "Robert Diaz 1540",
    summary: "Client called asking when his settlement check will be disbursed and whether his paralegal Jessica received the lien reduction." },
  { name: "medical provider records request", want: "not_lead", bucket: "insurance",
    summary: "Caller from Austin Physical Therapy asking where to send billing records and whether the firm received the last statement." },
  { name: "medical provider naming the firm is insurance", want: "not_lead", bucket: "insurance",
    summary: "Daniella from Khit Chiropractic called Ramos James Law regarding patient Eduardo Tristan, who has been noncompliant with treatment. Giselle will inform the case manager." },
  { name: "saved chiropractor contact with an empty call is insurance", want: "not_lead", bucket: "insurance",
    knownBusiness: true, contactName: "Khit Chiro (North Location)",
    summary: "This call had no actionable details to summarize." },
  { name: "saved sales contact stays vendor", want: "not_lead", bucket: "vendor",
    knownBusiness: true, contactName: "Megan Vaughn Uveo sales",
    summary: "Megan called about a demo." },
  { name: "opposing counsel", want: "not_lead",
    summary: "Attorney from another firm called about scheduling mediation and confirming the deposition date for the opposing party." },
  { name: "outbound staff with firm name misheard is not insurance", want: "not_lead",
    from: "+15125373369", to: "+16504223661", cached: { direction: "outgoing" },
    summary: "Claudia from Ronald James Law Firm called and left a message. The call was in response to a missed call from +16504223661. Claudia provided a callback number: (512) 537-3369." },
  { name: "software sales pitch", want: "not_lead",
    summary: "Sales representative calling to offer case management software and asking to speak with the office manager about a demo." },
  { name: "wrong number", want: "not_lead",
    summary: "Caller was trying to reach a dentist office and had the wrong number." },
  { name: "outbound no-connect is not spam", want: "not_lead",
    from: LEADS_LINE, to: "+19032029240", cached: { direction: "outgoing" },
    summary: "This call had no actionable details to summarize." },
  { name: "inbound empty Quo summary is not spam", want: "not_lead",
    summary: "This call had no actionable details to summarize." },
  { name: "outbound staff filing a State Farm claim is not a lead", want: "not_lead",
    from: "+15125005266", to: "+18007325246", cached: { direction: "outgoing" },
    summary: "The Legal Assistant initiated a new claim with State Farm. The claim is located in Texas." },
  { name: "outbound staff contacting State Farm IVR is not a lead", want: "not_lead",
    from: "+15125005266", to: "+18002527645", cached: { direction: "outgoing" },
    summary: "The caller is a legal assistant contacting State Farm regarding a new auto claim. The automated system provided options to report a new claim." },
  { name: "outbound follow-up on a client claim with State Farm is not outside practice", want: "not_lead",
    from: "+15125005266", to: "+18007325246", cached: { direction: "outgoing" },
    summary: "The Legal Assistant followed up with State Farm on the client's auto claim in Texas and identified themselves as an attorney." },
];

requireKey();
console.log(`Provider: ${activeProvider()}\n`);

let pass = 0;
const failures = [];

for (const c of CASES) {
  mod.setStub({ contactName: c.contactName, activeClient: c.activeClientNote, knownBusiness: c.knownBusiness });
  const payload = { data: { object: { summary: c.summary } } };
  const got = await mod.classifyLead(
    FIRM, payload, c.from || "+15124508938", c.to || LEADS_LINE, c.cached || null,
  );
  // Map the returned label back to the model's own vocabulary.
  const actual = got.isQualified ? "qualified_lead" : got.isLead ? "lead" : "not_lead";
  const ok = actual === c.want && (!c.bucket || got.bucket === c.bucket);
  ok ? pass++ : failures.push({ ...c, actual });
  console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}\n      want=${c.want} got=${actual} (label: ${got.label})`);
}

console.log(`\n${pass}/${CASES.length} passed`);
if (failures.length) {
  console.log("\nFailures:");
  for (const f of failures) console.log(`  - ${f.name}: wanted ${f.want}, got ${f.actual}`);
}
process.exit(failures.length ? 1 : 0);
