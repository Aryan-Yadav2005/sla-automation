# SLA Automation — 5-Minute Inbound Lead Response

Monitors inbound prospect replies/leads, starts a persistent 5-minute SLA clock the
moment they arrive, and escalates in ClickUp if a human doesn't respond in time.
Runs as two always-on background processes (API + worker) backed by PostgreSQL as
the single source of truth — it keeps working through restarts, deployments, and
outages, and does **not** depend on any machine (including yours) staying on.

## 1. What it does

1. An inbound prospect message/lead arrives via webhook.
2. The system identifies (or creates) the corresponding lead and ClickUp task.
3. It records `received_at` and computes `deadline_at = received_at + SLA_MINUTES` (default 5).
4. That deadline is written to Postgres — this is the SLA. Nothing about it lives in memory.
5. A worker process polls Postgres every `WORKER_POLL_INTERVAL_MS` for SLAs whose deadline has passed.
6. If a human response webhook arrives before the deadline → SLA is marked **met**, response time recorded, ClickUp updated.
7. If the deadline passes with no human response → SLA is marked **breached**, ClickUp task is set to Urgent priority, a breach comment is posted, and the responsible person is (re-)assigned, which triggers their ClickUp notification.
8. Every step is idempotent: duplicate webhooks, duplicate responses, and worker restarts can never create duplicate leads, SLA records, ClickUp tasks, or breach notifications.

## 2. Architecture

```
Inbound source (email/CRM/form) ──POST──▶ Fastify API (/webhooks/inbound)
                                              │
                                              ▼
                                   GenericWebhookProvider
                                   (normalizes payload → NormalizedInboundEvent)
                                              │
                                              ▼
                                     slaService.ingestInboundEvent
                                    ┌─────────┴─────────┐
                                    ▼                   ▼
                              PostgreSQL          ClickUp API
                         (leads, sla_records)   (create/find task)
                                    ▲
                                    │  polls every N seconds
                                    │
                              slaWorker (separate process)
                              - flips overdue 'pending' → 'breached'
                              - sends breach notifications exactly once
                                    │
                                    ▼
                               ClickUp API
                        (priority=Urgent, comment, (re)assign)

Human response ──POST──▶ Fastify API (/webhooks/response)
                                │
                                ▼
                    slaService.recordHumanResponse
                    (only human, non-duplicate responses stop the clock)
```

**Why a Postgres-polling worker instead of BullMQ/Redis or `setTimeout`:** the
actual job here is "periodically ask Postgres which deadlines have passed" — a
`SELECT ...WHERE deadline_at < now()` sweep. That's a direct fit for polling the
same database that's already the source of truth, using
`UPDATE ... WHERE status = 'pending' ... RETURNING *` for atomic, race-free
transitions. Adding Redis/BullMQ would mean keeping two persistence systems in
sync for no real throughput benefit — there's no job-dispatch load here, just a
periodic deadline check. The poll loop is only a *trigger*, never the timer
itself: the actual 5-minute deadline is a timestamp in Postgres, so restarting
the worker (or the whole server) never loses or resets it.

## 3. How the 5-minute SLA works

- `deadline_at = received_at + SLA_MINUTES` is computed once, at ingest time, and stored in `sla_records.deadline_at` (UTC, ISO 8601).
- **Boundary rule:** a response at *exactly* the deadline counts as **met** (the deadline is inclusive — "you have until 5:00", not "you must beat 5:00"). Anything after is **breached**. See `src/sla/slaEngine.ts`.
- The worker never computes "5 minutes from now" — it only ever compares `now()` to the already-stored `deadline_at`. This is what makes the SLA survive restarts: there is no timer object anywhere, only a row in a table.
- `sla_records.status` moves strictly forward: `pending → met`, `pending → breached`, or `pending → cancelled`. No transition ever moves backward (a `met`/`breached`/`cancelled` record can never change status again) — enforced by `WHERE status = 'pending'` on every transition query, which also makes the transition atomic under concurrent access.

## 4. How the ClickUp integration works

- `src/clickup/clickupClient.ts` — an authenticated axios client with retry/backoff (`axios-retry`): retries 429s (honoring `Retry-After`) and 5xx errors, never retries 4xx (auth/validation) errors.
- `src/clickup/clickupService.ts` — business operations: create a task for a new lead, mark it SLA-pending/met/breached (priority, comment, custom fields, (re)assignment).
- On breach, the worker calls `markTaskSlaBreached`, which:
  1. Sets task priority to **Urgent**.
  2. Re-asserts the assignee (`owner_id` on the lead, or `CLICKUP_DEFAULT_ASSIGNEE_ID`) — this assignment call is what triggers ClickUp's own notification to that person.
  3. Posts a comment: `🚨 5-minute SLA breached...` with `notify_all: true`.
