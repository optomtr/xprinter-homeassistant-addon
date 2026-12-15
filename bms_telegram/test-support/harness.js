// Shared by the tests: the app on random ports with a fake Telegram behind the tg.js interface.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../app.js";

export const API_KEY = "local-erp-api-key-at-least-24-chars";
export const SESSION = "SESSION-STRING-VERY-SECRET-1234567890";
const ME = { id: "1", accessHash: "11", name: "BMS Smart", username: "bms_smart", phone: "998901234507" };
export const err = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

export function fakeState() {
  const state = {
    clients: [], chats: {}, calls: [], readErrors: [], contactErrors: [], searchErrors: [], importErrors: [], found: [], searches: 0, resolves: [], resolveErrors: [],
    nicks: { bahtiyor_yu: { id: "501", accessHash: "5001", name: "Бахтиёр Ю.", username: "bahtiyor_yu", phone: "" }, stranger_1: { id: "880", accessHash: "88", name: "Незнакомый", username: "main_nick", phone: "" },
      some_bot: { id: "900", accessHash: "9", name: "Bot", username: "some_bot", bot: true }, news: { kind: "channel" }, neighbours: { kind: "group" }, telegram_svc: { id: "777000", accessHash: "1", name: "Telegram" } }, marks: [],
    created: [], sends: [], logouts: 0, mid: 100, readMax: 0, twoFa: false, revoked: false, sendErrors: [],
    contacts: [
      { id: "501", accessHash: "5001", name: "Бахтиёр Ю.", username: "bahtiyor_yu", phone: "998974102233" },
      { id: "502", accessHash: "5002", name: "Бахтиёр Каримов", username: "bkarimov", phone: "998901112233" },
      ...[1, 2, 3, 4, 5, 6].map((i) => ({ id: String(600 + i), accessHash: String(6000 + i), name: `Новый ${i}`, username: "", phone: `99890000000${i}` })),
    ],
    dialogs: [{ id: "502", accessHash: "5002", name: "Бахтиёр Каримов", username: "bkarimov", phone: "", lastAt: 1 }, { id: "501", accessHash: "5001", name: "Бахтиёр Ю.", username: "bahtiyor_yu", phone: "", lastAt: 2 }],
    importable: { "+998935550000": { id: "777", accessHash: "7007", name: "Импорт", username: "", phone: "998935550000" } },
  };
  // What happens inside Telegram: a line in somebody's chat; `live: false` — while the app is offline.
  state.say = (userId, text, { out = false, at = Date.parse("2026-12-13T09:00:00+05:00"), media = null, file = null, live = true, ...extra } = {}) => {
    const m = { id: ++state.mid, userId: String(userId), out, text, at, media, file, ...extra };
    const chat = state.chats[userId] ??= { messages: [], readOutbox: 0, unread: 0 };
    chat.messages.push(m);
    if (!out) chat.unread++;
    if (live) state.emit("message", visible(m));
    return m.id;
  };
  state.emit = (kind, payload) => state.clients.filter((c) => c.handlers && !c.closed).forEach((c) => c.handlers[kind](payload));
  return state;
}

const visible = ({ id, userId, out, text, at, media, file }) => ({ id, userId, out, text, at, media, file });
const BOTS = new Set(["900"]);

