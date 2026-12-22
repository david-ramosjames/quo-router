import { clientFileLead, firstPhone, isFormLeadCard, submittedPhone } from "./lead-channel.js";

function leadPhoneE164(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

const website = [
  "WEBSITE LEAD TO CONTACT",
  "Mon, 21 Dec 2026 18:44:16 +0000",
  "New Case is Submitted - Ramos James Law",
  "",
  "Name",
  "",
  "Sample Lead",
  "",
  "Email",
  "",
  "sample@example.com",
  "",
  "Phone",
  "",
  "83255501001",
  "",
  "Comments",
  "",
  "A neighbor dog bit me.",
].join("\n");

const tenDigit = website.replace("83255501001", "5125550100");
const meta = "META FORM LEAD TO CONTACT\nName: Sample Lead\nPhone: +15125550100";

const checks = [
  ["submitted 11-digit", submittedPhone(website) === "83255501001"],
  ["11-digit is not US e164", firstPhone(website, leadPhoneE164) === null],
  ["form card", isFormLeadCard(website) === true],
  ["10-digit website", firstPhone(tenDigit, leadPhoneE164) === "+15125550100"],
  ["meta phone", firstPhone(meta, leadPhoneE164) === "+15125550100"],
  ["promoted client file", clientFileLead({ lead_status: "Promoted", signed_case: true }) === true],
  ["open intake lead", clientFileLead({ lead_status: "New", signed_case: false, case_id: null }) === false],
];

let failed = 0;
for (const [name, ok] of checks) {
  console.log(ok ? "ok" : "FAIL", name);
  if (!ok) failed += 1;
}
if (failed) process.exit(1);
