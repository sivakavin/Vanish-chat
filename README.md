# Vanish Chat — private 1-to-1 chat that deletes itself

No sign-up. No database. No saved history.

1. One person creates a private chat and gets a **share link + 6-digit code**.
2. They share it like a contact (WhatsApp, SMS, in person).
3. The other person opens the link (or enters the code), picks a temporary name, and joins.
4. They chat in real time over **WebSocket**.
5. Either person taps **End & delete** — or both close the tab — and the room and
   every message are deleted. The link and code stop working forever.

## How the privacy works

| Promise | How it's kept |
|---|---|
| No identity | No accounts, no phone/email. Temporary display name only |
| No history | **No message storage.** Only minimal room metadata (names, hashed tokens, timestamps) exists while the chat is alive and is deleted with it; messages are relayed and immediately forgotten |
| Nothing on the phone | Messages are never written to local storage. Only a room token sits in tab-only `sessionStorage` so a refresh can reconnect; it dies with the tab |
| Room locking | Max 2 people. A third person opening the link gets "room full"; the code stops working once the guest joins |
| Link secrecy | Room ID is a long random token (unguessable) |
| Auto-delete | End button, peer leaves and doesn't return within 30s, 15 min idle, or a waiting room nobody joins within 10 min |
| Transport | `wss://` (TLS) in production |
| Honest limit | Screenshots by the other person can't be prevented by any chat app |

## Architecture

```text
Browser A ──wss──┐
                 ├──► Cloudflare Worker + Durable Object (cloudflare/)
Browser B ──wss──┘         room metadata only, messages never stored

Vercel ──https──► Next.js web app (web/) served to both browsers
```

**Why two pieces?** Vercel accepts WebSocket connections in Functions, but on the
Hobby plan a connection closes after 300 seconds, and the two users can land on
different instances with no built-in way to pass messages between them. So the
frontend lives on Vercel and a Cloudflare Worker (free plan, no card, no
sleeping) holds the sockets via a Durable Object with WebSocket hibernation.
Users only ever see one link. The original Node server in `server/` is kept as
a legacy/local alternative with the identical protocol.

## Run locally

Two terminals:

```bash
# Terminal 1 — socket server (ws://localhost:8787 with Wrangler,
# or ws://localhost:8080 with the legacy Node server in server/)
cd cloudflare
npm install
npm run dev

# Terminal 2 — web app (http://localhost:3000)
cd web
npm install
npm run dev
```

Open http://localhost:3000, create a chat, then open the share link in a
second browser (or a private/incognito window) to join as the other person.

Run the protocol test (create → join by code → message both ways → third
person rejected → rejoin after drop → end deletes → dead link → auto-delete):

```bash
cd cloudflare
npm test   # 13 checks against a local Worker (wrangler dev)
# legacy Node server: cd ../server && npm test   # 12 checks
```

## Deploy

### 1. Socket server first (Cloudflare — free, no card)

Option A — dashboard (no terminal):
- Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com)
  (email or GitHub sign-up; Workers Free plan needs no credit card).
- **Workers & Pages → Create → Import a repository**, pick this GitHub repo.
- Set **Root directory** to `cloudflare`. Build command: leave empty /
  `npm install`. Deploy command: `npx wrangler deploy`.
- Deploy. Note the URL, e.g. `https://vanish-chat-server.<you>.workers.dev`.
  Your WebSocket URL is the same host with `wss://`:
  `wss://vanish-chat-server.<you>.workers.dev`

Option B — terminal:
```bash
cd cloudflare
npm install
npx wrangler login
npm run deploy
```

No sleeping on Cloudflare: the first connection is instant, unlike free
Render/Railway tiers.

### 2. Web app on Vercel

- On [Vercel](https://vercel.com): **Add New → Project**, import the repo.
- Set **Root Directory** to `web`.
- Add environment variable:
  - `NEXT_PUBLIC_WS_URL` = `wss://vanish-chat-server.<you>.workers.dev`
    (your Worker from step 1 — must be `wss://`, not `https://`)
- Deploy. Share your Vercel link and start chatting.

### 3. Lock it down (1 minute)

In `cloudflare/wrangler.toml`, set
`ALLOWED_ORIGINS = "https://<your-app>.vercel.app"` and redeploy the Worker
(push to GitHub, or `npm run deploy`), so only your site can open sockets.

### Legacy: Node server on Render/Railway/Fly

`server/` + `render.yaml` still work on any Node host (root directory
`server`, start `npm start`, health check `/health`), but free tiers there
may ask for a card and sleep when idle. Cloudflare is the recommended path.

## WebSocket protocol

Client → server: `create_room {name}` · `join_room {roomId|code, name}` ·
`rejoin_room {roomId, token}` · `message {text}` · `typing {isTyping}` ·
`end_chat {}`

Server → client: `room_created {roomId, code, token}` ·
`room_joined {roomId, token, peerName}` · `peer_joined` · `message {from, text, time}` ·
`message_ack {delivered}` · `typing` · `peer_left` · `peer_online` ·
`chat_ended {reason}` · `error {message}`

## Project structure

```text
privacy-chat/
├── web/                  Next.js app → Vercel
│   └── app/
│       ├── page.js           home (create / join by code)
│       ├── r/[roomId]/       invite link page
│       ├── chat-app.js       all screens + WebSocket client
│       └── globals.css
├── cloudflare/           Worker + Durable Object socket server → Cloudflare (recommended)
│   ├── src/worker.js         Lobby DO: rooms, relay, alarms, auto-delete
│   ├── wrangler.toml         free-plan SQLite DO config
│   └── test.mjs              protocol test against local Worker (13 checks)
├── server/               Legacy Node WebSocket server (local / Render / Railway / Fly)
│   ├── index.js              rooms in memory, relay, auto-delete
│   └── test.mjs              end-to-end protocol test (12 checks)
└── render.yaml           legacy Render deploy config
```

## Next steps (Phase 2/3 from the plan)

- **End-to-end encryption**: generate an AES-GCM key in the browser, carry it
  in the link after `#` (never sent to any server), encrypt before sending.
  The server then relays only ciphertext.
- Disappearing messages timer (each message auto-deletes after 1/5 minutes).
- Custom domain.
