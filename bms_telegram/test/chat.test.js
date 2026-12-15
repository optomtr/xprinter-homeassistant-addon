import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { mediaHeaders, safeName } from "../chat.js";
import { VERSION } from "../service.js";
import { sessionFiles, signPeer } from "../store.js";
import { API_KEY, SESSION, err, fakeState, start } from "../test-support/harness.js";

const A = "501", B = "502";     // B has a chat with the account but the ERP never asked for it
const until = async (check, what) => { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail(`did not happen: ${what}`); };
const peerOf = (s, id, hash = "1") => signPeer(sessionFiles(s.folder).peerKey(), { id, accessHash: hash });
const onDisk = (folder, text) => readdirSync(folder).filter((f) => readFileSync(join(folder, f)).includes(text));
const events = async (s, after = 0) => (await s.api(`/api/erp/chat/events?after=${after}`)).body;

async function watching(t, opts) {
  const s = await start(t, opts);
  await s.login();
  const [a] = await s.peers("+998974102233");
  const w = await s.api("/api/erp/chat/watch", { peer: a.peer });
  assert.equal(w.status, 200);
  return { ...s, a, chat: w.body.chat, w: w.body };
}

function folderFor(t) {
  const folder = mkdtempSync(join(tmpdir(), "bms-tg-c-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test("PRIVACY: a message from a person nobody asked to watch leaves no trace anywhere", async (t) => {
  const s = await watching(t);
  const printed = [];
  const real = [process.stdout.write, process.stderr.write];
  process.stdout.write = (x) => { printed.push(String(x)); return true; };
  process.stderr.write = (x) => { printed.push(String(x)); return true; };
  let answers;
  try {
    const id = s.state.say(B, "СЕКРЕТ-ЧУЖОЙ private-marker-77", { media: "file", file: { name: "private-marker-77.pdf", size: 3 }, mime: "application/pdf", parts: [Buffer.from("abc")] });
    s.state.say(B, "private-marker-77 own words", { out: true });
    s.state.emit("readOutbox", { userId: B, upTo: id });
    s.state.say(A, "watched-text");
    const chatB = (await s.peers("+998901112233"))[0].chat;
    answers = [await events(s), await s.api("/api/erp/status"), await s.api("/api/erp/messages"), await s.ui("/ui/status"), await s.api(`/api/erp/chat/history?chat=${s.chat}`),
      await s.api(`/api/erp/chat/history?chat=${chatB}`), await s.api(`/api/erp/chat/media?chat=${chatB}&id=${id}`), await s.api("/api/erp/chat/read", { chat: chatB, upTo: id }),
      // the stranger's message id through the watched chat: ids are shared by the whole account
      await s.api(`/api/erp/chat/media?chat=${s.chat}&id=${id}`)];
  } finally {
    [process.stdout.write, process.stderr.write] = real;
  }
  assert.deepEqual(answers[0].items.map((e) => e.text), ["watched-text"], "only the watched chat makes events");
  assert.deepEqual(answers.slice(5).map((r) => [r.status, r.body.error]), [[404, "chat_not_watched"], [404, "chat_not_watched"], [404, "chat_not_watched"], [404, "media_not_found"]]);
  assert.ok(!JSON.stringify(answers).includes("private-marker-77"));
  assert.ok(!printed.join("").includes("private-marker-77") && !printed.join("").includes("watched-text"), "message texts are never printed");
  assert.deepEqual(onDisk(s.folder, "private-marker-77"), []);
  assert.notDeepEqual(onDisk(s.folder, "watched-text"), [], "the disk check itself can see stored text");
  const db = new Database(join(s.folder, "tg.sqlite"), { readonly: true });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_events").get().n, 1);
  assert.deepEqual(db.prepare("SELECT peer_id FROM chats").all(), [{ peer_id: A }]);
  db.close();
  assert.ok(!s.state.calls.some(([name, who]) => name === "history" && who === B), "Telegram was not even asked about that chat");
});

test("bots, «Избранное», Telegram's service chat and a foreign token cannot be watched", async (t) => {
  const s = await start(t);
  assert.equal((await s.api("/api/erp/chat/watch", { peer: "x" })).body.error, "not_connected");
  await s.login();
  for (const id of ["900", "1", "777000"]) {
    const r = await s.api("/api/erp/chat/watch", { peer: peerOf(s, id) });
    assert.deepEqual([r.status, r.body.error], [422, "peer_invalid"], id);
  }
  for (const peer of ["abc", undefined, 5, `${peerOf(s, A)}x`]) assert.equal((await s.api("/api/erp/chat/watch", { peer })).status, 422);
  assert.equal((await s.api("/api/erp/status")).body.watched, 0);
});

test("watch is idempotent and stable; `chat` is the same in contacts, import and send", async (t) => {
  const s = await watching(t);
  assert.equal(s.a.chat, s.chat);
  assert.ok(!Buffer.from(s.chat, "base64url").includes(A) && !s.chat.includes(A), "the key does not show the Telegram id");
  assert.deepEqual((await s.api("/api/erp/chat/watch", { peer: s.a.peer })).body, s.w);
  assert.deepEqual((await s.api("/api/erp/chat/watch", { peer: signPeer(sessionFiles(s.folder).peerKey(), { id: A, accessHash: "5001", name: "Другое имя", username: "new" }) })).body.chat, s.chat);
  const st = (await s.api("/api/erp/status")).body;
  assert.deepEqual([st.chatApi, st.watched, st.version], [1, 1, VERSION]);
  const sent = (await s.api("/api/erp/send", { peer: s.a.peer, text: "hi", key: "s1" })).body;
  assert.equal(sent.chat, s.chat);
  assert.equal(typeof sent.messageId, "number");
  assert.equal((await s.api("/api/erp/send", { peer: s.a.peer, text: "hi", key: "s1" })).body.chat, s.chat);
  assert.equal(typeof (await s.api("/api/erp/contacts/import", { phone: "+998935550000", name: "И" })).body.item.chat, "string");
});

test("what was written before watching is history, not a new event", async (t) => {
  const state = fakeState();
  state.say(A, "old line", { live: false });
  const s = await watching(t, { state });
  s.clock.t += 60_000;
  state.emit("reconnected");
  state.say(A, "new line");
  await until(async () => state.calls.filter(([n]) => n === "dialogStates").length > 1, "sync after reconnect");
  assert.deepEqual((await events(s)).items.map((e) => e.text), ["new line"]);
  assert.equal((await s.api(`/api/erp/chat/history?chat=${s.chat}`)).body.items[0].text, "old line");
});

test("events: in, out typed by hand, read; pages by `after`; messages sent by /send are not repeated as 'out'", async (t) => {
  const s = await watching(t);
  s.state.echo = true;
  const inId = s.state.say(A, "вопрос", { media: "voice" });
  const sent = (await s.api("/api/erp/send", { peer: s.a.peer, text: "ответ из ERP", key: "e1" })).body;
  const outId = s.state.say(A, "ответ с телефона", { out: true });
  s.state.emit("readOutbox", { userId: A, upTo: outId });
  s.state.emit("readOutbox", { userId: A, upTo: sent.messageId });
  const all = await events(s);
  assert.deepEqual(all.items.map((e) => [e.kind, e.id, e.text, e.media]), [["in", inId, "вопрос", "voice"], ["out", outId, "ответ с телефона", null], ["read", outId, "", null]]);
  assert.ok(all.items.every((e) => e.chat === s.chat && e.at > 0));
  const first = (await s.api("/api/erp/chat/events?after=0&limit=1")).body;
  assert.equal(first.items.length, 1);
  assert.equal(first.last, first.items[0].seq, "`last` never jumps over what was not handed out");
  assert.deepEqual((await events(s, first.last)).items.map((e) => e.id), [outId, outId]);
  assert.deepEqual(await events(s, all.last), { items: [], last: all.last });
  assert.deepEqual(await events(s, 99999), { items: [], last: 0 }, "a cursor from a lost database starts over");
  assert.equal((await s.api("/api/erp/chat/events?after=-1")).status, 400);
});

test("a hand-typed message during a failed /send is still reported", async (t) => {
  const s = await watching(t);
  let typed;
  s.state.sendErrors.push(err("PRIVACY"));
  s.state.sends.push = function push(x) { typed = s.state.say(A, "typed", { out: true }); return Array.prototype.push.call(this, x); };
  assert.equal((await s.api("/api/erp/send", { peer: s.a.peer, text: "x", key: "h1" })).status, 403);
  assert.deepEqual((await events(s)).items.map((e) => [e.kind, e.id]), [["out", typed]]);
});

test("restart: missed messages are caught up once, with pauses; no duplicates", async (t) => {
  const folder = folderFor(t);
  const s = await watching(t, { folder, keep: true });
  s.state.say(A, "one");
  const before = await events(s);
  await s.app.close();
  for (let i = 0; i < 150; i++) s.state.say(A, `m${i}`, { live: false });
  s.state.say(B, "stranger while offline", { live: false });
  s.state.say(A, "from the phone", { out: true, live: false });
  s.state.chats[A].readOutbox = s.state.mid;
  s.state.say(A, "two months old", { live: false, at: Date.parse("2026-10-01") });
  s.state.calls.length = 0;
  const b = await start(t, { folder, state: s.state, clock: s.clock, keep: true });
  assert.equal((await b.api("/api/erp/status")).body.watched, 1);
  await until(async () => (await b.api("/api/erp/chat/events?after=0&limit=500")).body.items.some((e) => e.kind === "read"), "catch-up");
  const got = (await b.api("/api/erp/chat/events?after=0&limit=500")).body.items;
  assert.deepEqual(got.map((e) => e.text), ["one", ...Array.from({ length: 150 }, (_, i) => `m${i}`), "from the phone", ""]);
  assert.equal(got[0].seq, before.items[0].seq);
  assert.deepEqual(s.state.calls.map(([n]) => n), ["dialogStates", "history", "history"], "one question for all chats, then only pages of the chat that moved");
  assert.ok(s.clock.slept.filter((ms) => ms === 1000).length >= 2, "pause before every page");
  s.clock.t += 60_000;
  s.state.emit("reconnected");
  await until(() => s.state.calls.length > 3, "second sync");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await b.api("/api/erp/chat/events?after=0&limit=500")).body.items.length, got.length);
  assert.ok(s.state.clients.every((c) => c.listens <= 1), "handlers are attached once per connection");
  await b.app.close();
});

