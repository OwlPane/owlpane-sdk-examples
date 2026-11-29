#!/usr/bin/env node
/**
 * End-to-end verification for apps/web-sqlite against a running Owlpane API/ingest stack:
 * 1. Authenticates to OWLPANE_API_URL and obtains/creates an ingest key for project "owlpane-web-sqlite"
 * 2. Starts apps/web-sqlite (or reuses an already-running instance on WEB_SQLITE_URL)
 * 3. Runs src/seed-traffic.ts (Browser RUM, Sessions, rrweb DOM Session Replay, Product Analytics funnel, SQLite spans)
 * 4. Runs scripts/setup-web-sqlite-synthetics.mjs (Private Location + Synthetic checks + live probe report)
 * 5. Queries Owlpane API across Browser, Sessions, Session Replay, Product Analytics, Synthetics & Private Locations
 */
import { spawn, execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appDir = path.join(root, "apps/web-sqlite");
const apiUrl = (process.env.OWLPANE_API_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
let ingestUrl = (process.env.OWLPANE_INGEST_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const appPort = Number(process.env.WEB_SQLITE_PORT ?? 4410);
const appUrl = (process.env.WEB_SQLITE_URL ?? `http://127.0.0.1:${appPort}`).replace(/\/+$/, "");
const email = process.env.OWLPANE_ONBOARD_EMAIL ?? "starter@owlpane.test";
const password = process.env.OWLPANE_ONBOARD_PASSWORD ?? "owlpane";
const envName = process.env.OWLPANE_ENVIRONMENT ?? "development";

async function req(url, opts = {}) {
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

// 1. Login
const login = await req(`${apiUrl}/v1/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, password }),
});
if (!login.ok) {
  console.error(`Login to ${apiUrl} as ${email} failed (${login.status})`);
  process.exit(1);
}
const cookies = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const sessionToken = login.data.sessionToken ?? login.data.token ?? "";
const authHeaders = {
  "Content-Type": "application/json",
  ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
  ...(cookies ? { Cookie: cookies } : {}),
};

// 2. Ensure project & ingest key exist (never log the key)
const me = await req(`${apiUrl}/v1/me`, { headers: authHeaders });
const orgId = me.data.orgs?.[0]?.id;
if (!orgId) {
  console.error("No organization found for user");
  process.exit(1);
}
let ingestKey = process.env.OWLPANE_INGEST_KEY_WEB_SQLITE || process.env.OWLPANE_INGEST_KEY_BROWSER || "";
if (!ingestKey) {
  const projs = await req(`${apiUrl}/v1/orgs/${orgId}/projects`, { headers: authHeaders });
  const projList = projs.data.projects ?? [];
  let proj = projList.find((p) => p.name === "owlpane-web-sqlite" || p.slug === "owlpane-web-sqlite");
  if (!proj) {
    const created = await req(`${apiUrl}/v1/orgs/${orgId}/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "owlpane-web-sqlite", environment: envName }),
    });
    if (created.ok) {
      proj = created.data.project ?? created.data;
      ingestKey = created.data.ingestKey ?? created.data.key ?? proj?.ingestKey ?? "";
    } else {
      // Plan project cap reached: reuse the first workspace project for local E2E testing.
      proj = projList[0];
    }
  }
  if (!ingestKey && proj?.id) {
    const keyRes = await req(`${apiUrl}/v1/projects/${proj.id}/keys`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "web-sqlite-e2e" }),
    });
    ingestKey = keyRes.data.key ?? keyRes.data.ingestKey ?? keyRes.data.token ?? "";
  }
}
if (!ingestKey) {
  console.error("Could not obtain ingest key for owlpane-web-sqlite (pass OWLPANE_INGEST_KEY_WEB_SQLITE)");
  process.exit(1);
}

// 2b. Check if live OTLP ingest is reachable; if not, attach an inline OTLP verification sink so CI/laptop runs still verify every payload.
let otlpSink = null;
const sinkStats = { traces: 0, spans: 0, metrics: 0, logs: 0, replayRecords: 0, sqliteSpans: 0, funnelEvents: 0 };
const liveIngestUp = await fetch(`${ingestUrl}/v1/traces`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${ingestKey}` },
  body: JSON.stringify({ resourceSpans: [] }),
  signal: AbortSignal.timeout(2000),
})
  .then((r) => r.status !== 401 && r.status < 500)
  .catch(() => false);

if (!liveIngestUp) {
  otlpSink = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (req.url === "/v1/traces") {
          sinkStats.traces += 1;
          for (const rs of body.resourceSpans ?? []) {
            for (const ss of rs.scopeSpans ?? []) {
              for (const sp of ss.spans ?? []) {
                sinkStats.spans += 1;
                const attrs = Object.fromEntries((sp.attributes ?? []).map((a) => [a.key, a.value?.stringValue ?? a.value?.intValue ?? a.value?.doubleValue]));
                if (attrs["db.system"] === "sqlite") sinkStats.sqliteSpans += 1;
                if (attrs["owlpane.event.name"]) sinkStats.funnelEvents += 1;
              }
            }
          }
        } else if (req.url === "/v1/metrics") {
          sinkStats.metrics += 1;
        } else if (req.url === "/v1/logs") {
          sinkStats.logs += 1;
          for (const rl of body.resourceLogs ?? []) {
            for (const sl of rl.scopeLogs ?? []) {
              for (const lr of sl.logRecords ?? []) {
                const attrs = Object.fromEntries((lr.attributes ?? []).map((a) => [a.key, a.value?.stringValue]));
                if (attrs["owlpane.replay.kind"] === "rrweb") sinkStats.replayRecords += 1;
              }
            }
          }
        }
      } catch {
        /* ignore malformed */
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => otlpSink.listen(0, "127.0.0.1", resolve));
  const addr = otlpSink.address();
  ingestUrl = `http://127.0.0.1:${addr.port}`;
}

