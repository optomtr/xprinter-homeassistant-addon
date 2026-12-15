// tg.js without a connection: real GramJS objects → the app's shapes.
import assert from "node:assert/strict";
import test from "node:test";
import bigInt from "big-integer";
import { Api, TelegramClient } from "telegram";
import { UpdateConnectionState } from "telegram/network/index.js";
import { createTelegram, privateMessage, updateHandler } from "../tg.js";

const user = new Api.PeerUser({ userId: bigInt("7000000001") });
const msg = (fields) => new Api.Message({ id: 5, peerId: user, date: 1000, message: "т", ...fields });
const doc = (mimeType, attributes) => new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(1), accessHash: bigInt(2), fileReference: Buffer.alloc(1), date: 1, mimeType, size: bigInt(42), dcId: 2, attributes }) });

test("only private conversation becomes a message", () => {
  assert.deepEqual(privateMessage(msg({ out: true })), { id: 5, userId: "7000000001", out: true, text: "т", at: 1_000_000, media: null, file: null });
  assert.equal(privateMessage(msg({ peerId: new Api.PeerChat({ chatId: bigInt(1) }) })), null);
  assert.equal(privateMessage(msg({ peerId: new Api.PeerChannel({ channelId: bigInt(1) }) })), null);
  assert.equal(privateMessage(new Api.MessageService({ id: 1, peerId: user, date: 1, action: new Api.MessageActionContactSignUp() })), null);
  assert.equal(privateMessage(new Api.MessageEmpty({ id: 1 })), null);
});

test("kinds of media", () => {
  const audio = (voice) => new Api.DocumentAttributeAudio({ voice, duration: 1 });
  const video = (roundMessage) => new Api.DocumentAttributeVideo({ roundMessage, duration: 1, w: 1, h: 1 });
  const kind = (media) => { const m = privateMessage(msg({ media })); return [m.media, m.file]; };
  assert.deepEqual(kind(doc("audio/ogg", [audio(true)])), ["voice", { name: "voice.ogg", size: 42 }]);
  assert.equal(kind(doc("audio/mpeg", [audio(false)]))[0], "audio");
  assert.equal(kind(doc("video/mp4", [video(true)]))[0], "video_note");
  assert.equal(kind(doc("video/mp4", [video(false)]))[0], "video");
  assert.equal(kind(doc("image/webp", [new Api.DocumentAttributeSticker({ alt: "", stickerset: new Api.InputStickerSetEmpty() })]))[0], "sticker");
  assert.deepEqual(kind(doc("application/pdf", [new Api.DocumentAttributeFilename({ fileName: "смета.pdf" })])), ["file", { name: "смета.pdf", size: 42 }]);
  const sizes = [new Api.PhotoStrippedSize({ type: "i", bytes: Buffer.alloc(1) }), new Api.PhotoSizeProgressive({ type: "y", w: 1, h: 1, sizes: [10, 900] }), new Api.PhotoSize({ type: "m", w: 1, h: 1, size: 50 })];
  const photo = new Api.Photo({ id: bigInt(1), accessHash: bigInt(1), fileReference: Buffer.alloc(1), date: 1, dcId: 2, sizes });
  assert.deepEqual(kind(new Api.MessageMediaPhoto({ photo })), ["photo", { name: "photo.jpg", size: 900 }]);
  assert.deepEqual(kind(new Api.MessageMediaPhoto({})), ["photo", null]);
  assert.deepEqual(kind(new Api.MessageMediaGeo({ geo: new Api.GeoPointEmpty() })), ["location", null]);
  assert.deepEqual(kind(new Api.MessageMediaContact({ phoneNumber: "1", firstName: "a", lastName: "", vcard: "", userId: bigInt(0) })), ["contact", null]);
  assert.deepEqual(kind(new Api.MessageMediaWebPage({ webpage: new Api.WebPageEmpty({ id: bigInt(1) }) })), [null, null]);
  assert.deepEqual(kind(new Api.MessageMediaDice({ value: 1, emoticon: "x" })), ["other", null]);
});

