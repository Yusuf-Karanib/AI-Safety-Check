import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io } from "socket.io-client";
import { sendMessage, ApiError } from "../services/api.js";

// ─── ChildChat ──────────────────────────────────────────────────────────────
// Real-time chat UI for a child user. Wires up:
//   1. A Socket.io connection that pushes incoming `message` events into
//      the local feed.
//   2. A send form that calls the `sendMessage` API service.
//   3. A "polite alternative" forced-choice modal: if the server's
//      moderation pipeline returns `polite_alternative` in the response,
//      we DO NOT post the original message. Instead the user is locked
//      into the modal and must explicitly click "Accept Suggestion" (we
//      then send the suggested rewrite) or "Cancel" (we put the original
//      text back in the input so they can edit). No escape-key, no
//      backdrop dismiss — per spec, the user must make an active choice.
// ────────────────────────────────────────────────────────────────────────────

// Resolve the socket endpoint. In a Vite app this is set via
// `VITE_SOCKET_URL`; defaults to "/" so the connection is same-origin
// and rides whatever proxy is in front of the app.
const DEFAULT_SOCKET_URL =
  (import.meta?.env?.VITE_SOCKET_URL) ?? "/";

// Strict two-party filter: accept a message ONLY if it belongs to the
// (senderId ↔ receiverId) pair in either direction. Defined at module
// scope so its identity is stable across renders — otherwise the
// `useEffect` that depends on it would tear down and reconnect the
// socket on every render, dropping messages and churning connections.
const defaultMessageFilter = (msg, ctx) => {
  if (!msg) return false;
  const a = ctx.senderId;
  const b = ctx.receiverId;
  return (
    (msg.senderId === a && msg.receiverId === b) ||
    (msg.senderId === b && msg.receiverId === a)
  );
};

