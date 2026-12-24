"use client";

import { useEffect, useRef, useState } from "react";

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || "ws://localhost:8080";
const SESSION_KEY = "vanish-chat-session"; // tab-only; holds room token, never messages

function suggestedName() {
  return `Guest-${Math.floor(1000 + Math.random() * 9000)}`;
}

export default function ChatApp({ initialRoomId = null }) {
  const [stage, setStage] = useState("home"); // home | waiting | chat | ended
  const [name, setName] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [roomId, setRoomId] = useState(initialRoomId);
  const [code, setCode] = useState(null);
  const [peerName, setPeerName] = useState(null);
  const [peerOnline, setPeerOnline] = useState(false);
  const [peerTyping, setPeerTyping] = useState(false);
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [endedReason, setEndedReason] = useState("");

  const socketRef = useRef(null);
  const sessionRef = useRef(null); // { roomId, token, name }
  const stageRef = useRef(stage);
  const intentionalCloseRef = useRef(false);
  const reconnectTimerRef = useRef(null);
  const typingTimerRef = useRef(null);
  const typingSentRef = useRef(false);
  const bottomRef = useRef(null);
  const idRef = useRef(0);

  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, peerTyping, stage]);

  // On load: suggest a temporary name, and silently rejoin if this tab
  // was mid-chat (page refresh). sessionStorage dies with the tab.
  useEffect(() => {
    setName(suggestedName());
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
      if (saved?.roomId && saved?.token) {
        sessionRef.current = saved;
        setName(saved.name || suggestedName());
        setBusy(true);
        connect()
          .then((socket) => socket.send(JSON.stringify({ type: "rejoin_room", ...saved })))
          .catch(() => setBusy(false));
      }
    } catch {
      // No saved session — normal first visit.
    }
    return () => {
      intentionalCloseRef.current = true;
      clearTimeout(reconnectTimerRef.current);
      socketRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function saveSession(session) {
    sessionRef.current = session;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {}
  }

  function clearSession() {
    sessionRef.current = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {}
  }

  function addSystem(text) {
    setMessages((prev) => [...prev, { id: ++idRef.current, kind: "system", text }]);
  }

  function endLocally(reason) {
    clearSession();
    setMessages([]); // wipe the conversation from the screen too
    setDraft("");
    setPeerTyping(false);
    setConfirmEnd(false);
    setBusy(false);
    setEndedReason(reason);
    setStage("ended");
  }

  function handleEvent(event) {
    switch (event.type) {
      case "room_created":
        saveSession({ roomId: event.roomId, token: event.token, name: event.name });
        setRoomId(event.roomId);
        setCode(event.code);
        setName(event.name);
        setBusy(false);
        setStage("waiting");
        break;

      case "room_joined":
        saveSession({ roomId: event.roomId, token: event.token, name: event.name });
        setRoomId(event.roomId);
        setName(event.name);
        setPeerName(event.peerName);
        setPeerOnline(event.peerOnline);
        setBusy(false);
        setStage("chat");
        addSystem(`You joined. Say hello to ${event.peerName}. Nothing here is saved.`);
        break;

      case "rejoined":
        setRoomId(event.roomId);
        setCode(event.code);
        setName(event.name);
        setPeerName(event.peerName);
        setPeerOnline(event.peerOnline);
        setBusy(false);
        setStage(event.waiting ? "waiting" : "chat");
        if (!event.waiting) addSystem("Reconnected. Messages sent while you were away were not stored.");
        break;

      case "peer_joined":
        setPeerName(event.peerName);
        setPeerOnline(true);
        setStage("chat");
        addSystem(`${event.peerName} joined. This chat exists only while you both stay.`);
        break;

      case "message":
        setPeerTyping(false);
        setMessages((prev) => [
          ...prev,
          { id: ++idRef.current, kind: "theirs", from: event.from, text: event.text, time: event.time },
        ]);
        break;

      case "message_ack":
        if (!event.delivered) {
          setMessages((prev) => {
            const next = [...prev];
            for (let i = next.length - 1; i >= 0; i--) {
              if (next[i].kind === "mine") {
                next[i] = { ...next[i], undelivered: true };
                break;
              }
            }
            return next;
          });
        }
        break;

      case "typing":
        setPeerTyping(Boolean(event.isTyping));
        break;

      case "peer_left":
        setPeerOnline(false);
        setPeerTyping(false);
        addSystem(`${peerName || "The other person"} disconnected. Waiting 30 seconds for them to return…`);
        break;

      case "peer_online":
        setPeerOnline(true);
        addSystem(`${peerName || "The other person"} is back.`);
        break;

      case "chat_ended": {
        const reasons = {
          ended_by_you: "You ended the chat. The room and every message are deleted.",
          ended_by_peer: "The other person ended the chat. The room and every message are deleted.",
          peer_disconnected: "The other person left and did not return. The chat has been deleted.",
          expired: "Nobody joined in time, so the room was deleted.",
          idle_timeout: "The chat was idle too long and has been deleted.",
        };
        intentionalCloseRef.current = true;
        endLocally(reasons[event.reason] || "This chat has ended and been deleted.");
        break;
      }

      case "error":
        setBusy(false);
        if (stageRef.current === "home" && sessionRef.current) {
          // A rejoin attempt for a room that no longer exists.
          clearSession();
          setError("That chat has already ended. Start a new one below.");
        } else {
          setError(event.message);
        }
        break;
    }
  }

  function connect() {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(WS_URL);
      socketRef.current = socket;
      intentionalCloseRef.current = false;

      socket.onopen = () => resolve(socket);
      socket.onerror = () => reject(new Error("connect failed"));
      socket.onmessage = (raw) => {
        try {
          handleEvent(JSON.parse(raw.data));
        } catch {}
      };
      socket.onclose = () => {
        if (intentionalCloseRef.current) return;
        // Network drop: try to rejoin the same room within the grace window.
        if (sessionRef.current && stageRef.current !== "ended") {
          addSystem("Connection lost. Reconnecting…");
          reconnectTimerRef.current = setTimeout(() => {
            connect()
              .then((s) => s.send(JSON.stringify({ type: "rejoin_room", ...sessionRef.current })))
              .catch(() => {});
          }, 1500);
        } else if (stageRef.current === "home") {
          setBusy(false);
          setError("Could not reach the chat server. Please try again.");
        }
      };
    });
  }

  async function createRoom() {
    setError("");
    setBusy(true);
    try {
      const socket = await connect();
      socket.send(JSON.stringify({ type: "create_room", name: name.trim() }));
    } catch {
      setBusy(false);
      setError("Could not reach the chat server. Please try again.");
    }
  }

  async function joinRoom() {
    setError("");
    const code = codeInput.replace(/\D/g, "");
    if (!initialRoomId && code.length !== 6) {
      setError("Enter the 6-digit code you were given.");
      return;
    }
    setBusy(true);
    try {
      const socket = await connect();
      socket.send(
        JSON.stringify({
          type: "join_room",
          name: name.trim(),
          ...(initialRoomId ? { roomId: initialRoomId } : { code }),
        })
      );
    } catch {
      setBusy(false);
      setError("Could not reach the chat server. Please try again.");
    }
  }

  function sendMessage(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || socketRef.current?.readyState !== WebSocket.OPEN) return;
    socketRef.current.send(JSON.stringify({ type: "message", text }));
    setMessages((prev) => [
      ...prev,
      { id: ++idRef.current, kind: "mine", from: name, text, time: Date.now() },
    ]);
    setDraft("");
    stopTyping();
  }

  function onDraftChange(value) {
    setDraft(value);
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (!typingSentRef.current) {
      typingSentRef.current = true;
      socket.send(JSON.stringify({ type: "typing", isTyping: true }));
    }
    clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(stopTyping, 1500);
  }

  function stopTyping() {
    clearTimeout(typingTimerRef.current);
    if (typingSentRef.current && socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ type: "typing", isTyping: false }));
    }
    typingSentRef.current = false;
  }

  function endChat() {
    if (!confirmEnd) {
      setConfirmEnd(true);
      return;
    }
    intentionalCloseRef.current = true;
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ type: "end_chat" }));
      // Server replies chat_ended; fall back locally if it never arrives.
      setTimeout(() => {
        if (stageRef.current !== "ended") {
          endLocally("You ended the chat. The room and every message are deleted.");
        }
      }, 1200);
    } else {
      endLocally("You ended the chat. The room and every message are deleted.");
    }
  }

  function startOver() {
    intentionalCloseRef.current = true;
    socketRef.current?.close();
    clearSession();
    setStage("home");
    setRoomId(null);
    setCode(null);
    setPeerName(null);
    setMessages([]);
    setError("");
    setName(suggestedName());
    if (typeof window !== "undefined" && window.location.pathname !== "/") {
      window.history.replaceState(null, "", "/");
    }
  }

  const shareLink =
    roomId && typeof window !== "undefined" ? `${window.location.origin}/r/${roomId}` : "";

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  }

  async function share() {
    if (navigator.share) {
      try {
        await navigator.share({
          title: "Vanish Chat",
          text: `Join my private chat. Code: ${code || ""} — it deletes itself when we finish.`,
          url: shareLink,
        });
        return;
      } catch {}
    }
    copyLink();
  }

  return (
    <main className="shell">
      <header className="brand">
        <div className="logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="4" y="10" width="16" height="10" rx="2" />
            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
          </svg>
        </div>
        <div>
          <h1>Vanish Chat</h1>
          <p>Private chat. No sign-up. Nothing saved.</p>
        </div>
      </header>

      {error && stage === "home" && <div className="alert">{error}</div>}

      {stage === "home" && (
        <section className="card">
          {initialRoomId ? (
            <>
              <h2>You&apos;ve been invited to a private chat</h2>
              <p className="muted">
                Pick a temporary name to join. When either of you ends the chat, every message is
                deleted and this link stops working.
              </p>
            </>
          ) : (
            <>
              <h2>Start a chat that deletes itself</h2>
              <p className="muted">
                Create a room, share the link or code like a contact, and talk. End the chat and
                it&apos;s gone — no account, no history, no database.
              </p>
            </>
          )}

          <label className="field">
            <span>Your temporary name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value.slice(0, 24))}
              placeholder="Guest-1234"
              autoComplete="off"
            />
          </label>

          {initialRoomId ? (
            <>
              <button className="primary" onClick={joinRoom} disabled={busy}>
                {busy ? "Joining…" : "Join private chat"}
              </button>
              <button className="ghost" onClick={createRoom} disabled={busy}>
                Or create your own room instead
              </button>
            </>
          ) : (
            <>
              <button className="primary" onClick={createRoom} disabled={busy}>
                {busy ? "Creating…" : "Create private chat"}
              </button>
              <div className="divider">
                <span>have a code?</span>
              </div>
              <div className="join-row">
                <input
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value.replace(/[^\d-]/g, "").slice(0, 7))}
                  placeholder="482-913"
                  inputMode="numeric"
                  autoComplete="off"
                  aria-label="6-digit chat code"
                />
                <button className="secondary" onClick={joinRoom} disabled={busy}>
                  Join
                </button>
              </div>
            </>
          )}

          <ul className="promises">
            <li>2 people only — the room locks when your guest joins</li>
            <li>Messages are relayed, never stored on the server</li>
            <li>End the chat, close the tab, or go idle — it deletes itself</li>
          </ul>
        </section>
      )}

      {stage === "waiting" && (
        <section className="card">
          <h2>Waiting for the other person…</h2>
          <p className="muted">
            Share this link or code with one person. The room locks as soon as they join, and
            expires in 10 minutes if nobody comes.
          </p>

          <div className="code-box">
            <span>Chat code</span>
            <strong>{code ? `${code.slice(0, 3)}-${code.slice(3)}` : "—"}</strong>
          </div>

          <label className="field">
            <span>Share link</span>
            <input value={shareLink} readOnly onFocus={(e) => e.target.select()} />
          </label>

          <div className="button-row">
            <button className="primary" onClick={share}>
              Share invite
            </button>
            <button className="secondary" onClick={copyLink}>
              {copied ? "Copied" : "Copy link"}
            </button>
          </div>

          <div className="waiting-dots" aria-label="Waiting">
            <span />
            <span />
            <span />
          </div>

          <button className="danger-ghost" onClick={endChat}>
            {confirmEnd ? "Tap again to delete this room" : "Cancel & delete room"}
          </button>
        </section>
      )}

      {stage === "chat" && (
        <section className="card chat-card">
          <div className="chat-header">
            <div>
              <strong>{peerName || "Private chat"}</strong>
              <span className={peerOnline ? "status online" : "status"}>
                {peerOnline ? "Online" : "Away — waiting to reconnect"}
              </span>
            </div>
            <button className="danger" onClick={endChat}>
              {confirmEnd ? "Tap again to delete" : "End & delete"}
            </button>
          </div>

          <div className="messages">
            {messages.map((m) =>
              m.kind === "system" ? (
                <div key={m.id} className="system">
                  {m.text}
                </div>
              ) : (
                <div key={m.id} className={`bubble-row ${m.kind}`}>
                  <div className="bubble">
                    <p>{m.text}</p>
                    <span className="meta">
                      {m.kind === "mine" ? "You" : m.from}
                      {" · "}
                      {new Date(m.time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                      {m.undelivered ? " · not delivered (they were away)" : ""}
                    </span>
                  </div>
                </div>
              )
            )}
            {peerTyping && <div className="system">{peerName || "They"} is typing…</div>}
            <div ref={bottomRef} />
          </div>

          <form className="composer" onSubmit={sendMessage}>
            <input
              value={draft}
              onChange={(e) => onDraftChange(e.target.value.slice(0, 2000))}
              placeholder="Type a message…"
              autoComplete="off"
              aria-label="Message"
            />
            <button className="primary send" type="submit" disabled={!draft.trim()}>
              Send
            </button>
          </form>
          <p className="footnote">
            Nothing in this chat is saved. Screenshots by the other person are the one thing no
            chat app can prevent.
          </p>
        </section>
      )}

      {stage === "ended" && (
        <section className="card center">
          <div className="ended-mark" aria-hidden="true">
            ✓
          </div>
          <h2>Chat deleted</h2>
          <p className="muted">{endedReason}</p>
          <p className="muted">Opening the old link or code again will not bring anything back.</p>
          <button className="primary" onClick={startOver}>
            Start a new private chat
          </button>
        </section>
      )}
    </main>
  );
}
