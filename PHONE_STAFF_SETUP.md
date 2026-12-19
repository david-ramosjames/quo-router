# Phone Staff → Slack Status Setup

This wires Quo call state into Slack so phone staff automatically show **On a call**, and missed/Sona notices tag who was available but did not answer.

## What you get

1. **Slack status auto-update** — when a configured phone-staff member is live on a Quo call, their Slack status becomes `:phone: On a call`. When the call ends, the previous status is restored.
   - **Inbound:** waits for Quo's `answeredBy` (inbox `userId` is the line owner, not the answerer).
   - **Outbound:** marks the dialer from `userId` / `initiatedBy` as soon as the outbound leg rings — Quo often never fills `answeredBy` on outbound.
   - **Conference / add-a-person:** marks every workspace `participants[].actorId` on the call, and before each miss/Sona snapshot re-checks Quo for in-progress calls per phone-staff `actorId` (so a 3rd person joined mid-call is not tagged Available).
2. **Missed / Sona accountability** — missed-call and Sona Slack posts append who was available at that moment (Slack-active and not already on a call), and @-mention those people.
3. **Daily report count** — each event is stored so `quo-lead-review` can report how many times phone staff were available but did not answer in the report window.

Only the people you list under **Phone Staff** are tracked. Attorneys and others are ignored.

---

## Step-by-step Slack setup (admin does this once)

### 1. Confirm the workspace is on a paid Slack plan

Admin profile updates for other users require Pro / Business+ / Enterprise Grid. Free workspaces cannot set other users' status via API.

### 2. Open (or create) the Slack app used by quo-router

