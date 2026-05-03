-- ============================================================================
--  Supabase schema for a children's chat application
-- ----------------------------------------------------------------------------
--  Three tables (users, connections, messages) plus Row Level Security
--  policies enforcing:
--    1. A child can read ONLY their own messages whose status = 'approved'.
--    2. A parent can read ALL messages where the sender or receiver is one
--       of their own children (any status).
--
--  Conventions:
--    - All ids are UUID and `users.id` references `auth.users(id)` so
--      `auth.uid()` (Supabase's authenticated-user JWT claim) lines up
--      directly with our application user ids.
--    - Enums are implemented as TEXT + CHECK constraints rather than
--      Postgres ENUM types — easier to evolve (adding a value to a real
--      ENUM requires ALTER TYPE which is awkward in migrations).
--    - Every table has RLS enabled. There are no permissive defaults;
--      anything not explicitly allowed is denied.
-- ============================================================================

-- ─── Extensions ─────────────────────────────────────────────────────────────
create extension if not exists "pgcrypto";   -- gen_random_uuid()


-- ============================================================================
--  users
-- ============================================================================
--  One row per human (parent OR child). `parent_id` is the parent's user
--  row (only set for children, NULL for parents). We enforce the
--  parent/child relationship at the row level with a CHECK + a trigger so
--  a child cannot point at another child as its "parent".
-- ============================================================================
create table public.users (
  id                   uuid        primary key
                                   references auth.users(id) on delete cascade,
  role                 text        not null
                                   check (role in ('parent', 'child')),
  parent_id            uuid        references public.users(id) on delete set null,
  language_preference  text        not null default 'en'
                                   check (language_preference in ('en', 'ar')),
  -- Subscription/premium flag. Lives on the PARENT row only; children
  -- inherit by following parent_id at read time. The CHECK constraint
  -- enforces that a child row never carries is_premium=true on its own,
  -- which prevents accidental orphan-premium states if a parent is later
  -- demoted (the parent-protection trigger above also blocks that path,
  -- but defence-in-depth is cheap).
  --
  -- For now this column is flipped by hand (or by an admin SQL) — the
  -- Stripe checkout / webhook integration is deferred (see replit.md).
  is_premium           boolean     not null default false,
  created_at           timestamptz not null default now(),

  -- A child must have a parent_id; a parent must NOT have one.
  constraint users_parent_link_matches_role check (
    (role = 'child'  and parent_id is not null) or
    (role = 'parent' and parent_id is null)
  ),
  -- Prevent self-parenting.
  constraint users_no_self_parent check (id <> parent_id),
  -- Premium status only meaningful on parent rows.
  constraint users_premium_only_on_parents check (
    is_premium = false or role = 'parent'
  )
);

-- For dev DBs that pre-date the is_premium column, run this once. Idempotent
-- via IF NOT EXISTS so it is safe to leave in the file even after the column
-- is part of the base CREATE TABLE above.
alter table public.users
  add column if not exists is_premium boolean not null default false;
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'users_premium_only_on_parents'
  ) then
    alter table public.users
      add constraint users_premium_only_on_parents
      check (is_premium = false or role = 'parent');
  end if;
end$$;

create index users_parent_id_idx on public.users(parent_id);

-- Enforce that `parent_id` actually points at a row whose role = 'parent'.
-- A plain FK can't express that; we use a constraint trigger.
-- We must look up the parent's role via the SECURITY DEFINER helper
-- `_role_of`, NOT a direct SELECT on public.users — when the trigger
-- fires inside a transaction running as a child (RLS active), a direct
-- SELECT would be filtered to zero rows and reject every legitimate
-- insert. The helper also takes a FOR SHARE lock on the parent row,
-- closing the demotion-race window described on
-- users_protect_parent_role_trg below.
create or replace function public.users_validate_parent_role()
returns trigger language plpgsql as $$
begin
  if new.parent_id is not null then
    if not coalesce(public._user_is_parent(new.parent_id), false) then
      raise exception
        'parent_id % does not reference a user with role = parent (or user does not exist)',
        new.parent_id;
    end if;
  end if;
  return new;
end;
$$;

create constraint trigger users_validate_parent_role_trg
  after insert or update of parent_id, role on public.users
  deferrable initially deferred
  for each row execute function public.users_validate_parent_role();