test("a live message after a gap does not hide the missed ones", async (t) => {
  const s = await watching(t);
  s.state.say(A, "missed", { live: false });
  s.state.say(A, "live");
  assert.deepEqual((await events(s)).items.map((e) => e.text), ["live"]);
  s.clock.t += 60_000;
  s.state.emit("reconnected");
  await until(async () => (await events(s)).items.length === 2, "the missed one");
  assert.deepEqual((await events(s)).items.map((e) => e.text), ["live", "missed"]);
});

test("one unusable peer does not stop the others", async (t) => {
  const s = await watching(t);
  const [b] = await s.peers("+998901112233");
  assert.equal((await s.api("/api/erp/chat/watch", { peer: b.peer })).status, 200);
  s.state.badPeer = A;
  s.state.say(B, "still here", { live: false });
  s.clock.t += 60_000;
  s.state.emit("reconnected");
  await until(async () => (await events(s)).items.length === 1, "event of the healthy chat");
});

test("a dead connection is replaced by one new; parallel requests share it", async (t) => {
  const s = await watching(t);
  const before = s.state.clients.length;
  s.state.clients.at(-1).dead = true;
  s.state.connectMs = 60;
  const rs = await Promise.all([1, 2, 3].map(() => s.api(`/api/erp/chat/history?chat=${s.chat}`)));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
  assert.equal(s.state.clients.length, before + 1);
  assert.equal(s.state.clients.filter((c) => !c.closed).length, 1);
  s.state.say(A, "after");
  assert.equal((await events(s)).items.length, 1, "one live handler — one event");
});

