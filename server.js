import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import dns from "node:dns";
import { fileURLToPath } from "url";
import { absorbLeadChannel, nextSequence, phoneSignedRecently } from "./lead-channel.js";
import { loadStaffDirectory, matchStaff, staffPromptLine } from "./staff-directory.js";
import { isLegalAssistantSeat, legalAssistantFromTranscript, legalAssistantPeople } from "./shared-seat.js";
import { CASE_TYPE_RULES, CASE_TYPE_SCHEMA, caseKindFromNarrative, caseTypeFor, knownCaseType } from "./case-type.js";
import {
  normalizePhoneStaff,
  parsePhoneStaffText,
  formatPhoneStaffText,
  markPhoneStaffOnCall,
  clearSlackOnCallStatus,
  startAnswerWatch,
  stopAnswerWatch,
  attachAvailabilityToNotice,
  ensureAvailabilityTable,
  queryAvailabilityMisses,
  phoneStaffStatusSummary,
  snapshotPhoneStaffAvailability,
  resolveLiveOnCallIds,
  shouldSkipAvailableMissed,
  findAllPhoneStaffByQuoUser,
  hoursAreConfigured,
  isCoveringNow,
} from "./phone-staff.js";
import {
  normalizeCallbackEscalation,
  isBusinessHours,
  nextLeadCallsAssignees,
  nextLegalAssistantAssignees,
  nextWebformAssignees,
  nextOffHoursAssignees,
  formatCallbackRequest,
  formatOffHoursCallbackRequest,
  formatManagerEscalation,
  replyMeansStop,
  replyMeansBusy,
  reactionMeansStop,
  bumpRotation,
  WEBFORM_ESCALATION_INTERVAL_SECONDS,
} from "./callback-escalation.js";

// Prefer IPv4 when resolving hostnames. Some hosts (e.g. Railway) have no
// outbound IPv6 route, and Node 18+ returns DNS results verbatim — so a
// dual-stack host like Supabase's pooler can resolve to an unreachable IPv6
// address (ENETUNREACH). Preferring IPv4 avoids that; all our upstreams
// (Slack, Quo, Anthropic, Supabase pooler) are reachable over IPv4.
dns.setDefaultResultOrder("ipv4first");

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json());

// === Globals (shared across firms) ===
const PORT = process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
// OpenAI wins when both are set, so switching providers is one env var. Model
// names are overridable — the defaults are the cheap ones these calls need.
const LLM_PROVIDER = OPENAI_API_KEY ? "openai" : ANTHROPIC_API_KEY ? "anthropic" : null;
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-6-luna";
const OPENAI_REASONING_EFFORT = process.env.OPENAI_REASONING_EFFORT || "low";
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001";
const DEFAULT_FIRM_ID = process.env.DEFAULT_FIRM_ID || "ramosjames";

const CACHE_TTL = 10 * 60 * 1000;
const CONTACTS_REFRESH_INTERVAL = 60 * 60 * 1000;
const QUO_USERS_REFRESH_INTERVAL = 30 * 60 * 1000;
const SLACK_CHANNELS_REFRESH_INTERVAL = 15 * 60 * 1000;
const SLACK_USERS_REFRESH_INTERVAL = 30 * 60 * 1000;
const CASE_STATUS_REFRESH_INTERVAL = 30 * 60 * 1000;
const CALL_CHECK_DELAY_MS = 185 * 1000;

// Calls shorter than this threshold (in seconds) should not stop the SMS follow-up flow.
// Short calls (<2 minutes): SMS follow-up continues (sequence preserved).
// Long calls (≥2 minutes): SMS follow-up stops automatically (sequence changes to "needs_info").
const SHORT_CALL_THRESHOLD_SECONDS = 120; // 2 minutes

// === Firm Registry ===
const firms = new Map(); // firmId -> Firm object

function loadFirmConfigFile() {
  const inline = process.env.FIRMS_CONFIG;
  if (inline) {
    try {
      return JSON.parse(inline);
    } catch (err) {
      console.error("[firms] FIRMS_CONFIG env var is not valid JSON:", err.message);
    }
  }
  const configPath = path.join(__dirname, "firms.json");
  if (fs.existsSync(configPath)) {
    try {
      return JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (err) {
      console.error("[firms] firms.json is not valid JSON:", err.message);
    }
  }
  return null;
}

// Per-firm secret/credential fields. `key` is BOTH the env-var suffix
// (FIRM_<ID>_<key>) and the key used in the stored-secrets object.
const SECRET_FIELDS = [
  { key: "QUO_API_KEY", label: "Quo API Key", secret: true },
  { key: "SLACK_BOT_TOKEN", label: "Slack Bot Token", secret: true },
  { key: "SLACK_USER_TOKEN", label: "Slack User Token (admin xoxp- for On a call status)", secret: true },
  { key: "SLACK_TEXT_MESSAGES_WEBHOOK_URL", label: "#text-messages webhook", secret: true },
  { key: "SLACK_MISSED_CALLS_WEBHOOK_URL", label: "#missed-calls webhook", secret: true },
  { key: "SLACK_HUMAN_CALLS_WEBHOOK_URL", label: "#human-calls webhook", secret: true },
  { key: "SLACK_SONA_CALLS_WEBHOOK_URL", label: "#sona-calls webhook", secret: true },
  { key: "SLACK_LEAD_CALLS_WEBHOOK_URL", label: "#lead-calls webhook", secret: true },
  { key: "SLACK_LEGAL_ASSISTANT_WEBHOOK_URL", label: "#legalassistant-phone webhook", secret: true },
  { key: "SLACK_LEAD_CALLS_CHANNEL_ID", label: "#lead-calls channel ID", secret: false },
  { key: "SLACK_LEGAL_ASSISTANT_CHANNEL_ID", label: "#legalassistant-phone channel ID", secret: false },
  { key: "CASE_DB_URL", label: "Case DB connection string (Supabase Postgres, optional)", secret: true, revealable: true },
  { key: "EMAIL_WEBHOOK_TOKEN", label: "Inbound email webhook token (optional)", secret: true },
  { key: "REPORT_API_TOKEN", label: "Report API token (quo-lead-review / daily reports)", secret: true },
];

// Resolve a firm's credentials with precedence: FIRM_<ID>_<key> env var wins,
// then legacy un-prefixed env (default firm only), then UI-stored secrets.
// Env always wins so an existing env-based deployment can never be overridden
// by a value saved through the admin UI.
// Env-var prefixes for a firmId. Hyphens become underscores (Railway/POSIX
// friendly); the hyphenated form is still checked so older names keep working.
function firmEnvNames(firmId, key) {
  const upper = firmId.toUpperCase();
  const names = [`FIRM_${upper.replace(/-/g, "_")}_${key}`];
  if (upper.includes("-")) names.push(`FIRM_${upper}_${key}`);
  return names;
}

function envHasFirmSecret(firmId, key) {
  return firmEnvNames(firmId, key).some((name) => process.env[name]);
}

function pickSecretValue(firmId, storedSecrets, key) {
  for (const name of firmEnvNames(firmId, key)) {
    if (process.env[name]) return process.env[name];
  }
  const legacyOk = firmId === DEFAULT_FIRM_ID
    && !envHasFirmSecret(firmId, "QUO_API_KEY")
    && !envHasFirmSecret(firmId, "SLACK_BOT_TOKEN");
  if (legacyOk && process.env[key]) return process.env[key];
  return (storedSecrets && storedSecrets[key]) || null;
}

function resolveFirmSecrets(firmId, storedSecrets) {
  const pick = (key) => pickSecretValue(firmId, storedSecrets, key);
  return {
    slackLeadCallsChannelId: pick("SLACK_LEAD_CALLS_CHANNEL_ID"),
    slackLegalAssistantChannelId: pick("SLACK_LEGAL_ASSISTANT_CHANNEL_ID"),
    quoApiKey: pick("QUO_API_KEY"),
    slackBotToken: pick("SLACK_BOT_TOKEN"),
    slackUserToken: pick("SLACK_USER_TOKEN"),
    caseDbUrl: pick("CASE_DB_URL"),
    emailWebhookToken: pick("EMAIL_WEBHOOK_TOKEN"),
    reportApiToken: pick("REPORT_API_TOKEN"),
    slackWebhooks: {
      textMessages: pick("SLACK_TEXT_MESSAGES_WEBHOOK_URL"),
      missedCalls: pick("SLACK_MISSED_CALLS_WEBHOOK_URL"),
      humanCalls: pick("SLACK_HUMAN_CALLS_WEBHOOK_URL"),
      sonaCalls: pick("SLACK_SONA_CALLS_WEBHOOK_URL"),
      leadCalls: pick("SLACK_LEAD_CALLS_WEBHOOK_URL"),
      legalAssistant: pick("SLACK_LEGAL_ASSISTANT_WEBHOOK_URL"),
    },
  };
}

// For the admin UI: report where each credential comes from without leaking it.
// Returns { <key>: "env" | "stored" | null }.
function secretSources(firmId, storedSecrets) {
  const legacyOk = firmId === DEFAULT_FIRM_ID
    && !envHasFirmSecret(firmId, "QUO_API_KEY")
    && !envHasFirmSecret(firmId, "SLACK_BOT_TOKEN");
  const out = {};
  for (const { key } of SECRET_FIELDS) {
    if (envHasFirmSecret(firmId, key)) out[key] = "env";
    else if (legacyOk && process.env[key]) out[key] = "env";
    else if (storedSecrets && storedSecrets[key]) out[key] = "stored";
    else out[key] = null;
  }
  return out;
}

// Normalize the case-status config from a firm's config object.
// caseStatusQuery: SQL returning columns aliased (case_number, status).
// caseClosedValues: lowercased status strings that mean "closed/archived".
function normalizeCaseStatusConfig(config) {
  const raw = config.caseStatusConfig || {};
  const query = typeof raw.query === "string" ? raw.query.trim() : "";
  let closed = raw.closedValues;
  if (!Array.isArray(closed)) closed = ["archived"];
  closed = closed.map((v) => String(v).toLowerCase().trim()).filter(Boolean);
  // How long after a case closes before a message from that former client is
  // treated as a possible NEW matter (and alerted into #lead-calls). Before
  // that, they're most likely still following up on the case just closed.
  let closedGraceDays = parseInt(raw.closedGraceDays, 10);
  if (!Number.isFinite(closedGraceDays) || closedGraceDays < 0) closedGraceDays = 21;
  return { query, closedValues: closed.length ? closed : ["archived"], closedGraceDays };
}

// Intake extraction config. When enabled, qualified-lead call summaries are
// parsed into structured intake data and written to `table` in the case DB
// (CASE_DB_URL), with a Slack confirmation to notifyChannelId.
function normalizeIntakeConfig(config) {
  const raw = config.intakeConfig || {};
  const table = typeof raw.table === "string" && raw.table.trim() ? raw.table.trim() : "public.intakes";
  const interactionsTable = typeof raw.interactionsTable === "string" && raw.interactionsTable.trim()
    ? raw.interactionsTable.trim() : "public.intake_interactions";
  const notifyChannelId = typeof raw.notifyChannelId === "string" ? raw.notifyChannelId.trim() : "";
  // Base URL of the intake app (e.g. https://rjl-docket-flow.vercel.app). Slack
  // notifications link to <appUrl>/intakes/<call_id> instead of the raw Quo call.
  const appUrl = typeof raw.appUrl === "string" ? raw.appUrl.trim().replace(/\/+$/, "") : "";
  let followUpHours = parseInt(raw.followUpHours, 10);
  if (!Number.isFinite(followUpHours) || followUpHours <= 0) followUpHours = 72;
  // What to do with an inbound email we can't tie to an existing intake:
  // "alert" (default) posts to Slack for a human; "create" opens a new intake.
  const emailUnmatched = raw.emailUnmatched === "create" ? "create" : "alert";
  // Slack noise control for email-sourced updates:
  //   all    — notify on every merge/creation (default)
  //   errors — only when an email can't be matched (needs a human)
  //   off    — never notify
  const emailNotify = ["errors", "off"].includes(raw.emailNotify) ? raw.emailNotify : "all";
  return { enabled: !!raw.enabled, table, interactionsTable, notifyChannelId, appUrl, followUpHours, emailUnmatched, emailNotify };
}

function makeFirm(firmId, config, storedSecrets = {}) {
  return {
    id: firmId,
    name: config.name || firmId,
    practiceArea: config.practiceArea || "personal injury",
    phoneLines: config.phoneLines || {},
    leadThreadTagUsers: config.leadThreadTagUsers || [],
    // Subset of staff whose main job is answering the phone. Used for Slack
    // "On a call" status + availability tagging on missed/Sona calls.
    phoneStaff: normalizePhoneStaff(config),
    // Slack app/bot to tag when a client asks for a call back. Accepts an App ID
    // (A…, resolved to the bot's member id via users.list) or a member id directly.
    callbackBotId: (config.callbackBotId || "").trim(),
    callbackEscalation: normalizeCallbackEscalation(config.callbackEscalation || {}),
    // Listed phone lines are the allowlist. Uncheck in admin only if this
    // firm's Quo account should post every number, including other tenants.
    restrictToPhoneLines: config.restrictToPhoneLines !== false,
    caseStatusConfig: normalizeCaseStatusConfig(config),
    intakeConfig: normalizeIntakeConfig(config),
    storedSecrets: storedSecrets || {},
    ...resolveFirmSecrets(firmId, storedSecrets),
    // Per-firm state
    contactsCache: new Map(),
    contactCompanyCache: new Map(),
    quoUsersCache: new Map(),
    slackChannels: new Map(),
    slackUsers: new Map(),
    slackBots: new Map(), // app id (A…) and bot name → bot member id (U…)
    callCache: new Map(),
    pendingCallChecks: new Map(),
    resolvedCalls: new Set(),
    caseStatusCache: new Map(), // caseNumber(string) -> status(string, lowercased)
    followUpWindows: new Map(), // phoneLast10 -> { intakeCallId, expiresAt }
    pendingCallbacks: new Map(), // phoneLast10 -> { callId, expiresAt }
    onCallByCallId: new Map(), // callId -> Map(slackUserId -> entry) (multi-party safe)
    // External phone last-10 → { at, callId } when staff answered — transfer
    // rings for the same client shortly after should not count Available Missed.
    recentStaffAnswers: new Map(),
    answerWatchTimers: new Map(), // callId -> timeout id
    callbackEscalations: new Map(), // key -> pending escalation job
    callbackRotation: 0,
  };
}

const RECENT_STAFF_ANSWER_MS = 3 * 60_000;

function rememberStaffAnsweredPhone(firm, phone, callId = null) {
  const key = phoneLast10(phone);
  if (!firm || !key) return;
  if (!firm.recentStaffAnswers) firm.recentStaffAnswers = new Map();
  firm.recentStaffAnswers.set(key, { at: Date.now(), callId: callId || null });
  // Opportunistic prune so the map cannot grow without bound.
  if (firm.recentStaffAnswers.size > 200) {
    const cutoff = Date.now() - RECENT_STAFF_ANSWER_MS;
    for (const [k, v] of firm.recentStaffAnswers) {
      if (!v?.at || v.at < cutoff) firm.recentStaffAnswers.delete(k);
    }
  }
}

function recentStaffAnswerForPhone(firm, phone) {
  const key = phoneLast10(phone);
  if (!firm?.recentStaffAnswers || !key) return false;
  const entry = firm.recentStaffAnswers.get(key);
  if (!entry?.at) return false;
  if (Date.now() - entry.at > RECENT_STAFF_ANSWER_MS) {
    firm.recentStaffAnswers.delete(key);
    return false;
  }
  return true;
}

// Recompute a firm's derived credential fields in place (after its stored
// secrets change) without discarding caches or pending timers.
function applyFirmSecrets(firm) {
  Object.assign(firm, resolveFirmSecrets(firm.id, firm.storedSecrets));
}

function registerFirms() {
  const config = loadFirmConfigFile();
  if (config && typeof config === "object") {
    for (const [firmId, firmConfig] of Object.entries(config)) {
      if (firmId.startsWith("_")) continue; // skip _docs, _comment, etc.
      const firm = makeFirm(firmId, firmConfig || {});
      firm.source = "file";
      firms.set(firmId, firm);
      if (!firm.slackBotToken && !firm.slackWebhooks.leadCalls) {
        console.warn(`[firms] "${firmId}" has no Slack credentials yet — posts wait until Postgres or FIRM_${firmId.toUpperCase().replace(/-/g, "_")}_* env vars load`);
      }
    }
  }
  // Legacy fallback: if no firms.json/FIRMS_CONFIG, synthesize a default firm from legacy env vars
  if (firms.size === 0 && process.env.QUO_API_KEY) {
    console.warn(`[firms] No firms.json found — synthesizing "${DEFAULT_FIRM_ID}" from legacy env vars`);
    const legacyFirm = makeFirm(DEFAULT_FIRM_ID, {
      name: "Ramos James Law",
      practiceArea: "personal injury",
      phoneLines: {
        "+15125373369": "RJL Main Line",
        "+19563137771": "RGV Number",
        "+15126010647": "Intake",
        "+15125005266": "RJL Outbound",
        "+15126300907": "RJL Transfers",
      },
      leadThreadTagUsers: ["U026P9FUKHC", "U0ANAJK56LD"],
    });
    legacyFirm.source = "file";
    firms.set(DEFAULT_FIRM_ID, legacyFirm);
  }
  const summary = Array.from(firms.entries()).map(([id, f]) => `${id} (${f.name})`).join(", ");
  console.log(`[firms] Registered ${firms.size} firm(s): ${summary || "(none)"}`);
}

function getFirm(firmId) {
  return firms.get(firmId) || null;
}

// === Firm Persistence (Postgres) ===
// New firms added via the admin UI are stored in Postgres so they survive
// redeploys. The default firm (ramosjames) is NOT stored here — it comes from
// the committed firms.json and its config path is unchanged. If DATABASE_URL is
// not set, the router falls back to writing firms.json on disk (ephemeral on
// most hosts), so the existing single-firm setup keeps working with no DB.

const DATABASE_URL = process.env.DATABASE_URL;
let pgPool = null;

// Optional encryption at rest for UI-stored credentials. If SECRET_ENCRYPTION_KEY
// is set, stored secrets are AES-256-GCM encrypted before they touch the DB, so a
// database dump alone can't reveal them. Without it, secrets are stored as
// plaintext JSON (still behind the DB's own access controls).
const SECRET_KEY = process.env.SECRET_ENCRYPTION_KEY
  ? crypto.scryptSync(process.env.SECRET_ENCRYPTION_KEY, "quo-router-secret-salt", 32)
  : null;

function encryptSecrets(obj) {
  const json = JSON.stringify(obj || {});
  if (!SECRET_KEY) return json; // plaintext fallback
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", SECRET_KEY, iv);
  const ct = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

function decryptSecrets(str) {
  if (!str) return {};
  if (!str.startsWith("enc:")) {
    try { return JSON.parse(str); } catch { return {}; }
  }
  if (!SECRET_KEY) {
    console.error("[secrets] A firm's secrets are encrypted but SECRET_ENCRYPTION_KEY is not set — cannot decrypt");
    return {};
  }
  try {
    const [, , ivB, tagB, ctB] = str.split(":");
    const decipher = crypto.createDecipheriv("aes-256-gcm", SECRET_KEY, Buffer.from(ivB, "base64"));
    decipher.setAuthTag(Buffer.from(tagB, "base64"));
    const pt = Buffer.concat([decipher.update(Buffer.from(ctB, "base64")), decipher.final()]);
    return JSON.parse(pt.toString("utf8"));
  } catch (err) {
    console.error("[secrets] Failed to decrypt stored secrets:", err.message);
    return {};
  }
}

async function initFirmStore() {
  if (!DATABASE_URL) {
    console.warn("[db] DATABASE_URL not set — new firms persist to firms.json only (ephemeral on most hosts)");
    return;
  }
  try {
    const pg = await import("pg");
    const { Pool } = pg.default || pg;
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
      connectionTimeoutMillis: 8000,
    });
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS firms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        practice_area TEXT NOT NULL DEFAULT 'personal injury',
        phone_lines JSONB NOT NULL DEFAULT '{}'::jsonb,
        lead_thread_tag_users JSONB NOT NULL DEFAULT '[]'::jsonb,
        secrets TEXT,
        restrict_to_phone_lines BOOLEAN NOT NULL DEFAULT false,
        callback_bot_id TEXT,
        case_status_config JSONB NOT NULL DEFAULT '{}'::jsonb,
        intake_config JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    // Migrate older tables that predate newer columns.
    await pgPool.query(`ALTER TABLE firms ADD COLUMN IF NOT EXISTS secrets TEXT`);
    await pgPool.query(`ALTER TABLE firms ADD COLUMN IF NOT EXISTS restrict_to_phone_lines BOOLEAN NOT NULL DEFAULT false`);
    await pgPool.query(`ALTER TABLE firms ADD COLUMN IF NOT EXISTS case_status_config JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await pgPool.query(`ALTER TABLE firms ADD COLUMN IF NOT EXISTS intake_config JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await pgPool.query(`ALTER TABLE firms ADD COLUMN IF NOT EXISTS callback_bot_id TEXT`);
    await pgPool.query(`ALTER TABLE firms ADD COLUMN IF NOT EXISTS phone_staff JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pgPool.query(`ALTER TABLE firms ADD COLUMN IF NOT EXISTS callback_escalation JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await ensureAvailabilityTable(pgPool);
    console.log(`[db] Connected to Postgres and ensured firms table exists${SECRET_KEY ? " (secret encryption ON)" : " (secrets stored as plaintext — set SECRET_ENCRYPTION_KEY to encrypt)"}`);
  } catch (err) {
    console.error("[db] Failed to initialize Postgres — falling back to firms.json:", err.message);
    if (pgPool) {
      try { await pgPool.end(); } catch { /* ignore */ }
    }
    pgPool = null;
  }
}

let firmStoreRetry = null;
function scheduleFirmStoreRetry() {
  if (firmStoreRetry || pgPool || !DATABASE_URL) return;
  firmStoreRetry = setTimeout(async () => {
    firmStoreRetry = null;
    const known = new Set(firms.keys());
    const waiting = [...firms.values()]
      .filter((f) => !f.slackBotToken && !f.slackWebhooks.leadCalls)
      .map((f) => f.id);
    await initFirmStore();
    if (!pgPool) {
      scheduleFirmStoreRetry();
      return;
    }
    await loadFirmsFromDb();
    for (const firm of firms.values()) {
      if (!known.has(firm.id) || waiting.includes(firm.id)) {
        loadFirmCaches(firm).catch((err) =>
          console.error(`[${firm.id}][startup] Cache load error:`, err.message)
        );
      }
    }
  }, 30000);
}

function rowToConfig(row) {
  return {
    name: row.name,
    practiceArea: row.practice_area,
    phoneLines: row.phone_lines || {},
    leadThreadTagUsers: row.lead_thread_tag_users || [],
    phoneStaff: row.phone_staff || [],
    restrictToPhoneLines: row.restrict_to_phone_lines !== false,
    callbackBotId: row.callback_bot_id || "",
    callbackEscalation: row.callback_escalation || {},
    caseStatusConfig: row.case_status_config || {},
    intakeConfig: row.intake_config || {},
  };
}

async function loadFirmsFromDb() {
  if (!pgPool) return 0;
  try {
    const { rows } = await pgPool.query("SELECT * FROM firms ORDER BY id");
    let added = 0;
    for (const row of rows) {
      if (row.id.startsWith("_")) continue;
      const secrets = decryptSecrets(row.secrets);
      const dbConfig = rowToConfig(row);
      const existing = firms.get(row.id);
      // Overlay DB config onto a firms.json stub so Slack secrets survive a
      // Postgres blip without dropping the firm (or its pending timers).
      if (existing) {
        const base = {
          name: existing.name,
          practiceArea: existing.practiceArea,
          phoneLines: existing.phoneLines,
          leadThreadTagUsers: existing.leadThreadTagUsers,
          phoneStaff: existing.phoneStaff,
          restrictToPhoneLines: existing.restrictToPhoneLines,
          callbackBotId: existing.callbackBotId,
          callbackEscalation: existing.callbackEscalation,
          caseStatusConfig: existing.caseStatusConfig,
          intakeConfig: existing.intakeConfig,
        };
        const merged = { ...base, ...dbConfig };
        if (!dbConfig.phoneLines || Object.keys(dbConfig.phoneLines).length === 0) {
          merged.phoneLines = base.phoneLines || {};
        }
        if (!Array.isArray(dbConfig.phoneStaff) || dbConfig.phoneStaff.length === 0) {
          merged.phoneStaff = base.phoneStaff || [];
        }
        existing.name = merged.name;
        existing.practiceArea = merged.practiceArea;
        existing.phoneLines = merged.phoneLines;
        existing.leadThreadTagUsers = merged.leadThreadTagUsers;
        existing.phoneStaff = normalizePhoneStaff(merged);
        existing.restrictToPhoneLines = merged.restrictToPhoneLines;
        existing.callbackBotId = merged.callbackBotId;
        existing.callbackEscalation = normalizeCallbackEscalation(merged.callbackEscalation || {});
        existing.caseStatusConfig = merged.caseStatusConfig;
        existing.intakeConfig = merged.intakeConfig;
        existing.storedSecrets = { ...(existing.storedSecrets || {}), ...secrets };
        applyFirmSecrets(existing);
        existing.source = "db";
        continue;
      }
      const firm = makeFirm(row.id, dbConfig, secrets);
      firm.source = "db";
      firms.set(row.id, firm);
      added++;
    }
    console.log(`[db] Loaded ${rows.length} firm row(s) from Postgres (${added} new)`);
    return added;
  } catch (err) {
    console.error("[db] Error loading firms from Postgres:", err.message);
    return 0;
  }
}

async function saveFirmToDb(id, config, storedSecrets) {
  if (!pgPool) return false;
  await pgPool.query(
    `INSERT INTO firms (id, name, practice_area, phone_lines, lead_thread_tag_users, phone_staff, secrets, restrict_to_phone_lines, case_status_config, intake_config, callback_bot_id, callback_escalation, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9::jsonb, $10::jsonb, $11, $12::jsonb, now())
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       practice_area = EXCLUDED.practice_area,
       phone_lines = EXCLUDED.phone_lines,
       lead_thread_tag_users = EXCLUDED.lead_thread_tag_users,
       phone_staff = EXCLUDED.phone_staff,
       secrets = EXCLUDED.secrets,
       restrict_to_phone_lines = EXCLUDED.restrict_to_phone_lines,
       case_status_config = EXCLUDED.case_status_config,
       intake_config = EXCLUDED.intake_config,
       callback_bot_id = EXCLUDED.callback_bot_id,
       callback_escalation = EXCLUDED.callback_escalation,
       updated_at = now()`,
    [
      id,
      config.name,
      config.practiceArea,
      JSON.stringify(config.phoneLines || {}),
      JSON.stringify(config.leadThreadTagUsers || []),
      JSON.stringify(normalizePhoneStaff(config)),
      encryptSecrets(storedSecrets || {}),
      !!config.restrictToPhoneLines,
      JSON.stringify(normalizeCaseStatusConfig(config)),
      JSON.stringify(normalizeIntakeConfig(config)),
      config.callbackBotId || null,
      JSON.stringify(normalizeCallbackEscalation(config.callbackEscalation || {})),
    ],
  );
  return true;
}

async function deleteFirmFromDb(id) {
  if (!pgPool) return false;
  await pgPool.query("DELETE FROM firms WHERE id = $1", [id]);
  return true;
}

// Persist a new firm to firms.json on disk (fallback when no DATABASE_URL).
function saveFirmToDisk(id, config) {
  const configPath = path.join(__dirname, "firms.json");
  let onDisk = {};
  if (fs.existsSync(configPath)) {
    onDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
  }
  onDisk[id] = config;
  fs.writeFileSync(configPath, JSON.stringify(onDisk, null, 2) + "\n");
}

function deleteFirmFromDisk(id) {
  const configPath = path.join(__dirname, "firms.json");
  if (!fs.existsSync(configPath)) return;
  const onDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!(id in onDisk)) return;
  delete onDisk[id];
  fs.writeFileSync(configPath, JSON.stringify(onDisk, null, 2) + "\n");
}

// Cancel all pending fallback timers for a firm (used when a firm is removed,
// so a scheduled call-check can't fire against a detached firm object).
function teardownFirm(firm) {
  for (const tid of firm.pendingCallChecks.values()) clearTimeout(tid);
  firm.pendingCallChecks.clear();
  firm.resolvedCalls.clear();
  for (const tid of firm.answerWatchTimers?.values() || []) clearTimeout(tid);
  firm.answerWatchTimers?.clear();
  for (const job of firm.callbackEscalations?.values() || []) {
    if (job?.timer) clearTimeout(job.timer);
  }
  firm.callbackEscalations?.clear();
}

// === Firm-agnostic Utilities ===

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// fetch with retry on transient failures: network errors (fetch throws), HTTP
// 429, and 5xx (e.g. OpenPhone's Cloudflare 522 origin timeouts). Respects
// Retry-After; otherwise exponential backoff. Returns the final Response, or
// throws if the network error persists past all attempts.
async function fetchWithRetry(url, options = {}, { attempts = 4, label = "fetch" } = {}) {
  for (let i = 0; ; i++) {
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      if (i >= attempts - 1) throw err;
      const backoff = (2 ** i) * 2000;
      console.warn(`[${label}] ${err.message} — retrying in ${backoff / 1000}s (attempt ${i + 1}/${attempts})`);
      await sleep(backoff);
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && i < attempts - 1) {
      const retryAfter = parseInt(res.headers.get("retry-after") || "0", 10);
      const backoff = retryAfter > 0 ? retryAfter * 1000 : (2 ** i) * 2000;
      console.warn(`[${label}] HTTP ${res.status} — retrying in ${backoff / 1000}s (attempt ${i + 1}/${attempts})`);
      await sleep(backoff);
      continue;
    }
    return res;
  }
}

function safe(val) {
  if (val === null || val === undefined) return "N/A";
  if (Array.isArray(val)) return val.join(" ") || "N/A";
  return String(val).trim() || "N/A";
}

function normalizePhone(phone) {
  if (!phone) return "";
  return phone.replace(/\D/g, "");
}

function extractField(payload, ...paths) {
  for (const path of paths) {
    const parts = path.split(".");
    let current = payload;
    for (const part of parts) {
      if (current == null) break;
      current = current[part];
    }
    if (current !== null && current !== undefined && current !== "") {
      return current;
    }
  }
  return null;
}

function extractText(payload) {
  const summary = extractField(payload, "data.object.summary", "data.summary", "summary") || "";
  const transcript = extractField(payload, "data.object.transcript", "data.transcript", "transcript") || "";
  const body = extractField(payload, "data.object.body", "data.body", "body") || "";
  const parts = [summary, transcript, body].map((v) =>
    Array.isArray(v) ? v.join(" ") : String(v)
  );
  // Trim: joining three empty fields yields "  ", which is truthy and would slip
  // past empty-checks and get sent to the LLM as an empty prompt.
  return parts.join(" ").toLowerCase().trim();
}

function lastTenDigits(phone) {
  if (!phone) return "";
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

// Does this number match one of the firm's configured phone lines? Compares on
// last-10-digits so small formatting differences (missing country code) still match.
function isOwnLine(firm, number) {
  if (!number) return false;
  if (firm.phoneLines[number]) return true; // exact
  const target = lastTenDigits(number);
  if (!target) return false;
  for (const line of Object.keys(firm.phoneLines)) {
    if (lastTenDigits(line) === target) return true;
  }
  return false;
}

// Listed phone lines are the allowlist. An event is skipped unless `from` or
// `to` matches a configured line — including leftover webhooks for another
// tenant's numbers. Returns true if the event should be SKIPPED.
function blockedByPhoneLineFilter(firm, from, to) {
  if (!Object.keys(firm.phoneLines || {}).length) return false;
  return !isOwnLine(firm, from) && !isOwnLine(firm, to);
}

/** Firm line → firm line (e.g. Main → RJL Transfers). Not a client miss. */
function isInternalFirmLineCall(firm, from, to) {
  return isOwnLine(firm, from) && isOwnLine(firm, to);
}

function firmLineLabelFor(firm, number) {
  if (!number) return null;
  if (firm.phoneLines?.[number]) return firm.phoneLines[number];
  const target = lastTenDigits(number);
  if (!target) return null;
  for (const [line, label] of Object.entries(firm.phoneLines || {})) {
    if (lastTenDigits(line) === target) return label;
  }
  return null;
}

function insertMentionsAfterTitle(text, userIds) {
  if (!userIds || userIds.length === 0) return text;
  const mentions = userIds.map((id) => `<@${id}>`).join(" ");
  const nlIdx = text.indexOf("\n");
  if (nlIdx === -1) return `${text}\n${mentions}`;
  return `${text.slice(0, nlIdx)}\n${mentions}${text.slice(nlIdx)}`;
}

function extractCaseNumber(contactName) {
  if (!contactName) return null;
  const matches = contactName.match(/\b\d{3,5}\b/g);
  if (!matches || matches.length === 0) return null;
  return matches.reduce((max, num) => (Number(num) > Number(max) ? num : max));
}

// --- Spanish detection + translation ---
const SPANISH_WORDS = [
  "hola", "gracias", "por favor", "buenos", "buenas", "días", "tardes", "noches",
  "cómo", "está", "estoy", "llamar", "llamando", "accidente", "abogado", "número",
  "necesito", "ayuda", "puede", "quiero", "tiene", "cuando", "donde", "porque",
  "también", "pero", "para", "como", "desde", "sobre", "entre", "después",
  "antes", "aquí", "ahora", "muy", "más", "menos", "mejor", "usted",
  "nosotros", "ellos", "mensaje", "teléfono", "oficina", "caso",
];

function isSpanish(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  const hasSpecialChars = /[áéíóúñ¿¡ü]/.test(lower);
  const wordCount = SPANISH_WORDS.filter((w) => lower.includes(w)).length;
  return hasSpecialChars || wordCount >= 2;
}

const LANGUAGE_CALL_MIN_SECONDS = 60;

/** Quo answered calls under 60s are often VMs — skip. Longer calls set en/es from the spoken text. */
function preferredLanguageFromCall(summary, transcript, durationSeconds) {
  if (durationSeconds != null && durationSeconds < LANGUAGE_CALL_MIN_SECONDS) return null;
  const spoken = [transcript, summary].filter(Boolean).join("\n").trim();
  if (spoken.length < 40) return null;
  return isSpanish(spoken) ? "es" : "en";
}

function preferredLanguageFromSlackText(text) {
  const body = String(text || "");
  const labeled = body.match(/(?:^|\n)\s*>?\s*\*?\s*Language\s*:?\s*\*?\s*([^\n*]+)/i)?.[1]?.trim() || "";
  if (/^(spanish|español|espanol)\b/i.test(labeled)) return "es";
  if (/^(english|inglés|ingles)\b/i.test(labeled)) return "en";
  if (/¿(?:qu[eé]|su|usted|tiene|quiere|cu[aá]ndo)|tipo de accidente|c[oó]mo se enter[oó]|referido por/i.test(body)
      && !/what type of accident|were you responsible|when did the accident occur/i.test(body)) {
    return "es";
  }
  if (/what type of accident|were you responsible|when did the accident occur|were you injured/i.test(body)
      && !/¿(?:qu[eé]|su|usted)|tipo de accidente/i.test(body)) {
    return "en";
  }
  const tracker = body.match(/To:\s*\*(?:<[^|>]*\|)?\s*([^*<>\n]+?)\s*>?\s*\*/i)?.[1]?.replace(/\s+/g, " ").trim() || "";
  if (/call\s*ads?/i.test(tracker)) {
    if (/(?:^|[\s\-_/(])ES(?:$|[\s\-_)/])/i.test(tracker) || /\bESPA[NÑ]OL\b/i.test(tracker)) return "es";
    if (/(?:^|[\s\-_/(])EN(?:$|[\s\-_)/])/i.test(tracker) || /\bENGLISH\b/i.test(tracker)) return "en";
  }
  return null;
}

// Google's translate_a/single is the undocumented endpoint the Translate widget
// uses — free, but rate-limited and frequently blocked from datacenter IPs, so
// it fails intermittently. Fall back to the configured LLM (OpenAI here).
async function translateViaGoogle(text) {
  const url = new URL("https://translate.googleapis.com/translate_a/single");
  url.searchParams.set("client", "gtx");
  url.searchParams.set("sl", "es");
  url.searchParams.set("tl", "en");
  url.searchParams.set("dt", "t");
  url.searchParams.set("q", text);
  const res = await fetch(url.toString());
  if (!res.ok) {
    console.warn(`[translate] Google responded ${res.status} — falling back to the LLM`);
    return null;
  }
  const json = await res.json();
  const translated = (json[0] || []).map((part) => part[0]).join("");
  return translated || null;
}

// === LLM (provider-agnostic) ===
//
// Every model call in this file goes through llmText or llmExtract so the
// provider is one env var, not a rewrite. Both return null on any failure —
// callers treat the model as best-effort and must degrade without it.

function llmConfigured() {
  return !!LLM_PROVIDER;
}

// Reasoning tokens count against max_output_tokens, so callers' reply budgets
// get this much headroom on top. Only tokens actually used are billed.
const OPENAI_REASONING_HEADROOM = 2000;

async function callOpenAI(body, label) {
  const { maxTokens, ...rest } = body;
  const headroom = OPENAI_REASONING_EFFORT === "none" ? 0 : OPENAI_REASONING_HEADROOM;
  const res = await fetchWithRetry("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ...rest,
      model: OPENAI_MODEL,
      reasoning: { effort: OPENAI_REASONING_EFFORT },
      max_output_tokens: maxTokens + headroom,
      store: false,
    }),
  }, { label });
  if (!res.ok) {
    console.error(`[${label}] OpenAI API error ${res.status}: ${(await res.text()).slice(0, 400)}`);
    return null;
  }
  const json = await res.json();
  if (json.status && json.status !== "completed") {
    const why = json.incomplete_details?.reason || json.error?.message || json.status;
    console.error(`[${label}] OpenAI response did not finish: ${why}`);
    return null;
  }
  return json;
}

async function callAnthropic(body, label) {
  const { maxTokens, system, messages, tools, toolName } = body;
  const res = await fetchWithRetry("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: maxTokens,
      system,
      messages,
      ...(tools ? { tools, tool_choice: { type: "tool", name: toolName } } : {}),
    }),
  }, { label });
  if (!res.ok) {
    console.error(`[${label}] Anthropic API error ${res.status}: ${(await res.text()).slice(0, 400)}`);
    return null;
  }
  return res.json();
}

// Plain text completion. Returns the reply, or null.
async function llmText({ system, user, maxTokens, label }) {
  if (!llmConfigured()) return null;
  try {
    if (LLM_PROVIDER === "openai") {
      const json = await callOpenAI({ maxTokens, instructions: system, input: user }, label);
      const text = (json?.output || [])
        .filter((item) => item.type === "message")
        .flatMap((item) => item.content || [])
        .filter((part) => part.type === "output_text")
        .map((part) => part.text)
        .join("");
      return text.trim() || null;
    }
    const json = await callAnthropic({
      maxTokens, system, messages: [{ role: "user", content: user }],
    }, label);
    return (json?.content?.[0]?.text || "").trim() || null;
  } catch (err) {
    console.error(`[${label}] LLM error:`, err.message);
    return null;
  }
}