export function fakeTelegram(state) {
  return ({ session }) => {
    state.created.push(session);
    const me = { handlers: null, closed: false, dead: false, listens: 0 };
    state.clients.push(me);
    const reading = (name, arg) => { state.calls.push([name, arg]); const fail = state.readErrors.shift(); if (fail) throw fail; };
    const chatOf = (ref) => state.chats[ref.id] || { messages: [], readOutbox: 0, unread: 0 };
    return {
      listen: (handlers) => { me.handlers = handlers; me.listens++; },
      alive: () => !me.dead,
      user: async (ref) => { reading("user", ref.id); return { id: ref.id, name: `Имя ${ref.id}`, username: `u${ref.id}`, bot: BOTS.has(ref.id), self: ref.id === ME.id, support: false }; },
      dialogStates: async (refs) => {
        reading("dialogStates", refs.length);
        if (refs.some((r) => r.id === state.badPeer)) throw err("PEER_INVALID");
        return refs.map((r) => ({ id: r.id, top: chatOf(r).messages.at(-1)?.id || 0, readOutbox: chatOf(r).readOutbox, unread: chatOf(r).unread, name: `Имя ${r.id}`, username: `u${r.id}` }));
      },
      history: async (ref, { before = null, after = 0, limit }) => {
        reading("history", ref.id);
        const all = chatOf(ref).messages.filter((m) => m.id > (after || 0) && (!before || m.id < before));
        return { items: all.slice(-limit).map(visible), more: all.length > limit };
      },
      // Like Telegram itself: the id is looked up in the whole account, whoever the chat is with.
      media: async (ref, id) => {
        reading("media", id);
        const m = Object.values(state.chats).flatMap((c) => c.messages).find((x) => x.id === id);
        return m?.file ? { userId: m.userId, name: m.file.name, mime: m.mime, size: m.file.size, stream: async function* () { yield* m.parts; } } : null;
      },
      markRead: async (ref, upTo) => { reading("markRead", ref.id); state.marks.push([ref.id, upTo]); },
      connect: async () => { await new Promise((r) => setTimeout(r, state.connectMs || 0)); if (session && state.revoked) throw err("NOT_AUTHORIZED"); },
      sendCode: async (phone) => { if (phone === "+999999999") throw err("PHONE_INVALID"); return { phoneCodeHash: "hash" }; },
      signIn: async (phone, code) => { if (code !== "12345") throw err("PHONE_CODE_INVALID"); if (state.twoFa) throw err("PASSWORD_NEEDED"); return ME; },
      checkPassword: async (pw) => { if (pw !== "cloud-pass") throw err("PASSWORD_INVALID"); return ME; },
      exportSession: () => SESSION,
      me: async () => ME,
      contacts: async () => { const fail = state.contactErrors.shift(); if (fail) throw fail; return state.contacts; },
      resolve: async (nick) => { state.resolves.push(nick); const fail = state.resolveErrors.shift(); if (fail) throw fail; return state.nicks[nick] || null; },
      search: async () => { state.searches++; const fail = state.searchErrors.shift(); if (fail) throw fail; return state.found; },
      dialogs: async () => state.dialogs,
      importContact: async (phone) => { const fail = state.importErrors.shift(); if (fail) throw fail; return state.importable[phone] || null; },
      send: async (ref, text) => {
        state.sends.push({ ref, text });
        const fail = state.sendErrors.shift();
        if (fail) throw fail;
        const id = ++state.mid;
        const m = { id, userId: ref.id, out: true, text, at: Date.parse("2026-12-13T10:00:00+05:00"), media: null, file: null };
        (state.chats[ref.id] ??= { messages: [], readOutbox: 0, unread: 0 }).messages.push(m);
        if (state.echo) state.emit("message", visible(m));      // the update overtakes the answer
        return { messageId: id, date: 0 };
      },
      readOutboxMax: async () => state.readMax,
      logOut: async () => { state.logouts++; },
      disconnect: () => { me.closed = true; },
    };
  };
}

export async function start(t, { folder = mkdtempSync(join(tmpdir(), "bms-tg-")), state = fakeState(), clock = { t: Date.parse("2026-12-13T10:00:00+05:00"), slept: [] }, keep = false } = {}) {
  const app = await startApp({
    dataDir: folder, apiKey: API_KEY, apiId: 12345, apiHash: "0123456789abcdef0123",
    httpPort: 0, ingressPort: 0, ingressProxy: "127.0.0.1",
    telegramFactory: fakeTelegram(state), now: () => clock.t, sleep: async (ms) => { clock.slept.push(ms); clock.t += ms; },
  });
  t.after(async () => { await app.close().catch(() => {}); if (!keep) rmSync(folder, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.httpAddress.port}`;
  const ing = `http://127.0.0.1:${app.ingressAddress.port}`;
  const call = async (url, opts = {}) => { const r = await fetch(url, opts); return { status: r.status, body: await r.json() }; };
  const api = (path, body, key = API_KEY) => call(base + path, body === undefined ? { headers: { "X-API-Key": key } }
    : { method: "POST", headers: { "X-API-Key": key, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const ui = (path, body) => call(ing + path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const login = async () => {
    assert.equal((await ui("/ui/login/phone", { phone: "+998 90 123-45-07" })).body.stage, "code");
    return ui("/ui/login/code", { code: "12345" });
  };
  const peers = async (phone = "", q = "") => (await api(`/api/erp/contacts?phone=${encodeURIComponent(phone)}&q=${encodeURIComponent(q)}`)).body.items;
  return { app, folder, state, clock, api, ui, login, peers };
}
