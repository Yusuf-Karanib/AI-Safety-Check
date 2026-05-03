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

## Project policy: no payments / subscriptions / premium tiers

The user has explicitly directed that this codebase contain **no payment,
subscription, or premium-status logic of any kind**. Earlier iterations
scoped a Stripe subscription with an `is_premium` flag and a free-tier
daily cap; that work has been fully removed (Stripe SDK uninstalled,
`is_premium` column dropped, `lib/payments.ts` deleted, the engine quota
gate removed).

Do not reintroduce any of:
- a `stripe` (or other payments SDK) dependency
- `is_premium` / `is_pro` / `subscription_*` / `plan_tier` columns
- routes under `/api/payments/*` or webhook handlers for billing events
- a `FREE_TIER_*` constant or any sender-count quota gate

If a future user prompt reintroduces this scope, confirm with the user
that the policy has changed before building.

## Known issues / project-wide debt

These are pre-existing concerns flagged during code review that span more
than one feature and are intentionally NOT fixed in single-prompt turns —
they need their own scoped work.

### No JWT/session identity layer (MEDIUM)

Several routes that take a `senderId` accept it from the request body
(JSON or multipart) without any cryptographic proof the caller is actually
that user. Examples: `routes/image-moderation.ts` (multipart `senderId`
field), `routes/process-message.ts` (JSON `senderId` field). A malicious
caller can spoof another user's id to: (a) trigger a parent alert against
someone else's account, (b) write into another user's fragmented-bullying
context buffer, (c) impersonate another user across any senderId-keyed
side effect.

The fix is a JWT or signed-session middleware that attaches `req.userId`
from a verified token and rejects body-supplied senderIds. The Socket.io
`join_room` handler has the same issue (rooms are joined by name, not
proven membership) — fix both in the same turn.
