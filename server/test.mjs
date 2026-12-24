// End-to-end protocol test: spawns the server, then acts as two users
// (plus a third intruder) and checks the full lifecycle, including deletion.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 18080;
const URL = `ws://127.0.0.1:${PORT}`;

const server = spawn("node", ["index.js"], {
  env: { ...process.env, PORT: String(PORT), RECONNECT_GRACE_MS: "600" },
  stdio: ["ignore", "pipe", "inherit"],
});

function client(name) {
  const ws = new WebSocket(URL);
  const queue = [];
  const waiters = [];
  ws.on("message", (raw) => {
    const event = JSON.parse(raw.toString());
    const waiter = waiters.findIndex((w) => w.type === event.type);
    if (waiter >= 0) waiters.splice(waiter, 1)[0].resolve(event);
    else queue.push(event);
  });
  return {
    name,
    ws,
    open: () => new Promise((resolve) => ws.once("open", resolve)),
    send: (event) => ws.send(JSON.stringify(event)),
    waitFor(type, timeoutMs = 3000) {
      const index = queue.findIndex((e) => e.type === type);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${name}: timed out waiting for ${type}`)), timeoutMs);
        waiters.push({ type, resolve: (e) => (clearTimeout(timer), resolve(e)) });
      });
    },
    close: () => ws.close(),
  };
}

let passed = 0;
function check(label, condition) {
  if (!condition) throw new Error(`FAILED: ${label}`);
  passed++;
  console.log(`  ✓ ${label}`);
}

try {
  await new Promise((resolve) => server.stdout.once("data", resolve));

  const a = client("A");
  await a.open();
  a.send({ type: "create_room", name: "Siva" });
  const created = await a.waitFor("room_created");
  check("A creates a room and gets a link id + 6-digit code", created.roomId.length >= 16 && /^\d{6}$/.test(created.code));

  const b = client("B");
  await b.open();
  b.send({ type: "join_room", code: created.code, name: "Guest-42" });
  const joined = await b.waitFor("room_joined");
  check("B joins with the code and sees A's name", joined.peerName === "Siva");
  const peerJoined = await a.waitFor("peer_joined");
  check("A is told B joined", peerJoined.peerName === "Guest-42");

  const intruder = client("Intruder");
  await intruder.open();
  intruder.send({ type: "join_room", roomId: created.roomId, name: "Sneaky" });
  const full = await intruder.waitFor("error");
  check("Third person is rejected (room full)", /full/i.test(full.message));
  intruder.close();

  a.send({ type: "typing", isTyping: true });
  const typing = await b.waitFor("typing");
  check("Typing indicator relays", typing.isTyping === true);

  a.send({ type: "message", text: "hello, this should vanish" });
  const received = await b.waitFor("message");
  check("Message relays A → B", received.text === "hello, this should vanish" && received.from === "Siva");
  await a.waitFor("message_ack");

  b.send({ type: "message", text: "got it" });
  const reply = await a.waitFor("message");
  check("Message relays B → A", reply.text === "got it");

  // B drops (tab close / network) and rejoins within the grace window.
  const bToken = joined.token;
  b.close();
  await a.waitFor("peer_left");
  check("A is told B left", true);

  const b2 = client("B-rejoined");
  await b2.open();
  b2.send({ type: "rejoin_room", roomId: created.roomId, token: bToken });
  const rejoined = await b2.waitFor("rejoined");
  check("B can rejoin within the grace window", rejoined.peerName === "Siva");
  await a.waitFor("peer_online");

  // A ends the chat: both sides get chat_ended and the room is gone.
  a.send({ type: "end_chat" });
  const endedForB = await b2.waitFor("chat_ended");
  check("Ending deletes the chat for the other person too", endedForB.reason === "ended_by_peer");
  await a.waitFor("chat_ended");

  const late = client("Late");
  await late.open();
  late.send({ type: "join_room", roomId: created.roomId, name: "TooLate" });
  const gone = await late.waitFor("error");
  check("Link is dead after the chat ends", /already ended/i.test(gone.message));
  late.close();

  // Disconnect without returning: room auto-deletes after the grace window.
  const c = client("C");
  await c.open();
  c.send({ type: "create_room", name: "C" });
  const room2 = await c.waitFor("room_created");
  const d = client("D");
  await d.open();
  d.send({ type: "join_room", roomId: room2.roomId, name: "D" });
  await d.waitFor("room_joined");
  await c.waitFor("peer_joined");
  d.close();
  await c.waitFor("peer_left");
  const autoEnded = await c.waitFor("chat_ended", 4000);
  check("Room auto-deletes when peer never returns", autoEnded.reason === "peer_disconnected");

  console.log(`\nAll ${passed} checks passed.`);
} finally {
  server.kill();
}