export default function ChildChat({
  senderId,
  receiverId,
  socketUrl = DEFAULT_SOCKET_URL,
  // Lets the host page override the inbound filter. Default is a
  // strict two-party match so messages from other conversations can
  // never leak into this UI.
  messageFilter = defaultMessageFilter,
}) {
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [connected, setConnected] = useState(false);

  // When non-null, the suggestion modal is open and the input is locked.
  // Shape: { original: string, suggestion: string }.
  const [pendingSuggestion, setPendingSuggestion] = useState(null);

  const socketRef = useRef(null);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const acceptBtnRef = useRef(null);
  // Tracks whether the component is still mounted. Async send paths
  // check this before touching state to avoid post-unmount setState
  // warnings and stale renders.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Stable ctx for the filter callback so the socket effect doesn't
  // tear down on every render.
  const filterCtx = useMemo(() => ({ senderId, receiverId }), [senderId, receiverId]);

  // ── Socket lifecycle ─────────────────────────────────────────────
  useEffect(() => {
    const socket = io(socketUrl, {
      autoConnect: true,
      // Send the user id so the backend can route messages without us
      // having to subscribe to a room manually. The backend is free to
      // ignore this and use its own auth.
      auth: { senderId },
      transports: ["websocket", "polling"],
    });
    socketRef.current = socket;

    const handleConnect = () => {
      setConnected(true);
      setError(null);
    };
    const handleDisconnect = () => setConnected(false);
    const handleConnectError = () => {
      setConnected(false);
      setError("Couldn't connect to chat. Trying again…");
    };
    const handleMessage = (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (!messageFilter(msg, filterCtx)) return;
      setMessages((prev) => {
        // Dedupe by id so we don't double-render a message we already
        // optimistically rendered after a successful send.
        if (msg.id && prev.some((m) => m.id === msg.id)) return prev;
        return [...prev, msg];
      });
    };

    socket.on("connect", handleConnect);
    socket.on("disconnect", handleDisconnect);
    socket.on("connect_error", handleConnectError);
    socket.on("message", handleMessage);

    return () => {
      socket.off("connect", handleConnect);
      socket.off("disconnect", handleDisconnect);
      socket.off("connect_error", handleConnectError);
      socket.off("message", handleMessage);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [socketUrl, senderId, messageFilter, filterCtx]);

  // ── Auto-scroll to newest message ────────────────────────────────
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // ── When the modal opens, move focus into it for a11y ────────────
  useEffect(() => {
    if (pendingSuggestion) {
      acceptBtnRef.current?.focus();
    } else {
      // Returning focus to the input feels right after the user
      // resolves the modal one way or the other.
      inputRef.current?.focus();
    }
  }, [pendingSuggestion]);

  // ── Send pipeline ────────────────────────────────────────────────
  const doSend = useCallback(
    async (text) => {
      setSending(true);
      setError(null);
      try {
        const res = await sendMessage(text, senderId, receiverId);
        if (!mountedRef.current) return { sent: false };

        // Forced-choice intercept. The backend has decided the message
        // needs a softer rewording; do NOT post the original.
        if (res && typeof res.polite_alternative === "string" && res.polite_alternative.trim()) {
          setPendingSuggestion({
            original: text,
            suggestion: res.polite_alternative.trim(),
          });
          return { sent: false };
        }

        // Optimistically append our own message. The socket may also
        // echo it back; the dedupe-by-id check above prevents double
        // rendering when the server includes an `id` in the response.
        setMessages((prev) => [
          ...prev,
          {
            id: res?.id ?? `local-${Date.now()}`,
            senderId,
            receiverId,
            content: text,
            status: res?.status ?? "flagged",
            createdAt: new Date().toISOString(),
            local: true,
          },
        ]);
        setDraft("");
        return { sent: true };
      } catch (err) {
        if (!mountedRef.current) return { sent: false };
        setError(err instanceof ApiError ? err.userMessage : "Couldn't send. Please try again.");
        return { sent: false };
      } finally {
        if (mountedRef.current) setSending(false);
      }
    },
    [senderId, receiverId],
  );

  const handleSubmit = (e) => {
    e.preventDefault();
    if (sending || pendingSuggestion) return;
    const text = draft.trim();
    if (!text) return;
    doSend(text);
  };

  // ── Modal handlers ───────────────────────────────────────────────
  const acceptSuggestion = useCallback(async () => {
    if (!pendingSuggestion) return;
    const suggestion = pendingSuggestion.suggestion;
    setPendingSuggestion(null);
    setDraft("");
    await doSend(suggestion);
  }, [pendingSuggestion, doSend]);

  const cancelSuggestion = useCallback(() => {
    if (!pendingSuggestion) return;
    // Hand the user back their original wording so they can edit it.
    setDraft(pendingSuggestion.original);
    setPendingSuggestion(null);
  }, [pendingSuggestion]);

  // Per spec, the modal cannot be dismissed by Escape or backdrop
  // click — the user MUST pick Accept or Cancel.
  const onModalKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  // ── Render ───────────────────────────────────────────────────────
  const inputDisabled = sending || Boolean(pendingSuggestion);

  return (
    <div className="flex h-full w-full flex-col bg-slate-50">
      {/* Header */}
      <header className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Chat</h2>
          <p className="text-xs text-slate-500">Messages are reviewed to keep things friendly.</p>
        </div>
        <span
          className={
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium " +
            (connected ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700")
          }
          aria-live="polite"
        >
          <span
            className={
              "h-2 w-2 rounded-full " + (connected ? "bg-emerald-500" : "bg-amber-500")
            }
          />
          {connected ? "Connected" : "Connecting…"}
        </span>
      </header>

      {/* Message feed */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-4 py-4"
        aria-live="polite"
        aria-label="Chat messages"
      >
        {messages.length === 0 ? (
          <p className="mt-12 text-center text-sm text-slate-400">
            No messages yet. Say hi!
          </p>
        ) : (
          <ul className="space-y-2">
            {messages.map((m) => (
              <MessageBubble key={m.id} message={m} isMine={m.senderId === senderId} />
            ))}
          </ul>
        )}
      </div>

      {/* Error banner */}
      {error && (
        <div
          role="alert"
          className="border-t border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-800"
        >
          {error}
        </div>
      )}

      {/* Composer */}
      <form
        onSubmit={handleSubmit}
        className="flex items-end gap-2 border-t border-slate-200 bg-white px-4 py-3"
      >
        <label htmlFor="chat-input" className="sr-only">
          Type a message
        </label>
        <textarea
          id="chat-input"
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends; Shift+Enter = newline (standard chat UX).
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSubmit(e);
            }
          }}
          placeholder={pendingSuggestion ? "Resolve the suggestion above…" : "Type a message…"}
          rows={1}
          maxLength={2000}
          disabled={inputDisabled}
          className="block max-h-32 min-h-[2.5rem] flex-1 resize-y rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-200 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
        />
        <button
          type="submit"
          disabled={inputDisabled || draft.trim().length === 0}
          className="inline-flex items-center justify-center rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:ring-offset-1 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          {sending ? "Sending…" : "Send"}
        </button>
      </form>

      {/* Polite-alternative modal — forced choice. */}
      {pendingSuggestion && (
        <SuggestionModal
          original={pendingSuggestion.original}
          suggestion={pendingSuggestion.suggestion}
          onAccept={acceptSuggestion}
          onCancel={cancelSuggestion}
          onKeyDown={onModalKeyDown}
          acceptBtnRef={acceptBtnRef}
          busy={sending}
        />
      )}
    </div>
  );
}

// ─── Subcomponents ──────────────────────────────────────────────────────────

function MessageBubble({ message, isMine }) {
  const tone = isMine
    ? "ml-auto bg-indigo-600 text-white"
    : "mr-auto bg-white text-slate-900 border border-slate-200";
  return (
    <li className={"max-w-[75%] rounded-2xl px-3.5 py-2 shadow-sm " + tone}>
      <p className="whitespace-pre-wrap break-words text-sm">{message.content}</p>
      {message.status && message.status !== "approved" && (
        <p
          className={
            "mt-1 text-[10px] uppercase tracking-wide " +
            (isMine ? "text-indigo-200" : "text-slate-400")
          }
        >
          {message.status}
        </p>
      )}
    </li>
  );
}

function SuggestionModal({ original, suggestion, onAccept, onCancel, onKeyDown, acceptBtnRef, busy }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="suggestion-title"
      aria-describedby="suggestion-body"
      onKeyDown={onKeyDown}
      // Backdrop click does NOTHING — the user must press one of the
      // two buttons. We deliberately don't wire onClick here.
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
    >
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
        <h3 id="suggestion-title" className="text-lg font-semibold text-slate-900">
          A friendlier way to say this?
        </h3>
        <p id="suggestion-body" className="mt-1 text-sm text-slate-600">
          We paused your message because it might come across as unkind. Here's a friendlier
          version you can send instead.
        </p>

        <dl className="mt-4 space-y-3">
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">
              You typed
            </dt>
            <dd className="mt-1 rounded-lg bg-slate-100 p-3 text-sm text-slate-700">
              {original}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-emerald-600">
              Suggested
            </dt>
            <dd className="mt-1 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-900">
              {suggestion}
            </dd>
          </div>
        </dl>

        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm transition hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            ref={acceptBtnRef}
            type="button"
            onClick={onAccept}
            disabled={busy}
            className="inline-flex items-center justify-center rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:ring-offset-1 disabled:cursor-not-allowed disabled:bg-indigo-300"
          >
            {busy ? "Sending…" : "Accept Suggestion"}
          </button>
        </div>
      </div>
    </div>
  );
}