test("updates: private messages, read marks; «connected» after each ping is not a reconnect", () => {
  const seen = [];
  const on = updateHandler({ message: (m) => seen.push(["message", m.userId, m.text]), readOutbox: (r) => seen.push(["read", r.userId, r.upTo]), reconnected: () => seen.push(["reconnected"]) });
  const state = (s) => on(new UpdateConnectionState(s));
  on(new Api.UpdateNewMessage({ message: msg({}), pts: 1, ptsCount: 1 }));
  on(new Api.UpdateNewMessage({ message: msg({ peerId: new Api.PeerChat({ chatId: bigInt(1) }) }), pts: 1, ptsCount: 1 }));
  on(new Api.UpdateNewChannelMessage({ message: msg({ peerId: new Api.PeerChannel({ channelId: bigInt(1) }) }), pts: 1, ptsCount: 1 }));
  on(new Api.UpdateShortMessage({ id: 6, userId: bigInt(8), message: "short", pts: 1, ptsCount: 1, date: 1 }));
  on(new Api.UpdateReadHistoryOutbox({ peer: user, maxId: 5, pts: 1, ptsCount: 1 }));
  on(new Api.UpdateReadHistoryOutbox({ peer: new Api.PeerChat({ chatId: bigInt(1) }), maxId: 5, pts: 1, ptsCount: 1 }));
  for (const s of [1, 1, 1]) state(s);
  assert.deepEqual(seen, [["message", "7000000001", "т"], ["message", "8", "short"], ["read", "7000000001", 5]]);
  for (const s of [-1, 1, 1]) state(s);
  assert.deepEqual(seen.slice(3), [["reconnected"]]);
});

test("the real client has every method the app calls", async () => {
  const tg = createTelegram({ apiId: 1, apiHash: "0123456789abcdef" });
  for (const name of ["listen", "connect", "alive", "user", "dialogStates", "history", "media", "markRead", "send", "disconnect"]) assert.equal(typeof tg[name], "function", name);
  assert.equal(tg.alive(), false);
  await tg.disconnect();
});

// The network is replaced at the lowest door of GramJS, so the requests are really built and serialised.
function offline(t, answer) {
  const asked = [];
  const real = { invoke: TelegramClient.prototype.invoke, invokeWithSender: TelegramClient.prototype.invokeWithSender, getSender: TelegramClient.prototype.getSender };
  const invoke = async (request) => { assert.ok(request.getBytes().length > 0); asked.push(request); return answer(request); };
  Object.assign(TelegramClient.prototype, { invoke, invokeWithSender: invoke, getSender: async (dcId) => ({ dcId }) });
  t.after(() => Object.assign(TelegramClient.prototype, real));
  return { tg: createTelegram({ apiId: 1, apiHash: "0123456789abcdef" }), asked };
}
const REF = { id: "7000000001", accessHash: "-123456789012345678" };

test("history: pages past service lines, exclusive bounds, never marks as read", async (t) => {
  const all = Array.from({ length: 250 }, (_, i) => i + 1).reverse().map((id) => (id % 2 ? msg({ id }) : new Api.MessageService({ id, peerId: user, date: 1, action: new Api.MessageActionContactSignUp() })));
  const { tg, asked } = offline(t, (r) => ({ messages: all.filter((m) => m.id > r.minId && (!r.offsetId || m.id < r.offsetId)).slice(0, r.limit) }));
  const p = await tg.history(REF, { limit: 30, before: 200 });
  assert.deepEqual([p.items.length, p.items[0].id, p.items.at(-1).id, p.more], [30, 141, 199, true]);
  const rest = await tg.history(REF, { limit: 100, after: 240 });
  assert.deepEqual([rest.items.map((m) => m.id), rest.more], [[241, 243, 245, 247, 249], false]);
  assert.deepEqual([...new Set(asked.map((r) => r.className))], ["messages.GetHistory"]);
});

