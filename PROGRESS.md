# Progress

## Phase 1 — Scaffold (2026-10-20)

- Done: Hono API with request ids, JSON error format, secure headers, CORS allowlist, health + readiness (Postgres, Redis, provider modes); env validation (Zod) with provider/key consistency checks; JWT auth (register, login with Redis rate limit, me); BullMQ queues (`realtime`, `scheduled`) + worker entrypoint with heartbeat healthcheck and the summary scheduler; Drizzle schema for every spec §5 table plus the exclusion-constraint migration; Dockerfile (one image, two roles), compose (postgres, redis, api, worker) on `missedcall-net`; CI (lint, typecheck, tests with Postgres + Redis services, full-stack Docker boot).
- Verified: lint, typecheck, 5 tests; `docker compose up --build --wait` → all four services healthy, `/api/ready` reports DB and Redis up.
- Next: Phase 2 — seed, exclusion-constraint test.
