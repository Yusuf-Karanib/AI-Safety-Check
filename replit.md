# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Key Commands

- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/api-server run dev` — run API server locally

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.

## Deferred work

### Stripe subscription integration (deferred)

The user originally scoped a `$5/month per child` Stripe subscription with
checkout, webhook, and an `is_premium` gate in the moderation engine. The
Replit Stripe integration was proposed and **dismissed** by the user, so the
real Stripe flow is on hold.

Current state of the premium feature:
- `public.users.is_premium boolean not null default false` exists in
  `schema.sql` (with a CHECK constraint pinning premium to parent rows).
- `artifacts/api-server/src/lib/payments.ts` resolves a sender to its
  parent's `is_premium` flag and counts the sender's daily messages.
- The engine (`lib/process-message.ts`) gates non-premium senders at
  `FREE_TIER_DAILY_LIMIT = 5` messages per UAE-local day.
- `is_premium` is currently flipped **manually** via SQL in Supabase.

When resuming Stripe work:
1. Re-search the integrations and either accept the Replit Stripe connector
   or have the user provide `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET`
   as environment secrets.
2. The `stripe` SDK is already installed in
   `artifacts/api-server/package.json`.
3. Build `routes/payments.ts` with `POST /api/payments/checkout-session`
   and `POST /api/payments/webhook` (the webhook MUST be registered with
   `express.raw()` BEFORE `express.json()` in `app.ts`).
4. On `checkout.session.completed`, set `users.is_premium = true` and store
   `stripe_customer_id` / `stripe_subscription_id` (columns NOT yet in the
   schema — add them then).
5. Also handle `customer.subscription.deleted` to flip `is_premium` back
   to false on cancellation; otherwise a cancelled user keeps unlimited
   access.

## Known issues / project-wide debt

These are pre-existing concerns flagged during code review that span more
than one feature and are intentionally NOT fixed in single-prompt turns —
they need their own scoped work.

### Storage-layer divergence: Drizzle vs Supabase (HIGH)

Two different daily-message-count sources exist in the codebase:
- `artifacts/api-server/src/middleware/access-control.ts` counts via the
  Drizzle `childMessagesTable` (Postgres via the `@workspace/db` package).
- `artifacts/api-server/src/lib/payments.ts` counts via Supabase
  `public.messages` (matches retention-cron, alert-dispatcher, and the
  /api/report route, which are all on Supabase).

A message that lands in one table is invisible to the other gate. Until
the access-control middleware is migrated to Supabase (or both are
unified behind a single count helper), the parent-defined per-day limit
and the free-tier 5/day cap operate on different ledgers and a
sufficiently-clever client could double-count or bypass one or the other.

### No JWT/session identity layer (MEDIUM)

Several routes that take a `senderId` accept it from the request body
(JSON or multipart) without any cryptographic proof the caller is actually
that user. Examples: `routes/image-moderation.ts` (multipart `senderId`
field), `routes/process-message.ts` (JSON `senderId` field). A malicious
caller can spoof another user's id to: (a) trigger a parent alert against
someone else's account, (b) have their own messages counted under a
premium user's quota, (c) write into another user's fragmented-bullying
context buffer.

The fix is a JWT or signed-session middleware that attaches `req.userId`
from a verified token and rejects body-supplied senderIds. The Socket.io
`join_room` handler has the same issue (rooms are joined by name, not
proven membership) — fix both in the same turn.
