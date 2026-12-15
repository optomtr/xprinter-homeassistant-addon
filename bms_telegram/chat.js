// Conversations with clients for the ERP lead card. PRIVACY: the account is a person's own Telegram, so only people the
// ERP asked to watch exist here. A message from anybody else leaves no trace: no row, no answer, no log line (onMessage).
// Live updates are a shortcut; the truth is sync(): it asks Telegram for everything after `seen_id` of every watched chat
// on start, after a reconnect and every 5 minutes. Only sync moves `seen_id`, so a gap between live messages is never lost.
import { createHmac } from "node:crypto";
import { verifyPeer } from "./store.js";
import { ApiError, mapTelegramError } from "./errors.js";

const DAY = 86_400_000;
export const CHAT = { syncMs: 5 * 60_000, retryMs: 60_000, reconnectGapMs: 15_000, gapMs: 1000, batch: 100, page: 100, catchUpMax: 500, keepMs: 30 * DAY, mediaMax: 20 * 1024 * 1024 };
// Telegram's own service accounts (login codes arrive from 777000) must never be readable from the ERP.
const SERVICE_IDS = new Set(["777000", "42777", "333000"]);

const INLINE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "audio/ogg", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/wav", "audio/x-wav", "audio/flac", "video/mp4", "video/webm", "video/quicktime"]);
const FILE_TYPES = /^(?:application\/(?:pdf|zip|msword|vnd\.[\w.-]+)|text\/plain)$/u;

