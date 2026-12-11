import { SMTPServer } from "smtp-server";
import PostalMime from "postal-mime";

export const MAX_RAW_BYTES = 5 * 1024 * 1024;

function smtpError(message, responseCode) {
  return Object.assign(new Error(message), { responseCode });
}

export function extractCode(text) {
  // Email templates often put the code on another line and include CSS colors
  // such as #000000 before the actual verification code.
  const content = text.replace(/#[\da-f]{6,8}\b/giu, " ").replace(/\s+/gu, " ");
  const contextual = /(?:код|code|otp|verification|verify|подтверждени[ея]|пароль)[^\d]{0,80}(\d{4,8})/iu.exec(content);
  if (contextual) return contextual[1];
  const longer = /(?:^|\D)(\d{5,8})(?!\d)/u.exec(content);
  if (longer) return longer[1];
  const short = /(?:^|\D)(\d{4})(?!\d)/u.exec(content);
  return short?.[1] ?? null;
}

export function repairStoredCodes(db) {
  const suspicious = db.prepare("SELECT id, subject, body, code FROM messages WHERE code = '000000'");
  const update = db.prepare("UPDATE messages SET code = ? WHERE id = ?");
  db.transaction(() => {
    for (const message of suspicious.all()) {
      const code = extractCode(`${message.subject}\n${message.body}`);
      if (code !== message.code) update.run(code, message.id);
    }
  })();
}

const NAMED_ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", laquo: "«", raquo: "»", mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™" };

function decodeEntities(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/giu, (match, decimal, hex, name) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    const point = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

// Letters that came only as HTML are kept as plain text: scripts, styles and images are dropped,
// a link keeps its visible words and its address in brackets (the ERP never renders it as HTML).
export function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<(script|style|head|title|template|noscript|svg)\b[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/giu, (match, dq, sq, bare, inner) => {
      // Entities are decoded once, for the whole text below; here only the scheme is checked.
      const href = (dq ?? sq ?? bare ?? "").trim();
      const words = inner.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim();
      if (!/^(?:https?:|mailto:)/iu.test(decodeEntities(href))) return words;
      return words && decodeEntities(words) !== decodeEntities(href) ? `${words} (${href})` : href;
    })
    .replace(/<\s*(?:br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/table)\b[^>]*>/giu, "\n")
    .replace(/<[^>]*>/gu, " "))
    .replace(/[ \t\u00a0]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function attachmentList(email) {
  return (Array.isArray(email.attachments) ? email.attachments : []).slice(0, 20).map((item) => ({
    name: String(item.filename || "").replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 200),
    type: String(item.mimeType || "").slice(0, 100),
    size: item.content?.byteLength ?? item.content?.length ?? 0,
  }));
}

export function createMailStore({ db, mailDomain }) {
  const findAddress = db.prepare("SELECT id FROM addresses WHERE local_part = ? AND enabled = 1");
  const insertMessage = db.prepare(`
    INSERT INTO messages(address_id, recipient, sender, subject, body, code, received_at, attachments)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  function findRecipient(value) {
    if (typeof value !== "string") return null;
    const recipient = value.toLowerCase();
    const at = recipient.lastIndexOf("@");
    if (at < 1 || recipient.slice(at + 1) !== mailDomain) return null;
    const local = recipient.slice(0, at).split("+", 1)[0];
    const address = findAddress.get(local);
    return address ? { id: address.id, recipient } : null;
  }

  async function store(raw, recipients, fallbackSender = "") {
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    if (bytes.length > MAX_RAW_BYTES) throw new Error("Message too large");
    const email = await PostalMime.parse(bytes);
    const body = String(email.text || htmlToText(email.html || "")).slice(0, 200_000);
    const code = extractCode(`${email.subject || ""}\n${body}`);
    const sender = email.from?.address || fallbackSender || "unknown";
    const receivedAt = Date.now();
    const attachments = JSON.stringify(attachmentList(email));
    return db.transaction(() => {
      let stored = 0;
      for (const value of recipients) {
        const address = findRecipient(value);
        // An address may be disabled after SMTP RCPT TO or webhook delivery.
        if (!address) continue;
        insertMessage.run(address.id, address.recipient, sender, email.subject || "Без темы", body, code, receivedAt, attachments);
        stored += 1;
      }
      return stored;
    })();
  }

  return { findRecipient, store };
}

export function createMailServer({ db, mailDomain, tls, mailStore = createMailStore({ db, mailDomain }) }) {

  const server = new SMTPServer({
    name: `mx.${mailDomain}`,
    banner: "Mail inbox ready",
    size: MAX_RAW_BYTES,
    maxClients: 30,
    authOptional: true,
    disabledCommands: ["AUTH", ...(tls ? [] : ["STARTTLS"])],
    ...(tls ? { key: tls.key, cert: tls.cert } : {}),
    onRcptTo(address, session, callback) {
      if (!mailStore.findRecipient(address.address)) {
        callback(smtpError("Unknown recipient", 550));
        return;
      }
      if (session.envelope.rcptTo.length >= 10) {
        callback(smtpError("Too many recipients", 452));
        return;
      }
      callback();
    },
    onData(stream, session, callback) {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_RAW_BYTES) tooLarge = true;
        else chunks.push(chunk);
      });
      stream.on("error", (error) => callback(error));
      stream.on("end", async () => {
        if (tooLarge) return callback(smtpError("Message too large", 552));
        try {
          await mailStore.store(
            Buffer.concat(chunks),
            session.envelope.rcptTo.map((recipient) => recipient.address),
            session.envelope.mailFrom.address,
          );
          callback();
        } catch (error) {
          console.error("Could not store incoming email", error);
          callback(smtpError("Temporary storage error", 451));
        }
      });
    },
  });
  server.on("error", (error) => console.error("SMTP server error", error));
  return server;
}