// Structured extraction against a JSON Schema, via the provider's tool calling
// with the tool forced. Returns the parsed object, or null.
async function llmExtract({ system, user, maxTokens, name, description, schema, label }) {
  if (!llmConfigured()) return null;
  try {
    if (LLM_PROVIDER === "openai") {
      const json = await callOpenAI({
        maxTokens,
        instructions: system,
        input: user,
        // The Responses API turns strict on by default, which these schemas do not satisfy.
        tools: [{ type: "function", name, description, parameters: schema, strict: false }],
        tool_choice: { type: "function", name },
      }, label);
      const args = (json?.output || []).find((item) => item.type === "function_call")?.arguments;
      if (!args) return null;
      try {
        return JSON.parse(args);
      } catch {
        // A truncated response yields unparseable JSON — usually maxTokens.
        console.error(`[${label}] OpenAI returned unparseable tool arguments (${args.length} chars)`);
        return null;
      }
    }
    const json = await callAnthropic({
      maxTokens, system,
      messages: [{ role: "user", content: user }],
      tools: [{ name, description, input_schema: schema }],
      toolName: name,
    }, label);
    return (json?.content || []).find((c) => c.type === "tool_use")?.input || null;
  } catch (err) {
    console.error(`[${label}] LLM extraction error:`, err.message);
    return null;
  }
}

async function translateViaLLM(text) {
  return llmText({
    system: "Translate the user's Spanish text to English. Reply with ONLY the translation — no preamble, quotes, or notes. Keep phone numbers, names and formatting as-is.",
    user: text,
    maxTokens: 1000,
    label: "translate",
  });
}

async function translateToEnglish(text) {
  try {
    const viaGoogle = await translateViaGoogle(text);
    if (viaGoogle) return viaGoogle;
  } catch (err) {
    console.warn("[translate] Google error:", err.message, "— falling back to the LLM");
  }
  try {
    return await translateViaLLM(text);
  } catch (err) {
    console.error("[translate] LLM error:", err.message);
    return null;
  }
}

async function appendTranslation(text) {
  if (!isSpanish(text)) return "";
  const translated = await translateToEnglish(text);
  if (translated) return `\n🌐 Translation: ${translated}`;
  return "";
}

// --- Slack webhook (URL + text) ---
async function postToSlack(webhookUrl, text) {
  if (!webhookUrl) {
    console.error("Slack webhook URL not configured");
    return;
  }
  try {
    const payload = {
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
      text,
    };
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error(`Slack responded ${res.status}: ${await res.text()}`);
    }
  } catch (err) {
    console.error("Error posting to Slack:", err.message);
  }
}

// --- Slack message searching (firm-agnostic; operates on message list) ---
function slackText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.text === "string") return value.text;
  return "";
}

function getFullMessageText(msg) {
  let parts = [slackText(msg.text)];
  if (msg.attachments) {
    for (const att of msg.attachments) {
      parts.push(slackText(att.text), slackText(att.fallback), slackText(att.pretext), slackText(att.title));
      if (att.fields) {
        for (const f of att.fields) parts.push(slackText(f.title), slackText(f.value));
      }
    }
  }
  if (msg.blocks) {
    for (const block of msg.blocks) {
      parts.push(slackText(block.text));
      if (block.fields) {
        for (const f of block.fields) parts.push(slackText(f.text));
      }
      if (block.elements) {
        for (const el of block.elements) {
          parts.push(slackText(el.text), slackText(el.value));
        }
      }
    }
  }
  return parts.filter(Boolean).join(" ");
}

function searchChannelHistoryForPhone(messages, phoneNumber) {
  const last10 = lastTenDigits(phoneNumber);
  const normalized = normalizePhone(phoneNumber);
  if (!last10) return null;
  const matches = [];
  for (const msg of messages) {
    const fullText = getFullMessageText(msg);
    let found = false;
    const msgDigits = fullText.match(/\d{7,}/g) || [];
    for (const seq of msgDigits) {
      const seqLast10 = seq.length >= 10 ? seq.slice(-10) : seq;
      if (seqLast10 === last10) { found = true; break; }
    }
    if (!found && (fullText.includes(phoneNumber) || fullText.includes(normalized) || fullText.includes(last10))) {
      found = true;
    }
    if (!found) {
      const strippedDigits = fullText.replace(/\D/g, "");
      if (strippedDigits.includes(last10)) found = true;
    }
    if (found) {
      const ts = msg.thread_ts || msg.ts;
      matches.push(ts);
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => parseFloat(a) - parseFloat(b));
  console.log(`[lead-thread] Found ${matches.length} messages with phone match, using earliest (ts: ${matches[0]})`);
  return matches[0];
}

// --- Sona detection (firm-agnostic; operates on payload + cached call) ---
function isSonaCall(payload, cached) {
  const handledBy = extractField(payload, "data.object.handledBy", "data.handledBy");
  if (handledBy && String(handledBy).toLowerCase().includes("sona")) return true;
  const source = extractField(payload, "data.object.source", "data.source");
  if (source && String(source).toLowerCase().includes("sona")) return true;
  const agent = extractField(payload, "data.object.agent", "data.agent");
  if (agent && String(agent).toLowerCase().includes("sona")) return true;
  const sonaSummary = extractField(payload, "data.object.sona_summary", "data.object.sonaSummary", "data.sona_summary");
  if (sonaSummary) return true;
  const jobs = extractField(payload, "data.object.jobs");
  if (Array.isArray(jobs) && jobs.length > 0) return true;
  if (cached?.answeredBy) {
    const ab = String(cached.answeredBy);
    if (ab.toLowerCase().includes("sona")) return true;
    if (ab.startsWith("SY")) return true;
  }
  const combinedText = extractText(payload);
  const sonaPatterns = [
    "this is sona", "i'm sona", "hi, i'm sona", "i am sona",
    "ai assistant", "ai receptionist", "virtual assistant", "virtual receptionist",
    "automated assistant",
  ];
  for (const pattern of sonaPatterns) {
    if (combinedText.includes(pattern)) return true;
  }
  return false;
}

// === Quo API (per-firm) ===

async function loadQuoContacts(firm) {
  if (!firm.quoApiKey) {
    console.warn(`[${firm.id}][contacts] QUO_API_KEY not set — skipping contact sync`);
    return;
  }
  console.log(`[${firm.id}][contacts] Fetching contacts from Quo API...`);
  let totalLoaded = 0;
  let pageToken = null;
  try {
    do {
      const url = new URL("https://api.openphone.com/v1/contacts");
      url.searchParams.set("maxResults", "50");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const res = await fetchWithRetry(url.toString(), { headers: { Authorization: firm.quoApiKey } }, { label: `${firm.id}][contacts` });
      if (!res.ok) {
        console.error(`[${firm.id}][contacts] Quo API responded ${res.status}: ${await res.text()}`);
        break;
      }
      const json = await res.json();
      const contacts = json.data || [];
      for (const contact of contacts) {
        const firstName = contact.defaultFields?.firstName || "";
        const lastName = contact.defaultFields?.lastName || "";
        const name = `${firstName} ${lastName}`.trim();
        if (!name) continue;
        const phoneNumbers = contact.defaultFields?.phoneNumbers || [];
        for (const phone of phoneNumbers) {
          if (phone.value) firm.contactsCache.set(phone.value, name);
          if (phone.value && contact.defaultFields?.company) firm.contactCompanyCache?.set(phone.value, String(contact.defaultFields.company));
        }
      }
      totalLoaded += contacts.length;
      pageToken = json.nextPageToken || null;
      if (pageToken) await sleep(500);
    } while (pageToken);
    console.log(`[${firm.id}][contacts] Loaded ${totalLoaded} contacts, ${firm.contactsCache.size} phone numbers mapped`);
  } catch (err) {
    console.error(`[${firm.id}][contacts] Error fetching contacts:`, err.message);
  }
}

function getContactName(firm, phoneNumber) {
  if (!phoneNumber) return null;
  return firm.contactsCache.get(phoneNumber) || null;
}

// --- Case status (optional per-firm Supabase/Postgres sync) ---
// Syncs {case_number, status} rows into firm.caseStatusCache so routing can tell
// whether a case is open (active) or closed (archived). Only runs when the firm
// has both a CASE_DB_URL secret and a caseStatusConfig.query configured.
async function loadCaseStatuses(firm) {
  const query = firm.caseStatusConfig?.query;
  if (!firm.caseDbUrl || !query) return;

  // Read-only guard: single SELECT, no statement chaining.
  const q = query.trim().replace(/;+\s*$/, "");
  if (!/^select\b/i.test(q) || q.includes(";")) {
    console.error(`[${firm.id}][case-status] Query must be a single SELECT — skipping`);
    return;
  }

  let client;
  try {
    const pg = await import("pg");
    const { Client } = pg.default || pg;
    // Supabase (and most managed Postgres) require SSL; allow sslmode=disable in
    // the connection string to turn it off for local/self-hosted databases.
    const disableSsl = /sslmode=disable/i.test(firm.caseDbUrl);
    client = new Client({
      connectionString: firm.caseDbUrl,
      ssl: disableSsl ? false : { rejectUnauthorized: false },
      statement_timeout: 20000,
    });
    await client.connect();
    const { rows } = await client.query(q);
    const next = new Map();
    for (const row of rows) {
      const num = row.case_number ?? row.caseNumber ?? row.number ?? row.id;
      const status = row.status ?? row.state;
      if (num == null || status == null) continue;
      // closed_at is optional — include it in the query to enable the grace period.
      const rawClosed = row.closed_at ?? row.closedAt ?? null;
      const closedAt = rawClosed ? Date.parse(rawClosed instanceof Date ? rawClosed.toISOString() : rawClosed) : null;
      next.set(String(num).trim(), {
        status: String(status).toLowerCase().trim(),
        closedAt: Number.isFinite(closedAt) ? closedAt : null,
      });
    }
    firm.caseStatusCache = next;
    console.log(`[${firm.id}][case-status] Loaded ${next.size} case statuses`);
  } catch (err) {
    console.error(`[${firm.id}][case-status] Error loading case statuses:`, err.message);
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

// Look up a case number's status; null if unknown / not synced.
function getCaseEntry(firm, caseNumber) {
  if (!caseNumber || !firm.caseStatusCache) return null;
  return firm.caseStatusCache.get(String(caseNumber).trim()) || null;
}

function getCaseStatus(firm, caseNumber) {
  return getCaseEntry(firm, caseNumber)?.status || null;
}

// When the case closed, in epoch ms — null if unknown or not supplied by the query.
function getCaseClosedAt(firm, caseNumber) {
  return getCaseEntry(firm, caseNumber)?.closedAt ?? null;
}

function isClosedStatus(firm, status) {
  if (!status) return false;
  const closed = firm.caseStatusConfig?.closedValues || ["archived"];
  return closed.includes(String(status).toLowerCase().trim());
}

// Is any phone party tied to a closed (archived) case?
function anyCaseClosed(firm, phones) {
  for (const phone of phones.filter(Boolean)) {
    const caseNumber = extractCaseNumber(getContactName(firm, phone));
    if (caseNumber && isClosedStatus(firm, getCaseStatus(firm, caseNumber))) return true;
  }
  return false;
}

// Short-lived Postgres client to the firm's case DB (Supabase). Shared by the
// case-status sync and the intake writer. SSL on by default; sslmode=disable in
// the URL turns it off for local/self-hosted databases.
async function connectCaseDb(firm) {
  const pg = await import("pg");
  const { Client } = pg.default || pg;
  const disableSsl = /sslmode=disable/i.test(firm.caseDbUrl);
  const client = new Client({
    connectionString: firm.caseDbUrl,
    ssl: disableSsl ? false : { rejectUnauthorized: false },
    statement_timeout: 20000,
  });
  await client.connect();
  return client;
}

// --- Intake extraction (qualified-lead calls → structured intake row) ---

// Form-shaped extraction schema (Ramos James new-client MVA intake). All fields
// optional; the model fills what the call actually contains and leaves the rest null.
const INTAKE_TOOL_SCHEMA = {
  type: "object",
  properties: {
    referral: { type: "object", properties: {
      how_found: { type: ["string", "null"] },
      map_location: { type: ["string", "null"] },
    } },
    accident: { type: "object", properties: {
      date: { type: ["string", "null"], description: "date of accident" },
      time: { type: ["string", "null"] },
      representation_date: { type: ["string", "null"] },
      location: { type: ["string", "null"] },
      city: { type: ["string", "null"] },
      county: { type: ["string", "null"] },
      description: { type: ["string", "null"], description: "brief description of how the accident happened" },
      police_department: { type: ["string", "null"] },
      police_report_no: { type: ["string", "null"] },
      ticket_issued: { type: ["boolean", "null"] },
      ticket_who: { type: ["string", "null"] },
      ticket_reason: { type: ["string", "null"] },
    } },
    client: { type: "object", properties: {
      name: { type: ["string", "null"] },
      phone: { type: ["string", "null"] },
      email: { type: ["string", "null"] },
      address: { type: ["string", "null"], description: "full address exactly as stated" },
      street_address: { type: ["string", "null"], description: "street number and name, incl. apt/unit" },
      address_city: { type: ["string", "null"], description: "city of the client's home address" },
      address_state: { type: ["string", "null"], description: "state, 2-letter code if given" },
      address_zip: { type: ["string", "null"], description: "postal / ZIP code" },
      address_country: { type: ["string", "null"], description: "country, only if explicitly stated" },
      dob: { type: ["string", "null"] },
      sex: { type: ["string", "null"] },
      dl_number: { type: ["string", "null"] },
      spouse_name: { type: ["string", "null"] },
      emergency_contact: { type: ["string", "null"] },
      passengers: { type: "array", items: { type: "string" } },
    } },
    property_damage: { type: "object", properties: {
      vehicle: { type: ["string", "null"], description: "client's car year make model" },
      owner: { type: ["string", "null"] },
      drivable: { type: ["boolean", "null"] },
      towed: { type: ["boolean", "null"] },
      towed_by: { type: ["string", "null"] },
      vehicle_location: { type: ["string", "null"] },
      has_loan: { type: ["boolean", "null"] },
      lienholder: { type: ["string", "null"] },
      rental_needed: { type: ["boolean", "null"] },
      body_shop: { type: ["string", "null"] },
    } },
    employment: { type: "object", properties: {
      employer: { type: ["string", "null"] },
      job_description: { type: ["string", "null"] },
      missed_work: { type: ["boolean", "null"] },
      salary_rate: { type: ["string", "null"] },
    } },
    other_driver: { type: "object", properties: {
      name: { type: ["string", "null"] },
      sex: { type: ["string", "null"] },
      dob: { type: ["string", "null"] },
      address: { type: ["string", "null"] },
      phone: { type: ["string", "null"] },
      dl_number: { type: ["string", "null"] },
      car_owner: { type: ["string", "null"] },
    } },
    insurance: { type: "object", properties: {
      client_company: { type: ["string", "null"] },
      client_policy_number: { type: ["string", "null"] },
      client_claim_number: { type: ["string", "null"] },
      third_party_company: { type: ["string", "null"] },
      third_party_policy_number: { type: ["string", "null"] },
      third_party_claim_number: { type: ["string", "null"] },
      pip: { type: ["boolean", "null"] },
      med_pay: { type: ["boolean", "null"] },
      um_uim: { type: ["boolean", "null"] },
    } },
    injury: { type: "object", properties: {
      ems: { type: ["boolean", "null"] },
      hospital_bill: { type: ["boolean", "null"] },
      hospital: { type: ["string", "null"] },
      treating_doctor: { type: ["string", "null"] },
      injury_types: { type: "array", items: { type: "string" } },
      medicaid: { type: ["boolean", "null"] },
      medicare: { type: ["boolean", "null"] },
      health_insurance: { type: ["string", "null"] },
    } },
    notes: { type: ["string", "null"] },
    case_type: CASE_TYPE_SCHEMA,
  },
  required: ["case_type"],
};

// Maps the extraction schema onto flat table columns, so the intake row is a
// normal editable table (readable/writable by other apps) rather than a JSONB blob.
// `t`: text | bool | list (list is stored comma-joined for easy editing).
const INTAKE_COLUMNS = [
  ["how_found", ["referral", "how_found"], "text"],
  ["map_location", ["referral", "map_location"], "text"],

  ["accident_date", ["accident", "date"], "text"],
  ["accident_time", ["accident", "time"], "text"],
  ["representation_date", ["accident", "representation_date"], "text"],
  ["accident_location", ["accident", "location"], "text"],
  ["city", ["accident", "city"], "text"],
  ["county", ["accident", "county"], "text"],
  ["accident_description", ["accident", "description"], "text"],
  ["police_department", ["accident", "police_department"], "text"],
  ["police_report_no", ["accident", "police_report_no"], "text"],
  ["ticket_issued", ["accident", "ticket_issued"], "bool"],
  ["ticket_who", ["accident", "ticket_who"], "text"],
  ["ticket_reason", ["accident", "ticket_reason"], "text"],

  ["name", ["client", "name"], "text"],
  ["phone", ["client", "phone"], "text"],
  ["email", ["client", "email"], "text"],
  ["address", ["client", "address"], "text"],
  ["street_address", ["client", "street_address"], "text"],
  ["address_city", ["client", "address_city"], "text"],
  ["address_state", ["client", "address_state"], "text"],
  ["address_zip", ["client", "address_zip"], "text"],
  ["address_country", ["client", "address_country"], "text"],
  ["dob", ["client", "dob"], "text"],
  ["sex", ["client", "sex"], "text"],
  ["dl_number", ["client", "dl_number"], "text"],
  ["spouse_name", ["client", "spouse_name"], "text"],
  ["emergency_contact", ["client", "emergency_contact"], "text"],
  ["passengers", ["client", "passengers"], "list"],

  ["vehicle", ["property_damage", "vehicle"], "text"],
  ["vehicle_owner", ["property_damage", "owner"], "text"],
  ["drivable", ["property_damage", "drivable"], "bool"],
  ["towed", ["property_damage", "towed"], "bool"],
  ["towed_by", ["property_damage", "towed_by"], "text"],
  ["vehicle_location", ["property_damage", "vehicle_location"], "text"],
  ["has_loan", ["property_damage", "has_loan"], "bool"],
  ["lienholder", ["property_damage", "lienholder"], "text"],
  ["rental_needed", ["property_damage", "rental_needed"], "bool"],
  ["body_shop", ["property_damage", "body_shop"], "text"],

  ["employer", ["employment", "employer"], "text"],
  ["job_description", ["employment", "job_description"], "text"],
  ["missed_work", ["employment", "missed_work"], "bool"],
  ["salary_rate", ["employment", "salary_rate"], "text"],

  ["other_driver_name", ["other_driver", "name"], "text"],
  ["other_driver_sex", ["other_driver", "sex"], "text"],
  ["other_driver_dob", ["other_driver", "dob"], "text"],
  ["other_driver_address", ["other_driver", "address"], "text"],
  ["other_driver_phone", ["other_driver", "phone"], "text"],
  ["other_driver_dl", ["other_driver", "dl_number"], "text"],
  ["other_driver_car_owner", ["other_driver", "car_owner"], "text"],

  ["client_insurance", ["insurance", "client_company"], "text"],
  ["client_policy_no", ["insurance", "client_policy_number"], "text"],
  ["client_claim_no", ["insurance", "client_claim_number"], "text"],
  ["third_party_insurance", ["insurance", "third_party_company"], "text"],
  ["third_party_policy_no", ["insurance", "third_party_policy_number"], "text"],
  ["third_party_claim_no", ["insurance", "third_party_claim_number"], "text"],
  ["pip", ["insurance", "pip"], "bool"],
  ["med_pay", ["insurance", "med_pay"], "bool"],
  ["um_uim", ["insurance", "um_uim"], "bool"],

  ["ems", ["injury", "ems"], "bool"],
  ["hospital_bill", ["injury", "hospital_bill"], "bool"],
  ["hospital", ["injury", "hospital"], "text"],
  ["treating_doctor", ["injury", "treating_doctor"], "text"],
  ["injury_types", ["injury", "injury_types"], "list"],
  ["medicaid", ["injury", "medicaid"], "bool"],
  ["medicare", ["injury", "medicare"], "bool"],
  ["health_insurance", ["injury", "health_insurance"], "text"],

  ["notes", ["notes"], "text"],
];

function blankLabel(value) {
  return !String(value ?? "").trim() || /^(null|undefined|none|unknown|n\/a|na|incorrect text|-)$/i.test(String(value).trim());
}

function coerceColumnValue(raw, type) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (type === "bool") {
    if (typeof raw === "boolean") return raw;
    const s = String(raw).toLowerCase().trim();
    if (["true", "yes", "y", "1"].includes(s)) return true;
    if (["false", "no", "n", "0"].includes(s)) return false;
    return null;
  }
  if (type === "list") {
    const arr = Array.isArray(raw) ? raw : [raw];
    const joined = arr.map((v) => String(v).trim()).filter(Boolean).join(", ");
    return joined || null;
  }
  const s = String(raw).trim();
  if (blankLabel(s)) return null;
  return s;
}

// Turn a nested extraction into { column: value }, dropping nulls.
function flattenExtraction(extracted) {
  const out = {};
  for (const [col, path, type] of INTAKE_COLUMNS) {
    let cur = extracted;
    for (const key of path) {
      if (cur == null) break;
      cur = cur[key];
    }
    const val = coerceColumnValue(cur, type);
    if (val !== null) out[col] = val;
  }
  return out;
}

// Union two comma-joined lists without duplicates (case-insensitive).
function mergeListValue(existing, incoming) {
  const seen = new Map();
  for (const part of [existing, incoming]) {
    for (const v of String(part || "").split(",").map((s) => s.trim()).filter(Boolean)) {
      const k = v.toLowerCase();
      if (!seen.has(k)) seen.set(k, v);
    }
  }
  return [...seen.values()].join(", ");
}

function intakeSourceContext({ direction, type, leadPhone } = {}) {
  const outbound = direction === "outbound" || direction === "outgoing";
  const lines = [];
  if (outbound && (type === "text" || type === "voicemail")) {
    lines.push("SOURCE: This was written BY THE FIRM and sent TO the client.");
    lines.push("The firm is giving the client information. Do not copy that information into client fields.");
    lines.push("A decline or a referral to another lawyer/office is not intake. Return those client contact fields as null.");
    lines.push("Only fill a field if the message restates a fact about THIS client (their accident, their own home address).");
  } else if (outbound) {
    lines.push("SOURCE: This is an OUTBOUND call — the firm called the lead back.");
    lines.push("Fill intake fields with facts about the lead's own matter: what the client said, or what staff confirmed with the client.");
    lines.push("Do not fill client name, phone, or address with a referred lawyer, another office, or anyone the firm told the client to call.");
  } else {
    lines.push("SOURCE: This is from the client, or a conversation with the client.");
    lines.push("Fill facts about the injured client. Do not save a third party the firm referred them to as the client.");
  }
  if (leadPhone) {
    lines.push(`The lead's phone number is ${leadPhone}. client.phone must be that number or null — never a different number mentioned in the text.`);
  }
  lines.push("Every field must be about the CLIENT. Ask: whose name, whose phone, whose address is this? If it belongs to a referral, an other driver, a doctor, or another office, it is null.");
  return lines.join(" ");
}

function looksLikeFirmReferralMessage(text) {
  const t = String(text || "");
  if (/\b(not able to help|unable to (?:help|assist)|cannot (?:help|represent|take)|can'?t (?:help|represent)|we (?:don't|do not) (?:handle|take)|outside (?:our )?practice)\b/i.test(t)
    && /\b(please contact|contact|call|reach)\b/i.test(t)) return true;
  if (/\bplease contact\b.{0,80}\b(?:at\s+)?(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/i.test(t)) return true;
  if (/\brefer(?:ring|red)? (?:you )?(?:to|out)\b/i.test(t)) return true;
  return false;
}

function clearClientContactFields(client) {
  if (!client || typeof client !== "object") return;
  for (const key of ["name", "phone", "email", "address", "street_address", "address_city", "address_state", "address_zip", "address_country", "emergency_contact"]) {
    client[key] = null;
  }
}

// Drop referral / third-party contact info the model copied onto the client.
function sanitizeExtractedClient(extracted, text, { leadPhone } = {}) {
  if (!extracted || typeof extracted !== "object") return extracted;
  const client = extracted.client;
  if (!client || typeof client !== "object") return extracted;
  const lead10 = lastTenDigits(leadPhone);
  const extracted10 = lastTenDigits(client.phone);
  if (extracted10 && lead10 && extracted10 !== lead10) client.phone = null;
  if (!looksLikeFirmReferralMessage(text)) return extracted;
  clearClientContactFields(client);
  if (!/\b(accident|rear-?end|injur(?:y|ed|ies)|crash|collision|hit and run)\b/i.test(String(text || ""))) {
    if (extracted.accident && typeof extracted.accident === "object") {
      extracted.accident.location = null;
      extracted.accident.city = null;
      extracted.accident.county = null;
    }
    if (extracted.referral && typeof extracted.referral === "object") {
      extracted.referral.map_location = null;
    }
  }
  return extracted;
}

async function extractIntake(firm, text, ctx = {}) {
  if (!llmConfigured()) {
    console.warn(`[${firm.id}][intake] No LLM API key set — cannot extract`);
    return null;
  }
  let staffLine = "";
  try {
    staffLine = staffPromptLine(await loadStaffDirectory(firm));
  } catch (err) {
    console.error(`[${firm.id}][intake] Staff directory unavailable:`, err.message);
  }
  const extracted = await llmExtract({
    label: `${firm.id}][intake`,
    maxTokens: 1500,
    name: "save_intake",
    description: "Save the client intake details extracted from the call.",
    schema: INTAKE_TOOL_SCHEMA,
    system: `You extract new-client intake details for a personal-injury (motor vehicle accident) law firm from a phone call, text, or transcript. Only include facts EXPLICITLY stated. Use null for anything not mentioned — never guess, infer, or fabricate names, numbers, dates, or places. If this is not an accident intake, return mostly nulls.

${intakeSourceContext(ctx)}

${CASE_TYPE_RULES}

For the client's home address: put the full address as spoken in client.address, AND split what was actually given into street_address / address_city / address_state / address_zip / address_country. Only fill the parts that were stated — if they only said "Austin, Texas", set address_city and address_state and leave street_address, address_zip and address_country null. Do not infer a state from a city, a ZIP from a city, or a country from anything.${staffLine}`,
    user: `Source:\n${text}`,
  });
  return sanitizeExtractedClient(extracted, text, ctx);
}

/** Case type for a call that did not go through the intake extraction. */
async function extractCaseType(firm, summary, transcript) {
  if (!llmConfigured()) return caseKindFromNarrative(summary);
  const result = await llmExtract({
    label: `${firm.id}][case-type`,
    name: "case_type",
    description: "The kind of legal matter on one call",
    maxTokens: 80,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: { case_type: CASE_TYPE_SCHEMA },
      required: ["case_type"],
    },
    system: `You read one call to a Texas personal injury firm.\n${CASE_TYPE_RULES}`,
    user: consultationSource(summary, transcript),
  });
  return caseTypeFor(result, summary);
}

/** Fill a blank case type on one open lead. A value already there stays. */
async function stampLeadCaseType(client, leadId, caseType, callId) {
  if (!leadId || !caseType) return;
  const updated = await client.query(
    `update public.leads
     set case_type = $2
     where id = $1
       and (case_type is null or btrim(case_type) = '' or lower(btrim(case_type)) in ('other', 'null'))
       and case_id is null
       and coalesce(signed_case, false) = false
       and lead_status not in ('Signed', 'Promoted', 'Lost', 'Referred')`,
    [leadId, caseType],
  );
  if (!updated.rowCount) return;
  await client.query(
    `insert into public.lead_events (lead_id, event_type, actor, payload)
     values ($1, 'case_type', 'quo-router', $2::jsonb)`,
    [leadId, JSON.stringify({ case_type: caseType, call_id: callId || null })],
  );
}

/** Replace an automatic Other Injury or TBD with a more specific type from a later read. */
async function refineLeadCaseType(client, leadId, current, caseType, callId) {
  if (!["Other Injury", "TBD"].includes(current) || !caseType || caseType === current) return;
  if (caseType === "Other Injury" || caseType === "TBD") return;
  const updated = await client.query(
    `update public.leads
     set case_type = $3
     where id = $1 and case_type = $2
       and case_id is null
       and coalesce(signed_case, false) = false
       and lead_status not in ('Signed', 'Promoted', 'Lost', 'Referred')
       and exists (
         select 1 from public.lead_events e
         where e.lead_id = $1 and e.event_type = 'case_type' and e.actor = 'quo-router'
           and e.payload->>'case_type' = $2
       )
       and not exists (
         select 1 from public.lead_events e
         where e.lead_id = $1 and e.actor like '%@%'
           and e.event_type in ('lead_details', 'updated', 'created')
           and (e.event_type <> 'updated' or e.payload ? 'case_type')
       )`,
    [leadId, current, caseType],
  );
  if (!updated.rowCount) return;
  await client.query(
    `insert into public.lead_events (lead_id, event_type, actor, payload)
     values ($1, 'case_type', 'quo-router', $2::jsonb)`,
    [leadId, JSON.stringify({ case_type: caseType, call_id: callId || null })],
  );
}

function blankCaseType(value) {
  const key = String(value ?? "").trim().toLowerCase();
  return !key || key === "other" || key === "null";
}

// Which columns actually exist on a table (cached per firm+table). Used so the
// router degrades gracefully when the shared intake table is missing a column.
async function tableColumns(firm, client, table) {
  firm._tableColumnCache = firm._tableColumnCache || new Map();
  const cached = firm._tableColumnCache.get(table);
  if (cached) return cached;
  const [schema, name] = table.includes(".") ? table.split(".") : ["public", table];
  try {
    const { rows } = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
      [schema, name],
    );
    const set = new Set(rows.map((r) => r.column_name));
    if (set.size) firm._tableColumnCache.set(table, set);
    return set;
  } catch (err) {
    console.error(`[${firm.id}][intake] Could not read columns for ${table}:`, err.message);
    return new Set(); // empty = "unknown", callers fall back to writing everything
  }
}

async function insertIntake(firm, record) {
  const table = firm.intakeConfig?.table || "public.intakes";
  // Table name is interpolated (identifiers can't be parameterized) — validate strictly.
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(table)) {
    console.error(`[${firm.id}][intake] Invalid intake table name "${table}"`);
    return { inserted: false, error: "invalid table name" };
  }
  // Flat columns from the extraction, plus the call metadata. `data` keeps the
  // raw extraction as an archive/debug trail; the columns are the editable truth.
  const cols = flattenExtraction(record.data || {});
  cols.call_id = record.callId;
  cols.quo_link = record.quoLink || null;
  cols.slack_permalink = record.slackPermalink || null;
  cols.transcript = record.transcript || null;
  // The Quo caller number is more reliable than the model-extracted one.
  if (record.phone) cols.phone = record.phone;

  let client;
  try {
    client = await connectCaseDb(firm);

    // Only write columns that actually exist. The intake table is shared with
    // other apps, so a column we extract may not have been added yet — dropping
    // the field is far better than failing the whole insert and losing the intake.
    const existing = await tableColumns(firm, client, table);
    const dropped = [];
    for (const name of Object.keys(cols)) {
      if (existing.size && !existing.has(name)) { dropped.push(name); delete cols[name]; }
    }
    if (dropped.length) {
      console.warn(`[${firm.id}][intake] Table ${table} is missing column(s): ${dropped.join(", ")} — value(s) kept in data JSONB only`);
    }

    const names = Object.keys(cols);
    const params = names.map((_, i) => `$${i + 1}`);
    const values = names.map((n) => cols[n]);
    if (!existing.size || existing.has("data")) {
      names.push("data");
      params.push(`$${names.length}::jsonb`);
      values.push(JSON.stringify(record.data || {}));
    }

    const res = await client.query(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${params.join(", ")})
       ON CONFLICT (call_id) DO NOTHING`,
      values,
    );
    return { inserted: res.rowCount > 0 };
  } catch (err) {
    console.error(`[${firm.id}][intake] Insert error:`, err.message);
    return { inserted: false, error: err.message };
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

// Slack link to the intake's page in the intake app, keyed by the Quo call id
// (that's the row's call_id). Falls back to empty when no app URL is configured.
function intakeLink(firm, callId, label = "View intake") {
  const base = firm.intakeConfig?.appUrl;
  if (!base || !callId) return "";
  return `\n<${base}/intakes/${encodeURIComponent(callId)}|${label}>`;
}

// Post an intake notice, threaded under the caller's lead-calls post so
// everything about one lead stays together.
//   threadTs — thread under this exact message (used right after we post the
//              lead, so there's no history search and no race)
//   phone    — otherwise, find the caller's existing thread by phone number
async function intakeNotify(firm, msg, { threadTs = null, phone = null } = {}) {
  const channelId = firm.intakeConfig.notifyChannelId || firm.slackLeadCallsChannelId;
  if (!channelId || !firm.slackBotToken) {
    if (firm.slackWebhooks.leadCalls) return postToSlack(firm.slackWebhooks.leadCalls, msg);
    return;
  }

  let parentTs = threadTs;
  if (!parentTs && phone && channelId === firm.slackLeadCallsChannelId) {
    // Use findThreadByPhone which has retry logic for recent posts
    parentTs = await findThreadByPhone(firm, phone, { retry: true });
  }

  try {
    const body = { channel: channelId, text: msg };
    if (parentTs) body.thread_ts = parentTs;
    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { Authorization: `Bearer ${firm.slackBotToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!json.ok) {
      console.error(`[${firm.id}][intake] Slack error posting notice: ${json.error}`);
      return;
    }
    console.log(`[${firm.id}][intake] Posted notice (threaded: ${!!parentTs})`);
  } catch (err) {
    console.error(`[${firm.id}][intake] Error posting notice:`, err.message);
  }
}

// Extract → insert → notify, then open a follow-up window on the caller's phone.
// Best-effort: any failure is logged and swallowed so it never affects routing.
function taggableOwner(name) {
  const text = String(name || "").trim();
  if (!text) return null;
  if (/^(sona|human|attorney(?:\s*\d+)?|legal assistant|referred|unassigned|intake(?: specialist)?|paralegal(?:\s*\d+)?|unknown|n\/a|na|returning)$/i.test(text)) return null;
  return text;
}

/** The Legal Assistant login is Jackie or Roman. Prefer the intro, then the person whose hours cover the call. */
function legalAssistantOnDuty(firm, handlerId, staff, at) {
  const mapped = findAllPhoneStaffByQuoUser(firm, handlerId);
  if (!mapped.length || !hoursAreConfigured(firm.phoneStaff)) return null;
  const when = at ? new Date(at) : new Date();
  if (Number.isNaN(when.getTime())) return null;
  const covering = mapped.filter((person) => isCoveringNow(person, firm.phoneStaff, when));
  if (covering.length !== 1) return null;
  const first = String(covering[0].name || "").trim().split(/\s+/)[0].toLowerCase();
  const person = legalAssistantPeople(staff).find((row) => String(row.name || "").trim().split(/\s+/)[0].toLowerCase() === first);
  return person?.name || matchStaff(covering[0].name, staff)?.name || null;
}

/** Prefer the Quo seat; when it is a shared label, use a staff intro from the transcript. */
async function resolveStaffHandlerName(firm, { handlerId = null, handlerName = null, transcript = null, at = null } = {}) {
  const seatName = resolveCallHandlerName(firm, { handlerId, handlerName });
  const fromQuo = taggableOwner(seatName);
  if (fromQuo) return fromQuo;
  const staff = await loadStaffDirectory(firm).catch(() => []);
  if (!staff.length) return null;
  if (isLegalAssistantSeat(seatName)) {
    const heardSeat = legalAssistantFromTranscript(transcript, staff);
    if (heardSeat) return heardSeat;
    const onDuty = legalAssistantOnDuty(firm, handlerId, staff, at);
    if (onDuty) return onDuty;
  }
  if (!transcript) return null;
  const heard = matchHandlerFromTranscript(transcript, staff.map((person) => person.name));
  if (!heard) return null;
  return matchStaff(heard, staff)?.name || taggableOwner(heard);
}

/** Fill blank Screening / Intake only — never overwrite a person staff already chose. */
async function stampLeadHandlers(client, leadId, { screenBy = null, intakeBy = null } = {}) {
  const screen = taggableOwner(screenBy);
  const intake = taggableOwner(intakeBy);
  if (!leadId || (!screen && !intake)) return;
  await client.query(
    `update public.leads set
       screen_by = coalesce(screen_by, $2),
       intake_by = coalesce(intake_by, $3)
     where id = $1
       and lead_status not in ('Signed', 'Promoted', 'Lost', 'Referred')`,
    [leadId, screen, intake],
  );
}

function consultationSource(summary, transcript) {
  const summaryText = String(summary || "").trim().slice(0, 2000);
  const spoken = String(transcript || "").trim().slice(0, 8000);
  if (!spoken) {
    return `Call summary:\n${summaryText}\n\nNo transcript was available. A summary that only names an injury is not a consultation.`;
  }
  return `Call summary:\n${summaryText}\n\nTranscript:\n${spoken}`;
}

