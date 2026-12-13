import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startApp } from "../app.js";

const API_KEY = "local-erp-api-key-at-least-24-chars";
const SESSION = "SESSION-STRING-VERY-SECRET-1234567890";
const ME = { id: "1", accessHash: "11", name: "BMS Smart", username: "bms_smart", phone: "998901234507" };
const err = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

function fakeState() {
  return {
    created: [], sends: [], logouts: 0, mid: 100, readMax: 0, twoFa: false, revoked: false, sendErrors: [],
    contacts: [
      { id: "501", accessHash: "5001", name: "Бахтиёр Ю.", username: "bahtiyor_yu", phone: "998974102233" },
      { id: "502", accessHash: "5002", name: "Бахтиёр Каримов", username: "bkarimov", phone: "998901112233" },
      ...[1, 2, 3, 4, 5, 6].map((i) => ({ id: String(600 + i), accessHash: String(6000 + i), name: `Новый ${i}`, username: "", phone: `99890000000${i}` })),
    ],
    dialogs: [{ id: "502", accessHash: "5002", name: "Бахтиёр Каримов", username: "bkarimov", phone: "", lastAt: 1 }, { id: "501", accessHash: "5001", name: "Бахтиёр Ю.", username: "bahtiyor_yu", phone: "", lastAt: 2 }],
    importable: { "+998935550000": { id: "777", accessHash: "7007", name: "Импорт", username: "", phone: "998935550000" } },
  };
}

function fakeTelegram(state) {
  return ({ session }) => {
    state.created.push(session);
    return {
      connect: async () => { if (session && state.revoked) throw err("NOT_AUTHORIZED"); },
      sendCode: async (phone) => { if (phone === "+999999999") throw err("PHONE_INVALID"); return { phoneCodeHash: "hash" }; },
      signIn: async (phone, code) => { if (code !== "12345") throw err("PHONE_CODE_INVALID"); if (state.twoFa) throw err("PASSWORD_NEEDED"); return ME; },
      checkPassword: async (pw) => { if (pw !== "cloud-pass") throw err("PASSWORD_INVALID"); return ME; },
      exportSession: () => SESSION,
      me: async () => ME,
      contacts: async () => state.contacts,
      search: async () => [],
      dialogs: async () => state.dialogs,
      importContact: async (phone) => state.importable[phone] || null,
      send: async (ref, text) => {
        state.sends.push({ ref, text });
        const fail = state.sendErrors.shift();
        if (fail) throw fail;
        return { messageId: ++state.mid, date: 0 };
      },
      readOutboxMax: async () => state.readMax,
      logOut: async () => { state.logouts++; },
      disconnect: () => {},
    };
  };
}