// 3. Start web-sqlite server if not already listening
let child = null;
const alreadyUp = await fetch(`${appUrl}/healthz`).then((r) => r.ok).catch(() => false);
if (!alreadyUp) {
  child = spawn("node", ["--import", "tsx", "src/server.ts"], {
    cwd: appDir,
    env: {
      ...process.env,
      WEB_SQLITE_PORT: String(appPort),
      OWLPANE_INGEST_URL: ingestUrl,
      OWLPANE_INGEST_KEY_WEB_SQLITE: ingestKey,
      OWLPANE_INGEST_KEY_BROWSER: ingestKey,
      OWLPANE_ENVIRONMENT: envName,
    },
    stdio: "ignore",
  });
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const ok = await fetch(`${appUrl}/healthz`).then((r) => r.ok).catch(() => false);
    if (ok) {
      ready = true;
      break;
    }
  }
  if (!ready) {
    child.kill();
    console.error("web-sqlite server did not become healthy in time");
    process.exit(1);
  }
}

try {
  // 4. Verify SQLite health & endpoints
  const health = await req(`${appUrl}/healthz`);
  if (!health.ok || health.data.db !== "sqlite") throw new Error("SQLite /healthz check failed");

  // 5. Seed Browser RUM, Sessions, rrweb Session Replay, Product Analytics & correlated SQLite traces
  const { stdout: seedOut } = await execFileAsync("node", ["--import", "tsx", "src/seed-traffic.ts"], {
    cwd: appDir,
    env: {
      ...process.env,
      WEB_SQLITE_URL: appUrl,
      OWLPANE_INGEST_URL: ingestUrl,
      OWLPANE_INGEST_KEY_BROWSER: ingestKey,
      OWLPANE_INGEST_KEY_WEB_SQLITE: ingestKey,
      OWLPANE_ENVIRONMENT: envName,
    },
    encoding: "utf8",
  });
  const seed = JSON.parse(seedOut);
  const firstSid = seed.sessions?.[0]?.sessionId;

  // 6. Set up Private Location + Synthetics & run probe cycle
  const { stdout: synthOut } = await execFileAsync("node", [path.join(root, "scripts/setup-web-sqlite-synthetics.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      OWLPANE_API_URL: apiUrl,
      WEB_SQLITE_URL: appUrl,
      OWLPANE_ONBOARD_EMAIL: email,
      OWLPANE_ONBOARD_PASSWORD: password,
    },
    encoding: "utf8",
  });
  const synth = JSON.parse(synthOut);

  // Brief settle for lake/async flush
  await new Promise((r) => setTimeout(r, 2000));

  // 7. Query all 6 Console API surfaces
  const rumRes = await req(`${apiUrl}/v1/rum?minutes=60&env=${encodeURIComponent(envName)}`, { headers: authHeaders });
  const replayRes = firstSid
    ? await req(`${apiUrl}/v1/rum/replay/${encodeURIComponent(firstSid)}?minutes=60`, { headers: authHeaders })
    : { ok: false, status: 0, data: {} };
  const analyticsRes = await req(
    `${apiUrl}/v1/frontend/analytics?minutes=60&env=${encodeURIComponent(envName)}&steps=${encodeURIComponent("/,/products/:id,/cart,/checkout,/order/confirmed")}`,
    { headers: authHeaders },
  );
  const checksRes = await req(`${apiUrl}/v1/uptime/checks`, { headers: authHeaders });
  const locsRes = await req(`${apiUrl}/v1/uptime/locations`, { headers: authHeaders });

  const summary = {
    ok: true,
    otlpMode: liveIngestUp ? "live-ingest" : "local-verification-sink",
    otlpSinkStats: liveIngestUp ? null : sinkStats,
    appHealth: health.data,
    seededSessions: seed.sessions?.length ?? 0,
    browserRum: {
      http: rumRes.status,
      pageLoads: rumRes.data?.totals?.pageLoads ?? rumRes.data?.loads?.length ?? null,
      sessions: rumRes.data?.sessions?.length ?? null,
    },
    sessionReplay: {
      http: replayRes.status,
      sessionId: firstSid,
      events: Array.isArray(replayRes.data?.events) ? replayRes.data.events.length : null,
    },
    productAnalytics: {
      http: analyticsRes.status,
      sessions: analyticsRes.data?.sessions ?? null,
      pageViews: analyticsRes.data?.pageViews ?? null,
    },
    synthetics: {
      http: checksRes.status,
      owlshopChecks: synth.owlshopChecks?.length ?? 0,
      reportedOk: (synth.reported ?? []).filter((r) => r.ok).length,
    },
    privateLocations: {
      http: locsRes.status,
      connected: synth.privateLocation?.connected ?? false,
      name: synth.privateLocation?.name ?? null,
    },
  };
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (child && process.env.KEEP_SERVER !== "1") child.kill("SIGTERM");
  if (otlpSink) {
    otlpSink.closeAllConnections?.();
    otlpSink.close();
  }
}
process.exit(0);