function leadPhoneE164(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

// A property dispute or a wrong number is not a lead.
// A crash, fall, bite, or work injury stays a lead. Workers' compensation, no other driver, and no consultation yet do not change that.
function caseTypeIsLead(value) {
  const type = String(value || "").trim().toLowerCase();
  if (!type || type === "tbd" || type === "unknown / no response") return false;
  return [
    "auto accident",
    "wrongful death",
    "work injury",
    "sexual assault / child abuse",
    "premises liability",
    "pedestrian / bicycle / scooter",
    "other injury",
    "dog bite",
    "commercial / 18 wheeler",
    "non-pi legal matter",
  ].includes(type);
}

/** Staff already marked this as a real lead — auto call buckets must not flip it. */
function leadIsStaffEstablished(row) {
  if (!row) return false;
  const agreement = String(row.agreement_status || "").toLowerCase();
  const contractOut = Boolean(row.agreement_sent_at)
    || ["sent", "viewed", "signed", "completed"].includes(agreement);
  const tags = Array.isArray(row.callrail_tags) ? row.callrail_tags : [];
  const qualifiedYes = row.qualified === true || tags.includes("QUALIFIED YES");
  const arrival = String(row.arrival || "").toLowerCase();
  const identity = String(row.identity_status || "").toLowerCase();
  // Manual creates and staff-confirmed identity stay open leads even without a case type yet
  // (Jose Espinoza-style bounce-backs after reopen).
  return contractOut
    || qualifiedYes
    || row.desired_case === true
    || row.priority === true
    || caseTypeIsLead(row.case_type)
    || arrival === "manual"
    || identity === "confirmed";
}

function callIsNotALead(text, score) {
  const body = String(text || "");
  if (/\b(work(?:place)? injur(?:y|ies)|work accident|workers?'? compensation|company vehicle|on the job|car accident|truck|motorcycle|pedestrian|rear-?ended|slip and fall|dog bite|18-wheeler)\b/i.test(body)) {
    return false;
  }
  if (score && score.not_a_lead === true) return true;
  return /\b(property issue|neighbor encroaching|not a personal[- ]injury|outside (?:the |our )?firm'?s work|wrong number)\b/i.test(body);
}

function chicagoToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

const BUCKET_LABEL = {
  spam: "Excluded · Spam / robocall",
  vendor: "Excluded · Vendor",
  employment: "Excluded · Employment inquiry",
  existing_client: "Excluded · Existing client",
  insurance: "Excluded · Insurance company",
  other_law_office: "Excluded · Other law office",
  wrong_number: "Excluded · Wrong number",
  return_call: "Return call",
  non_pi: "Lead · Outside practice",
};

// A return call is merged onto the lead that phone already has.
// A classification never closes a lead and never sets caller_class.
// That column is what moves a row into Non-leads, and only a person does that.
// The classification leaves a suggestion a person confirms.
/** These classes are never new work-queue leads. Update an open lead if one exists; do not open a new row. */
const NEVER_OPEN_LEAD_BUCKETS = new Set([
  "spam",
  "vendor",
  "employment",
  "existing_client",
  "insurance",
  "other_law_office",
  "wrong_number",
]);

async function recordClassifiedCall(firm, {
  phone, bucket, summary, quoLink, callId, handledBy, arrival, slackPermalink,
  outbound = false, preferredLanguage = null, transcript = null,
}) {
  handledBy = taggableOwner(handledBy);
  preferredLanguage = preferredLanguage === "en" || preferredLanguage === "es" ? preferredLanguage : null;
  if (!firm.caseDbUrl || !bucket) return;
  // Outbound firm dials must not stamp "Suggested close: Not a lead" on an open
  // prospect — STT on our own voicemail often invents another law office.
  if (outbound && shouldIgnoreOutboundExclude(bucket)) {
    console.log(`[${firm.id}][lead] Skipping outbound exclude write (${bucket})`);
    return;
  }
  const phoneE164 = leadPhoneE164(phone);
  if (!phoneE164 && !callId) return;
  const summaryText = String(summary || "").trim().slice(0, 2000) || null;
  const outside = bucket === "non_pi";
  let client;
  try {
    client = await connectCaseDb(firm);
    if (bucket === "return_call" && phoneE164) {
      const found = await client.query(
        `select id from public.leads
         where phone_e164 = $1
         order by created_at desc
         limit 1`,
        [phoneE164],
      );
      const existing = found.rows[0];
      if (existing) {
        const detail = summaryText ? `Return call: ${summaryText}` : null;
        await client.query(
          `update public.leads set
             summary = coalesce(summary, $2),
             quo_link = coalesce(quo_link, $3),
             slack_permalink = coalesce(slack_permalink, $4),
             case_detail = case
               when $5::text is null then case_detail
               when case_detail is null or case_detail = '' then $5
               when position($5 in case_detail) > 0 then case_detail
               else right(case_detail || E'\n\n' || $5, 15000)
             end
           where id = $1`,
          [existing.id, summaryText, quoLink || null, slackPermalink || null, detail],
        );
        await client.query(
          `insert into public.lead_events (lead_id, event_type, actor, payload)
           values ($1, 'return_call', 'quo-router', $2::jsonb)`,
          [existing.id, JSON.stringify({ call_id: callId || null })],
        );
        console.log(`[${firm.id}][lead] Return call merged into ${existing.id}`);
        return;
      }
    }

    const byCall = callId
      ? await client.query(
        `select id, signed_case, case_id, lead_status, case_type, qualified, desired_case, priority,
                agreement_status, agreement_sent_at, callrail_tags, arrival, identity_status
         from public.leads where intake_call_id = $1 limit 1`,
        [callId],
      )
      : { rows: [] };
    const byPhone = !byCall.rows[0] && phoneE164
      ? await client.query(
        `select id, signed_case, case_id, lead_status, case_type, qualified, desired_case, priority,
                agreement_status, agreement_sent_at, callrail_tags, arrival, identity_status
         from public.leads
         where phone_e164 = $1
         order by case when signed_case or case_id is not null or lead_status in ('Signed', 'Promoted') then 0 else 1 end,
                  created_at desc
         limit 1`,
        [phoneE164],
      )
      : { rows: [] };
    const row = byCall.rows[0] || byPhone.rows[0];
    // Staff already made this a real lead (case type, qualified, desired, priority,
    // or a contract out). Auto buckets like insurance must not overwrite that.
    // An existing-client call belongs to the case file, not the original intake lead.
    if (
      row &&
      bucket === "existing_client" &&
      (row.signed_case || row.case_id || ["Promoted", "Signed"].includes(row.lead_status))
    ) {
      console.log(`[${firm.id}][lead] Left client lead ${row.id} unchanged for an existing-client call`);
      return;
    }
    if (row && leadIsStaffEstablished(row) && NEVER_OPEN_LEAD_BUCKETS.has(bucket)) {
      const detail = summaryText ? `${BUCKET_LABEL[bucket] || bucket}: ${summaryText}` : null;
      if (detail) {
        await client.query(
          `update public.leads set
             summary = coalesce(summary, $2),
             case_detail = case
               when case_detail is null or case_detail = '' then $3
               when position($3 in case_detail) > 0 then case_detail
               else right(case_detail || E'\n\n' || $3, 15000)
             end
           where id = $1`,
          [row.id, summaryText, detail],
        );
      }
      await client.query(
        `insert into public.lead_events (lead_id, event_type, actor, payload)
         values ($1, 'return_call', 'quo-router', $2::jsonb)`,
        [row.id, JSON.stringify({ call_id: callId || null, bucket, kept_staff_lead: true })],
      );
      console.log(`[${firm.id}][lead] Kept staff lead ${row.id}; ignored auto ${bucket} bucket`);
      return;
    }
    if (row?.signed_case || row?.case_id || ["Promoted", "Signed"].includes(row?.lead_status)) {
      const detail = summaryText ? `Later call: ${summaryText}` : null;
      if (detail) {
        await client.query(
          `update public.leads set
             case_detail = case
               when case_detail is null or case_detail = '' then $2
               when position($2 in case_detail) > 0 then case_detail
               else right(case_detail || E'\\n\\n' || $2, 15000)
             end
           where id = $1`,
          [row.id, detail],
        );
      }
      await client.query(
        `insert into public.lead_events (lead_id, event_type, actor, payload)
         values ($1, 'return_call', 'quo-router', $2::jsonb)`,
        [row.id, JSON.stringify({ call_id: callId || null, bucket })],
      );
      return;
    }

    if (outside) {
      const reason = "Sought legal help outside personal injury.";
      if (row && leadIsStaffEstablished(row)) {
        await client.query(
          `insert into public.lead_events (lead_id, event_type, actor, payload)
           values ($1, 'return_call', 'quo-router', $2::jsonb)`,
          [row.id, JSON.stringify({ call_id: callId || null, bucket, kept_staff_lead: true })],
        );
        console.log(`[${firm.id}][lead] Kept staff lead ${row.id}; ignored auto non_pi bucket`);
        return;
      }
      if (row && !["Lost", "Referred"].includes(row.lead_status)) {
        await client.query(
          `update public.leads set
             close_suggestion = 'decline',
             grade = coalesce(grade, 'C'),
             grade_reason = $2,
             grade_source = 'quo-router',
             summary = coalesce(summary, $3),
             slack_permalink = coalesce(slack_permalink, $4)
           where id = $1`,
          [row.id, reason, summaryText, slackPermalink || null],
        );
        if (blankCaseType(row.case_type)) {
          await stampLeadCaseType(client, row.id, await extractCaseType(firm, summaryText, transcript), callId);
        }
        await client.query(
          `insert into public.lead_events (lead_id, event_type, actor, payload)
           values ($1, 'close_suggested', 'quo-router', $2::jsonb)`,
          [row.id, JSON.stringify({ close_suggestion: "decline", call_id: callId || null })],
        );
        console.log(`[${firm.id}][lead] Suggested decline for ${row.id}`);
        return;
      }
      if (!row) {
        if (await phoneSignedRecently(client, phoneE164)) {
          console.log(`[${firm.id}][lead] Skipped a new lead for ${phoneE164}; that phone signed within 30 days`);
          return;
        }
        const inserted = await client.query(
          `insert into public.leads (
             lead_date, phone, phone_e164, source_type, source_channel, lead_status, kind, arrival,
             summary, quo_link, intake_call_id, owner_name, slack_permalink,
             grade, grade_reason, grade_source, follow_up, close_suggestion, screen_by, preferred_language
           ) values (
             current_date, $1, $2, 'Call', 'Call', 'New', 'needs_info', $3,
             $4, $5, $6, $7, $8,
             'C', $9, 'quo-router', true, 'decline', $7, $10
           )
           on conflict (intake_call_id) do nothing
           returning id`,
          [
            phone || null, phoneE164, arrival || null, summaryText, quoLink || null, callId || null,
            handledBy || null, slackPermalink || null, reason, preferredLanguage,
          ],
        );
        const id = inserted.rows[0]?.id;
        if (id) {
          await stampLeadCaseType(client, id, await extractCaseType(firm, summaryText, transcript), callId);
          await client.query(
            `insert into public.lead_events (lead_id, event_type, actor, payload)
             values ($1, 'close_suggested', 'quo-router', $2::jsonb)`,
            [id, JSON.stringify({ close_suggestion: "decline", call_id: callId || null })],
          );
          console.log(`[${firm.id}][lead] Opened outside-practice lead ${id} for a person to decline or refer`);
        }
        return;
      }
    }

    const reason = BUCKET_LABEL[bucket] || bucket;
    const detail = summaryText ? `${reason}: ${summaryText}` : reason;
    if (row) {
      if (["Lost", "Referred"].includes(row.lead_status)) {
        await client.query(
          `update public.leads set
             case_detail = case
               when $2::text is null then case_detail
               when case_detail is null or case_detail = '' then $2
               when position($2 in case_detail) > 0 then case_detail
               else right(case_detail || E'\n\n' || $2, 15000)
             end
           where id = $1`,
          [row.id, detail],
        );
        await client.query(
          `insert into public.lead_events (lead_id, event_type, actor, payload)
           values ($1, 'return_call', 'quo-router', $2::jsonb)`,
          [row.id, JSON.stringify({ call_id: callId || null, bucket })],
        );
        return;
      }
      // Already on the queue: suggestion only. Do not set caller class, status, or follow-up.
      await client.query(
        `update public.leads set
           close_suggestion = 'not_a_lead',
           grade_reason = coalesce(grade_reason, $2),
           summary = coalesce(summary, $3),
           slack_permalink = coalesce(slack_permalink, $4),
           case_detail = case
             when $5::text is null then case_detail
             when case_detail is null or case_detail = '' then $5
             when position($5 in case_detail) > 0 then case_detail
             else right(case_detail || E'\n\n' || $5, 15000)
           end
         where id = $1
           and lead_status not in ('Signed', 'Promoted', 'Lost', 'Referred')`,
        [row.id, reason, summaryText, slackPermalink || null, detail],
      );
      await client.query(
        `insert into public.lead_events (lead_id, event_type, actor, payload)
         values ($1, 'close_suggested', 'quo-router', $2::jsonb)`,
        [row.id, JSON.stringify({ close_suggestion: "not_a_lead", caller_class: bucket, call_id: callId || null })],
      );
      console.log(`[${firm.id}][lead] Suggested not-a-lead (${bucket}) for ${row.id}`);
      return;
    }

    // Insurance, vendors, existing clients, spam, and other excluded classes are
    // not work-queue leads. Outbound firm dials are case work on someone we already
    // know — do not open a New row for staff to close by hand.
    if (
      NEVER_OPEN_LEAD_BUCKETS.has(bucket)
      || isActiveClient(firm, phoneE164 || phone)
      || outbound
    ) {
      console.log(
        `[${firm.id}][lead] Skipped a new lead for ${phoneE164 || phone}; ${
          outbound ? "outbound firm call" : `classified as ${bucket}`
        }`,
      );
      return;
    }
    if (await phoneSignedRecently(client, phoneE164) && !looksLikeNewOrAdditionalAccident(summaryText)) {
      console.log(`[${firm.id}][lead] Skipped a new lead for ${phoneE164}; that phone signed within 30 days`);
      return;
    }
    const inserted = await client.query(
      `insert into public.leads (
         lead_date, phone, phone_e164, source_type, source_channel, lead_status, kind, arrival,
         summary, quo_link, intake_call_id, owner_name, slack_permalink,
         grade_reason, follow_up, close_suggestion, screen_by, preferred_language
       ) values (
         current_date, $1, $2, 'Call', 'Call', 'New', 'needs_info', $3,
         $4, $5, $6, $7, $8,
         $9, true, 'not_a_lead', $7, $10
       )
       on conflict (intake_call_id) do nothing
       returning id`,
      [
        phone || null, phoneE164, arrival || null, summaryText, quoLink || null, callId || null,
        handledBy || null, slackPermalink || null, reason, preferredLanguage,
      ],
    );
    const id = inserted.rows[0]?.id;
    if (!id) return;
    await client.query(
      `insert into public.lead_events (lead_id, event_type, actor, payload)
       values ($1, 'close_suggested', 'quo-router', $2::jsonb)`,
      [id, JSON.stringify({ close_suggestion: "not_a_lead", caller_class: bucket, call_id: callId || null })],
    );
    console.log(`[${firm.id}][lead] Opened ${bucket} call ${id} for a person to close`);
  } catch (err) {
    console.error(`[${firm.id}][lead] Could not store classification:`, err.message);
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

// Grade and sentiment are decisions on the lead. A new call may revise both.
// Intake Manager is where a person corrects them. This does not send texts.
async function recordLeadDecision(firm, {
  phone, isQualified, summary, transcript = null, quoLink, callId, handledBy, arrival, slackPermalink, bucket = null,
  holdExclusion = false, outbound = false, callDurationSeconds = null,
}) {
  handledBy = taggableOwner(handledBy);
  const preferredLanguage = preferredLanguageFromCall(summary, transcript, callDurationSeconds);
  if (bucket) {
    await recordClassifiedCall(firm, {
      phone, bucket, summary, quoLink, callId, handledBy, arrival, slackPermalink, outbound,
      preferredLanguage, transcript,
    });
    return null;
  }
  if (!firm.caseDbUrl) return null;
  const phoneE164 = leadPhoneE164(phone);
  if (!phoneE164 && !callId) return null;

  let score = null;
  const sourceText = String(summary || "").trim();
  if (sourceText && llmConfigured()) {
    score = await llmExtract({
      label: `${firm.id}][lead-score`,
      name: "score_lead",
      description: "Grade and sentiment for one lead call",
      maxTokens: 450,
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          grade: { type: ["string", "null"], enum: ["A", "B", "C", null] },
          grade_reason: { type: ["string", "null"] },
          sentiment: { type: ["string", "null"], enum: ["positive", "neutral", "negative", null] },
          sentiment_reason: { type: ["string", "null"] },
          not_a_lead: { type: "boolean" },
          not_a_lead_reason: { type: ["string", "null"] },
          not_interested: { type: "boolean" },
          consultation: { type: "boolean" },
          case_type: CASE_TYPE_SCHEMA,
        },
        required: ["grade", "grade_reason", "sentiment", "sentiment_reason", "not_a_lead", "not_a_lead_reason", "not_interested", "consultation", "case_type"],
      },
      system: `You score one call for a Texas personal injury firm.
grade is the personal-injury strength of the case, not how far the lead has gotten. A is a clear injury matter such as a car, truck, motorcycle, pedestrian, or workplace injury. B is a possible but thin injury. C is no injury or a matter outside personal injury. Use null only when the call has no facts. A work injury is not grade C only because workers' compensation is involved.
sentiment is how the person sounds about moving forward: positive, neutral, or negative. It is not the same as the grade. A strong case can be a reluctant caller.
not_a_lead is true only when this call is not someone seeking legal help: spam, a vendor, an employment inquiry, an existing client, an insurance company, another law office, or a wrong number. It is false when the person wants legal help, including immigration, criminal, family, or any other matter outside personal injury. Those are still leads. A workplace injury, work accident, or workers' compensation question is a lead even when the team has not consulted yet, workers' compensation insurance exists, or no other driver was involved. It is false when there is a possible injury, even a thin one, or when the call does not say. Do not mark not_a_lead because the caller is unsure or the firm still needs facts.
not_interested is true only when the caller rejects the firm or says they are no longer interested. It is false when they are unsure, shopping, or still willing to talk.
consultation is true only when this call itself was a meaningful discussion of the potential case. Use the transcript when it is present. Look for a substantive exchange about the incident, who was responsible, the injuries, and treatment. Not every one of those topics has to come up, but enough of them must be discussed that this was a real case conversation. Naming an injury, asking one or two questions, or a short injury-related call is not enough. It is false for a brief workers' compensation inquiry that is referred out without that discussion, and for any call whose only outcome is an immediate referral. It is false for a missed call, a voicemail, a call that only scheduled a later consultation, or a call that never became a real conversation. Scheduling a consultation is not the consultation. Whether the firm wants the case is not the consultation. When no transcript is available, do not treat a summary that only lists an injury as a consultation.
${CASE_TYPE_RULES}
Reasons are one short sentence each. Do not invent facts.`,
      user: consultationSource(sourceText, transcript),
    });
  }

  const sentiment = score && ["positive", "neutral", "negative"].includes(score.sentiment) ? score.sentiment : null;
  const summaryText = sourceText ? sourceText.slice(0, 2000) : null;
  let client;
  try {
    client = await connectCaseDb(firm);
    const found = await client.query(
      `select id, kind, sequence, intake_call_id, signed_case, case_id, lead_status,
              agreement_status, agreement_sent_at, consultation_date, grade,
              callrail_tags, qualified, decline_reason, close_reason, close_suggestion, case_type
       from public.leads
       where ($1::text is not null and intake_call_id = $1)
          or ($2::text is not null and phone_e164 = $2
              and lead_status not in ('Lost', 'Referred'))
       order by case when intake_call_id = $1 then 0 else 1 end,
                case when signed_case or case_id is not null or lead_status in ('Signed', 'Promoted') then 0 else 1 end,
                created_at desc
       limit 1`,
      [callId || null, phoneE164],
    );
    const existing = found.rows[0];
    const kind = isQualified ? "pursue" : (existing?.kind || "needs_info");
    const contractOut = Boolean(existing?.agreement_sent_at)
      || ["sent", "viewed", "signed", "completed"].includes(existing?.agreement_status || "");
    const qualifiedYes = existing?.qualified === true || (existing?.callrail_tags || []).includes("QUALIFIED YES");
    const established = contractOut || qualifiedYes || caseTypeIsLead(existing?.case_type);
    const flagged = !holdExclusion && callIsNotALead(sourceText, score) && !established;
    const suggestion = flagged ? "not_a_lead" : (!holdExclusion && score?.not_interested ? "not_interested" : null);
    // A lead already on the queue stays open. A later call may suggest a close, and a person confirms it.
    const closeNow = false;
    const grade = flagged ? "C" : (score && ["A", "B", "C"].includes(score.grade) ? score.grade : null);
    const gradeReason = flagged
      ? (score?.not_a_lead_reason || score?.grade_reason || "Not a personal-injury lead.")
      : (score?.grade_reason || null);
    
    // For short calls (under 2 minutes), don't change the sequence to stop the SMS follow-up flow.
    // Preserve ANY text-active sequence (anything except "needs_info" and "stop").
    const isShortCall = callDurationSeconds != null && callDurationSeconds < SHORT_CALL_THRESHOLD_SECONDS;
    const proposedSequence = closeNow ? "stop" : nextSequence({
      text: sourceText,
      isQualified,
      existing: existing?.sequence || null,
    });
    
    // If this is a short call and we're about to change to "needs_info" (calls only),
    // preserve the existing sequence if it currently allows texts.
    // Sequences that allow texts: "want_to_sign", "referral", null (new leads), or any non-stop/needs_info value.
    // Sequences that don't allow texts: "needs_info", "stop"
    const existingAllowsTexts = existing?.sequence !== "needs_info" && existing?.sequence !== "stop";
    const sequence = (isShortCall && proposedSequence === "needs_info" && existingAllowsTexts)
      ? (existing?.sequence || "want_to_sign") // preserve existing, or default to want_to_sign for new leads
      : proposedSequence;
    
    if (isShortCall && proposedSequence === "needs_info" && existingAllowsTexts) {
      console.log(`[${firm.id}][lead] Short call (${callDurationSeconds}s < ${SHORT_CALL_THRESHOLD_SECONDS}s) — preserving sequence=${sequence} to keep SMS follow-up active`);
    }
    
    const detailLine = summaryText ? `Call: ${summaryText}` : null;
    const thisConsult = score?.consultation === true;
    const consultDate = existing?.consultation_date || (thisConsult ? chicagoToday() : null);
    const markDesired = contractOut;
    const newConsultDate = existing?.consultation_date ? null : (thisConsult ? consultDate : null);
    async function suggestPriority(leadId) {
      if (grade !== "A" || contractOut || suggestion || !leadId) return;
      const reason = String(gradeReason || "Clear injury matter.").slice(0, 240);
      await client.query(
        `update public.leads
         set priority_suggestion = $2
         where id = $1
           and priority = false
           and priority_suggestion is null
           and priority_suggestion_dismissed = false
           and signed_case = false
           and agreement_sent_at is null
           and coalesce(agreement_status, '') not in ('sent', 'viewed', 'signed', 'completed')
           and lead_status not in ('Signed', 'Promoted', 'Lost', 'Referred')`,
        [leadId, reason],
      );
    }

    if (existing) {
      if (["Lost", "Referred"].includes(existing.lead_status)) {
        return existing.id;
      }
      // A contract can go out while the intake call is still being summarized.
      // Keep the signed status, and fill only the intake facts that are still blank.
      if (existing.signed_case || existing.case_id || ["Promoted", "Signed"].includes(existing.lead_status)) {
        const detailLine = summaryText ? `Call: ${summaryText}` : null;
        const caseKind = caseTypeFor(score, sourceText);
        await client.query(
          `update public.leads set
             summary = coalesce(summary, $2),
             quo_link = coalesce(quo_link, $3),
             slack_permalink = coalesce(slack_permalink, $4),
             case_detail = case
               when $5::text is null then case_detail
               when case_detail is null or case_detail = '' then $5
               when position($5 in case_detail) > 0 then case_detail
               else right(case_detail || E'\n\n' || $5, 15000)
             end,
             consultation_date = coalesce(consultation_date, $6::date),
             consultation = case
               when consultation is not null and btrim(consultation) <> '' then consultation
               when $6::date is null then consultation
               else 'quo-router'
             end,
             screen_by = coalesce(nullif(btrim(screen_by), ''), $7),
             intake_by = coalesce(nullif(btrim(intake_by), ''), $8),
             preferred_language = coalesce(preferred_language, $9),
             case_type = case
               when case_type is null or btrim(case_type) = '' or lower(btrim(case_type)) in ('other', 'null', 'tbd')
               then coalesce($10, case_type)
               else case_type
             end
           where id = $1`,
          [
            existing.id, summaryText, quoLink || null, slackPermalink || null, detailLine,
            newConsultDate, handledBy || null, thisConsult ? (handledBy || null) : null,
            preferredLanguage, caseKind,
          ],
        );
        console.log(`[${firm.id}][lead] Filled blank intake facts on signed lead ${existing.id}`);
        return existing.id;
      }
      await client.query(
        `update public.leads set
           kind = $2,
           arrival = coalesce($3, arrival),
           summary = coalesce($4, summary),
           quo_link = coalesce($5, quo_link),
           owner_name = coalesce($6, owner_name),
           slack_permalink = coalesce($7, slack_permalink),
           grade = coalesce($8, grade),
           grade_reason = case when $8::text is null then grade_reason else $9 end,
           grade_source = case when $8::text is null then grade_source else 'quo-router' end,
           sentiment = coalesce($10, sentiment),
           sentiment_reason = case when $10::text is null then sentiment_reason else $11 end,
           sentiment_source = case when $10::text is null then sentiment_source else 'quo-router' end,
           sequence = $12,
           case_detail = case
             when $13::text is null then case_detail
             when case_detail is null or case_detail = '' then $13
             when position($13 in case_detail) > 0 then case_detail
             else right(case_detail || E'\n\n' || $13, 15000)
           end,
           consultation_date = coalesce(consultation_date, $15::date),
           consultation = case
             when consultation_date is not null then consultation
             when $15::date is null then consultation
             else 'quo-router'
           end,
           desired_case = case when $16::boolean then true else desired_case end,
           desired_source = case when $16::boolean and desired_source is null then 'contract' else desired_source end,
           screen_by = coalesce(screen_by, $17),
           intake_by = coalesce(intake_by, $18),
           preferred_language = coalesce(preferred_language, $19)
         where id = $1`,
        [
          existing.id, kind, arrival || null, summaryText, quoLink || null, handledBy || null,
          slackPermalink || null, grade, gradeReason, sentiment, score?.sentiment_reason || null,
          sequence, detailLine, closeNow, newConsultDate, markDesired,
          // $17 / $18: first known screener, and intake when this call was the consult.
          handledBy || null, thisConsult ? (handledBy || null) : null,
          preferredLanguage,
        ],
      );
      if (!flagged && blankCaseType(existing.case_type)) {
        await stampLeadCaseType(client, existing.id, caseTypeFor(score, sourceText), callId);
      }
      await suggestPriority(existing.id);
      if (suggestion) {
        await client.query(
          `update public.leads set close_suggestion = $2
           where id = $1 and lead_status not in ('Signed', 'Promoted', 'Lost', 'Referred')`,
          [existing.id, suggestion],
        );
      } else if (established && existing.close_suggestion === "not_a_lead") {
        await client.query(
          `update public.leads set close_suggestion = null
           where id = $1 and close_suggestion = 'not_a_lead'`,
          [existing.id],
        );
      }
      await client.query(
        `insert into public.lead_events (lead_id, event_type, actor, payload)
         values ($1, $2, 'quo-router', $3::jsonb)`,
        [
          existing.id,
          suggestion ? "close_suggested" : "scored",
          JSON.stringify({
            grade, sentiment, kind, close_suggestion: suggestion, call_id: callId || null,
            consultation: thisConsult, consultation_date: consultDate, desired_case: markDesired,
          }),
        ],
      );
      console.log(`[${firm.id}][lead] Revised lead ${existing.id} grade=${grade || "unchanged"} sentiment=${sentiment || "unchanged"}${thisConsult ? " consultation" : ""}${closeNow ? " not_a_lead" : ""}`);
      return existing.id;
    }

    if (await phoneSignedRecently(client, phoneE164) && !looksLikeNewOrAdditionalAccident(sourceText)) {
      console.log(`[${firm.id}][lead] Skipped a new lead for ${phoneE164}; that phone signed within 30 days`);
      return null;
    }
    const inserted = await client.query(
      `insert into public.leads (
         lead_date, phone, phone_e164, source_type, source_channel, lead_status, kind, arrival,
         summary, case_detail, sequence, quo_link, intake_call_id, owner_name, slack_permalink,
         grade, grade_reason, grade_source, sentiment, sentiment_reason, sentiment_source, follow_up,
         close_reason, consultation_date, consultation, desired_case, desired_source,
         screen_by, intake_by, preferred_language
       ) values (
         current_date, $1, $2, 'Call', 'Call', case when $16 then 'Lost' else 'New' end, $3, $4,
         $5, $14, $15, $6, $7, $8, $9,
         $10, $11, case when $10::text is null then null else 'quo-router' end,
         $12, $13, case when $12::text is null then null else 'quo-router' end,
         case when $16 then false else true end,
         case when $16 then 'not_a_lead' else null end,
         $17, case when $17::date is null then null else 'quo-router' end,
         case when $18::boolean then true else null end,
         case when $18::boolean then 'contract' else null end,
         $19, $20, $21
       )
       on conflict (intake_call_id) do nothing
       returning id`,
      [
        phone || null, phoneE164, kind, arrival || null, summaryText, quoLink || null, callId || null,
        handledBy || null, slackPermalink || null, grade, gradeReason,
        sentiment, score?.sentiment_reason || null, detailLine, sequence, closeNow,
        newConsultDate, markDesired,
        handledBy || null, thisConsult ? (handledBy || null) : null,
        preferredLanguage,
      ],
    );
    const id = inserted.rows[0]?.id;
    if (!id) return null;
    if (!flagged) await stampLeadCaseType(client, id, caseTypeFor(score, sourceText), callId);
    await suggestPriority(id);
    if (suggestion) {
      await client.query(
        `update public.leads set close_suggestion = $2 where id = $1`,
        [id, suggestion],
      );
    }
    await client.query(
      `insert into public.lead_events (lead_id, event_type, actor, payload)
       values ($1, $2, 'quo-router', $3::jsonb)`,
      [
        id,
        suggestion ? "close_suggested" : "scored",
        JSON.stringify({
          grade, sentiment, kind, not_a_lead: closeNow, call_id: callId || null,
          consultation: thisConsult, consultation_date: consultDate, desired_case: markDesired,
        }),
      ],
    );
    console.log(`[${firm.id}][lead] Opened lead ${id} kind=${kind} grade=${grade || "none"}${thisConsult ? " consultation" : ""}${closeNow ? " not_a_lead" : ""}`);
    return id;
  } catch (err) {
    console.error(`[${firm.id}][lead] Could not record the decision:`, err.message);
    return null;
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

// The intake extraction can hear a coworker’s name. That name is not the client.
// A blank client name gets filled. A name that disagrees with one already stored
// is flagged for review and left in place.
async function rememberClientName(firm, { callId, phone, clientName, staffName, evidence }) {
  if (!firm.caseDbUrl || (!clientName && !staffName)) return;
  const phoneE164 = leadPhoneE164(phone);
  let client;
  try {
    client = await connectCaseDb(firm);
    const found = await client.query(
      `select id, lead_name, identity_status, identity_evidence, signed_case, case_id, lead_status
       from public.leads
       where ($1::text is not null and intake_call_id = $1)
          or ($2::text is not null and phone_e164 = $2)
       order by case when intake_call_id = $1 then 0 else 1 end, created_at desc
       limit 1`,
      [callId || null, phoneE164],
    );
    const lead = found.rows[0];
    if (!lead) return;
    if (lead.signed_case || lead.case_id || ["Lost", "Referred", "Promoted", "Signed"].includes(lead.lead_status)) return;
    if (lead.identity_status === "confirmed") return;

    const storedRaw = String(lead.lead_name || "").trim();
    const stored = /^(null|undefined)$/i.test(storedRaw) ? "" : storedRaw;
    const storedKey = stored.toLowerCase();

    if (staffName && !clientName) {
      const staffKey = staffName.trim().toLowerCase();
      if (stored && storedKey !== staffKey) return;
      if (lead.identity_status === "needs_review" && lead.identity_evidence === evidence) return;
      await client.query(
        `update public.leads set
           identity_status = 'needs_review',
           identity_evidence = $2,
           needs_verification = true,
           owner_name = coalesce(owner_name, $3)
         where id = $1`,
        [lead.id, evidence, staffName],
      );
      await client.query(
        `insert into public.lead_events (lead_id, event_type, actor, payload)
         values ($1, 'identity_flagged', 'quo-router', $2::jsonb)`,
        [lead.id, JSON.stringify({ staff: staffName })],
      );
      console.log(`[${firm.id}][lead] Flagged ${lead.id} because the heard name matches staff`);
      return;
    }

    const heard = String(clientName || "").trim();
    if (!heard || /^(null|undefined|none|unknown|n\/a|na|-)$/i.test(heard)) return;
    if (!stored) {
      await client.query(
        `update public.leads set lead_name = $2, identity_status = 'ok' where id = $1`,
        [lead.id, heard],
      );
      console.log(`[${firm.id}][lead] Filled the client name on ${lead.id}`);
      return;
    }
    if (storedKey !== heard.toLowerCase() && lead.identity_evidence !== evidence) {
      await client.query(
        `update public.leads set
           identity_status = 'needs_review',
           identity_evidence = $2,
           needs_verification = true
         where id = $1`,
        [lead.id, evidence],
      );
      await client.query(
        `insert into public.lead_events (lead_id, event_type, actor, payload)
         values ($1, 'identity_flagged', 'quo-router', $2::jsonb)`,
        [lead.id, JSON.stringify({ heard })],
      );
    }
  } catch (err) {
    console.error(`[${firm.id}][lead] Could not apply the client name:`, err.message);
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

async function stampKnownFacts(firm, { callId, phone, narrative, extracted = null }) {
  const phoneE164 = leadPhoneE164(phone);
  const kind = caseTypeFor(extracted, narrative);
  if (!callId && !phoneE164) return;
  let client;
  try {
    client = await connectCaseDb(firm);
    await client.query(
      `update public.intakes as intake
       set name = case
             when intake.name is null or btrim(intake.name) = '' or lower(btrim(intake.name)) in ('null','undefined','none','unknown','n/a','na','-')
             then lead.lead_name else intake.name end,
           email = case
             when intake.email is null or btrim(intake.email) = '' or lower(btrim(intake.email)) in ('null','undefined','none','unknown','n/a','na','-')
             then lead.email else intake.email end
       from public.leads as lead
       where intake.call_id = $1
         and (lead.intake_call_id = $1 or ($2::text is not null and lead.phone_e164 = $2))
         and nullif(btrim(lead.lead_name), '') is not null
         and lower(btrim(lead.lead_name)) <> 'null'`,
      [callId, phoneE164],
    );
    if (!kind) return;
    const found = await client.query(
      `select id, case_type from public.leads
       where ($1::text is not null and intake_call_id = $1)
          or ($2::text is not null and phone_e164 = $2 and lead_status not in ('Lost', 'Referred'))
       order by case when intake_call_id = $1 then 0 else 1 end, created_at desc
       limit 1`,
      [callId || null, phoneE164],
    );
    const lead = found.rows[0];
    if (!lead) return;
    if (blankCaseType(lead.case_type)) {
      await stampLeadCaseType(client, lead.id, kind, callId);
      return;
    }
    await refineLeadCaseType(client, lead.id, lead.case_type, kind, callId);
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

async function runIntake(firm, {
  callId, deepLink, summaryText, externalPhone, isQualified, leadParentTs = null,
  slackPermalink = null, callSlackPermalink = null, direction = "inbound", callType = "call",
}) {
  if (!firm.intakeConfig?.enabled || !isQualified) return;
  if (!callId) return;
  if (!firm.caseDbUrl) {
    console.warn(`[${firm.id}][intake] enabled but no case DB connection (CASE_DB_URL) — skipping`);
    return;
  }

  // Extract from the full verbatim transcript (the summary drops detail). If the
  // transcript isn't available, fall back to the summary so we still capture the basics.
  const transcript = await fetchCallTranscript(firm, callId);
  const sourceText = [transcript, summaryText].filter(Boolean).join("\n\n").trim();
  if (!sourceText) {
    console.warn(`[${firm.id}][intake] No transcript or summary for ${callId} — skipping`);
    return;
  }
  console.log(`[${firm.id}][intake] Extracting from ${transcript ? "transcript" : "summary only"} for ${callId}`);

  const extracted = await extractIntake(firm, sourceText, {
    direction, type: callType, leadPhone: externalPhone,
  });
  if (!extracted) {
    console.warn(`[${firm.id}][intake] Nothing extracted for ${callId}`);
    await stampKnownFacts(firm, { callId, phone: externalPhone, narrative: summaryText })
      .catch((err) => console.error(`[${firm.id}][intake] Could not copy the known name and case type:`, err.message));
    return;
  }
  const staff = await loadStaffDirectory(firm).catch((err) => {
    console.error(`[${firm.id}][intake] Staff directory unavailable:`, err.message);
    return [];
  });
  const heardName = blankLabel(extracted.client?.name) ? null : extracted.client.name;
  if (extracted.client) extracted.client.name = heardName;
  const staffHit = matchStaff(heardName, staff);
  if (staffHit && extracted.client) extracted.client.name = null;
  const name = staffHit ? null : heardName;
  await rememberClientName(firm, {
    callId,
    phone: externalPhone,
    clientName: name,
    staffName: staffHit ? staffHit.name : null,
    evidence: heardName ? `Heard ${heardName}` : null,
  }).catch((err) => console.error(`[${firm.id}][lead] Name check failed:`, err.message));
  const accidentDate = extracted.accident?.date || null;
  // Store the actual Quo caller number (reliable for follow-up matching), not the
  // model-extracted one. The extracted client phone stays inside data.client.phone.
  const phone = externalPhone || extracted.client?.phone || null;

  const { inserted, error } = await insertIntake(firm, {
    callId, name, phone, accidentDate, quoLink: deepLink || null,
    slackPermalink, transcript: transcript || summaryText, data: extracted,
  });
  if (error) return;
  await stampKnownFacts(firm, {
    callId,
    phone: externalPhone || phone,
    narrative: [summaryText, extracted.accident?.description].filter(Boolean).join("\n"),
    extracted,
  }).catch((err) => console.error(`[${firm.id}][intake] Could not copy the known name and case type:`, err.message));
  if (!inserted) {
    console.log(`[${firm.id}][intake] ${callId} already recorded — skipping`);
    return;
  }
  console.log(`[${firm.id}][intake] Loaded intake for ${name || "unknown"} (${callId})`);

  // The intake row keeps the qualifying call's transcript for Docket Flow's
  // "Call Transcript" card. Every call — including this one — is also logged
  // as an interaction so later calls aren't lost (Quo summary + Slack/Quo links).
  const matter = await findClientMatter(firm, externalPhone || phone);
  await insertInteraction(firm, {
    intakeCallId: callId, phone: phoneKey(externalPhone || phone),
    phoneE164: leadPhoneE164(externalPhone || phone), leadId: matter?.leadId || null,
    type: callType, direction, sourceId: callId, content: summaryText || null, transcript,
    quoLink: deepLink || null, slackPermalink: callSlackPermalink || slackPermalink,
  });

  // Open the 72h (configurable) follow-up window on this caller's number.
  openFollowUpWindow(firm, externalPhone, callId);

  const detail = extracted.accident?.description
    ? `— ${extracted.accident.description}`
    : (accidentDate ? `— accident ${accidentDate}` : "");
  const line = `${name || "Unknown caller"}${phone ? ` (${phone})` : ""} ${detail}`.trim();
  // Prefer the intake app's page; fall back to the raw Quo call when not configured.
  const link = intakeLink(firm, callId) || (deepLink ? `\n<${deepLink}|View call in Quo>` : "");
  await intakeNotify(firm, `📝 *Intake loaded* for ${line}${link}`,
    { threadTs: leadParentTs, phone: externalPhone });

  // Backfill anything from this caller BEFORE the qualifying call (e.g. a text
  // sent an hour earlier), then merge it in.
  await backfillFollowUps(firm, { externalPhone, intakeCallId: callId })
    .catch((err) => console.error(`[${firm.id}][backfill] Error:`, err.message));
}

// --- Follow-up window: capture calls/texts/voicemails for N hours after intake ---

function phoneKey(phone) {
  return lastTenDigits(phone || "");
}

function openFollowUpWindow(firm, phone, intakeCallId) {
  const key = phoneKey(phone);
  if (!key) return;
  const hours = firm.intakeConfig?.followUpHours || 72;
  firm.followUpWindows.set(key, { intakeCallId, expiresAt: Date.now() + hours * 3600 * 1000 });
}

function getFollowUpWindow(firm, phone) {
  const key = phoneKey(phone);
  if (!key) return null;
  const entry = firm.followUpWindows.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    firm.followUpWindows.delete(key);
    return null;
  }
  return entry;
}

// Deep "fill empty" merge: fills null/empty fields in base from incoming, keeps
// existing non-empty scalars, unions arrays. Returns { merged, added } where
// `added` counts newly-filled scalar fields.
function deepFillMerge(base, incoming) {
  let added = 0;
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(incoming || {})) {
    if (v === null || v === undefined || v === "") continue;
    const cur = out[k];
    if (Array.isArray(v)) {
      const set = new Set([...(Array.isArray(cur) ? cur : []), ...v.filter(Boolean)]);
      const before = Array.isArray(cur) ? cur.length : 0;
      out[k] = [...set];
      if (out[k].length > before) added += out[k].length - before;
    } else if (typeof v === "object") {
      const r = deepFillMerge(cur && typeof cur === "object" ? cur : {}, v);
      out[k] = r.merged;
      added += r.added;
    } else if (cur === null || cur === undefined || cur === "") {
      out[k] = v;
      added += 1;
    }
  }
  return { merged: out, added };
}

// Merge a new extraction into an existing intake row, FILL-EMPTY only: a column
// that already has a value (including anything a human typed in another app) is
// never overwritten. List columns are unioned. Returns the count of fields filled.
async function mergeIntoIntake(firm, intakeCallId, extracted) {
  const table = firm.intakeConfig?.table || "public.intakes";
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(table)) return 0;
  const incoming = flattenExtraction(extracted);
  if (!Object.keys(incoming).length) return 0;

  const listCols = new Set(INTAKE_COLUMNS.filter(([, , t]) => t === "list").map(([c]) => c));
  let client;
  try {
    client = await connectCaseDb(firm);
    const closed = await client.query(
      `select case_id, lead_status
       from public.leads
       where intake_call_id = $1
       limit 1`,
      [intakeCallId],
    ).catch(() => null);
    const lead = closed?.rows?.[0];
    if (lead && (lead.case_id || lead.lead_status === "Promoted")) {
      console.log(`[${firm.id}][intake] Form fill stopped — lead for ${intakeCallId} is promoted`);
      return 0;
    }
    const { rows } = await client.query(`SELECT * FROM ${table} WHERE call_id = $1`, [intakeCallId]);
    if (!rows.length) return 0;
    const current = rows[0];

    const updates = {};
    let added = 0;
    for (const [col, val] of Object.entries(incoming)) {
      if (!(col in current)) continue; // column not present in this table
      const cur = current[col];
      if (listCols.has(col)) {
        const merged = mergeListValue(cur, val);
        if (merged && merged !== (cur || "")) {
          updates[col] = merged;
          added += merged.split(",").length - String(cur || "").split(",").filter((s) => s.trim()).length;
        }
      } else if (cur === null || cur === undefined || cur === "" || /^(null|undefined|none|unknown|n\/a|na|incorrect text|-)$/i.test(String(cur).trim())) {
        updates[col] = val;
        added += 1;
      }
    }
    if (!Object.keys(updates).length) return 0;

    // Keep the raw extraction archive current too (fill-empty, same semantics).
    const { merged: mergedData } = deepFillMerge(current.data || {}, extracted);
    updates.data = JSON.stringify(mergedData);

    const names = Object.keys(updates);
    const sets = names.map((n, i) => (n === "data" ? `${n} = $${i + 1}::jsonb` : `${n} = $${i + 1}`));
    const values = names.map((n) => updates[n]);
    values.push(intakeCallId);
    await client.query(
      `UPDATE ${table} SET ${sets.join(", ")} WHERE call_id = $${values.length}`,
      values,
    );
    return added;
  } catch (err) {
    console.error(`[${firm.id}][intake] Merge error:`, err.message);
    return 0;
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

async function insertInteraction(firm, rec) {
  if (!firm.caseDbUrl) {
    if (!firm._warnedNoCaseDb) {
      firm._warnedNoCaseDb = true;
      console.warn(`[${firm.id}][follow-up] CASE_DB_URL not set — skipping interaction inserts`);
    }
    return { inserted: false };
  }
  const table = firm.intakeConfig?.interactionsTable || "public.intake_interactions";
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(table)) {
    console.error(`[${firm.id}][follow-up] Invalid interactions table "${table}"`);
    return { inserted: false };
  }
  let client;
  try {
    client = await connectCaseDb(firm);

    // The interactions table is optional — if it hasn't been created yet, say so
    // once instead of erroring on every call/text.
    const existing = await tableColumns(firm, client, table);
    if (!existing.size) {
      firm._warnedNoInteractions = firm._warnedNoInteractions || new Set();
      if (!firm._warnedNoInteractions.has(table)) {
        firm._warnedNoInteractions.add(table);
        console.warn(`[${firm.id}][follow-up] Table ${table} does not exist — follow-up interactions will not be logged (see MIGRATION.sql). Intake merging still works.`);
      }
      return { inserted: false, missingTable: true };
    }

    const cols = {
      intake_call_id: rec.intakeCallId,
      phone: rec.phone,
      phone_e164: rec.phoneE164 || null,
      lead_id: rec.leadId || null,
      type: rec.type,
      direction: rec.direction,
      source_id: rec.sourceId,
      content: rec.content || null,
      transcript: rec.transcript || null,
      quo_link: rec.quoLink || null,
      slack_permalink: rec.slackPermalink || null,
    };
    for (const name of Object.keys(cols)) {
      if (!existing.has(name)) delete cols[name];
    }
    if (existing.has("data")) cols.data = JSON.stringify(rec.data || {});

    const names = Object.keys(cols);
    const params = names.map((n, i) => (n === "data" ? `$${i + 1}::jsonb` : `$${i + 1}`));
    const values = names.map((n) => cols[n]);
    const res = await client.query(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${params.join(", ")})
       ON CONFLICT (source_id) DO NOTHING`,
      values,
    );
    return { inserted: res.rowCount > 0 };
  } catch (err) {
    console.error(`[${firm.id}][follow-up] Insert error:`, err.message);
    return { inserted: false, error: err.message };
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

const TAGGED_CALL_CLASSES = new Set(["insurance", "vendor", "spam", "employment", "other_law_office", "wrong_number"]);

/** Keep this call's non-lead class on its interaction so Intake Manager can tag the CallRail call. */
async function rememberCallClass(firm, callId, bucket, startedAt, durationSeconds) {
  if (!firm.caseDbUrl || !TAGGED_CALL_CLASSES.has(bucket)) return;
  const table = firm.intakeConfig?.interactionsTable || "public.intake_interactions";
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(table)) return;
  let client;
  try {
    client = await connectCaseDb(firm);
    const existing = await tableColumns(firm, client, table);
    if (!existing.has("data")) return;
    const started = startedAt && Number.isFinite(Date.parse(startedAt)) ? new Date(startedAt).toISOString() : null;
    await client.query(
      `update ${table} set data = coalesce(data, '{}'::jsonb) || $2::jsonb where source_id = $1`,
      [callId, JSON.stringify({ caller_class: bucket, started_at: started, duration_seconds: durationSeconds })],
    );
  } catch (err) {
    console.error(`[${firm.id}][lead] Could not save the call class:`, err.message);
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

// The open lead for this phone, if there is one. Promoted matters stay on the
// same row so a later call is logged against them and does not open a new intake.
async function findClientMatter(firm, phone) {
  const phoneE164 = leadPhoneE164(phone);
  const key = phoneKey(phone);
  if (!firm.caseDbUrl || (!phoneE164 && !key)) return null;
  let client;
  try {
    client = await connectCaseDb(firm);
    const found = await client.query(
      `select id, intake_call_id, case_id, lead_status
       from public.leads
       where ($1::text is not null and phone_e164 = $1)
          or ($2::text is not null and right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = $2)
       order by case when case_id is null and lead_status is distinct from 'Promoted' then 0 else 1 end,
                created_at desc
       limit 1`,
      [phoneE164, key || null],
    );
    const lead = found.rows[0];
    if (!lead) return null;
    let intakeCallId = lead.intake_call_id || null;
    if (!intakeCallId && key) {
      const earlier = await client.query(
        `select intake_call_id
         from public.intake_interactions
         where phone = $1 and intake_call_id is not null
         order by occurred_at desc nulls last
         limit 1`,
        [key],
      );
      intakeCallId = earlier.rows[0]?.intake_call_id || null;
    }
    return {
      leadId: lead.id,
      intakeCallId,
      promoted: Boolean(lead.case_id) || lead.lead_status === "Promoted",
    };
  } catch (err) {
    console.error(`[${firm.id}][history] Could not find the lead:`, err.message);
    return null;
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

// Log every call and text. New facts fill empty intake fields until the case
// is promoted. SMS Follow-Up sends through Quo, so those texts arrive here too.
// Outbound callbacks still fill the form when the conversation is about the
// lead. Firm-sent referrals/declines do not — those facts are not the client's.
async function captureFollowUp(firm, { phone, type, direction, sourceId, content, transcript, quoLink, slackPermalink, extractText, data, caseType = false }) {
  if (!sourceId) return;
  const matter = await findClientMatter(firm, phone);
  const window = getFollowUpWindow(firm, phone);
  const intakeCallId = matter?.intakeCallId || window?.intakeCallId || null;

  const { inserted, missingTable } = await insertInteraction(firm, {
    intakeCallId, phone: phoneKey(phone), phoneE164: leadPhoneE164(phone),
    leadId: matter?.leadId || null, type, direction, sourceId, content, transcript,
    quoLink, slackPermalink, data,
  });
  if (!inserted && !missingTable) return;
  if (inserted) {
    console.log(`[${firm.id}][history] Logged ${type} for ${intakeCallId || "no intake"} (${sourceId})`);
  }
  if (matter?.promoted || !intakeCallId) return;

  const text = String(extractText || "").trim();
  if (text.length < 20) return;
  const extracted = await extractIntake(firm, text, { direction, type, leadPhone: phone });
  if (!extracted) return;
  const staff = await loadStaffDirectory(firm).catch(() => []);
  const heardName = blankLabel(extracted.client?.name) ? null : extracted.client.name;
  if (extracted.client) extracted.client.name = heardName;
  const staffHit = matchStaff(heardName, staff);
  if (staffHit && extracted.client) extracted.client.name = null;
  await rememberClientName(firm, {
    callId: intakeCallId,
    phone,
    clientName: staffHit ? null : heardName,
    staffName: staffHit ? staffHit.name : null,
    evidence: heardName ? `Heard ${heardName}` : null,
  }).catch((err) => console.error(`[${firm.id}][lead] Name check failed:`, err.message));
  const followUpType = knownCaseType(extracted.case_type);
  if (caseType && followUpType && matter?.leadId) {
    let caseClient;
    try {
      caseClient = await connectCaseDb(firm);
      const found = await caseClient.query(`select case_type from public.leads where id = $1`, [matter.leadId]);
      const current = found.rows[0]?.case_type;
      if (found.rows[0] && blankCaseType(current)) await stampLeadCaseType(caseClient, matter.leadId, followUpType, sourceId);
      else if (found.rows[0]) await refineLeadCaseType(caseClient, matter.leadId, current, followUpType, sourceId);
    } catch (err) {
      console.error(`[${firm.id}][lead] Could not save the case type:`, err.message);
    } finally {
      if (caseClient) { try { await caseClient.end(); } catch { /* ignore */ } }
    }
  }
  const added = await mergeIntoIntake(firm, intakeCallId, extracted);
  if (added > 0) {
    console.log(`[${firm.id}][intake] Merged ${added} field(s) into intake ${intakeCallId}`);
    await intakeNotify(firm, `📝 *Intake updated* from ${type} — filled ${added} field${added === 1 ? "" : "s"}${intakeLink(firm, intakeCallId)}`,
      { phone });
  }
}

// --- Inbound email → intake ---

// Normalize the many inbound-parse payload shapes (SendGrid, Mailgun, Postmark,
// CloudMailin) into one flat object.
function normalizeInboundEmail(body) {
  const b = body || {};
  const pick = (...keys) => {
    for (const k of keys) {
      const v = k.split(".").reduce((o, p) => (o == null ? o : o[p]), b);
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const html = pick("html", "HtmlBody", "body-html", "message.html");
  const text = pick("text", "plain", "TextBody", "body-plain", "message.plain", "message.text");
  return {
    from: pick("from", "From", "sender", "envelope.from", "headers.from"),
    to: pick("to", "To", "recipient", "envelope.to", "headers.to"),
    subject: pick("subject", "Subject", "headers.subject"),
    // Strip tags if only HTML was supplied.
    text: text || html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
  };
}

function extractEmailAddress(raw) {
  const m = String(raw || "").match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
  return m ? m[0].toLowerCase() : "";
}

// Find the intake this email belongs to, most reliable signal first:
//  1. a Quo call id anywhere in the subject/body/to (plus-addressing, quoted
//     intake link, or a pasted reference) — unambiguous
//  2. the sender's address matching intakes.email
//  3. a phone number in the text matching intakes.phone
async function matchIntakeForEmail(firm, client, email) {
  const table = firm.intakeConfig?.table || "public.intakes";
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(table)) return null;
  const haystack = `${email.to}\n${email.subject}\n${email.text}`;

  const callIds = [...haystack.matchAll(/\bAC[0-9a-f]{24,}\b/gi)].map((m) => m[0]);
  for (const id of callIds) {
    const { rows } = await client.query(`SELECT call_id, phone FROM ${table} WHERE call_id = $1`, [id]);
    if (rows.length) return { callId: rows[0].call_id, phone: rows[0].phone, via: "call id in email" };
  }

  const sender = extractEmailAddress(email.from);
  if (sender) {
    const { rows } = await client.query(
      `SELECT call_id, phone FROM ${table} WHERE lower(email) = $1 ORDER BY created_at DESC LIMIT 1`, [sender]);
    if (rows.length) return { callId: rows[0].call_id, phone: rows[0].phone, via: `sender email ${sender}` };
  }

  // Phone numbers in the body, matched on last-10 digits.
  const digits = [...haystack.matchAll(/\+?1?[\s.(-]*(\d{3})[\s.)-]*(\d{3})[\s.-]*(\d{4})\b/g)]
    .map((m) => m[1] + m[2] + m[3]);
  for (const d of [...new Set(digits)]) {
    const { rows } = await client.query(
      `SELECT call_id, phone FROM ${table} WHERE right(regexp_replace(phone, '\\D', '', 'g'), 10) = $1
       ORDER BY created_at DESC LIMIT 1`, [d]);
    if (rows.length) return { callId: rows[0].call_id, phone: rows[0].phone, via: `phone ${d} in email` };
  }
  return null;
}

// Ingest one inbound email: match it to an intake, extract, fill-empty merge,
// log the interaction, notify. Unmatched mail alerts by default rather than
// creating a duplicate intake (these are replies to existing matters).
async function handleInboundEmail(firm, req, res) {
  const cfg = firm.intakeConfig || {};
  if (!cfg.enabled || !firm.caseDbUrl) {
    return res.status(503).json({ error: "intake not configured for this firm" });
  }
  const provided = req.get("x-webhook-token") || req.query.token || "";
  if (firm.emailWebhookToken && provided !== firm.emailWebhookToken) {
    return res.status(401).json({ error: "invalid token" });
  }
  res.status(200).json({ received: true });

  try {
    const email = normalizeInboundEmail(req.body);
    if (!email.text && !email.subject) {
      console.warn(`[${firm.id}][email] Empty email payload — keys: [${Object.keys(req.body || {}).join(", ")}]`);
      return;
    }
    const sourceId = `email:${crypto.createHash("sha256")
      .update(`${email.from}|${email.subject}|${email.text}`).digest("hex").slice(0, 32)}`;

    let client;
    let match = null;
    try {
      client = await connectCaseDb(firm);
      match = await matchIntakeForEmail(firm, client, email);
    } finally {
      if (client) { try { await client.end(); } catch { /* ignore */ } }
    }

    if (!match) {
      const who = extractEmailAddress(email.from) || email.from || "unknown sender";
      if (cfg.emailUnmatched !== "create") {
        console.warn(`[${firm.id}][email] No matching intake for ${who} — alerting`);
        if (cfg.emailNotify !== "off") {
          await intakeNotify(firm,
            `📧 *Unmatched intake email* from ${who}\n_${email.subject || "(no subject)"}_\nCouldn't tie it to an existing intake — attach it manually.`);
        }
        return;
      }
      // Opt-in: treat it as a brand-new lead.
      const extracted = await extractIntake(firm, `${email.subject}\n\n${email.text}`, {
        direction: "inbound", type: "email",
      });
      if (!extracted) return;
      const senderEmail = extractEmailAddress(email.from);
      if (senderEmail) extracted.client = { ...(extracted.client || {}), email: senderEmail };
      const { inserted } = await insertIntake(firm, {
        callId: sourceId, phone: extracted.client?.phone || null,
        quoLink: null, transcript: `From: ${email.from}\nSubject: ${email.subject}\n\n${email.text}`,
        data: extracted,
      });
      if (inserted) {
        console.log(`[${firm.id}][email] Created new intake from unmatched email (${sourceId})`);
        if (cfg.emailNotify === "all") {
          await intakeNotify(firm, `📧 *New intake from email* — ${extracted.client?.name || who}${intakeLink(firm, sourceId)}`);
        }
      }
      return;
    }

    console.log(`[${firm.id}][email] Matched intake ${match.callId} via ${match.via}`);
    const { inserted } = await insertInteraction(firm, {
      intakeCallId: match.callId, phone: null, type: "email", direction: "inbound",
      sourceId, content: `Subject: ${email.subject}\n\n${email.text}`.slice(0, 20000),
      transcript: null, quoLink: null,
    });
    // Dedup: already ingested this exact email.
    if (!inserted && !firm._warnedNoInteractions?.has(cfg.interactionsTable)) return;

    const extracted = await extractIntake(firm, `${email.subject}\n\n${email.text}`, {
      direction: "inbound", type: "email", leadPhone: match.phone,
    });
    if (!extracted) return;
    const added = await mergeIntoIntake(firm, match.callId, extracted);
    if (added > 0) {
      console.log(`[${firm.id}][email] Merged ${added} field(s) into intake ${match.callId}`);
      if (cfg.emailNotify === "all") {
        await intakeNotify(firm,
          `📧 *Intake updated* from email — filled ${added} field${added === 1 ? "" : "s"}${intakeLink(firm, match.callId)}`,
          { phone: match.phone });
      }
    }
  } catch (err) {
    console.error(`[${firm.id}][email] Error:`, err.message);
  }
}

// Backfill: pull messages/calls with this caller from BEFORE the intake call
// (within the same look-back window) so texts sent ahead of the qualifying call
// aren't missed. Logs each as an interaction, then does ONE extraction over the
// combined text and merges it into the intake. Best-effort.
async function backfillFollowUps(firm, { externalPhone, intakeCallId }) {
  if (!firm.quoApiKey || !externalPhone) return;
  const hours = firm.intakeConfig?.followUpHours || 72;
  const sinceMs = Date.now() - hours * 3600 * 1000;
  const phoneIds = await loadQuoPhoneNumberIds(firm);
  if (!phoneIds.length) return;

  const items = [];
  for (const pid of phoneIds) {
    const [messages, calls] = await Promise.all([
      fetchQuoHistory(firm, "messages", pid, externalPhone),
      fetchQuoHistory(firm, "calls", pid, externalPhone),
    ]);
    for (const m of messages) {
      const at = Date.parse(m.createdAt || m.sentAt || 0);
      if (!Number.isFinite(at) || at < sinceMs) continue;
      items.push({
        type: "text", sourceId: m.id, at,
        direction: m.direction === "outgoing" ? "outbound" : "inbound",
        content: m.text || m.body || "",
      });
    }
    for (const c of calls) {
      if (c.id === intakeCallId) continue; // the qualifying call itself
      const at = Date.parse(c.createdAt || c.answeredAt || 0);
      if (!Number.isFinite(at) || at < sinceMs) continue;
      items.push({
        type: "call", sourceId: c.id, at,
        direction: c.direction === "outgoing" ? "outbound" : "inbound",
        content: quoCallSummary(c), quoLink: quoCallDeepLink(c),
        needsTranscript: true,
      });
    }
  }
  if (!items.length) return;

  // Oldest first; cap transcript fetches to keep this bounded.
  items.sort((a, b) => a.at - b.at);
  let transcriptBudget = 5;
  const texts = [];
  let logged = 0;

  for (const it of items) {
    let transcript = null;
    if (it.needsTranscript && transcriptBudget > 0) {
      transcript = await fetchCallTranscript(firm, it.sourceId);
      transcriptBudget--;
    }
    const { inserted } = await insertInteraction(firm, {
      intakeCallId, phone: phoneKey(externalPhone), type: it.type,
      direction: it.direction, sourceId: it.sourceId,
      content: it.content || null, transcript, quoLink: it.quoLink || null,
    });
    if (!inserted) continue; // already captured live
    logged++;
    const t = (transcript || it.content || "").trim();
    if (t) {
      const outbound = it.direction === "outbound" || it.direction === "outgoing";
      texts.push(`[${outbound ? "OUTBOUND from the firm" : "INBOUND from the client"} — ${it.type}]\n${t}`);
    }
  }
  if (!logged) return;
  console.log(`[${firm.id}][backfill] Logged ${logged} prior interaction(s) for intake ${intakeCallId}`);

  if (!texts.length) return;
  const extracted = await extractIntake(firm, texts.join("\n\n"), {
    direction: "inbound", type: "backfill", leadPhone: externalPhone,
  });
  if (!extracted) return;
  const added = await mergeIntoIntake(firm, intakeCallId, extracted);
  if (added > 0) {
    console.log(`[${firm.id}][backfill] Merged ${added} field(s) from prior messages into ${intakeCallId}`);
    await intakeNotify(firm, `📝 *Intake updated* from ${logged} earlier message${logged === 1 ? "" : "s"} — filled ${added} field${added === 1 ? "" : "s"}${intakeLink(firm, intakeCallId)}`,
      { phone: externalPhone });
  }
}

// On startup, rehydrate follow-up windows from recent intakes so a redeploy
// doesn't drop active windows.
async function loadFollowUpWindows(firm) {
  if (!firm.intakeConfig?.enabled || !firm.caseDbUrl) return;
  const table = firm.intakeConfig?.table || "public.intakes";
  const hours = firm.intakeConfig?.followUpHours || 72;
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(table)) return;
  let client;
  try {
    client = await connectCaseDb(firm);
    const { rows } = await client.query(
      `SELECT call_id, phone, extract(epoch from created_at) * 1000 as created_ms
       FROM ${table} WHERE created_at > now() - ($1 || ' hours')::interval`,
      [String(hours)],
    );
    let n = 0;
    for (const r of rows) {
      const key = phoneKey(r.phone);
      if (!key) continue;
      firm.followUpWindows.set(key, { intakeCallId: r.call_id, expiresAt: Number(r.created_ms) + hours * 3600 * 1000 });
      n++;
    }
    if (n) console.log(`[${firm.id}][follow-up] Rehydrated ${n} active window(s)`);
  } catch (err) {
    console.error(`[${firm.id}][follow-up] Rehydrate error:`, err.message);
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

async function loadQuoUsers(firm) {
  if (!firm.quoApiKey) return;
  console.log(`[${firm.id}][quo-users] Fetching users from Quo API...`);
  try {
    const res = await fetchWithRetry("https://api.openphone.com/v1/users", {
      headers: { Authorization: firm.quoApiKey },
    }, { label: `${firm.id}][quo-users` });
    if (!res.ok) {
      console.error(`[${firm.id}][quo-users] Quo API responded ${res.status}: ${await res.text()}`);
      return;
    }
    const json = await res.json();
    const users = json.data || [];
    const staff = await loadStaffDirectory(firm).catch(() => []);
    const staffByEmail = new Map(
      staff
        .filter((person) => person.email && !/^(referred|legal assistant)$/i.test(person.name))
        .map((person) => [String(person.email).trim().toLowerCase(), person.name]),
    );
    firm.quoUsersCache.clear();
    for (const user of users) {
      const quoName = cleanQuoDisplayName(
        [user.firstName, user.lastName].filter(Boolean).join(" ").trim() ||
          user.name ||
          user.email ||
          "",
      );
      const email = String(user.email || "").trim().toLowerCase();
      const fromDirectory = email ? staffByEmail.get(email) : null;
      // Prefer the staff directory when Quo labels seats generically (Intake Specialist, Attorney 1).
      const name = fromDirectory || quoName;
      if (user.id && name) firm.quoUsersCache.set(user.id, name);
    }
    console.log(`[${firm.id}][quo-users] Loaded ${firm.quoUsersCache.size} users`);
  } catch (err) {
    console.error(`[${firm.id}][quo-users] Error fetching users:`, err.message);
  }
}

function cleanQuoDisplayName(name) {
  return String(name || "")
    .replace(/\s+ES\s+\d{3,}\s*$/i, "")
    .replace(/\s+#?\d{3,5}\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getQuoUserName(firm, userId) {
  if (!userId) return null;
  const raw = firm.quoUsersCache.get(userId);
  if (!raw) return null;
  return cleanQuoDisplayName(raw) || raw;
}

function matchHandlerFromTranscript(transcript, candidateNames) {
  const text = String(transcript || "");
  if (!text || !candidateNames?.length) return null;
  const head = text.slice(0, 3500);
  const sorted = [...candidateNames]
    .filter((n) => n && String(n).trim().length >= 2)
    .map((n) => cleanQuoDisplayName(n) || String(n).trim())
    .sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const intro = new RegExp(
      `(?:this is|i(?:'m| am)|my name is|speaking(?: with)?|` +
        `hablas?\\s+con|le\\s+habla|mi\\s+nombre\\s+es|soy)\\s+${esc}\\b` +
        `|\\b${esc}\\s+(?:speaking|here)`,
      "i",
    );
    if (intro.test(head) || intro.test(text)) return name;
  }
  for (const name of sorted) {
    if (name.split(/\s+/).length < 2) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${esc}\\b`, "i").test(head)) return name;
  }
  return null;
}

/**
 * Who handled the call is the Quo user on answeredBy / userId — never a phone-line
 * label (Leads, RJL Main Line) and never an LLM guess from the transcript.
 */
function resolveCallHandlerName(firm, { handlerId, handlerName }) {
  return (
    cleanQuoDisplayName(handlerName) ||
    getQuoUserName(firm, handlerId) ||
    null
  );
}

async function fetchCallFromQuo(firm, callId) {
  if (!firm.quoApiKey || !callId) return null;
  try {
    const res = await fetchWithRetry(`https://api.openphone.com/v1/calls/${callId}`, {
      headers: { Authorization: firm.quoApiKey },
    }, { label: `${firm.id}][call-check` });
    if (!res.ok) {
      // Include the id and body — a bare status code isn't diagnosable.
      const body = await res.text().catch(() => "");
      const tooManyParticipants = res.status === 400 && /too many participants/i.test(body);
      if (tooManyParticipants) {
        // Quo cannot return group/transfer legs via GET /calls/{id}. Webhooks
        // still carry from/to/answeredBy — treat as a soft, permanent miss.
        // Miss snapshots still discover conference joiners via actorId list-calls.
        console.warn(`[${firm.id}][call-check] Quo API cannot fetch ${callId} (too many participants) — using webhook payload only`);
        return { __unsupported: true, reason: "too_many_participants" };
      }
      console.error(`[${firm.id}][call-check] Quo API responded ${res.status} for callId=${callId}: ${body.slice(0, 300)}`);
      return null;
    }
    const json = await res.json();
    return json.data || json;
  } catch (err) {
    console.error(`[${firm.id}][call-check] Error fetching call:`, err.message);
    return null;
  }
}

/**
 * Live calls for one Quo user (including conference joins where they aren't
 * answeredBy). Quo's 2026-03-30 list-calls lives at api.quo.com/calls — the
 * legacy openphone.com/v1/calls endpoint requires phoneNumberId+participants
 * and rejects actorId-only queries (400), which made every pre-tag refresh
 * see on_call=0 and tag people who were already busy.
 */
async function fetchActiveCallsForActor(firm, actorId) {
  if (!firm.quoApiKey || !actorId) return [];
  try {
    const url = new URL("https://api.quo.com/calls");
    url.searchParams.set("actorId", String(actorId));
    // Live legs only — conference joiners show up under their own actorId.
    for (const st of ["in-progress", "ringing", "answered"]) {
      url.searchParams.append("status[in]", st);
    }
    url.searchParams.set("maxResults", "10");
    let res = await fetchWithRetry(url.toString(), {
      headers: {
        Authorization: firm.quoApiKey,
        "Quo-Api-Version": "2026-03-30",
      },
    }, { label: `${firm.id}][active-calls`, attempts: 2 });
    if (!res.ok && (res.status === 400 || res.status === 404 || res.status === 422)) {
      const fallback = new URL("https://api.quo.com/calls");
      fallback.searchParams.set("actorId", String(actorId));
      fallback.searchParams.set("status", "in-progress");
      fallback.searchParams.set("maxResults", "10");
      res = await fetchWithRetry(fallback.toString(), {
        headers: {
          Authorization: firm.quoApiKey,
          "Quo-Api-Version": "2026-03-30",
        },
      }, { label: `${firm.id}][active-calls`, attempts: 2 });
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(
        `[${firm.id}][active-calls] List calls for ${actorId} → ${res.status}: ${body.slice(0, 200)}`,
      );
      return [];
    }
    const json = await res.json();
    const rows = Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []);
    return rows.filter((c) => {
      const st = String(c?.status || "").toLowerCase();
      return ["in-progress", "ringing", "answered", "initiated", "queued"].includes(st);
    });
  } catch (err) {
    console.warn(`[${firm.id}][active-calls] Error for ${actorId}:`, err.message);
    return [];
  }
}

// Fetch the verbatim call transcript from Quo. The /call-summary webhook only
// carries the AI summary (lossy), so intake extraction reads this instead.
// Returns the transcript as speaker-labeled text, or null if unavailable/not ready.
async function fetchCallTranscript(firm, callId) {
  if (!firm.quoApiKey || !callId) return null;
  try {
    const res = await fetchWithRetry(`https://api.openphone.com/v1/call-transcripts/${callId}`, {
      headers: { Authorization: firm.quoApiKey },
    }, { label: `${firm.id}][transcript` });
    if (!res.ok) {
      console.warn(`[${firm.id}][transcript] Quo API responded ${res.status} for ${callId}`);
      return null;
    }
    const json = await res.json();
    const data = json.data || json;
    const dialogue = data.dialogue || data.segments || [];
    if (!Array.isArray(dialogue) || dialogue.length === 0) {
      console.warn(`[${firm.id}][transcript] No transcript dialogue for ${callId} (status: ${data.status || "?"})`);
      return null;
    }
    return dialogue
      .map((seg) => {
        const who = seg.identifier || seg.speaker || seg.userId || "";
        const content = seg.content || seg.text || "";
        return who ? `${who}: ${content}` : content;
      })
      .filter(Boolean)
      .join("\n");
  } catch (err) {
    console.error(`[${firm.id}][transcript] Error fetching transcript:`, err.message);
    return null;
  }
}

// --- Quo history (used to backfill interactions from BEFORE the intake call) ---

// Quo's /v1/messages and /v1/calls require the firm's own phoneNumberId, not the
// E.164 number — fetch and cache the account's phone number IDs.
async function loadQuoPhoneNumberIds(firm) {
  if (!firm.quoApiKey) return [];
  if (firm.quoPhoneNumberIds?.length) return firm.quoPhoneNumberIds;
  try {
    const res = await fetchWithRetry("https://api.openphone.com/v1/phone-numbers", {
      headers: { Authorization: firm.quoApiKey },
    }, { label: `${firm.id}][quo-numbers` });
    if (!res.ok) {
      console.warn(`[${firm.id}][quo-numbers] Quo API responded ${res.status}`);
      return [];
    }
    const json = await res.json();
    const ids = (json.data || []).map((p) => p.id).filter(Boolean);
    firm.quoPhoneNumberIds = ids;
    console.log(`[${firm.id}][quo-numbers] Loaded ${ids.length} phone number id(s)`);
    return ids;
  } catch (err) {
    console.error(`[${firm.id}][quo-numbers] Error:`, err.message);
    return [];
  }
}

// List recent messages or calls between one of the firm's lines and `participant`.
async function fetchQuoHistory(firm, kind, phoneNumberId, participant, maxResults = 25) {
  try {
    const url = new URL(`https://api.openphone.com/v1/${kind}`);
    url.searchParams.set("phoneNumberId", phoneNumberId);
    url.searchParams.append("participants[]", participant);
    url.searchParams.set("maxResults", String(maxResults));
    const res = await fetchWithRetry(url.toString(), {
      headers: { Authorization: firm.quoApiKey },
    }, { label: `${firm.id}][backfill` });
    if (!res.ok) {
      // Log the body — Quo's 400s name the offending param (as the contacts
      // maxResults cap did), which a bare status code can't tell us.
      const body = await res.text().catch(() => "");
      console.warn(`[${firm.id}][backfill] ${kind} responded ${res.status}: ${body.slice(0, 300)}`);
      return [];
    }
    const json = await res.json();
    return json.data || [];
  } catch (err) {
    console.error(`[${firm.id}][backfill] Error fetching ${kind}:`, err.message);
    return [];
  }
}

function quoCallSummary(call) {
  const raw = call?.summary;
  if (Array.isArray(raw)) return raw.filter(Boolean).join(" ");
  return typeof raw === "string" && raw.trim() ? raw.trim() : "";
}

function quoCallDeepLink(call) {
  const pn = call?.phoneNumberId;
  const conv = call?.conversationId;
  const id = call?.id;
  if (pn && conv && id) return `https://my.quo.com/inbox/${pn}/c/${conv}?at=${id}`;
  return null;
}

// === Slack API (per-firm) ===

async function loadSlackChannels(firm) {
  if (!firm.slackBotToken) return;
  console.log(`[${firm.id}][slack] Loading channels...`);
  let cursor = "";
  let total = 0;
  try {
    do {
      const url = new URL("https://slack.com/api/conversations.list");
      url.searchParams.set("types", "public_channel,private_channel");
      url.searchParams.set("limit", "200");
      url.searchParams.set("exclude_archived", "true");
      if (cursor) url.searchParams.set("cursor", cursor);
      const res = await fetchWithRetry(url.toString(), {
        headers: { Authorization: `Bearer ${firm.slackBotToken}` },
      }, { label: `${firm.id}][slack` });
      const json = await res.json();
      if (!json.ok) {
        console.error(`[${firm.id}][slack] channels error: ${json.error}`);
        break;
      }
      for (const ch of json.channels || []) {
        firm.slackChannels.set(ch.name, { id: ch.id, topic: ch.topic?.value || "" });
      }
      total += (json.channels || []).length;
      cursor = json.response_metadata?.next_cursor || "";
    } while (cursor);
    console.log(`[${firm.id}][slack] Loaded ${total} channels`);
  } catch (err) {
    console.error(`[${firm.id}][slack] Error loading channels:`, err.message);
  }
}

async function loadSlackUsers(firm) {
  if (!firm.slackBotToken) return;
  console.log(`[${firm.id}][slack] Loading users...`);
  let cursor = "";
  let total = 0;
  try {
    do {
      const url = new URL("https://slack.com/api/users.list");
      url.searchParams.set("limit", "200");
      if (cursor) url.searchParams.set("cursor", cursor);
      const res = await fetchWithRetry(url.toString(), {
        headers: { Authorization: `Bearer ${firm.slackBotToken}` },
      }, { label: `${firm.id}][slack` });
      const json = await res.json();
      if (!json.ok) {
        console.error(`[${firm.id}][slack] users error: ${json.error}`);
        break;
      }
      for (const user of json.members || []) {
        if (user.deleted) continue;
        if (user.is_bot) {
          // Bot users are excluded from slackUsers (they're not staff), but we
          // index them separately so an app can be @-mentioned. Slack exposes
          // the owning app on profile.api_app_id, which is how an App ID (A…)
          // resolves to the member ID (U…) that <@…> actually needs.
          const appId = user.profile?.api_app_id;
          if (appId) firm.slackBots.set(appId, user.id);
          const botName = (user.profile?.display_name || user.real_name || user.name || "").toLowerCase().trim();
          if (botName) firm.slackBots.set(botName, user.id);
          continue;
        }
        const displayName = (user.profile?.display_name || "").toLowerCase().trim();
        const realName = (user.real_name || "").toLowerCase().trim();
        const firstName = (user.profile?.first_name || "").toLowerCase().trim();
        if (displayName) firm.slackUsers.set(displayName, user.id);
        if (realName) firm.slackUsers.set(realName, user.id);
        if (firstName) firm.slackUsers.set(firstName, user.id);
      }
      total += (json.members || []).length;
      cursor = json.response_metadata?.next_cursor || "";
    } while (cursor);
    console.log(`[${firm.id}][slack] Loaded ${total} users, ${firm.slackUsers.size} name mappings, ${firm.slackBots.size} bot mappings`);
  } catch (err) {
    console.error(`[${firm.id}][slack] Error loading users:`, err.message);
  }
}

async function postViaBot(firm, channelId, text) {
  if (!firm.slackBotToken) return false;
  try {
    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${firm.slackBotToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: channelId, text }),
    });
    const json = await res.json();
    if (!json.ok) {
      console.error(`[${firm.id}][slack-bot] Error posting to ${channelId}: ${json.error}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[${firm.id}][slack-bot] Error:`, err.message);
    return false;
  }
}

