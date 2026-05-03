import type { Server as HttpServer } from "node:http";
import { Server as SocketIOServer, type Socket } from "socket.io";
import { processMessage, type ProcessMessageResult } from "./process-message";
import { logger } from "./logger";

// ─── Wire protocol ──────────────────────────────────────────────────────────
// Inbound (client → server) events
//   join_room(room: string, ack?)
//     Joins the socket into a chat room. Idempotent.
//   send_message(payload, ack?)
//     payload: { room, text, senderId?, connectionId? }
//     The server runs the moderation engine (processMessage). The original
//     message is broadcast to the room as `receive_message` ONLY when the
//     engine returns status === "Safe" (the strictest interpretation of
//     "approved" — Questionable and Unsafe are both blocked, which is the
//     correct default for a child-safety chat). The sender always receives
//     a `message_status` event so the client knows what happened.
//
// Outbound (server → client) events
//   joined({ room })                       → sent only to the joining socket
//   receive_message({ room, senderId?, text, sentiment, status })
//                                          → broadcast to all sockets in `room`
//                                            (including the sender)
//   message_status({ approved, status, reason?, suggested_text?, sentiment,
//                    flags, room, original_text })
//                                          → sent only to the sender
//   error_event({ code, message })         → sent only to the sender on bad
//                                            payloads or engine failures

export interface JoinRoomPayload {
  room?: unknown;
}

export interface SendMessagePayload {
  room?: unknown;
  text?: unknown;
  senderId?: unknown;
  connectionId?: unknown;
}

export interface ReceiveMessagePayload {
  room: string;
  senderId?: string;
  text: string;
  sentiment: ProcessMessageResult["sentiment"];
  status: ProcessMessageResult["status"];
}

export interface MessageStatusPayload {
  approved: boolean;
  status: ProcessMessageResult["status"];
  sentiment: ProcessMessageResult["sentiment"];
  flags: ProcessMessageResult["flags"];
  room: string;
  original_text: string;
  reason?: string;
  suggested_text?: string | null;
}

export interface AttachSocketServerOptions {
  // CORS origins for the websocket handshake. Mirrors the Express `cors()`
  // default which allows all origins. Tighten in production.
  corsOrigin?: string | string[] | boolean;
  // Path the socket server is served on. Defaults to socket.io's default
  // ("/socket.io"). The shared proxy routes traffic to this artifact via the
  // `/api` prefix configured in artifact.toml, so clients should connect with
  // path "/api/socket.io" when going through the proxy. Direct port access
  // (development only) uses the default path.
  path?: string;
}

// "Approved" maps to Safe only. Questionable / Unsafe are blocked.
function isApproved(status: ProcessMessageResult["status"]): boolean {
  return status === "Safe";
}

// Maximum length of a single chat message we'll forward to the engine.
// Long-form input would inflate Anthropic costs/latency and could be used to
// stall the event loop with regex scans. The existing REST routes don't cap
// this either, but socket clients are anonymous so we apply a stricter limit
// at the edge.
const MAX_TEXT_LENGTH = 2000;

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function emitError(socket: Socket, code: string, message: string) {
  socket.emit("error_event", { code, message });
}

function registerJoinRoom(socket: Socket) {
  socket.on(
    "join_room",
    (payload: JoinRoomPayload | string, ack?: (response: unknown) => void) => {
      const room =
        typeof payload === "string" ? payload : asString(payload?.room);

      if (!room) {
        const msg = "join_room requires a non-empty `room` string";
        emitError(socket, "INVALID_PAYLOAD", msg);
        if (typeof ack === "function") ack({ ok: false, error: msg });
        return;
      }

      socket.join(room);
      socket.emit("joined", { room });
      logger.info({ socketId: socket.id, room }, "socket_joined_room");
      if (typeof ack === "function") ack({ ok: true, room });
    },
  );
}