-- Prevent demoting a parent who still has children referencing them.
-- Without this, a parent could self-update role='child' (allowed by the
-- users_self_update RLS policy) and orphan every one of their children's
-- parent_id pointers — silently breaking the parent-reads-children RLS
-- chain. The trigger fires BEFORE update so we can abort cleanly.
create or replace function public.users_protect_parent_role()
returns trigger language plpgsql as $$
begin
  if old.role = 'parent' and new.role <> 'parent' then
    if exists (select 1 from public.users where parent_id = old.id) then
      raise exception
        'cannot change role of user % away from parent: % child(ren) still reference them',
        old.id,
        (select count(*) from public.users where parent_id = old.id);
    end if;
  end if;
  return new;
end;
$$;

create trigger users_protect_parent_role_trg
  before update of role on public.users
  for each row execute function public.users_protect_parent_role();


-- ============================================================================
--  connections
-- ============================================================================
--  A symmetric friendship/contact link between two children. We normalize
--  the pair (least(a,b), greatest(a,b)) and put a UNIQUE index on it so
--  (alice, bob) and (bob, alice) cannot both exist.
-- ============================================================================
create table public.connections (
  id          uuid        primary key default gen_random_uuid(),
  child_id_1  uuid        not null references public.users(id) on delete cascade,
  child_id_2  uuid        not null references public.users(id) on delete cascade,
  status      text        not null
                          check (status in ('pending', 'approved')),
  created_at  timestamptz not null default now(),

  constraint connections_distinct_children check (child_id_1 <> child_id_2)
);

-- Order-independent uniqueness for the pair.
create unique index connections_unique_pair_idx
  on public.connections (least(child_id_1, child_id_2),
                         greatest(child_id_1, child_id_2));

create index connections_child_id_1_idx on public.connections(child_id_1);
create index connections_child_id_2_idx on public.connections(child_id_2);

-- Both parties must be users with role='child'. A plain FK can't express
-- a value-of-the-referenced-row constraint; a trigger is the standard
-- way. We route the role lookup through the SECURITY DEFINER helper
-- `_role_of` because (a) under the caller's RLS a child cannot see the
-- other party's users row at all, so a direct SELECT would always reject,
-- and (b) the helper's FOR SHARE lock serializes concurrent role
-- changes on either party.
create or replace function public.connections_validate_child_roles()
returns trigger language plpgsql as $$
begin
  if not coalesce(public._user_is_child(new.child_id_1), false) then
    raise exception
      'connections.child_id_1 (%) must reference a user with role = child', new.child_id_1;
  end if;
  if not coalesce(public._user_is_child(new.child_id_2), false) then
    raise exception
      'connections.child_id_2 (%) must reference a user with role = child', new.child_id_2;
  end if;
  return new;
end;
$$;

create constraint trigger connections_validate_child_roles_trg
  after insert or update of child_id_1, child_id_2 on public.connections
  deferrable initially deferred
  for each row execute function public.connections_validate_child_roles();