- Optional Custom Fields (`CLICKUP_FIELD_SLA_STATUS`, `CLICKUP_FIELD_SLA_DEADLINE`, `CLICKUP_FIELD_RESPONSE_TIME`) are set if you configure their field IDs — useful for building a ClickUp view/dashboard filtered on SLA status. If left blank, the system still works entirely via priority + comments.
- `breach_notification_sent` on `sla_records` guarantees the breach comment/notification fires **exactly once**, even if the worker retries the same row on a later poll (e.g. because a previous ClickUp call failed).

## 5. Environment variables

Copy `.env.example` to `.env` and fill in real values. Never commit `.env`.

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string, source of truth for all SLA state |
| `CLICKUP_API_TOKEN` | yes | ClickUp auth token |
| `CLICKUP_WORKSPACE_ID` | yes | ClickUp workspace/team id |
| `CLICKUP_LIST_ID` | yes | List where lead tasks are created |
| `CLICKUP_SPACE_ID`, `CLICKUP_FOLDER_ID` | no | Only needed if you extend task lookup/creation to be space/folder-scoped |
| `CLICKUP_DEFAULT_ASSIGNEE_IDS` | no | Comma-separated fallback assignee(s) when a lead has no known owner |
| `CLICKUP_FIELD_SLA_STATUS` / `_DEADLINE` / `_RESPONSE_TIME` | no | Custom Field IDs, enables structured SLA fields on the task |
| `SLA_MINUTES` | no (default 5) | SLA window length |
| `WORKER_POLL_INTERVAL_MS` | no (default 15000) | How often the worker checks for breaches — a polling cadence, not the SLA timer |
| `INBOUND_WEBHOOK_SECRET`, `RESPONSE_WEBHOOK_SECRET` | recommended | HMAC-SHA256 shared secrets for webhook signature verification |
| `PORT`, `HOST` | no | API bind address |
| `LOG_LEVEL` | no | pino log level |

## 6. Running locally

```bash
npm install
cp .env.example .env   # then fill in real values
npm run migrate:up     # applies the schema (see section 7)
npm run dev:api        # terminal 1
npm run dev:worker     # terminal 2
```

## 7. Database migrations

Migrations use `node-pg-migrate` and live in `migrations/`.

```bash
npm run migrate:up      # apply all pending migrations
npm run migrate:down    # roll back the last migration
```

The initial migration creates `leads`, `sla_records`, `processed_response_events`
(response-webhook idempotency ledger), and `worker_heartbeats` (for the health
endpoint), with the unique constraints and indexes described in section 9.

## 8. Starting the services

```bash
npm run build
npm run start:api      # Fastify webhook API
npm run start:worker   # SLA breach-sweep worker
```

Both must run continuously, as separate long-lived processes (not one-off
scripts) — see section 12 for what "24/7" actually requires.

## 9. Idempotency

Three independent guarantees, each backed by a unique DB constraint (not just
application logic, so it holds even under concurrent duplicate requests):

| What must never duplicate | Mechanism |
|---|---|
| Leads | `UNIQUE (source, external_lead_id)` on `leads`; `findOrCreateLead` uses `INSERT ... ON CONFLICT DO NOTHING` + fallback `SELECT` |
| SLA records | `UNIQUE (inbound_event_id)` on `sla_records`; same insert-then-select pattern keyed on the inbound webhook's own event id |
| Response processing | `UNIQUE (response_event_id)` on `processed_response_events`; a response webhook is recorded here before any SLA row is touched, so a redelivered response webhook is a guaranteed no-op |
| Breach notifications | `breach_notification_sent` boolean, flipped to `true` only after a successful ClickUp call; the worker only ever queries for `breach_notification_sent = false` |

This is why a redelivered webhook, a flaky network causing a client to retry a
POST, or two worker instances polling at once can never create duplicate leads,
tasks, SLA records, or breach notifications.

## 10. Connecting a real inbound (email) provider

The system currently ships with `GenericWebhookProvider`
(`src/providers/GenericWebhookProvider.ts`), which expects a webhook already
shaped like:

```json
{ "event_id": "...", "lead_id": "...", "source": "gmail", "prospect_email": "...", "received_at": "2026-01-01T00:00:00Z" }
```

