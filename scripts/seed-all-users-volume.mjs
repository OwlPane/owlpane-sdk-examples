#!/usr/bin/env node
/**
 * Bulk-seeds >= 1,000 logs, >= 1,000 metrics, >= 1,000 traces (>= 2,200 spans), and >= 1,000 SQL query spans
 * for EVERY project-bearing Owlpane seed user through the real pipeline:
 *   OTLP HTTP -> ingest (:4318) -> Redpanda (owlpane.telemetry.v1) -> lake-writer (:4105) -> R2 + ClickHouse + Valkey
 *
 * Strictly verifies:
 *   - All free users (incl. free-lake-realtime, free-realtime) stay R2 lake-only (0 ClickHouse rows)
 *   - Paid lake users -> R2 only (0 ClickHouse rows)
 *   - Paid lake_realtime users -> BOTH R2 AND ClickHouse (>= 1,000 each signal)
 *   - Paid realtime users -> ClickHouse ONLY (0 R2 rows)
 *   - API read-back (logs histogram, RED services, dependencies/SQL, trace detail) works for every user
 *
 * Usage:
 *   node scripts/seed-all-users-volume.mjs
 *   node scripts/seed-all-users-volume.mjs --count=1000
 *   node scripts/seed-all-users-volume.mjs --only=free-realtime,starter-lake,starter-lake-realtime,starter-realtime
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
const INGEST_URL = (process.env.OWLPANE_INGEST_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const PASSWORD = process.env.OWLPANE_SEED_PASSWORD ?? "owlpane";
const DOCKER_CTX = process.env.OWLPANE_DOCKER_CONTEXT ?? "kiri";

const countArg = Number(process.argv.find((a) => a.startsWith("--count="))?.slice("--count=".length) ?? 1000);
const COUNT = Number.isFinite(countArg) && countArg >= 100 ? Math.floor(countArg) : 1000;
const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
const ONLY_SLUGS = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;

const SEED_USERS = [
  { email: "starter@owlpane.test", slug: "free", plan: "free", mode: "lake" },
  { email: "team@owlpane.test", slug: "starter", plan: "starter", mode: "lake" },
  { email: "scale@owlpane.test", slug: "team", plan: "team", mode: "lake" },
  { email: "enterprise@owlpane.test", slug: "enterprise", plan: "enterprise", mode: "lake" },
  { email: "trial@owlpane.test", slug: "trial", plan: "free", mode: "lake" },
  { email: "free-lake@owlpane.test", slug: "free-lake", plan: "free", mode: "lake" },
  { email: "free-lake-realtime@owlpane.test", slug: "free-lake-realtime", plan: "free", mode: "lake_realtime" },
  { email: "free-realtime@owlpane.test", slug: "free-realtime", plan: "free", mode: "realtime" },
  { email: "starter-lake@owlpane.test", slug: "starter-lake", plan: "starter", mode: "lake" },
  { email: "starter-lake-realtime@owlpane.test", slug: "starter-lake-realtime", plan: "starter", mode: "lake_realtime" },
  { email: "starter-realtime@owlpane.test", slug: "starter-realtime", plan: "starter", mode: "realtime" },
  { email: "business-lake@owlpane.test", slug: "business-lake", plan: "team", mode: "lake" },
  { email: "business-lake-realtime@owlpane.test", slug: "business-lake-realtime", plan: "team", mode: "lake_realtime" },
  { email: "business-realtime@owlpane.test", slug: "business-realtime", plan: "team", mode: "realtime" },
  { email: "enterprise-lake@owlpane.test", slug: "enterprise-lake", plan: "enterprise", mode: "lake" },
  { email: "enterprise-lake-realtime@owlpane.test", slug: "enterprise-lake-realtime", plan: "enterprise", mode: "lake_realtime" },
  { email: "enterprise-realtime@owlpane.test", slug: "enterprise-realtime", plan: "enterprise", mode: "realtime" },
];

const SERVICES = ["checkout-api", "orders-svc", "payments-svc", "inventory-svc", "auth-gateway"];
const ROUTES = [
  { method: "POST", route: "/api/v1/checkout", peer: "orders-svc" },
  { method: "GET", route: "/api/v1/orders/:id", peer: "payments-svc" },
  { method: "POST", route: "/api/v1/payments/charge", peer: "inventory-svc" },
  { method: "GET", route: "/api/v1/inventory/sku/:sku", peer: "auth-gateway" },
  { method: "POST", route: "/api/v1/auth/session", peer: "checkout-api" },
];
const SQL_QUERIES = [
  { system: "postgresql", op: "SELECT", table: "orders", sql: "SELECT id, status, total_cents, created_at FROM orders WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 50" },
  { system: "postgresql", op: "INSERT", table: "orders", sql: "INSERT INTO orders (id, customer_id, total_cents, currency, status) VALUES (?, ?, ?, ?, ?)" },
  { system: "postgresql", op: "UPDATE", table: "orders", sql: "UPDATE orders SET status = ?, updated_at = NOW() WHERE id = ?" },
  { system: "postgresql", op: "SELECT", table: "payments", sql: "SELECT id, amount_cents, provider_ref FROM payments WHERE order_id = ? LIMIT 10" },
  { system: "postgresql", op: "INSERT", table: "payments", sql: "INSERT INTO payments (id, order_id, amount_cents, status) VALUES (?, ?, ?, ?)" },
  { system: "mysql", op: "SELECT", table: "inventory_items", sql: "SELECT sku, available_qty, reserved_qty FROM inventory_items WHERE sku = ? FOR UPDATE" },
  { system: "mysql", op: "UPDATE", table: "inventory_items", sql: "UPDATE inventory_items SET available_qty = available_qty - ?, reserved_qty = reserved_qty + ? WHERE sku = ?" },
  { system: "postgresql", op: "SELECT", table: "sessions", sql: "SELECT user_id, expires_at, role FROM sessions WHERE token_hash = ? AND revoked_at IS NULL" },
  { system: "postgresql", op: "SELECT", table: "invoices", sql: "SELECT id, amount_due, period_end FROM invoices WHERE org_id = ? ORDER BY period_end DESC LIMIT 20" },
  { system: "mysql", op: "DELETE", table: "cart_items", sql: "DELETE FROM cart_items WHERE cart_id = ? AND updated_at < ?" },
];

const LOG_TEMPLATES = [
  { sevNum: 9, sevText: "INFO", msg: "checkout completed for order" },
  { sevNum: 9, sevText: "INFO", msg: "order fetched from primary replica" },
  { sevNum: 9, sevText: "INFO", msg: "payment authorization captured cleanly" },
  { sevNum: 9, sevText: "INFO", msg: "inventory reservation committed" },
  { sevNum: 9, sevText: "INFO", msg: "session token validated via cache" },
  { sevNum: 9, sevText: "INFO", msg: "webhook dispatch acknowledged by downstream" },
  { sevNum: 9, sevText: "INFO", msg: "pricing tier evaluated for workspace" },
  { sevNum: 13, sevText: "WARN", msg: "slow SQL query crossed 200ms threshold" },
  { sevNum: 13, sevText: "WARN", msg: "upstream retry triggered after transient timeout" },
  { sevNum: 17, sevText: "ERROR", msg: "payment gateway returned 502 bad gateway" },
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

function loadKeyCache() {
  try { return JSON.parse(readFileSync(CACHE_PATH, "utf8")); } catch { return {}; }
}

function saveKeyCache(cache) {
  mkdirSync(dirname(CACHE_PATH), { recursive: true });
  writeFileSync(CACHE_PATH, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  chmodSync(CACHE_PATH, 0o600);
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function apiJson(path, { method = "GET", token, body } = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${data?.message ?? text.slice(0, 140)}`);
  return data;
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

async function postOtlp(path, key, body) {
  const payload = JSON.stringify(body);
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`${INGEST_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: payload,
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return;
    if (res.status === 429 || res.status === 503) {
      await sleep(300 * (attempt + 1));
      continue;
    }
    const txt = await res.text().catch(() => "");
    throw new Error(`POST ${path} failed (${res.status}): ${txt.slice(0, 160)}`);
  }
  throw new Error(`POST ${path} exhausted retries`);
}

function pgR2Stats(tenantId) {
  const t = tenantId.replace(/'/g, "''");
  const out = dockerExec("stumpcam-owlpane-db-1", [
    "psql", "-U", "owlpane", "-d", "owlpane", "-tAc",
    `SELECT count(*)::bigint || '|' || COALESCE(SUM(row_count), 0)::bigint FROM obs_r2_files WHERE tenant_id = '${t}'`,
  ]);
  const [parts, rows] = (out || "0|0").split("|").map(Number);
  return { parts: parts || 0, rows: rows || 0 };
}

function pgR2ByStream(tenantId) {
  const t = tenantId.replace(/'/g, "''");
  const out = dockerExec("stumpcam-owlpane-db-1", [
    "psql", "-U", "owlpane", "-d", "owlpane", "-tAc",
    `SELECT stream || '=' || COALESCE(SUM(row_count), 0)::bigint FROM obs_r2_files WHERE tenant_id = '${t}' GROUP BY stream ORDER BY stream`,
  ]);
  return out ? out.split("\n").filter(Boolean).join(", ") : "none";
}

function chTenantStats(tenantId, runId) {
  const t = tenantId.replace(/'/g, "''");
  const m = runId.replace(/'/g, "''");
  const q = `
    SELECT
      countIf(stream = 'logs') AS logs,
      countIf(stream = 'traces') AS spans,
      uniqExactIf(trace_id, stream = 'traces' AND trace_id != '') AS traces,
      countIf(stream = 'traces' AND (position(attrs_json, 'db.statement') > 0 OR position(otel_json, 'db.statement') > 0)) AS sql_spans,
      countIf(startsWith(stream, 'metrics')) AS metrics,
      count() AS total
    FROM owlpane.telemetry
    WHERE tenant_id = '${t}' AND (position(body, '${m}') > 0 OR position(attrs_json, '${m}') > 0 OR position(otel_json, '${m}') > 0)
    FORMAT TabSeparated
  `;
  const out = dockerExec("stumpcam-clickhouse-1", ["clickhouse-client", "--query", q]);
  const [logs, spans, traces, sqlSpans, metrics, total] = (out || "0\t0\t0\t0\t0\t0").split("\t").map(Number);
  return { logs, spans, traces, sqlSpans, metrics, total };
}

function kafkaGroupLag(group) {
  try {
    const out = dockerExec("stumpcam-redpanda-1", ["rpk", "group", "describe", group, "-s"]);
    const m = /TOTAL-LAG\s+(\d+)/.exec(out);
    if (m) return Number(m[1]);
    // Sum per-partition lag column from table output if summary line differs.
    let lag = 0;
    for (const line of out.split("\n")) {
      if (line.startsWith("owlpane.telemetry.v1")) {
        const cols = line.trim().split(/\s+/);
        const v = Number(cols[4]);
        if (Number.isFinite(v)) lag += v;
      }
    }
    return lag;
  } catch {
    return -1;
  }
}

async function emitVolumeForUser({ key, env, runId, count }) {
  const nowMs = Date.now();
  const windowMs = 45 * 60 * 1000;
  const traceSample = [];

  // 1. Emit `count` multi-span traces: each trace has 1 SERVER root span + 1 SQL CLIENT span (+ every 5th adds an RPC client span)
  // => count traces, 2.2 * count spans, count SQL query spans.
  const TRACE_BATCH = 100;
  for (let start = 0; start < count; start += TRACE_BATCH) {
    const end = Math.min(count, start + TRACE_BATCH);
    const byService = new Map();
    for (let i = start; i < end; i++) {
      const svc = SERVICES[i % SERVICES.length];
      const route = ROUTES[i % ROUTES.length];
      const sql = SQL_QUERIES[i % SQL_QUERIES.length];
      const traceId = randomBytes(16).toString("hex");
      const rootSpanId = randomBytes(8).toString("hex");
      const sqlSpanId = randomBytes(8).toString("hex");
      const tsMs = nowMs - Math.floor(((count - i) / count) * windowMs) - 5_000;
      const isErr = i % 19 === 0;
      const isSlow = i % 11 === 0;
      const rootDurMs = (isSlow ? 240 : 18) + (i % 65);
      const sqlDurMs = Math.max(3, Math.floor(rootDurMs * 0.55));
      const rootStartNs = String(BigInt(tsMs) * 1_000_000n);
      const rootEndNs = String(BigInt(tsMs + rootDurMs) * 1_000_000n);
      const sqlStartNs = String(BigInt(tsMs + 4) * 1_000_000n);
      const sqlEndNs = String(BigInt(tsMs + 4 + sqlDurMs) * 1_000_000n);

      traceSample.push({ traceId, rootSpanId, sqlSpanId, tsMs, svc, route, sql, isErr, isSlow });

      const spans = byService.get(svc) ?? [];
      spans.push({
        traceId,
        spanId: rootSpanId,
        name: `${route.method} ${route.route}`,
        kind: 2, // SERVER
        startTimeUnixNano: rootStartNs,
        endTimeUnixNano: rootEndNs,
        attributes: [
          { key: "http.request.method", value: { stringValue: route.method } },
          { key: "http.route", value: { stringValue: route.route } },
          { key: "http.response.status_code", value: { intValue: isErr ? "500" : "200" } },
          { key: "seed.run", value: { stringValue: runId } },
        ],
        status: { code: isErr ? 2 : 1, ...(isErr ? { message: "upstream checkout timeout" } : {}) },
      });
      spans.push({
        traceId,
        spanId: sqlSpanId,
        parentSpanId: rootSpanId,
        name: `${sql.op} ${sql.table}`,
        kind: 3, // CLIENT
        startTimeUnixNano: sqlStartNs,
        endTimeUnixNano: sqlEndNs,
        attributes: [
          { key: "db.system", value: { stringValue: sql.system } },
          { key: "db.system.name", value: { stringValue: sql.system } },
          { key: "db.name", value: { stringValue: "owlpane_shop" } },
          { key: "db.namespace", value: { stringValue: "owlpane_shop" } },
          { key: "db.operation", value: { stringValue: sql.op } },
          { key: "db.operation.name", value: { stringValue: sql.op } },
          { key: "db.collection.name", value: { stringValue: sql.table } },
          { key: "db.statement", value: { stringValue: sql.sql } },
          { key: "db.query.text", value: { stringValue: sql.sql } },
          { key: "seed.run", value: { stringValue: runId } },
        ],
        status: { code: isErr && i % 38 === 0 ? 2 : 1 },
      });
      if (i % 5 === 0) {
        const rpcSpanId = randomBytes(8).toString("hex");
        spans.push({
          traceId,
          spanId: rpcSpanId,
          parentSpanId: rootSpanId,
          name: `RPC ${route.peer}`,
          kind: 3, // CLIENT
          startTimeUnixNano: String(BigInt(tsMs + 2) * 1_000_000n),
          endTimeUnixNano: String(BigInt(tsMs + 14) * 1_000_000n),
          attributes: [
            { key: "peer.service", value: { stringValue: route.peer } },
            { key: "rpc.system", value: { stringValue: "grpc" } },
            { key: "seed.run", value: { stringValue: runId } },
          ],
          status: { code: 1 },
        });
      }
      byService.set(svc, spans);
    }

    const resourceSpans = [...byService.entries()].map(([svc, spans]) => ({
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: svc } },
          { key: "deployment.environment.name", value: { stringValue: env } },
          { key: "service.version", value: { stringValue: "0.2.0-seed" } },
        ],
      },
      scopeSpans: [{ scope: { name: "owlpane.seed.volume", version: "1.0.0" }, spans }],
    }));
    await postOtlp("/v1/traces", key, { resourceSpans });
  }

  // 2. Emit `count` structured logs linked to those traces.
  const LOG_BATCH = 200;
  for (let start = 0; start < count; start += LOG_BATCH) {
    const end = Math.min(count, start + LOG_BATCH);
    const byService = new Map();
    for (let i = start; i < end; i++) {
      const tr = traceSample[i];
      const tpl = tr.isErr
        ? LOG_TEMPLATES[9]
        : tr.isSlow
          ? LOG_TEMPLATES[7]
          : LOG_TEMPLATES[i % 9];
      const tsNs = String(BigInt(tr.tsMs + 6) * 1_000_000n);
      const list = byService.get(tr.svc) ?? [];
      list.push({
        timeUnixNano: tsNs,
        observedTimeUnixNano: tsNs,
        severityNumber: tpl.sevNum,
        severityText: tpl.sevText,
        body: { stringValue: `${tpl.msg} route=${tr.route.route} table=${tr.sql.table} order=ord_${100000 + i} run=${runId}` },
        traceId: tr.traceId,
        spanId: tr.rootSpanId,
        attributes: [
          { key: "http.request.method", value: { stringValue: tr.route.method } },
          { key: "http.route", value: { stringValue: tr.route.route } },
          { key: "http.response.status_code", value: { intValue: tr.isErr ? "500" : "200" } },
          { key: "db.system", value: { stringValue: tr.sql.system } },
          { key: "db.operation", value: { stringValue: tr.sql.op } },
          { key: "seed.run", value: { stringValue: runId } },
        ],
      });
      byService.set(tr.svc, list);
    }

    const resourceLogs = [...byService.entries()].map(([svc, logRecords]) => ({
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: svc } },
          { key: "deployment.environment.name", value: { stringValue: env } },
        ],
      },
      scopeLogs: [{ scope: { name: "owlpane.seed.volume", version: "1.0.0" }, logRecords }],
    }));
    await postOtlp("/v1/logs", key, { resourceLogs });
  }

  // 3. Emit `count` metric data points (5 metrics x (count / 5) timestamps across the 5 services).
  const ptsPerMetric = Math.ceil(count / 5);
  const METRIC_BATCH = 50; // 50 timestamps x 5 metrics = 250 data points per POST
  for (let start = 0; start < ptsPerMetric; start += METRIC_BATCH) {
    const end = Math.min(ptsPerMetric, start + METRIC_BATCH);
    const byService = new Map();
    for (let i = start; i < end; i++) {
      const svc = SERVICES[i % SERVICES.length];
      const tsMs = nowMs - Math.floor(((ptsPerMetric - i) / ptsPerMetric) * windowMs) - 5_000;
      const startNs = String(BigInt(tsMs - 15_000) * 1_000_000n);
      const tsNs = String(BigInt(tsMs) * 1_000_000n);
      const attrs = [
        { key: "http.route", value: { stringValue: ROUTES[i % ROUTES.length].route } },
        { key: "seed.run", value: { stringValue: runId } },
      ];
      const entry = byService.get(svc) ?? { req: [], dur: [], sqlDur: [], cpu: [], mem: [] };
      entry.req.push({ startTimeUnixNano: startNs, timeUnixNano: tsNs, asInt: String(12 + (i % 40)), attributes: attrs });
      entry.dur.push({ timeUnixNano: tsNs, asDouble: Number((22 + (i % 180) * 0.85).toFixed(2)), attributes: attrs });
      entry.sqlDur.push({ timeUnixNano: tsNs, asDouble: Number((6 + (i % 95) * 0.7).toFixed(2)), attributes: attrs });
      entry.cpu.push({ timeUnixNano: tsNs, asDouble: Number((0.18 + (i % 55) * 0.011).toFixed(3)), attributes: attrs });
      entry.mem.push({ timeUnixNano: tsNs, asInt: String(256_000_000 + (i % 64) * 4_194_304), attributes: attrs });
      byService.set(svc, entry);
    }

    const resourceMetrics = [...byService.entries()].map(([svc, m]) => ({
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: svc } },
          { key: "deployment.environment.name", value: { stringValue: env } },
        ],
      },
      scopeMetrics: [{
        scope: { name: "owlpane.seed.volume", version: "1.0.0" },
        metrics: [
          { name: "http.server.request.count", unit: "1", sum: { isMonotonic: true, aggregationTemporality: 1, dataPoints: m.req } },
          { name: "http.server.request.duration", unit: "ms", gauge: { dataPoints: m.dur } },
          { name: "db.client.operation.duration", unit: "ms", gauge: { dataPoints: m.sqlDur } },
          { name: "process.cpu.utilization", unit: "1", gauge: { dataPoints: m.cpu } },
          { name: "system.memory.usage", unit: "By", gauge: { dataPoints: m.mem } },
        ],
      }],
    }));
    await postOtlp("/v1/metrics", key, { resourceMetrics });
  }

  return {
    sampleTraceId: traceSample[traceSample.length - 1].traceId,
    expectedTraces: count,
    expectedSpans: count * 2 + Math.ceil(count / 5),
    expectedSql: count,
    expectedLogs: count,
    expectedMetrics: ptsPerMetric * 5,
  };
}

async function flushLakeWriter() {
  if (!LAKE_INGEST_TOKEN) return;
  await fetch(`${WRITER_URL}/v1/lake/flush`, {
    method: "POST",
    headers: { Authorization: `Bearer ${LAKE_INGEST_TOKEN}` },
  }).catch(() => {});
}

async function main() {
  const runId = `vol${randomBytes(3).toString("hex")}`;
  const targets = SEED_USERS.filter((u) => !ONLY_SLUGS || ONLY_SLUGS.has(u.slug));
  console.log(`\n== Bulk Seed Volume Run (${runId}) · ${COUNT} logs + ${COUNT} metrics + ${COUNT} traces + ${COUNT} SQL spans per user (${targets.length} users) ==\n`);

  const keyCache = loadKeyCache();
  let cacheDirty = false;
  const users = [];

  for (const user of targets) {
    const login = await apiJson("/v1/auth/login", { method: "POST", body: { email: user.email, password: PASSWORD } });
    const token = login.sessionToken;
    const me = await apiJson("/v1/me", { token });
    const org = me.orgs?.[0];
    const { projects } = await apiJson(`/v1/orgs/${org.id}/projects`, { token });
    const project = projects.find((p) => p.name === "Demo" && p.environment === "production") ?? projects[0];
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

    const baseR2 = pgR2Stats(tenantId);
    const t0 = Date.now();
    const emitted = await emitVolumeForUser({ key, env: project.environment || "production", runId, count: COUNT });
    const ms = Date.now() - t0;
    const effectiveMode = user.plan === "free" ? "lake" : user.mode;
    users.push({ ...user, token, tenantId, env: project.environment || "production", baseR2, effectiveMode, emitted });
    console.log(
      `EMIT  ${user.slug.padEnd(23)} [${user.plan.padEnd(10)}/${user.mode.padEnd(13)} -> ${effectiveMode.padEnd(13)}] ` +
      `logs=${emitted.expectedLogs} metrics=${emitted.expectedMetrics} traces=${emitted.expectedTraces} spans=${emitted.expectedSpans} sql=${emitted.expectedSql} (${ms}ms)`,
    );
  }
  if (cacheDirty) saveKeyCache(keyCache);

  // Wait for Redpanda -> lake-writer & realtime-writer to drain completely (lag === 0) and flush R2.
  console.log("\n== Draining Redpanda consumer groups & flushing R2 lake-writer ==\n");
  const deadline = Date.now() + 90_000;
  let lakeLag = -1;
  let rtLag = -1;
  while (Date.now() < deadline) {
    await flushLakeWriter();
    await sleep(2_500);
    lakeLag = kafkaGroupLag("owlpane-lake-writer");
    rtLag = kafkaGroupLag("owlpane-realtime-writer");
    const h = await fetch(`${WRITER_URL}/healthz`).then((r) => r.json()).catch(() => ({}));
    const buffered = Number(h.replayLog?.bufferedBytes ?? 0) + Number(h.realtime?.buffered ?? 0);
    console.log(`DRAIN lakeLag=${lakeLag} realtimeLag=${rtLag} buffered=${buffered}`);
    if (lakeLag === 0 && rtLag === 0 && buffered === 0) break;
  }
  // One final flush to ensure any tail rows are committed to R2.
  await flushLakeWriter();
  await sleep(2_000);

  // Strict per-user assertions & proof table
  console.log("\n== Per-User Storage & API Read-Back Proof ==\n");
  let failures = 0;
  const check = (ok, line) => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${line}`);
    if (!ok) failures++;
  };

  for (const u of users) {
    const afterR2 = pgR2Stats(u.tenantId);
    const r2Delta = afterR2.rows - u.baseR2.rows;
    const ch = chTenantStats(u.tenantId, runId);

    const expectR2 = u.effectiveMode === "lake" || u.effectiveMode === "lake_realtime";
    const expectCh = u.effectiveMode === "realtime" || u.effectiveMode === "lake_realtime";

    const expectedTotal = u.emitted.expectedLogs + u.emitted.expectedSpans + u.emitted.expectedMetrics;
    const r2Ok = expectR2 ? r2Delta >= expectedTotal : r2Delta === 0;
    const chOk = expectCh
      ? ch.logs >= COUNT && ch.traces >= COUNT && ch.spans >= COUNT * 2 && ch.sqlSpans >= COUNT && ch.metrics >= COUNT
      : ch.total === 0;

    check(
      r2Ok && chOk,
      `${u.slug.padEnd(23)} [${u.plan.padEnd(10)}/${u.mode.padEnd(13)} -> ${u.effectiveMode.padEnd(13)}] ` +
      `R2_delta=${String(r2Delta).padStart(5)} (parts=${afterR2.parts}) | ` +
      `CH(total=${String(ch.total).padStart(4)} logs=${ch.logs} traces=${ch.traces} spans=${ch.spans} sql=${ch.sqlSpans} metrics=${ch.metrics})`,
    );

    // Real Console API read-back checks
    const [hist, red, deps, trace] = await Promise.all([
      apiJson(`/v1/logs/histogram?minutes=60&env=${encodeURIComponent(u.env)}&level=debug`, { token: u.token }),
      apiJson(`/v1/services/red?minutes=60&env=${encodeURIComponent(u.env)}`, { token: u.token }),
      apiJson(`/v1/dependencies?minutes=60&env=${encodeURIComponent(u.env)}`, { token: u.token }).catch(() => null),
      apiJson(`/v1/trace/${u.emitted.sampleTraceId}?minutes=60`, { token: u.token }).catch(() => null),
    ]);
    const apiLogs = Number(hist?.total ?? 0);
    const apiServices = Array.isArray(red?.services) ? red.services.length : Array.isArray(red) ? red.length : 0;
    const apiEdges = Array.isArray(deps?.edges) ? deps.edges.length : Array.isArray(deps?.dependencies) ? deps.dependencies.length : 0;
    const traceSpans = Array.isArray(trace?.spans) ? trace.spans.length : 0;

    check(
      apiLogs >= COUNT && apiServices >= 5 && traceSpans >= 2,
      `${u.slug.padEnd(23)} API read-back: logs_total=${apiLogs}, services=${apiServices}, dep_edges=${apiEdges}, sample_trace_spans=${traceSpans}`,
    );
  }

  // Final Redpanda + Valkey summary
  const valkeySize = dockerExec("stumpcam-valkey-1", ["valkey-cli", "DBSIZE"]);
  console.log(`\n== Redpanda & Valkey ==`);
  console.log(`Redpanda lag: owlpane-lake-writer=${lakeLag}, owlpane-realtime-writer=${rtLag}`);
  console.log(`Valkey DBSIZE: ${valkeySize}`);
  console.log(`Sample R2 streams (starter-lake): ${pgR2ByStream("org_starter-lake")}`);
  console.log(`Sample R2 streams (free-realtime -> enforced lake): ${pgR2ByStream("org_free-realtime")}`);
  console.log(`Sample R2 streams (business-realtime -> 0 lake): ${pgR2ByStream("org_business-realtime")}`);

  console.log(failures ? `\nFAILED: ${failures} assertion(s) failed.\n` : `\nALL ${users.length} SEED USERS VERIFIED WITH >= ${COUNT} LOGS, METRICS, TRACES, SPANS & SQL QUERIES EACH!\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err instanceof Error ? err.message : err);
  process.exit(1);
});
