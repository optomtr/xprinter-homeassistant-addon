// The only file that talks to Telegram (GramJS, MTProto client API). Everything else in the app uses
// this small interface, so tests replace it with a fake and the library can be swapped here alone.
// Errors leave this file normalised: { code: "FLOOD_WAIT", seconds } or one of the codes in mapError().
import { randomBytes } from "node:crypto";
import { Api, Logger, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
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
  };
}

const inputPeer = (ref) => new Api.InputPeerUser({ userId: bigInt(String(ref.id)), accessHash: bigInt(String(ref.accessHash || "0")) });
const randomLong = () => bigInt(randomBytes(7).toString("hex"), 16);

export function createTelegram({ apiId, apiHash, session = "" }) {
  const client = new TelegramClient(new StringSession(session || ""), Number(apiId), String(apiHash), { connectionRetries: 3, baseLogger: new Logger("none") });
  const creds = { apiId: Number(apiId), apiHash: String(apiHash) };
  return {
    connect: () => call(() => client.connect()),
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
      const result = await call(() => client.invoke(new Api.contacts.GetContacts({ hash: bigInt(0) })));
      return (result.users || []).map(person).filter(Boolean);
    },
    async search(q) {
      const result = await call(() => client.invoke(new Api.contacts.Search({ q, limit: 20 })));
      return (result.users || []).map(person).filter(Boolean);
    },
    async dialogs(limit = 100) {
      const list = await call(() => client.getDialogs({ limit }));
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
    async logOut() {
      try {
        await call(() => client.invoke(new Api.auth.LogOut()));
      } finally {
        await client.disconnect().catch(() => {});
      }
    },
    disconnect: () => client.disconnect().catch(() => {}),
  };
}
