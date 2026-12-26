// The Legal Assistant Quo login is shared. Jackie Alonzo and Roman Martinez
// are the people who use it. The seat name itself is not a screener.

const LEGAL_ASSISTANT_FIRST = new Set(["jackie", "roman"]);

export function isLegalAssistantSeat(name) {
  return /^legal assistant$/i.test(String(name || "").replace(/\s+/g, " ").trim());
}

function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "";
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function introducedAs(transcript, label) {
  const text = String(transcript || "");
  const name = String(label || "").trim();
  if (!text || name.length < 3) return false;
  const esc = escapeRegExp(name);
  const intro = new RegExp(
    `(?:this is|i(?:'m| am)|my name is|speaking(?: with)?|` +
      `hablas?\\s+con|le\\s+habla|mi\\s+nombre\\s+es|soy)\\s+${esc}\\b` +
      `|\\b${esc}\\s+(?:speaking|here)`,
    "i",
  );
  return intro.test(text);
}

/** Jackie and Roman, and only when that first name belongs to one person. */
export function legalAssistantPeople(staff) {
  const people = [];
  for (const person of staff || []) {
    const first = firstName(person?.name).toLowerCase();
    if (!LEGAL_ASSISTANT_FIRST.has(first)) continue;
    const same = (staff || []).filter((other) => firstName(other?.name).toLowerCase() === first);
    if (same.length !== 1) continue;
    people.push(person);
  }
  return people;
}

/** The person who introduced themselves on a Legal Assistant call. */
export function legalAssistantFromTranscript(transcript, staff) {
  const hits = legalAssistantPeople(staff).filter(
    (person) => introducedAs(transcript, person.name) || introducedAs(transcript, firstName(person.name)),
  );
  return hits.length === 1 ? hits[0].name : null;
}
