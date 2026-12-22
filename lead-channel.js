// Reads #lead-calls the way a person would and saves each new post on the lead.
// The first run only marks the posts already in the channel as seen, so old
// history is not replayed into the lead list.

import { loadStaffDirectory, matchStaff } from "./staff-directory.js";

/** Signed, promoted, or already a case file. A later client call stays off that intake lead. */
export function clientFileLead(lead) {
  if (!lead) return false;
  if (lead.signed_case || lead.case_id) return true;
  if (lead.caller_class === "existing_client") return true;
  return ["Signed", "Promoted"].includes(lead.lead_status);
}

/** Any signed, promoted, or case-file lead on this phone, including clients older than 30 days. */
export async function phoneIsClientFile(client, phoneE164) {
  if (!phoneE164) return false;
  const found = await client.query(
    `select id from public.leads
     where phone_e164 = $1
       and (
         signed_case = true
         or case_id is not null
         or lead_status in ('Signed', 'Promoted')
         or caller_class = 'existing_client'
       )
     limit 1`,
    [phoneE164],
  );
  return Boolean(found.rows[0]);
}

/** A phone that signed in the last 30 days is the same client, not a new lead. */
export async function phoneSignedRecently(client, phoneE164) {
  if (!phoneE164) return false;
  const digits = String(phoneE164).replace(/\D/g, "");
  const tail = digits.length >= 10 ? digits.slice(-10) : digits;
  const signedLead = await client.query(
    `select id from public.leads
     where phone_e164 = $1
       and (signed_case = true or lead_status in ('Signed', 'Promoted'))
       and coalesce(date_signed, signed_at::date, lead_date, created_at::date) >= (current_date - interval '30 days')
     limit 1`,
    [phoneE164],
  );
  if (signedLead.rows[0]) return true;
  // Thank-you SMS alone is not enough if it just went out — that is the same
  // intake session (contract signed on this call). Only treat older thank-yous
  // as proof the phone already signed so we should not open another New lead.
  const signedText = await client.query(
    `select id from public.intake_interactions
     where phone_e164 = $1
       and occurred_at >= now() - interval '30 days'
       and occurred_at < now() - interval '6 hours'
       and (
         content ilike '%received your signed documents%'
         or content ilike '%recibió sus documentos firmados%'
         or content ilike '%recibio sus documentos firmados%'
       )
     limit 1`,
    [phoneE164],
  );
  if (signedText.rows[0]) return true;
  // Original signed lead may already be gone. A Docket case on this phone still means
  // they are a client, not a new intake lead.
  if (!tail) return false;
  const signedCase = await client.query(
    `select id from public.cases
     where right(regexp_replace(coalesce(client_phone, ''), '\\D', '', 'g'), 10) = $1
       and to_timestamp(created_at / 1000.0) >= now() - interval '30 days'
     limit 1`,
    [tail],
  );
  return Boolean(signedCase.rows[0]);
}

const SEQUENCES = new Set(["want_to_sign", "needs_info", "referral", "stop"]);

export function nextSequence({ text, isQualified, existing }) {
  if (/\breferral\b|\breferal\b/i.test(text || "")) return "referral";
  if (isQualified) return "want_to_sign";
  if (existing === "want_to_sign" || existing === "referral" || existing === "stop") return existing;
  return "needs_info";
}

function boundedPhone(text, toE164) {
  const matches = String(text || "").match(/(?:^|[^\d])(?:\+?1[\s.-]*)?(?:\(?\d{3}\)?[\s.-]*)\d{3}[\s.-]*\d{4}(?!\d)/g) || [];
  for (const raw of matches) {
    const e164 = toE164(raw);
    if (e164) return e164;
  }
  return null;
}

function labeledLine(text, label) {
  return text.match(new RegExp(`(?:^|\\n)\\s*>?\\s*\\*?\\s*${label}\\s*:\\s*\\*?([^\\n]+)`, "i"))?.[1] ?? "";
}

function stackedLine(text, label) {
  const match = String(text || "").match(new RegExp(`(?:^|\\n)\\s*${label}\\s*\\n+\\s*([^\\n]+)`, "i"));
  return match?.[1]?.replace(/<[^|>]*\|([^>]+)>/g, "$1").trim() ?? "";
}

/** Phone typed on a form card, including a stacked "Phone" line with no colon. */
export function submittedPhone(text) {
  const clean = String(text || "")
    .replace(/<https?:\/\/[^>|]+(?:\|[^>]+)?>/gi, " ")
    .replace(/https?:\/\/\S+/gi, " ");
  return (stackedLine(clean, "Phone") || labeledLine(clean, "Phone")).replace(/\s+/g, " ").trim();
}

