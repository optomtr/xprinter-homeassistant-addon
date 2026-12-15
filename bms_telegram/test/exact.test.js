// The «Telegram» field of a lead: exactly this person, a proven «nobody», or a refusal. The ERP decides about an SMS by it.
import assert from "node:assert/strict";
import test from "node:test";
import { parseExact } from "../find.js";
import { err, start } from "../test-support/harness.js";

const finder = (s) => async (q, extra = "") => { const r = await s.api(`/api/erp/contacts?q=${encodeURIComponent(q)}${extra}`); return [r.status, r.body]; };

test("parsing: nick, links, numbers; plain text stays an ordinary search", () => {
  const nick = { nick: "ali_99", possible: true };
  for (const q of ["@Ali_99", " @ali_99 ", "https://t.me/ali_99", "t.me/Ali_99/", "http://telegram.me/ali_99?start=1", "t.me/ali_99/15", "tg://resolve?domain=ali_99", "ali_99.t.me"]) assert.deepEqual(parseExact(q), nick, q);
  assert.deepEqual(parseExact("ali_99", true), nick);
  for (const q of ["ali_99", "Али", "+998901112233", ""]) assert.equal(parseExact(q), null, q);
  for (const q of ["t.me/+998901112233", "https://t.me/%2B998901112233"]) assert.deepEqual(parseExact(q), { phone: "998901112233" }, q);
  for (const q of ["+998 90 111-22-33", "(90) 111 22 33", "901112233"]) assert.deepEqual(parseExact(q, true), { phone: "998901112233" }, q);
  for (const q of ["t.me/+AbCdEf12345", "t.me/joinchat/AAAA", "t.me/c/123/4", "t.me/s/news", "t.me/"]) assert.deepEqual(parseExact(q), { notPerson: true }, q);
  for (const q of ["@ab", "@али", "@1abcd", "@a b c d"]) assert.equal(parseExact(q).possible, false, q);
});

test("nick: the exact person; nobody; not a person — in words", async (t) => {
  const s = await start(t);
  const find = finder(s);
  assert.deepEqual(await find("@stranger_1"), [409, { error: "not_connected" }]);
  await s.login();
  const [status, body] = await find("https://t.me/Stranger_1");
  assert.equal(status, 200);
  assert.deepEqual([body.resolved, body.items.length], [true, 1]);
  const p = body.items[0];
  assert.deepEqual([p.name, p.username, p.match, p.exact, p.hasChat, p.inContacts], ["Незнакомый", "stranger_1", "username", true, false, false]);
  assert.equal((await s.api("/api/erp/send", { peer: p.peer, text: "hi", key: "x1" })).status, 200);
  assert.deepEqual(s.state.sends[0].ref, { id: "880", accessHash: "88" });
  const known = (await find("bahtiyor_yu", "&exact=1"))[1].items[0];
  assert.deepEqual([known.hasChat, known.inContacts, known.phoneMasked], [true, true, "+998 97 ***-22-33"]);
  assert.deepEqual(await find("@bahtiyor", "&phone=998974102233"), [200, { items: [], resolved: false }], "neither somebody similar nor the lead's phone");
  assert.deepEqual(await find("@ab"), [200, { items: [], resolved: false }]);
  for (const [q, kind] of [["@some_bot", "bot"], ["t.me/news", "channel"], ["@neighbours", "group"], ["@telegram_svc", "service"], ["t.me/+AbCdEf12345", "link"]]) assert.deepEqual(await find(q), [422, { error: "not_person", kind }], q);
  assert.equal(s.state.searches, 0, "the fuzzy search is not used");
  assert.ok(!s.state.resolves.includes("ab"), "an impossible nick is not asked about");
});

test("a failure is a refusal and is not remembered; answers are remembered: yes — a day, no — 10 minutes", async (t) => {
  const s = await start(t);
  await s.login();
  const find = finder(s);
  s.state.resolveErrors.push(err("TELEGRAM_FAILED"));
  assert.deepEqual(await find("@nobody_here"), [502, { error: "telegram_failed" }]);
  assert.deepEqual(await find("@nobody_here"), [200, { items: [], resolved: false }]);
  await Promise.all([find("@stranger_1"), find("t.me/stranger_1"), find("stranger_1", "&exact=1")]);
  await find("@nobody_here");
  assert.deepEqual(s.state.resolves, ["nobody_here", "nobody_here", "stranger_1"]);
  s.state.resolveErrors.push(err("FLOOD_WAIT", { seconds: 3600 }));
  const retryAt = s.clock.t + 3_600_000;
  assert.deepEqual(await find("@new_one"), [429, { error: "flood_wait", retryAt }]);
  assert.deepEqual(await find("@other_one"), [429, { error: "flood_wait", retryAt }]);
  assert.equal(s.state.resolves.length, 4, "Telegram is left alone");
  assert.equal((await find("@stranger_1"))[1].resolved, true, "remembered answers still work");
  assert.equal((await find("Бахтиёр"))[0], 200, "ordinary search is not stopped");
  s.clock.t += 11 * 60_000;
  assert.equal((await find("@nobody_here"))[0], 429, "«no» is forgotten after 10 minutes");
  s.clock.t += 2 * 3_600_000;
  s.state.nicks.nobody_here = s.state.nicks.stranger_1;
  assert.equal((await find("@nobody_here"))[1].resolved, true);
  const before = s.state.resolves.length;
  await find("@stranger_1");
  assert.equal(s.state.resolves.length, before);
  s.clock.t += 24 * 3_600_000;
  await find("@stranger_1");
  assert.equal(s.state.resolves.length, before + 1);
});

test("typing letters never asks for a nick; a number is exact only when all of it matches", async (t) => {
  const s = await start(t);
  await s.login();
  const find = finder(s);
  for (const q of ["s", "st", "stranger_1"]) await find(q);
  assert.deepEqual(s.state.resolves, []);
  const [, byPhone] = await find("+998 97 410-22-33", "&exact=1");
  assert.deepEqual([byPhone.resolved, byPhone.items.length, byPhone.items[0].name, byPhone.items[0].match, byPhone.items[0].exact], [true, 1, "Бахтиёр Ю.", "phone", true]);
  assert.equal((await find("t.me/+998974102233"))[1].items[0].name, "Бахтиёр Ю.");
  assert.deepEqual(await find("+7998974102233", "&exact=1"), [200, { items: [], resolved: null }], "the same last digits are another number; unknown is not «no Telegram»");
});
