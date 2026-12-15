// What the «Telegram» field of a lead means: @nick, a t.me link or a phone number. Pure parsing, no network.
const digits = (value) => String(value || "").replace(/\D/gu, "");
// Telegram's own rule; four letters exist too (bought names). Anything else cannot belong to anybody.
const NICK = /^[a-z][a-z0-9_]{3,31}$/u;
const LINK = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/(.*)$/iu;
const NOT_PEOPLE = new Set(["joinchat", "addstickers", "addemoji", "addlist", "addtheme", "share", "proxy", "socks", "c", "s", "iv", "login", "invoice", "setlanguage", "bg", "giftcode", "boost"]);

// Uzbek numbers are written without the country code as often as with it.
export const fullPhone = (value) => { const d = digits(value); return d.length === 9 ? `998${d}` : d; };

// → null: an ordinary search · {phone} · {nick, possible} · {notPerson: true}: an invite or another link that is nobody's.
// `exact` is the caller's word that plain text is a nick or a number too; without it only «@» and links are.
export function parseExact(query, exact = false) {
  const raw = String(query || "").trim().slice(0, 300);
  if (!raw) return null;
  const link = LINK.exec(raw)?.[1] ?? /^tg:\/\/resolve\?(?:.*&)?domain=([^&#]*)/iu.exec(raw)?.[1] ?? /^(?:https?:\/\/)?(?!www\.)([a-z0-9_]+)\.t\.me\/?$/iu.exec(raw)?.[1];
  if (link !== undefined) {
    const first = link.split(/[/?#]/u)[0].trim();
    const number = /^(?:\+|%2b)(\d{9,15})$/iu.exec(first);
    if (number) return { phone: fullPhone(number[1]) };
    if (!first || /^(?:\+|%2b)/iu.test(first) || NOT_PEOPLE.has(first.toLowerCase())) return { notPerson: true };
    return nickOf(first);
  }
  if (raw.startsWith("@")) return nickOf(raw.slice(1));
  if (!exact) return null;
  return /^[+\d\s().-]+$/u.test(raw) && digits(raw).length >= 9 ? { phone: fullPhone(raw) } : nickOf(raw);
}

function nickOf(value) {
  const nick = value.trim().replace(/^@/u, "").toLowerCase();
  return { nick, possible: NICK.test(nick) };
}