async function start(t, { folder = mkdtempSync(join(tmpdir(), "bms-tg-")), state = fakeState(), clock = { t: Date.parse("2026-12-13T10:00:00+05:00"), slept: [] }, keep = false } = {}) {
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

test("API needs the key; health does not; ingress only for the proxy", async (t) => {
  const s = await start(t);
  const base = `http://127.0.0.1:${s.app.httpAddress.port}`;
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/erp/status`)).status, 401);
  assert.equal((await s.api("/api/erp/status", undefined, "wrong-key-wrong-key-wrong-key")).status, 401);
  assert.equal((await s.api("/api/erp/status")).status, 200);
  assert.equal((await fetch(`${base}/ui/status`)).status, 404, "the login page is not served on the ERP port");
  const other = await startApp({ dataDir: mkdtempSync(join(tmpdir(), "bms-tg-p-")), apiKey: API_KEY, httpPort: 0, ingressPort: 0, telegramFactory: fakeTelegram(fakeState()) });
  t.after(() => other.close());
  assert.equal((await fetch(`http://127.0.0.1:${other.ingressAddress.port}/ui/status`)).status, 403);
});

test("refuses to start without a long api key", async () => {
  await assert.rejects(startApp({ dataDir: mkdtempSync(join(tmpdir(), "bms-tg-k-")), apiKey: "short", httpPort: 0 }));
});

test("login: phone → code; wrong code and wrong phone are words, not crashes", async (t) => {
  const s = await start(t);
  assert.equal((await s.ui("/ui/status")).body.stage, "phone");
  assert.equal((await s.ui("/ui/login/phone", { phone: "+999999999" })).body.error, "phone_invalid");
  assert.equal((await s.ui("/ui/login/phone", { phone: "+998901234507" })).body.stage, "code");
  const bad = await s.ui("/ui/login/code", { code: "11111" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "code_invalid");
  assert.equal((await s.ui("/ui/status")).body.stage, "code");
  assert.equal((await s.ui("/ui/login/code", { code: "12345" })).body.stage, "connected");
  const st = (await s.api("/api/erp/status")).body;
  assert.equal(st.connected, true);
  assert.equal(st.account.name, "BMS Smart");
  assert.equal(st.account.phoneMasked, "+998 90 ***-45-07");
});

test("login with cloud password (2FA)", async (t) => {
  const state = fakeState();
  state.twoFa = true;
  const s = await start(t, { state });
  assert.equal((await s.login()).body.stage, "password");
  assert.equal((await s.ui("/ui/login/password", { password: "nope" })).body.error, "password_invalid");
  assert.equal((await s.api("/api/erp/status")).body.connected, false);
  assert.equal((await s.ui("/ui/login/password", { password: "cloud-pass" })).body.stage, "connected");
  assert.equal((await s.api("/api/erp/status")).body.connected, true);
});

test("session is encrypted on disk and survives a restart", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "bms-tg-r-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const a = await start(t, { folder, keep: true });
  await a.login();
  for (const f of ["session.enc", "tg.sqlite"]) assert.ok(!readFileSync(join(folder, f)).includes(SESSION), `${f} holds the session in clear text`);
  assert.equal(readFileSync(join(folder, "session.key")).length, 32);
  await a.app.close();
  const state = fakeState();
  const b = await start(t, { folder, state, keep: true });
  assert.equal((await b.api("/api/erp/status")).body.connected, true);
  assert.equal((await b.peers("+998974102233")).length > 0, true);
  assert.ok(state.created.includes(SESSION), "restarted app connected with the saved session");
});

test("disconnect wipes the session files and kills old peer tokens", async (t) => {
  const s = await start(t);
  await s.login();
  const [old] = await s.peers("+998974102233");
  assert.equal((await s.ui("/ui/logout", {})).body.stage, "phone");
  assert.equal(s.state.logouts, 1);
  assert.equal(existsSync(join(s.folder, "session.enc")), false);
  assert.equal(existsSync(join(s.folder, "session.key")), false);
  assert.equal((await s.api("/api/erp/status")).body.connected, false);
  assert.equal((await s.api("/api/erp/send", { peer: old.peer, text: "x", key: "k-off" })).body.error, "not_connected");
  await s.login();
  const r = await s.api("/api/erp/send", { peer: old.peer, text: "x", key: "k-old" });
  assert.equal(r.status, 422);
  assert.equal(r.body.error, "peer_invalid");
  assert.equal(s.state.sends.length, 0);
});

test("contacts: not connected → 409; phone match first", async (t) => {
  const s = await start(t);
  assert.equal((await s.api("/api/erp/contacts?q=Бахтиёр")).status, 409);
  await s.login();
  const items = await s.peers("+998 97 410-22-33", "Бахтиёр");
  assert.equal(items[0].name, "Бахтиёр Ю.");
  assert.equal(items[0].match, "phone");
  assert.equal(items[0].inContacts, true);
  assert.equal(items[0].hasChat, true);
  assert.equal(items[0].phoneMasked, "+998 97 ***-22-33");
  assert.equal(items[1].name, "Бахтиёр Каримов");
  assert.equal(items[1].match, "name");
  assert.ok(!JSON.stringify(items).includes("5001") || items[0].peer.includes("."), "peer is an opaque signed token");
});

test("send: one message; the same key twice sends once", async (t) => {
  const s = await start(t);
  await s.login();
  const [p] = await s.peers("+998974102233");
  const body = { peer: p.peer, text: "Здравствуйте, Бахтиёр!", key: "lead-l3-vstrecha-1", meta: { leadId: "l3", by: "Азиз", kind: "vstrecha" } };
  const first = await s.api("/api/erp/send", body);
  assert.equal(first.status, 200);
  assert.equal(first.body.status, "sent");
  const again = await s.api("/api/erp/send", body);
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.body.repeated, true);
  assert.equal(s.state.sends.length, 1);
  assert.deepEqual(s.state.sends[0].ref, { id: "501", accessHash: "5001" });
  assert.equal((await s.api(`/api/erp/messages/${first.body.id}`)).body.status, "sent");
  s.state.readMax = 1000;
  s.clock.t += 31_000;
  const read = (await s.api(`/api/erp/messages/${first.body.id}`)).body;
  assert.equal(read.status, "read");
  assert.equal(read.peerName, "Бахтиёр Ю. · @bahtiyor_yu");
  const list = (await s.api("/api/erp/messages?limit=5")).body;
  assert.equal(list.items.length, 1);
  assert.equal((await s.api("/api/erp/send", { ...body, key: "k2", text: "x".repeat(1001) })).body.error, "text_too_long");
  assert.equal((await s.api("/api/erp/send", { ...body, key: "" })).body.error, "bad_request");
});