-- ============================================================================
--  messages
-- ============================================================================
create table public.messages (
  id              uuid        primary key default gen_random_uuid(),
  sender_id       uuid        not null references public.users(id) on delete cascade,
  receiver_id     uuid        not null references public.users(id) on delete cascade,
  content         text        not null check (length(content) between 1 and 4000),
  -- Lifecycle:
  --   approved        → AI moderation cleared the message; visible to peer.
  --   blocked         → AI moderation rejected the message; sender-only.
  --   flagged         → AI moderation surfaced concerns; parent-visible.
  --   Under_Review    → A human (the receiver, or that child's parent)
  --                     manually reported this message via POST /api/report.
  --                     This bypasses the AI layer entirely and is the
  --                     explicit "I disagree with the AI's earlier verdict,
  --                     escalate this to my parent NOW" channel. The route
  --                     also INSERTs a public.message_reports row carrying
  --                     a frozen 5-message conversation snapshot, and emits
  --                     a real-time `high_priority_alert` over Socket.io to
  --                     the parent's dashboard so the parent sees the
  --                     incident as it happens (not on next poll).
  status          text        not null
                              check (status in ('approved', 'blocked', 'flagged', 'Under_Review')),
  -- Free-form reason supplied by the reporter (≤500 chars). NULL until the
  -- message transitions to 'Under_Review'.
  report_reason   text                 check (report_reason is null or length(report_reason) between 1 and 500),
  -- Wall-clock at which the report was filed. NULL until reported.
  reported_at     timestamptz,
  -- The user who filed the report (a child receiver or a parent). NULLable
  -- for two reasons:
  --   (1) Historical rows pre-dating the report route have no reporter.
  --   (2) When a reporter is deleted (account closure), the FK's
  --       `on delete set null` tombstones this column WITHOUT touching
  --       report_reason/reported_at — so the audit trail survives the user
  --       deletion (parents need to know "this row WAS reported on X date,
  --       for Y reason" even after the reporting child's account is gone).
  reporter_id     uuid                 references public.users(id) on delete set null,
  created_at      timestamptz not null default now(),

  constraint messages_distinct_parties check (sender_id <> receiver_id),
  -- A reported row MUST have report_reason AND reported_at populated;
  -- reporter_id is the audit-tombstone column and is allowed to be NULL
  -- AFTER the reporter is deleted, so it is NOT part of this constraint.
  -- Non-reported rows must have all three audit fields NULL.
  constraint messages_report_fields_consistent check (
    (status = 'Under_Review' and report_reason is not null and reported_at is not null)
    or
    (status <> 'Under_Review' and report_reason is null and reported_at is null and reporter_id is null)
  )
);

-- ============================================================================
--  message_reports
-- ============================================================================
-- One row per child-flagged report. Created by POST /api/report alongside the
-- messages.status flip to 'Under_Review'. Two reasons this is a separate
-- table rather than more columns on `messages`:
--   (a) The 5-message context snapshot is JSONB and must be FROZEN at the
--       moment of the report. If we instead recomputed it from the live
--       `messages` table at parent-read time, retention sweeps or a
--       malicious sender deleting their own messages right after the report
--       would erase the very evidence the parent needs to see.
--   (b) The same message can in principle be reported and then escalated /
--       dismissed / re-opened, which is naturally a 1:N relationship.
-- ----------------------------------------------------------------------------
create table public.message_reports (
  id              uuid        primary key default gen_random_uuid(),
  -- ON DELETE SET NULL so the report survives the message: retention sweeps
  -- (or future "user deletes own message" features) must NOT erase the
  -- audit trail. The frozen context_snapshot below preserves the content.
  message_id      uuid                 references public.messages(id) on delete set null,
  reporter_id     uuid                 references public.users(id)    on delete set null,
  reason          text        not null check (length(reason) between 1 and 500),
  -- Workflow state for the parent's review queue. New rows always start at
  -- 'Under_Review'; the parent transitions them via a future review API.
  review_status   text        not null default 'Under_Review'
                              check (review_status in ('Under_Review', 'dismissed', 'confirmed', 'escalated')),
  -- Frozen snapshot of up to 5 conversation messages leading up to the
  -- report (chronological order, includes the reported message itself).
  -- Each element: { id, sender_id, receiver_id, content, status, created_at }.
  -- Deliberately denormalized — see (a) above.
  context_snapshot jsonb       not null,
  created_at      timestamptz not null default now(),
  reviewed_at     timestamptz,
  reviewer_id     uuid                 references public.users(id) on delete set null
);

create index message_reports_message_idx  on public.message_reports(message_id);
create index message_reports_reporter_idx on public.message_reports(reporter_id, created_at desc);
create index message_reports_status_idx   on public.message_reports(review_status, created_at desc);

-- RLS is enabled but no anon SELECT policy is granted in this turn — reads
-- happen over the Socket.io high-priority push (live, in-memory) rather
-- than via supabase-js. A future turn that adds a "review queue" UI will
-- need a policy of "parent can SELECT rows whose reporter_id is one of
-- their children OR whose snapshotted receiver_id is one of their children".
alter table public.message_reports enable row level security;
alter table public.message_reports force  row level security;

create index messages_sender_idx       on public.messages(sender_id, created_at desc);
create index messages_receiver_idx     on public.messages(receiver_id, created_at desc);
create index messages_conversation_idx on public.messages(
  least(sender_id, receiver_id),
  greatest(sender_id, receiver_id),
  created_at desc
);


-- ============================================================================
--  Helper functions used by RLS
-- ----------------------------------------------------------------------------
--  Marked SECURITY DEFINER + STABLE so they:
--    - Bypass the caller's RLS when looking up the current user's role
--      (otherwise we'd hit a chicken-and-egg recursion: "to read users
--      you must already know your role from users").
--    - Return the same value within a statement, allowing the planner to
--      cache the result across rows (huge for messages-table scans).
-- ============================================================================

-- Returns true when auth.uid() is a parent of the given child user.
create or replace function public.is_parent_of(child uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.users
    where id = child
      and parent_id = auth.uid()
  );
$$;

-- Returns the role of the current authenticated user, or NULL if not signed in.
create or replace function public.current_user_role()
returns text
language sql stable security definer
set search_path = public
as $$
  select role from public.users where id = auth.uid();
$$;

-- Narrow boolean helpers that answer ONLY "does this UUID name a user
-- with the given role?". SECURITY DEFINER so they bypass the caller's
-- RLS (children cannot otherwise see other users' rows), and they take
-- a FOR SHARE row lock on the referenced user. The lock makes them
-- race-safe against concurrent role changes: any UPDATE that flips a
-- user's role takes an implicit FOR UPDATE on the same row, which
-- conflicts with FOR SHARE — so one transaction blocks until the other
-- commits, and the second-to-commit transaction's check then sees the
-- post-commit state and rejects appropriately.
--
-- We deliberately return BOOLEAN rather than the underlying role text:
-- callers that already need to assert a specific role (the only callers
-- we have) get exactly that answer, and an authenticated child cannot
-- use these helpers as a generic role-enumeration oracle. A child can
-- only confirm a role they already suspect; they cannot list it.
--
-- VOLATILE because FOR SHARE has lock side-effects.
create or replace function public._user_is_parent(uid uuid)
returns boolean
language sql volatile security definer
set search_path = public
as $$
  select role = 'parent' from public.users where id = uid for share;
$$;

create or replace function public._user_is_child(uid uuid)
returns boolean
language sql volatile security definer
set search_path = public
as $$
  select role = 'child' from public.users where id = uid for share;
$$;

revoke all on function public.is_parent_of(uuid)        from public;
revoke all on function public.current_user_role()       from public;
revoke all on function public._user_is_parent(uuid)     from public;
revoke all on function public._user_is_child(uuid)      from public;
grant execute on function public.is_parent_of(uuid)      to authenticated;
grant execute on function public.current_user_role()     to authenticated;
grant execute on function public._user_is_parent(uuid)   to authenticated;
grant execute on function public._user_is_child(uuid)    to authenticated;


-- ============================================================================
--  Row Level Security
-- ============================================================================
alter table public.users        enable row level security;
alter table public.connections  enable row level security;
alter table public.messages     enable row level security;

-- Force RLS even for the table owner — service-role should be the only
-- client that bypasses, and it does so by virtue of the `service_role`
-- JWT claim, not table ownership.
alter table public.users        force row level security;
alter table public.connections  force row level security;
alter table public.messages     force row level security;


-- ─── users policies ─────────────────────────────────────────────────────────
-- A user can always read their own row.
create policy users_self_select on public.users
  for select to authenticated
  using (id = auth.uid());

-- A parent can read their own children's rows.
create policy users_parent_reads_children on public.users
  for select to authenticated
  using (parent_id = auth.uid());

-- Parents can update their children's language_preference (and status fields
-- in future migrations); children can update their own row. Tightened by
-- a column-level grant pattern in the application layer if needed.
create policy users_self_update on public.users
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

create policy users_parent_updates_children on public.users
  for update to authenticated
  using (parent_id = auth.uid())
  with check (parent_id = auth.uid());


-- ─── connections policies ──────────────────────────────────────────────────
-- A child sees connections they participate in.
create policy connections_child_select on public.connections
  for select to authenticated
  using (child_id_1 = auth.uid() or child_id_2 = auth.uid());

-- A parent sees connections involving any of their children.
create policy connections_parent_select on public.connections
  for select to authenticated
  using (
    public.is_parent_of(child_id_1) or
    public.is_parent_of(child_id_2)
  );

-- A child can request a new connection (status must start as 'pending'
-- and the child must be one of the two parties).
create policy connections_child_insert on public.connections
  for insert to authenticated
  with check (
    status = 'pending' and
    (child_id_1 = auth.uid() or child_id_2 = auth.uid())
  );

-- A parent can approve/cancel connections of their children.
create policy connections_parent_update on public.connections
  for update to authenticated
  using (
    public.is_parent_of(child_id_1) or
    public.is_parent_of(child_id_2)
  )
  with check (
    public.is_parent_of(child_id_1) or
    public.is_parent_of(child_id_2)
  );


-- ─── messages policies ─────────────────────────────────────────────────────
-- (1) A child can read their own messages, but ONLY ones with status='approved'.
--     This is the core moderation rule: blocked/flagged messages are
--     invisible to children even when they are the intended recipient.
create policy messages_child_reads_own_approved on public.messages
  for select to authenticated
  using (
    status = 'approved'
    and (sender_id = auth.uid() or receiver_id = auth.uid())
    and public.current_user_role() = 'child'
  );

-- (2) A parent can read EVERY message linked to their child, regardless of
--     status. Parents need to see blocked/flagged messages — that is the
--     whole point of the moderation product.
create policy messages_parent_reads_childs_messages on public.messages
  for select to authenticated
  using (
    public.is_parent_of(sender_id) or
    public.is_parent_of(receiver_id)
  );

-- (3) A child can insert messages they send, but status MUST start as
--     'flagged'. This is the moderation gate: every new message lands
--     pending-review, and only the service_role (which bypasses RLS)
--     can transition it to 'approved' or 'blocked' after the moderation
--     pipeline runs. Without this restriction, a child could insert
--     `status='approved'` and make the message immediately readable
--     under messages_child_reads_own_approved — a full moderation bypass.
--
--     We also pin receiver_id to a child to prevent a child from sending
--     messages to a parent or other non-child user.
create policy messages_child_insert on public.messages
  for insert to authenticated
  with check (
    sender_id = auth.uid()
    and public.current_user_role() = 'child'
    and status = 'flagged'
    -- Receiver's role lookup MUST go through the SECURITY DEFINER helper.
    -- A direct EXISTS on public.users is RLS-filtered (a child can only
    -- see their own users row via users_self_select), so it would always
    -- return nothing and deny every legitimate child→child insert.
    and coalesce(public._user_is_child(receiver_id), false)
  );

-- NOTE: there is intentionally no UPDATE or DELETE policy on messages for
-- regular users. Status transitions (e.g. flagged → blocked after parent
-- review) must be performed by service_role, which bypasses RLS. This
-- prevents children from "unblocking" their own moderated messages.


-- ============================================================================
--  Grants
-- ----------------------------------------------------------------------------
--  Supabase exposes a `authenticated` role for signed-in users and `anon`
--  for unauthenticated. We grant CRUD-with-RLS to authenticated only.
-- ============================================================================
grant usage on schema public to authenticated;
-- Users: SELECT and INSERT (the latter is gated by absence of an INSERT
-- RLS policy — only service_role can actually insert) plus column-level
-- UPDATE on `language_preference` ONLY. This is a critical defense:
-- without column scoping, the users_self_update RLS policy would let
-- any child self-promote to role='parent' or rewrite their own
-- parent_id, completely subverting the parental-visibility model. With
-- this grant, neither children nor parents can mutate `role` or
-- `parent_id` from a normal session — those columns are reserved for
-- service_role workflows (account creation, admin reassignment) which
-- bypass these grants. The users_protect_parent_role_trg trigger is
-- still in place as defense-in-depth for service_role itself.
grant select, insert         on public.users        to authenticated;
grant update (language_preference) on public.users  to authenticated;
-- Connections: SELECT and INSERT freely, but UPDATE is restricted to the
-- `status` column only. Without this column-level grant, the
-- connections_parent_update RLS policy would allow a parent to rewrite
-- child_id_1/child_id_2 — effectively redirecting a connection to
-- arbitrary children — bypassing the original consent workflow. The
-- only legitimate parent action on a connection is approve/deny, which
-- is a status change.
grant select, insert         on public.connections  to authenticated;
grant update (status)        on public.connections  to authenticated;
grant select, insert         on public.messages     to authenticated;
