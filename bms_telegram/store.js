// Storage: SQLite journal + limits, and the encrypted Telegram session on disk.
// Session: /data/session.enc = iv(12) | tag(16) | AES-256-GCM ciphertext; key: /data/session.key (32 random bytes, 0600).
// Both files are listed in config.yaml backup_exclude: a Home Assistant backup never carries the session.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

export function openDatabase(path) {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("secure_delete = ON");   // a forgotten conversation is overwritten in the file, not only unlinked
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      key TEXT,
      status TEXT NOT NULL,             -- sent | read | failed
      error TEXT,
      peer_id TEXT, peer_hash TEXT, peer_name TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '',
      message_id INTEGER,
      lead_id TEXT, by_user TEXT, kind TEXT,
      created_at INTEGER NOT NULL,
      sent_at INTEGER, read_at INTEGER, read_checked_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS messages_key_ok ON messages(key) WHERE status != 'failed';
    CREATE INDEX IF NOT EXISTS messages_sent ON messages(sent_at) WHERE status != 'failed';
    CREATE TABLE IF NOT EXISTS new_peers (day TEXT NOT NULL, peer_id TEXT NOT NULL, PRIMARY KEY(day, peer_id));
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    -- 0.2.0: people the ERP asked to watch, and what happened in those chats (30 days).
    CREATE TABLE IF NOT EXISTS chats (
      chat TEXT PRIMARY KEY,            -- HMAC of the Telegram id, the only name of the chat outside
      peer_id TEXT NOT NULL UNIQUE, peer_hash TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
      seen_id INTEGER NOT NULL DEFAULT 0,   -- everything up to this message id is already in chat_events
      read_id INTEGER NOT NULL DEFAULT 0,   -- the person has read our messages up to this id
      watched_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      chat TEXT NOT NULL, kind TEXT NOT NULL,   -- in | out | read
      msg_id INTEGER NOT NULL, text TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, media TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS chat_events_once ON chat_events(chat, msg_id) WHERE kind != 'read';
  `);
  return db;
}

export function kv(db) {
  const get = db.prepare("SELECT v FROM kv WHERE k = ?");
  const set = db.prepare("INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v");
  const del = db.prepare("DELETE FROM kv WHERE k = ?");
  return {
    get: (k) => { const row = get.get(k); return row ? JSON.parse(row.v) : null; },
    set: (k, v) => set.run(k, JSON.stringify(v)),
    del: (k) => del.run(k),
  };
}

export function sessionFiles(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const encPath = join(dataDir, "session.enc");
  const keyPath = join(dataDir, "session.key");
  const readKey = () => (existsSync(keyPath) ? readFileSync(keyPath) : null);
  function atomicWrite(path, data) {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, path);
  }
  function derive(label) {
    const key = readKey();
    return key && key.length === 32 ? Buffer.from(hkdfSync("sha256", key, "bms-telegram", label, 32)) : null;
  }
  return {
    exists: () => existsSync(encPath) && existsSync(keyPath),
    load() {
      const key = readKey();
      if (!key || key.length !== 32 || !existsSync(encPath)) return null;
      const raw = readFileSync(encPath);
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
      } catch {
        return null;
      }
    },
    save(session) {
      let key = readKey();
      if (!key || key.length !== 32) {
        key = randomBytes(32);
        atomicWrite(keyPath, key);
      }
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(String(session), "utf8"), cipher.final()]);
      atomicWrite(encPath, Buffer.concat([iv, cipher.getAuthTag(), body]));
    },
    wipe() {
      rmSync(encPath, { force: true });
      rmSync(keyPath, { force: true });
    },
    // HMAC keys for peer tokens and chat names, derived from the session key: disconnecting deletes it, so they all die.
    peerKey: () => derive("peer-token"),
    chatKey: () => derive("chat-id"),
  };
}

export function signPeer(peerKey, peer) {
  const body = Buffer.from(JSON.stringify({ id: peer.id, accessHash: peer.accessHash, name: peer.name || "", username: peer.username || "" })).toString("base64url");
  return `${body}.${createHmac("sha256", peerKey).update(body).digest("base64url")}`;
}

export function verifyPeer(peerKey, token) {
  if (!peerKey || typeof token !== "string" || token.length > 2000) return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", peerKey).update(body).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const peer = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return peer && /^\d+$/u.test(String(peer.id)) ? peer : null;
  } catch {
    return null;
  }
}
