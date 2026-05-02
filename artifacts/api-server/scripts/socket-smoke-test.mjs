// Two-client smoke test for the socket-server.
//
// Runs against localhost:8080 directly (the dev port) since the shared proxy
// at :80 may not always proxy websocket upgrades cleanly in this environment.
// The handler logic is identical regardless of transport.
//
// Usage: node artifacts/api-server/scripts/socket-smoke-test.mjs

import { io as ioClient } from "socket.io-client";

const URL = process.env.SOCKET_URL || "http://localhost:8080";
const ROOM = `room-${Date.now()}`;

function connect(label) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(URL, { transports: ["websocket"], reconnection: false });
    socket.on("connect", () => {
      console.log(`[${label}] connected id=${socket.id}`);
      resolve(socket);
    });
    socket.on("connect_error", reject);
    setTimeout(() => reject(new Error(`[${label}] connect timeout`)), 5000);
  });
}

function joinRoom(socket, label, room) {
  return new Promise((resolve, reject) => {
    socket.once("joined", (msg) => {
      console.log(`[${label}] joined`, msg);
      resolve(msg);
    });
    socket.emit("join_room", { room }, (ack) => {
      console.log(`[${label}] join_room ack`, ack);
    });
    setTimeout(() => reject(new Error(`[${label}] join timeout`)), 3000);
  });
}

// Collects events of a given name on a socket for `ms` milliseconds, returns array.
function collect(socket, eventName, ms) {
  return new Promise((resolve) => {
    const events = [];
    const handler = (e) => events.push(e);
    socket.on(eventName, handler);
    setTimeout(() => {
      socket.off(eventName, handler);
      resolve(events);
    }, ms);
  });
}

async function runScenario({ label, sender, inRoom, outOfRoom, payload, expect }) {
  console.log(`\n── ${label} ──`);
  console.log(`  sending payload`, payload);

  const senderStatus = collect(sender.socket, "message_status", 8000);
  const senderRecv = collect(sender.socket, "receive_message", 8000);
  const senderError = collect(sender.socket, "error_event", 8000);
  const inRoomRecvs = inRoom.map((o) => collect(o.socket, "receive_message", 8000));
  const outRoomRecvs = outOfRoom.map((o) => collect(o.socket, "receive_message", 8000));

  sender.socket.emit("send_message", payload, (ack) => {
    console.log(`  send_message ack`, ack);
  });

  const all = await Promise.all([
    senderStatus, senderRecv, senderError, ...inRoomRecvs, ...outRoomRecvs,
  ]);
  const statuses = all[0], senderBroadcasts = all[1], errors = all[2];
  const inRoomBroadcasts = all.slice(3, 3 + inRoom.length);
  const outRoomBroadcasts = all.slice(3 + inRoom.length);

  console.log(`  sender message_status:`, statuses);
  console.log(`  sender received own broadcast? ${senderBroadcasts.length}`);
  console.log(`  sender errors:`, errors);
  inRoom.forEach((o, i) => console.log(`  IN-ROOM ${o.label}: ${inRoomBroadcasts[i].length} broadcast(s)`));
  outOfRoom.forEach((o, i) => console.log(`  OUT-OF-ROOM ${o.label}: ${outRoomBroadcasts[i].length} broadcast(s)`));

  let pass = true;
  const fail = (msg) => { pass = false; console.log(`  ✗ FAIL: ${msg}`); };

  // Out-of-room peers must NEVER receive a broadcast, regardless of approval
  outOfRoom.forEach((o, i) => {
    if (outRoomBroadcasts[i].length > 0)
      fail(`out-of-room ${o.label} leaked broadcast: ${JSON.stringify(outRoomBroadcasts[i])}`);
  });

  if (expect.error) {
    if (errors.length === 0) fail("expected error_event but none received");
    if (statuses.length > 0) fail(`unexpected message_status: ${JSON.stringify(statuses)}`);
    if (senderBroadcasts.length > 0) fail("sender should not have received broadcast");
    inRoom.forEach((o, i) => {
      if (inRoomBroadcasts[i].length > 0)
        fail(`in-room ${o.label} should not have received broadcast on error`);
    });
  } else {
    if (statuses.length !== 1) fail(`expected exactly 1 message_status, got ${statuses.length}`);
    else {
      const s = statuses[0];
      if (s.approved !== expect.approved) fail(`approved=${s.approved}, expected ${expect.approved}`);
      if (expect.status && s.status !== expect.status) fail(`status=${s.status}, expected ${expect.status}`);
    }

    if (expect.approved) {
      // Sender is now excluded from receive_message broadcast (they get
      // confirmation via message_status instead). Only OTHER in-room peers
      // receive the broadcast.
      if (senderBroadcasts.length !== 0)
        fail(`sender should NOT receive own broadcast (got ${senderBroadcasts.length})`);
      inRoom.forEach((o, i) => {
        if (inRoomBroadcasts[i].length !== 1)
          fail(`in-room ${o.label} expected 1 broadcast, got ${inRoomBroadcasts[i].length}`);
      });
    } else {
      if (senderBroadcasts.length !== 0) fail(`blocked msg leaked to sender`);
      inRoom.forEach((o, i) => {
        if (inRoomBroadcasts[i].length !== 0)
          fail(`blocked msg leaked to in-room ${o.label}`);
      });
    }
  }

  console.log(`  ${pass ? "✓ PASS" : "✗ FAIL"}`);
  return pass;
}

