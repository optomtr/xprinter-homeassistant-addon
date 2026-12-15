// The only file that talks to Telegram (GramJS, MTProto client API). Everything else in the app uses
// this small interface, so tests replace it with a fake and the library can be swapped here alone.
// Errors leave this file normalised: { code: "FLOOD_WAIT", seconds } or one of the codes in mapError().
import { randomBytes } from "node:crypto";
import { Api, Logger, TelegramClient } from "telegram";
import { Raw } from "telegram/events/index.js";
import { StringSession } from "telegram/sessions/index.js";
import { UpdateConnectionState } from "telegram/network/index.js";
import { computeCheck } from "telegram/Password.js";
import bigInt from "big-integer";

const CODE_MAP = new Map([
  ["SESSION_PASSWORD_NEEDED", "PASSWORD_NEEDED"],
  ["PHONE_CODE_INVALID", "PHONE_CODE_INVALID"], ["PHONE_CODE_EXPIRED", "PHONE_CODE_INVALID"], ["PHONE_CODE_EMPTY", "PHONE_CODE_INVALID"],
  ["PASSWORD_HASH_INVALID", "PASSWORD_INVALID"],
  ["PHONE_NUMBER_INVALID", "PHONE_INVALID"], ["PHONE_NUMBER_BANNED", "PHONE_INVALID"], ["PHONE_NUMBER_UNOCCUPIED", "PHONE_INVALID"],
  ["PEER_ID_INVALID", "PEER_INVALID"], ["INPUT_USER_DEACTIVATED", "PEER_INVALID"], ["USER_ID_INVALID", "PEER_INVALID"],
  ["USER_PRIVACY_RESTRICTED", "PRIVACY"], ["PRIVACY_PREMIUM_REQUIRED", "PRIVACY"], ["USER_IS_BLOCKED", "PRIVACY"], ["YOU_BLOCKED_USER", "PRIVACY"],
  ["AUTH_KEY_UNREGISTERED", "NOT_AUTHORIZED"], ["SESSION_REVOKED", "NOT_AUTHORIZED"], ["SESSION_EXPIRED", "NOT_AUTHORIZED"],
  ["USER_DEACTIVATED", "NOT_AUTHORIZED"], ["USER_DEACTIVATED_BAN", "NOT_AUTHORIZED"], ["AUTH_KEY_DUPLICATED", "NOT_AUTHORIZED"],
]);

function mapError(error) {
  const message = String(error?.errorMessage || error?.message || "");
  if (typeof error?.seconds === "number" && /FLOOD/u.test(message)) return Object.assign(new Error("FLOOD_WAIT"), { code: "FLOOD_WAIT", seconds: error.seconds });
  // PEER_FLOOD: Telegram limited messages to strangers for this account — stop for an hour.
  if (message === "PEER_FLOOD") return Object.assign(new Error("FLOOD_WAIT"), { code: "FLOOD_WAIT", seconds: 3600 });
  const code = CODE_MAP.get(message);
  return Object.assign(new Error(code || "TELEGRAM_FAILED"), { code: code || "TELEGRAM_FAILED" });
}

async function call(fn) {
  try {
    return await fn();
  } catch (error) {
    throw mapError(error);
  }
}

function person(user) {
  if (!user || user.className !== "User") return null;
  const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || user.username || "";
  return {
    id: String(user.id), accessHash: user.accessHash == null ? "0" : String(user.accessHash),
    name, username: user.username || "", phone: user.phone || "",
    bot: !!user.bot, self: !!user.self, support: !!user.support,
  };
}

// A dead connection leaves a GramJS request waiting forever; reading and connecting must not hang with it.
function timed(promise, ms = 30_000) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT")), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const largestPhoto = (photo) => (photo?.sizes || []).filter((s) => s.className === "PhotoSize" || s.className === "PhotoSizeProgressive")
  .map((s) => ({ type: s.type, size: s.className === "PhotoSize" ? s.size : Math.max(...s.sizes) })).sort((a, b) => b.size - a.size)[0] || null;

const EXTENSIONS = { "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/mp4": "mp4", "video/webm": "webm", "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png", "application/x-tgsticker": "tgs" };

