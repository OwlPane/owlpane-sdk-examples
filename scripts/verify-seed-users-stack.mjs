#!/usr/bin/env node
/**
 * Full-stack verification across ALL Owlpane seed users and storage/ingestion modes:
 *   lake (R2) | lake_realtime (R2 + ClickHouse) | realtime (ClickHouse only)
 * plus Redpanda replay log, Valkey cache/usage counter, Rust lake-engine, ingest gateway, and API read-back.
 *
 * Usage:
 *   node scripts/verify-seed-users-stack.mjs
 *   node scripts/verify-seed-users-stack.mjs --only=free-realtime,starter-lake,starter-lake-realtime,starter-realtime,business-realtime
 *   node scripts/verify-seed-users-stack.mjs --docker-context=kiri
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
const EXAMPLES_ROOT = resolve(__dir, "..");
const API_ROOT = resolve(EXAMPLES_ROOT, "../api");
const CACHE_PATH = resolve(EXAMPLES_ROOT, ".clawness/seed-verify-keys.json");

const API_URL = (process.env.OWLPANE_API_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
const WRITER_URL = (process.env.OWLPANE_LAKE_WRITER_URL ?? "http://127.0.0.1:4105").replace(/\/+$/, "");
const ENGINE_URL = (process.env.OWLPANE_LAKE_ENGINE_URL ?? "http://127.0.0.1:4120").replace(/\/+$/, "");
const INGEST_URL = (process.env.OWLPANE_INGEST_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const PASSWORD = process.env.OWLPANE_SEED_PASSWORD ?? "owlpane";

const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
const ONLY_SLUGS = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const DOCKER_CTX = process.argv.find((a) => a.startsWith("--docker-context="))?.slice("--docker-context=".length)
  ?? process.env.OWLPANE_DOCKER_CONTEXT ?? "kiri";

const SEED_USERS = [
  { email: "starter@owlpane.test", slug: "free", plan: "free", mode: "lake", hasProjects: true },
  { email: "team@owlpane.test", slug: "starter", plan: "starter", mode: "lake", hasProjects: true },
  { email: "scale@owlpane.test", slug: "team", plan: "team", mode: "lake", hasProjects: true },
  { email: "enterprise@owlpane.test", slug: "enterprise", plan: "enterprise", mode: "lake", hasProjects: true },
  { email: "trial@owlpane.test", slug: "trial", plan: "free", mode: "lake", hasProjects: true },
  { email: "onboarding-plan@owlpane.test", slug: "onboarding-plan", plan: "free", mode: "lake", hasProjects: false },
  { email: "free-lake@owlpane.test", slug: "free-lake", plan: "free", mode: "lake", hasProjects: true },
  { email: "free-lake-realtime@owlpane.test", slug: "free-lake-realtime", plan: "free", mode: "lake_realtime", hasProjects: true },
  { email: "free-realtime@owlpane.test", slug: "free-realtime", plan: "free", mode: "realtime", hasProjects: true },
  { email: "starter-lake@owlpane.test", slug: "starter-lake", plan: "starter", mode: "lake", hasProjects: true },
  { email: "starter-lake-realtime@owlpane.test", slug: "starter-lake-realtime", plan: "starter", mode: "lake_realtime", hasProjects: true },
  { email: "starter-realtime@owlpane.test", slug: "starter-realtime", plan: "starter", mode: "realtime", hasProjects: true },
  { email: "business-lake@owlpane.test", slug: "business-lake", plan: "team", mode: "lake", hasProjects: true },
  { email: "business-lake-realtime@owlpane.test", slug: "business-lake-realtime", plan: "team", mode: "lake_realtime", hasProjects: true },
  { email: "business-realtime@owlpane.test", slug: "business-realtime", plan: "team", mode: "realtime", hasProjects: true },
];

function readEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const apiEnv = readEnvFile(resolve(API_ROOT, ".env"));
const LAKE_INGEST_TOKEN = process.env.OWLPANE_LAKE_INGEST_TOKEN ?? apiEnv.OWLPANE_LAKE_INGEST_TOKEN ?? "";

function dockerExec(container, args) {
  const ctxArgs = DOCKER_CTX ? ["--context", DOCKER_CTX] : [];
  return execFileSync("docker", [...ctxArgs, "exec", container, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

async function apiJson(path, { method = "GET", token, body } = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${data?.message ?? text.slice(0, 140)}`);
  return data;
}

function loadKeyCache() {
  try { return JSON.parse(readFileSync(CACHE_PATH, "utf8")); } catch { return {}; }
}

function saveKeyCache(cache) {
  mkdirSync(dirname(CACHE_PATH), { recursive: true });
  writeFileSync(CACHE_PATH, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  chmodSync(CACHE_PATH, 0o600);
}

async function keyValid(key) {
  if (!key || !/^owl_ing_[a-f0-9]{48}$/.test(key)) return false;
  try {
    const res = await fetch(`${INGEST_URL}/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ resourceSpans: [] }),
      signal: AbortSignal.timeout(8_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function pgR2Rows(tenantId) {
  const sql = `SELECT COALESCE(SUM(row_count), 0)::bigint FROM obs_r2_files WHERE tenant_id = '${tenantId.replace(/'/g, "''")}'`;
  const out = dockerExec("stumpcam-owlpane-db-1", ["psql", "-U", "owlpane", "-d", "owlpane", "-tAc", sql]);
  return Number(out || "0");
}

function chMarkerRows(tenantId, marker) {
  const t = tenantId.replace(/'/g, "''");
  const m = marker.replace(/'/g, "''");
  const q = `SELECT count() FROM owlpane.telemetry WHERE tenant_id = '${t}' AND (body LIKE '%${m}%' OR otel_json LIKE '%${m}%') FORMAT TabSeparated`;
  const out = dockerExec("stumpcam-clickhouse-1", ["clickhouse-client", "--query", q]);
  return Number(out || "0");
}

async function emitOtlpAllSignals({ key, service, env, marker, traceId, spanId }) {
  const nowNs = String(BigInt(Date.now()) * 1_000_000n);
  const startNs = String(BigInt(Date.now() - 25) * 1_000_000n);
  const resource = {
    attributes: [
      { key: "service.name", value: { stringValue: service } },
      { key: "deployment.environment.name", value: { stringValue: env } },
      { key: "owlpane.seed.verify", value: { stringValue: marker } },
    ],
  };

  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
  const payloads = [
    ["/v1/traces", {
      resourceSpans: [{
        resource,
        scopeSpans: [{
          scope: { name: "owlpane.seed.verify", version: "1.0.0" },
          spans: [{
            traceId,
            spanId,
            name: `GET /seed-verify/${marker}`,
            kind: 2,
            startTimeUnixNano: startNs,
            endTimeUnixNano: nowNs,
            attributes: [
              { key: "http.request.method", value: { stringValue: "GET" } },
              { key: "http.response.status_code", value: { intValue: "200" } },
              { key: "seed.marker", value: { stringValue: marker } },
            ],
            status: { code: 1 },
          }],
        }],
      }],
    }],
    ["/v1/logs", {
      resourceLogs: [{
        resource,
        scopeLogs: [{
          scope: { name: "owlpane.seed.verify", version: "1.0.0" },
          logRecords: [{
            timeUnixNano: nowNs,
            observedTimeUnixNano: nowNs,
            severityNumber: 9,
            severityText: "INFO",
            body: { stringValue: `seed verification log ${marker}` },
            traceId,
            spanId,
            attributes: [{ key: "seed.marker", value: { stringValue: marker } }],
          }],
        }],
      }],
    }],
    ["/v1/metrics", {
      resourceMetrics: [{
        resource,
        scopeMetrics: [{
          scope: { name: "owlpane.seed.verify", version: "1.0.0" },
          metrics: [{
            name: "owlpane.seed.verify.requests",
            unit: "1",
            sum: {
              isMonotonic: true,
              aggregationTemporality: 1,
              dataPoints: [{
                startTimeUnixNano: startNs,
                timeUnixNano: nowNs,
                asInt: "1",
                attributes: [{ key: "seed.marker", value: { stringValue: marker } }],
              }],
            },
          }],
        }],
      }],
    }],
  ];

  for (const [path, body] of payloads) {
    const res = await fetch(`${INGEST_URL}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`POST ${path} failed (${res.status}): ${txt.slice(0, 120)}`);
    }
  }
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, timeoutMs = 30_000, stepMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn().catch(() => false)) return true;
    await sleep(stepMs);
  }
  return false;
}

async function main() {
  const runId = randomBytes(4).toString("hex");
  console.log(`\n== Owlpane Full-Stack Seed-Users Verification (run=${runId}) ==\n`);

  // 1. Preflight every infrastructure component
  const apiHealth = await fetch(`${API_URL}/healthz`).then((r) => r.json());
  check("API /healthz", apiHealth.ok === true && apiHealth.db === true && apiHealth.store === true, JSON.stringify(apiHealth));

  const writerHealth = await fetch(`${WRITER_URL}/healthz`).then((r) => r.json());
  check(
    "lake-writer /healthz (Redpanda + ClickHouse)",
    writerHealth.ok === true && writerHealth.replayLog?.enabled === true && writerHealth.realtime?.enabled === true,
    `replayLog=${writerHealth.replayLog?.topic} realtime=${writerHealth.realtime?.group}`,
  );

  const engineHealth = await fetch(`${ENGINE_URL}/healthz`).then((r) => r.json());
  check("lake-engine /healthz", engineHealth.ok === true, ENGINE_URL);

  const ingestHealth = await fetch(`${INGEST_URL}/healthz`);
  check("ingest /healthz", ingestHealth.ok, `${INGEST_URL} HTTP ${ingestHealth.status}`);

  const valkeyPong = dockerExec("stumpcam-valkey-1", ["valkey-cli", "PING"]);
  const valkeyKeysBefore = dockerExec("stumpcam-valkey-1", ["valkey-cli", "DBSIZE"]);
  check("Valkey PING", valkeyPong === "PONG", `keys_before=${valkeyKeysBefore}`);

  const groupsRaw = dockerExec("stumpcam-redpanda-1", ["rpk", "group", "list"]);
  check(
    "Redpanda consumer groups active",
    groupsRaw.includes("owlpane-lake-writer") && groupsRaw.includes("owlpane-realtime-writer"),
    "owlpane-lake-writer + owlpane-realtime-writer",
  );

  // 2. Authenticate all selected seed users & emit OTLP traces+logs+metrics through ingest -> Redpanda
  console.log("\n== Emit traces + logs + metrics per seed user ==\n");
  const keyCache = loadKeyCache();
  let cacheDirty = false;
  const targets = SEED_USERS.filter((u) => !ONLY_SLUGS || ONLY_SLUGS.has(u.slug));
  const emitted = [];

  for (const user of targets) {
    const login = await apiJson("/v1/auth/login", { method: "POST", body: { email: user.email, password: PASSWORD } });
    const token = login.sessionToken;
    const me = await apiJson("/v1/me", { token });
    const org = me.orgs?.[0];
    if (!org) {
      check(`user ${user.email} org`, false, "no org returned");
      continue;
    }

    const { projects } = await apiJson(`/v1/orgs/${org.id}/projects`, { token });
    if (!user.hasProjects) {
      check(`onboarding user ${user.email}`, projects.length === 0, `projects=${projects.length}`);
      continue;
    }

    const project = projects.find((p) => p.name === "Demo" && p.environment === "production") ?? projects[0];
    if (!project) {
      check(`user ${user.email} project`, false, "no project found");
      continue;
    }

    // Tenant ID from Postgres so we also cover pilot tenant overrides cleanly.
    const tenantId = dockerExec("stumpcam-owlpane-db-1", [
      "psql", "-U", "owlpane", "-d", "owlpane", "-tAc",
      `SELECT tenant_id FROM organizations WHERE id = '${org.id.replace(/'/g, "''")}'`,
    ]);

    let key = keyCache[user.slug];
    if (!(await keyValid(key))) {
      const issued = await apiJson(`/v1/projects/${project.id}/keys`, {
        method: "POST",
        token,
        body: { name: "seed-verify-stack" },
      });
      key = issued.key;
      keyCache[user.slug] = key;
      cacheDirty = true;
    }

    const baselineR2 = pgR2Rows(tenantId);
    const marker = `seed-${runId}-${user.slug}`;
    const service = `owlpane-seed-${user.slug}`;
    const traceId = randomBytes(16).toString("hex");
    const spanId = randomBytes(8).toString("hex");

    await emitOtlpAllSignals({
      key,
      service,
      env: project.environment || "production",
      marker,
      traceId,
      spanId,
    });

    // Effective tier matches RealtimeOrgService invariant: free plan is ALWAYS lake-only.
    const effectiveMode = user.plan === "free" ? "lake" : user.mode;
    emitted.push({ ...user, token, orgId: org.id, tenantId, env: project.environment || "production", baselineR2, marker, service, traceId, effectiveMode });
    console.log(`EMIT  ${user.slug.padEnd(23)} plan=${user.plan.padEnd(10)} mode=${user.mode.padEnd(13)} effective=${effectiveMode.padEnd(13)} tenant=${tenantId}`);
  }

  if (cacheDirty) saveKeyCache(keyCache);

  // 3. Wait briefly for Redpanda -> lake-writer ingestion, then flush lake-writer to R2
  console.log("\n== Flush lake-writer & wait for ClickHouse + R2 landing ==\n");
  await sleep(3_000);
  if (LAKE_INGEST_TOKEN) {
    const flushRes = await fetch(`${WRITER_URL}/v1/lake/flush`, {
      method: "POST",
      headers: { Authorization: `Bearer ${LAKE_INGEST_TOKEN}` },
    });
    check("lake-writer POST /v1/lake/flush", flushRes.ok, `HTTP ${flushRes.status}`);
  } else {
    console.log("NOTE  OWLPANE_LAKE_INGEST_TOKEN not found; waiting for periodic flush");
  }

  // Wait until at least the realtime & lake writes settle (re-flushing once after 4s in case Kafka batches arrived late)
  const settled = await waitFor(async () => {
    for (const item of emitted) {
      const expectCh = item.effectiveMode === "realtime" || item.effectiveMode === "lake_realtime";
      const expectR2 = item.effectiveMode === "lake" || item.effectiveMode === "lake_realtime";
      if (expectCh && chMarkerRows(item.tenantId, item.marker) < 1) return false;
      if (expectR2 && pgR2Rows(item.tenantId) <= item.baselineR2) {
        if (LAKE_INGEST_TOKEN) {
          await fetch(`${WRITER_URL}/v1/lake/flush`, {
            method: "POST",
            headers: { Authorization: `Bearer ${LAKE_INGEST_TOKEN}` },
          }).catch(() => {});
        }
        return false;
      }
    }
    return true;
  }, 45_000, 2_500);
  check("All expected R2 & ClickHouse writes landed", settled);

  // 4. Verify strict routing + API read-back for EVERY seed user
  console.log("\n== Storage routing & API read-back assertions ==\n");
  for (const item of emitted) {
    const r2Delta = pgR2Rows(item.tenantId) - item.baselineR2;
    const chRows = chMarkerRows(item.tenantId, item.marker);

    const expectR2 = item.effectiveMode === "lake" || item.effectiveMode === "lake_realtime";
    const expectCh = item.effectiveMode === "realtime" || item.effectiveMode === "lake_realtime";

    const routingOk = (expectR2 ? r2Delta > 0 : r2Delta === 0) && (expectCh ? chRows > 0 : chRows === 0);
    check(
      `${item.slug.padEnd(23)} [${item.plan}/${item.mode} -> ${item.effectiveMode}] storage`,
      routingOk,
      `R2_delta=${r2Delta} (expect ${expectR2 ? ">0" : "0"}), CH_rows=${chRows} (expect ${expectCh ? ">0" : "0"})`,
    );

    // API read-back: logs + trace
    const logsRes = await apiJson(
      `/v1/logs?minutes=15&env=${encodeURIComponent(item.env)}&level=debug&q=${encodeURIComponent(item.marker)}&limit=5`,
      { token: item.token },
    );
    const logItems = logsRes.logs ?? logsRes.items ?? logsRes.rows ?? [];
    const logHit = Array.isArray(logItems) && logItems.some((l) => JSON.stringify(l).includes(item.marker));

    const traceRes = await apiJson(`/v1/trace/${item.traceId}?minutes=15`, { token: item.token }).catch(() => null);
    const spans = traceRes?.spans ?? traceRes?.items ?? [];
    const traceHit = Array.isArray(spans) && spans.length > 0;

    check(
      `${item.slug.padEnd(23)} API read-back`,
      logHit && traceHit,
      `log=${logHit ? "found" : "missing"}, trace=${traceHit ? `${spans.length} span(s)` : "missing"}`,
    );
  }

  // 5. Verify Redpanda offsets & Valkey cache/usage activity
  console.log("\n== Redpanda & Valkey end-to-end verification ==\n");
  const writerAfter = await fetch(`${WRITER_URL}/healthz`).then((r) => r.json());
  check(
    "Redpanda -> lake-writer consumed & committed",
    Boolean(writerAfter.replayLog?.lastMessageAt && writerAfter.replayLog?.lastCommitAt),
    `lastMsg=${writerAfter.replayLog?.lastMessageAt}, lastCommit=${writerAfter.replayLog?.lastCommitAt}`,
  );
  check(
    "Redpanda -> ClickHouse realtime writer inserted",
    Boolean(writerAfter.realtime?.lastInsertAt) && !writerAfter.realtime?.lastError,
    `lastInsert=${writerAfter.realtime?.lastInsertAt}, err=${writerAfter.realtime?.lastError ?? "none"}`,
  );

  const valkeyKeysAfter = dockerExec("stumpcam-valkey-1", ["valkey-cli", "DBSIZE"]);
  const valkeySample = dockerExec("stumpcam-valkey-1", ["valkey-cli", "KEYS", "*"]).split("\n").filter(Boolean);
  check(
    "Valkey active (cache/usage keys populated)",
    valkeySample.length > 0,
    `keys=${valkeyKeysAfter} (sample: ${valkeySample.slice(0, 4).join(", ")})`,
  );

  console.log(failures ? `\nFAILED: ${failures} check(s) failed.\n` : "\nALL CHECKS PASSED across all seed users and tiers!\n");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err instanceof Error ? err.message : err);
  process.exit(1);
});
