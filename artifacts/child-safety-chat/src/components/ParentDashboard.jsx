import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import { io } from "socket.io-client";

// Socket endpoint resolution mirrors ChildChat: VITE_SOCKET_URL when set,
// otherwise same-origin "/" so the connection rides whatever proxy fronts
// the app. Module-level so the identity is stable across re-renders and
// the high-priority effect doesn't churn its connection.
const DEFAULT_SOCKET_URL = (import.meta?.env?.VITE_SOCKET_URL) ?? "/";

// ─── ParentDashboard ────────────────────────────────────────────────────────
// Two-section dashboard for parent users:
//   1. Pending Connections — child↔child connection requests visible to
//      this parent via RLS. Approve/Deny buttons.
//   2. AI Alerts — the parent's children's messages flagged or blocked
//      by the moderation pipeline. Bilingual messages render with the
//      original (Arabic, RTL) and English translation side-by-side.
//
// Reads come straight from Supabase. Row Level Security from schema.sql
// already restricts what this parent can see, so no client-side
// filtering by parentId is required for security — only for UX. We
// still pass `parentId` so the component can show "Welcome, ..." style
// context and so any future endpoint-based action can attach it.
//
// Approve → Supabase update (RLS + column-level GRANT UPDATE(status)
//           authorize this).
// Deny    → backend endpoint (`POST /api/connections/:id/deny`) that
//           runs as service_role; the parent's session lacks DELETE
//           grant on connections, by design.
// ────────────────────────────────────────────────────────────────────────────

// Vite-injected env. Falls back to undefined when unconfigured; we
// surface a friendly setup banner in that case rather than crashing.
const SUPABASE_URL = import.meta?.env?.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta?.env?.VITE_SUPABASE_ANON_KEY;
const API_BASE_URL =
  import.meta?.env?.VITE_API_BASE_URL?.replace(/\/$/, "") ?? "/api";

// Cache one client per (url, key) pair so re-mounts don't open new
// auth/realtime sockets every time.
const clientCache = new Map();
function getSupabase(url, key) {
  if (!url || !key) return null;
  const cacheKey = `${url}|${key}`;
  if (!clientCache.has(cacheKey)) {
    clientCache.set(cacheKey, createClient(url, key, {
      auth: { persistSession: true, autoRefreshToken: true },
    }));
  }
  return clientCache.get(cacheKey);
}

// Backend deny helper. Parents lack DELETE grant on `public.connections`
// by design (schema.sql column-level GRANT only covers UPDATE(status)),
// so we route deny through a service_role endpoint.
async function denyConnectionRequest(connectionId) {
  const res = await fetch(
    `${API_BASE_URL}/connections/${encodeURIComponent(connectionId)}/deny`,
    { method: "POST", headers: { "Content-Type": "application/json" } },
  );
  if (!res.ok) {
    // Mirror api.js's UI-safe message convention.
    const fallback = "Couldn't deny that request. Please try again.";
    let msg = fallback;
    try {
      const body = await res.json();
      if (typeof body?.message === "string" && body.message.length < 200 && !/\n|at\s+\w/.test(body.message)) {
        msg = body.message;
      }
    } catch {}
    throw new Error(msg);
  }
}

// Detect any Arabic-script codepoint. Used to drive `dir="rtl"`.
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const isArabic = (s) => typeof s === "string" && ARABIC_RE.test(s);

// Module-level capability flag. Starts optimistic. The first time a
// SELECT including translation columns fails with an "undefined column"
// error from PostgREST (code 42703 / message containing "column ... does
// not exist"), we flip this to false and never request those columns
// again — avoiding a wasteful double round-trip on every refetch.
let supportsTranslationColumns = true;

// Heuristic: did this PostgREST error come from a missing column?
function isMissingColumnError(err) {
  if (!err) return false;
  if (err.code === "42703") return true;
  const msg = (err.message || "").toLowerCase();
  return msg.includes("column") && msg.includes("does not exist");
}

