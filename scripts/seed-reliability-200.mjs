#!/usr/bin/env node
/**
 * Seeds a reliability demo workspace: heartbeat + TCP/DNS/TLS checks, a team on-call schedule with an override,
 * a status page, a maintenance window, an incident template, a postmortem and an inbound alert webhook.
 * Idempotent: objects are matched by name and skipped when they already exist.
 *
 *   node scripts/seed-reliability-200.mjs
 *   OWLPANE_API_URL=http://127.0.0.1:4100 OWLPANE_ONBOARD_EMAIL=scale@owlpane.test node scripts/seed-reliability-200.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(root, ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq > 0 && !process.env[t.slice(0, eq)]) process.env[t.slice(0, eq)] = t.slice(eq + 1).replace(/^['"]|['"]$/g, "");
  }
}

const apiUrl = (process.env.OWLPANE_API_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
const email = process.env.OWLPANE_ONBOARD_EMAIL ?? "scale@owlpane.test";
const password = process.env.OWLPANE_ONBOARD_PASSWORD ?? "owlpane";
const results = [];

async function req(p, opts = {}, headers = {}) {
  const res = await fetch(`${apiUrl}${p}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...headers, ...(opts.headers ?? {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data, headers: res.headers };
}

const login = await req("/v1/auth/login", { method: "POST", body: { email, password } }).catch((e) => {
  console.error(`Cannot reach the API at ${apiUrl} (${e.cause?.code ?? e.message}). Start the local stack or set OWLPANE_API_URL.`);
  process.exit(1);
});
if (!login.ok) {
  console.error("Login failed:", login.status, login.data?.message ?? "");
  process.exit(1);
}
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const token = login.data.sessionToken ?? login.data.token ?? "";
const auth = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(cookie ? { Cookie: cookie } : {}) };
const api = (p, opts) => req(p, opts, auth);

async function ensure(label, listPath, pick, match, createPath, body) {
  const list = await api(listPath);
  const items = list.ok ? pick(list.data) ?? [] : [];
  const found = items.find(match);
  if (found) {
    results.push([label, "exists"]);
    return found;
  }
  const created = await api(createPath, { method: "POST", body });
  results.push([label, created.ok ? "created" : `failed ${created.status} ${created.data?.message ?? ""}`.trim()]);
  return created.ok ? created.data?.check ?? created.data?.window ?? created.data : null;
}

const byName = (n) => (x) => x.name === n || x.title === n;
const checks = (d) => d.checks;

const heartbeat = await ensure("Heartbeat: nightly backup", "/v1/uptime/checks", checks, byName("Nightly backup heartbeat"), "/v1/uptime/checks", {
  name: "Nightly backup heartbeat",
  probeKind: "heartbeat",
  intervalMinutes: 1440,
  graceSeconds: 900,
  channelIds: [],
  emailRecipients: [],
  tags: ["reliability-demo"],
});
const demoChecks = [
  { name: "Public DNS resolves owlpane.com", probeKind: "dns", url: "dns://owlpane.com?type=A" },
  { name: "TLS certificate owlpane.com", probeKind: "tls", url: "tls://owlpane.com:443" },
  { name: "TCP api.owlpane.com:443", probeKind: "tcp", url: "tcp://api.owlpane.com:443" },
];
const createdChecks = [];
for (const c of demoChecks) {
  const r = await ensure(`Check: ${c.name}`, "/v1/uptime/checks", checks, byName(c.name), "/v1/uptime/checks", {
    ...c,
    intervalMinutes: 5,
    channelIds: [],
    emailRecipients: [],
    tags: ["reliability-demo"],
  });
  if (r?.id) createdChecks.push(r.id);
}

const schedule = await ensure("On-call schedule: Platform primary", "/v1/on-call/schedules", (d) => d.schedules, byName("Platform primary"), "/v1/on-call/schedules", {
  name: "Platform primary",
  team: "platform",
  timezone: "UTC",
  layers: [
    { name: "Base 24x7", shiftHours: 168, anchorAt: "2026-01-05T09:00:00Z", members: [{ email }, { email: "team@owlpane.test" }] },
    { name: "Business hours", shiftHours: 24, anchorAt: "2026-01-05T00:00:00Z", daysOfWeek: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, members: [{ email }] },
  ],
});
if (schedule?.id) {
  const ov = await api(`/v1/on-call/schedules/${schedule.id}/overrides`);
  if (!(ov.data?.overrides ?? []).length) {
    const start = new Date(Date.now() + 7 * 86_400_000);
    const r = await api(`/v1/on-call/schedules/${schedule.id}/overrides`, {
      method: "POST",
      body: { email: "team@owlpane.test", startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 8 * 3_600_000).toISOString(), note: "Demo cover" },
    });
    results.push(["Override: next week cover", r.ok ? "created" : `failed ${r.status}`]);
  } else results.push(["Override: next week cover", "exists"]);
}

await ensure("Status page: reliability-demo", "/v1/status-pages", (d) => d.pages, (p) => p.slug === "reliability-demo", "/v1/status-pages", {
  slug: "reliability-demo",
  title: "Reliability demo status",
  description: "Seeded by owlpane-sdk-examples",
  visibility: "public",
  published: true,
});

const mStart = new Date(Date.now() + 3 * 86_400_000);
await ensure("Maintenance: monthly DB patching", "/v1/uptime/maintenance-windows", (d) => d.windows, byName("Monthly DB patching"), "/v1/uptime/maintenance-windows", {
  title: "Monthly DB patching",
  message: "Database minor version upgrade.",
  startsAt: mStart.toISOString(),
  endsAt: new Date(mStart.getTime() + 3_600_000).toISOString(),
  rrule: "FREQ=MONTHLY;BYDAY=1SU",
  checkIds: createdChecks,
});

await ensure("Incident template: Database failover", "/v1/incident-ops/templates", (d) => d.templates, byName("Database failover"), "/v1/incident-ops/templates", {
  name: "Database failover",
  severity: "P1",
  titleTemplate: "[P1] Primary database failover",
  defaultTasks: ["Confirm replica promoted", "Post customer update", "Capture slow-query traces"],
  statusPageMessage: "We are investigating elevated errors caused by a database failover.",
});

await ensure("Postmortem: demo", "/v1/incident-ops/postmortems", (d) => d.postmortems, byName("Checkout latency spike (demo)"), "/v1/incident-ops/postmortems", {
  title: "Checkout latency spike (demo)",
  summary: "p95 checkout latency rose to 2.4s for 18 minutes.",
  rootCause: "Connection pool exhaustion after a config change.",
  impact: "Slower checkouts for EU customers; no failed orders.",
  actionItems: [{ title: "Alert on pool saturation" }],
});

await ensure("Inbound webhook: Alertmanager", "/v1/incident-ops/inbound-webhooks", (d) => d.webhooks, byName("Demo Alertmanager"), "/v1/incident-ops/inbound-webhooks", {
  name: "Demo Alertmanager",
  adapter: "alertmanager",
  defaultSeverity: "P2",
  defaultService: "checkout-api",
});

console.table(results.map(([item, status]) => ({ item, status })));
if (heartbeat?.heartbeatToken) console.log(`Heartbeat ping: curl -fsS ${process.env.OWLPANE_INGEST_URL ?? "http://127.0.0.1:4318"}/ping/<token>`);
const failed = results.filter(([, s]) => s.startsWith("failed"));
process.exit(failed.length ? 1 : 0);
