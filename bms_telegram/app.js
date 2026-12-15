// HTTP: :3000 — API for BMS ERP (X-API-Key); :8099 — Home Assistant ingress page (login, «Отключить»), proxy only.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./store.js";
import { createService } from "./service.js";
import { ApiError } from "./errors.js";
import { createTelegram } from "./tg.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const staticFiles = new Map([
  ["/", { type: "text/html; charset=utf-8", data: readFileSync(join(here, "public/index.html")) }],
  ["/app.js", { type: "text/javascript; charset=utf-8", data: readFileSync(join(here, "public/app.js")) }],
  ["/style.css", { type: "text/css; charset=utf-8", data: readFileSync(join(here, "public/style.css")) }],
]);

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function readJson(req, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => { size += chunk.length; if (size <= maxBytes) chunks.push(chunk); });
    req.on("end", () => {
      if (size > maxBytes) return reject(new ApiError(413, "too_large"));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { reject(new ApiError(400, "bad_request")); }
    });
    req.on("error", reject);
  });
}

const intParam = (value, min, max, def) => {
  if (value === null || value === "") return def;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
};

export async function startApp(options) {
  const {
    dataDir, apiKey, apiId, apiHash,
    httpHost = "127.0.0.1", httpPort = 3000,
    ingressHost = "127.0.0.1", ingressPort = null, ingressProxy = "172.30.32.2",
    telegramFactory = createTelegram, now, sleep,
  } = options;
  if (typeof apiKey !== "string" || apiKey.length < 24) throw new Error("api_key must be at least 24 characters");
  mkdirSync(dataDir, { recursive: true });
  const expectedApiKey = createHash("sha256").update(apiKey).digest();
  const db = openDatabase(join(dataDir, "tg.sqlite"));
  const service = createService({ db, dataDir, apiId, apiHash, telegramFactory, now, sleep });

  const apiAuthenticated = (req) => {
    const provided = req.headers["x-api-key"];
    return typeof provided === "string" && timingSafeEqual(createHash("sha256").update(provided).digest(), expectedApiKey);
  };

  async function erp(req, res, method, path, url) {
    if (!apiAuthenticated(req)) return json(res, 401, { error: "invalid_api_key" });
    if (method === "GET" && path === "/api/erp/status") return json(res, 200, service.status());
    if (method === "GET" && path === "/api/erp/contacts") {
      return json(res, 200, await service.searchContacts({ q: url.searchParams.get("q") || "", phone: url.searchParams.get("phone") || "", exact: url.searchParams.get("exact") === "1" }));
    }
    if (method === "POST" && path === "/api/erp/contacts/import") return json(res, 200, await service.importContact(await readJson(req)));
    if (method === "POST" && path === "/api/erp/send") return json(res, 200, await service.send(await readJson(req)));
    if (method === "GET" && path === "/api/erp/messages") {
      const limit = intParam(url.searchParams.get("limit"), 1, 50, 20);
      const before = intParam(url.searchParams.get("before"), 1, Number.MAX_SAFE_INTEGER, null);
      if (limit === undefined || before === undefined) return json(res, 400, { error: "bad_request" });
      return json(res, 200, service.messages({ limit, before }));
    }
    if (path.startsWith("/api/erp/chat/")) return chat(req, res, method, path.slice("/api/erp/chat/".length), url.searchParams);
    const m = /^\/api\/erp\/messages\/(\d+)$/u.exec(path);
    if (method === "GET" && m) return json(res, 200, await service.message(Number(m[1])));
    return json(res, 404, { error: "not_found" });
  }

  async function chat(req, res, method, door, params) {
    const { chats } = service;
    const bad = () => json(res, 400, { error: "bad_request" });
    const MAX = Number.MAX_SAFE_INTEGER;
    const MAX_ID = 2_147_483_647;    // message ids are int32 in Telegram
    if (method === "POST" && door === "watch") return json(res, 200, await chats.watch((await readJson(req))?.peer));
    if (method === "POST" && door === "unwatch") return json(res, 200, chats.unwatch((await readJson(req))?.chat));
    if (method === "POST" && door === "read") {
      const body = await readJson(req);
      if (!Number.isSafeInteger(body?.upTo) || body.upTo < 1 || body.upTo > MAX_ID) return bad();
      return json(res, 200, await chats.markRead(body.chat, body.upTo));
    }
    if (method === "GET" && door === "history") {
      const limit = intParam(params.get("limit"), 1, 100, 30);
      const before = intParam(params.get("before"), 1, MAX_ID, null);
      return limit === undefined || before === undefined ? bad() : json(res, 200, await chats.history(params.get("chat"), { limit, before }));
    }
    if (method === "GET" && door === "events") {
      const limit = intParam(params.get("limit"), 1, 500, 100);
      const after = intParam(params.get("after"), 0, MAX, 0);
      return limit === undefined || after === undefined ? bad() : json(res, 200, chats.events({ after, limit }));
    }
    if (method === "GET" && door === "media") {
      const id = intParam(params.get("id"), 1, MAX_ID, undefined);
      if (id === undefined) return bad();
      const file = await chats.media(params.get("chat"), id);
      res.writeHead(200, file.headers);
      // Headers are gone: a break midway can only cut the connection, so the ERP sees an incomplete file, not a short one.
      return pipeline(Readable.from(file.body, { objectMode: false }), res).catch(() => { res.destroy(); });
    }
    return json(res, 404, { error: "not_found" });
  }

  async function ui(req, res, method, path) {
    if (method === "GET" && path === "/ui/status") {
      return json(res, 200, { ...service.status(), stage: service.loginStage(), ...service.summary() });
    }
    if (method === "POST" && path === "/ui/login/phone") return json(res, 200, await service.loginPhone((await readJson(req)).phone));
    if (method === "POST" && path === "/ui/login/code") return json(res, 200, await service.loginCode((await readJson(req)).code));
    if (method === "POST" && path === "/ui/login/password") return json(res, 200, await service.loginPassword((await readJson(req)).password));
    if (method === "POST" && path === "/ui/logout") return json(res, 200, await service.logout());
    if (method === "GET" && path === "/ui/messages") return json(res, 200, service.messages({ limit: 20, before: null }));
    return json(res, 404, { error: "not_found" });
  }

  const handle = async (req, res, viaIngress) => {
    if (viaIngress && req.socket.remoteAddress !== ingressProxy) return json(res, 403, { error: "ingress_proxy_required" });
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", viaIngress ? "SAMEORIGIN" : "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'");
    try {
      const method = req.method || "GET";
      const url = new URL(req.url || "/", "http://localhost");
      const path = url.pathname;
      if (method === "GET" && path === "/api/health") return json(res, 200, { ok: true });
      if (!viaIngress) return path.startsWith("/api/erp/") ? await erp(req, res, method, path, url) : json(res, 404, { error: "not_found" });
      if (path.startsWith("/ui/")) return await ui(req, res, method, path);
      const file = method === "GET" ? staticFiles.get(path) : null;
      if (!file) return json(res, 404, { error: "not_found" });
      res.writeHead(200, { "Content-Type": file.type, "Cache-Control": "no-store" });
      return res.end(file.data);
    } catch (error) {
      if (error instanceof ApiError) return json(res, error.status, { error: error.code, ...error.extra });
      console.error("Request failed:", error?.code || error?.message || "unknown");
      return json(res, 500, { error: "internal" });
    }
  };

  const http = createServer((req, res) => handle(req, res, false));
  const ingress = ingressPort === null ? null : createServer((req, res) => handle(req, res, true));
  const listen = (server, port, host) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(server.address()); });
  });
  let httpAddress;
  let ingressAddress;
  try {
    httpAddress = await listen(http, httpPort, httpHost);
    if (ingress) ingressAddress = await listen(ingress, ingressPort, ingressHost);
  } catch (error) {
    http.close();
    ingress?.close();
    db.close();
    throw error;
  }
  service.cleanup();
  service.chats.start();
  const timer = setInterval(() => service.cleanup(), 60 * 60_000);
  timer.unref();
  return {
    httpAddress, ingressAddress,
    close: async () => {
      clearInterval(timer);
      service.close();
      await Promise.all([new Promise((r) => http.close(r)), ...(ingress ? [new Promise((r) => ingress.close(r))] : [])]);
      db.close();
    },
  };
}