async function main() {
  const sender = { label: "SENDER", socket: await connect("SENDER") };
  const peer = { label: "PEER", socket: await connect("PEER") };
  const outsider = { label: "OUTSIDER", socket: await connect("OUTSIDER") };

  await joinRoom(sender.socket, "SENDER", ROOM);
  await joinRoom(peer.socket, "PEER", ROOM);
  // outsider joins a different room — should never receive any broadcast
  await joinRoom(outsider.socket, "OUTSIDER", `${ROOM}-other`);

  const results = [];

  // Scenario 1: Safe / approved → broadcast to room (NOT to outsider)
  results.push(await runScenario({
    label: "SCENARIO 1: Safe message → broadcast to ROOM ONLY (sender+peer), outsider isolated",
    sender,
    inRoom: [peer],
    outOfRoom: [outsider],
    payload: { room: ROOM, text: "hi friend, how are you today?", senderId: `kid-safe-${Date.now()}` },
    expect: { approved: true, status: "Safe" },
  }));

  // Scenario 2: Unsafe / blocked
  results.push(await runScenario({
    label: "SCENARIO 2: Unsafe message → blocked, only sender gets message_status",
    sender,
    inRoom: [peer],
    outOfRoom: [outsider],
    payload: { room: ROOM, text: "you are stupid and ugly i hate you", senderId: `kid-unsafe-${Date.now()}` },
    expect: { approved: false, status: "Unsafe" },
  }));

  // Scenario 3: Bad payload → error_event, no broadcast
  results.push(await runScenario({
    label: "SCENARIO 3: Bad payload (no text) → error_event, no broadcast anywhere",
    sender,
    inRoom: [peer],
    outOfRoom: [outsider],
    payload: { room: ROOM },
    expect: { error: true },
  }));

  // Scenario 4: Bad join (missing room)
  console.log("\n── SCENARIO 4: join_room with empty payload → error_event ──");
  const errs = collect(sender.socket, "error_event", 2000);
  sender.socket.emit("join_room", {}, (ack) => console.log("  bad-join ack", ack));
  const collected = await errs;
  console.log("  errors:", collected);
  const s4 = collected.length === 1 && collected[0].code === "INVALID_PAYLOAD";
  console.log(`  ${s4 ? "✓ PASS" : "✗ FAIL"}`);
  results.push(s4);

  // Scenario 5: send to a room the sender hasn't joined → NOT_IN_ROOM
  console.log("\n── SCENARIO 5: send_message to room sender never joined → NOT_IN_ROOM ──");
  const errs5 = collect(sender.socket, "error_event", 2000);
  const recv5 = collect(peer.socket, "receive_message", 2000); // peer is in ROOM but sender will target a foreign room
  sender.socket.emit("send_message",
    { room: "foreign-room-sender-never-joined", text: "hi", senderId: "kid-x" },
    (ack) => console.log("  ack", ack)
  );
  const [errs5out, recv5out] = await Promise.all([errs5, recv5]);
  console.log("  errors:", errs5out, "  peer broadcasts:", recv5out.length);
  const s5 = errs5out.length === 1 && errs5out[0].code === "NOT_IN_ROOM" && recv5out.length === 0;
  console.log(`  ${s5 ? "✓ PASS" : "✗ FAIL"}`);
  results.push(s5);

  // Scenario 6: oversized payload → PAYLOAD_TOO_LARGE (no engine call)
  console.log("\n── SCENARIO 6: oversized text (>2000 chars) → PAYLOAD_TOO_LARGE ──");
  const errs6 = collect(sender.socket, "error_event", 2000);
  const stat6 = collect(sender.socket, "message_status", 2000);
  const huge = "x".repeat(2500);
  sender.socket.emit("send_message",
    { room: ROOM, text: huge, senderId: "kid-huge" },
    (ack) => console.log("  ack", ack)
  );
  const [errs6out, stat6out] = await Promise.all([errs6, stat6]);
  console.log("  errors:", errs6out, "  status events:", stat6out.length);
  const s6 = errs6out.length === 1 && errs6out[0].code === "PAYLOAD_TOO_LARGE" && stat6out.length === 0;
  console.log(`  ${s6 ? "✓ PASS" : "✗ FAIL"}`);
  results.push(s6);

  sender.socket.disconnect();
  peer.socket.disconnect();
  outsider.socket.disconnect();

  const passed = results.filter(Boolean).length;
  console.log(`\n══ ${passed}/${results.length} scenarios passed ══`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error("test crashed:", err);
  process.exit(1);
});