// What is attached: { kind, file: {name, size, mime, dcId, location()} | null }. `file` is set only when it can be downloaded.
function attachment(media) {
  switch (media?.className) {
    case undefined: case "MessageMediaEmpty": case "MessageMediaWebPage": return { kind: null, file: null };
    case "MessageMediaPhoto": {
      const photo = media.photo;
      const size = largestPhoto(photo);
      return { kind: "photo", file: size && { name: "photo.jpg", size: size.size, mime: "image/jpeg", dcId: photo.dcId,
        location: () => new Api.InputPhotoFileLocation({ id: photo.id, accessHash: photo.accessHash, fileReference: photo.fileReference, thumbSize: size.type }) } };
    }
    case "MessageMediaDocument": {
      const doc = media.document;
      if (doc?.className !== "Document") return { kind: media.voice ? "voice" : media.round ? "video_note" : media.video ? "video" : "file", file: null };
      const attr = (name) => doc.attributes.find((a) => a.className === `DocumentAttribute${name}`);
      const audio = attr("Audio"), video = attr("Video");
      const kind = attr("Sticker") ? "sticker" : audio ? (audio.voice ? "voice" : "audio") : video ? (video.roundMessage ? "video_note" : "video") : "file";
      return { kind, file: { name: attr("Filename")?.fileName || `${kind}.${EXTENSIONS[doc.mimeType] || "bin"}`, size: Number(doc.size), mime: doc.mimeType, dcId: doc.dcId,
        location: () => new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: "" }) } };
    }
    case "MessageMediaGeo": case "MessageMediaGeoLive": case "MessageMediaVenue": return { kind: "location", file: null };
    case "MessageMediaContact": return { kind: "contact", file: null };
    default: return { kind: "other", file: null };
  }
}

// A message of a private chat, or null: groups, channels and service lines («joined Telegram», calls) are not conversation.
export function privateMessage(message) {
  if (message?.className !== "Message" || message.peerId?.className !== "PeerUser") return null;
  const { kind, file } = attachment(message.media);
  return { id: message.id, userId: String(message.peerId.userId), out: !!message.out, text: String(message.message || ""), at: message.date * 1000,
    media: kind, file: file && { name: file.name, size: file.size } };
}

// Raw updates → the three things the app cares about. GramJS reports «connected» after every ping (9 s), so only
// the change from broken to connected counts as a reconnect.
export function updateHandler(handlers) {
  let down = false;
  return (update) => {
    switch (update?.className) {
      case "UpdateNewMessage": {
        const message = privateMessage(update.message);
        return message ? handlers.message(message) : undefined;
      }
      case "UpdateShortMessage":
        return handlers.message({ id: update.id, userId: String(update.userId), out: !!update.out, text: String(update.message || ""), at: update.date * 1000, media: null, file: null });
      case "UpdateReadHistoryOutbox":
        return update.peer?.className === "PeerUser" ? handlers.readOutbox({ userId: String(update.peer.userId), upTo: update.maxId }) : undefined;
      default:
        if (!(update instanceof UpdateConnectionState)) return undefined;
        if (update.state !== UpdateConnectionState.connected) { down = true; return undefined; }
        if (!down) return undefined;
        down = false;
        return handlers.reconnected();
    }
  };
}

const inputPeer = (ref) => new Api.InputPeerUser({ userId: bigInt(String(ref.id)), accessHash: bigInt(String(ref.accessHash || "0")) });
const randomLong = () => bigInt(randomBytes(7).toString("hex"), 16);

