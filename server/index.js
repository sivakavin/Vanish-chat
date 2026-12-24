// Vanish Chat — ephemeral WebSocket server.
//
// Privacy model:
// - No database. Rooms live in a Map in RAM and are deleted when the chat ends.
// - Messages are relayed to the other person and immediately forgotten.
//   The server never stores, logs, or can replay message content.
// - No accounts. A temporary display name + a random room token is all there is.

import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.PORT || 8080);
const WAITING_TTL_MS = Number(process.env.WAITING_TTL_MS || 10 * 60 * 1000); // unused room: 10 min
const IDLE_TTL_MS = Number(process.env.IDLE_TTL_MS || 15 * 60 * 1000); // no activity: 15 min
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 30 * 1000); // drop/refresh window
const MAX_TEXT_LENGTH = 2000;
const MAX_NAME_LENGTH = 24;
const MAX_ROOMS_PER_IP = 10;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

/** roomId -> room */
const rooms = new Map();
/** 6-digit code -> roomId (only while waiting for a guest) */
const codes = new Map();

function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function randomCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (!codes.has(code)) return code;
  }
  return null;
}

function cleanName(raw) {
  const name = String(raw || "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
  return name || `Guest-${crypto.randomInt(1000, 10000)}`;
}

function send(socket, event) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(event));
  }
}

function peerOf(room, participant) {
  return room.host === participant ? room.guest : room.host;
}

function deleteRoom(room, reason, exceptSocket = null) {
  if (!rooms.has(room.id)) return;
  rooms.delete(room.id);
  if (room.code) codes.delete(room.code);
  for (const participant of [room.host, room.guest]) {
    if (!participant) continue;
    clearTimeout(participant.graceTimer);
    if (participant.socket && participant.socket !== exceptSocket) {
      send(participant.socket, { type: "chat_ended", reason });
      participant.socket.close(1000, "chat ended");
    }
    participant.socket = null;
  }
  // Room object (names, tokens) now goes out of scope and is garbage-collected.
  // Messages were never stored, so there is nothing else to delete.
}

function touch(room) {
  room.lastActivityAt = Date.now();
}

// Sweep expired rooms: waiting rooms nobody joined, and idle chats.
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    if (!room.guest && now - room.createdAt > WAITING_TTL_MS) {
      deleteRoom(room, "expired");
    } else if (room.guest && now - room.lastActivityAt > IDLE_TTL_MS) {
      deleteRoom(room, "idle_timeout");
    }
  }
}, 30 * 1000).unref();

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("Vanish Chat socket server. Connect over WebSocket.");
});

const wss = new WebSocketServer({
  server,
  maxPayload: 16 * 1024,
  verifyClient: ({ origin }, done) => {
    if (ALLOWED_ORIGINS.length === 0 || !origin) return done(true);
    done(ALLOWED_ORIGINS.includes(origin), 403, "Origin not allowed");
  },
});

