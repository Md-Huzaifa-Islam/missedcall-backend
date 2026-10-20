# Decisions

One line per decision, with the reason.

- Frontend and backend are separate repositories that share no code (owner's layout). The spec's single Next.js full-stack app is split: this repo holds the HTTP API (the spec's Route Handlers), the BullMQ `worker`, the agent, providers, Drizzle schema and seed; `missedcall-frontend` holds every page. Types the UI needs are duplicated there.
- The spec is at `requirements/PROJECT_REQUIREMENTS.md` (owner's layout).
- API framework: Hono on `@hono/node-server`. It keeps the Route-Handler style (Web `Request`/`Response`), is small, and `app.request()` lets tests exercise routes without a network port.
- Layout follows spec §11 inside the backend: `src/app` (HTTP routes), `src/server` (agent, tools, availability, providers), `src/worker`, `drizzle/`, `tests/agent-scenarios/`.
- One image, two roles (`dist/app/main.js` API, `dist/worker/main.js` worker); only the API applies migrations at startup.
- Pinned majors: TypeScript 5.9, Zod 3.25, Drizzle ORM 0.45 / drizzle-kit 0.31, BullMQ 5, ioredis 5, Vitest 3, Hono 4: proven together; newer majors (TS 7, Zod 4, Vitest 5, BullMQ 6) are too fresh.
- Compose host ports default to Postgres 5440 / Redis 6390 / API 4040 (web 3040) so they don't clash with the other portfolio projects; network `missedcall-net`.
- Auth: the spec's Auth.js (credentials) lives in the web app. Its `authorize()` calls `POST /api/auth/login` here, which returns a short-lived HS256 JWT; the web app keeps it inside the Auth.js session and forwards it as a Bearer token. The API loads the user on every request, so a business created during onboarding is visible immediately.
- Self-service sign-up (`POST /api/auth/register`) exists so the onboarding wizard is reachable by a brand-new owner; the seeded owners skip it.
- Two BullMQ queues: `realtime` (greeting SMS, agent replies) and `scheduled` (follow-ups, reminders, notifications, calendar sync, summary tick), so a burst of scheduled work never delays a reply.
- Tests use database `missedcall_test` (recreated from the migrations each run) and Redis db 1; jobs are captured through a test sink and run explicitly, plus one suite drives a real BullMQ worker.
- Worker liveness is a Redis heartbeat key (TTL 30 s) checked by `dist/worker/health.js`, since the worker has no HTTP port.
- Weekdays use ISO numbering (1 = Monday … 7 = Sunday); opening/staff hours are local "HH:MM" strings; no row means closed.
- Items that need the owner's accounts or keys (live demo, recordings, Twilio/LLM/Google/Resend keys, CI token) are tracked in `docs/portfolio.md`; everything else in the docs is measured.