export function createTelegram({ apiId, apiHash, session = "" }) {
  const client = new TelegramClient(new StringSession(session || ""), Number(apiId), String(apiHash), {
    connectionRetries: 3, baseLogger: new Logger("none"),
    floodSleepThreshold: 10,    // longer waits come back to service.js as FLOOD_WAIT instead of silently holding the request
  });
  let listening = false;
  const creds = { apiId: Number(apiId), apiHash: String(apiHash) };
  return {
    // One handler for the life of the client: GramJS keeps it through its own reconnects.
    listen(handlers) {
      if (listening) return;
      listening = true;
      client.addEventHandler(updateHandler(handlers), new Raw({}));
    },
    async connect() {
      if ((await call(() => timed(client.connect(), 60_000))) === false) throw mapError(new Error("CONNECT_FAILED"));
    },
    // After its retries run out GramJS stays silent for good; the app then opens a new connection with the same session.
    alive: () => !!client.connected || !!client._sender?.isReconnecting,
    async sendCode(phone) {
      const result = await call(() => client.sendCode(creds, phone));
      return { phoneCodeHash: result.phoneCodeHash };
    },
    async signIn(phone, code, phoneCodeHash) {
      const result = await call(() => client.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: String(code) })));
      return person(result.user);
    },
    async checkPassword(password) {
      const params = await call(() => client.invoke(new Api.account.GetPassword()));
      const check = await call(() => computeCheck(params, password));
      const result = await call(() => client.invoke(new Api.auth.CheckPassword({ password: check })));
      return person(result.user);
    },
    exportSession: () => client.session.save(),
    async me() {
      return person(await call(() => client.getMe()));
    },
    async contacts() {
      const result = await call(() => timed(client.invoke(new Api.contacts.GetContacts({ hash: bigInt(0) }))));
      return (result.users || []).map(person).filter(Boolean);
    },
    async search(q) {
      const result = await call(() => timed(client.invoke(new Api.contacts.Search({ q, limit: 20 }))).catch((error) => {
        // Not a failure: Telegram does not search for so few letters, there is nobody to show.
        if (/^(?:QUERY_TOO_SHORT|SEARCH_QUERY_EMPTY)$/u.test(error?.errorMessage || "")) return { users: [] };
        throw error;
      }));
      return (result.users || []).map(person).filter(Boolean);
    },
    // Who exactly has this nick: a person, { kind } for what is not a person, null when Telegram says nobody has it.
    async resolve(username) {
      const result = await call(() => timed(client.invoke(new Api.contacts.ResolveUsername({ username }))).catch((error) => {
        if (/^USERNAME_(?:NOT_OCCUPIED|INVALID)$/u.test(error?.errorMessage || "")) return null;
        throw error;
      }));
      if (!result) return null;
      if (result.peer?.className !== "PeerUser") return { kind: (result.chats || [])[0]?.broadcast ? "channel" : "group" };
      const found = person((result.users || []).find((user) => String(user.id) === String(result.peer.userId)));
      if (!found) throw mapError(new Error("EMPTY_ANSWER"));
      return found;
    },
    async dialogs(limit = 100) {
      const list = await call(() => timed(client.getDialogs({ limit })));
      return list.filter((d) => d.isUser && d.entity).map((d) => ({ ...person(d.entity), lastAt: (d.date || 0) * 1000 })).filter((d) => d.id);
    },
    async importContact(phone, firstName, lastName = "") {
      const result = await call(() => client.invoke(new Api.contacts.ImportContacts({
        contacts: [new Api.InputPhoneContact({ clientId: randomLong(), phone, firstName: firstName || phone, lastName })],
      })));
      return person((result.users || [])[0]);
    },
    async send(ref, text) {
      const message = await call(() => client.sendMessage(inputPeer(ref), { message: text }));
      return { messageId: message.id, date: (message.date || 0) * 1000 };
    },
    async readOutboxMax(ref) {
      const result = await call(() => client.invoke(new Api.messages.GetPeerDialogs({ peers: [new Api.InputDialogPeer({ peer: inputPeer(ref) })] })));
      return Number(result.dialogs?.[0]?.readOutboxMaxId || 0);
    },
    async user(ref) {
      const peer = new Api.InputUser({ userId: bigInt(String(ref.id)), accessHash: bigInt(String(ref.accessHash || "0")) });
      return person((await call(() => timed(client.invoke(new Api.users.GetUsers({ id: [peer] })))))[0]);
    },
    // One request for up to 100 chats: the last message, what the person has read, how many we have not.
    async dialogStates(refs) {
      const result = await call(() => timed(client.invoke(new Api.messages.GetPeerDialogs({ peers: refs.map((ref) => new Api.InputDialogPeer({ peer: inputPeer(ref) })) }))));
      const people = new Map((result.users || []).map((user) => [String(user.id), person(user)]));
      return result.dialogs.filter((d) => d.peer?.className === "PeerUser").map((d) => {
        const id = String(d.peer.userId);
        return { id, top: d.topMessage || 0, readOutbox: d.readOutboxMaxId || 0, unread: d.unreadCount || 0, name: people.get(id)?.name || "", username: people.get(id)?.username || "" };
      });
    },
    // Oldest first; `before` and `after` are exclusive ids. Reading history does not mark anything as read.
    async history(ref, { before = null, after = 0, limit }) {
      const items = [];
      let offsetId = before || 0;
      let more = true;
      while (more && items.length <= limit) {
        const ask = Math.min(100, limit + 1 - items.length);
        const result = await call(() => timed(client.invoke(new Api.messages.GetHistory({ peer: inputPeer(ref), offsetId, offsetDate: 0, addOffset: 0, limit: ask, maxId: 0, minId: after || 0, hash: bigInt(0) }))));
        const raw = result.messages || [];
        more = raw.length >= ask;
        if (raw.length) offsetId = raw[raw.length - 1].id;
        items.push(...raw.map(privateMessage).filter((m) => m && m.userId === String(ref.id)));
      }
      return { items: items.slice(0, limit).reverse(), more: items.length > limit };
    },
    async media(ref, id) {
      const result = await call(() => timed(client.invoke(new Api.messages.GetMessages({ id: [new Api.InputMessageID({ id })] }))));
      const message = (result.messages || [])[0];
      const base = privateMessage(message);
      const { file } = base ? attachment(message.media) : { file: null };
      if (!file || base.userId !== String(ref.id)) return null;
      return {
        userId: base.userId, name: file.name, mime: file.mime, size: file.size,
        async* stream() {
          const parts = client.iterDownload({ file: file.location(), dcId: file.dcId, requestSize: 512 * 1024 })[Symbol.asyncIterator]();
          for (;;) {
            const part = await call(() => timed(parts.next()));
            if (part.done) return;
            yield part.value;
          }
        },
      };
    },
    async markRead(ref, upTo) {
      await call(() => timed(client.invoke(new Api.messages.ReadHistory({ peer: inputPeer(ref), maxId: upTo }))));
    },
    async logOut() {
      try {
        await call(() => timed(client.invoke(new Api.auth.LogOut())));     // offline must not block wiping the local data
      } finally {
        await client.destroy().catch(() => {});
      }
    },
    disconnect: () => client.destroy().catch(() => {}),    // destroy also stops the ping loop and the handlers
  };
}
