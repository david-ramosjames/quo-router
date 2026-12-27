export const CASE_TYPES = [
  "Auto Accident",
  "Commercial / 18 Wheeler",
  "Dog Bite",
  "Other Injury",
  "Pedestrian / Bicycle / Scooter",
  "Premises Liability",
  "Sexual Assault / Child Abuse",
  "Work Injury",
  "Wrongful Death",
  "Non-PI Legal Matter",
  "TBD",
];

export const CASE_TYPE_SCHEMA = {
  type: ["string", "null"],
  enum: [...CASE_TYPES, null],
  description: "The kind of legal matter the caller is asking about.",
};

export const CASE_TYPE_RULES = `case_type is the kind of legal matter the caller is asking the firm about. Judge it from what the caller says happened and what help they want.
- Auto Accident: a car, motorcycle, or other passenger-vehicle crash, including hit and run.
- Commercial / 18 Wheeler: a crash involving an 18-wheeler, tractor-trailer, or commercial truck.
- Pedestrian / Bicycle / Scooter: a person hurt while walking or riding a bicycle or scooter.
- Dog Bite: a person bitten or attacked by a dog or other animal.
- Premises Liability: a slip and fall, trip and fall, or injury from an unsafe property.
- Work Injury: an injury that happened at work.
- Sexual Assault / Child Abuse: sexual assault, rape, or abuse of a child.
- Wrongful Death: a death caused by someone else's negligence.
- Other Injury: a physical injury that fits none of those.
- Non-PI Legal Matter: a legal problem outside personal injury, such as criminal, immigration, family, divorce, custody, child support, employment discrimination, eviction, bankruptcy, fraud, traffic tickets, or a contract dispute.
- TBD: medical malpractice, or a crash with property damage and no injury. Use TBD only for those.
- null: the call does not say what the matter is.
Ignore examples staff or the AI assistant list when describing the firm's services, such as "if you were involved in a car accident or a slip and fall". Ignore an accident that is only mentioned in passing and is not the reason for the call.`;

export function knownCaseType(value) {
  const key = String(value ?? "").trim().toLowerCase();
  return CASE_TYPES.find((type) => type.toLowerCase() === key) ?? null;
}

/** Drop a staff pitch that lists several kinds of cases the firm handles. */
export function withoutServicePitch(text) {
  const kind = String.raw`(?:car accident|auto accident|truck accident|work(?:place)? injury|job injury|slip[\s-]*and[\s-]*fall|dog bite|accidente de (?:auto|carro)|accidente laboral)s?`;
  const list = new RegExp(String.raw`\b${kind}(?:\s*,\s*(?:or\s+|and\s+|o\s+|y\s+)?(?:an?\s+)?${kind}|\s+(?:or|o)\s+(?:an?\s+)?${kind})+`, "gi");
  return String(text || "").replace(list, " ");
}

const NON_PI = /\b(?:immigration|inmigraci[oó]n|divorce|divorcio|child support|child custody|custody and visitation|custody-related|criminal (?:defense|attorney|lawyer|law|case|matter|charges?)|family law|family (?:attorney|lawyer)|employment (?:attorney|lawyer|law|discrimination|matter)|wrongful termination|bankruptcy|eviction|probate|tenant'?s? rights|real estate)\b/i;

export function caseKindFromNarrative(text) {
  const body = withoutServicePitch(text);
  if (/\b(?:child abuse|sexual assault|molest)\b/i.test(body)) return "Sexual Assault / Child Abuse";
  if (/\bdog bite|bitten by (?:a |the )?(?:\w+ )?dog|attacked by (?:a |the )?(?:\w+ )?dogs?\b/i.test(body)) return "Dog Bite";
  if (/\bwrongful death\b/i.test(body)) return "Wrongful Death";
  if (/\b(?:medical malpractice|med\s*mal|surgical error)\b/i.test(body)) return "MedMal";
  if (/\bworkers?'?\s*comp(?:ensation)?\b/i.test(body)) return "Workers Comp";
  if (/\b(?:work(?:place)? (?:accident|injury)|injured at work)\b/i.test(body)) return "Work Injury";
  if (/\b(?:18-?\s*wheeler|tractor-?trailer|commercial truck|truck accident)\b/i.test(body)) return "Commercial / 18 Wheeler";
  if (/\b(?:pedestrian|bicycle|scooter)\b/i.test(body)) return "Pedestrian / Bicycle / Scooter";
  if (/\b(?:no injuries|property damage only)\b/i.test(body)) return "No Injuries / Property Damage";
  if (/\b(?:car accident|auto accident|rear-?ended|motorcycle|other driver|hit and run)\b/i.test(body)) return "Auto Accident";
  if (/\b(?:slip(?:ped)?[\s-]*and[\s-]*fall|premises liability|wet floor)\b/i.test(body)) return "Premises Liability";
  if (NON_PI.test(body)) return "Non-PI Legal Matter";
  if (/\b(?:injur(?:y|ed|ies)|hurt)\b/i.test(body)) return "Other Injury";
  return null;
}

/** The model's answer wins. Keywords only fill in when the model gave no case_type field. */
export function caseTypeFor(extracted, narrative) {
  if (extracted && Object.prototype.hasOwnProperty.call(extracted, "case_type")) {
    if (extracted.case_type == null || extracted.case_type === "") return null;
    const known = knownCaseType(extracted.case_type);
    if (known) return known;
  }
  return caseKindFromNarrative(narrative);
}