test("3 s between messages; 21st message in an hour → 429 rate_limited", async (t) => {
  const s = await start(t);
  await s.login();
  const [p] = await s.peers("+998974102233");
  for (let i = 1; i <= 20; i++) assert.equal((await s.api("/api/erp/send", { peer: p.peer, text: `m${i}`, key: `k${i}` })).status, 200);
  assert.equal(s.clock.slept.filter((ms) => ms === 3000).length, 19, "each next message waited the 3 s gap");
  const over = await s.api("/api/erp/send", { peer: p.peer, text: "m21", key: "k21" });
  assert.equal(over.status, 429);
  assert.equal(over.body.error, "rate_limited");
  assert.ok(over.body.retryAt > s.clock.t);
  assert.equal(s.state.sends.length, 20);
  assert.equal((await s.api("/api/erp/status")).body.limits.hourUsed, 20);
  s.clock.t = over.body.retryAt + 1;
  assert.equal((await s.api("/api/erp/send", { peer: p.peer, text: "m21", key: "k21" })).status, 200, "a failed key can be retried later");
});

test("no more than 5 new people a day; import counts as new", async (t) => {
  const s = await start(t);
  await s.login();
  assert.equal((await s.api("/api/erp/contacts/import", { phone: "+998 90 000-00-99", name: "Нет" })).status, 404);
  const imp = await s.api("/api/erp/contacts/import", { phone: "+998935550000", name: "Импорт Клиент" });
  assert.equal(imp.status, 200);
  assert.equal(imp.body.item.name, "Импорт");
  for (let i = 1; i <= 4; i++) {
    const [p] = await s.peers(`99890000000${i}`);
    assert.equal((await s.api("/api/erp/send", { peer: p.peer, text: "hi", key: `n${i}` })).status, 200);
  }
  assert.equal((await s.api("/api/erp/send", { peer: imp.body.item.peer, text: "hi", key: "imp" })).status, 200, "imported today is already counted");
  const [sixth] = await s.peers("998900000005");
  const r = await s.api("/api/erp/send", { peer: sixth.peer, text: "hi", key: "n5" });
  assert.equal(r.status, 429);
  assert.equal(r.body.error, "new_limit");
  assert.equal((await s.api("/api/erp/contacts/import", { phone: "+998935550000", name: "x" })).body.error, "new_limit");
  const [known] = await s.peers("+998901112233");
  assert.equal((await s.api("/api/erp/send", { peer: known.peer, text: "hi", key: "known" })).status, 200, "people with a chat are not new");
  s.clock.t += 86_400_000;
  assert.equal((await s.api("/api/erp/send", { peer: sixth.peer, text: "hi", key: "n5" })).status, 200, "next day the limit resets");
});

test("FLOOD_WAIT: short wait is retried once; long wait blocks sending", async (t) => {
  const s = await start(t);
  await s.login();
  const [p] = await s.peers("+998974102233");
  s.state.sendErrors.push(err("FLOOD_WAIT", { seconds: 5 }));
  assert.equal((await s.api("/api/erp/send", { peer: p.peer, text: "a", key: "f1" })).status, 200);
  assert.equal(s.state.sends.length, 2);
  assert.ok(s.clock.slept.includes(5000));
  s.state.sendErrors.push(err("FLOOD_WAIT", { seconds: 600 }));
  const r = await s.api("/api/erp/send", { peer: p.peer, text: "b", key: "f2" });
  assert.equal(r.status, 429);
  assert.equal(r.body.error, "flood_wait");
  assert.equal(r.body.retryAt, s.clock.t + 600_000);
  const before = s.state.sends.length;
  assert.equal((await s.api("/api/erp/send", { peer: p.peer, text: "c", key: "f3" })).body.error, "flood_wait");
  assert.equal(s.state.sends.length, before, "nothing goes to Telegram while it asks to wait");
  assert.ok((await s.api("/api/erp/status")).body.floodUntil);
});

test("PRIVACY → 403; NOT_AUTHORIZED → disconnected", async (t) => {
  const s = await start(t);
  await s.login();
  const [p] = await s.peers("+998974102233");
  s.state.sendErrors.push(err("PRIVACY"));
  const r = await s.api("/api/erp/send", { peer: p.peer, text: "a", key: "p1" });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "privacy");
  s.state.sendErrors.push(err("NOT_AUTHORIZED"));
  assert.equal((await s.api("/api/erp/send", { peer: p.peer, text: "a", key: "p2" })).body.error, "not_connected");
  assert.equal((await s.api("/api/erp/status")).body.connected, false);
  assert.equal(existsSync(join(s.folder, "session.enc")), false);
  const failed = (await s.api("/api/erp/messages")).body.items.filter((m) => m.status === "failed").map((m) => m.error);
  assert.deepEqual(failed.sort(), ["not_connected", "privacy"]);
});