// How far back we hunt for an existing #lead-calls parent by phone.
const LEAD_THREAD_LOOKBACK_DAYS = 7;

async function fetchLeadChannelHistory(firm) {
  if (!firm.slackBotToken || !firm.slackLeadCallsChannelId) return [];
  const allMessages = [];
  const oldest = Math.floor((Date.now() - LEAD_THREAD_LOOKBACK_DAYS * 24 * 60 * 60 * 1000) / 1000);
  let cursor = "";
  try {
    do {
      const url = new URL("https://slack.com/api/conversations.history");
      url.searchParams.set("channel", firm.slackLeadCallsChannelId);
      url.searchParams.set("limit", "200");
      url.searchParams.set("oldest", String(oldest));
      if (cursor) url.searchParams.set("cursor", cursor);
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${firm.slackBotToken}` },
      });
      const json = await res.json();
      if (!json.ok) {
        console.error(`[${firm.id}][lead-thread] Slack API error: ${json.error}`);
        break;
      }
      allMessages.push(...(json.messages || []));
      cursor = json.response_metadata?.next_cursor || "";
    } while (cursor);
    console.log(`[${firm.id}][lead-thread] Fetched ${allMessages.length} total messages from lead-calls (${LEAD_THREAD_LOOKBACK_DAYS} days)`);
    return allMessages;
  } catch (err) {
    console.error(`[${firm.id}][lead-thread] Error fetching history:`, err.message);
    return allMessages;
  }
}

async function findThreadByPhone(firm, phoneNumber, { retry = true } = {}) {
  if (!firm.slackBotToken || !firm.slackLeadCallsChannelId || !phoneNumber) return null;
  const last10 = lastTenDigits(phoneNumber);
  console.log(`[${firm.id}][lead-thread] Searching for phone ${phoneNumber} (last10: ${last10})`);
  let messages = await fetchLeadChannelHistory(firm);
  let threadTs = searchChannelHistoryForPhone(messages, phoneNumber);
  if (threadTs) return threadTs;
  if (!retry) {
    console.log(`[${firm.id}][lead-thread] No thread found for ${phoneNumber} — posting standalone`);
    return null;
  }
  console.log(`[${firm.id}][lead-thread] No thread found for ${phoneNumber}, retrying in 5s...`);
  await sleep(5000);
  messages = await fetchLeadChannelHistory(firm);
  threadTs = searchChannelHistoryForPhone(messages, phoneNumber);
  if (threadTs) return threadTs;
  console.log(`[${firm.id}][lead-thread] No thread found for ${phoneNumber} after retry`);
  return null;
}

async function getSlackPermalink(firm, channelId, messageTs) {
  if (!firm.slackBotToken || !channelId || !messageTs) return null;
  try {
    const url = new URL("https://slack.com/api/chat.getPermalink");
    url.searchParams.set("channel", channelId);
    url.searchParams.set("message_ts", messageTs);
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${firm.slackBotToken}` },
    });
    const json = await res.json();
    if (!json.ok) {
      console.error(`[${firm.id}][permalink] Slack API error: ${json.error}`);
      return null;
    }
    return json.permalink || null;
  } catch (err) {
    console.error(`[${firm.id}][permalink] Error:`, err.message);
    return null;
  }
}

