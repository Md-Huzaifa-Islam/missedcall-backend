# MissedCall AI — portfolio material

Everything here is real and measured except the items marked **TODO (owner)**, which need
accounts, keys or recordings.

## Upwork title

MissedCall AI: AI Receptionist & SMS Booking Agent | Next.js, Twilio, OpenAI Tool Calling, Google Calendar

## Live demo

**https://missedcall.huzaifaswe.com** (password `Demo1234!` for every account): `owner@glowstudio.dev`, `owner@brightsmile.dev`.

Runs on the owner's VPS with seeded demo data and mock providers (no real SMS, email, payments or LLM calls).

## Case study

**Problem.** Clinics and salons miss calls during busy hours, and those callers book with a
competitor.

**Approach.** Missed calls trigger an instant SMS from an AI agent that uses validated tool calls
to check real availability and book appointments. The model never writes to the database: eight
Zod-validated tools do, a Postgres exclusion constraint makes double booking impossible, replies
are checked so prices and policies come only from the business's data, and every booking needs
the caller's confirmation in a later message. It includes human takeover, reminders, owner
notifications and a 7 PM daily summary, plus a public Phone Simulator so anyone can try it without
a phone line.

**Result.** The seeded demo (30 days replayed through the real pipeline) shows
**53 bookings recovered from 121 missed calls (≈ $5,050)**, across 91 conversations at two businesses (clean-room run from fresh clones, 2026-10-21). First response in
**86 ms** after a missed call on the Docker stack (mock LLM; well under the 10 s target), and
**10/10 agent scenarios pass**, together with 6 guardrail tests against a deliberately misbehaving
model and a 10-way concurrent-booking test that yields exactly one booking.

> With a real LLM key, re-run `pnpm smoke` and record the reply times (spec target: < 4 s). TODO (owner).

## Loom script (70 s)

1. Landing page: move the ROI calculator sliders.
2. `/simulator`: "Call & miss" → greeting arrives → "Can I book a haircut tomorrow after 2?" → pick 2 → name → "yes". Expand `create_booking` in the internals panel (NEEDS_CONFIRMATION, then BOOKED).
3. `/calendar`: the new booking with the AI badge.
4. Simulator: "How much is a tattoo?" → no price invented.
5. Sign in as the owner → open the conversation → **Take over** → reply as staff → **Hand back to AI**.
6. `/dashboard`: KPIs and the missed-calls vs bookings chart; `/reports` daily summary.

## Screenshots (real, from the seeded demo)

Frontend repo `docs/screenshots/`: `simulator.png`, `dashboard.png`, `conversation.png`,
`calendar.png`, `reports.png`, `dev-inbox.png`, `landing.png`, `inbox.png`, `settings.png`
(regenerate with `node scripts/screenshots.mjs`).

## TODO (owner)

| Item                                                               | Where it goes                                                                                         | Status       |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ------------ |
| Live demo URL | here | Done (2026-11-06): https://missedcall.huzaifaswe.com |
| Hero GIF: simulator conversation turning into a booking (spec §14) | `missedcall-frontend/docs/hero.gif`, top of both READMEs                                              | TODO (owner) |
| Loom video URL                                                     | here + Upwork                                                                                         | TODO (owner) |
| OpenAI and/or Anthropic API key                                    | backend `.env`: `LLM_PROVIDER` + key (mock until then); then `pnpm smoke` to measure real reply times | TODO (owner) |
| Twilio account, number, A2P 10DLC registration                     | backend `.env` + README "Real Twilio, step by step"                                                   | TODO (owner) |
| Google OAuth client                                                | backend `.env` + README "Google Calendar, step by step"                                               | TODO (owner) |
| Resend key + verified sending domain                               | backend `.env`: `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`                               | TODO (owner) |
| Frontend CI e2e on private repos                                   | frontend repo: secret `BACKEND_REPO_TOKEN` + variable `E2E_WITH_TOKEN=true`                           | TODO (owner) |
| Repo visibility (public for the portfolio)                         | GitHub settings, both repos                                                                           | TODO (owner) |