// Read a translation off whatever field name the moderation pipeline
// happens to use. Defensive on shape — we don't know yet which exact
// schema column will land.
function pickTranslation(msg) {
  const candidates = [
    msg?.english_translation,
    msg?.translation_en,
    msg?.translated_content,
    msg?.translation,
  ];
  for (const t of candidates) {
    if (typeof t === "string" && t.trim().length > 0) return t.trim();
  }
  return null;
}

export default function ParentDashboard({
  parentId,
  supabaseUrl = SUPABASE_URL,
  supabaseAnonKey = SUPABASE_ANON_KEY,
}) {
  const supabase = useMemo(
    () => getSupabase(supabaseUrl, supabaseAnonKey),
    [supabaseUrl, supabaseAnonKey],
  );

  // Mounted guard for async fetch handlers — same pattern as ChildChat.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  if (!supabase) {
    return (
      <div className="p-6">
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-semibold">Supabase isn't configured.</p>
          <p className="mt-1">
            Set <code className="rounded bg-amber-100 px-1">VITE_SUPABASE_URL</code> and{" "}
            <code className="rounded bg-amber-100 px-1">VITE_SUPABASE_ANON_KEY</code> to enable the parent dashboard.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 p-6">
      <header>
        <h1 className="text-2xl font-bold text-slate-900">Parent Dashboard</h1>
        <p className="mt-1 text-sm text-slate-500">
          Review your child's connection requests and any messages our moderation system flagged.
        </p>
      </header>

      <HighPriorityAlertsBanner parentId={parentId} />

      <PendingConnectionsSection
        supabase={supabase}
        parentId={parentId}
        mountedRef={mountedRef}
      />

      <AiAlertsSection
        supabase={supabase}
        parentId={parentId}
        mountedRef={mountedRef}
      />
    </div>
  );
}

// ─── Section 1: Pending Connections ─────────────────────────────────────────