// Permalink for the thread root (what Docket Flow should open), falling back
// to the specific message if this post started the thread or the root lookup fails.
async function getSlackThreadPermalink(firm, channelId, parentTs, messagePermalink = null, messageTs = null) {
  if (parentTs && channelId && parentTs !== messageTs) {
    const root = await getSlackPermalink(firm, channelId, parentTs);
    if (root) return root;
  }
  return messagePermalink || null;
}

// skipThreadSearch: post as a standalone message without hunting for a prior
// thread (used for closed-client alerts, which never have one — the search
// would cost two history fetches and a 5s retry for nothing).
// mentionUsers: always @-mention, even when not threaded.
async function postLeadToSlack(firm, text, phoneFrom, phoneTo,
  { mentionUsersIfThreaded = [], skipThreadSearch = false, mentionUsers = [], threadRetry = true } = {}) {
  if (firm.slackBotToken && firm.slackLeadCallsChannelId) {
    try {
      const phones = [phoneFrom, phoneTo].filter(Boolean);
      let threadTs = null;
      if (!skipThreadSearch) {
        for (const phone of phones) {
          if (firm.phoneLines[phone]) continue;
          threadTs = await findThreadByPhone(firm, phone, { retry: threadRetry });
          if (threadTs) break;
        }
      }
      const finalText = mentionUsers.length
        ? insertMentionsAfterTitle(text, mentionUsers)
        : (threadTs ? insertMentionsAfterTitle(text, mentionUsersIfThreaded) : text);
      const body = { channel: firm.slackLeadCallsChannelId, text: finalText };
      if (threadTs) {
        body.thread_ts = threadTs;
        console.log(`[${firm.id}][lead-calls] Replying in thread ${threadTs}`);
      }
      const res = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${firm.slackBotToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!json.ok) {
        console.error(`[${firm.id}][lead-calls] Slack API error: ${json.error}`);
        await postToSlack(firm.slackWebhooks.leadCalls, text);
        return null;
      }
      console.log(`[${firm.id}][lead-calls] Posted via Slack API (threaded: ${!!threadTs})`);
      const msgTs = json.ts;
      if (msgTs) {
        const permalink = await getSlackPermalink(firm, firm.slackLeadCallsChannelId, msgTs);
        console.log(`[${firm.id}][lead-calls] Permalink: ${permalink || "null"}`);
        // parentTs is what later messages should thread under: the existing
        // thread if we replied into one, otherwise this new top-level post.
        return {
          permalink,
          ts: msgTs,
          parentTs: threadTs || msgTs,
          channelId: firm.slackLeadCallsChannelId,
        };
      }
      console.warn(`[${firm.id}][lead-calls] No ts in Slack response — cannot build permalink`);
      return null;
    } catch (err) {
      console.error(`[${firm.id}][lead-calls] Slack API error:`, err.message);
      await postToSlack(firm.slackWebhooks.leadCalls, text);
    }
  } else {
    await postToSlack(firm.slackWebhooks.leadCalls, text);
  }
  return null;
}

async function threadInLeadChannelIfMatch(firm, text, phoneFrom, phoneTo, { mentionUsers = [] } = {}) {
  if (!firm.slackBotToken || !firm.slackLeadCallsChannelId) return null;
  const phones = [phoneFrom, phoneTo].filter(Boolean);
  let threadTs = null;
  const searched = [];
  for (const phone of phones) {
    if (firm.phoneLines[phone]) continue;
    // Quo contact renamed with a case number → signed/cased. Stop lead-calls
    // threading; case channel handles them. Closed-client alerts use
    // postLeadToSlack separately and are unchanged.
    if (isExistingClient(firm, phone)) {
      console.log(
        `[${firm.id}][lead-thread] Skipping — contact has case number (${getContactName(firm, phone)}); case channel only`,
      );
      return null;
    }
    searched.push(phone);
    const messages = await fetchLeadChannelHistory(firm);
    threadTs = searchChannelHistoryForPhone(messages, phone);
    if (threadTs) break;
  }
  if (!threadTs) {
    console.log(
      `[${firm.id}][lead-thread] No #lead-calls thread for ${searched.join(" / ") || "(no external phone)"} — skipping lead-calls post`,
    );
    return null;
  }
  const finalText = insertMentionsAfterTitle(text, mentionUsers);
  try {
    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${firm.slackBotToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        channel: firm.slackLeadCallsChannelId,
        text: finalText,
        thread_ts: threadTs,
      }),
    });
    const json = await res.json();
    if (json.ok) {
      console.log(`[${firm.id}][lead-thread] Threaded event in lead-calls (ts: ${threadTs})`);
      const msgTs = json.ts;
      const permalink = msgTs ? await getSlackPermalink(firm, firm.slackLeadCallsChannelId, msgTs) : null;
      return { permalink, ts: msgTs, parentTs: threadTs, channelId: firm.slackLeadCallsChannelId };
    }
    console.error(`[${firm.id}][lead-thread] Slack API error: ${json.error}`);
  } catch (err) {
    console.error(`[${firm.id}][lead-thread] Error:`, err.message);
  }
  return null;
}

async function fetchLegalAssistantHistory(firm) {
  if (!firm.slackBotToken || !firm.slackLegalAssistantChannelId) return [];
  const allMessages = [];
  const oneDayAgo = Math.floor((Date.now() - 24 * 60 * 60 * 1000) / 1000);
  let cursor = "";
  try {
    do {
      const url = new URL("https://slack.com/api/conversations.history");
      url.searchParams.set("channel", firm.slackLegalAssistantChannelId);
      url.searchParams.set("limit", "200");
      url.searchParams.set("oldest", String(oneDayAgo));
      if (cursor) url.searchParams.set("cursor", cursor);
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${firm.slackBotToken}` },
      });
      const json = await res.json();
      if (!json.ok) {
        console.error(`[${firm.id}][la-thread] Slack API error: ${json.error}`);
        break;
      }
      allMessages.push(...(json.messages || []));
      cursor = json.response_metadata?.next_cursor || "";
    } while (cursor);
    return allMessages;
  } catch (err) {
    console.error(`[${firm.id}][la-thread] Error fetching history:`, err.message);
    return allMessages;
  }
}

async function postToLegalAssistant(firm, text, phoneFrom, phoneTo) {
  if (firm.slackBotToken && firm.slackLegalAssistantChannelId) {
    try {
      const phones = [phoneFrom, phoneTo].filter(Boolean);
      let threadTs = null;
      const messages = await fetchLegalAssistantHistory(firm);
      for (const phone of phones) {
        if (firm.phoneLines[phone]) continue;
        threadTs = searchChannelHistoryForPhone(messages, phone);
        if (threadTs) break;
      }
      const body = { channel: firm.slackLegalAssistantChannelId, text };
      if (threadTs) {
        body.thread_ts = threadTs;
        console.log(`[${firm.id}][la-thread] Replying in thread ${threadTs}`);
      }
      const res = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${firm.slackBotToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!json.ok) {
        console.error(`[${firm.id}][la-thread] Slack API error: ${json.error}`);
        await postToSlack(firm.slackWebhooks.legalAssistant, text);
        return null;
      }
      console.log(`[${firm.id}][la-thread] Posted via Slack API (threaded: ${!!threadTs})`);
      const msgTs = json.ts || null;
      return {
        ts: msgTs,
        parentTs: threadTs || msgTs,
        channelId: firm.slackLegalAssistantChannelId,
      };
    } catch (err) {
      console.error(`[${firm.id}][la-thread] Error:`, err.message);
    }
  }
  await postToSlack(firm.slackWebhooks.legalAssistant, text);
  return null;
}

async function joinChannel(firm, channelId) {
  try {
    const res = await fetchWithRetry("https://slack.com/api/conversations.join", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${firm.slackBotToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: channelId }),
    }, { label: `${firm.id}][case-channel` });
    const json = await res.json();
    if (!json.ok && json.error !== "already_in_channel") {
      console.error(`[${firm.id}][case-channel] Failed to join channel: ${json.error}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[${firm.id}][case-channel] Error joining channel:`, err.message);
    return false;
  }
}

// Auto-join the two "hub" channels the router reads history from and threads
// into (#lead-calls, #legalassistant-phone). Unlike case channels these aren't
// joined on demand, so without this the bot hits not_in_channel. Public channels
// join automatically; private ones can't be self-joined and must be invited.
async function ensureHubChannelsJoined(firm) {
  if (!firm.slackBotToken) return;
  const hubs = [
    ["lead-calls", firm.slackLeadCallsChannelId],
    ["legalassistant-phone", firm.slackLegalAssistantChannelId],
  ];
  for (const [label, id] of hubs) {
    if (!id) continue;
    const ok = await joinChannel(firm, id);
    if (ok) {
      console.log(`[${firm.id}][startup] In ${label} channel (${id})`);
    } else {
      console.warn(`[${firm.id}][startup] Could NOT auto-join ${label} (${id}) — if it's a private channel, invite the bot manually with /invite`);
    }
  }
}

async function fetchChannelTopic(firm, channelId) {
  try {
    const url = new URL("https://slack.com/api/conversations.info");
    url.searchParams.set("channel", channelId);
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${firm.slackBotToken}` },
    });
    const json = await res.json();
    if (!json.ok) {
      console.error(`[${firm.id}][case-channel] conversations.info error: ${json.error}`);
      return null;
    }
    return json.channel?.topic?.value || "";
  } catch (err) {
    console.error(`[${firm.id}][case-channel] Error fetching channel topic:`, err.message);
    return null;
  }
}

// Channel topics list roles in a fixed order: Attorney | Paralegal | LA.
// includeLA=false drops the 3rd mention (the legal assistant) so they aren't
// pinged on posts a human already handled. Topics with only 2 names are
// unaffected.
const TOPIC_LA_INDEX = 2;

function extractMentionsFromTopic(firm, topic, { includeLA = true } = {}) {
  if (!topic) return "";
  const trim = (list) => (includeLA ? list : list.slice(0, TOPIC_LA_INDEX));

  const userIdMatches = topic.match(/<@(U[A-Z0-9]+)>/g);
  if (userIdMatches && userIdMatches.length > 0) {
    const kept = trim(userIdMatches);
    console.log(`[${firm.id}][mentions] Found ${userIdMatches.length} user mentions in topic, tagging ${kept.length}${includeLA ? "" : " (LA excluded)"}`);
    return kept.length ? kept.join(" ") + "\n" : "";
  }
  const atMatches = topic.match(/@(\w+)/g);
  if (!atMatches) {
    console.log(`[${firm.id}][mentions] No mentions found in topic: "${topic}"`);
    return "";
  }
  // Resolve names first so positions still line up when one fails to resolve.
  const resolved = atMatches.map((atName) => {
    const name = atName.slice(1).toLowerCase();
    const userId = firm.slackUsers.get(name);
    if (!userId) console.log(`[${firm.id}][mentions] Could not resolve "${name}" to a Slack user`);
    return userId ? `<@${userId}>` : null;
  });
  const mentions = trim(resolved).filter(Boolean);
  if (mentions.length > 0) {
    console.log(`[${firm.id}][mentions] Resolved ${mentions.length}/${atMatches.length} mentions${includeLA ? "" : " (LA excluded)"}`);
  }
  return mentions.length > 0 ? mentions.join(" ") + "\n" : "";
}

function findChannelByCaseNumber(firm, caseNumber) {
  for (const [name, info] of firm.slackChannels) {
    if (name.endsWith("-" + caseNumber) || name.endsWith(caseNumber)) {
      return { name, ...info };
    }
  }
  return null;
}

async function postToCaseChannel(firm, text, phoneFrom, phoneTo, { skipMentions = false, includeLA = true } = {}) {
  if (!firm.slackBotToken) return;
  const phones = [phoneFrom, phoneTo].filter(Boolean);
  for (const phone of phones) {
    const contactName = getContactName(firm, phone);
    const caseNumber = extractCaseNumber(contactName);
    console.log(`[${firm.id}][case-channel] Phone: ${phone}, Contact: ${contactName || "none"}, Case#: ${caseNumber || "none"}`);
    if (!caseNumber) continue;
    let channel = findChannelByCaseNumber(firm, caseNumber);
    if (!channel) {
      console.log(`[${firm.id}][case-channel] No cached channel for case ${caseNumber}, refreshing...`);
      await loadSlackChannels(firm);
      channel = findChannelByCaseNumber(firm, caseNumber);
    }
    if (!channel) {
      console.log(`[${firm.id}][case-channel] No channel found for case ${caseNumber}`);
      continue;
    }
    const joined = await joinChannel(firm, channel.id);
    if (!joined) continue;
    const liveTopic = skipMentions ? null : await fetchChannelTopic(firm, channel.id);
    const mentions = skipMentions ? "" : extractMentionsFromTopic(firm, liveTopic ?? channel.topic, { includeLA });
    // Flag closed/archived cases so the team knows it's a former client.
    const closed = isClosedStatus(firm, getCaseStatus(firm, caseNumber));
    const closedFlag = closed ? "⚠️ *CLOSED CASE — former client*\n" : "";
    const caseText = mentions + closedFlag + text;
    const ok = await postViaBot(firm, channel.id, caseText);
    if (ok) {
      console.log(`[${firm.id}][case-channel] Posted to #${channel.name}${mentions ? " with mentions" : ""}${closed ? " [CLOSED CASE]" : ""}`);
    }
  }
}

// Hand texted photos to the file sorter, which saves them into the case's Dropbox
// Photos folder. Best-effort: a failure here never blocks the Slack posts.
const FILE_SORTER_INGEST_URL = (process.env.FILE_SORTER_INGEST_URL || "").replace(/\/$/, "");
const FILE_SORTER_INGEST_SECRET = process.env.FILE_SORTER_INGEST_SECRET || "";

