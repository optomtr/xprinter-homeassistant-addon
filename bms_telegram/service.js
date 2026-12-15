// The account: login, contact search, sending with limits. Telegram itself is behind telegramFactory (tg.js).
import { kv as kvStore, sessionFiles, signPeer, verifyPeer } from "./store.js";
import { ApiError, mapTelegramError } from "./errors.js";
import { SERVICE_IDS, createChats } from "./chat.js";
import { fullPhone, parseExact } from "./find.js";

export const VERSION = "0.2.1";
export const LIMITS = { hourMax: 20, gapMs: 3000, newMax: 5, floodRetryMaxS: 10, textMax: 1000 };
const HOUR = 3_600_000;
// ResolveUsername has the hardest limits in Telegram: an answer is remembered for a day, «no such nick» for 10 minutes.
const NICK_KEEP = { found: 24 * HOUR, absent: 10 * 60_000, max: 500 };
const RETENTION = 90 * 86_400_000;

const digits = (value) => String(value || "").replace(/\D/gu, "");
const tail9 = (value) => digits(value).slice(-9);
// Tashkent has no daylight saving: UTC+5 all year.
const tashkentDay = (ms) => new Date(ms + 5 * HOUR).toISOString().slice(0, 10);

export function maskPhone(phone) {
  const d = digits(phone);
  if (!d) return "";
  if (d.length === 12 && d.startsWith("998")) return `+998 ${d.slice(3, 5)} ***-${d.slice(8, 10)}-${d.slice(10)}`;
  return d.length > 4 ? `+${d.slice(0, Math.min(3, d.length - 4))} ***${d.slice(-4)}` : "***";
}