This works today with any tool that can call a webhook on inbound
mail/lead events (Zapier, Make, a CRM's native webhook, a custom mail parser).

**To connect a real mailbox directly** (Gmail/Outlook API polling or push
notifications), implement `InboundProvider` (`src/providers/InboundProvider.ts`)
against that API:

```ts
class GmailInboundProvider implements InboundProvider {
  receiveInboundEvent(payload) { /* map a Gmail message to NormalizedInboundEvent */ }
  identifyLead(event) { /* derive lead identity, e.g. from the sender address / thread */ }
  detectHumanResponse(payload) {
    /* return null for anything auto-generated (Gmail's own "vacation responder"
       header, your own outbound automation, etc.) — only a real sent message
       from a team member's mailbox should return isHuman: true */
  }
}
```

Then swap the single line in `src/api/routes/webhook.ts`:

```ts
const provider = new GmailInboundProvider(); // was: new GenericWebhookProvider()
```

Nothing in `slaService`, the worker, or ClickUp integration needs to change —
that's the point of the interface boundary.

## 11. Deploying to the cloud

Any host that gives you (a) a persistent Postgres database and (b) two
long-running process slots works. Practical options: **Railway** or **Render**
(both offer a managed Postgres + multiple "services" from one repo with almost
no config), or a small VPS/Fly.io app running both processes under a process
manager (e.g. `pm2`) if you prefer full control.

Steps (Railway/Render, either is essentially identical here):

1. Push this repo to GitHub.
2. Create a Postgres database in the platform; copy its connection string into `DATABASE_URL`.
3. Create **two services** from the same repo:
   - **API service** — build: `npm install && npm run build`, start: `npm run start:api`
   - **Worker service** — build: `npm install && npm run build`, start: `npm run start:worker`
4. Set all `.env.example` variables as environment variables on **both** services.
5. Run `npm run migrate:up` once (from your machine against the production `DATABASE_URL`, or as a one-off release command if the platform supports it).
6. Point your inbound source's webhook at `https://<api-service-domain>/webhooks/inbound`, and your response-detection mechanism at `/webhooks/response`.

> This project will not deploy anything for you automatically — deployment
> requires your platform credentials, which you provide directly to the
> platform's dashboard/CLI, never pasted into source code or given to me.

## 12. What needs to stay running 24/7

- **API service** — receives webhooks. If it's down, inbound events and responses queue up at your webhook source (per that source's own retry behavior) but nothing is lost once it's back — Postgres already has whatever was successfully delivered.
- **Worker (or in-process worker loop)** — sweeps for breaches. If it's down, no new breaches are *detected or notified* until it's back up, but no data is lost: `deadline_at` is a timestamp in Postgres, not a running timer. When it restarts, its very first tick immediately catches up on anything that breached while it was down.
- **PostgreSQL** — must be durable/managed (a real hosted Postgres, not a container that gets wiped). This is the only genuinely stateful piece.
- Your laptop, Claude Code, and this terminal do **not** need to stay open — once deployed, everything above runs entirely on the cloud platform.

### Free-tier caveat (Render)

Render's free plan has no separate Background Worker tier, so this project's
`render.yaml` runs the SLA breach-sweep loop *inside* the API process
(`RUN_WORKER_IN_PROCESS=true`) instead of as a second service — see
`src/workers/slaWorker.ts`'s `startWorkerLoop()` and `src/api/server.ts`.

The tradeoff: Render's free web services auto-sleep after ~15 minutes with no
inbound HTTP traffic. While asleep, the sweep loop isn't running either, so a
breach that occurs during a fully idle period won't be detected/notified until
the next inbound request wakes the service back up (Render's cold-start is
typically 30–60s). **No data is ever lost** — `deadline_at` is a timestamp in
Postgres regardless — but detection can be *late* during a quiet spell.

If exact-to-the-second breach detection at all hours matters more than staying
on the free tier, two options, in order of effort:
- Point a free external uptime monitor (e.g. UptimeRobot, cron-job.org) at
  `GET /health` every 5–10 minutes — keeps the service from ever fully sleeping.
- Upgrade the service to Render's Starter plan and split the worker back out
  as its own Background Worker service (set `RUN_WORKER_IN_PROCESS=false`,
  add a second service running `npm run start:worker` — this is exactly the
  two-service architecture described in section 2, no code changes needed).

## 13. How retries work

- **ClickUp API calls** (`src/clickup/clickupClient.ts`): up to 5 retries with exponential backoff, honoring ClickUp's `Retry-After` header on 429s. Only retries 429/5xx/network errors — a 4xx (bad token, invalid payload) fails immediately rather than retrying something that will never succeed.
- **Worker ClickUp updates**: if a breach notification's ClickUp call still fails after those retries, the worker logs the error and leaves `breach_notification_sent = false`. The *next* poll cycle (default: 15s later) tries again automatically — no manual intervention needed, and no risk of a duplicate notification once it does succeed.
- **Database**: `pg.Pool` handles connection retries/pooling; transient DB unavailability surfaces as a failed webhook response (HTTP 500), which most webhook senders retry on their own — and because the DB is the source of truth, a retried webhook is safely deduplicated on arrival.