1. Go to [api.slack.com/apps](https://api.slack.com/apps) → select the Quo Router app (or create one).
2. You already use this app's **Bot Token** (`xoxb-`) for posting and reading presence.

### 3. Add User Token scopes (for setting status on others)

1. In the app → **OAuth & Permissions**.
2. Under **User Token Scopes**, add:
   - `users.profile:write` — set status text/emoji for other users (admin only)
   - `users.profile:read` — read current status so we can restore it after the call
3. Under **Bot Token Scopes**, confirm you already have (add if missing):
   - `users:read` — required for `users.getPresence` (active vs away)
   - `chat:write` — posting messages (already used)

### 4. Install / reinstall the app as a Workspace Owner or Admin

1. Click **Install to Workspace** (or **Reinstall** after scope changes).
2. Approve as a user who is a **Workspace Owner or Admin**.
3. Copy the **User OAuth Token** (`xoxp-…`) — this is different from the Bot Token.

Role rule: the authorizing admin must outrank (or equal, for some fields) the people whose status will be changed. A Workspace Admin can update Members; updating another Admin usually needs an Owner token.

### 5. Allow API as a profile data source (Slack Admin)

1. Slack Admin → **Settings & permissions** → **Configure profiles** (wording varies by plan).
2. Ensure custom status can be set via **API** / integrations (not locked to SCIM-only).

### 6. Put the user token on the router

Set one of:

```bash
# Preferred (per firm)
FIRM_RAMOSJAMES_SLACK_USER_TOKEN=xoxp-...

# Or legacy default firm
SLACK_USER_TOKEN=xoxp-...
```

Or paste it in the admin UI → firm → Credentials → **Slack User Token**.

Keep the existing **Slack Bot Token** (`xoxb-`). Both are required:
- User token → set/clear "On a call"
- Bot token → presence checks + posting

### 7. Map phone staff (Quo user → Slack user)

For each person whose **main job is answering the phone**:

1. **Slack user ID** — in Slack, click their profile → ⋮ → Copy member ID (`U…`).
2. **Quo user ID** — Quo → Workspace settings → Users, or from the Quo API `GET /v1/users` (`US…` / `U…` style id Quo returns).

In the router admin UI → firm → **Phone Staff**:

```
timezone=America/Chicago
Claudia Chang=U08PUFTF7HA=UScccccccc | Mon-Fri 08:00-17:00 rings after 10s la secondary aliases=Claudia,Valeria Chang
Valeria Flores=U0FFFFFF=USffffffff | Mon-Fri 08:00-17:00 la secondary
Roman=U0EEEEEE=USeeeeeeeee | Mon-Fri 08:00-17:00 rings after 10s intake lines=Leads,RGV,Intake
Andrea Alvarado=U0AAAAAA=USyyyyyyyyy | Mon-Fri 08:00-17:00 rings after 10s intake lines=Leads,RGV,Intake
Ximena Chavez=U0CQPG2PJP2 | Sat-Sun 08:30-18:30; Mon 08:30-15:30
Jackie=U05FM5Y3TA7=USxxxxxxxxx | Mon-Fri 18:00-07:00; Sat-Sun 18:30-08:30 after-hours
```

Format: `Name=SLACK_USER_ID=QUO_USER_ID | Mon-Fri 08:00-17:00` (one person per line — one Slack ID).

Claudia Chang goes by Claudia; her Quo seat is Valeria Chang (`valeria@ramosjames.com`). Keep **one** Phone Staff row with Slack `U08PUFTF7HA` and `aliases=Claudia,Valeria Chang`. Do **not** also list a separate Valeria Chang row. Valeria Flores is a different person.

Optional schedule tokens:
- `rings after 10s` — Quo does not ring them until 10 seconds; Available Missed only after that.
- `lines=Leads,RGV,Intake` — only those firm inboxes count for their Available Missed (Roman / Andrea). Leave blank for people who ring on every line.
- `aliases=Claudia,Valeria Chang` — topic / Quo nicknames for this person (not a second staff row; avoid bare `Valeria` when Valeria Flores is also on staff).

Available Missed rules:
- ≤5s hangup → team missed + callback ask; **no** individual Available Missed
- >5s and ≤ that person's `rings after` → callback ask for them; Available Missed only for people whose phones already rang
- >10s (or past their delay) on an inbox that rings to them → Available Missed if on-topic and free
- **Transfers are excluded:** RJL Transfers inbox, Quo `forwarded` legs, and rings for a client that staff already answered in the last 3 minutes (warm/cold transfer / consult) do **not** count as Available Missed — so ignoring a transfer to an attorney does not inflate the score

Hours are per person, in the timezone on the first line (default `America/Chicago`). Someone is not tagged outside their own hours. Jackie’s `after-hours` line uses overnight windows (Mon–Fri 6pm–7am, Sat–Sun 6:30pm–8:30am). After **11pm**, Slack follow tags also include the morning opener: **Andrea** on weeknights, **Ximena** on weekend nights.

Or in `firms.json`:

```json
"phoneStaff": [
  { "name": "Jackie", "slackUserId": "U026P9FUKHC", "quoUserId": "USxxxxxxxxx" }
]
```

Without `quoUserId`, that person still gets tagged on missed/Sona (via Slack presence), but their Slack status will **not** auto-update when they answer.

If two people share one Quo seat (e.g. Roman and Jackie both mapped to `Legal Assistant`), the router marks **both** Slack users busy when that seat is on a call. Prefer a unique Quo user ID per person when possible. Replies like “already on a call” / “busy” skip that person on later tags without stopping the whole ladder.

### 8. Enable report counts (for quo-lead-review)

1. Ensure `DATABASE_URL` is set on quo-router (events are stored in Postgres).
2. Set a shared secret:

```bash
FIRM_RAMOSJAMES_REPORT_API_TOKEN=long-random-string
# or global
REPORT_API_TOKEN=long-random-string
```

3. On **quo-lead-review**, set:

```bash
QUO_ROUTER_URL=https://your-quo-router.example.com
QUO_ROUTER_FIRM_ID=ramosjames
QUO_ROUTER_REPORT_TOKEN=long-random-string
```

4. Apply the companion patch (this agent could not push to that repo):

```bash
cd quo-lead-review
git apply /path/to/quo-router/patches/quo-lead-review-availability-misses.patch
# or: git am /path/to/quo-router/patches/quo-lead-review-availability-misses.patch
```

The Daily Call Report will then include **Available but did not answer** totals for that day (deterministic section + email metric tile).

### 9. Redeploy and smoke-test

1. Redeploy quo-router.
2. Have a listed phone-staff member answer a test call → their Slack status should show **On a call** within a few seconds.
3. End the call → status should clear / restore.
4. Miss a test call during a listed person's scheduled hours. The staff list is added only on **#lead-calls** and **#legalassistant-phone**, with names and check marks (no @ except Jackie after hours). During business hours the router also posts **@person Please call back now** in that thread and escalates every 50s. On Saturday/Sunday 8:30am–6:30pm it tags the Weekend person (Ximena) to call back; evenings tag After Hours. Mark people `la primary`, `la secondary`, or `intake` in Phone Staff, and set Managers (Jon / Jaymie) under Callback escalation. #missed-calls and #sona-calls stay as the plain call notice.
5. Set the **#legalassistant-phone** (or #lead-calls) channel topic each day to the duty roster, e.g.  
   `Inbound @Andrea Alvarado | Outbound @Roman | Attorney @Erin | LAs @Claudia @Liz Abad-Cruz @Jissela Calix | Weekend @Ximena Chavez | After Hours @Jackie`  
   Prefer `@Claudia Chang` (or `@Claudia`) and `@Valeria Flores` — not bare `@Valeria`.  
   Missed/Sona ask Inbound + Outbound + LAs (+ Weekend when on a Sat/Sun shift); web forms ask **Outbound → Inbound → LAs** (then managers) Mon–Fri 7–6.  
   **Weekend** (Sat/Sun 8:30am–6:30pm + Ximena’s Mon 8:30am–3:30pm) and **After Hours** (Jackie overnight) are used for off-hours missed-call and webform tags and availability metrics. After 11pm follow tags: Jackie+Andrea (weeknights) / Jackie+Ximena (weekends).
6. **Web form / chat callbacks** — follow-up-text detects the form post and calls  
   `POST /api/firms/:firmId/callback-escalation/start` with `lane=webform`. Quo-router then tags one person every **2 minutes**, then Managers. On follow-up-text set `QUO_ROUTER_URL`, `QUO_ROUTER_FIRM_ID`, and `QUO_ROUTER_REPORT_TOKEN` (same token as the report API).
7. Check router logs for `[phone-staff]` / `[callback-esc]` lines.

---

## How availability is decided

For each configured phone-staff member at the moment of a missed or Sona call:

| State | Tagged? |
|-------|---------|
| ✅ Slack-active, on shift, on today's topic (Inbound/LAs), no blocking status, not on a call | Yes (tagged first) |
| 💤 inactive/offline during their shift, on today's topic | Counts as Available Missed; shown with :warning: (inactive); callback-tagged last |
| 🌙 After Hours topic / after-hours person, and nobody's shift covers this moment (evenings) | Yes |
| 📅 Weekend topic person on their Sat/Sun 8:30–6:30 shift | Yes |
| 📋 on phone staff but not on today's Inbound/LAs topic | No (shown :no_entry_sign:; not tagged; not counted) |
| 📤 listed under Outbound on today's topic | Yes when free (shown as available, labeled outbound) |
| ⚖️ listed under Attorney on today's topic | No (shown as attorney today) |
| 📞 on a call | No |
| 🚫 Slack status such as lunch, break, in person, translating, meeting, PTO; or live Slack huddle (`huddle_state`) | No |
| ⏸️ outside their scheduled hours | No |

Prefer updating Slack status when unavailable, but inactive presence alone is enough to skip tagging. After hours are saved, working-hour staff are never tagged off shift.

---

## Report API

```
GET /api/reports/:firmId/availability-misses?createdAfter=ISO&createdBefore=ISO
Authorization: Bearer <REPORT_API_TOKEN>
```

Example response fields:

- `eventCount` — missed/Sona/menu-hangup events in range
- `eventsWithAvailableStaff` — events where ≥1 phone staff was available
- `availableButDidNotAnswerCount` — sum of available people across those events (a person available on 3 missed calls counts as 3)
- `byUser` — per-person breakdown for that day's topic duty roster (Inbound ∪ LAs), including people with count 0

---

## Troubleshooting

| Symptom | Check |
|---------|--------|
| Status never changes | `SLACK_USER_TOKEN` set? Paid plan? Authorizing user still Admin/Owner? `users.profile:write` on the **user** token? `quoUserId` mapped? |
| `not_allowed_token_type` | You used a bot token (`xoxb-`) for profile set — need `xoxp-` |
| `missing_scope` | Reinstall app after adding user scopes |
| `cannot_update_admin_user` | Target is an Admin; authorize with a Workspace Owner |
| Presence always unknown | Bot needs `users:read`; bot must be in a workspace where those users exist |
| Report count always 0 | `DATABASE_URL` set? `phoneStaff` configured? Events only start after deploy |
| Wrong people tagged | Trim `phoneStaff` to answer-responsible roles only |
