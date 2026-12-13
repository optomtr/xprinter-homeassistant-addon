import { existsSync, readFileSync } from "node:fs";
import { startApp } from "./app.js";

const haOptions = existsSync("/data/options.json") ? JSON.parse(readFileSync("/data/options.json", "utf8")) : null;
const apiKey = haOptions?.api_key ?? process.env.API_KEY;
const apiId = Number(haOptions?.api_id ?? process.env.API_ID ?? 0);
const apiHash = String(haOptions?.api_hash ?? process.env.API_HASH ?? "");
if (typeof apiKey !== "string" || apiKey.length < 24) {
  console.error("Configure api_key (at least 24 characters) in Home Assistant app options");
  process.exit(1);
}
if (!apiId || apiHash.length < 16) console.log("api_id/api_hash are not set: the login page will ask to fill them in");

const app = await startApp({
  dataDir: process.env.DATA_DIR || "./data",
  apiKey, apiId, apiHash,
  httpHost: process.env.HTTP_HOST || "0.0.0.0",
  httpPort: Number(process.env.HTTP_PORT || 3000),
  ingressHost: process.env.INGRESS_HOST || "0.0.0.0",
  ingressPort: Number(process.env.INGRESS_PORT || 8099),
});
console.log(`BMS ERP API on ${app.httpAddress.address}:${app.httpAddress.port}`);
console.log(`Home Assistant ingress on ${app.ingressAddress.address}:${app.ingressAddress.port}`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    app.close().then(() => process.exit(0)).catch(() => process.exit(1));
  });
}