function registerSendMessage(socket: Socket, _io: SocketIOServer) {
  socket.on(
    "send_message",
    async (
      payload: SendMessagePayload,
      ack?: (response: unknown) => void,
    ) => {
      const room = asString(payload?.room);
      const text = asString(payload?.text);
      const senderId = asString(payload?.senderId);
      const connectionId = asString(payload?.connectionId);

      if (!room || !text) {
        const msg =
          "send_message requires non-empty `room` and `text` string fields";
        emitError(socket, "INVALID_PAYLOAD", msg);
        if (typeof ack === "function") ack({ ok: false, error: msg });
        return;
      }

      if (text.length > MAX_TEXT_LENGTH) {
        const msg = `text exceeds maximum length of ${MAX_TEXT_LENGTH} characters`;
        emitError(socket, "PAYLOAD_TOO_LARGE", msg);
        if (typeof ack === "function") ack({ ok: false, error: msg });
        return;
      }

      // Authorization: a client must have explicitly joined the room before
      // we'll process a send_message for it. Without this check, anyone who
      // discovers a room id could push messages into it (and pay the engine
      // cost on our dime).
      if (!socket.rooms.has(room)) {
        const msg = `socket has not joined room "${room}"`;
        emitError(socket, "NOT_IN_ROOM", msg);
        if (typeof ack === "function") ack({ ok: false, error: msg });
        return;
      }

      let result: ProcessMessageResult;
      try {
        result = await processMessage(text, senderId, connectionId);
      } catch (err) {
        logger.error({ err, room, senderId }, "socket_engine_failure");
        emitError(socket, "ENGINE_ERROR", "Moderation engine failed");
        if (typeof ack === "function")
          ack({ ok: false, error: "ENGINE_ERROR" });
        return;
      }

      const approved = isApproved(result.status);

      const statusPayload: MessageStatusPayload = {
        approved,
        status: result.status,
        sentiment: result.sentiment,
        flags: result.flags,
        room,
        original_text: text,
      };
      if (!approved) {
        statusPayload.reason = `Message classified as ${result.status} and was not delivered.`;
        statusPayload.suggested_text = result.suggested_text;
      }
      socket.emit("message_status", statusPayload);

      if (approved) {
        const broadcast: ReceiveMessagePayload = {
          room,
          text,
          sentiment: result.sentiment,
          status: result.status,
        };
        if (senderId) broadcast.senderId = senderId;
        // Exclude the sender from the broadcast — they already received a
        // message_status with approved:true and the original_text, which
        // serves as their confirmation. Echoing receive_message back would
        // cause duplicate renders unless the client dedupes by id.
        socket.to(room).emit("receive_message", broadcast);
        logger.info(
          { socketId: socket.id, room, senderId, status: result.status },
          "socket_message_broadcast",
        );
      } else {
        logger.warn(
          {
            socketId: socket.id,
            room,
            senderId,
            status: result.status,
            flags: result.flags,
          },
          "socket_message_blocked",
        );
      }

      if (typeof ack === "function") {
        ack({
          ok: true,
          approved,
          status: result.status,
          flags: result.flags,
        });
      }
    },
  );
}

// ─── Module-level handle for routes that need to push events ───────────────
// HTTP routes that want to emit (e.g. the /report route emitting a
// high_priority_alert into a parent's room) reach the io instance through
// `getIo()` below. We deliberately keep this as a module-private cache
// instead of an exported mutable binding so callers cannot accidentally
// reassign it.
//
// Returns null when called before attachSocketServer (boot order, tests). The
// route MUST treat null as "no socket available" and degrade gracefully —
// the database update is the source of truth; the realtime push is a
// best-effort UX accelerator. We never want a missing socket to fail an
// otherwise-successful report.
let cachedIo: SocketIOServer | null = null;

export function getIo(): SocketIOServer | null {
  return cachedIo;
}

export function attachSocketServer(
  httpServer: HttpServer,
  options: AttachSocketServerOptions = {},
): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: options.corsOrigin ?? true,
      credentials: true,
    },
    ...(options.path ? { path: options.path } : {}),
  });
  cachedIo = io;

  io.on("connection", (socket) => {
    logger.info(
      { socketId: socket.id, addr: socket.handshake.address },
      "socket_connected",
    );

    registerJoinRoom(socket);
    registerSendMessage(socket, io);

    socket.on("disconnect", (reason) => {
      logger.info({ socketId: socket.id, reason }, "socket_disconnected");
    });
  });

  return io;
}
