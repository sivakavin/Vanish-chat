// Vanish Chat — Cloudflare Workers + Durable Objects socket server.
//
// Privacy model (same as the legacy Node server in ../server):
// - No message storage, ever. Messages are relayed to the other person and
//   immediately forgotten; nothing about message content is written anywhere.
// - The only persisted state is minimal room metadata (names, hashed tokens,
//   timestamps, join code) in the Durable Object, deleted when the chat ends,
//   goes idle, or a peer does not return within the grace window.
// - No accounts. A temporary display name + a random room token is all.
//
// Design note: the browser protocol starts with create_room / join_room /
// rejoin_room on a bare WebSocket, so the room is not known at upgrade time.
// A single Lobby Durable Object therefore accepts every socket (with the
// WebSocket hibernation API, so idle sockets cost nothing) and routes by
// roomId internally. That is plenty for an MVP on the free plan; sharding
// the lobby is a later scaling step that would not change the protocol.

const MAX_TEXT_LENGTH = 2000;
const MAX_NAME_LENGTH = 24;
const MAX_ROOMS_PER_IP = 10;

function randomId(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomInt(min, maxExclusive) {
  const range = maxExclusive - min;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return min + (buf[0] % range);
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanName(raw) {
  const name = String(raw || "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
  return name || `Guest-${randomInt(1000, 10000)}`;
}

export class Lobby {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.waitingTtlMs = Number(env.WAITING_TTL_MS || 10 * 60 * 1000);
    this.idleTtlMs = Number(env.IDLE_TTL_MS || 15 * 60 * 1000);
    this.graceMs = Number(env.RECONNECT_GRACE_MS || 30 * 1000);
    // rooms: { [roomId]: room } — metadata only, never messages.
    this.rooms = {};
    this.ctx.blockConcurrencyWhile(async () => {
      this.rooms = (await this.ctx.storage.get("rooms")) || {};
    });
  }

  async persist() {
    await this.ctx.storage.put("rooms", this.rooms);
    await this.scheduleAlarm();
  }

  nextDeadline() {
    let earliest = null;
    for (const room of Object.values(this.rooms)) {
      const deadlines = [
        room.guest ? room.lastActivityAt + this.idleTtlMs : room.createdAt + this.waitingTtlMs,
      ];
      for (const p of [room.host, room.guest]) {
        if (p && p.disconnectedAt) deadlines.push(p.disconnectedAt + this.graceMs);
      }
      for (const d of deadlines) {
        if (earliest === null || d < earliest) earliest = d;
      }
    }
    return earliest;
  }

  async scheduleAlarm() {
    const deadline = this.nextDeadline();
    if (deadline === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.max(deadline, Date.now() + 50));
    }
  }

  async alarm() {
    const now = Date.now();
    for (const room of Object.values(this.rooms)) {
      const peerGone = [room.host, room.guest].some(
        (p) => p && p.disconnectedAt && now - p.disconnectedAt >= this.graceMs
      );
      if (peerGone) {
        await this.deleteRoom(room, "peer_disconnected");
      } else if (!room.guest && now - room.createdAt >= this.waitingTtlMs) {
        await this.deleteRoom(room, "expired");
      } else if (room.guest && now - room.lastActivityAt >= this.idleTtlMs) {
        await this.deleteRoom(room, "idle_timeout");
      }
    }
    await this.persist();
  }

  socketsFor(roomId, role) {
    return this.ctx.getWebSockets().filter((ws) => {
      const att = ws.deserializeAttachment() || {};
      return att.roomId === roomId && (!role || att.role === role);
    });
  }

  sendTo(roomId, role, event, exceptWs = null) {
    for (const ws of this.socketsFor(roomId, role)) {
      if (ws !== exceptWs) this.send(ws, event);
    }
  }

  send(ws, event) {
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // Socket already gone; close handler / alarm will clean up.
    }
  }

  peerRole(role) {
    return role === "host" ? "guest" : "host";
  }

  async deleteRoom(room, reason, exceptWs = null) {
    if (!this.rooms[room.id]) return;
    delete this.rooms[room.id];
    // Notify + close everyone still connected (except the socket that
    // asked to end, which gets its own ended_by_you reply).
    for (const ws of this.socketsFor(room.id)) {
      if (ws !== exceptWs) {
        this.send(ws, { type: "chat_ended", reason });
        try {
          ws.close(1000, "chat ended");
        } catch {}
      }
      try {
        ws.serializeAttachment({});
      } catch {}
    }
    await this.persist();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, rooms: Object.keys(this.rooms).length });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Vanish Chat socket server. Connect over WebSocket.", { status: 404 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Hibernation API: the DO can sleep while sockets stay open.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      ipHash: request.headers.get("x-vanish-ip-hash") || "",
      recent: [],
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    let event;
    try {
      event = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return this.send(ws, { type: "error", message: "Invalid message." });
    }
    const att = ws.deserializeAttachment() || {};
    const fail = (message) => this.send(ws, { type: "error", message });
    const room = att.roomId ? this.rooms[att.roomId] : null;

    switch (event.type) {
      case "create_room": {
        if (room) return fail("You are already in a chat.");
        const mine = Object.values(this.rooms).filter((r) => r.creatorIpHash === att.ipHash).length;
        if (att.ipHash && mine >= MAX_ROOMS_PER_IP) {
          return fail("Too many open rooms. Try again later.");
        }
        let code = null;
        for (let attempt = 0; attempt < 50 && !code; attempt++) {
          const candidate = String(randomInt(100000, 1000000));
          if (!Object.values(this.rooms).some((r) => r.code === candidate)) code = candidate;
        }
        if (!code) return fail("Could not create a room. Try again.");

        const token = randomId();
        const newRoom = {
          id: randomId(),
          code,
          creatorIpHash: att.ipHash || "",
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
          host: { name: cleanName(event.name), tokenHash: await sha256Hex(token), disconnectedAt: null },
          guest: null,
        };
        this.rooms[newRoom.id] = newRoom;
        ws.serializeAttachment({ ...att, roomId: newRoom.id, role: "host" });
        await this.persist();
        this.send(ws, {
          type: "room_created",
          roomId: newRoom.id,
          code,
          token,
          name: newRoom.host.name,
        });
        break;
      }

      case "join_room": {
        if (room) return fail("You are already in a chat.");
        const key = String(event.roomId || event.code || "").trim();
        const found =
          this.rooms[key] ||
          Object.values(this.rooms).find((r) => r.code && r.code === key.replace(/\D/g, ""));
        if (!found) return fail("This chat does not exist or has already ended.");
        if (found.guest) return fail("This chat is already full.");

        const token = randomId();
        found.guest = {
          name: cleanName(event.name),
          tokenHash: await sha256Hex(token),
          disconnectedAt: null,
        };
        found.code = null; // code stops working once joined
        found.lastActivityAt = Date.now();
        ws.serializeAttachment({ ...att, roomId: found.id, role: "guest" });
        await this.persist();
        this.send(ws, {
          type: "room_joined",
          roomId: found.id,
          token,
          name: found.guest.name,
          peerName: found.host.name,
          peerOnline: this.socketsFor(found.id, "host").length > 0,
        });
        this.sendTo(found.id, "host", { type: "peer_joined", peerName: found.guest.name });
        break;
      }

      case "rejoin_room": {
        if (room) return fail("You are already in a chat.");
        const found = this.rooms[String(event.roomId || "")];
        let role = null;
        if (found && event.token) {
          const hash = await sha256Hex(String(event.token));
          if (found.host.tokenHash === hash) role = "host";
          else if (found.guest && found.guest.tokenHash === hash) role = "guest";
        }
        if (!found || !role) return fail("This chat has already ended.");

        const me = found[role];
        const peer = found[this.peerRole(role)];
        me.disconnectedAt = null;
        found.lastActivityAt = Date.now();
        ws.serializeAttachment({ ...att, roomId: found.id, role });
        await this.persist();
        this.send(ws, {
          type: "rejoined",
          roomId: found.id,
          code: found.guest ? null : found.code,
          name: me.name,
          peerName: peer ? peer.name : null,
          peerOnline: peer ? this.socketsFor(found.id, this.peerRole(role)).length > 0 : false,
          waiting: !found.guest,
        });
        if (peer) this.sendTo(found.id, this.peerRole(role), { type: "peer_online" }, ws);
        break;
      }

      case "message": {
        if (!room || !att.role) return fail("Join a chat first.");
        const text = String(event.text || "").trim().slice(0, MAX_TEXT_LENGTH);
        if (!text) return;
        const now = Date.now();
        const recent = (att.recent || []).filter((t) => now - t <= 10_000);
        if (recent.length >= 30) return fail("Slow down a little.");
        recent.push(now);
        ws.serializeAttachment({ ...att, recent });

        room.lastActivityAt = now;
        await this.persist();
        const peerRole = this.peerRole(att.role);
        const peerOnline = this.socketsFor(room.id, peerRole).length > 0;
        // Relay only. The text is not stored anywhere.
        if (room[peerRole]) {
          this.sendTo(room.id, peerRole, {
            type: "message",
            from: room[att.role].name,
            text,
            time: now,
          });
        }
        this.send(ws, { type: "message_ack", time: now, delivered: peerOnline });
        break;
      }

      case "typing": {
        if (!room || !att.role) return;
        this.sendTo(room.id, this.peerRole(att.role), {
          type: "typing",
          isTyping: Boolean(event.isTyping),
        });
        break;
      }

      case "end_chat": {
        if (!room) return;
        await this.deleteRoom(room, "ended_by_peer", ws);
        this.send(ws, { type: "chat_ended", reason: "ended_by_you" });
        try {
          ws.close(1000, "chat ended");
        } catch {}
        break;
      }

      default:
        fail("Unknown event.");
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    const room = att.roomId ? this.rooms[att.roomId] : null;
    if (!room || !att.role) return;
    // Another live socket for the same role (e.g. already rejoined)? Then
    // this close is stale and must not start the grace countdown.
    const stillConnected = this.socketsFor(room.id, att.role).filter((s) => s !== ws);
    if (stillConnected.length > 0) return;

    const me = room[att.role];
    if (me) me.disconnectedAt = Date.now();
    const peerRole = this.peerRole(att.role);
    if (room[peerRole]) this.sendTo(room.id, peerRole, { type: "peer_left" });
    // Alarm deletes the room if they do not return within the grace window.
    await this.persist();
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowed = String(env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const origin = request.headers.get("Origin");
    if (allowed.length > 0 && origin && !allowed.includes(origin)) {
      return new Response("Origin not allowed", { status: 403 });
    }

    const id = env.LOBBY.idFromName("lobby");
    const lobby = env.LOBBY.get(id);

    if (url.pathname === "/health") {
      return lobby.fetch(new Request("https://lobby/health"));
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Vanish Chat socket server. Connect over WebSocket.", { status: 404 });
    }
    // Hash the client IP for the per-IP room limit; never store it raw.
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const headers = new Headers(request.headers);
    headers.set("x-vanish-ip-hash", ip ? await sha256Hex(ip) : "");
    return lobby.fetch(new Request(request.url, { headers }));
  },
};
