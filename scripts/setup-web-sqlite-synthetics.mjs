#!/usr/bin/env node
/**
 * Configures a Private Location + Synthetic checks for the OwlShop SQLite web app,
 * executes one real private-location agent heartbeat/claim/probe/report cycle, and
 * prints live status for Synthetics and Private Locations.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(root, ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0 && !process.env[trimmed.slice(0, eq)]) {
      process.env[trimmed.slice(0, eq)] = trimmed.slice(eq + 1).replace(/^['"]|['"]$/g, "");
    }
  }
}

const apiUrl = (process.env.OWLPANE_API_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
const appUrl = (process.env.WEB_SQLITE_URL ?? "http://127.0.0.1:4410").replace(/\/+$/, "");
const email = process.env.OWLPANE_ONBOARD_EMAIL ?? "scale@owlpane.test";
const password = process.env.OWLPANE_ONBOARD_PASSWORD ?? "owlpane";
const locName = process.env.OWLPANE_PRIVATE_LOCATION_NAME ?? "local-dev";

async function jsonReq(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data, headers: res.headers };
}

// 1. Authenticate with API
const login = await jsonReq(`${apiUrl}/v1/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, password }),
});
if (!login.ok) {
  console.error("Login failed:", login.status, login.data);
  process.exit(1);
}
const cookies = login.headers.getSetCookie?.() ?? [];
const cookieHeader = cookies.map((c) => c.split(";")[0]).join("; ");
const sessionToken = login.data.sessionToken ?? login.data.token ?? "";
const authHeaders = {
  "Content-Type": "application/json",
  ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
  ...(cookieHeader ? { Cookie: cookieHeader } : {}),
};

// 2. Create or rotate Private Location token
let locToken = "";
const locs = await jsonReq(`${apiUrl}/v1/uptime/locations`, { headers: authHeaders });
const exists = (locs.data.locations ?? []).some((l) => l.name === locName);
if (!exists) {
  const created = await jsonReq(`${apiUrl}/v1/uptime/locations`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ name: locName }),
  });
  if (!created.ok) {
    console.error("Could not create private location:", created.status, created.data);
    process.exit(1);
  }
  locToken = created.data.token;
} else {
  const rotated = await jsonReq(`${apiUrl}/v1/uptime/locations/${encodeURIComponent(locName)}/token`, {
    method: "POST",
    headers: authHeaders,
  });
  if (!rotated.ok) {
    console.error("Could not rotate private location token:", rotated.status, rotated.data);
    process.exit(1);
  }
  locToken = rotated.data.token;
}

// 3. Ensure Synthetic checks targeting OwlShop SQLite exist on private:<locName>
const existingChecks = (await jsonReq(`${apiUrl}/v1/uptime/checks`, { headers: authHeaders })).data.checks ?? [];
const desired = [
  {
    name: "OwlShop SQLite Health",
    url: `${appUrl}/healthz`,
    method: "GET",
    expectedStatus: "200",
    bodyMatch: '"db":"sqlite"',
    serviceName: "owlpane-web-sqlite",
    region: `private:${locName}`,
    intervalMinutes: 1,
    timeoutSeconds: 10,
    enabled: true,
    tags: ["sqlite", "sdk-example"],
  },
  {
    name: "OwlShop Products API",
    url: `${appUrl}/api/products`,
    method: "GET",
    expectedStatus: "200",
    bodyMatch: "eBPF Telemetry Probe Kit",
    serviceName: "owlpane-web-sqlite",
    region: `private:${locName}`,
    intervalMinutes: 1,
    timeoutSeconds: 10,
    enabled: true,
    tags: ["sqlite", "api", "sdk-example"],
  },
];

for (const spec of desired) {
  if (existingChecks.some((c) => c.name === spec.name)) continue;
  const created = await jsonReq(`${apiUrl}/v1/uptime/checks`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(spec),
  });
  if (!created.ok) {
    console.warn("Could not create synthetic check", spec.name, created.status, created.data);
  }
}

// 4. Run one Private Location agent cycle: heartbeat -> claim -> probe -> report
const agentHeaders = {
  "Content-Type": "application/json",
  Authorization: `Bearer ${locToken}`,
};
const hb = await jsonReq(`${apiUrl}/v1/uptime/agent/heartbeat`, {
  method: "POST",
  headers: agentHeaders,
  body: JSON.stringify({ version: "1.0.0" }),
});
if (!hb.ok) {
  console.error("Private location heartbeat failed:", hb.status, hb.data);
  process.exit(1);
}

const claimed = await jsonReq(`${apiUrl}/v1/uptime/agent/claim`, {
  method: "POST",
  headers: agentHeaders,
  body: JSON.stringify({ limit: 10 }),
});

const reported = [];
for (const c of claimed.data.checks ?? []) {
  const t0 = Date.now();
  let ok = false;
  let status = null;
  let error = null;
  try {
    const r = await fetch(c.url, { method: c.method || "GET", signal: AbortSignal.timeout((c.timeoutSeconds || 10) * 1000) });
    status = r.status;
    const body = await r.text();
    const statusOk = String(c.expectedStatus || "200").split(",").map((s) => s.trim()).includes(String(status));
    const matchOk = !c.bodyMatch || body.includes(c.bodyMatch);
    ok = statusOk && matchOk;
    if (!ok) error = !statusOk ? `HTTP ${status}` : `Body missing ${c.bodyMatch}`;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const latencyMs = Math.max(1, Date.now() - t0);
  await jsonReq(`${apiUrl}/v1/uptime/agent/report`, {
    method: "POST",
    headers: agentHeaders,
    body: JSON.stringify({ checkId: c.id, result: { ok, status, latencyMs, error, tlsDaysLeft: null } }),
  });
  reported.push({ id: c.id, url: c.url, ok, status, latencyMs });
}

const finalLocs = (await jsonReq(`${apiUrl}/v1/uptime/locations`, { headers: authHeaders })).data.locations ?? [];
const finalChecks = (await jsonReq(`${apiUrl}/v1/uptime/checks`, { headers: authHeaders })).data.checks ?? [];
console.log(
  JSON.stringify(
    {
      ok: true,
      privateLocation: finalLocs.find((l) => l.name === locName) ?? null,
      reported,
      owlshopChecks: finalChecks
        .filter((c) => c.serviceName === "owlpane-web-sqlite" || c.name.startsWith("OwlShop"))
        .map((c) => ({ id: c.id, name: c.name, status: c.status, region: c.region, lastResult: c.lastResult })),
    },
    null,
    2,
  ),
);