test("unwatch erases the stored chat, also from the disk; new messages are not recorded", async (t) => {
  const s = await watching(t);
  s.state.say(A, "erase-me-please");
  assert.notDeepEqual(onDisk(s.folder, "erase-me-please"), []);
  assert.deepEqual((await s.api("/api/erp/chat/unwatch", { chat: s.chat })).body, { ok: true });
  s.state.say(A, "later-words");
  assert.deepEqual((await events(s)).items, []);
  assert.deepEqual([...onDisk(s.folder, "erase-me-please"), ...onDisk(s.folder, "later-words")], []);
  assert.equal((await s.api(`/api/erp/chat/history?chat=${s.chat}`)).body.error, "chat_not_watched");
  assert.deepEqual((await s.api("/api/erp/chat/unwatch", { chat: s.chat })).body, { ok: true }, "a repeated request is not an error");
  assert.equal((await s.api("/api/erp/status")).body.watched, 0);
});

test("«Отключить» and a session revoked in Telegram erase every stored chat; cursors stay valid", async (t) => {
  const s = await watching(t);
  s.state.say(A, "erase-me-please");
  const { last } = await events(s);
  await s.ui("/ui/logout", {});
  assert.deepEqual(onDisk(s.folder, "erase-me-please"), []);
  assert.equal((await s.api(`/api/erp/chat/history?chat=${s.chat}`)).body.error, "not_connected");
  await s.login();
  assert.equal((await s.api("/api/erp/status")).body.watched, 0);
  const [a] = await s.peers("+998974102233");
  assert.notEqual(a.chat, s.chat);
  await s.api("/api/erp/chat/watch", { peer: a.peer });
  s.state.say(A, "fresh");
  assert.deepEqual((await events(s, last)).items.map((e) => e.text), ["fresh"], "seq goes on after the wipe");
  s.state.readErrors.push(err("NOT_AUTHORIZED"));
  assert.equal((await s.api(`/api/erp/chat/history?chat=${a.chat}`)).body.error, "not_connected");
  assert.deepEqual(onDisk(s.folder, "fresh"), []);
});