## 14. Troubleshooting

| Symptom | Where to look |
|---|---|
| Webhook returns 401 | Signature mismatch — check `INBOUND_WEBHOOK_SECRET`/`RESPONSE_WEBHOOK_SECRET` match what your sender signs with, and that you're sending the raw JSON body unmodified |
| Webhook returns 400 `invalid_payload` | Payload doesn't match the shape `GenericWebhookProvider` expects (see section 10) |
| SLA never breaches | Is the worker process actually running? Check `GET /health` — `worker.healthy` reflects a recent heartbeat row in `worker_heartbeats`, independent of the API process |
| Breach notification never arrives in ClickUp | Check worker logs for `Failed to send breach notification` — usually a bad `CLICKUP_API_TOKEN`, wrong `CLICKUP_LIST_ID`, or an assignee id that doesn't exist in the workspace |
| Duplicate ClickUp tasks | Should be structurally impossible (see section 9) — if seen, check whether the same prospect is arriving under two different `source` values, since `(source, external_lead_id)` is the identity key |
| `GET /health` returns 503 | Body tells you which of `db` / `worker` is unhealthy; a stale `worker` heartbeat (no tick in 3x the poll interval) usually means the worker process crashed or was never deployed |

Structured JSON logs (`pino`) cover every step: inbound received, lead
identified, SLA created + deadline, response detected, SLA met/breached,
ClickUp success/failure, retries, and duplicate-event rejections. API tokens,
passwords, and signatures are redacted automatically (see `src/utils/logger.ts`).

## 15. Project structure

```
src/
  api/            Fastify server + routes (webhook receivers, health check)
  clickup/        ClickUp HTTP client (retry/backoff) + business operations
  config/         Env var loading/validation (zod)
  db/             Postgres pool + transaction helper
  models/         TypeScript types for Lead / SlaRecord
  providers/      InboundProvider interface + GenericWebhookProvider default impl
  sla/            Pure SLA math (deadline, met/breach boundary, response time)
  services/       leadService, slaService — the orchestration layer
  workers/        slaWorker — the breach-sweep polling loop
  utils/          logger, retry/backoff helper, HMAC signature verification
  tests/          unit tests (always run) + integration tests (self-skip without real infra)
migrations/       node-pg-migrate schema migrations
```

## 16. Tests

```bash
npm test
```

Unit tests (pure logic — SLA math, signature verification, retry/backoff
decisions) always run and require no external services. Integration tests
(`*.integration.test.ts`) self-skip unless you explicitly opt in:

```bash
# SLA lifecycle against a real Postgres (schema must already be migrated):
SLA_TEST_USE_REAL_DB=true DATABASE_URL=postgres://... npx vitest run src/tests/slaService.integration.test.ts

# ClickUp API against a disposable test list (creates/deletes real tasks — never point at production):
CLICKUP_INTEGRATION_TEST=true CLICKUP_API_TOKEN=... CLICKUP_LIST_ID=<test-list-id> npx vitest run src/tests/clickup.integration.test.ts
```

## 17. Limitations / decisions to know about

- **No email provider is wired in yet.** `GenericWebhookProvider` is the active default — it works today with any webhook-capable relay (Zapier/Make/CRM), but connecting a live mailbox (Gmail/Outlook) requires implementing `InboundProvider` against that API (section 10).
- **Human-vs-automated detection is provider-supplied**, not inferred by this system. `GenericWebhookProvider` trusts an explicit `is_human` flag on the response payload, defaulting to `false` — whatever sends that webhook is responsible for correctly setting it (e.g. filtering out autoresponders before calling the webhook). A real email-provider implementation should classify this from message headers (e.g. `Auto-Submitted`, `X-Autoreply`) rather than trusting a caller-supplied flag.
- **One active SLA per (lead, inbound event).** Multiple inbound messages from the same prospect each get their own SLA record and independent 5-minute clock; the *first* pending one is what a human response resolves. If your business logic wants "only the most recent message's SLA matters," that's a one-line change to the `ORDER BY` in `recordHumanResponse`.
- **This session had no Docker/Postgres available to run the DB-dependent integration tests live** — they're written and self-verified for correctness/logic, but you should run them (section 16) against a real database before relying on this in production, e.g. a free Supabase/Railway Postgres instance takes a few minutes to set up.
- **Worker health is DB-heartbeat-based**, not a shared-memory check — this is intentional (API and worker are separate OS processes/containers) but means `/health` reflects the worker's *last* tick, not real-time state.