test("dialogStates, user, markRead", async (t) => {
  const person = new Api.User({ id: bigInt(REF.id), accessHash: bigInt(1), firstName: "Имя", username: "nick", bot: true });
  const { tg, asked } = offline(t, (r) => (r.className === "users.GetUsers" ? [person]
    : { users: [person], dialogs: [new Api.Dialog({ peer: user, topMessage: 9, readInboxMaxId: 1, readOutboxMaxId: 4, unreadCount: 2, unreadMentionsCount: 0, unreadReactionsCount: 0, notifySettings: new Api.PeerNotifySettings({}) })] }));
  assert.deepEqual(await tg.dialogStates([REF]), [{ id: REF.id, top: 9, readOutbox: 4, unread: 2, name: "Имя", username: "nick" }]);
  assert.equal((await tg.user(REF)).bot, true);
  await tg.markRead(REF, 9);
  assert.equal(asked.at(-1).className, "messages.ReadHistory");
  assert.equal(asked.at(-1).maxId, 9);
});

test("media: the file of this chat is streamed in parts; an id from another chat gives nothing", async (t) => {
  const whole = Buffer.alloc(512 * 1024 + 10, 7);
  const { tg, asked } = offline(t, (r) => (r.className === "upload.GetFile" ? { bytes: whole.subarray(Number(r.offset), Number(r.offset) + r.limit) }
    : { messages: [msg({ media: doc("application/pdf", [new Api.DocumentAttributeFilename({ fileName: "a.pdf" })]) })] }));
  const found = await tg.media(REF, 5);
  assert.deepEqual([found.userId, found.name, found.mime, found.size], [REF.id, "a.pdf", "application/pdf", 42]);
  const parts = [];
  for await (const part of found.stream()) parts.push(part);
  assert.ok(Buffer.concat(parts).equals(whole));
  assert.equal(asked.filter((r) => r.className === "upload.GetFile").length, 2);
  assert.equal(await tg.media({ ...REF, id: "8" }, 5), null);
});

test("search: too few letters is an empty answer, any other refusal is an error", async (t) => {
  let refusal = "QUERY_TOO_SHORT";
  const { tg } = offline(t, () => { throw Object.assign(new Error(refusal), { errorMessage: refusal }); });
  assert.deepEqual(await tg.search("ab"), []);
  refusal = "INTERNAL";
  await assert.rejects(tg.search("abc"), { code: "TELEGRAM_FAILED" });
});

test("resolve: a person, not a person, nobody, a failure — four different answers", async (t) => {
  const person = new Api.User({ id: bigInt(REF.id), accessHash: bigInt(1), firstName: "Имя", username: "nick_1" });
  const channel = (broadcast) => ({ peer: new Api.PeerChannel({ channelId: bigInt(3) }), users: [], chats: [{ className: "Channel", broadcast }] });
  let answer;
  const { tg, asked } = offline(t, () => { if (typeof answer === "string") throw Object.assign(new Error(answer), { errorMessage: answer }); return answer; });
  answer = { peer: user, users: [person], chats: [] };
  assert.equal((await tg.resolve("nick_1")).id, REF.id);
  assert.equal(asked[0].className, "contacts.ResolveUsername");
  answer = channel(true);
  assert.deepEqual(await tg.resolve("news"), { kind: "channel" });
  answer = channel(false);
  assert.deepEqual(await tg.resolve("chat"), { kind: "group" });
  for (answer of ["USERNAME_NOT_OCCUPIED", "USERNAME_INVALID"]) assert.equal(await tg.resolve("nobody"), null);
  answer = "INTERNAL";
  await assert.rejects(tg.resolve("nobody"), { code: "TELEGRAM_FAILED" });
});