test("history: newest last, before/hasMore, unread; reading does not mark as read", async (t) => {
  const s = await watching(t);
  const ids = Array.from({ length: 35 }, (_, i) => s.state.say(A, `t${i}`, { out: i % 2 === 1 }));
  s.state.chats[A].readOutbox = ids[10];
  const p1 = (await s.api(`/api/erp/chat/history?chat=${s.chat}`)).body;
  assert.deepEqual(p1.items.map((m) => m.id), ids.slice(5));
  assert.deepEqual([p1.hasMore, p1.unread, p1.readOutboxTo, p1.name, p1.username], [true, 18, ids[10], "Имя 501", "u501"]);
  assert.deepEqual(p1.items[0], { id: ids[5], out: true, text: "t5", at: p1.items[0].at, media: null, file: null });
  const p2 = (await s.api(`/api/erp/chat/history?chat=${s.chat}&before=${p1.items[0].id}`)).body;
  assert.deepEqual([p2.items.map((m) => m.id), p2.hasMore], [ids.slice(0, 5), false]);
  assert.equal(s.state.marks.length, 0);
  for (const bad of ["limit=0", "limit=101", "before=x"]) assert.equal((await s.api(`/api/erp/chat/history?chat=${s.chat}&${bad}`)).status, 400);
});