export function isFormLeadCard(text) {
  return /website lead to contact|meta form lead|new case is submitted/i.test(String(text || ""));
}

/** The caller's number. CallRail links and the destination line are not a phone. */
export function firstPhone(text, toE164) {
  const clean = String(text || "")
    .replace(/<https?:\/\/[^>|]+(?:\|[^>]+)?>/gi, " ")
    .replace(/https?:\/\/\S+/gi, " ");
  const submitted = submittedPhone(clean);
  const fromField = submitted ? toE164(submitted) : null;
  if (fromField) return fromField;
  const labeled = boundedPhone(`${labeledLine(clean, "Phone")}\n${labeledLine(clean, "From")}`, toE164);
  if (labeled) return labeled;
  const withoutDestination = clean.replace(/(?:^|\n)\s*>?\s*\*?\s*To\s*:[^\n]*/gi, "\n");
  return boundedPhone(withoutDestination, toE164);
}

function firstEmail(text) {
  return String(text || "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? null;
}

/** Meta/TikTok/webchat Language field, Spanish form copy, or Call Ad tracker EN/ES. */
function preferredLanguageFromText(text) {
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

function labeledValue(text, labels) {
  const pattern = new RegExp(
    `(?:^|\\n)\\s*(?:[•\\-*]\\s*)*\\*?\\s*(?:${labels.join("|")})\\s*:?\\s*\\*?\\s*:?\\s*([^\\n]+)`,
    "i",
  );
  const raw = String(text || "").match(pattern)?.[1]
    ?.replace(/<[^|>]*\|([^>]+)>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim() ?? "";
  if (!raw || /^(other|n\/a|na|none|unknown|yes|no|-|null|undefined)$/i.test(raw)) return null;
  return raw;
}

function headingName(text) {
  return String(text || "").match(
    /(?:^|\n)\*((?!New lead|Contract path|More details|Details)[A-Z][A-Za-z.'’\-]+(?:\s+[A-Z][A-Za-z.'’\-]+){1,3})\*\s*(?=\n|$)/,
  )?.[1] ?? null;
}

function prettySource(raw) {
  return String(raw || "")
    .split("/")
    .map((part) => {
      const token = part.trim();
      if (/^cpc$/i.test(token)) return "cpc";
      if (/^(gmb|cpm|seo)$/i.test(token)) return token.toUpperCase();
      return token.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
    })
    .join(" / ");
}

// Intake Engine posts the name in bold and again as "*Full name:*", the accident
// on the question line, and the ad source as "Source: google / cpc".
export function formFacts(text) {
  const sourceRaw = String(text || "").match(/(?:^|\n)Source:\s*([^·\n]+)/i)?.[1]?.trim() ?? "";
  return {
    name: labeledValue(text, ["full name", "client name", "name"]) || headingName(text),
    accident: labeledValue(text, ["what type of accident[^:\\n]*", "type of accident", "case type", "tipo de accidente"]),
    source: sourceRaw && !/^(other|n\/a|na|none|unknown|-|null)$/i.test(sourceRaw) ? prettySource(sourceRaw) : null,
  };
}

function appendDetail(current, addition) {
  const next = String(addition || "").trim();
  if (!next) return current || null;
  const prior = String(current || "");
  if (prior.includes(next)) return prior || null;
  const combined = prior ? `${prior}\n\n${next}` : next;
  return combined.slice(-15000);
}

async function decideSequence(firm, detail, deps) {
  const ruled = nextSequence({ text: detail, isQualified: false, existing: null });
  if (ruled === "referral") return "referral";
  if (!deps.llmConfigured() || !detail) return "want_to_sign";
  const score = await deps.llmExtract({
    label: `${firm.id}][lead-sequence`,
    name: "lead_sequence",
    description: "Which follow-up sequence this lead is on",
    maxTokens: 180,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sequence: { type: "string", enum: ["want_to_sign", "needs_info", "referral", "stop"] },
        reason: { type: "string" },
      },
      required: ["sequence", "reason"],
    },
    system: `You set the follow-up sequence for one lead at a Texas personal injury firm.
The case detail is the Slack posts and call summaries gathered so far.
want_to_sign: a form fill, a missed call, or a first conversation we still want to pursue. Texts apply.
needs_info: we already spoke and they are not ready to decide. Calls only.
referral: the post is marked Referral or Referal.
stop: they signed, the matter is lost, or this is not a new lead.
Use only the text you are given.`,
    user: detail.slice(0, 8000),
  });
  return SEQUENCES.has(score?.sequence) ? score.sequence : "want_to_sign";
}

function kindFor(sequence, existingKind) {
  if (sequence === "needs_info") return "needs_info";
  if (sequence === "want_to_sign") return "pursue";
  return existingKind || "pursue";
}