wss.on("connection", (socket, req) => {
  socket.isAlive = true;
  socket.on("pong", () => (socket.isAlive = true));

  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "")
    .split(",")[0]
    .trim();

  // Per-socket state. A socket belongs to at most one room.
  let room = null;
  let me = null;
  const recentMessages = [];

  function fail(message) {
    send(socket, { type: "error", message });
  }

  function attach(foundRoom, participant) {
    room = foundRoom;
    me = participant;
    clearTimeout(participant.graceTimer);
    participant.socket = socket;
    touch(room);
  }

  socket.on("message", (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      return fail("Invalid message.");
    }

    switch (event.type) {
      case "create_room": {
        if (room) return fail("You are already in a chat.");
        const mine = [...rooms.values()].filter((r) => r.creatorIp === ip).length;
        if (mine >= MAX_ROOMS_PER_IP) return fail("Too many open rooms. Try again later.");

        const code = randomCode();
        if (!code) return fail("Could not create a room. Try again.");

        const newRoom = {
          id: randomId(),
          code,
          creatorIp: ip,
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
          host: { name: cleanName(event.name), token: randomId(), socket: null, graceTimer: null },
          guest: null,
        };
        rooms.set(newRoom.id, newRoom);
        codes.set(code, newRoom.id);
        attach(newRoom, newRoom.host);
        send(socket, {
          type: "room_created",
          roomId: newRoom.id,
          code,
          token: newRoom.host.token,
          name: newRoom.host.name,
        });
        break;
      }

      case "join_room": {
        if (room) return fail("You are already in a chat.");
        const key = String(event.roomId || event.code || "").trim();
        const roomId = rooms.has(key) ? key : codes.get(key.replace(/\D/g, ""));
        const found = roomId ? rooms.get(roomId) : null;
        if (!found) return fail("This chat does not exist or has already ended.");
        if (found.guest) return fail("This chat is already full.");

        found.guest = { name: cleanName(event.name), token: randomId(), socket: null, graceTimer: null };
        if (found.code) codes.delete(found.code); // code stops working once joined
        attach(found, found.guest);
        send(socket, {
          type: "room_joined",
          roomId: found.id,
          token: found.guest.token,
          name: found.guest.name,
          peerName: found.host.name,
          peerOnline: Boolean(found.host.socket),
        });
        send(found.host.socket, { type: "peer_joined", peerName: found.guest.name });
        break;
      }

      case "rejoin_room": {
        // Reconnect after a network drop or page refresh, within the grace window.
        if (room) return fail("You are already in a chat.");
        const found = rooms.get(String(event.roomId || ""));
        const participant =
          found && found.host.token === event.token
            ? found.host
            : found && found.guest && found.guest.token === event.token
              ? found.guest
              : null;
        if (!found || !participant) return fail("This chat has already ended.");

        attach(found, participant);
        const peer = peerOf(found, participant);
        send(socket, {
          type: "rejoined",
          roomId: found.id,
          code: found.guest ? null : found.code,
          name: participant.name,
          peerName: peer ? peer.name : null,
          peerOnline: Boolean(peer && peer.socket),
          waiting: !found.guest,
        });
        if (peer) send(peer.socket, { type: "peer_online" });
        break;
      }

      case "message": {
        if (!room || !me) return fail("Join a chat first.");
        const text = String(event.text || "").trim().slice(0, MAX_TEXT_LENGTH);
        if (!text) return;

        const now = Date.now();
        while (recentMessages.length && now - recentMessages[0] > 10_000) recentMessages.shift();
        if (recentMessages.length >= 30) return fail("Slow down a little.");
        recentMessages.push(now);

        touch(room);
        const peer = peerOf(room, me);
        // Relay only. The text is not stored anywhere on the server.
        if (peer) send(peer.socket, { type: "message", from: me.name, text, time: now });
        send(socket, { type: "message_ack", time: now, delivered: Boolean(peer && peer.socket) });
        break;
      }

      case "typing": {
        if (!room || !me) return;
        const peer = peerOf(room, me);
        if (peer) send(peer.socket, { type: "typing", isTyping: Boolean(event.isTyping) });
        break;
      }

      case "end_chat": {
        if (!room) return;
        const ending = room;
        room = null;
        me = null;
        deleteRoom(ending, "ended_by_peer", socket);
        send(socket, { type: "chat_ended", reason: "ended_by_you" });
        socket.close(1000, "chat ended");
        break;
      }

      default:
        fail("Unknown event.");
    }
  });

  socket.on("close", () => {
    if (!room || !me) return;
    if (me.socket === socket) me.socket = null;
    const closingRoom = room;
    const participant = me;
    const peer = peerOf(closingRoom, participant);
    if (peer) send(peer.socket, { type: "peer_left" });

    // Give them a short window to reconnect (refresh / network drop).
    // If they don't come back, the whole room is deleted — including for
    // the person still waiting, so no half-open chat lingers.
    participant.graceTimer = setTimeout(() => {
      deleteRoom(closingRoom, "peer_disconnected");
    }, RECONNECT_GRACE_MS);
    participant.graceTimer.unref?.();
  });
});

// Drop dead connections so their rooms can expire.
setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 30 * 1000).unref();

server.listen(PORT, () => {
  console.log(`Vanish Chat socket server listening on :${PORT}`);
});