export function createService({ db, dataDir, apiId, apiHash, telegramFactory, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const kv = kvStore(db);
  const files = sessionFiles(dataDir);
  const apiConfigured = Number.isSafeInteger(Number(apiId)) && Number(apiId) > 0 && typeof apiHash === "string" && apiHash.length >= 16;
  let tg = null;            // connected client for the saved session
  let connecting = null;    // one session — one connection, however many requests arrive at once
  let login = null;         // { tg, phone, phoneCodeHash, stage }
  let cache = { contacts: null, contactsAt: 0, dialogs: null, dialogsAt: 0 };
  let queue = Promise.resolve();
  const nicks = new Map();  // nick → { until, answer: Promise }; memory only, these people are not watched

  const q = {
    byKey: db.prepare("SELECT * FROM messages WHERE key = ? AND status != 'failed'"),
    insert: db.prepare(`INSERT INTO messages(key, status, error, peer_id, peer_hash, peer_name, text, message_id, lead_id, by_user, kind, created_at, sent_at)
      VALUES (@key, @status, @error, @peer_id, @peer_hash, @peer_name, @text, @message_id, @lead_id, @by_user, @kind, @created_at, @sent_at)`),
    hourSent: db.prepare("SELECT COUNT(*) AS n, MIN(sent_at) AS first FROM messages WHERE status != 'failed' AND sent_at > ?"),
    newToday: db.prepare("SELECT COUNT(*) AS n FROM new_peers WHERE day = ?"),
    isNewToday: db.prepare("SELECT 1 FROM new_peers WHERE day = ? AND peer_id = ?"),
    addNew: db.prepare("INSERT OR IGNORE INTO new_peers(day, peer_id) VALUES (?, ?)"),
    get: db.prepare("SELECT * FROM messages WHERE id = ?"),
    page: db.prepare("SELECT * FROM messages WHERE (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?"),
    markRead: db.prepare("UPDATE messages SET status = 'read', read_at = ?, read_checked_at = ? WHERE id = ?"),
    checked: db.prepare("UPDATE messages SET read_checked_at = ? WHERE id = ?"),
    sentSince: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE status != 'failed' AND sent_at >= ?"),
    failedSince: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE status = 'failed' AND created_at >= ?"),
  };

  function account() { return kv.get("account"); }
  function connected() { return files.exists() && !!account(); }

  async function client() {
    if (!connected()) throw new ApiError(409, "not_connected");
    if (tg && !tg.alive()) { tg.disconnect(); tg = null; }     // the library gave up reconnecting
    if (tg) return tg;
    connecting ??= open().finally(() => { connecting = null; });
    return connecting;
  }

  async function open() {
    const session = files.load();
    if (!session) { disconnectLocal(); throw new ApiError(409, "not_connected"); }
    const next = telegramFactory({ apiId, apiHash, session });
    next.listen(chats.handlers(() => tg === next));
    try { await guard(() => next.connect()); } catch (error) { next.disconnect(); throw error; }
    if (!connected()) { next.disconnect(); throw new ApiError(409, "not_connected"); }    // «Отключить» was pressed meanwhile
    tg = next;
    chats.soon();
    return tg;
  }

  function disconnectLocal() {
    try { tg?.disconnect?.(); } catch { /* ignore */ }
    tg = null;
    files.wipe();
    kv.del("account");
    for (const kind of ["chat", "people", "search", "import", "nick"]) kv.del(`flood:${kind}`);
    nicks.clear();
    chats.wipe();
    cache = { contacts: null, contactsAt: 0, dialogs: null, dialogsAt: 0 };
  }

  // Telegram said the session is gone (revoked in Telegram → Devices, account deleted…): forget it.
  async function guard(fn) {
    try {
      return await fn();
    } catch (error) {
      if (error?.code === "NOT_AUTHORIZED") { disconnectLocal(); throw new ApiError(409, "not_connected"); }
      throw error;
    }
  }

  // Every question to Telegram except sending. A refusal is said aloud, never shown as «nothing found». Telegram counts
  // FLOOD_WAIT per method, so each kind of question waits on its own: history does not stop search or sending.
  async function asking(kind, fn) {
    const until = kv.get(`flood:${kind}`);
    if (until && until > now()) throw new ApiError(429, "flood_wait", { retryAt: until });
    try {
      return await guard(async () => fn(await client()));
    } catch (error) {
      if (error?.code === "FLOOD_WAIT" && !(error instanceof ApiError)) {
        const retryAt = now() + error.seconds * 1000;
        kv.set(`flood:${kind}`, retryAt);
        throw new ApiError(429, "flood_wait", { retryAt });
      }
      throw mapTelegramError(error);
    }
  }

  const chats = createChats({ db, files, reading: (fn) => asking("chat", fn), connected, now, sleep });

  function floodUntil() {
    const until = kv.get("floodUntil");
    return until && until > now() ? until : null;
  }

  function limits() {
    const hour = q.hourSent.get(now() - HOUR);
    return { hourUsed: hour.n, hourMax: LIMITS.hourMax, newToday: q.newToday.get(tashkentDay(now())).n, newMax: LIMITS.newMax };
  }

  function status() {
    const a = account();
    return {
      connected: connected(), apiConfigured,
      account: a && connected() ? { name: a.name, username: a.username, phoneMasked: maskPhone(a.phone) } : null,
      limits: limits(), floodUntil: floodUntil(), version: VERSION, chatApi: 1, watched: chats.count(),
    };
  }

  // ── Login (ingress page only) ──
  async function loginPhone(phone) {
    if (!apiConfigured) throw new ApiError(400, "api_not_configured");
    const d = digits(phone);
    if (d.length < 9 || d.length > 15) throw new ApiError(400, "phone_invalid");
    const next = telegramFactory({ apiId, apiHash, session: "" });
    try {
      await next.connect();
      const { phoneCodeHash } = await next.sendCode(`+${d}`);
      login = { tg: next, phone: `+${d}`, phoneCodeHash, stage: "code" };
      return { stage: "code", phoneMasked: maskPhone(d) };
    } catch (error) {
      next.disconnect?.();
      throw loginError(error);
    }
  }

  function loginError(error) {
    if (error instanceof ApiError) return error;
    const map = { PHONE_INVALID: "phone_invalid", PHONE_CODE_INVALID: "code_invalid", PASSWORD_INVALID: "password_invalid" };
    if (error?.code === "FLOOD_WAIT") return new ApiError(429, "flood_wait", { seconds: error.seconds, retryAt: now() + error.seconds * 1000 });
    if (map[error?.code]) return new ApiError(400, map[error.code]);
    return new ApiError(502, "telegram_failed");
  }

  async function finishLogin(user) {
    const me = user || (await login.tg.me());
    files.save(login.tg.exportSession());
    kv.set("account", { name: me?.name || "", username: me?.username || "", phone: me?.phone || login.phone, since: now() });
    const next = login.tg;
    next.listen(chats.handlers(() => tg === next));
    tg = next;
    login = null;
    return { stage: "connected" };
  }

  async function loginCode(code) {
    if (!login || login.stage !== "code") throw new ApiError(400, "no_login");
    if (!/^\d{4,8}$/u.test(String(code || "").replace(/\s/gu, ""))) throw new ApiError(400, "code_invalid");
    try {
      return await finishLogin(await login.tg.signIn(login.phone, String(code).replace(/\s/gu, ""), login.phoneCodeHash));
    } catch (error) {
      if (error?.code === "PASSWORD_NEEDED") { login.stage = "password"; return { stage: "password" }; }
      throw loginError(error);
    }
  }

  async function loginPassword(password) {
    if (!login || login.stage !== "password") throw new ApiError(400, "no_login");
    if (typeof password !== "string" || !password || password.length > 256) throw new ApiError(400, "password_invalid");
    try {
      return await finishLogin(await login.tg.checkPassword(password));
    } catch (error) {
      throw loginError(error);
    }
  }

  async function logout() {
    login?.tg?.disconnect?.();
    login = null;
    if (files.exists()) {
      try { const c = tg || (await client().catch(() => null)); await c?.logOut(); } catch { /* the local session is wiped anyway */ }
    }
    disconnectLocal();
    return { stage: "phone" };
  }

  function loginStage() {
    if (connected()) return "connected";
    return login?.stage || "phone";
  }

  // ── Contacts ──
  async function contactsCached(c) {
    if (!cache.contacts || now() - cache.contactsAt > 5 * 60_000) { cache.contacts = await guard(() => c.contacts()); cache.contactsAt = now(); }
    return cache.contacts;
  }
  async function dialogsCached(c) {
    if (!cache.dialogs || now() - cache.dialogsAt > 60_000) { cache.dialogs = await guard(() => c.dialogs(100)); cache.dialogsAt = now(); }
    return cache.dialogs;
  }

  function item(peer, flags, match) {
    return {
      peer: signPeer(files.peerKey(), peer), name: peer.name || "", username: peer.username || "", phoneMasked: maskPhone(peer.phone),
      inContacts: !!flags.inContacts, hasChat: !!flags.hasChat, lastAt: flags.lastAt || null, match, exact: !!flags.exact, chat: chats.chatKey(peer.id),
    };
  }

  // What Telegram says about a nick: a person, { kind: bot | channel | group } or null — nobody has it.
  function nickAnswer(nick) {
    const known = nicks.get(nick);
    if (known && known.until > now()) return known.answer;
    const entry = { until: Infinity };     // two requests at once ask Telegram once
    entry.answer = asking("nick", (c) => c.resolve(nick)).then(
      (found) => { entry.until = now() + (found ? NICK_KEEP.found : NICK_KEEP.absent); return found; },
      (error) => { if (nicks.get(nick) === entry) nicks.delete(nick); throw error; },      // a failure is not an answer
    );
    nicks.delete(nick);
    nicks.set(nick, entry);
    if (nicks.size > NICK_KEEP.max) nicks.delete(nicks.keys().next().value);
    return entry.answer;
  }

  // The «Telegram» field of a lead names one person: that person, a proven «nobody» or a refusal — never somebody similar.
  async function findExact(target) {
    if (!connected()) throw new ApiError(409, "not_connected");
    if (target.notPerson) throw new ApiError(422, "not_person", { kind: "link" });
    if (target.nick !== undefined && !target.possible) return { items: [], resolved: false };
    let found = target.nick === undefined ? null : await nickAnswer(target.nick);
    if (target.nick !== undefined && !found) return { items: [], resolved: false };
    const kind = found && (found.kind || (found.bot ? "bot" : found.self ? "self" : found.support || SERVICE_IDS.has(found.id) ? "service" : null));
    if (kind) throw new ApiError(422, "not_person", { kind });
    const [contacts, dialogs] = await asking("people", (c) => Promise.all([contactsCached(c), dialogsCached(c)]));
    // A number is looked up among known people only; whether a stranger's number has Telegram is for /contacts/import.
    if (!found) found = [...contacts, ...dialogs].find((p) => p.phone && fullPhone(p.phone) === target.phone && !p.bot && !p.self);
    if (!found) return { items: [], resolved: null };
    const contact = contacts.find((p) => p.id === found.id);
    const dialog = dialogs.find((p) => p.id === found.id);
    // A person may have several nicks: show the one that was asked for, Telegram has just confirmed it.
    const peer = { ...found, phone: found.phone || contact?.phone || "", username: target.nick || found.username };
    return { items: [item(peer, { inContacts: !!contact, hasChat: !!dialog, lastAt: dialog?.lastAt, exact: true }, target.nick ? "username" : "phone")], resolved: true };
  }

  async function searchContacts({ q: query = "", phone = "", exact = false }) {
    const target = parseExact(query, exact);
    if (target) return findExact(target);
    const text = String(query || "").trim().toLowerCase().slice(0, 64);
    const want = tail9(phone);
    const [contacts, dialogs] = await asking("people", (c) => Promise.all([contactsCached(c), dialogsCached(c)]));
    let searchError = null;
    const found = text.length >= 2 ? await asking("search", (c) => c.search(text)).catch((e) => { searchError = e; return []; }) : [];
    const people = new Map();
    const add = (p, flags) => {
      const prev = people.get(p.id);
      people.set(p.id, { peer: { ...(prev?.peer || {}), ...p, phone: p.phone || prev?.peer.phone || "" }, flags: { ...(prev?.flags || {}), ...flags } });
    };
    contacts.forEach((p) => add(p, { inContacts: true }));
    dialogs.forEach((p) => add(p, { hasChat: true, lastAt: p.lastAt }));
    found.forEach((p) => add(p, {}));
    const scored = [];
    for (const { peer, flags } of people.values()) {
      let match = null;
      if (want.length === 9 && tail9(peer.phone) === want) match = "phone";
      else if (text && peer.username && peer.username.toLowerCase().includes(text)) match = "username";
      else if (text && peer.name.toLowerCase().includes(text)) match = "name";
      else if (!text && !want && flags.hasChat) match = "name";
      if (match) scored.push({ peer, flags, match });
    }
    // The ERP sends an SMS when a person is not found, so «not found» must be Telegram's own answer. A failed search is
    // harmless only when the person asked for is already here: by phone or by the exact @username.
    if (searchError && !scored.some((s) => s.match === "phone" || s.peer.username?.toLowerCase() === text)) throw searchError;
    const rank = { phone: 0, username: 1, name: 2 };
    scored.sort((a, b) => rank[a.match] - rank[b.match] || (b.flags.lastAt || 0) - (a.flags.lastAt || 0));
    return { items: scored.slice(0, 20).map((s) => item(s.peer, { ...s.flags, exact: s.match === "phone" ? fullPhone(s.peer.phone) === fullPhone(phone) : !!text && s.peer.username?.toLowerCase() === text }, s.match)) };
  }

  async function importContact({ phone, name }) {
    if (!connected()) throw new ApiError(409, "not_connected");
    const d = digits(phone);
    if (d.length < 9 || d.length > 15) throw new ApiError(400, "bad_request");
    if (limits().newToday >= LIMITS.newMax) throw new ApiError(429, "new_limit");
    const [first, ...rest] = String(name || "").trim().slice(0, 64).split(/\s+/u);
    const user = await asking("import", (c) => c.importContact(`+${d}`, first || `+${d}`, rest.join(" ")));
    if (!user) throw new ApiError(404, "not_on_telegram");
    q.addNew.run(tashkentDay(now()), user.id);
    cache.contacts = null;
    return { item: item(user, { inContacts: true, exact: true }, "phone") };
  }

  // ── Sending: one message to one person, strictly one at a time ──
  function publicRow(row) {
    return row && {
      id: row.id, status: row.status, sentAt: row.sent_at, readAt: row.read_at || null, messageId: row.message_id,
      peerName: row.peer_name, text: row.text, error: row.error || null, leadId: row.lead_id, by: row.by_user, kind: row.kind, createdAt: row.created_at,
    };
  }

  function send(body) {
    const run = queue.then(() => sendNow(body)).finally(chats.sendFinished);
    queue = run.catch(() => {});
    return run;
  }

  async function sendNow(body) {
    const key = typeof body?.key === "string" ? body.key.trim() : "";
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const meta = body?.meta && typeof body.meta === "object" ? body.meta : {};
    if (!key || key.length > 100 || typeof body?.peer !== "string") throw new ApiError(400, "bad_request");
    if (!text) throw new ApiError(400, "bad_request");
    if (text.length > LIMITS.textMax) throw new ApiError(400, "text_too_long");
    const prev = q.byKey.get(key);
    if (prev) return { ...publicRow(prev), chat: prev.peer_id && chats.chatKey(prev.peer_id), repeated: true };
    const base = { key, text, lead_id: meta.leadId == null ? null : String(meta.leadId).slice(0, 100), by_user: meta.by == null ? null : String(meta.by).slice(0, 100),
      kind: meta.kind == null ? null : String(meta.kind).slice(0, 40), peer_id: null, peer_hash: null, peer_name: "", message_id: null, sent_at: null };
    const fail = (error) => {
      q.insert.run({ ...base, status: "failed", error: error.code, created_at: now() });
      return error;
    };
    if (!connected()) throw fail(new ApiError(409, "not_connected"));
    const peer = verifyPeer(files.peerKey(), body.peer);
    if (!peer) throw fail(new ApiError(422, "peer_invalid"));
    Object.assign(base, { peer_id: String(peer.id), peer_hash: String(peer.accessHash || "0"), peer_name: [peer.name, peer.username && `@${peer.username}`].filter(Boolean).join(" · ") });
    const flood = floodUntil();
    if (flood) throw fail(new ApiError(429, "flood_wait", { retryAt: flood }));
    const hour = q.hourSent.get(now() - HOUR);
    if (hour.n >= LIMITS.hourMax) throw fail(new ApiError(429, "rate_limited", { retryAt: hour.first + HOUR }));
    let c;
    try { c = await client(); } catch (error) { throw fail(error instanceof ApiError ? error : new ApiError(502, "telegram_failed")); }
    const day = tashkentDay(now());
    let isNew = false;
    if (!q.isNewToday.get(day, base.peer_id)) {
      const dialogs = await dialogsCached(c).catch((e) => { if (e instanceof ApiError) throw fail(e); return []; });
      if (!dialogs.some((d) => d.id === base.peer_id)) {
        if (q.newToday.get(day).n >= LIMITS.newMax) throw fail(new ApiError(429, "new_limit"));
        isNew = true;
      }
    }
    const wait = (kv.get("lastSendAt") || 0) + LIMITS.gapMs - now();
    if (wait > 0) await sleep(wait);
    const ref = { id: base.peer_id, accessHash: base.peer_hash };
    chats.sendStarted(ref.id);
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await guard(() => c.send(ref, text));
        break;
      } catch (error) {
        if (error?.code === "FLOOD_WAIT") {
          if (attempt === 0 && error.seconds <= LIMITS.floodRetryMaxS) { await sleep(error.seconds * 1000); continue; }
          const until = now() + error.seconds * 1000;
          kv.set("floodUntil", until);
          throw fail(new ApiError(429, "flood_wait", { retryAt: until }));
        }
        throw fail(mapTelegramError(error));
      }
    }
    const at = now();
    kv.set("lastSendAt", at);
    if (isNew) q.addNew.run(day, base.peer_id);
    cache.dialogs = null;
    const info = q.insert.run({ ...base, status: "sent", error: null, message_id: result.messageId, created_at: at, sent_at: at });
    return { ...publicRow(q.get.get(info.lastInsertRowid)), chat: chats.chatKey(base.peer_id) };
  }

  async function message(id) {
    const row = q.get.get(id);
    if (!row) throw new ApiError(404, "not_found");
    if (row.status === "sent" && row.message_id && connected() && (!row.read_checked_at || now() - row.read_checked_at >= 30_000)) {
      try {
        const c = await client();
        const max = await guard(() => c.readOutboxMax({ id: row.peer_id, accessHash: row.peer_hash }));
        if (max >= row.message_id) q.markRead.run(now(), now(), row.id);
        else q.checked.run(now(), row.id);
      } catch { q.checked.run(now(), row.id); }
    }
    return publicRow(q.get.get(id));
  }

  function messages({ limit = 20, before = null }) {
    const rows = q.page.all(before, before, limit + 1);
    const page = rows.slice(0, limit).map(publicRow);
    return { items: page, nextBefore: rows.length > limit ? page[page.length - 1].id : null };
  }

  function summary() {
    const dayStart = Date.parse(`${tashkentDay(now())}T00:00:00+05:00`);
    return { todaySent: q.sentSince.get(dayStart).n, errors7d: q.failedSince.get(now() - 7 * 86_400_000).n };
  }

  function cleanup() {
    chats.cleanup();
    db.prepare("DELETE FROM messages WHERE created_at < ?").run(now() - RETENTION);
    db.prepare("DELETE FROM new_peers WHERE day < ?").run(tashkentDay(now() - 2 * 86_400_000));
  }

  return { status, loginStage, loginPhone, loginCode, loginPassword, logout, searchContacts, importContact, send, message, messages, summary, cleanup, chats,
    close: () => { chats.close(); login?.tg?.disconnect?.(); tg?.disconnect?.(); } };
}