async function forwardCasePhotosToFileSorter(firm, { phone, media, messageId, sentAt }) {
  if (!FILE_SORTER_INGEST_URL || !FILE_SORTER_INGEST_SECRET) return;
  const images = (media || [])
    .map((m) => ({ url: m?.url || (typeof m === "string" ? m : ""), type: m?.type || "" }))
    .filter((m) => m.url && m.type.toLowerCase().startsWith("image/"));
  if (images.length === 0 || !messageId) return;

  const contactName = getContactName(firm, phone);
  const caseNumber = extractCaseNumber(contactName);
  if (!caseNumber) return;
  const senderName = (contactName || "").replace(/\b\d{3,5}\b/g, "").replace(/\s+/g, " ").trim();

  try {
    const res = await fetch(`${FILE_SORTER_INGEST_URL}/ingest/case-photos`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Secret": FILE_SORTER_INGEST_SECRET },
      body: JSON.stringify({ caseNumber, messageId, senderName, sentAt, media: images }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    console.log(`[${firm.id}][case-photos] Forwarded ${images.length} photo(s) for case ${caseNumber}`);
  } catch (err) {
    console.error(`[${firm.id}][case-photos] Forward failed:`, err.message);
  }
}

// === Call Cache + Fallback (per-firm) ===

function cacheCall(firm, callId, info) {
  firm.callCache.set(callId, { ...info, cachedAt: Date.now() });
  for (const [key, val] of firm.callCache) {
    if (Date.now() - val.cachedAt > CACHE_TTL) firm.callCache.delete(key);
  }
}

function getCachedCall(firm, callId) {
  const entry = firm.callCache.get(callId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > CACHE_TTL) {
    firm.callCache.delete(callId);
    return null;
  }
  return entry;
}

function scheduleCallCheck(firm, callId, cachedFrom, cachedTo, cachedDirection) {
  if (!callId || firm.resolvedCalls.has(callId)) return;
  clearScheduledCallCheck(firm, callId);
  const timeoutId = setTimeout(() => {
    firm.pendingCallChecks.delete(callId);
    if (firm.resolvedCalls.has(callId)) return;
    handleUnresolvedCall(firm, callId, cachedFrom, cachedTo, cachedDirection).catch((err) =>
      console.error(`[${firm.id}][call-check] Error:`, err.message),
    );
  }, CALL_CHECK_DELAY_MS);
  firm.pendingCallChecks.set(callId, timeoutId);
}

function clearScheduledCallCheck(firm, callId) {
  if (!callId) return;
  const tid = firm.pendingCallChecks.get(callId);
  if (tid) {
    clearTimeout(tid);
    firm.pendingCallChecks.delete(callId);
  }
}

function markCallResolved(firm, callId) {
  if (!callId) return;
  firm.resolvedCalls.add(callId);
  clearScheduledCallCheck(firm, callId);
  setTimeout(() => firm.resolvedCalls.delete(callId), CACHE_TTL);
}

/** Poll Quo after ringing so we know who is on a call before the call ends. */
function watchCallForPhoneStaffStatus(firm, callId, { direction = null } = {}) {
  if (!callId) return;
  if (!firm.phoneStaff?.length) {
    console.log(`[${firm.id}][phone-staff] Skip answer watch for ${callId} — phoneStaff list empty`);
    return;
  }
  startAnswerWatch(firm, {
    callId,
    direction,
    fetchCall: fetchCallFromQuo,
    onAnswered: async ({ callId: id, answeredBy, userId, actorIds, call }) => {
      cacheCall(firm, id, { answeredBy, userId });
      await markPhoneStaffOnCall(firm, { callId: id, answeredBy, userId, actorIds });
      const cached = getCachedCall(firm, id) || call || {};
      const from = cached.from || call?.from;
      const to = cached.to || call?.to;
      const external = firm.phoneLines?.[from] ? to : from;
      if (answeredBy || (actorIds && actorIds.length)) {
        rememberStaffAnsweredPhone(firm, external, id);
      }
    },
    onEnded: async ({ callId: id, answeredBy, userId, actorIds }) => {
      if (answeredBy || userId || (actorIds && actorIds.length)) {
        await markPhoneStaffOnCall(firm, { callId: id, answeredBy, userId, actorIds });
      }
      await clearSlackOnCallStatus(firm, id);
    },
  });
}

/** How long the caller waited before someone answered or the call ended. */
function ringSecondsFromCall(obj, { allowTotalDuration = false } = {}) {
  if (!obj || typeof obj !== "object") return null;
  const start = Date.parse(obj.createdAt || obj.initiatedAt || "");
  const answered = Date.parse(obj.answeredAt || "");
  const end = Date.parse(obj.completedAt || obj.endedAt || "");
  if (Number.isFinite(start) && Number.isFinite(answered) && answered >= start) {
    return Math.round((answered - start) / 1000);
  }
  const unanswered = !Number.isFinite(answered);
  if (unanswered && Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return Math.round((end - start) / 1000);
  }
  if (unanswered && allowTotalDuration) {
    const raw = obj.duration ?? obj.billableSeconds;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return null;
}

/** Firm phone-line label that received/placed this call (Leads, RGV Number, …). */
function calledFirmLineLabel(firm, phoneFrom, phoneTo) {
  if (firm?.phoneLines?.[phoneTo]) return firm.phoneLines[phoneTo];
  if (firm?.phoneLines?.[phoneFrom]) return firm.phoneLines[phoneFrom];
  return null;
}

/** Staff block for #lead-calls and #legalassistant-phone. Other channels stay plain. */
async function phoneStaffBlock(firm, {
  callId,
  eventType,
  ringSeconds = null,
  phoneFrom = null,
  phoneTo = null,
  phoneLineLabel = null,
  status = null,
  forwardedTo = null,
  forwardedFrom = null,
  externalPhone = null,
} = {}) {
  try {
    const lineLabel = phoneLineLabel || calledFirmLineLabel(firm, phoneFrom, phoneTo);
    const clientPhone = externalPhone
      || (firm.phoneLines?.[phoneFrom] ? phoneTo : phoneFrom);
    const skipReason = shouldSkipAvailableMissed({
      status,
      forwardedTo,
      forwardedFrom,
      phoneLineLabel: lineLabel,
      recentStaffAnswer: recentStaffAnswerForPhone(firm, clientPhone),
    });
    if (skipReason) {
      console.log(`[${firm.id}][phone-staff] Skipping Available Missed (${skipReason}) for ${callId || "n/a"} on ${lineLabel || "unknown line"}`);
    }
    const result = await attachAvailabilityToNotice(pgPool, firm, "", {
      callId,
      eventType,
      ringSeconds,
      phoneLineLabel: lineLabel,
      fetchActiveCallsForActor,
      skipAvailableMissed: Boolean(skipReason),
      skipReason,
    });
    return { text: result.text || "", snapshot: result.snapshot || [], skipAvailableMissed: Boolean(skipReason), skipReason };
  } catch (err) {
    console.warn(`[${firm.id}][phone-staff] availability attach failed:`, err.message);
    return { text: "", snapshot: [] };
  }
}

function phoneLast10(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits || null;
}

function escalationKey(lane, phone) {
  return `${lane}:${phoneLast10(phone) || "unknown"}`;
}

async function slackPostMessage(firm, { channel, text, threadTs = null }) {
  if (!firm.slackBotToken || !channel || !text) return null;
  const body = { channel, text };
  if (threadTs) body.thread_ts = threadTs;
  const res = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${firm.slackBotToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) {
    console.error(`[${firm.id}][callback-esc] chat.postMessage failed: ${json.error}`);
    return null;
  }
  return { ts: json.ts, channelId: channel, parentTs: threadTs || json.ts };
}

async function ensureSlackBotUserId(firm) {
  if (firm.slackBotUserId || !firm.slackBotToken) return firm.slackBotUserId || null;
  try {
    const res = await fetch("https://slack.com/api/auth.test", {
      headers: { Authorization: `Bearer ${firm.slackBotToken}` },
    });
    const json = await res.json();
    if (json.ok && json.user_id) firm.slackBotUserId = json.user_id;
  } catch (err) {
    console.warn(`[${firm.id}][callback-esc] auth.test failed:`, err.message);
  }
  return firm.slackBotUserId || null;
}

async function fetchEscalationThreadReplies(firm, channelId, parentTs) {
  if (!firm.slackBotToken || !channelId || !parentTs) return [];
  const url = new URL("https://slack.com/api/conversations.replies");
  url.searchParams.set("channel", channelId);
  url.searchParams.set("ts", parentTs);
  url.searchParams.set("limit", "200");
  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${firm.slackBotToken}` },
  });
  const json = await res.json();
  if (!json.ok) {
    console.warn(`[${firm.id}][callback-esc] conversations.replies failed: ${json.error}`);
    return [];
  }
  return json.messages || [];
}

async function threadHasStopSignal(firm, channelId, parentTs) {
  try {
    const messages = await fetchEscalationThreadReplies(firm, channelId, parentTs);
    if (!messages.length) return false;
    const botId = await ensureSlackBotUserId(firm);
    for (const msg of messages) {
      // Parent message is included as messages[0]; only thread replies count.
      if (msg.ts && parentTs && String(msg.ts) === String(parentTs)) continue;
      const fromBot = botId && msg.user && String(msg.user) === String(botId);
      // Ignore text on our own escalation posts (the hint used to match "calling").
      // Still honor a green-check reaction on our ask (someone claiming it).
      if (fromBot) {
        for (const rx of msg.reactions || []) {
          if (reactionMeansStop(rx.name) && (rx.count || 0) > 0) return true;
        }
        continue;
      }
      if (replyMeansStop(msg.text || "")) return true;
      for (const rx of msg.reactions || []) {
        if (reactionMeansStop(rx.name) && (rx.count || 0) > 0) return true;
      }
    }
    return false;
  } catch (err) {
    console.warn(`[${firm.id}][callback-esc] stop-signal check failed:`, err.message);
    return false;
  }
}

/** Slack user IDs who replied that they're busy / on a call — skip on later tags. */
async function threadBusyReplierIds(firm, channelId, parentTs) {
  const ids = new Set();
  try {
    const messages = await fetchEscalationThreadReplies(firm, channelId, parentTs);
    if (!messages.length) return ids;
    const botId = await ensureSlackBotUserId(firm);
    for (const msg of messages) {
      if (msg.ts && parentTs && String(msg.ts) === String(parentTs)) continue;
      if (botId && msg.user && String(msg.user) === String(botId)) continue;
      if (!msg.user || !replyMeansBusy(msg.text || "")) continue;
      ids.add(String(msg.user));
    }
  } catch (err) {
    console.warn(`[${firm.id}][callback-esc] busy-reply check failed:`, err.message);
  }
  return ids;
}

function stopCallbackEscalation(firm, { phone = null, lane = null, key = null, reason = "" } = {}) {
  if (!firm.callbackEscalations?.size) return;
  const keys = [];
  if (key) keys.push(key);
  else if (phone && lane) keys.push(escalationKey(lane, phone));
  else if (phone) {
    const last10 = phoneLast10(phone);
    for (const k of firm.callbackEscalations.keys()) {
      if (k.endsWith(`:${last10}`)) keys.push(k);
    }
  }
  for (const k of keys) {
    const job = firm.callbackEscalations.get(k);
    if (!job) continue;
    if (job.timer) clearTimeout(job.timer);
    firm.callbackEscalations.delete(k);
    console.log(`[${firm.id}][callback-esc] Stopped ${k}${reason ? ` (${reason})` : ""}`);
  }
}

function escalationPicker(lane) {
  if (lane === "legalassistant") return nextLegalAssistantAssignees;
  if (lane === "webform") return nextWebformAssignees;
  return nextLeadCallsAssignees;
}

/** Re-check Quo/Slack so we do not @ someone who picked up another call. */
async function refreshEscalationSnapshot(firm, job) {
  const line = (job.snapshot || []).map((r) => r.phoneLineLabel).find(Boolean) || null;
  const { rows } = await snapshotPhoneStaffAvailability(firm, { fetchActiveCallsForActor });
  job.snapshot = (rows || []).map((row) => ({
    ...row,
    phoneLineLabel: line,
  }));
  return job.snapshot;
}

async function runCallbackEscalationStep(firm, key) {
  const job = firm.callbackEscalations?.get(key);
  if (!job || job.stopped) return;
  if (await threadHasStopSignal(firm, job.channelId, job.parentTs)) {
    stopCallbackEscalation(firm, { key, reason: "thread stop signal" });
    return;
  }

  // The miss/Sona notice freezes who looked free then. Re-sync Quo active calls
  // before each tag so someone already on another call (e.g. Roman) is skipped.
  try {
    await refreshEscalationSnapshot(firm, job);
  } catch (err) {
    console.warn(`[${firm.id}][callback-esc] live snapshot refresh failed:`, err.message);
  }

  const picker = escalationPicker(job.lane);
  let usedIds = new Set(job.usedIds || []);
  // "Already on a call" / busy replies exclude that person without stopping the ladder.
  try {
    const busyIds = await threadBusyReplierIds(firm, job.channelId, job.parentTs);
    for (const id of busyIds) {
      if (usedIds.has(id)) continue;
      usedIds.add(id);
      const who = (firm.phoneStaff || []).find((p) => p.slackUserId === id);
      console.log(
        `[${firm.id}][callback-esc] Skipping ${who?.name || id} — replied busy / on a call`,
      );
    }
  } catch (err) {
    console.warn(`[${firm.id}][callback-esc] busy replier scan failed:`, err.message);
  }
  let pick = picker(firm, job.snapshot, {
    usedIds,
    step: job.step,
    rotation: job.rotation,
  });

  // If anyone slipped through still marked free but is on_call in the live
  // snapshot, drop them and ask the next person in the same step.
  while (pick.kind === "request" && pick.people?.length) {
    const onCallIds = new Set(
      (job.snapshot || []).filter((r) => r.state === "on_call").map((r) => r.slackUserId),
    );
    const live = pick.people.filter((p) => !onCallIds.has(p.slackUserId));
    if (live.length === pick.people.length) break;
    for (const p of pick.people) {
      if (onCallIds.has(p.slackUserId)) {
        usedIds.add(p.slackUserId);
        console.log(
          `[${firm.id}][callback-esc] Skipping ${p.name || p.slackUserId} — on a call`,
        );
      }
    }
    if (!live.length) {
      pick = picker(firm, job.snapshot, {
        usedIds,
        step: job.step,
        rotation: job.rotation,
      });
      continue;
    }
    pick = {
      ...pick,
      people: live,
      usedIds: [...new Set([...usedIds, ...live.map((p) => p.slackUserId)])],
    };
    break;
  }

  if (pick.kind === "done") {
    stopCallbackEscalation(firm, { key, reason: "exhausted" });
    return;
  }

  const text = pick.kind === "managers"
    ? formatManagerEscalation(pick.people, pick.message)
    : formatCallbackRequest(pick.people);
  const posted = await slackPostMessage(firm, {
    channel: job.channelId,
    text,
    threadTs: job.parentTs,
  });
  if (posted?.ts) job.messageTs.push(posted.ts);
  job.usedIds = pick.usedIds;
  job.step += 1;

  if (pick.kind === "managers") {
    stopCallbackEscalation(firm, { key, reason: "managers tagged" });
    return;
  }

  const waitMs = (Number(job.intervalSeconds) || firm.callbackEscalation?.intervalSeconds || 50) * 1000;
  job.timer = setTimeout(() => {
    runCallbackEscalationStep(firm, key).catch((err) =>
      console.error(`[${firm.id}][callback-esc] step error:`, err.message),
    );
  }, waitMs);
}

function formatHandledInLeadCallsNote(leadPost) {
  const link = leadPost?.permalink
    ? ` <${leadPost.permalink}|#lead-calls>`
    : " #lead-calls";
  return `_Same as leads — being handled in${link}. Callback tags are only in that channel._`;
}

/** LA channel body when the same call is also in #lead-calls: no staff/tags. */
function legalAssistantTextForDualPost(baseText, leadPost) {
  const body = String(baseText || "").trimEnd();
  return `${body}\n\n${formatHandledInLeadCallsNote(leadPost)}`;
}

async function noteHandledInLeadCalls(firm, laPost, leadPost) {
  if (!firm?.slackBotToken || !laPost?.parentTs) return null;
  const channel = laPost.channelId || firm.slackLegalAssistantChannelId;
  if (!channel) return null;
  return slackPostMessage(firm, {
    channel,
    text: formatHandledInLeadCallsNote(leadPost),
    threadTs: laPost.parentTs,
  });
}

async function maybeStartCallbackEscalations(firm, {
  phone,
  snapshot = [],
  leadPost = null,
  laPost = null,
  eventType = "missed",
  laNoteAlreadyPosted = false,
  skipAvailableMissed = false,
  skipReason = null,
} = {}) {
  if (!["missed", "menu_hangup", "sona"].includes(eventType)) return;
  // Transfer/consult after staff already answered (or Transfers/forward legs):
  // do not ask people to call back. Exception: Sona in #lead-calls still needs
  // a human follow-up tag even when Available Missed is skipped.
  const transferLeg = skipAvailableMissed && [
    "transfer_after_answer",
    "transfer_inbox",
    "forwarded_leg",
    "forwarded_status",
  ].includes(String(skipReason || ""));
  if (transferLeg && eventType !== "sona") {
    console.log(
      `[${firm.id}][callback-esc] Skip ${eventType} tags — ${skipReason} (not a cold miss)`,
    );
    return;
  }
  const hasLead = !!(leadPost?.parentTs && firm.slackLeadCallsChannelId);
  const hasLa = !!(laPost?.parentTs && firm.slackLegalAssistantChannelId && !isKnownBusiness(firm, phone));

  if (hasLead) {
    startCallbackEscalation(firm, {
      lane: "lead",
      phone,
      channelId: leadPost.channelId || firm.slackLeadCallsChannelId,
      parentTs: leadPost.parentTs,
      snapshot,
    });
  }

  // Dual-posted to lead-calls + legalassistant-phone → escalate only in lead-calls.
  // LA thread gets a short "same as leads" note instead of callback tags.
  if (hasLead && hasLa) {
    console.log(`[${firm.id}][callback-esc] Dual post — skipping LA tags, noting handled in lead-calls`);
    if (!laNoteAlreadyPosted) await noteHandledInLeadCalls(firm, laPost, leadPost);
    return;
  }

  if (hasLa) {
    startCallbackEscalation(firm, {
      lane: "legalassistant",
      phone,
      channelId: laPost.channelId || firm.slackLegalAssistantChannelId,
      parentTs: laPost.parentTs,
      snapshot,
    });
  }
}

/**
 * Start the "Please call back now" ladder in a channel thread.
 * lane: "lead" | "legalassistant" | "webform"
 */
function startCallbackEscalation(firm, {
  lane,
  phone,
  channelId,
  parentTs,
  snapshot = [],
  intervalSeconds = null,
} = {}) {
  const cfg = firm.callbackEscalation || normalizeCallbackEscalation({});
  if (!cfg.enabled) return false;
  if (!channelId || !parentTs) return false;
  if (!firm.slackBotToken) return false;

  // Daytime ladder is Mon–Fri 7am–6pm. Outside that, missed calls and webforms
  // still need the on-duty person tagged — Weekend (Sat/Sun 8:30–6:30) or
  // After Hours (evenings). One tag, no weekday ladder.
  if (!isBusinessHours(cfg)) {
    const pick = nextOffHoursAssignees(firm, snapshot);
    if ((pick.kind !== "after_hours" && pick.kind !== "weekend") || !pick.people?.length) {
      console.log(`[${firm.id}][callback-esc] Skip ${lane} — outside hours, no weekend/after-hours staff`);
      return false;
    }
    const text = formatOffHoursCallbackRequest(pick);
    const label = pick.kind === "weekend" ? "Weekend" : "After-hours";
    console.log(
      `[${firm.id}][callback-esc] ${label} ${lane} tag for ${phone || "unknown"} `
      + `→ ${pick.people.map((p) => p.name || p.slackUserId).join(", ")}`,
    );
    slackPostMessage(firm, { channel: channelId, text, threadTs: parentTs }).catch((err) =>
      console.error(`[${firm.id}][callback-esc] ${pick.kind} post error:`, err.message),
    );
    return true;
  }

  const key = escalationKey(lane, phone);
  stopCallbackEscalation(firm, { key, reason: "restart" });
  if (!firm.callbackEscalations) firm.callbackEscalations = new Map();
  const defaultInterval = lane === "webform"
    ? WEBFORM_ESCALATION_INTERVAL_SECONDS
    : (cfg.intervalSeconds || 50);
  // One tick per new miss — bumping by people tagged (often 2) kept an even
  // counter, so a 2-person intake pool (Andrea/Roman) always picked the same one.
  const rotation = Number(firm.callbackRotation) || 0;
  bumpRotation(firm, 1);
  const job = {
    lane,
    phone,
    channelId,
    parentTs,
    snapshot,
    intervalSeconds: Number(intervalSeconds) > 0 ? Number(intervalSeconds) : defaultInterval,
    usedIds: [],
    step: 0,
    rotation,
    messageTs: [],
    timer: null,
    stopped: false,
  };
  firm.callbackEscalations.set(key, job);
  console.log(
    `[${firm.id}][callback-esc] Starting ${lane} escalation for ${phone || "unknown"} `
    + `(every ${job.intervalSeconds}s)`,
  );
  runCallbackEscalationStep(firm, key).catch((err) =>
    console.error(`[${firm.id}][callback-esc] start error:`, err.message),
  );
  return true;
}

async function handleUnresolvedCall(firm, callId, cachedFrom, cachedTo, cachedDirection) {
  const call = await fetchCallFromQuo(firm, callId);
  if (!call || call.__unsupported) {
    console.log(`[${firm.id}][call-check] Could not verify call ${callId} via API — skipping`);
    return;
  }
  const status = (call.status || "").toLowerCase();
  const direction = call.direction || cachedDirection;
  const from = safe(call.from || cachedFrom);
  const to = safe(call.to || cachedTo);
  const answeredBy = call.answeredBy || null;
  const answeredAt = call.answeredAt || null;
  const voicemail = call.voicemail || null;
  const hasVoicemail = voicemail && (typeof voicemail === "string" ? voicemail : voicemail.url);
  const forwardedTo = call.forwardedTo || null;

  if (blockedByPhoneLineFilter(firm, from, to)) {
    console.log(`[${firm.id}][call-check] Skipped ${callId} — neither ${from} nor ${to} is a configured phone line`);
    return;
  }
  if (isInternalFirmLineCall(firm, from, to)) {
    console.log(
      `[${firm.id}][call-check] Skipped ${callId} — internal firm-line call `
      + `(${firmLineLabelFor(firm, from) || from} → ${firmLineLabelFor(firm, to) || to})`,
    );
    return;
  }

  cacheCall(firm, callId, { from: call.from || cachedFrom, to: call.to || cachedTo, direction, answeredBy, userId: call.userId });
  console.log(`[${firm.id}][call-check] Call ${callId}: status=${status}, answeredBy=${answeredBy || "none"}, direction=${direction}, forwardedTo=${forwardedTo || "none"}`);

  if (status === "in-progress" || status === "ringing" || status === "queued" || status === "initiated") {
    const live = resolveLiveOnCallIds(call, { direction });
    if (live.answeredBy || live.userId || live.actorIds?.length) {
      await markPhoneStaffOnCall(firm, {
        callId,
        answeredBy: live.answeredBy,
        userId: live.userId,
        actorIds: live.actorIds,
      }).catch((err) =>
        console.warn(`[${firm.id}][phone-staff] on-call mark failed during ${status}:`, err.message),
      );
    }
    console.log(`[${firm.id}][call-check] Call ${callId} still ${status} — rescheduling`);
    scheduleCallCheck(firm, callId, cachedFrom, cachedTo, cachedDirection);
    return;
  }

  // Forwarded leg — routed to another number/line that reports it separately.
  if (status === "forwarded" || (forwardedTo && !answeredAt && !hasVoicemail)) {
    console.log(`[${firm.id}][call-check] Call ${callId} forwarded${forwardedTo ? ` to ${forwardedTo}` : ""} — not a missed call, skipping`);
    return;
  }

  if (direction !== "incoming") {
    console.log(`[${firm.id}][call-check] Outbound call ${callId} — skipping fallback`);
    return;
  }

  const fromDisplay = formatFrom(firm, from);
  const toDisplay = formatPhone(firm, to);
  const externalNumber = firm.phoneLines[from] ? to : from;
  const isSavedContact = !!getContactName(firm, externalNumber);

  const isMissedStatus = ["no-answer", "busy", "canceled", "failed", "missed"].includes(status);
  const isMenuHangup = status === "completed" && !!answeredAt && !answeredBy && !hasVoicemail;
  const isAnswered = status === "completed" && !!answeredBy;
  if (isAnswered && answeredBy) {
    rememberStaffAnsweredPhone(firm, externalNumber, callId);
  }

  if (isMissedStatus || isMenuHangup || (status === "completed" && !answeredAt && !hasVoicemail)) {
    let header;
    if (isMenuHangup) {
      header = isSavedContact ? `📞 *Hung Up at Phone Menu*` : `☎️ *HUNG UP AT PHONE MENU URGENT* ☎️`;
    } else {
      header = isSavedContact ? `📞 *Missed Call*` : `🚨 *MISSED CALL URGENT* 🚨`;
    }
    let text = `${header}\nFrom: ${fromDisplay}\nTo: ${toDisplay}`;
    if (hasVoicemail) {
      const vmUrl = typeof voicemail === "string" ? voicemail : voicemail.url;
      text += `\nVoicemail: ${vmUrl}`;
    }
    stopAnswerWatch(firm, callId);
    await clearSlackOnCallStatus(firm, callId);
    const eventType = isMenuHangup ? "menu_hangup" : "missed";
    const externalPhone = firm.phoneLines[from] ? to : from;
    const staff = await phoneStaffBlock(firm, {
      callId,
      eventType,
      ringSeconds: ringSecondsFromCall(call, { allowTotalDuration: true }),
      phoneFrom: from,
      phoneTo: to,
      status,
      forwardedTo,
      forwardedFrom: call.forwardedFrom || null,
      externalPhone,
    });
    const intakeText = text + staff.text;
    console.log(`[${firm.id}][call-check] Fallback: ${isMenuHangup ? "menu hangup" : "missed"} for ${callId}`);
    await postToSlack(firm.slackWebhooks.missedCalls, text);
    const closedClient = shouldAlertClosedClient(firm, externalPhone);
    let leadPost = null;
    if (closedClient) {
      // Former client — surface in #lead-calls too; may be a new matter.
      leadPost = await postLeadToSlack(firm, CLOSED_CLIENT_PREFIX + intakeText, from, to,
        { threadRetry: false, mentionUsers: firm.leadThreadTagUsers });
      console.log(`[${firm.id}][call-check] Closed client — also sent to lead-calls`);
    } else if (isExistingClient(firm, externalPhone)) {
      // Signed/cased contact — case channel only (closed-client path above unchanged).
      console.log(`[${firm.id}][call-check] Skipping lead-calls — contact has case number (${getContactName(firm, externalPhone)})`);
    } else if (isLeadIntakeLine(firm, from, to)) {
      // Missed call on Leads/Intake/RGV — always open/thread in #lead-calls.
      leadPost = await postLeadToSlack(firm, intakeText, from, to,
        { mentionUsers: firm.leadThreadTagUsers });
      console.log(`[${firm.id}][call-check] Lead/intake line — also sent to lead-calls`);
    } else {
      leadPost = await threadInLeadChannelIfMatch(firm, intakeText, from, to, { mentionUsers: firm.leadThreadTagUsers });
    }
    let laPost = null;
    if (!isActiveClient(firm, externalPhone) && !isKnownBusiness(firm, externalPhone)) {
      // Dual-posted with lead-calls: skip staff/tags in LA (escalation stays in leads).
      const laBody = leadPost
        ? legalAssistantTextForDualPost(closedClient ? CLOSED_CLIENT_PREFIX + text : text, leadPost)
        : (closedClient ? CLOSED_CLIENT_PREFIX + intakeText : intakeText);
      laPost = await postToLegalAssistant(firm, laBody, from, to);
    }
    await maybeStartCallbackEscalations(firm, {
      phone: externalPhone,
      snapshot: staff.snapshot,
      leadPost,
      laPost,
      eventType,
      laNoteAlreadyPosted: !!leadPost,
      skipAvailableMissed: staff.skipAvailableMissed,
      skipReason: staff.skipReason,
    });
    await postToCaseChannel(firm, text, from, to);
  } else if (isAnswered) {
    const isSona = answeredBy && (String(answeredBy).startsWith("SY") || String(answeredBy).toLowerCase().includes("sona"));
    const handlerName = getQuoUserName(firm, answeredBy);
    console.log(`[${firm.id}][call-check] Fallback: answered call for ${callId} (answeredBy: ${answeredBy}, sona: ${isSona})`);
    stopAnswerWatch(firm, callId);
    if (!isSona && answeredBy) {
      await markPhoneStaffOnCall(firm, { callId, answeredBy });
      await clearSlackOnCallStatus(firm, callId);
    } else {
      await clearSlackOnCallStatus(firm, callId);
    }
    let text;
    let staff = { text: "", snapshot: [] };
    if (isSona) {
      text = `🤖 *Sona Call Completed*\nFrom: ${fromDisplay}\nTo: ${toDisplay}\n_(No transcript received from Quo)_`;
      staff = await phoneStaffBlock(firm, {
        callId,
        eventType: "sona",
        ringSeconds: ringSecondsFromCall(call),
        phoneFrom: from,
        phoneTo: to,
      });
      await postToSlack(firm.slackWebhooks.sonaCalls, text);
    } else {
      const handlerLine = handlerName ? `\nHandled By: *${handlerName}*` : "";
      text = `🧑 *Human Call Completed*${handlerLine}\nFrom: ${fromDisplay}\nTo: ${toDisplay}\n_(No transcript received from Quo)_`;
      await postToSlack(firm.slackWebhooks.humanCalls, text);
    }
    const intakeText = text + staff.text;
    const leadPost = await threadInLeadChannelIfMatch(firm, intakeText, from, to, isSona ? { mentionUsers: firm.leadThreadTagUsers } : {});
    let laPost = null;
    if (shouldRouteToLegalAssistant(firm, from, to) && !isKnownBusiness(firm, firm.phoneLines[from] ? to : from)) {
      const laBody = leadPost
        ? legalAssistantTextForDualPost(text, leadPost)
        : intakeText;
      laPost = await postToLegalAssistant(firm, laBody, from, to);
    }
    if (isSona) {
      await maybeStartCallbackEscalations(firm, {
        phone: firm.phoneLines[from] ? to : from,
        snapshot: staff.snapshot,
        leadPost,
        laPost,
        eventType: "sona",
        laNoteAlreadyPosted: !!leadPost,
        skipAvailableMissed: staff.skipAvailableMissed,
        skipReason: staff.skipReason,
      });
    }
    // Sona answered (AI) — LA still needs to follow up. Human-answered was
    // already handled by a person, so don't ping the LA.
    await postToCaseChannel(firm, text, from, to, { includeLA: isSona });
  } else {
    console.log(`[${firm.id}][call-check] Call ${callId} has unexpected status "${status}" — skipping`);
  }
}

// === Formatters (per-firm) ===

function formatPhone(firm, number) {
  const num = safe(number);
  const lineName = firm.phoneLines[num];
  if (lineName) return `${lineName} (${num})`;
  const contactName = getContactName(firm, num);
  if (contactName) return `${contactName} (${num})`;
  return num;
}

function formatFrom(firm, phoneNumber) {
  const num = safe(phoneNumber);
  const contactName = getContactName(firm, num);
  if (contactName) return `${contactName} (${num})`;
  return formatPhone(firm, num);
}

// === Detection (per-firm) ===

function isExistingClient(firm, phoneNumber) {
  const contactName = getContactName(firm, phoneNumber);
  return !!extractCaseNumber(contactName);
}

// An ACTIVE client has a case number whose status isn't closed/archived.
// When case-status sync isn't configured, every case counts as active (status
// is unknown → not closed), so behavior is unchanged for firms without it.
// Former clients (closed case) are treated like non-clients for intake routing
// and lead classification, since they may be calling about a new matter.
function isActiveClient(firm, phoneNumber) {
  const caseNumber = extractCaseNumber(getContactName(firm, phoneNumber));
  if (!caseNumber) return false;
  return !isClosedClient(firm, phoneNumber);
}

// A former client: has a case number whose status IS closed/archived. Distinct
// from "not an active client" (which also covers strangers with no case at all).
function isClosedClient(firm, phoneNumber) {
  const caseNumber = extractCaseNumber(getContactName(firm, phoneNumber));
  if (!caseNumber) return false;
  const entry = getCaseEntry(firm, caseNumber);
  if (entry) return isClosedStatus(firm, entry.status);
  // Has a case number, but the case isn't in the tracker at all — an old matter
  // that aged out. Treat it as long-closed (no closed_at → past the grace period).
  // Guarded on a populated cache: with the sync unconfigured or a failed refresh
  // every case would look "missing" and every client would become a former one.
  if (!(firm.caseStatusCache?.size > 0)) return false;
  console.log(`[${firm.id}][closed-client] Case ${caseNumber} not in tracker — treating as long-closed`);
  return true;
}

const CLOSED_CLIENT_PREFIX = "🔁 *Closed Client Message*\n";

// Should a message from this former client be alerted into #lead-calls?
// Only once the case has been closed longer than the grace period — before
// that they're most likely still following up on the case that just closed.
// If closed_at is unknown (not selected by the query, or null), we alert
// rather than silently dropping it.
function shouldAlertClosedClient(firm, phoneNumber) {
  if (!isClosedClient(firm, phoneNumber)) return false;
  const caseNumber = extractCaseNumber(getContactName(firm, phoneNumber));
  const closedAt = getCaseClosedAt(firm, caseNumber);
  if (!closedAt) return true;
  const days = firm.caseStatusConfig?.closedGraceDays ?? 21;
  const ageDays = (Date.now() - closedAt) / 86400000;
  if (ageDays >= days) return true;
  console.log(`[${firm.id}][closed-client] Case ${caseNumber} closed ${ageDays.toFixed(1)}d ago (< ${days}d) — not alerting lead-calls`);
  return false;
}

function isKnownBusiness(firm, phoneNumber) {
  const contactName = getContactName(firm, phoneNumber);
  if (!contactName) return false;
  if (extractCaseNumber(contactName)) return false;
  return true;
}

// Resolve the configured callback bot to a Slack mention. Accepts an App ID
// (A…) — looked up via the bot index built from users.list — or a member id
// (U…/B…) used as-is. Returns "<@Uxxx>" or null.
function resolveCallbackBotMention(firm) {
  const id = firm.callbackBotId;
  if (!id) return null;
  if (/^[UB][A-Z0-9]+$/i.test(id)) return `<@${id}>`;
  const resolved = firm.slackBots.get(id) || firm.slackBots.get(id.toLowerCase());
  if (resolved) return `<@${resolved}>`;
  if (!firm._warnedCallbackBot) {
    firm._warnedCallbackBot = true;
    console.warn(`[${firm.id}][callback] Could not resolve callback bot "${id}" — is the app installed in this workspace and does the bot token have users:read?`);
  }
  return null;
}

// A request stays "outstanding" this long if the firm never calls the client
// back. Past it the client is tagged again rather than staying silently
// suppressed, and the map can't grow without bound.
const CALLBACK_PENDING_TTL_MS = 48 * 60 * 60 * 1000;

function hasPendingCallback(firm, phone) {
  const key = phoneKey(phone);
  if (!key) return false;
  const entry = firm.pendingCallbacks.get(key);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    firm.pendingCallbacks.delete(key);
    return false;
  }
  return true;
}

function markPendingCallback(firm, phone, callId) {
  const key = phoneKey(phone);
  if (!key) return;
  firm.pendingCallbacks.set(key, { callId, expiresAt: Date.now() + CALLBACK_PENDING_TTL_MS });
}

// Settle an outstanding request — only the firm actually calling the client
// back does that. A client calling in again is NOT a settlement: they are
// calling precisely because nobody has called them yet, so clearing on any
// call would let the very next summary tag them a second time.
// `callId` guards against a call clearing a request it raised itself.
function clearPendingCallback(firm, phone, callId) {
  const key = phoneKey(phone);
  if (!key) return;
  const entry = firm.pendingCallbacks.get(key);
  if (!entry) return;
  if (callId && entry.callId === callId) return;
  firm.pendingCallbacks.delete(key);
  console.log(`[${firm.id}][callback] Firm called ${phone} back — outstanding request cleared`);
}

// Does this client need a return call from an attorney or paralegal? This
// fires an automation that creates a task someone has to work and close, so it
// is deliberately narrow: routine follow-up actions do not qualify, and only
// one of four labels triggers it. Missed calls are excluded upstream — this
// only runs on calls a human or Sona actually took.
async function detectCallbackRequest(firm, text) {
  if (!llmConfigured() || !text) return false;
  try {
    const reply = (await llmText({
      label: `${firm.id}][callback`,
      maxTokens: 16,
      user: `This was an INBOUND call: the client dialed the firm and someone at the firm answered.\n\nCall summary / transcript:\n${text}`,
      system: `You read summaries/transcripts of calls at a law firm and label each one. The label decides whether an attorney or paralegal gets assigned a task to phone this client back, so the bar is HIGH.

Reply with exactly one of these labels:

"callback_owed" — the firm owes this client a PHONE CALL from an attorney, paralegal, legal assistant, or case manager. Use this ONLY when at least one is clearly true:
- the client asked to speak with their attorney, paralegal, or a specific person at the firm
- the client asked to be called back
- the client was told an attorney or paralegal would call them
- the client raised a substantive question or complaint about their case — settlement, treatment authorization, medical bills, liens, case status, a decision they need — that the person on the call could NOT answer and that needs an attorney or paralegal
- the client says they have been trying to reach someone and no one has called them back

"client_owes" — the outstanding action belongs to the CLIENT, not the firm: send a driver's license, ID, insurance card, photos, records; sign or return a document; call their doctor or adjuster; provide information the firm asked for.

"handled" — whoever took the call dealt with it. Includes intake gathering information, giving an update, confirming an appointment, sending a document by text or email, answering the question asked, or the FIRM asking the CLIENT to call back.

"other" — anything else: adjusters, other law firms, medical providers, sales, vendors, spam, wrong numbers, automated systems, or a summary too thin to tell.

RULES:
- Check WHO owes the call. The firm asking the client to call back — "Roman called and requested a return call", "left a message asking the client to call the office", "we have been trying to reach them" — is the firm chasing the CLIENT. That is "handled", never "callback_owed". "callback_owed" is only for a call the FIRM owes the CLIENT.
- A follow-up action is NOT a callback. "Will send the contract", "needs to send their ID", "will email the records", "someone will look into it", "will prepare a document to sign" are not phone calls owed.
- Someone at the firm wanting to renegotiate or discuss something further is not a callback owed unless the client asked to be called about it.
- Being told the firm "will follow up" is not enough on its own. There must be a phone call owed BY the firm, from an attorney or paralegal.
- These are all calls the CLIENT placed to the firm and someone answered. The client being on the phone already is not itself a reason to call them back — something must still be owed to them.
- A client who is frustrated or complaining, but whose issue was addressed on the call, is "handled".
- If you are unsure between two labels, pick the one that is NOT "callback_owed".

Reply with ONLY the label. No explanation.`,
    }) || "").toLowerCase().trim();
    const owed = reply.includes("callback_owed");
    // Logged on every call so the labels can be reviewed and the prompt tuned
    // against real traffic rather than guesses.
    console.log(`[${firm.id}][callback] Detector label: "${reply}"${owed ? "" : " — no tag"}`);
    return owed;
  } catch (err) {
    console.error(`[${firm.id}][callback] Detection error:`, err.message);
    return false;
  }
}

function looksLikeNewOrAdditionalAccident(text) {
  const t = String(text || "");
  if (looksLikePersonalInjury(t)) return true;
  return /\b(?:another|new|second|additional|different)\s+(?:accident|crash|wreck|collision|incident|injury|case|matter)\b|\bjust (?:got |was )?(?:in|hit|rear-?ended|t\-?boned)\b|\b(?:was|got) (?:just )?(?:in|hit in) (?:a |an )?(?:accident|crash|wreck)\b|\bnew (?:injury|claim) (?:from|after)\b/i.test(t);
}

// Recently signed clients usually call about the case they just opened.
// Only a summary that names a different incident is treated as a possible new lead.
function looksLikeClearlyNewAccident(text) {
  return /\b(?:another|new|second|additional|different|separate)\s+(?:accident|crash|wreck|collision|incident|injury|case|matter)\b|\b(?:accident|crash|wreck|collision|incident|injury)\s+(?:that is |that's )?(?:separate|different|unrelated)\b|\bseparate from (?:my |the |her |his )?(?:case|accident|claim|matter)\b|\b(?:otro|nueva?|segundo|segunda|adicional)\s+(?:accidente|choque)\b|\b(?:accidente|choque)\s+(?:nuevo|nueva|adicional)\b|\bme (?:volvieron a chocar|chocaron otra vez)\b/i.test(String(text || ""));
}

const RECENT_SIGN_DAYS = 10;

// True only when we can see a signing date inside the window. Unknown dates
// stay false so an older client is not suppressed on a guess.
async function clientSignedWithinDays(firm, phone, days = RECENT_SIGN_DAYS) {
  const phoneE164 = leadPhoneE164(phone);
  if (!firm.caseDbUrl || !phoneE164) return false;
  let client;
  try {
    client = await connectCaseDb(firm);
    const signed = await client.query(
      `select signed_at, date_signed
         from public.leads
        where phone_e164 = $1
          and (signed_case = true or lead_status in ('Signed', 'Promoted'))
        order by coalesce(signed_at, date_signed) desc nulls last
        limit 1`,
      [phoneE164],
    );
    const row = signed.rows[0];
    const signedAt = row?.signed_at || row?.date_signed;
    if (signedAt) {
      const ageMs = Date.now() - new Date(signedAt).getTime();
      return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < days * 86400000;
    }
    const tail = phoneE164.replace(/\D/g, "").slice(-10);
    const opened = await client.query(
      `select created_at from public.cases
        where right(regexp_replace(coalesce(client_phone, ''), '\\D', '', 'g'), 10) = $1
        order by created_at desc
        limit 1`,
      [tail],
    );
    const created = Number(opened.rows[0]?.created_at);
    if (!Number.isFinite(created)) return false;
    const ageMs = Date.now() - created;
    return ageMs >= 0 && ageMs < days * 86400000;
  } catch (err) {
    console.warn(`[${firm.id}][lead] Could not check signing date for ${phoneE164}:`, err.message);
    return false;
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

/** Leads / Intake / RGV — lines where new intakes usually arrive. */
function isLeadIntakeLine(firm, phoneFrom, phoneTo) {
  const labels = [firm.phoneLines?.[phoneFrom], firm.phoneLines?.[phoneTo]].filter(Boolean);
  return labels.some((label) => /\b(leads?|intake|rgv)\b/i.test(String(label)));
}

/** Outbound dial hit voicemail or never connected — not an inbound exclude. */
function looksLikeOutboundVoicemail(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return false;
  return /\b(forwarded to voice\s*mail|voice\s*mail(?: is full)?|at the tone|please record your message|please leave (?:a |your )?message|left (?:a |your )?(?:message|voicemail)|the person you'?re trying to reach is not available|not available\.?\s*at the tone|outbound voicemail)\b/.test(t);
}

/**
 * Exclude buckets that must never come from an outbound firm dial.
 * Insurance stays — staff calling a carrier is real case work.
 */
function shouldIgnoreOutboundExclude(bucket) {
  return [
    "spam",
    "wrong_number",
    "other_law_office",
    "vendor",
    "employment",
    "existing_client",
  ].includes(bucket);
}

const PROVIDER_OR_INSURER_CONTACT = /\b(?:insur\w*|insurnace|ins\.?|claims?|subro\w*|mutual|sedgwick|broadspire|gallagher bassett|blue cross|tricare|medicaid|medicare|chiro\w*|quiro|quiropr\w*|clinic\w*|medical|medicine|health\s?care|telehealth|hospital|imaging|radiology|mri|ortho\w*|spine|pain|tbi|rehab\w*|physio\w*|physical therapy|physicians?|surgery|surgical|injury (?:center|clinic)|accident (?:injury )?center|pharmacy|counseling|neurolog\w*|movedocs|procare|lhi|seton|synergex\w*)\b/i;

/** What kind of non-lead a saved contact is. Null when nothing shows it. */
async function knownBusinessClass(firm, contactName, company, text, outbound) {
  const who = [contactName, company].filter(Boolean).join(" ");
  if (/\bspam\b/i.test(who)) return "spam";
  if (/\b(?:law firm|law offices?|lawyers?|pllc|llp)\b/i.test(who) && !PROVIDER_OR_INSURER_CONTACT.test(who)) return "other_law_office";
  if (PROVIDER_OR_INSURER_CONTACT.test(who) || namesMajorInsurer(who)) return "insurance";
  if (/\b(?:vendor|sales|marketing|google|listing|web ?design\w*)\b/i.test(who)) return "vendor";
  if (looksLikeInsuranceCompanyCall(text, outbound)) return "insurance";
  if (!llmConfigured()) return null;
  const summary = /no actionable details|nothing to summarize|no details to summarize|no transcript received/.test(text) ? "" : text;
  if (!summary && !company) return null;
  const reply = await llmText({
    label: `${firm.id}][known-contact`,
    maxTokens: 20,
    system: `A saved contact of ${firm.name}, a ${firm.practiceArea} law firm, was on a call. Say what this contact is.
- "insurance": an insurance company, claims office, adjuster, subrogation company, or a medical provider (clinic, chiropractor, hospital, imaging, therapy, doctor's office, medical records or billing).
- "vendor": a business selling or supplying services to the firm: marketing, software, web design, leads, cleaning, court reporting, and similar.
- "other_law_office": another law firm or attorney.
- "spam": a robocall or scam.
- "unknown": a private person, a client or relative, or not enough to tell.
Reply with ONLY one of those words.`,
    user: `Contact name: ${contactName}${company ? `\nCompany: ${company}` : ""}\nDirection: ${outbound ? "the firm called them" : "they called the firm"}\nCall summary:\n${summary || "(none)"}`,
  });
  const kind = String(reply || "").toLowerCase().match(/other_law_office|insurance|vendor|spam|unknown/)?.[0];
  return kind && kind !== "unknown" ? kind : null;
}

async function classifyLead(firm, payload, phoneFrom, phoneTo, cached) {
  const phones = [phoneFrom, phoneTo].filter(Boolean);
  let activeClientMayBeNewMatter = false;
  for (const phone of phones) {
    if (firm.phoneLines[phone]) continue;
    // Prefer posting over missing a lead. An older client, or a client whose
    // signing date we cannot see, still goes to the model when the summary
    // looks like an accident. Only a client who signed in the last 10 days is
    // treated as discussing the case they just opened, unless the summary
    // clearly names a different accident.
    if (isActiveClient(firm, phone)) {
      const preview = extractText(payload);
      const recentlySigned = await clientSignedWithinDays(firm, phone);
      if (recentlySigned && !(preview && looksLikeClearlyNewAccident(preview))) {
        console.log(`[${firm.id}][lead] Skipping — signed within ${RECENT_SIGN_DAYS} days: ${getContactName(firm, phone)}`);
        return { isLead: false, isQualified: false, bucket: "existing_client", label: "Excluded · Existing client" };
      }
      if (preview && looksLikeNewOrAdditionalAccident(preview)) {
        activeClientMayBeNewMatter = true;
        console.log(`[${firm.id}][lead] Active client may be a new accident: ${getContactName(firm, phone)}`);
        continue;
      }
      console.log(`[${firm.id}][lead] Skipping — existing client: ${getContactName(firm, phone)}`);
      return { isLead: false, isQualified: false, bucket: "existing_client", label: "Excluded · Existing client" };
    }
    if (isKnownBusiness(firm, phone)) {
      const contactName = getContactName(firm, phone);
      console.log(`[${firm.id}][lead] Skipping — known business: ${contactName}`);
      const outboundCall = ["outgoing", "outbound"].includes(String(cached?.direction || "").toLowerCase())
        || isOwnLine(firm, phoneFrom);
      const company = firm.contactCompanyCache?.get(phone) || "";
      const kind = await knownBusinessClass(firm, contactName, company, extractText(payload), outboundCall);
      if (kind) return { isLead: false, isQualified: false, bucket: kind, label: BUCKET_LABEL[kind] };
      // Still kept off leads, but with no evidence of what it is there is no CallRail tag.
      return { isLead: false, isQualified: false, bucket: "vendor", label: "Excluded · Vendor", untagged: true };
    }
  }

  const text = extractText(payload);
  if (!text) {
    // Nothing to classify. Report the summary's shape and Quo's own status so a
    // benign "no summary generated" is distinguishable from a payload change.
    const obj = payload?.data?.object || {};
    const s = obj.summary;
    const shape = s === undefined ? "absent"
      : s === null ? "null"
      : Array.isArray(s) ? `empty array`
      : typeof s === "string" ? `empty string`
      : typeof s;
    console.warn(`[${firm.id}][lead] No text to classify — Quo status="${obj.status || "?"}", summary=${shape}, keys: [${Object.keys(obj).join(", ") || "none"}]`);
    return { isLead: false, isQualified: false, bucket: null, label: "No (No Summary)" };
  }

  // Quo still emits a call-summary when nobody talked — "no actionable details".
  // That is a failed connect or a hangup, not a robocall. Do not send it to the
  // model; it will guess "spam".
  const noConnect = /\bno actionable details\b|\bnothing to summarize\b|\bno details to summarize\b|\bno transcript received\b/.test(text);
  const outbound = ["outgoing", "outbound"].includes(String(cached?.direction || "").toLowerCase())
    || isOwnLine(firm, phoneFrom);
  if (noConnect) {
    console.log(`[${firm.id}][lead] ${outbound ? "Outbound" : "Call"} had no conversation — not spam`);
    return { isLead: false, isQualified: false, bucket: null, label: outbound ? "No (No connect)" : "No (No Summary)" };
  }

  // A caller who is the carrier or the adjuster is insurance work, not a lead.
  // An intake that only names the other driver's adjuster is not this check.
  // On Leads/Intake/RGV still ask the model — those lines are for intakes.
  if (looksLikeInsuranceCompanyCall(text, outbound) && !isLeadIntakeLine(firm, phoneFrom, phoneTo)) {
    console.log(`[${firm.id}][lead] Insurance-company call — not a lead`);
    return { isLead: false, isQualified: false, bucket: "insurance", label: BUCKET_LABEL.insurance };
  }

  // Outbound voicemail / ring-no-answer: staff left a message or never connected.
  // Do not ask the model — STT often invents another firm name from our own dial-out.
  if (outbound && looksLikeOutboundVoicemail(text)) {
    console.log(`[${firm.id}][lead] Outbound voicemail / no connect — not excluding`);
    return { isLead: false, isQualified: false, bucket: null, label: "No (Outbound)" };
  }

  if (!llmConfigured()) {
    console.warn(`[${firm.id}][lead] No LLM API key set — cannot classify`);
    return { isLead: false, isQualified: false, bucket: null, label: "No (Unclassified)" };
  }

  try {
    const systemPrompt = `You classify call summaries for a ${firm.practiceArea} law firm (${firm.name}).

Classify each call into ONE of these categories:
- "qualified_lead": someone seeking legal help for a situation the firm handles: car accidents, truck accidents, motorcycle accidents, pedestrian accidents, slip and fall, dog bites, animal attacks that caused an injury, assault injuries, workplace injuries, workers comp, wrongful death, drunk driver, hit and run, or any personal injury. A dog bite is personal injury, not a criminal or non-PI matter.
- "non_pi": an INBOUND person who called the firm asking for a lawyer OUTSIDE ${firm.practiceArea}, such as immigration, criminal defense, family law, divorce, or child support. This is still a lead. Never use "non_pi" for an insurance company, an adjuster, or the firm calling a carrier about a client's claim.
- "return_call": the caller is continuing a matter this firm already has, returning a call, or asking for a call back on an existing intake. Not a brand-new incident.
- "spam": an INBOUND robocall or automated system calling the firm. Never use this when the firm placed the call, when nobody connected, or when the summary says there were no details to summarize.
- "vendor": a sales pitch, a marketing call, or a recruiter selling services. A medical provider is not a vendor.
- "insurance": an insurance company, claims office, adjuster, or medical provider on the call — inbound or the firm calling them — about a claim, records, billing, appointments, a demand, subrogation, or filing/reporting a claim. Someone calling FROM State Farm, AAA, Progressive, GEICO, USAA, or any other carrier is insurance, even when they leave a message about an existing client. A chiropractor, clinic, or other medical provider calling about a patient or an existing client is insurance. Staff calling a carrier is insurance, not a lead.
- "employment": someone asking about a job at the firm.
- "existing_client": someone with an open matter at this firm calling about that matter.
- "other_law_office": an INBOUND call from another law firm, opposing counsel, co-counsel, or a mediator. Never use this when the firm dialed out or left a voicemail.
- "wrong_number": the caller reached the firm by mistake.

Signals that this IS a lead — any one of these is enough:
- The caller describes an accident or injury and wants the firm to look at it
- They ask for an appointment, consultation, case evaluation, or "to speak with an attorney"
- Someone calls ON BEHALF OF an injured person — a spouse, parent, child, relative, friend, coworker, or employer. The caller does not have to be the injured party.
- The summary reports accident details typical of a new intake: a date of accident, how the crash happened, injuries, hospital or medical treatment, a police report, insurance information
- A FORMER client whose prior matter is closed is calling about a NEW incident

Use the exclude words for calls that are not someone seeking legal help:
- "insurance": adjusters and insurance companies (Progressive, USAA, GEICO, State Farm, AAA) calling the firm, including to leave a message or ask about an existing client. Also the firm calling a carrier to open, report, or follow up on a claim. A medical provider, clinic, or chiropractor calling about records, billing, appointments, or a patient is insurance. A person who merely has that insurer is not insurance.
- "other_law_office": other law firms, opposing counsel, co-counsel, or a mediator calling IN to this firm. Never when this firm placed the call or left a voicemail.
- "vendor": sales, marketing, recruiting, and press
- "spam": inbound robocalls and automated systems calling the firm. Not an outbound call. Not a call that did not connect.
- "wrong_number": the caller wanted someone else
- "employment": a job inquiry
- "existing_client": an OPEN matter at this firm
- "return_call": continuing a matter this firm already has, not a new incident
Someone calling about immigration, criminal defense, family law, or any other legal matter is "non_pi", not an exclude word. An insurance company is never "non_pi".

CRITICAL RULES:
- Only treat it as an existing matter when there is real evidence of an existing relationship WITH THIS FIRM: a case number, a named attorney or paralegal here, questions about their settlement / status / lien / disbursement / medical records on a case the firm is already handling, or the summary says they are a current client.
- Ordinary phrases like "the accident", "her accident", "the injured party", or "the police report" are NOT evidence of an existing case. A first-time caller naturally says "the accident". Do not classify on those words alone.
- A caller relaying a third party's accident is a lead, not an existing-case call. Two or more names in the summary (caller + injured person) is normal for a new intake.
- The call being answered by staff, or an appointment being scheduled, does not make it an existing case — that is what intake does with a new lead.
- Language does not matter. Calls in Spanish or any other language are classified the same way as English.
- TIE-BREAK: if the summary describes an accident or injury and there is no clear evidence of an existing relationship with this firm and the caller is not an adjuster/law firm/provider/vendor, answer "qualified_lead". A missed lead costs the firm far more than an extra one to review.
- Dog bites, animal attacks with injuries, car and truck crashes, slip and falls, and work injuries are "qualified_lead". Do not call them "non_pi" because the summary uses words like attacked, owner, or neighbor.
- If the firm dialed out, this is not spam, not a robocall, not a wrong number, not another law office, not a vendor, and not employment. If they did not reach anyone or only left a voicemail, do not use any exclude word and do not call it a lead.
- If the firm placed the call to an insurance company, or the summary is staff filing, opening, or following up on a client's claim with a carrier, this is "insurance". Never "non_pi" or "qualified_lead". The firm calling State Farm, Progressive, GEICO, USAA, or any carrier is case work on a client, not a new lead.
- If an insurance representative, adjuster, or someone from a named carrier (State Farm, AAA, Progressive, and similar) called the firm, this is "insurance" even when Sona or voicemail took the call, and even when they mention an existing client or a claim number. Never "qualified_lead", "existing_client", or "non_pi".
- An intake that names the other driver's carrier, a claim number, or the adjuster's name is still a lead when the caller is the injured person or someone calling for them. "Adjuster: Roger Carter" in the notes is a fact collected during intake. Answer "insurance" only when the adjuster, the insurance company, or a medical provider is the one on the call, or when this firm called them.
- Answer "insurance" when an insurance company, adjuster, or medical provider is actually the one on the call. A misspelling of this firm's name is this firm, not an insurer and not another law office. If you are not sure it is a carrier or a provider, do not use "insurance".

Respond with ONLY one of these words: "qualified_lead", "non_pi", "return_call", "spam", "vendor", "employment", "existing_client", "insurance", "other_law_office", "wrong_number". No explanation.`;

    // Give the model the routing facts it can't infer from the summary: which of
    // the firm's lines was dialed (a line named "Leads"/"Intake" is a strong
    // prior) and whether the outside number is already a saved contact. Without
    // these it guesses at the caller's relationship to the firm from wording.
    const outside = phones.find((p) => !firm.phoneLines[p]);
    const lineLabel = firm.phoneLines[phoneTo] || firm.phoneLines[phoneFrom] || null;
    const contactName = outside ? getContactName(firm, outside) : null;
    const contextLines = [
      lineLabel ? `Firm line involved: "${lineLabel}"` : null,
      outbound ? "This call was placed BY the firm (outbound). The firm is following up on a client or doing case work. Do not classify it as spam, a robocall, a wrong number, another law office, a vendor, employment, or a lead. Speech-to-text on an outbound voicemail often invents another firm name — that is still this firm calling out. Only answer \"insurance\" if an insurance company, adjuster, or medical provider is actually on the call." : null,
      activeClientMayBeNewMatter
        ? "The outside number belongs to an ACTIVE client of this firm, but the summary may describe a NEW or ADDITIONAL accident. Answer \"qualified_lead\" or \"non_pi\" if it might be a new incident. Answer \"existing_client\" only when the call is clearly about the matter already open."
        : null,
      `This firm is named "${firm.name}". Speech-to-text often misspells that. A nearby misspelling is still this firm — not another law office and not an insurance company.`,
      contactName
        ? `The outside number is a saved contact named "${contactName}". A saved contact whose matter is closed may still be a new lead.`
        : `The outside number is NOT a saved contact — the firm has no record of this caller.`,
    ].filter(Boolean);
    const context = contextLines.length ? `Context:\n${contextLines.join("\n")}\n\n` : "";

    const raw = await llmText({
      label: `${firm.id}][lead`,
      maxTokens: 20,
      system: systemPrompt,
      user: `${context}Call summary:\n${text}`,
    });
    if (raw === null) return { isLead: false, isQualified: false, bucket: null, label: "No (API Error)" };
    const reply = raw.toLowerCase().trim();
    console.log(`[${firm.id}][lead] LLM classification: "${reply}"`);
    const parsed = classificationFromReply(reply);
    if (parsed) {
      if (parsed.bucket === "insurance" && !looksLikeInsuranceCompanyCall(text, outbound)
        && mentionsOwnFirm(text, firm) && !namesMajorInsurer(text) && !mentionsMedicalProvider(text)) {
        console.log(`[${firm.id}][lead] Own-firm name is not insurance`);
        return outbound
          ? { isLead: false, isQualified: false, bucket: null, label: "No (Outbound)" }
          : { isLead: false, isQualified: false, bucket: null, label: "No" };
      }
      if (looksLikeInsuranceCompanyCall(text, outbound)
        || (outbound && parsed.bucket === "non_pi" && namesMajorInsurer(text) && !looksLikeNonPiLegalInquiry(text))) {
        console.log(`[${firm.id}][lead] Insurance follow-up is not outside-practice`);
        return { isLead: false, isQualified: false, bucket: "insurance", label: BUCKET_LABEL.insurance };
      }
      if (outbound && shouldIgnoreOutboundExclude(parsed.bucket)) {
        console.log(`[${firm.id}][lead] Ignoring ${parsed.bucket} on an outbound call`);
        return { isLead: false, isQualified: false, bucket: null, label: "No (Outbound)" };
      }
      if (parsed.bucket === "non_pi" && looksLikePersonalInjury(text)) {
        console.log(`[${firm.id}][lead] Injury summary stays a personal-injury lead`);
        return { isLead: true, isQualified: true, bucket: null, label: "🔥 Qualified Lead" };
      }
      return parsed;
    }
    console.warn(`[${firm.id}][lead] Unexpected LLM response: "${reply}"`);
    return { isLead: false, isQualified: false, bucket: null, label: "No (Unparseable)" };
  } catch (err) {
    console.error(`[${firm.id}][lead] Classification error:`, err.message);
    return { isLead: false, isQualified: false, bucket: null, label: "No (Error)" };
  }
}

function looksLikePersonalInjury(text) {
  return /\bdog bite|bitten by (?:a |the )?(?:\w+ )?dog|attacked by (?:a |the )?(?:\w+ )?dogs?\b|\b(?:car|truck|motorcycle|pedestrian) accident\b|\brear-?ended\b|\bslip(?:ped)? and fall\b|\b(?:workers?'? compensation|work(?:place)? (?:accident|injury))\b|\bassault\b|\batropellad[oa]\b|\baccidente (?:de (?:auto|carro|tráfico|transito|tránsito)|automovilístic[oa])\b|\b(?:choque|camioneta|hit and run|hit by (?:a |the )?(?:car|truck|vehicle))\b|\b(?:pierna quebrada|fractura|quebr[oa]d[oa])\b/i.test(String(text || ""));
}

const MAJOR_INSURER = /\b(state farm|progressive|geico|g\.e\.i\.c\.o|usaa|allstate|farmers(?: insurance)?|nationwide|liberty mutual|travelers|american family|aaa(?: insurance)?|csaa|american county mutual|farm bureau|the hartford|hartford|safeco|mercury(?: insurance)?|national general|bristol west|dairyland|amica|erie insurance)\b/i;

function namesMajorInsurer(text) {
  return MAJOR_INSURER.test(String(text || ""));
}

// A person asking the firm for a non-PI lawyer. Insurance follow-up is not this.
function looksLikeNonPiLegalInquiry(text) {
  return /\b(divorce|child custody|child support|immigration|criminal defense|family law|bankruptcy|eviction|will and testament|probate)\b/i.test(String(text || ""));
}

function firmNameTokens(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !/^(the|law|firm|office|llp|llc|pc|pa|pllc|and)$/.test(w));
}

// Speech-to-text often hears this firm's name as a nearby "R… James Law Firm".
function mentionsOwnFirm(text, firm) {
  const tokens = firmNameTokens(firm?.name);
  if (!tokens.length) return false;
  const t = String(text || "").toLowerCase();
  if (t.includes(tokens.join(" "))) return true;
  if (tokens.length < 2) return false;
  const last = tokens[tokens.length - 1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const first = tokens[0];
  if (!first) return false;
  return new RegExp(String.raw`\b${first[0]}[a-z]{2,8}\s+${last}\s+law\s+(?:firm|office)\b`, "i").test(t);
}

const FROM_INSURER_NAME = String.raw`(?!her|his|their|my|our|the|an?|your|this|that|about|regarding|has|have|with)[A-Za-z][\w&.''-]*`;

// The caller IS the carrier — not an injured person who has that carrier.
function looksLikeInboundInsuranceCaller(text) {
  const t = String(text || "");
  if (/\binsurance\s+(?:representative|rep\.?|adjuster|agent)\b/i.test(t)) return true;
  if (/\bon behalf of\b[\s\S]{0,80}\b(?:insurance|aaa|state farm|progressive|geico|usaa|allstate|farmers|nationwide|liberty mutual)\b/i.test(t)) return true;
  if (new RegExp(String.raw`\bfrom\s+(?:aaa\s+insurance|(?:${FROM_INSURER_NAME}\s+){0,5}${FROM_INSURER_NAME}\s+insurance)\b`, "i").test(t)) return true;
  if (/\b(?:called|calling) from\s+(?:aaa\s+insurance|state farm|progressive|geico|usaa|allstate|farmers|nationwide|liberty mutual)\b/i.test(t)) return true;
  if (/\brepresentante de seguros\b|\bcompa(?:ñ|n)[ií]a de seguros\b/i.test(t)) return true;
  return false;
}

// The adjuster is the person on the call. Intake notes that record
// "Adjuster: Roger Carter" are a fact about the other driver's claim.
function looksLikeAdjusterOnTheCall(text) {
  const t = String(text || "");
  return /\b(?:an?\s+|the\s+)?adjuster\s+(?:from|with|at|for)\b/i.test(t)
    || /\b(?:an?\s+|the\s+)?adjuster\s+(?:called|calling|left|is calling)\b/i.test(t);
}

function looksLikeInsuranceCompanyCall(text, outbound = false) {
  const t = String(text || "");
  if (looksLikeInboundInsuranceCaller(t)) return true;
  if (looksLikeAdjusterOnTheCall(t)) return true;
  // An inbound intake can name the other driver's carrier and adjuster.
  // That summary goes to the model. Do not decide it from those words.
  if (!outbound) return false;
  if (!namesMajorInsurer(t)) return false;
  if (
    /\b(adjuster|subrogation|demand package|initiated a (?:new )?claim|report(?:ing|ed) a (?:new )?(?:auto )?claim|follow(?:ing)? up|new (?:auto )?claim (?:with|through|at)|claim with)\b/i.test(t)
    || /\b(?:legal assistant|paralegal|attorney|staff).{0,120}\b(?:state farm|progressive|geico|usaa|allstate|farmers|nationwide|liberty mutual|aaa)\b/i.test(t)
    || /\b(?:called|calling|contact(?:ed|ing)|spoke with|reached)\s+(?:state farm|progressive|geico|usaa|allstate|farmers|nationwide|liberty mutual|aaa)\b/i.test(t)
  ) return true;
  // Firm dialed out and the summary is about a claim/carrier — client follow-up.
  return /\b(claim|policy|carrier|insurance company|adjuster)\b/i.test(t);
}

// Only lifts the own-firm-name guard after the model already said insurance.
function mentionsMedicalProvider(text) {
  return /\b(?:medical|clinic\w*|cl[ií]nica|chiro\w*|quiropr\w*|hospital|imaging|radiology|mri|ortho\w*|spine|pain (?:management|relief|specialists?)|tbi|rehab\w*|physio\w*|physical therapy|physicians?|doctor'?s office|surgery|surgical|injury (?:center|clinic)|pharmacy|patients?|pacientes?|records|billing|letter of protection|lop|lien)\b/i.test(String(text || ""));
}

const FILTERING_BUCKETS = new Set([
  "spam",
  "vendor",
  "employment",
  "existing_client",
  "insurance",
  "other_law_office",
  "wrong_number",
  "return_call",
]);

function personAnswered(cached) {
  const answeredBy = String(cached?.answeredBy || "");
  const userId = String(cached?.userId || "");
  if (/sona/i.test(answeredBy) || answeredBy.startsWith("SY")) return false;
  if (/sona/i.test(userId)) return false;
  return Boolean(answeredBy || userId);
}

// A missed call or a Sona call has not been verified by someone at the firm.
// An exclude label would drop it from the queue, so keep it as No Contact —
// except insurance companies, which are never leads once we can identify them.
function holdUnverifiedCall(decision, { sona, cached, knownParty, outbound, summary } = {}) {
  if (outbound) return decision;
  if (decision?.bucket === "insurance" || looksLikeInsuranceCompanyCall(summary)) {
    return {
      isLead: false,
      isQualified: false,
      bucket: "insurance",
      label: BUCKET_LABEL.insurance,
    };
  }
  if (knownParty || !decision?.bucket || !FILTERING_BUCKETS.has(decision.bucket)) return decision;
  if (!sona && personAnswered(cached)) return decision;
  return { isLead: true, isQualified: false, bucket: null, label: "No Contact" };
}

function classificationFromReply(reply) {
  const text = String(reply || "").toLowerCase();
  if (text.includes("qualified_lead")) return { isLead: true, isQualified: true, bucket: null, label: "🔥 Qualified Lead" };
  if (text.includes("non_pi")) return { isLead: true, isQualified: false, bucket: "non_pi", label: BUCKET_LABEL.non_pi };
  if (text.includes("return_call")) return { isLead: false, isQualified: false, bucket: "return_call", label: BUCKET_LABEL.return_call };
  for (const bucket of ["existing_client", "other_law_office", "wrong_number", "employment", "insurance", "vendor", "spam"]) {
    if (text.includes(bucket)) return { isLead: false, isQualified: false, bucket, label: BUCKET_LABEL[bucket] };
  }
  if (text.includes("not_lead")) return { isLead: false, isQualified: false, bucket: null, label: "No" };
  if (text.includes("lead")) return { isLead: true, isQualified: false, bucket: "non_pi", label: BUCKET_LABEL.non_pi };
  return null;
}

function shouldRouteToLegalAssistant(firm, phoneFrom, phoneTo) {
  const phones = [phoneFrom, phoneTo].filter(Boolean);
  for (const phone of phones) {
    if (firm.phoneLines[phone]) continue;
    // Only active clients skip intake — former clients (closed case) route here
    // as a potential new matter (Option C).
    if (isActiveClient(firm, phone)) return false;
  }
  return true;
}

// === Webhook Handlers ===

async function handleMessages(firm, req, res) {
  res.status(200).json({ received: true });
  try {
    const payload = req.body || {};
    const obj = payload.data?.object || {};
    const from = safe(extractField(payload, "data.object.from", "data.from", "from"));
    const to = safe(extractField(payload, "data.object.to", "data.to", "to"));
    const body = safe(extractField(payload, "data.object.body", "data.body", "body", "data.object.message", "data.message"));
    const direction = obj.direction || "";
    const eventType = (payload.type || "").toLowerCase();

    if (blockedByPhoneLineFilter(firm, from, to)) {
      console.log(`[${firm.id}][messages] Skipped — neither ${from} nor ${to} is a configured phone line`);
      return;
    }

    const isOutbound = direction === "outgoing" || eventType === "message.delivered";
    const emoji = isOutbound ? "📤" : "💬";
    const label = isOutbound ? "Outbound Text Message" : "New Text Message";

    const fromDisplay = formatFrom(firm, from);
    const toDisplay = formatPhone(firm, to);

    const media = obj.media || [];
    const mediaLines = media
      .map((m) => {
        const url = m.url || m;
        const type = m.type || "attachment";
        return typeof url === "string" ? `📎 <${url}|${type}>` : null;
      })
      .filter(Boolean);
    const mediaSection = mediaLines.length > 0 ? "\n" + mediaLines.join("\n") : "";

    const translation = await appendTranslation(body);

    const text = `${emoji} *${label}*\nFrom: ${fromDisplay}\nTo: ${toDisplay}\nMessage: ${body}${mediaSection}${translation}`;

    console.log(`[${firm.id}][messages] From: ${fromDisplay} → To: ${toDisplay} (media: ${media.length})`);
    await postToSlack(firm.slackWebhooks.textMessages, text);
    console.log(`[${firm.id}][messages] Sent to text-messages`);

    const externalPhone = firm.phoneLines[from] ? to : from;
    // Inbound texts from a FORMER client go to #lead-calls and intake as well —
    // a closed-case client texting in is often a new matter.
    const closedClient = !isOutbound && shouldAlertClosedClient(firm, externalPhone);

    let slackPermalink = null;
    let threadedInLeads = false;
    if (closedClient) {
      const leadPost = await postLeadToSlack(firm, CLOSED_CLIENT_PREFIX + text, from, to,
        { threadRetry: false, mentionUsers: firm.leadThreadTagUsers });
      threadedInLeads = !!leadPost;
      slackPermalink = leadPost?.permalink || null;
      console.log(`[${firm.id}][messages] Closed client — ALSO sent to lead-calls`);
    } else {
      const threadPost = await threadInLeadChannelIfMatch(firm, text, from, to);
      threadedInLeads = !!threadPost;
      slackPermalink = threadPost?.permalink || null;
    }

    if (closedClient) {
      await postToLegalAssistant(firm, CLOSED_CLIENT_PREFIX + text, from, to);
      console.log(`[${firm.id}][messages] Closed client — ALSO sent to legalassistant-phone`);
    } else if (!isOutbound && !threadedInLeads && shouldRouteToLegalAssistant(firm, from, to)) {
      await postToLegalAssistant(firm, text, from, to);
      console.log(`[${firm.id}][messages] ALSO sent to legalassistant-phone`);
    }

    await postToCaseChannel(firm, text, from, to, { skipMentions: isOutbound });

    if (!isOutbound && media.length > 0) {
      await forwardCasePhotosToFileSorter(firm, {
        phone: externalPhone,
        media,
        messageId: obj.id || extractField(payload, "data.object.id", "data.id"),
        sentAt: obj.createdAt || new Date().toISOString(),
      });
    }

    const msgId = obj.id || extractField(payload, "data.object.id", "data.id");
    await captureFollowUp(firm, {
      phone: externalPhone, type: "text", direction: isOutbound ? "outbound" : "inbound",
      sourceId: msgId,
      content: `From: ${fromDisplay}\nTo: ${toDisplay}\nMessage: ${body}`,
      quoLink: null, slackPermalink, extractText: body,
      data: { from, to, from_display: fromDisplay, to_display: toDisplay },
    }).catch((err) => console.error(`[${firm.id}][history] Error:`, err.message));
  } catch (err) {
    console.error(`[${firm.id}][messages] Error:`, err.message);
  }
}

async function handleCalls(firm, req, res) {
  res.status(200).json({ received: true });
  try {
    const payload = req.body || {};
    const obj = payload.data?.object || {};
    const callId = obj.id || null;
    const from = safe(obj.from);
    const to = safe(obj.to);
    const status = (obj.status || "").toLowerCase();
    const voicemail = obj.voicemail || null;
    const direction = obj.direction || "";
    const answeredAt = obj.answeredAt || null;
    const eventType = (payload.type || "").toLowerCase();

    if (blockedByPhoneLineFilter(firm, from, to)) {
      console.log(`[${firm.id}][calls] Skipped — neither ${from} nor ${to} is a configured phone line`);
      return;
    }
    if (isInternalFirmLineCall(firm, from, to)) {
      console.log(
        `[${firm.id}][calls] Skipped — internal firm-line call `
        + `(${firmLineLabelFor(firm, from) || from} → ${firmLineLabelFor(firm, to) || to})`,
      );
      // Still cache so a late summary can clear on-call status, but do not Slack.
      if (callId) {
        cacheCall(firm, callId, {
          from: obj.from,
          to: obj.to,
          direction,
          answeredBy: obj.answeredBy,
          userId: obj.userId,
          createdAt: obj.createdAt || null,
          internalFirmLine: true,
        });
      }
      {
        const live = resolveLiveOnCallIds(obj, { direction });
        if (live.answeredBy || live.userId || live.actorIds?.length) {
          await markPhoneStaffOnCall(firm, {
            callId,
            answeredBy: live.answeredBy,
            userId: live.userId,
            actorIds: live.actorIds,
          }).catch(() => {});
        }
      }
      if (["completed", "busy", "no-answer", "canceled", "failed"].includes(status)) {
        stopAnswerWatch(firm, callId);
        await clearSlackOnCallStatus(firm, callId);
      }
      return;
    }

    const forwardedTo = obj.forwardedTo || null;

    const priorCall = callId ? getCachedCall(firm, callId) : null;
    const isRingingEvent = eventType === "call.ringing" || status === "ringing";
    if (callId) {
      cacheCall(firm, callId, {
        from: obj.from,
        to: obj.to,
        direction,
        answeredBy: obj.answeredBy,
        userId: obj.userId,
        createdAt: obj.createdAt || priorCall?.createdAt || null,
        ringingAt: priorCall?.ringingAt || (isRingingEvent ? Date.now() : null),
      });
      console.log(`[${firm.id}][calls] Cached call ${callId}: ${from} → ${to} (status: ${status}, answeredAt: ${answeredAt || "none"}, answeredBy: ${obj.answeredBy || "none"}, forwardedTo: ${forwardedTo || "none"})`);
    }

    if (["outgoing", "outbound"].includes(String(direction).toLowerCase())) {
      const dialed = firm.phoneLines[from] ? to : from;
      stopCallbackEscalation(firm, { phone: dialed, reason: "outbound call initiated" });
    }

    if (eventType === "call.ringing" || status === "ringing") {
      if (direction === "incoming") {
        scheduleCallCheck(firm, callId, obj.from, obj.to, direction);
        watchCallForPhoneStaffStatus(firm, callId, { direction });
        console.log(`[${firm.id}][calls] Ringing — scheduled API check in ${CALL_CHECK_DELAY_MS / 1000}s for ${callId}`);
      } else {
        // Outbound: Quo rarely fills answeredBy live. userId/initiatedBy is the
        // dialer — mark them busy as soon as the outbound leg starts ringing.
        const live = resolveLiveOnCallIds(obj, { direction });
        if (live.userId || live.answeredBy || live.actorIds?.length) {
          await markPhoneStaffOnCall(firm, {
            callId,
            answeredBy: live.answeredBy,
            userId: live.userId,
            actorIds: live.actorIds,
          }).catch((err) =>
            console.warn(`[${firm.id}][phone-staff] outbound on-call mark failed:`, err.message),
          );
        }
        watchCallForPhoneStaffStatus(firm, callId, { direction });
        console.log(`[${firm.id}][calls] Ringing — outbound dialer marked on-call when known; watching ${callId}`);
      }
      return;
    }

    // Mid-call / completion updates: keep Slack "On a call" in sync.
    // Inbound: answeredBy + any conference participant actorIds.
    // Outbound: userId/initiatedBy is the dialer even when answeredBy is empty.
    {
      const live = resolveLiveOnCallIds(obj, { direction });
      if (live.answeredBy || live.userId || live.actorIds?.length) {
        await markPhoneStaffOnCall(firm, {
          callId,
          answeredBy: live.answeredBy,
          userId: live.userId,
          actorIds: live.actorIds,
        }).catch((err) =>
          console.warn(`[${firm.id}][phone-staff] on-call mark failed:`, err.message),
        );
        // Staff answered this client — later transfer/consult rings for the same
        // number should not count as Available Missed.
        if (direction === "incoming" && (live.answeredBy || live.actorIds?.length)) {
          const external = firm.phoneLines[from] ? to : from;
          rememberStaffAnsweredPhone(firm, external, callId);
        }
      }
    }
    const isTerminalStatus = ["completed", "no-answer", "busy", "canceled", "cancelled", "failed"].includes(status);
    if (isTerminalStatus) {
      stopAnswerWatch(firm, callId);
      await clearSlackOnCallStatus(firm, callId).catch((err) =>
        console.warn(`[${firm.id}][phone-staff] on-call clear failed:`, err.message),
      );
    }

    const hasVoicemail = voicemail && (typeof voicemail === "string" ? voicemail : voicemail.url);

    // A forwarded leg completes on this line without being answered here — the
    // call was routed to another number/line, which handles and reports it
    // separately. Don't flag it as missed.
    if (status === "forwarded" || (forwardedTo && !answeredAt && !hasVoicemail)) {
      console.log(`[${firm.id}][calls] Call ${callId} forwarded${forwardedTo ? ` to ${forwardedTo}` : ""} — not a missed call, skipping`);
      markCallResolved(firm, callId);
      return;
    }

    const isMissedStatus = ["no-answer", "busy", "canceled", "failed", "missed"].includes(status);
    const isUnanswered = status === "completed" && !answeredAt && direction === "incoming";
    const isMenuHangup =
      status === "completed" &&
      direction === "incoming" &&
      !!answeredAt &&
      !obj.answeredBy &&
      !hasVoicemail;

    if (!isMissedStatus && !isUnanswered && !hasVoicemail && !isMenuHangup) {
      console.log(`[${firm.id}][calls] Skipping answered call (status: ${status}) — waiting for /call-summary or fallback`);
      return;
    }

    markCallResolved(firm, callId);

    const fromDisplay = formatFrom(firm, from);
    const toDisplay = formatPhone(firm, to);

    if (direction === "outgoing") {
      const outHeader = hasVoicemail
        ? `📨 *Outbound Voicemail Left*`
        : `📞 *Outbound Call Not Answered*`;
      let outText = `${outHeader}\nFrom: ${fromDisplay}\nTo: ${toDisplay}`;
      if (hasVoicemail) {
        const vmUrl = typeof voicemail === "string" ? voicemail : voicemail.url;
        outText += `\nVoicemail: ${vmUrl}`;
      }
      console.log(`[${firm.id}][calls] Outbound ${hasVoicemail ? "voicemail left" : "no-answer"}: ${fromDisplay} → ${toDisplay}`);
      await postToCaseChannel(firm, outText, from, to, { skipMentions: true });
      const outboundPhone = firm.phoneLines[from] ? to : from;
      const vmTranscript = voicemail && typeof voicemail === "object" ? (voicemail.transcript || voicemail.transcription || "") : "";
      await captureFollowUp(firm, {
        phone: outboundPhone, type: hasVoicemail ? "voicemail" : "missed_call",
        direction: "outbound", sourceId: callId, content: outText,
        transcript: vmTranscript || null, slackPermalink: null, extractText: vmTranscript,
      }).catch((err) => console.error(`[${firm.id}][history] Error:`, err.message));
      return;
    }

    const externalNumber = firm.phoneLines[from] ? to : from;
    const isSavedContact = !!getContactName(firm, externalNumber);
    let header;
    if (isMenuHangup) {
      header = isSavedContact
        ? `📞 *Hung Up at Phone Menu*`
        : `☎️ *HUNG UP AT PHONE MENU URGENT* ☎️`;
    } else {
      header = isSavedContact
        ? `📞 *Missed Call*`
        : `🚨 *MISSED CALL URGENT* 🚨`;
    }
    let text = `${header}\nFrom: ${fromDisplay}\nTo: ${toDisplay}`;
    if (hasVoicemail) {
      const vmUrl = typeof voicemail === "string" ? voicemail : voicemail.url;
      text += `\nVoicemail: ${vmUrl}`;
    }

    let ringSeconds = ringSecondsFromCall(obj, { allowTotalDuration: true });
    if (ringSeconds == null && priorCall?.ringingAt) {
      ringSeconds = Math.max(0, Math.round((Date.now() - priorCall.ringingAt) / 1000));
    }
    const externalPhone = firm.phoneLines[from] ? to : from;
    const availabilityEvent = isMenuHangup ? "menu_hangup" : "missed";
    const staff = await phoneStaffBlock(firm, {
      callId,
      eventType: availabilityEvent,
      ringSeconds,
      phoneFrom: from,
      phoneTo: to,
      status,
      forwardedTo,
      forwardedFrom: obj.forwardedFrom || null,
      externalPhone,
    });
    const intakeText = text + staff.text;
    console.log(`[${firm.id}][calls] ${isMenuHangup ? "Menu hangup" : "Missed call"} from: ${fromDisplay}`);
    await postToSlack(firm.slackWebhooks.missedCalls, text);
    console.log(`[${firm.id}][calls] Sent to missed-calls-voicemail`);
    const closedClient = shouldAlertClosedClient(firm, externalPhone);
    let slackPermalink = null;
    let leadPost = null;
    if (closedClient) {
      // Former client — post into #lead-calls too (may be a new matter).
      leadPost = await postLeadToSlack(firm, CLOSED_CLIENT_PREFIX + intakeText, from, to,
        { threadRetry: false, mentionUsers: firm.leadThreadTagUsers });
      slackPermalink = leadPost?.permalink || null;
      console.log(`[${firm.id}][calls] Closed client — ALSO sent to lead-calls`);
    } else if (isExistingClient(firm, externalPhone)) {
      console.log(`[${firm.id}][calls] Skipping lead-calls — contact has case number (${getContactName(firm, externalPhone)}); case channel only`);
    } else if (isLeadIntakeLine(firm, from, to)) {
      leadPost = await postLeadToSlack(firm, intakeText, from, to,
        { mentionUsers: firm.leadThreadTagUsers });
      slackPermalink = leadPost?.permalink || null;
      console.log(`[${firm.id}][calls] Lead/intake line — ALSO sent to lead-calls`);
    } else {
      leadPost = await threadInLeadChannelIfMatch(firm, intakeText, from, to, { mentionUsers: firm.leadThreadTagUsers });
      slackPermalink = leadPost?.permalink || null;
    }

    let laPost = null;
    if (!isActiveClient(firm, externalPhone) && !isKnownBusiness(firm, externalPhone)) {
      const laBody = leadPost
        ? legalAssistantTextForDualPost(closedClient ? CLOSED_CLIENT_PREFIX + text : text, leadPost)
        : (closedClient ? CLOSED_CLIENT_PREFIX + intakeText : intakeText);
      laPost = await postToLegalAssistant(firm, laBody, from, to);
      console.log(`[${firm.id}][calls] ALSO sent to legalassistant-phone${leadPost ? " (deferred tags to lead-calls)" : ""}`);
    } else {
      console.log(`[${firm.id}][calls] Skipping legalassistant-phone — existing client or known business`);
    }

    await maybeStartCallbackEscalations(firm, {
      phone: externalPhone,
      snapshot: staff.snapshot,
      leadPost,
      laPost,
      eventType: availabilityEvent,
      laNoteAlreadyPosted: !!leadPost,
      skipAvailableMissed: staff.skipAvailableMissed,
      skipReason: staff.skipReason,
    });

    await postToCaseChannel(firm, text, from, to);

    const vmTranscript = voicemail && typeof voicemail === "object" ? (voicemail.transcript || voicemail.transcription || "") : "";
    await captureFollowUp(firm, {
      phone: externalPhone, type: hasVoicemail ? "voicemail" : "missed_call",
      direction: "inbound", sourceId: callId, content: text,
      transcript: vmTranscript || null, slackPermalink, extractText: vmTranscript,
    }).catch((err) => console.error(`[${firm.id}][history] Error:`, err.message));
  } catch (err) {
    console.error(`[${firm.id}][calls] Error:`, err.message);
  }
}

function letterForCallScore(score) {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

const CALL_GRADE_SCHEMA = {
  type: "object",
  properties: {
    grading_status: { type: "string", enum: ["graded", "insufficient_evidence", "out_of_scope"] },
    jobs: { type: "string", enum: ["screen", "intake", "both"] },
    track: { type: "string", enum: ["injury_lead", "other"] },
    screen_handler: { type: ["string", "null"] },
    intake_handler: { type: ["string", "null"] },
    screen_score: { type: ["integer", "null"] },
    intake_score: { type: ["integer", "null"] },
    overall_score: { type: ["integer", "null"] },
    reason: { type: "string" },
  },
  required: [
    "grading_status",
    "jobs",
    "track",
    "screen_handler",
    "intake_handler",
    "screen_score",
    "intake_score",
    "overall_score",
    "reason",
  ],
};

function normalizeCallJobs(value, track) {
  const raw = String(value || "").toLowerCase().trim();
  if (raw === "screen" || raw === "intake" || raw === "both") return raw;
  return track === "other" ? "screen" : "both";
}

// RJL intake rubric: screen (injury?) on every lead call; full intake only when injury-related.
async function gradeIntakeCall(firm, { callId, transcript, handlerId, handlerName, direction, quoLink, phone, leadId, firmPhone, at = null }) {
  if (!callId || !llmConfigured() || !firm.caseDbUrl) return;
  const text = String(transcript || "").trim();
  if (text.length < 350) return;
  const handler = resolveCallHandlerName(firm, { handlerId, handlerName }) || "Unknown";
  const clipped = text.length > 28000 ? `${text.slice(0, 28000)}\n\n[transcript truncated]` : text;
  const score = await llmExtract({
    label: `${firm.id}][call-grade`,
    name: "grade_intake_call",
    description: "Grade screen and intake jobs on this lead call.",
    maxTokens: 900,
    schema: CALL_GRADE_SCHEMA,
    system: `You grade Ramos James Law lead-call performance from a transcript. Grade the agent(s), not case strength and not whether a contract was signed.

There are TWO jobs on a lead:
1) SCREEN — on every lead call, decide if this is injury / personal-injury related (or correctly stop as non-PI). Greeting, listening, enough facts for scope, correct PI vs non-PI decision, clear next step or referral when non-PI.
2) INTAKE — only when injury-related: full PI intake (qualify incident/injury/liability, firm value, contract or same-day attorney next step, lead source, close).

For THIS recording set jobs to:
- screen — only screening happened (including correctly identifying non-PI and stopping)
- intake — this call continued or performed full intake without (re)screening (e.g. a follow-up that picks up intake)
- both — this call screened AND did full intake work

Do not invent agent names. Set screen_handler and intake_handler to null (the Quo user who answered is stored separately). If a job was not performed, leave that handler null.

Score ONLY new intake leads: a person asking the firm for help with a new matter, or staff calling that person back about that matter.

Set grading_status to out_of_scope and all scores to null when:
- existing client or known lead about ongoing treatment, case status, medical appointments, insurance, or message relay to their attorney/paralegal
- insurance company, adjuster, medical provider, or vendor
- dead air, hold-only, or silent agent

track:
- injury_lead when the matter is (or is treated as) a PI / injury lead
- other when the caller wanted help on a non-PI matter

Scoring (0–100 integers):
- screen_score when jobs is screen or both. Weight: greeting/professionalism 20, listening/facts 20, correct scope decision 30, explanation/referral or clear handoff 20, close/next step 10. Do not require a PI value pitch or contract offer on screen-only / non-PI.
- intake_score when jobs is intake or both AND track is injury_lead. Weight: C1 Greeting 10, C2 Compassion 15, C3 Control 15, C4 Qualification 15, C5 Firm value 15, C6 Catch/release/next step 20, C7 Lead source 5, C8 Close 5.
- overall_score = intake_score when present, else screen_score.
met = full points, partial = half, missed = zero. If observable weight is under 50 for a job, set that job's score to null. If no usable score remains, grading_status is insufficient_evidence.
reason is one or two sentences on why the scores landed where they did. Do not invent quotes.`,
    user: `Quo handler on this call (do not invent other names): ${handler}\nDirection: ${direction || "unknown"}\n\nTRANSCRIPT:\n${clipped}`,
  });
  if (!score || score.grading_status !== "graded") {
    console.log(`[${firm.id}][call-grade] ${callId} ${score?.grading_status || "ungraded"}`);
    return;
  }
  const track = score.track === "other" ? "other" : "injury_lead";
  const jobs = normalizeCallJobs(score.jobs, track);
  const screenNumeric = Number.isFinite(Number(score.screen_score))
    ? Math.max(0, Math.min(100, Math.round(Number(score.screen_score))))
    : null;
  const intakeNumeric = Number.isFinite(Number(score.intake_score))
    ? Math.max(0, Math.min(100, Math.round(Number(score.intake_score))))
    : null;
  let overallNumeric = Number.isFinite(Number(score.overall_score))
    ? Math.max(0, Math.min(100, Math.round(Number(score.overall_score))))
    : null;
  if (overallNumeric == null) {
    overallNumeric = intakeNumeric != null ? intakeNumeric : screenNumeric;
  }
  if (overallNumeric == null) {
    console.log(`[${firm.id}][call-grade] ${callId} insufficient_evidence`);
    return;
  }
  if (jobs === "screen" || jobs === "both") {
    // Screen should have a score when that job ran.
  } else if (intakeNumeric == null && screenNumeric == null) {
    console.log(`[${firm.id}][call-grade] ${callId} insufficient_evidence`);
    return;
  }
  const letter = letterForCallScore(overallNumeric);
  const screenLetter = screenNumeric != null ? letterForCallScore(screenNumeric) : null;
  const intakeLetter = intakeNumeric != null ? letterForCallScore(intakeNumeric) : null;
  // Quo seat first; shared "Legal Assistant" seats can resolve from the transcript intro.
  const staffHandler = await resolveStaffHandlerName(firm, {
    handlerId,
    handlerName: handler !== "Unknown" ? handler : handlerName,
    transcript: text,
    at,
  });
  const quoHandler = staffHandler || (handler !== "Unknown" && taggableOwner(handler) ? handler : null);
  const screenHandler = jobs === "screen" || jobs === "both" ? quoHandler : null;
  const intakeHandler = jobs === "intake" || jobs === "both" ? quoHandler : null;
  const primaryHandler = intakeHandler || screenHandler || quoHandler || "Unknown";
  const reason = String(score.reason || "").replace(/\s+/g, " ").trim().slice(0, 400);
  let client;
  try {
    client = await connectCaseDb(firm);
    const phoneE164 = leadPhoneE164(phone);
    let resolvedLeadId = leadId || null;
    if (!resolvedLeadId) {
      const found = await client.query(
        `select id from public.leads
         where ($1::text is not null and intake_call_id = $1)
            or ($2::text is not null and phone_e164 = $2
                and lead_status not in ('Lost', 'Referred'))
         order by case when intake_call_id = $1 then 0 else 1 end, created_at desc
         limit 1`,
        [callId || null, phoneE164],
      );
      resolvedLeadId = found.rows[0]?.id || null;
    }
    await client.query(
      `insert into public.call_grades
         (call_id, lead_id, phone_e164, handler_id, handler_name, grade, score, reason, track, jobs,
          screen_handler_name, intake_handler_name, screen_grade, screen_score, intake_grade, intake_score,
          direction, quo_link, occurred_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now())
       on conflict (call_id) do nothing`,
      [
        callId,
        resolvedLeadId,
        phoneE164,
        handlerId || null,
        primaryHandler,
        letter,
        overallNumeric,
        reason || null,
        track,
        jobs,
        screenHandler,
        intakeHandler,
        screenLetter,
        screenNumeric,
        intakeLetter,
        intakeNumeric,
        direction || null,
        quoLink || null,
      ],
    );
    await stampLeadHandlers(client, resolvedLeadId, {
      screenBy: screenHandler,
      intakeBy: intakeHandler,
    });
    console.log(`[${firm.id}][call-grade] ${callId} ${jobs} ${letter} (${overallNumeric}) screen=${screenHandler || "—"} intake=${intakeHandler || "—"}`);
  } catch (err) {
    console.error(`[${firm.id}][call-grade] Could not save ${callId}:`, err.message);
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
}

async function handleCallSummary(firm, req, res) {
  res.status(200).json({ received: true });
  try {
    const payload = req.body || {};
    const obj = payload.data?.object || {};
    const callId = obj.callId || null;
    const deepLink = payload.data?.deepLink || null;

    markCallResolved(firm, callId);

    // from/to normally come from the in-memory cache filled by the /calls
    // webhook. That misses when /calls isn't configured for this firm, the
    // process restarted, or the call is older than CACHE_TTL — in which case
    // both would be "N/A" and the summary would post useless numbers or (with
    // the phone-line filter on) be dropped entirely. Fall back to the Quo API.
    let cached = callId ? getCachedCall(firm, callId) : null;
    let callDurationSeconds = null;
    
    // Try to get duration from the webhook payload first
    if (obj.duration != null) {
      callDurationSeconds = Number(obj.duration);
    } else if (obj.billableSeconds != null) {
      callDurationSeconds = Number(obj.billableSeconds);
    }
    
    if (callId && (!cached?.from || !cached?.to || callDurationSeconds == null)) {
      const call = await fetchCallFromQuo(firm, callId);
      if (call && !call.__unsupported && (call.from || call.to)) {
        cached = {
          ...(cached || {}),
          from: cached?.from || call.from,
          to: cached?.to || call.to,
          direction: cached?.direction || call.direction,
          answeredBy: cached?.answeredBy || call.answeredBy,
          userId: cached?.userId || call.userId,
          createdAt: cached?.createdAt || call.createdAt || null,
        };
        // Extract duration from the API call if not already set
        if (callDurationSeconds == null) {
          if (call.duration != null) {
            callDurationSeconds = Number(call.duration);
          } else if (call.billableSeconds != null) {
            callDurationSeconds = Number(call.billableSeconds);
          }
        }
        cacheCall(firm, callId, cached);
        console.log(`[${firm.id}][call-summary] Cache miss for ${callId} — recovered from/to via Quo API (duration: ${callDurationSeconds || 'unknown'}s)`);
      } else if (call?.__unsupported) {
        console.warn(`[${firm.id}][call-summary] Cache miss for ${callId} — Quo API cannot fetch multi-party calls; relying on /calls webhook cache`);
      } else {
        console.warn(`[${firm.id}][call-summary] Cache miss for ${callId} and Quo API lookup failed — from/to unknown`);
      }
    }
    
    // Sanitize duration
    if (callDurationSeconds != null && Number.isFinite(callDurationSeconds) && callDurationSeconds >= 0) {
      callDurationSeconds = Math.round(callDurationSeconds);
    } else {
      callDurationSeconds = null;
    }
    const from = safe(cached?.from);
    const to = safe(cached?.to);
    const outbound = ["outgoing", "outbound"].includes(String(cached?.direction || "").toLowerCase())
      || isOwnLine(firm, from);
    const isInbound = !outbound;

    if (blockedByPhoneLineFilter(firm, from, to)) {
      console.log(`[${firm.id}][call-summary] Skipped — neither ${from} nor ${to} is a configured phone line`);
      return;
    }
    if (isInternalFirmLineCall(firm, from, to) || cached?.internalFirmLine) {
      console.log(
        `[${firm.id}][call-summary] Skipped — internal firm-line call `
        + `(${firmLineLabelFor(firm, from) || from} → ${firmLineLabelFor(firm, to) || to})`,
      );
      stopAnswerWatch(firm, callId);
      if (!isSonaCall(payload, cached)) {
        const live = resolveLiveOnCallIds(cached || {}, {
          direction: outbound ? "outbound" : (cached?.direction || "incoming"),
        });
        if (live.answeredBy || live.userId || live.actorIds?.length) {
          await markPhoneStaffOnCall(firm, {
            callId,
            answeredBy: live.answeredBy,
            userId: live.userId,
            actorIds: live.actorIds,
          }).catch(() => {});
        }
      }
      await clearSlackOnCallStatus(firm, callId);
      return;
    }

    const rawSummary = obj.summary;
    const summary = Array.isArray(rawSummary) ? "• " + rawSummary.join("\n• ") : safe(rawSummary);

    const sona = isSonaCall(payload, cached);
    const classified = await classifyLead(firm, payload, from, to, cached);
    const knownParty = [from, to].filter(Boolean).some((phone) => (
      !firm.phoneLines[phone] && (isActiveClient(firm, phone) || isKnownBusiness(firm, phone))
    ));
    const { isLead, isQualified, bucket, label: leadLabel } = holdUnverifiedCall(classified, {
      sona, cached, knownParty, outbound, summary,
    });
    if (leadLabel === "No Contact" && classified.label !== leadLabel) {
      console.log(`[${firm.id}][lead] Held ${classified.label} as No Contact until someone talks to them`);
    } else if (bucket === "insurance" && classified.bucket !== "insurance") {
      console.log(`[${firm.id}][lead] Insurance caller kept off leads (${classified.label})`);
    }

    const fromDisplay = formatFrom(firm, from);
    const toDisplay = formatPhone(firm, to);

    const summaryText = Array.isArray(rawSummary) ? rawSummary.join(" ") : (rawSummary || "");
    const translation = await appendTranslation(summaryText);

    console.log(`[${firm.id}][call-summary] From: ${fromDisplay} | To: ${toDisplay} | Sona: ${sona} | Lead: ${leadLabel}`);

    const linkLine = deepLink ? `\n<${deepLink}|View in Quo>` : "";

    // Clear on-call before the staff snapshot so this call is not still "on a call".
    stopAnswerWatch(firm, callId);
    if (!sona) {
      const live = resolveLiveOnCallIds(cached || {}, {
        direction: outbound ? "outbound" : (cached?.direction || "incoming"),
      });
      if (live.answeredBy || live.userId || live.actorIds?.length) {
        await markPhoneStaffOnCall(firm, {
          callId,
          answeredBy: live.answeredBy,
          userId: live.userId,
          actorIds: live.actorIds,
        });
      }
    }
    await clearSlackOnCallStatus(firm, callId);
    const staff = sona
      ? await phoneStaffBlock(firm, {
          callId,
          eventType: "sona",
          ringSeconds: ringSecondsFromCall(obj) ?? ringSecondsFromCall(cached),
          phoneFrom: from,
          phoneTo: to,
          status: cached?.status || obj.status || null,
          forwardedTo: cached?.forwardedTo || obj.forwardedTo || null,
          forwardedFrom: cached?.forwardedFrom || obj.forwardedFrom || null,
          externalPhone: firm.phoneLines[from] ? to : from,
        })
      : { text: "", snapshot: [] };

    let slackMessagePermalink = null;
    let slackThreadPermalink = null;
    let leadParentTs = null;   // thread the intake confirmation under the lead post
    let leadPost = null;
    // Slack routing is still isLead, and only inbound: qualified and
    // unqualified inbound leads (including outside-practice) open a new
    // #lead-calls post. Outbound staff work — calling a carrier, a vendor, or
    // a client — goes to human-calls and only threads if that phone already
    // has a lead post. Excluded buckets keep their tags in Intake Manager.
    if (isLead && isInbound) {
      const handlerDisplay = sona ? "Sona" : (getQuoUserName(firm, cached?.answeredBy) || getQuoUserName(firm, cached?.userId) || "Human");
      const qualTag = bucket === "non_pi"
        ? "📋 *Lead · Outside practice*"
        : (isQualified ? "🔥 *Qualified Lead Call*" : "📋 *Lead Call*");
      
      const durationNote = callDurationSeconds != null ? ` (${callDurationSeconds}s)` : "";
      const leadText = `${qualTag}\nHandled By: ${handlerDisplay}\nFrom: ${fromDisplay}\nTo: ${toDisplay}${durationNote}\nSummary:\n${summary}${translation}${linkLine}${staff.text}`;
      
      const leadPostOpts = sona ? { mentionUsersIfThreaded: firm.leadThreadTagUsers } : {};
      leadPost = await postLeadToSlack(firm, leadText, from, to, leadPostOpts);
      slackMessagePermalink = leadPost?.permalink || null;
      leadParentTs = leadPost?.parentTs || null;
      slackThreadPermalink = await getSlackThreadPermalink(
        firm, firm.slackLeadCallsChannelId, leadParentTs, slackMessagePermalink, leadPost?.ts);
      console.log(`[${firm.id}][call-summary] Sent to lead-calls (${leadLabel})`);
    } else if (isLead && outbound) {
      console.log(`[${firm.id}][call-summary] Outbound — not opening a new lead-calls post (${leadLabel})`);
    }

    let text;
    if (sona) {
      const leadLink = slackMessagePermalink ? `\n<${slackMessagePermalink}|View in #lead-calls>` : "";
      console.log(`[${firm.id}][call-summary] Sona post — isLead=${isLead}, leadPermalink=${slackMessagePermalink || "null"}`);
      text = `🤖 *Sona Call Completed*\nFrom: ${fromDisplay}\nTo: ${toDisplay}\nSummary:\n${summary}${translation}\nLead: ${leadLabel}${leadLink}${linkLine}`;
      await postToSlack(firm.slackWebhooks.sonaCalls, text);
      console.log(`[${firm.id}][call-summary] Sent to sona-calls`);
    } else {
      const answeredById = cached?.answeredBy;
      const handlerName = getQuoUserName(firm, answeredById) || getQuoUserName(firm, cached?.userId);
      console.log(`[${firm.id}][call-summary] Handler lookup: answeredBy=${answeredById}, userId=${cached?.userId}, resolved=${handlerName || "not found"}, cache size=${firm.quoUsersCache.size}`);
      const handlerLine = handlerName ? `\nHandled By: *${handlerName}*` : "";
      text = `🧑 *Human Call Completed*${handlerLine}\nFrom: ${fromDisplay}\nTo: ${toDisplay}\nSummary:\n${summary}${translation}\nLead: ${leadLabel}${linkLine}`;
      await postToSlack(firm.slackWebhooks.humanCalls, text);
      console.log(`[${firm.id}][call-summary] Sent to human-calls`);
    }

    const intakeText = text + staff.text;
    let threadedInLeads = !!(isLead && isInbound);
    if (!threadedInLeads) {
      const threadOpts = sona ? { mentionUsers: firm.leadThreadTagUsers } : {};
      const threadPost = await threadInLeadChannelIfMatch(firm, intakeText, from, to, threadOpts);
      if (threadPost) leadPost = threadPost;
      threadedInLeads = !!threadPost;
      slackMessagePermalink = threadPost?.permalink || null;
      leadParentTs = threadPost?.parentTs || null;
      slackThreadPermalink = await getSlackThreadPermalink(
        firm, firm.slackLeadCallsChannelId, leadParentTs, slackMessagePermalink, threadPost?.ts);
    }

    const sonaLeadOverride = sona && isLead && isInbound;
    const clientPhoneForEsc = firm.phoneLines[from] ? to : from;
    let laPost = null;
    if (isInbound && shouldRouteToLegalAssistant(firm, from, to) && !isKnownBusiness(firm, clientPhoneForEsc)
        && (sonaLeadOverride || (!isLead && !threadedInLeads))) {
      // Sona lead also lands in lead-calls — keep LA informed, tags stay in leads.
      const dualWithLead = !!(leadPost || threadedInLeads);
      const laBody = dualWithLead
        ? legalAssistantTextForDualPost(text, leadPost)
        : intakeText;
      laPost = await postToLegalAssistant(firm, laBody, from, to);
      console.log(`[${firm.id}][call-summary] ALSO sent to legalassistant-phone${dualWithLead ? " (deferred tags to lead-calls)" : ""}`);
    } else if (!isLead && !threadedInLeads && !isInbound) {
      console.log(`[${firm.id}][call-summary] Skipping legalassistant-phone — outbound (to=${to})`);
    }

    if (sona) {
      await maybeStartCallbackEscalations(firm, {
        phone: clientPhoneForEsc,
        snapshot: staff.snapshot,
        leadPost,
        laPost,
        eventType: "sona",
        laNoteAlreadyPosted: !!(leadPost || threadedInLeads),
        skipAvailableMissed: staff.skipAvailableMissed,
        skipReason: staff.skipReason,
      });
    }

    // Callback request: a client (case open OR closed) spoke to someone and is
    // still owed a return call. Tag the callback app so it can pick it up.
    // Missed calls never reach here — this is only calls that were answered.
    let caseText = text;
    const clientPhone = firm.phoneLines[from] ? to : from;
    const isClient = !!extractCaseNumber(getContactName(firm, clientPhone));
    if (isClient && firm.callbackBotId) {
      const outbound = isOwnLine(firm, from);
      // The firm calling the client is the one thing that settles a request.
      if (outbound) clearPendingCallback(firm, clientPhone, callId);
      const botMention = resolveCallbackBotMention(firm);
      if (botMention && outbound) {
        // Someone at the firm just spoke to this client by phone, so the firm
        // does not owe them a call. These summaries read as if it did: "Roman
        // called and requested a return call" is the firm chasing the CLIENT,
        // and leftover items ("will prepare a document", "wants to negotiate")
        // are work in hand, not a call owed. Whoever placed the call is on the
        // phone with them and can raise a real callback by hand.
        console.log(`[${firm.id}][callback] Outbound call to ${clientPhone} — the firm placed this call, not a call back owed`);
      } else if (botMention && hasPendingCallback(firm, clientPhone)) {
        // Still owed the same return call — tagging again would open a second
        // task for one outstanding callback. Skips the detection call too.
        console.log(`[${firm.id}][callback] Request already outstanding for ${clientPhone} — not tagging again`);
      } else if (botMention && await detectCallbackRequest(firm, summaryText)) {
        caseText = `${botMention} request a call back\n${text}`;
        // Surface it in the missed-calls report as well — an outstanding return
        // call is work the same people work off that list. Sona counts the same.
        const callbackText = `↩️ *Call Back Requested*\nFrom: ${fromDisplay}\nTo: ${toDisplay}${linkLine}`;
        await postToSlack(firm.slackWebhooks.missedCalls, callbackText);
        markPendingCallback(firm, clientPhone, callId);
        console.log(`[${firm.id}][callback] Call-back requested for ${clientPhone} — tagged callback app, sent to missed-calls`);
      }
    }

    // Tag the LA on Sona calls (AI answered, needs follow-up) but not on
    // human-answered call summaries.
    await postToCaseChannel(firm, caseText, from, to, { includeLA: sona });

    // Intake Manager lead create mirrors #lead-calls: only inbound isLead calls
    // open a new work-queue lead. Excluded buckets may annotate an existing open
    // lead, but never open a New row. Outbound firm dials never open a new lead.
    const externalPhone = firm.phoneLines[from] ? to : from;
    const transcript = await fetchCallTranscript(firm, callId);
    const handlerIdForCall = isInbound
      ? (cached?.answeredBy || cached?.userId || null)
      : (cached?.userId || cached?.answeredBy || null);
    const handledBy = sona
      ? null
      : await resolveStaffHandlerName(firm, {
          handlerId: handlerIdForCall,
          handlerName: getQuoUserName(firm, cached?.answeredBy) || getQuoUserName(firm, cached?.userId),
          transcript,
          at: cached?.answeredAt || cached?.createdAt || obj.answeredAt || obj.createdAt || null,
        });
    let recordedLeadId = null;
    if (isLead && isInbound) {
      recordedLeadId = await recordLeadDecision(firm, {
        phone: externalPhone,
        isQualified,
        summary: summaryText,
        transcript,
        quoLink: deepLink,
        callId,
        handledBy,
        arrival: sona ? "sona" : (isQualified ? "qualified_call" : "human_call"),
        slackPermalink: slackMessagePermalink,
        bucket,
        holdExclusion: leadLabel === "No Contact",
        outbound: false,
        callDurationSeconds,
      }).catch((err) => {
        console.error(`[${firm.id}][lead] Error:`, err.message);
        return null;
      });
    } else if (bucket) {
      await recordClassifiedCall(firm, {
        phone: externalPhone,
        bucket,
        summary: summaryText,
        quoLink: deepLink,
        callId,
        handledBy,
        arrival: sona ? "sona" : "human_call",
        slackPermalink: slackMessagePermalink,
        outbound: !isInbound,
        transcript,
      }).catch((err) => console.error(`[${firm.id}][lead] Error:`, err.message));
    }
    const matter = await findClientMatter(firm, externalPhone);
    // Short calls skip grading, and an outbound return never opens the lead.
    // Still write the screener when the call identified Jackie, Roman, or another person.
    const screenLeadId = recordedLeadId || matter?.leadId || null;
    if (handledBy && screenLeadId && firm.caseDbUrl) {
      let screenClient;
      try {
        screenClient = await connectCaseDb(firm);
        await stampLeadHandlers(screenClient, screenLeadId, { screenBy: handledBy });
      } catch (err) {
        console.error(`[${firm.id}][lead] Could not save the screener:`, err.message);
      } finally {
        if (screenClient) { try { await screenClient.end(); } catch { /* ignore */ } }
      }
    }
    // Insurance, vendors, medical offices, and existing-client calls are not intake leads.
    if (!sona && isLead) {
      const firmPhone = firm.phoneLines[from] ? from : (firm.phoneLines[to] ? to : null);
      await gradeIntakeCall(firm, {
        callId,
        transcript,
        handlerId: handlerIdForCall,
        handlerName: handledBy || getQuoUserName(firm, handlerIdForCall),
        direction: isInbound ? "inbound" : "outbound",
        quoLink: deepLink,
        phone: externalPhone,
        leadId: recordedLeadId || matter?.leadId || null,
        firmPhone,
        at: cached?.answeredAt || cached?.createdAt || obj.answeredAt || obj.createdAt || null,
      }).catch((err) => console.error(`[${firm.id}][call-grade] Error:`, err.message));
    }
    const laterCall = matter?.promoted || (matter?.intakeCallId && matter.intakeCallId !== callId);
    if (laterCall) {
      await captureFollowUp(firm, {
        phone: externalPhone, type: sona ? "sona_call" : "call",
        direction: isInbound ? "inbound" : "outbound", sourceId: callId,
        content: summaryText, transcript, quoLink: deepLink,
        slackPermalink: slackMessagePermalink,
        extractText: [transcript, summaryText].filter(Boolean).join("\n\n"),
        caseType: isQualified || bucket === "return_call",
      }).catch((err) => console.error(`[${firm.id}][history] Error:`, err.message));
    } else {
      await runIntake(firm, {
        callId, deepLink, summaryText, externalPhone, isQualified, leadParentTs,
        slackPermalink: slackThreadPermalink, callSlackPermalink: slackMessagePermalink,
        direction: isInbound ? "inbound" : "outbound", callType: sona ? "sona_call" : "call",
      }).catch((err) => console.error(`[${firm.id}][intake] Error:`, err.message));
      if (!isQualified) {
        await captureFollowUp(firm, {
          phone: externalPhone, type: sona ? "sona_call" : "call",
          direction: isInbound ? "inbound" : "outbound", sourceId: callId,
          content: summaryText, transcript, quoLink: deepLink,
          slackPermalink: slackMessagePermalink,
          extractText: matter?.promoted ? "" : [transcript, summaryText].filter(Boolean).join("\n\n"),
          caseType: bucket === "return_call",
        }).catch((err) => console.error(`[${firm.id}][history] Error:`, err.message));
      }
    }
    if (isInbound && callId && bucket && !(classified.untagged && bucket === "vendor")) {
      await rememberCallClass(firm, callId, bucket, cached?.createdAt || null, callDurationSeconds);
    }
  } catch (err) {
    console.error(`[${firm.id}][call-summary] Error:`, err.message);
  }
}

// === Routes ===

app.get("/", (_req, res) => {
  const firmList = Array.from(firms.values()).map((f) => `${f.id} (${f.name})`).join(", ");
  res.send(`Quo Slack Router Running — firms: ${firmList || "(none)"}`);
});

// Daily-report helper for quo-lead-review: counts of phone staff who were
// Slack-active (and not on another call) when a missed/Sona call happened.
function requireReportToken(firm, req, res) {
  const expected = firm.reportApiToken || process.env.REPORT_API_TOKEN;
  if (!expected) {
    res.status(503).json({ error: "REPORT_API_TOKEN not configured for this firm" });
    return false;
  }
  const auth = req.headers.authorization || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const headerToken = req.headers["x-report-token"];
  const queryToken = typeof req.query.token === "string" ? req.query.token : "";
  const provided = bearer || headerToken || queryToken;
  if (!provided || provided !== expected) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

app.get("/api/reports/:firmId/availability-misses", async (req, res) => {
  const firm = getFirm(req.params.firmId);
  if (!firm) return res.status(404).json({ error: `Unknown firm: ${req.params.firmId}` });
  if (!requireReportToken(firm, req, res)) return;
  if (!pgPool) return res.status(503).json({ error: "DATABASE_URL not configured — availability events are not persisted" });
  try {
    const data = await queryAvailabilityMisses(pgPool, firm.id, {
      createdAfter: req.query.createdAfter || req.query.from || null,
      createdBefore: req.query.createdBefore || req.query.to || null,
    });
    res.json(data);
  } catch (err) {
    console.error(`[${firm.id}][reports] availability-misses error:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// follow-up-text (and similar) starts callback tagging for web form / chat leads.
// Body: { lane, channelId, parentTs, phone?, intervalSeconds? }
// lane "webform" = outbound → inbound → LAs (one at a time) → managers, default 120s.
app.post("/api/firms/:firmId/callback-escalation/start", async (req, res) => {
  const firm = getFirm(req.params.firmId);
  if (!firm) return res.status(404).json({ error: `Unknown firm: ${req.params.firmId}` });
  if (!requireReportToken(firm, req, res)) return;

  const lane = String(req.body?.lane || "webform").trim() || "webform";
  const channelId = String(req.body?.channelId || req.body?.channel || "").trim();
  const parentTs = String(req.body?.parentTs || req.body?.threadTs || "").trim();
  const phone = String(req.body?.phone || "").trim() || null;
  const intervalSeconds = req.body?.intervalSeconds != null
    ? Number(req.body.intervalSeconds)
    : null;

  if (!channelId || !parentTs) {
    return res.status(400).json({ error: "channelId and parentTs are required" });
  }
  if (!["webform", "lead", "legalassistant"].includes(lane)) {
    return res.status(400).json({ error: `Unsupported lane: ${lane}` });
  }

  try {
    const { rows } = await snapshotPhoneStaffAvailability(firm);
    const started = startCallbackEscalation(firm, {
      lane,
      phone,
      channelId,
      parentTs,
      snapshot: rows,
      intervalSeconds: lane === "webform"
        ? (Number.isFinite(intervalSeconds) && intervalSeconds >= 10
          ? intervalSeconds
          : WEBFORM_ESCALATION_INTERVAL_SECONDS)
        : intervalSeconds,
    });
    if (!started) {
      return res.status(409).json({
        ok: false,
        started: false,
        reason: "not_started",
        detail: "Escalation disabled, outside business hours, or Slack not configured",
      });
    }
    res.json({
      ok: true,
      started: true,
      lane,
      channelId,
      parentTs,
      phone,
      intervalSeconds: lane === "webform"
        ? (Number.isFinite(intervalSeconds) && intervalSeconds >= 10
          ? intervalSeconds
          : WEBFORM_ESCALATION_INTERVAL_SECONDS)
        : (firm.callbackEscalation?.intervalSeconds || 50),
      availableCount: rows.filter((r) => r.state === "available" || r.state === "inactive").length,
    });
  } catch (err) {
    console.error(`[${firm.id}][callback-esc] start API error:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// Live phone-staff readiness (admin only) — confirms list + token after deploy.
app.get("/admin/api/firms/:id/phone-staff-status", requireAuth, (req, res) => {
  const firm = firms.get(req.params.id);
  if (!firm) return res.status(404).json({ error: `Firm "${req.params.id}" not found` });
  res.json(phoneStaffStatusSummary(firm));
});

// Multi-tenant routes — firmId in URL path
function withFirm(handler) {
  return async (req, res) => {
    const firmId = req.params.firmId;
    const firm = getFirm(firmId);
    if (!firm) {
      console.warn(`[router] Unknown firmId: ${firmId}`);
      return res.status(404).json({ error: `Unknown firm: ${firmId}` });
    }
    return handler(firm, req, res);
  };
}

app.post("/webhooks/quo/:firmId/messages", withFirm(handleMessages));
// Inbound email (SendGrid/Mailgun/Postmark/CloudMailin inbound-parse → here).
// Accepts form-encoded posts too, which most parse providers send.
app.post("/webhooks/email/:firmId", express.urlencoded({ extended: true, limit: "10mb" }), withFirm(handleInboundEmail));
app.post("/webhooks/quo/:firmId/calls", withFirm(handleCalls));
app.post("/webhooks/quo/:firmId/call-summary", withFirm(handleCallSummary));

// Legacy routes — route to default firm so existing Quo webhook URLs keep working
function withDefaultFirm(handler) {
  return async (req, res) => {
    const firm = getFirm(DEFAULT_FIRM_ID);
    if (!firm) {
      console.warn(`[router] DEFAULT_FIRM_ID "${DEFAULT_FIRM_ID}" not registered`);
      return res.status(404).json({ error: `Default firm not configured` });
    }
    return handler(firm, req, res);
  };
}

app.post("/webhooks/quo/messages", withDefaultFirm(handleMessages));
app.post("/webhooks/quo/calls", withDefaultFirm(handleCalls));
app.post("/webhooks/quo/call-summary", withDefaultFirm(handleCallSummary));

// === Admin UI (Google OAuth) ===

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
const ADMIN_ALLOWED_DOMAINS = (process.env.ADMIN_ALLOWED_DOMAINS || "ramosjames.com")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// SESSION_SECRET signs the session cookie. If unset, we generate a random one at
// startup and warn — sessions won't survive a process restart in that case.
const SESSION_SECRET = process.env.SESSION_SECRET || (() => {
  const gen = crypto.randomBytes(32).toString("base64url");
  console.warn("[auth] SESSION_SECRET not set — generated an ephemeral one; sessions will not survive restart");
  return gen;
})();

const SESSION_COOKIE = "quo_admin_session";
const OAUTH_STATE_COOKIE = "quo_admin_oauth_state";
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours
const FIRM_ID_PATTERN = /^[a-z0-9-]+$/;

const oauthConfigured = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);

function parseCookies(header) {
  const out = {};
  (header || "").split(";").forEach((c) => {
    const eq = c.indexOf("=");
    if (eq === -1) return;
    const k = c.slice(0, eq).trim();
    if (k) out[k] = decodeURIComponent(c.slice(eq + 1).trim());
  });
  return out;
}

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifySession(cookie) {
  if (!cookie || typeof cookie !== "string") return null;
  const dot = cookie.indexOf(".");
  if (dot === -1) return null;
  const body = cookie.slice(0, dot);
  const sig = cookie.slice(dot + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function getSession(req) {
  const cookies = parseCookies(req.get("cookie"));
  return verifySession(cookies[SESSION_COOKIE]);
}

function computeRedirectUri(req) {
  const base = PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
  return `${base}/admin/auth/callback`;
}

function requireAuth(req, res, next) {
  if (!oauthConfigured) {
    return res.status(503).json({ error: "OAuth not configured on the server" });
  }
  const session = getSession(req);
  if (!session) {
    return res.status(401).json({ error: "Not authenticated" });
  }
  req.session = session;
  next();
}

function isAllowedEmail(email) {
  if (!email) return false;
  const domain = String(email).toLowerCase().split("@")[1] || "";
  return ADMIN_ALLOWED_DOMAINS.includes(domain);
}

// --- OAuth routes ---

app.get("/admin/auth/login", (req, res) => {
  if (!oauthConfigured) {
    return res
      .status(503)
      .send("OAuth not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server.");
  }
  const state = crypto.randomBytes(16).toString("hex");
  res.cookie(OAUTH_STATE_COOKIE, state, {
    maxAge: 5 * 60 * 1000,
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure,
  });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", computeRedirectUri(req));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("prompt", "select_account");
  // Optional UX hint — Google may still show account picker
  if (ADMIN_ALLOWED_DOMAINS.length === 1) {
    url.searchParams.set("hd", ADMIN_ALLOWED_DOMAINS[0]);
  }
  res.redirect(url.toString());
});

app.get("/admin/auth/callback", async (req, res) => {
  const { code, state, error } = req.query;
  if (error) {
    return res.status(400).send(`OAuth error: ${String(error).replace(/[<>]/g, "")}`);
  }
  if (!code) return res.status(400).send("Missing authorization code");
  const cookies = parseCookies(req.get("cookie"));
  const expectedState = cookies[OAUTH_STATE_COOKIE];
  if (!state || state !== expectedState) {
    return res.status(400).send("Invalid state — please try logging in again.");
  }
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: computeRedirectUri(req),
        grant_type: "authorization_code",
      }),
    });
    const tokenJson = await tokenRes.json();
    if (!tokenRes.ok) {
      console.error("[auth] Token exchange failed:", tokenJson);
      return res.status(500).send(`Token exchange failed: ${tokenJson.error_description || tokenJson.error || "unknown"}`);
    }
    if (!tokenJson.id_token) {
      console.error("[auth] No id_token in response:", tokenJson);
      return res.status(500).send("No id_token returned by Google");
    }

    // Verify id_token via Google's tokeninfo endpoint
    const infoRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenJson.id_token)}`,
    );
    const info = await infoRes.json();
    if (!infoRes.ok) {
      console.error("[auth] tokeninfo failed:", info);
      return res.status(401).send("ID token verification failed");
    }
    if (info.aud !== GOOGLE_CLIENT_ID) {
      console.error("[auth] aud mismatch:", info.aud, "vs", GOOGLE_CLIENT_ID);
      return res.status(401).send("ID token audience mismatch");
    }
    const emailVerified = info.email_verified === true || info.email_verified === "true";
    if (!emailVerified) {
      return res.status(403).send("Email not verified by Google");
    }
    const email = String(info.email || "").toLowerCase();
    if (!isAllowedEmail(email)) {
      console.warn(`[auth] Denied ${email} — domain not in allow list`);
      const domains = ADMIN_ALLOWED_DOMAINS.join(", ");
      return res
        .status(403)
        .send(`Access denied for ${email}. Only accounts from: ${domains}`);
    }

    const exp = Date.now() + SESSION_MAX_AGE_MS;
    res.cookie(SESSION_COOKIE, signSession({ email, exp }), {
      maxAge: SESSION_MAX_AGE_MS,
      httpOnly: true,
      sameSite: "lax",
      secure: req.secure,
    });
    res.clearCookie(OAUTH_STATE_COOKIE);
    console.log(`[auth] Logged in ${email}`);
    res.redirect("/admin");
  } catch (err) {
    console.error("[auth] Callback error:", err.message);
    res.status(500).send("Login error");
  }
});

app.post("/admin/auth/logout", (req, res) => {
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

// --- Admin API + page ---

app.get("/admin", (req, res) => {
  // Always serve the HTML so the client can render an "OAuth not configured" message
  // or a "Log in with Google" button if unauthenticated. The API endpoints below still
  // require a valid session.
  res.sendFile(path.join(__dirname, "admin.html"));
});

app.get("/admin/api/session", (req, res) => {
  if (!oauthConfigured) {
    return res.status(503).json({
      error: "OAuth not configured",
      allowedDomains: ADMIN_ALLOWED_DOMAINS,
    });
  }
  const session = getSession(req);
  if (!session) {
    return res.status(401).json({
      error: "Not authenticated",
      allowedDomains: ADMIN_ALLOWED_DOMAINS,
    });
  }
  res.json({ email: session.email, allowedDomains: ADMIN_ALLOWED_DOMAINS });
});

app.get("/admin/api/firms", requireAuth, (_req, res) => {
  const list = Array.from(firms.values()).map((f) => ({
    id: f.id,
    name: f.name,
    practiceArea: f.practiceArea,
    phoneLines: f.phoneLines,
    leadThreadTagUsers: f.leadThreadTagUsers,
    phoneStaff: f.phoneStaff || [],
    phoneStaffText: formatPhoneStaffText(f.phoneStaff || []),
    callbackBotId: f.callbackBotId || "",
    callbackBotResolved: !!resolveCallbackBotMention(f),
    callbackEscalation: f.callbackEscalation || normalizeCallbackEscalation({}),
    restrictToPhoneLines: !!f.restrictToPhoneLines,
    caseStatusConfig: {
      query: f.caseStatusConfig?.query || "",
      closedValues: f.caseStatusConfig?.closedValues || ["archived"],
      closedGraceDays: f.caseStatusConfig?.closedGraceDays ?? 21,
    },
    caseStatusCount: f.caseStatusCache ? f.caseStatusCache.size : 0,
    intakeConfig: {
      enabled: !!f.intakeConfig?.enabled,
      table: f.intakeConfig?.table || "public.intakes",
      interactionsTable: f.intakeConfig?.interactionsTable || "public.intake_interactions",
      notifyChannelId: f.intakeConfig?.notifyChannelId || "",
      appUrl: f.intakeConfig?.appUrl || "",
      emailNotify: f.intakeConfig?.emailNotify || "all",
      followUpHours: f.intakeConfig?.followUpHours || 72,
    },
    source: f.source || "file",
    isDefault: f.id === DEFAULT_FIRM_ID,
    hasQuoApiKey: !!f.quoApiKey,
    hasSlackBotToken: !!f.slackBotToken,
    hasSlackUserToken: !!f.slackUserToken,
    hasLeadCallsChannel: !!f.slackLeadCallsChannelId,
    hasLegalAssistantChannel: !!f.slackLegalAssistantChannelId,
    // Per-credential source without leaking values: "env" | "stored" | null
    secretSources: secretSources(f.id, f.storedSecrets),
  }));
  res.json(list);
});

// Which credential fields are editable in the UI (metadata only, no values).
app.get("/admin/api/secret-fields", requireAuth, (_req, res) => {
  res.json({
    fields: SECRET_FIELDS.map(({ key, label, secret, revealable }) => ({
      key, label, secret, revealable: !!revealable,
    })),
    encryptionEnabled: !!SECRET_KEY,
    dbConfigured: !!pgPool,
  });
});

// Reveal a stored credential the UI is allowed to unhide (Case DB URL today).
// Other secrets stay write-only — this is opt-in per SECRET_FIELDS.revealable.
app.get("/admin/api/firms/:id/secrets/:key", requireAuth, (req, res) => {
  const firm = firms.get(req.params.id);
  if (!firm) return res.status(404).json({ error: `Firm "${req.params.id}" not found` });
  const field = SECRET_FIELDS.find((f) => f.key === req.params.key);
  if (!field?.revealable) {
    return res.status(403).json({ error: "This credential cannot be revealed" });
  }
  const value = pickSecretValue(firm.id, firm.storedSecrets, field.key);
  if (!value) return res.status(404).json({ error: "Not set" });
  res.json({
    key: field.key,
    value,
    source: secretSources(firm.id, firm.storedSecrets)[field.key],
  });
});

// Validate the editable config fields common to create + update. Returns
// { config } on success or { error } on failure.
function validateFirmBody(body) {
  const { name, practiceArea, phoneLines, leadThreadTagUsers } = body || {};
  if (!name || typeof name !== "string") {
    return { error: "name is required" };
  }
  if (phoneLines && (typeof phoneLines !== "object" || Array.isArray(phoneLines))) {
    return { error: "phoneLines must be an object mapping phone → line name" };
  }
  if (leadThreadTagUsers && !Array.isArray(leadThreadTagUsers)) {
    return { error: "leadThreadTagUsers must be an array of Slack user IDs" };
  }
  let phoneStaff = [];
  if (typeof body?.phoneStaffText === "string") {
    phoneStaff = parsePhoneStaffText(body.phoneStaffText);
  } else if (Array.isArray(body?.phoneStaff)) {
    phoneStaff = normalizePhoneStaff({ phoneStaff: body.phoneStaff });
  } else if (body?.phoneStaffText != null || body?.phoneStaff != null) {
    return { error: "phoneStaff must be an array or phoneStaffText a multiline Name=SLACK_ID[=QUO_ID] list" };
  }
  for (const person of phoneStaff) {
    if (person.scheduleError) return { error: person.scheduleError };
    if (!/^U[A-Z0-9]+$/i.test(person.slackUserId)) {
      return { error: `Invalid Slack user ID for phone staff "${person.name}"` };
    }
  }
  const csc = (body && body.caseStatusConfig) || {};
  if (csc.query && typeof csc.query === "string") {
    const q = csc.query.trim();
    if (q && (!/^select\b/i.test(q) || q.replace(/;+\s*$/, "").includes(";"))) {
      return { error: "caseStatusConfig.query must be a single read-only SELECT" };
    }
  }
  const ic = (body && body.intakeConfig) || {};
  const validTable = (t) => /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(t);
  if (ic.table && typeof ic.table === "string" && ic.table.trim() && !validTable(ic.table.trim())) {
    return { error: "intakeConfig.table must be a valid table name like public.intakes" };
  }
  if (ic.interactionsTable && typeof ic.interactionsTable === "string" && ic.interactionsTable.trim()
      && !validTable(ic.interactionsTable.trim())) {
    return { error: "intakeConfig.interactionsTable must be a valid table name" };
  }
  return {
    config: {
      name: String(name).trim(),
      practiceArea: String(practiceArea || "personal injury").trim(),
      phoneLines: phoneLines || {},
      leadThreadTagUsers: leadThreadTagUsers || [],
      phoneStaff,
      callbackBotId: typeof body?.callbackBotId === "string" ? body.callbackBotId.trim() : "",
      callbackEscalation: normalizeCallbackEscalation(body?.callbackEscalation || {
        enabled: body?.callbackEscalationEnabled,
        managersText: body?.callbackManagers,
        intervalSeconds: body?.callbackEscalationInterval,
      }),
      restrictToPhoneLines: body && Object.prototype.hasOwnProperty.call(body, "restrictToPhoneLines")
        ? !!body.restrictToPhoneLines
        : true,
      caseStatusConfig: {
        query: typeof csc.query === "string" ? csc.query.trim() : "",
        closedValues: Array.isArray(csc.closedValues) ? csc.closedValues : undefined,
        closedGraceDays: csc.closedGraceDays,
      },
      intakeConfig: {
        enabled: !!ic.enabled,
        table: typeof ic.table === "string" ? ic.table.trim() : "",
        interactionsTable: typeof ic.interactionsTable === "string" ? ic.interactionsTable.trim() : "",
        notifyChannelId: typeof ic.notifyChannelId === "string" ? ic.notifyChannelId.trim() : "",
        appUrl: typeof ic.appUrl === "string" ? ic.appUrl.trim() : "",
        emailNotify: ic.emailNotify,
        followUpHours: ic.followUpHours,
      },
    },
  };
}

// Pull the known secret fields out of a request body's `secrets` object,
// keeping only non-empty string values. Unknown keys are ignored.
function extractSecretsFromBody(body) {
  const out = {};
  const provided = (body && body.secrets) || {};
  for (const { key } of SECRET_FIELDS) {
    const v = provided[key];
    if (typeof v === "string" && v.trim()) out[key] = v.trim();
  }
  return out;
}

// Persist a firm to the appropriate store. `source` decides where: db-backed
// firms go to Postgres (with secrets); file-backed firms go to firms.json on
// disk (config ONLY — secrets are never written to the git-tracked file).
// Returns the label used in the response ("postgres" or "disk").
// Persist a firm to Postgres when a database is configured (survives redeploys),
// otherwise to firms.json on disk. This applies to the default firm too, so its
// UI-entered config and secrets persist rather than being lost on redeploy.
// Secrets are NEVER written to the git-tracked firms.json — only to the DB.
async function persistFirm(id, config, storedSecrets) {
  if (pgPool) {
    await saveFirmToDb(id, config, storedSecrets);
    return "postgres";
  }
  saveFirmToDisk(id, config);
  return "disk";
}

app.post("/admin/api/firms", requireAuth, async (req, res) => {
  const { id } = req.body || {};
  if (!id || !FIRM_ID_PATTERN.test(id)) {
    return res.status(400).json({ error: "id must be lowercase alphanumeric with hyphens" });
  }
  if (firms.has(id)) {
    return res.status(409).json({ error: `Firm "${id}" already exists` });
  }
  const { config, error } = validateFirmBody(req.body);
  if (error) return res.status(400).json({ error });

  const storedSecrets = extractSecretsFromBody(req.body);

  // New firms go to Postgres when configured, else firms.json on disk.
  let persistedTo;
  try {
    persistedTo = await persistFirm(id, config, storedSecrets);
  } catch (err) {
    console.error(`[admin] Failed to persist firm "${id}":`, err.message);
    return res.status(500).json({ error: `Failed to persist firm: ${err.message}` });
  }

  // Register in-memory so it's live immediately
  const firm = makeFirm(id, config, storedSecrets);
  firm.source = persistedTo === "postgres" ? "db" : "file";
  firms.set(id, firm);
  const secretsNote = !pgPool && Object.keys(storedSecrets).length
    ? " (secrets held in memory only — no DATABASE_URL, they won't survive restart)"
    : "";
  console.log(`[admin] Registered new firm "${id}" (${config.name}), persisted to ${persistedTo}${secretsNote}`);

  loadFirmCaches(firm).catch((err) =>
    console.error(`[${id}][startup] Cache load error:`, err.message)
  );

  res.json({ ok: true, firmId: id, config, persistedTo, secretsPersisted: pgPool ? true : false });
});

app.put("/admin/api/firms/:id", requireAuth, async (req, res) => {
  const id = req.params.id;
  const firm = firms.get(id);
  if (!firm) {
    return res.status(404).json({ error: `Firm "${id}" not found` });
  }
  const { config, error } = validateFirmBody(req.body);
  if (error) return res.status(400).json({ error });

  // Merge provided secrets over the firm's existing stored secrets. Blank fields
  // are left untouched (extractSecretsFromBody drops them), so the UI can leave a
  // credential's box empty to keep the current value.
  const provided = extractSecretsFromBody(req.body);
  const mergedSecrets = { ...(firm.storedSecrets || {}), ...provided };
  // Explicit clears: a field listed in body.clearSecrets removes the stored value.
  const clears = Array.isArray(req.body?.clearSecrets) ? req.body.clearSecrets : [];
  for (const key of clears) delete mergedSecrets[key];

  let persistedTo;
  try {
    persistedTo = await persistFirm(id, config, mergedSecrets);
  } catch (err) {
    console.error(`[admin] Failed to persist edit for firm "${id}":`, err.message);
    return res.status(500).json({ error: `Failed to persist firm: ${err.message}` });
  }

  // Update the editable fields in place so caches and pending timers are preserved.
  firm.name = config.name;
  firm.practiceArea = config.practiceArea;
  firm.phoneLines = config.phoneLines;
  firm.leadThreadTagUsers = config.leadThreadTagUsers;
  firm.phoneStaff = normalizePhoneStaff(config);
  firm.callbackBotId = config.callbackBotId || "";
  firm.callbackEscalation = normalizeCallbackEscalation(config.callbackEscalation || {});
  firm.restrictToPhoneLines = config.restrictToPhoneLines;
  firm.caseStatusConfig = normalizeCaseStatusConfig(config);
  firm.intakeConfig = normalizeIntakeConfig(config);
  firm.storedSecrets = mergedSecrets;
  firm.source = persistedTo === "postgres" ? "db" : "file";
  applyFirmSecrets(firm); // recompute quoApiKey/slackBotToken/webhooks/channels
  console.log(`[admin] Updated firm "${id}" (${config.name}), persisted to ${persistedTo}`);

  // Re-sync case statuses in the background (connection string or query may have changed).
  loadCaseStatuses(firm).catch((err) =>
    console.error(`[${id}][case-status] Resync error:`, err.message)
  );

  res.json({ ok: true, firmId: id, config, persistedTo });
});

app.delete("/admin/api/firms/:id", requireAuth, async (req, res) => {
  const id = req.params.id;
  if (id === DEFAULT_FIRM_ID) {
    return res.status(403).json({
      error: `Cannot delete the default firm "${id}". Edit firms.json in the repo to change it.`,
    });
  }
  const firm = firms.get(id);
  if (!firm) {
    return res.status(404).json({ error: `Firm "${id}" not found` });
  }

  let removedFrom;
  try {
    if (firm.source === "db" && pgPool) {
      await deleteFirmFromDb(id);
      removedFrom = "postgres";
    } else {
      deleteFirmFromDisk(id);
      removedFrom = "disk";
    }
  } catch (err) {
    console.error(`[admin] Failed to delete firm "${id}":`, err.message);
    return res.status(500).json({ error: `Failed to delete firm: ${err.message}` });
  }

  teardownFirm(firm);
  firms.delete(id);
  console.log(`[admin] Deleted firm "${id}" (removed from ${removedFrom})`);

  res.json({ ok: true, firmId: id, removedFrom });
});

// === Startup ===

// Load caches for each firm in the background
async function loadFirmCaches(firm) {
  await Promise.all([loadSlackChannels(firm), loadSlackUsers(firm)]);
  await ensureHubChannelsJoined(firm);
  await loadQuoContacts(firm);
  await loadQuoUsers(firm);
  await loadCaseStatuses(firm);
  await loadFollowUpWindows(firm);
  const ps = phoneStaffStatusSummary(firm);
  console.log(
    `[${firm.id}][startup] Caches loaded | phoneStaff=${ps.count} slackUserToken=${ps.hasUserToken ? "yes" : "NO"} ` +
      (ps.count
        ? `mapped=[${ps.staff.map((s) => `${s.name}:${s.quoUserId || "?"}`).join(", ")}]`
        : "(add Phone Staff in admin to enable On a call + availability tags)"),
  );
}

(async () => {
  // 1. Register firms.json/env firms first so webhooks for every committed
  // firm (ramosjames, trucking-chicas, …) work even if Postgres is down.
  registerFirms();

  console.log(
    LLM_PROVIDER === "openai" ? `[llm] Using OpenAI (${OPENAI_MODEL})`
    : LLM_PROVIDER === "anthropic" ? `[llm] Using Anthropic (${ANTHROPIC_MODEL}) — set OPENAI_API_KEY to switch to OpenAI`
    : `[llm] No OPENAI_API_KEY or ANTHROPIC_API_KEY set — lead classification, call-back detection, intake extraction and translation fallback are disabled`,
  );

  app.listen(PORT, () => {
    console.log(`Quo Slack Router listening on port ${PORT}`);
  });

  for (const firm of firms.values()) {
    loadFirmCaches(firm).catch((err) =>
      console.error(`[${firm.id}][startup] Cache load error:`, err.message)
    );
  }

  // 2. Overlay admin-UI firms/secrets from Postgres. Retry if the private
  // host isn't reachable yet — trucking-chicas Slack tokens live there.
  await initFirmStore();
  if (pgPool) {
    await loadFirmsFromDb();
    for (const firm of firms.values()) {
      if (firm.source === "db") {
        loadFirmCaches(firm).catch((err) =>
          console.error(`[${firm.id}][startup] Cache load error:`, err.message)
        );
      }
    }
  } else {
    scheduleFirmStoreRetry();
  }
  console.log(`[startup] All firms initialized`);
})();

// Periodic refresh
setInterval(() => {
  for (const firm of firms.values()) loadQuoContacts(firm);
}, CONTACTS_REFRESH_INTERVAL);

setInterval(() => {
  for (const firm of firms.values()) loadQuoUsers(firm);
}, QUO_USERS_REFRESH_INTERVAL);

setInterval(() => {
  for (const firm of firms.values()) loadSlackChannels(firm);
}, SLACK_CHANNELS_REFRESH_INTERVAL);

setInterval(() => {
  for (const firm of firms.values()) loadSlackUsers(firm);
}, SLACK_USERS_REFRESH_INTERVAL);

setInterval(() => {
  for (const firm of firms.values()) loadCaseStatuses(firm);
}, CASE_STATUS_REFRESH_INTERVAL);

let readingLeadChannel = false;
setInterval(() => {
  if (readingLeadChannel) return;
  readingLeadChannel = true;
  Promise.all([...firms.values()].map((firm) => absorbLeadChannel(firm, {
    connectCaseDb,
    llmExtract,
    llmConfigured,
    fetchHistory: fetchLeadChannelHistory,
    messageText: getFullMessageText,
    leadPhoneE164,
  }))).catch((error) => {
    console.error("[lead-channel] Error:", error.message);
  }).finally(() => {
    readingLeadChannel = false;
  });
}, 2 * 60 * 1000);