async function saveFormIntake(client, leadId, name, accident, phone, email) {
  if (!name && !accident) return;
  const callId = `form:${leadId}`;
  await client.query(
    `update public.leads
     set intake_call_id = coalesce(intake_call_id, $2)
     where id = $1`,
    [leadId, callId],
  );
  await client.query(
    `insert into public.intakes (call_id, name, phone, email, accident_description)
     values ($1, $2, $3, $4, $5)
     on conflict (call_id) do update set
       name = coalesce(public.intakes.name, excluded.name),
       phone = coalesce(public.intakes.phone, excluded.phone),
       email = coalesce(public.intakes.email, excluded.email),
       accident_description = coalesce(public.intakes.accident_description, excluded.accident_description)`,
    [callId, name, phone, email, accident],
  );
}

async function remember(client, channelId, ts, leadId) {
  await client.query(
    `insert into public.lead_channel_posts (channel_id, message_ts, lead_id)
     values ($1, $2, $3)
     on conflict (channel_id, message_ts) do nothing`,
    [channelId, ts, leadId],
  );
}

export async function absorbLeadChannel(firm, deps) {
  if (!firm.caseDbUrl || !firm.slackBotToken || !firm.slackLeadCallsChannelId) return;
  const channelId = firm.slackLeadCallsChannelId;
  const messages = await deps.fetchHistory(firm);
  const posts = messages
    .filter((message) => message?.ts && (!message.thread_ts || message.thread_ts === message.ts))
    .filter((message) => !message.subtype || message.subtype === "bot_message")
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  if (!posts.length) return;

  let client;
  try {
    client = await deps.connectCaseDb(firm);
    const seen = await client.query(
      `select message_ts from public.lead_channel_posts where channel_id = $1`,
      [channelId],
    );
    if (seen.rows.length === 0) {
      await client.query("begin");
      try {
        for (const message of posts) await remember(client, channelId, message.ts, null);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
      console.log(`[${firm.id}][lead-channel] Marked ${posts.length} existing posts as seen`);
      return;
    }
    const known = new Set(seen.rows.map((row) => row.message_ts));
    const fresh = posts.filter((message) => !known.has(message.ts)).slice(0, 20);
    if (!fresh.length) return;
    const staff = await loadStaffDirectory(firm).catch(() => []);

    if (!firm.slackBotUserId) {
      const auth = await fetch("https://slack.com/api/auth.test", {
        headers: { Authorization: `Bearer ${firm.slackBotToken}` },
      }).then((response) => response.json()).catch(() => null);
      if (auth?.ok) {
        firm.slackBotUserId = auth.user_id || null;
        firm.slackBotId = auth.bot_id || null;
      }
    }

    for (const message of fresh) {
      if (message.user && message.user === firm.slackBotUserId) {
        await remember(client, channelId, message.ts, null);
        continue;
      }
      if (message.bot_id && message.bot_id === firm.slackBotId) {
        await remember(client, channelId, message.ts, null);
        continue;
      }
      const text = String(deps.messageText(message) || "").trim();
      if (!text) {
        await remember(client, channelId, message.ts, null);
        continue;
      }
      const phoneE164 = firstPhone(text, deps.leadPhoneE164);
      const rawPhone = submittedPhone(text);
      const rawDigits = rawPhone.replace(/\D/g, "");
      // A form can arrive with a mistyped number. Keep the lead so the queue can correct it.
      const keptPhone = phoneE164 || (isFormLeadCard(text) && rawDigits.length >= 7 ? rawPhone : "");
      const callNotice = /callrail\.com|\bnew call\b/i.test(text);
      const found = await client.query(
        `select id, kind, case_detail, sequence, signed_case, case_id, lead_status, caller_class
         from public.leads
         where (slack_channel_id = $1 and slack_message_ts = $2)
            or ($3::text is not null and phone_e164 = $3
                and lead_status not in ('Lost', 'Referred'))
         order by case when slack_message_ts = $2 then 0 else 1 end,
                  case when signed_case or case_id is not null or lead_status in ('Signed', 'Promoted') then 0 else 1 end,
                  created_at desc
         limit 1`,
        [channelId, message.ts, phoneE164],
      );
      let existing = found.rows[0];
      // A CallRail call notice for a signed or promoted client is not a new intake.
      // Leave the original lead alone. A newer open lead still owns the notice.
      if (callNotice && phoneE164 && existing && clientFileLead(existing)) {
        const open = await client.query(
          `select id, kind, case_detail, sequence, signed_case, case_id, lead_status, caller_class
           from public.leads
           where phone_e164 = $1
             and coalesce(signed_case, false) = false
             and case_id is null
             and lead_status not in ('Lost', 'Referred', 'Promoted', 'Signed')
             and coalesce(caller_class, '') <> 'existing_client'
           order by created_at desc
           limit 1`,
          [phoneE164],
        );
        if (open.rows[0]) existing = open.rows[0];
        else {
          await remember(client, channelId, message.ts, null);
          console.log(`[${firm.id}][lead-channel] Left the client lead alone for ${phoneE164}`);
          continue;
        }
      }
      const closed = existing && (
        existing.signed_case
        || existing.case_id
        || ["Lost", "Referred", "Promoted", "Signed"].includes(existing.lead_status)
        || existing.sequence === "stop"
      );
      const caseDetail = appendDetail(existing?.case_detail, text);
      let sequence = existing?.sequence || null;
      if (!closed) {
        try {
          sequence = await decideSequence(firm, caseDetail, deps);
        } catch (error) {
          console.error(`[${firm.id}][lead-channel] Sequence decision failed:`, error.message);
          sequence = sequence || "want_to_sign";
        }
      }
      const kind = kindFor(sequence, existing?.kind);
      const facts = formFacts(text);
      const clientName = facts.name && !matchStaff(facts.name, staff) ? facts.name : null;

      const preferredLanguage = preferredLanguageFromText(text);
      if (existing) {
        await client.query(
          `update public.leads set
             case_detail = $2,
             sequence = case when $3::boolean then sequence else $4 end,
             kind = case when $3::boolean then kind else $5 end,
             email = coalesce(email, $6),
             phone = coalesce(phone, $7),
             phone_e164 = coalesce(phone_e164, $14),
             slack_channel_id = coalesce(slack_channel_id, $8),
             slack_message_ts = coalesce(slack_message_ts, $9),
             lead_name = coalesce(nullif(nullif(btrim(lead_name), ''), 'null'), $10),
             case_type = coalesce(nullif(nullif(btrim(case_type), ''), 'null'), $11),
             lead_source = coalesce(nullif(btrim(lead_source), ''), $12),
             preferred_language = coalesce(preferred_language, $13)
           where id = $1`,
          [
            existing.id, caseDetail, Boolean(closed), sequence, kind,
            firstEmail(text), keptPhone || null, channelId, message.ts,
            clientName, facts.accident, facts.source, preferredLanguage, phoneE164,
          ],
        );
        await saveFormIntake(client, existing.id, clientName, facts.accident, keptPhone || phoneE164, firstEmail(text));
        await remember(client, channelId, message.ts, existing.id);
        console.log(`[${firm.id}][lead-channel] Updated lead ${existing.id} sequence=${sequence || "unchanged"}`);
        continue;
      }

      if (!keptPhone) {
        await remember(client, channelId, message.ts, null);
        continue;
      }
      if (callNotice && phoneE164 && await phoneIsClientFile(client, phoneE164)) {
        await remember(client, channelId, message.ts, null);
        console.log(`[${firm.id}][lead-channel] Skipped a new lead for ${phoneE164}; that phone is an existing client`);
        continue;
      }
      if (phoneE164 && await phoneSignedRecently(client, phoneE164)) {
        await remember(client, channelId, message.ts, null);
        console.log(`[${firm.id}][lead-channel] Skipped a new lead for ${phoneE164}; that phone signed within 30 days`);
        continue;
      }
      const inserted = await client.query(
        `insert into public.leads (
           lead_date, lead_name, phone, phone_e164, email, case_type, lead_source, source_channel, lead_status, kind, arrival,
           case_detail, sequence, follow_up, slack_channel_id, slack_message_ts, preferred_language, needs_verification
         ) values (
           current_date, $9, $1, $15, $2, $10, $11, $12, 'New', $3, $13,
           $4, $5, $6, $7, $8, $14, $16
         )
         returning id`,
        [
          keptPhone, firstEmail(text), kind, caseDetail, sequence,
          sequence !== "stop" && Boolean(phoneE164), channelId, message.ts, clientName, facts.accident, facts.source,
          callNotice ? "Call" : "Web form", callNotice ? "human_call" : "form", preferredLanguage,
          phoneE164, !phoneE164,
        ],
      );
      const id = inserted.rows[0]?.id || null;
      if (id) await saveFormIntake(client, id, clientName, facts.accident, keptPhone, firstEmail(text));
      await remember(client, channelId, message.ts, id);
      if (id) console.log(`[${firm.id}][lead-channel] Opened lead ${id} sequence=${sequence}`);
    }
  } catch (error) {
    console.error(`[${firm.id}][lead-channel] Could not read the channel:`, error.message);
  } finally {
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