function PendingConnectionsSection({ supabase, mountedRef }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // Joins both endpoints to users so we can render names. RLS filters
    // to connections involving this parent's children.
    const { data, error } = await supabase
      .from("connections")
      .select(`
        id,
        status,
        created_at,
        child_id_1,
        child_id_2,
        child_1:users!connections_child_id_1_fkey ( id, display_name, language_preference ),
        child_2:users!connections_child_id_2_fkey ( id, display_name, language_preference )
      `)
      .eq("status", "pending")
      .order("created_at", { ascending: false });

    if (!mountedRef.current) return;
    if (error) {
      setError("Couldn't load connection requests. Please refresh.");
      setItems([]);
    } else {
      setItems(data ?? []);
    }
    setLoading(false);
  }, [supabase, mountedRef]);

  useEffect(() => { load(); }, [load]);

  // Live updates: refetch on any insert/update/delete to connections.
  useEffect(() => {
    const channel = supabase
      .channel("parent-dashboard-connections")
      .on("postgres_changes", { event: "*", schema: "public", table: "connections" }, () => {
        load();
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [supabase, load]);

  const approve = useCallback(async (id) => {
    setBusyId(id);
    setError(null);
    // RLS + the column-level GRANT UPDATE(status) on connections
    // restrict this to flipping `status` only. Parents cannot rewrite
    // child_id_1/child_id_2 even if they tried.
    const { error } = await supabase
      .from("connections")
      .update({ status: "approved" })
      .eq("id", id);
    if (!mountedRef.current) return;
    if (error) setError("Couldn't approve that request. Please try again.");
    setBusyId(null);
  }, [supabase, mountedRef]);

  const deny = useCallback(async (id) => {
    setBusyId(id);
    setError(null);
    try {
      await denyConnectionRequest(id);
    } catch (err) {
      if (mountedRef.current) setError(err.message);
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [mountedRef]);

  return (
    <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      <header className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Pending Connections</h2>
          <p className="text-xs text-slate-500">Friend requests waiting for your review.</p>
        </div>
        <button
          type="button"
          onClick={load}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-200"
        >
          Refresh
        </button>
      </header>

      {error && (
        <div role="alert" className="border-b border-rose-200 bg-rose-50 px-5 py-2 text-sm text-rose-800">
          {error}
        </div>
      )}

      <div className="px-5 py-4">
        {loading ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-slate-500">No pending requests right now.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {items.map((c) => (
              <PendingConnectionRow
                key={c.id}
                connection={c}
                busy={busyId === c.id}
                onApprove={() => approve(c.id)}
                onDeny={() => deny(c.id)}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function PendingConnectionRow({ connection, busy, onApprove, onDeny }) {
  const a = connection.child_1 ?? { id: connection.child_id_1 };
  const b = connection.child_2 ?? { id: connection.child_id_2 };
  const aName = a.display_name ?? shortId(a.id);
  const bName = b.display_name ?? shortId(b.id);
  return (
    <li className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="text-sm text-slate-800">
        <span className="font-medium">{aName}</span>
        <span className="mx-2 text-slate-400">↔</span>
        <span className="font-medium">{bName}</span>
        <p className="text-xs text-slate-500">
          Requested {formatRelative(connection.created_at)}
        </p>
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onDeny}
          disabled={busy}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-rose-200 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Deny
        </button>
        <button
          type="button"
          onClick={onApprove}
          disabled={busy}
          className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-300 disabled:cursor-not-allowed disabled:bg-emerald-300"
        >
          {busy ? "…" : "Approve"}
        </button>
      </div>
    </li>
  );
}

// ─── Section 2: AI Alerts ───────────────────────────────────────────────────

function AiAlertsSection({ supabase, mountedRef }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);

    const baseColumns = `
      id, sender_id, receiver_id, content, status, created_at,
      sender:users!messages_sender_id_fkey ( id, display_name, language_preference ),
      receiver:users!messages_receiver_id_fkey ( id, display_name, language_preference )
    `;
    const withTranslations = `
      ${baseColumns},
      english_translation, translation_en, translated_content, translation
    `;

    // Under_Review is included alongside the AI-tier statuses so a parent
    // who arrives at the dashboard AFTER the high_priority_alert socket
    // push has fired (or after a push failure) still sees the human-flagged
    // report row. Without this inclusion, a missed socket push on the
    // /api/report path would leave the parent unable to see the incident
    // by polling — the very gap the report system exists to close.
    const runQuery = (selectExpr) =>
      supabase
        .from("messages")
        .select(selectExpr)
        .in("status", ["flagged", "blocked", "Under_Review"])
        .order("created_at", { ascending: false })
        .limit(100);

    // First attempt: include translation columns iff we still believe
    // they exist. Past mounts may have already determined they don't.
    let { data, error } = await runQuery(
      supportsTranslationColumns ? withTranslations : baseColumns,
    );

    // Surgical fallback: retry without translation columns ONLY when
    // the error is specifically "column does not exist". Latch the
    // capability flag so we never request them again this session.
    if (error && supportsTranslationColumns && isMissingColumnError(error)) {
      supportsTranslationColumns = false;
      ({ data, error } = await runQuery(baseColumns));
    }

    if (!mountedRef.current) return;
    if (error) {
      setError("Couldn't load alerts. Please refresh.");
      setItems([]);
    } else {
      setItems(data ?? []);
    }
    setLoading(false);
  }, [supabase, mountedRef]);

  useEffect(() => { load(); }, [load]);

  // Live updates for new flags / blocks.
  useEffect(() => {
    const channel = supabase
      .channel("parent-dashboard-messages")
      .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, () => {
        load();
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [supabase, load]);

  return (
    <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      <header className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">AI Alerts</h2>
          <p className="text-xs text-slate-500">Messages our moderation system flagged or blocked.</p>
        </div>
        <button
          type="button"
          onClick={load}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-200"
        >
          Refresh
        </button>
      </header>

      {error && (
        <div role="alert" className="border-b border-rose-200 bg-rose-50 px-5 py-2 text-sm text-rose-800">
          {error}
        </div>
      )}

      <div className="px-5 py-4">
        {loading ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-slate-500">No alerts. Everything looks fine.</p>
        ) : (
          <ul className="space-y-3">
            {items.map((m) => <AlertCard key={m.id} message={m} />)}
          </ul>
        )}
      </div>
    </section>
  );
}

function AlertCard({ message }) {
  const original = typeof message.content === "string" ? message.content : "";
  const translation = pickTranslation(message);
  const originalRtl = isArabic(original);
  const senderName = message.sender?.display_name ?? shortId(message.sender_id);
  const receiverName = message.receiver?.display_name ?? shortId(message.receiver_id);

  const statusTone =
    message.status === "blocked"
      ? "bg-rose-100 text-rose-800"
      : message.status === "Under_Review"
      ? "bg-fuchsia-100 text-fuchsia-800"
      : "bg-amber-100 text-amber-800";

  return (
    <li className="rounded-xl border border-slate-200 bg-slate-50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-600">
          <span className="font-medium text-slate-800">{senderName}</span>
          <span className="mx-1 text-slate-400">→</span>
          <span className="font-medium text-slate-800">{receiverName}</span>
          <span className="mx-2 text-slate-300">·</span>
          <span>{formatRelative(message.created_at)}</span>
        </p>
        <span className={"rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide " + statusTone}>
          {message.status}
        </span>
      </div>

      {translation ? (
        // Bilingual: original + English translation side-by-side.
        // Each pane carries its own `dir` so RTL/LTR layout is correct
        // independently.
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div
            dir={originalRtl ? "rtl" : "ltr"}
            lang={originalRtl ? "ar" : undefined}
            className="rounded-lg border border-slate-200 bg-white p-3"
          >
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              Original
            </p>
            <p className="whitespace-pre-wrap break-words text-sm text-slate-900">
              {original}
            </p>
          </div>
          <div dir="ltr" lang="en" className="rounded-lg border border-slate-200 bg-white p-3">
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
              English Translation
            </p>
            <p className="whitespace-pre-wrap break-words text-sm text-slate-900">
              {translation}
            </p>
          </div>
        </div>
      ) : (
        <div
          dir={originalRtl ? "rtl" : "ltr"}
          lang={originalRtl ? "ar" : undefined}
          className="mt-3 rounded-lg border border-slate-200 bg-white p-3"
        >
          <p className="whitespace-pre-wrap break-words text-sm text-slate-900">
            {original}
          </p>
        </div>
      )}
    </li>
  );
}

// ─── High-priority real-time alerts ─────────────────────────────────────────
// Subscribes the parent's dashboard to the api-server's Socket.io stream and
// surfaces incoming `high_priority_alert` events at the top of the page.
//
// Wiring contract with the backend (see api-server/src/routes/report.ts):
//   - The parent socket joins room `parent:<parentId>` on connect.
//   - The /api/report route emits `high_priority_alert` to that room with
//     a JSON payload containing the offending message metadata, the
//     reporter's reason, and a frozen 5-message conversation snapshot.
//
// Design decisions worth noting:
//   - We do NOT collapse this into the existing `AiAlertsSection`. AI flags
//     and human reports are different signals: a flag is "the model thinks
//     this might be bad", a report is "a human has explicitly escalated".
//     They warrant different visual urgency and different review flows.
//   - Alerts accumulate in component state (newest first) and the parent
//     dismisses them one-by-one. We deliberately do NOT auto-dismiss on a
//     timer — child-safety alerts should persist until the parent has
//     actually seen and acknowledged them.
//   - The socket connection is independent of the supabase-realtime channels
//     above. If the socket transport fails, the underlying messages.status
//     flip will still surface in `AiAlertsSection` via supabase realtime;
//     the parent loses the rich snapshot but not the alert itself.
function HighPriorityAlertsBanner({ parentId, socketUrl = DEFAULT_SOCKET_URL }) {
  const [alerts, setAlerts] = useState([]);

  useEffect(() => {
    if (!parentId) return undefined;

    const socket = io(socketUrl, {
      autoConnect: true,
      transports: ["websocket", "polling"],
    });

    const room = `parent:${parentId}`;

    // Re-join on every (re)connect so we recover from transport drops.
    // join_room is idempotent server-side, so emitting on a fresh connect
    // is safe even if the prior socket session was clean-disconnected.
    const handleConnect = () => {
      socket.emit("join_room", { room });
    };

    const handleAlert = (payload) => {
      // Defensive shape check — server is trusted but the wire is not.
      if (!payload || typeof payload !== "object") return;
      const reportId = typeof payload.report_id === "string" ? payload.report_id : null;
      // Dedupe by report_id so a server-side retry doesn't render twice.
      setAlerts((prev) => {
        if (reportId && prev.some((a) => a.report_id === reportId)) return prev;
        return [{ ...payload, _receivedAt: Date.now() }, ...prev];
      });
    };

    socket.on("connect", handleConnect);
    socket.on("high_priority_alert", handleAlert);

    return () => {
      socket.off("connect", handleConnect);
      socket.off("high_priority_alert", handleAlert);
      socket.disconnect();
    };
  }, [parentId, socketUrl]);

  const dismiss = useCallback((reportId, receivedAt) => {
    setAlerts((prev) =>
      prev.filter((a) => a.report_id !== reportId || a._receivedAt !== receivedAt),
    );
  }, []);

  if (alerts.length === 0) return null;

  return (
    <section
      role="alert"
      aria-live="assertive"
      className="rounded-2xl border-2 border-rose-400 bg-rose-50 shadow-md"
    >
      <header className="flex items-center justify-between border-b-2 border-rose-300 bg-rose-100 px-5 py-3">
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
            High Priority
          </span>
          <h2 className="text-base font-semibold text-rose-900">
            {alerts.length === 1
              ? "Your child reported a message"
              : `${alerts.length} messages reported by your child`}
          </h2>
        </div>
      </header>

      <ul className="divide-y divide-rose-200">
        {alerts.map((a) => (
          <HighPriorityAlertCard
            key={`${a.report_id ?? "unknown"}:${a._receivedAt}`}
            alert={a}
            onDismiss={() => dismiss(a.report_id, a._receivedAt)}
          />
        ))}
      </ul>
    </section>
  );
}

function HighPriorityAlertCard({ alert, onDismiss }) {
  const snapshot = Array.isArray(alert.context_snapshot) ? alert.context_snapshot : [];
  const reportedId = alert.message_id;

  return (
    <li className="px-5 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="text-sm text-rose-900">
          <p className="font-semibold">Reason from reporter:</p>
          <p className="mt-0.5 whitespace-pre-wrap break-words text-rose-800">
            {typeof alert.reason === "string" ? alert.reason : "(no reason)"}
          </p>
          <p className="mt-1 text-xs text-rose-700">
            Reported {formatRelative(alert.reported_at)}
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="shrink-0 rounded-lg border border-rose-300 bg-white px-3 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 focus:outline-none focus:ring-2 focus:ring-rose-300"
        >
          Dismiss
        </button>
      </div>

      {snapshot.length > 0 && (
        <div className="mt-3 rounded-lg border border-rose-200 bg-white p-3">
          <p className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-rose-500">
            Conversation context (last {snapshot.length})
          </p>
          <ul className="space-y-2">
            {snapshot.map((m) => {
              const content = typeof m?.content === "string" ? m.content : "";
              const rtl = isArabic(content);
              const isReported = m?.id && m.id === reportedId;
              return (
                <li
                  key={m?.id ?? Math.random()}
                  className={
                    "rounded-md border p-2 text-sm " +
                    (isReported
                      ? "border-rose-400 bg-rose-50 text-rose-900"
                      : "border-slate-200 bg-slate-50 text-slate-800")
                  }
                >
                  <div className="flex items-center justify-between text-[10px] uppercase tracking-wide text-slate-500">
                    <span>{shortId(m?.sender_id)} → {shortId(m?.receiver_id)}</span>
                    <span>
                      {isReported && (
                        <span className="mr-2 rounded bg-rose-600 px-1.5 py-0.5 font-bold text-white">
                          REPORTED
                        </span>
                      )}
                      {formatRelative(m?.created_at)}
                    </span>
                  </div>
                  <p
                    dir={rtl ? "rtl" : "ltr"}
                    lang={rtl ? "ar" : undefined}
                    className="mt-1 whitespace-pre-wrap break-words"
                  >
                    {content}
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </li>
  );
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function shortId(id) {
  if (typeof id !== "string") return "—";
  return id.slice(0, 8);
}

function formatRelative(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const seconds = Math.floor((Date.now() - d.getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString();
}