export function safeName(name) {
  // Path separators, control characters and bidi overrides («gpj.exe» shown as «exe.jpg») have no place in a file name.
  // eslint-disable-next-line no-control-regex
  return String(name || "").replace(/[\u0000-\u001f\u007f-\u009f\\/:*?"<>|‎‏‪-‮⁦-⁩]/gu, "_").replace(/^[.\s]+/u, "").slice(-120).toWellFormed().trim() || "file";
}

export function mediaHeaders({ name, mime }) {
  const type = String(mime || "").toLowerCase().split(";")[0].trim();
  const inline = INLINE_TYPES.has(type);
  const safe = safeName(name);
  const encoded = encodeURIComponent(safe).replace(/['()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return {
    "Content-Type": inline ? type : FILE_TYPES.test(type) ? `${type}${type === "text/plain" ? "; charset=utf-8" : ""}` : "application/octet-stream",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${safe.replace(/[^\x20-\x7e]|[%]/gu, "_")}"; filename*=UTF-8''${encoded}`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, no-store",
  };
}

// `client` gives the one live connection, `guard` turns a dead session into «not connected» and wipes it (service.js).
export function createChats({ db, kv, files, client, guard, connected, now, sleep }) {
  let timer = null;
  let syncing = null;
  let again = false;        // the connection came back while a sync was running
  let syncedAt = 0;
  let sendingTo = null;     // peer id of the /send in flight
  let held = [];            // outgoing messages seen meanwhile: ours or typed by hand is known only after /send answers
  let closed = false;

  const q = {
    all: db.prepare("SELECT * FROM chats ORDER BY watched_at, chat"),
    count: db.prepare("SELECT COUNT(*) AS n FROM chats"),
    byChat: db.prepare("SELECT * FROM chats WHERE chat = ?"),
    byPeer: db.prepare("SELECT * FROM chats WHERE peer_id = ?"),
    add: db.prepare(`INSERT INTO chats(chat, peer_id, peer_hash, name, username, seen_id, read_id, watched_at)
      VALUES (@chat, @peer_id, @peer_hash, @name, @username, @seen_id, @read_id, @watched_at) ON CONFLICT DO NOTHING`),
    rename: db.prepare("UPDATE chats SET name = ?, username = ? WHERE chat = ?"),
    seen: db.prepare("UPDATE chats SET seen_id = MAX(seen_id, ?) WHERE chat = ?"),
    readTo: db.prepare("UPDATE chats SET read_id = ? WHERE chat = ? AND read_id < ?"),
    del: db.prepare("DELETE FROM chats WHERE chat = ?"),
    delEvents: db.prepare("DELETE FROM chat_events WHERE chat = ?"),
    event: db.prepare("INSERT INTO chat_events(chat, kind, msg_id, text, at, media) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING"),
    events: db.prepare("SELECT seq, chat, kind, msg_id AS id, text, at, media FROM chat_events WHERE seq > ? ORDER BY seq LIMIT ?"),
    lastSeq: db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'chat_events'"),
    ours: db.prepare("SELECT 1 FROM messages WHERE message_id = ? AND peer_id = ?"),
    old: db.prepare("DELETE FROM chat_events WHERE at < ?"),
  };
  const refOf = (row) => ({ id: row.peer_id, accessHash: row.peer_hash });

  // Deleted text must leave the disk too, not only the table (secure_delete is on in openDatabase).
  const scrub = () => { db.pragma("wal_checkpoint(TRUNCATE)"); };

  function chatKey(peerId) {
    const key = files.chatKey();
    return key ? createHmac("sha256", key).update(String(peerId)).digest("base64url") : null;
  }

  // Reading has its own FLOOD_WAIT: Telegram counts it per method, history must not stop sending and the other way round.
  async function reading(fn) {
    const until = kv.get("readFloodUntil");
    if (until && until > now()) throw new ApiError(429, "flood_wait", { retryAt: until });
    try {
      return await guard(async () => fn(await client()));
    } catch (error) {
      if (error?.code === "FLOOD_WAIT") {
        const retryAt = now() + error.seconds * 1000;
        kv.set("readFloodUntil", retryAt);
        throw new ApiError(429, "flood_wait", { retryAt });
      }
      throw mapTelegramError(error);
    }
  }

  function need(chat) {
    if (!connected()) throw new ApiError(409, "not_connected");
    const row = typeof chat === "string" && chat.length <= 100 ? q.byChat.get(chat) : null;
    if (!row) throw new ApiError(404, "chat_not_watched");
    return row;
  }

  // ── Events ──
  function onMessage(m) {
    if (closed) return;
    const row = q.byPeer.get(m.userId);
    if (!row) return;       // not asked for by the ERP: nothing is stored, counted or logged
    if (m.out && sendingTo === m.userId) { held.push(m); return; }
    if (m.out && q.ours.get(m.id, m.userId)) return;
    if (m.at < now() - CHAT.keepMs) return;
    q.event.run(row.chat, m.out ? "out" : "in", m.id, m.text, m.at, m.media);
  }

  function onReadOutbox({ userId, upTo }) {
    if (closed) return;
    const row = q.byPeer.get(userId);
    if (row && q.readTo.run(upTo, row.chat, upTo).changes) q.event.run(row.chat, "read", upTo, "", now(), null);
  }

  const sendStarted = (peerId) => { sendingTo = peerId; };
  function sendFinished() {
    const list = held;
    sendingTo = null;
    held = [];
    list.forEach(onMessage);
  }

  // ── Catching up ──
  // One unusable peer makes Telegram refuse the whole batch: split it until only that peer is left out.
  async function states(rows) {
    try {
      return await reading((c) => c.dialogStates(rows.map(refOf)));
    } catch (error) {
      if (error.code !== "peer_invalid") throw error;
      if (rows.length === 1) return [];
      await sleep(CHAT.gapMs);
      const half = Math.ceil(rows.length / 2);
      return [...await states(rows.slice(0, half)), ...await states(rows.slice(half))];
    }
  }

  async function catchUp(row, top) {
    const list = [];
    let before = null;
    for (;;) {
      await sleep(CHAT.gapMs);
      const page = await reading((c) => c.history(refOf(row), { after: row.seen_id, before, limit: CHAT.page }));
      list.unshift(...page.items);
      before = page.items[0]?.id;
      if (!page.more || !before || list.length >= CHAT.catchUpMax) break;
    }
    db.transaction(() => {
      list.forEach(onMessage);
      q.seen.run(Math.max(top, list.at(-1)?.id || 0), row.chat);
    })();
  }

  async function runSync() {
    if (closed || !connected()) return;
    const rows = q.all.all();
    for (let i = 0; i < rows.length; i += CHAT.batch) {
      if (i) await sleep(CHAT.gapMs);
      for (const state of await states(rows.slice(i, i + CHAT.batch))) {
        const row = q.byPeer.get(state.id);
        if (!row) continue;
        if (state.name) q.rename.run(state.name, state.username, row.chat);
        if (state.top > row.seen_id) await catchUp(row, state.top);
        onReadOutbox({ userId: state.id, upTo: state.readOutbox });
      }
    }
  }

  function arm(ms) {
    clearTimeout(timer);
    if (closed) return;
    timer = setTimeout(sync, Math.max(0, ms));
    timer.unref();
  }

  function sync() {
    syncing ??= runSync()
      .then(() => CHAT.syncMs, (error) => (error?.extra?.retryAt ? Math.min(error.extra.retryAt - now(), 60 * 60_000) : CHAT.retryMs))
      .then((next) => { syncing = null; syncedAt = now(); arm(again ? Math.min(next, CHAT.reconnectGapMs) : next); again = false; });
    return syncing;
  }

  const soon = () => { if (syncing) again = true; else arm(syncedAt + CHAT.reconnectGapMs - now()); };

  // ── Doors ──
  async function watch(token) {
    if (!connected()) throw new ApiError(409, "not_connected");
    const peer = verifyPeer(files.peerKey(), token);
    if (!peer || SERVICE_IDS.has(String(peer.id))) throw new ApiError(422, "peer_invalid");
    const view = (row) => ({ chat: row.chat, name: row.name, username: row.username });
    const known = q.byPeer.get(String(peer.id));
    if (known) return view(known);
    const ref = { id: String(peer.id), accessHash: String(peer.accessHash || "0") };
    const { user, state } = await reading(async (c) => ({ user: await c.user(ref), state: (await c.dialogStates([ref]))[0] }));
    if (!user || user.bot || user.self || user.support) throw new ApiError(422, "peer_invalid");
    const chat = chatKey(ref.id);
    if (!chat) throw new ApiError(409, "not_connected");    // «Отключить» was pressed meanwhile
    q.add.run({ chat, peer_id: ref.id, peer_hash: ref.accessHash, name: user.name || peer.name || "", username: user.username || "",
      seen_id: state?.top || 0, read_id: state?.readOutbox || 0, watched_at: now() });
    return view(q.byChat.get(chat));
  }

  function unwatch(chat) {
    if (typeof chat !== "string" || !chat) throw new ApiError(400, "bad_request");
    db.transaction(() => { q.delEvents.run(chat); q.del.run(chat); })();
    scrub();
    return { ok: true };
  }

  async function history(chat, { limit, before }) {
    const row = need(chat);
    const { page, state } = await reading(async (c) => ({ page: await c.history(refOf(row), { limit, before }), state: (await c.dialogStates([refOf(row)]))[0] }));
    const fresh = need(chat);
    return {
      name: state?.name || fresh.name, username: state?.name ? state.username : fresh.username,
      items: page.items.filter((m) => m.userId === row.peer_id).map(({ id, out, text, at, media, file }) => ({ id, out, text, at, media, file: file && { name: safeName(file.name), size: file.size } })),
      hasMore: page.more, unread: state?.unread || 0, readOutboxTo: Math.max(state?.readOutbox || 0, fresh.read_id),
    };
  }

  // Message ids are shared by all private chats of the account: an id from a stranger's chat must not open here.
  async function media(chat, id) {
    const row = need(chat);
    const found = await reading((c) => c.media(refOf(row), id));
    if (!found || found.userId !== row.peer_id) throw new ApiError(404, "media_not_found");
    if (found.size > CHAT.mediaMax) throw new ApiError(413, "media_too_large");
    const source = found.stream()[Symbol.asyncIterator]();
    const first = await reading(() => source.next());     // a refusal becomes an answer, not a broken download
    async function* body() {
      let size = 0;
      try {
        for (let part = first; !part.done; part = await source.next()) {
          size += part.value.length;
          if (size > CHAT.mediaMax) throw new ApiError(413, "media_too_large");
          yield part.value;
        }
      } finally {
        await source.return?.();
      }
    }
    return { headers: mediaHeaders(found), body: body() };
  }

  async function markRead(chat, upTo) {
    const row = need(chat);
    await reading((c) => c.markRead(refOf(row), upTo));
    return { ok: true };
  }

  // `last` is the cursor for the next call, never further than what was handed out. A cursor from the future means the
  // database was lost: start over from 0.
  function events({ after, limit }) {
    const items = q.events.all(after, limit);
    const max = q.lastSeq.get()?.seq || 0;
    return { items, last: items.length ? items.at(-1).seq : after > max ? 0 : after };
  }

  function wipe() {
    held = [];
    kv.del("readFloodUntil");
    db.transaction(() => { db.exec("DELETE FROM chat_events; DELETE FROM chats;"); })();
    scrub();
  }

  return {
    chatKey, watch, unwatch, history, media, markRead, events, wipe, sendStarted, sendFinished,
    count: () => q.count.get().n,
    // Handlers for one connection; a replaced or disconnected one is not listened to any more.
    handlers: (current) => ({
      message: (m) => { if (current()) onMessage(m); },
      readOutbox: (r) => { if (current()) onReadOutbox(r); },
      reconnected: () => { if (current()) soon(); },
    }),
    start: () => { if (!connected()) wipe(); else if (q.count.get().n) return sync(); arm(CHAT.syncMs); },
    soon,
    cleanup: () => q.old.run(now() - CHAT.keepMs),
    close: () => { closed = true; clearTimeout(timer); },
  };
}