test("read marks the chat in Telegram; broken or foreign `chat` → 404 at every door", async (t) => {
  const s = await watching(t);
  assert.deepEqual((await s.api("/api/erp/chat/read", { chat: s.chat, upTo: 7 })).body, { ok: true });
  assert.deepEqual(s.state.marks, [[A, 7]]);
  for (const upTo of [0, "7", null, 1.5]) assert.equal((await s.api("/api/erp/chat/read", { chat: s.chat, upTo })).status, 400);
  const foreign = (await s.peers("+998901112233"))[0].chat;
  for (const chat of [foreign, "", "zzz", "%27%20OR%201=1", A, "x".repeat(500)]) {
    for (const r of [await s.api(`/api/erp/chat/history?chat=${chat}`), await s.api(`/api/erp/chat/media?chat=${chat}&id=1`), await s.api("/api/erp/chat/read", { chat, upTo: 1 })]) {
      assert.deepEqual([r.status, r.body.error], [404, "chat_not_watched"]);
    }
  }
  assert.equal((await s.api("/api/erp/chat/history")).status, 404);
  assert.equal((await s.api("/api/erp/chat/read", { chat: { a: 1 }, upTo: 1 })).status, 404);
  assert.equal((await s.api("/api/erp/chat/list")).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${s.app.httpAddress.port}/api/erp/chat/events`)).status, 401);
});

test("media: bytes, harmless type and name, 20 MB limit by label and by fact", async (t) => {
  const s = await watching(t);
  const get = (id) => fetch(`http://127.0.0.1:${s.app.httpAddress.port}/api/erp/chat/media?chat=${s.chat}&id=${id}`, { headers: { "X-API-Key": API_KEY } });
  const file = (name, mime, parts, size = 5) => s.state.say(A, "", { media: "file", file: { name, size }, mime, parts });
  const photo = await get(file("photo.jpg", "image/jpeg", [Buffer.from("ab"), Buffer.from("cde")]));
  assert.equal(await photo.text(), "abcde");
  assert.equal(photo.headers.get("content-type"), "image/jpeg");
  assert.match(photo.headers.get("content-disposition"), /^inline;/u);
  const html = await get(file("../../a\"\r\nX: 1.html", "text/html", [Buffer.from("<script>")]));
  assert.equal(html.headers.get("content-type"), "application/octet-stream");
  assert.equal(html.headers.get("x-content-type-options"), "nosniff");
  assert.match(html.headers.get("content-security-policy"), /sandbox/u);
  assert.match(html.headers.get("content-disposition"), /^attachment; filename="[\w. -]+"; filename\*=UTF-8''[\w.%-]+$/u);
  const big = await get(file("big.zip", "application/zip", [Buffer.from("a")], 21 * 1024 * 1024));
  assert.deepEqual([big.status, (await big.json()).error], [413, "media_too_large"]);
  const liar = await get(file("liar.zip", "application/zip", Array.from({ length: 21 }, () => Buffer.alloc(1024 * 1024)), 10));
  await assert.rejects(liar.arrayBuffer(), "the download is cut, not silently shortened");
  assert.equal((await get(s.state.say(A, "no file"))).status, 404);
  assert.equal((await get(999999)).status, 404);
  assert.equal((await get("x")).status, 400);
});

test("file names and headers", () => {
  assert.equal(safeName("договор № 5.pdf"), "договор № 5.pdf");
  assert.equal(safeName("..\\..\\x/y‮gpj.exe"), "_.._x_y_gpj.exe");
  assert.equal(safeName(""), "file");
  assert.equal(safeName(`${"я".repeat(300)}.pdf`).length, 120);
  assert.doesNotThrow(() => mediaHeaders({ name: "\ud800 лого😀.png", mime: "image/png" }));
  for (const mime of ["image/svg+xml", "application/xhtml+xml", "text/html", "application/vnd.mozilla.xul+xml", "", undefined]) assert.equal(mediaHeaders({ name: "a", mime })["Content-Type"], "application/octet-stream");
});

test("FLOOD_WAIT on reading: Telegram is left alone until the time is up, sending still works", async (t) => {
  const s = await watching(t);
  s.state.readErrors.push(err("FLOOD_WAIT", { seconds: 30 }));
  const r = await s.api(`/api/erp/chat/history?chat=${s.chat}`);
  assert.deepEqual([r.status, r.body.error, r.body.retryAt], [429, "flood_wait", s.clock.t + 30_000]);
  const calls = s.state.calls.length;
  assert.equal((await s.api(`/api/erp/chat/history?chat=${s.chat}`)).status, 429);
  assert.equal(s.state.calls.length, calls);
  assert.equal((await s.api("/api/erp/send", { peer: s.a.peer, text: "hi", key: "fl" })).status, 200);
  s.clock.t += 31_000;
  assert.equal((await s.api(`/api/erp/chat/history?chat=${s.chat}`)).status, 200);
});

test("upgrade from 0.1.0: no new login, nothing lost, session files untouched", async (t) => {
  const folder = folderFor(t);
  const db = new Database(join(folder, "tg.sqlite"));      // the 0.1.0 schema, word for word
  db.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, key TEXT, status TEXT NOT NULL, error TEXT, peer_id TEXT, peer_hash TEXT, peer_name TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '', message_id INTEGER, lead_id TEXT, by_user TEXT, kind TEXT, created_at INTEGER NOT NULL, sent_at INTEGER, read_at INTEGER, read_checked_at INTEGER);
    CREATE UNIQUE INDEX messages_key_ok ON messages(key) WHERE status != 'failed';
    CREATE INDEX messages_sent ON messages(sent_at) WHERE status != 'failed';
    CREATE TABLE new_peers (day TEXT NOT NULL, peer_id TEXT NOT NULL, PRIMARY KEY(day, peer_id));
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  const at = Date.parse("2026-12-13T09:30:00+05:00");
  db.prepare("INSERT INTO messages(key, status, peer_id, peer_hash, peer_name, text, message_id, created_at, sent_at) VALUES ('old', 'sent', '501', '5001', 'Б', 'тест', 90, ?, ?)").run(at, at);
  db.prepare("INSERT INTO kv VALUES ('account', ?)").run(JSON.stringify({ name: "BMS", username: "b", phone: "998901234507", since: 1 }));
  db.close();
  const files = sessionFiles(folder);
  files.save(SESSION);
  const oldPeer = signPeer(files.peerKey(), { id: A, accessHash: "5001", name: "Б", username: "" });
  const bytes = () => ["session.enc", "session.key"].map((f) => readFileSync(join(folder, f)).toString("hex"));
  const before = bytes();
  const s = await start(t, { folder, keep: true });
  const st = (await s.api("/api/erp/status")).body;
  assert.deepEqual([st.connected, st.watched, st.limits.hourUsed], [true, 0, 1]);
  assert.equal((await s.api("/api/erp/messages")).body.items[0].text, "тест");
  assert.equal((await s.api("/api/erp/chat/watch", { peer: oldPeer })).status, 200, "tokens given out by 0.1.0 still work");
  assert.deepEqual(s.state.created, [SESSION]);
  assert.deepEqual(bytes(), before);
  await s.app.close();
});

test("events older than 30 days are removed", async (t) => {
  const folder = folderFor(t);
  const s = await watching(t, { folder, keep: true });
  s.state.say(A, "aging");
  await s.app.close();
  s.clock.t += 31 * 86_400_000;
  const b = await start(t, { folder, state: s.state, clock: s.clock, keep: true });
  assert.deepEqual((await events(b)).items, []);
  await b.app.close();
});

test("one version everywhere; the image carries every module", () => {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  assert.equal(JSON.parse(read("package.json")).version, VERSION);
  assert.equal(JSON.parse(read("package-lock.json")).version, VERSION);
  assert.ok(read("config.yaml").includes(`version: "${VERSION}"`) && read("public/index.html").includes(`дополнение ${VERSION}`) && read("Dockerfile").includes(`BUILD_VERSION=${VERSION}`));
  const modules = readdirSync(new URL("..", import.meta.url)).filter((f) => f.endsWith(".js"));
  for (const m of modules) assert.ok(read("Dockerfile").includes(` ${m} `), `${m} is not copied into the image`);
});
