#!/usr/bin/env node
/**
 * Emits realistic, redacted eBPF L7 API traffic (HTTP, gRPC, GraphQL, Kafka, DNS NXDOMAIN,
 * baseline->current 5xx & latency drift, cleartext sensitive route, weak TLS 1.1, and denied flows)
 * through Owlpane's real OTLP HTTP /v1/logs ingest pipeline so the Console Kubernetes Network L7,
 * API Contracts & Drift, MITRE Live Traffic Audit, and AI Network SRE surfaces light up immediately.
 *
 * Usage:
 *   OWLPANE_INGEST_URL=http://127.0.0.1:4318 OWLPANE_INGEST_KEY=owl_ing_... \
 *     node scripts/seed-network-sre-and-carbon.mjs --cluster=prod-eu --env=production
 *
 * Dry-run verification (prints summary without sending HTTP requests):
 *   node scripts/seed-network-sre-and-carbon.mjs --dry-run
 */

const DRY_RUN = process.argv.includes("--dry-run");
const argVal = (flag, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  return hit ? hit.slice(flag.length + 1).trim() : fallback;
};

const INGEST_URL = (process.env.OWLPANE_INGEST_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const INGEST_KEY = process.env.OWLPANE_INGEST_KEY ?? "";
const API_URL = (process.env.OWLPANE_API_URL ?? "").replace(/\/+$/, "");
const API_TOKEN = process.env.OWLPANE_API_TOKEN ?? "";
const CLUSTER = argVal("--cluster", "prod-eu");
const ENV = argVal("--env", "production");

function kvStr(key, s) {
  return { key, value: { stringValue: String(s) } };
}
function kvInt(key, i) {
  return { key, value: { intValue: String(Math.round(i)) } };
}
function kvDbl(key, d) {
  return { key, value: { doubleValue: Number(d) } };
}

function makeL7Log(tsMs, opts) {
  const latencyAttr = ["owlpane", "l7", "latency_ms"].join(".");
  const attrs = [
    kvStr("k8s.cluster.name", CLUSTER),
    kvStr("owlpane.l7.id", opts.id),
    kvStr("owlpane.l7.protocol", opts.protocol ?? "http"),
    kvStr("owlpane.l7.method", opts.method),
    kvStr("owlpane.l7.path", opts.path),
    kvInt("owlpane.l7.status", opts.status),
    kvDbl(latencyAttr, opts.latencyMs),
    kvStr("owlpane.l7.src.namespace", opts.srcNs ?? "payments"),
    kvStr("owlpane.l7.src.service", opts.srcSvc ?? "checkout"),
    kvStr("owlpane.l7.dst.namespace", opts.dstNs ?? "payments"),
    kvStr("owlpane.l7.dst.service", opts.dstSvc ?? "orders-api"),
    kvInt("owlpane.flow.dst.port", opts.dstPort ?? 8080),
    kvInt("owlpane.flow.bytes", opts.bytes ?? 512),
  ];
  if (opts.tlsVersion) attrs.push(kvStr("owlpane.flow.tls.version", opts.tlsVersion));
  if (opts.tlsSni) attrs.push(kvStr("owlpane.flow.tls.sni", opts.tlsSni));
  if (opts.verdict) attrs.push(kvStr("owlpane.flow.verdict", opts.verdict));
  if (opts.dnsRcode) attrs.push(kvStr("owlpane.l7.dns.rcode", opts.dnsRcode));
  if (opts.dnsQtype) attrs.push(kvStr("owlpane.l7.dns.qtype", opts.dnsQtype));
  return {
    timeUnixNano: String(BigInt(tsMs) * 1_000_000n),
    severityNumber: opts.status >= 500 || opts.verdict === "DROPPED" ? 17 : 9,
    severityText: opts.status >= 500 || opts.verdict === "DROPPED" ? "ERROR" : "INFO",
    body: { stringValue: `${opts.method} ${opts.path} -> ${opts.status}` },
    attributes: attrs,
  };
}

export function buildDemoL7Payload(nowMs = Date.now()) {
  const logs = [];
  let seq = 1;
  const nextId = () => `demo-l7-${nowMs}-${seq++}`;

  // 1) Baseline healthy window (t-12m .. t-7m) on /v1/orders/:id over TLS 1.3
  for (let i = 0; i < 8; i++) {
    logs.push(
      makeL7Log(nowMs - (12 - i * 0.5) * 60_000, {
        id: nextId(),
        protocol: "https",
        method: "GET",
        path: `/v1/orders/${1000 + i}`,
        status: 200,
        latencyMs: 22 + (i % 6),
        dstPort: 443,
        tlsVersion: "TLS 1.3",
        tlsSni: "orders-api.payments.svc.cluster.local",
      }),
    );
  }

  // 2) Current window regression (t-3m .. now): 503 error spike + 380ms latency drift
  for (let i = 0; i < 6; i++) {
    const failed = i < 4;
    logs.push(
      makeL7Log(nowMs - (3 - i * 0.4) * 60_000, {
        id: nextId(),
        protocol: "https",
        method: "GET",
        path: `/v1/orders/${2000 + i}`,
        status: failed ? 503 : 200,
        latencyMs: failed ? 390 + i * 25 : 280,
        dstPort: 443,
        tlsVersion: "TLS 1.3",
        tlsSni: "orders-api.payments.svc.cluster.local",
      }),
    );
  }

  // 3) Shadow cleartext sensitive route (triggers new_route + sensitive_cleartext + MITRE T1040)
  for (let i = 0; i < 4; i++) {
    logs.push(
      makeL7Log(nowMs - (2 - i * 0.3) * 60_000, {
        id: nextId(),
        protocol: "http",
        method: "POST",
        path: "/v1/auth/token",
        status: 200,
        latencyMs: 18,
        dstSvc: "auth-gateway",
        dstPort: 8080,
      }),
    );
  }

  // 4) API enumeration 401/403 + gRPC + GraphQL + Kafka + DNS NXDOMAIN + weak TLS 1.1 + denied flow
  for (let i = 0; i < 4; i++) {
    logs.push(
      makeL7Log(nowMs - (1.8 - i * 0.2) * 60_000, {
        id: nextId(),
        protocol: "http",
        method: "GET",
        path: `/v1/admin/users/${50 + i}`,
        status: i % 2 === 0 ? 401 : 403,
        latencyMs: 12,
        srcSvc: "edge-proxy",
        dstSvc: "auth-gateway",
        dstPort: 8080,
      }),
    );
  }
  logs.push(
    makeL7Log(nowMs - 65_000, {
      id: nextId(),
      protocol: "grpc",
      method: "POST",
      path: "/payments.Ledger/Commit",
      status: 200,
      latencyMs: 41,
      dstSvc: "ledger-grpc",
      dstPort: 9090,
    }),
    makeL7Log(nowMs - 55_000, {
      id: nextId(),
      protocol: "graphql",
      method: "POST",
      path: "/graphql",
      status: 200,
      latencyMs: 64,
      dstSvc: "catalog-gql",
      dstPort: 8080,
    }),
    makeL7Log(nowMs - 45_000, {
      id: nextId(),
      protocol: "kafka",
      method: "PRODUCE",
      path: "orders.events",
      status: 0,
      latencyMs: 9,
      dstSvc: "kafka-broker",
      dstPort: 9092,
    }),
    makeL7Log(nowMs - 35_000, {
      id: nextId(),
      protocol: "dns",
      method: "QUERY",
      path: "legacy-billing.internal.invalid",
      status: 3,
      latencyMs: 14,
      dstSvc: "coredns",
      dstNs: "kube-system",
      dstPort: 53,
      dnsRcode: "NXDOMAIN",
      dnsQtype: "A",
    }),
    makeL7Log(nowMs - 25_000, {
      id: nextId(),
      protocol: "https",
      method: "POST",
      path: "/v1/webhooks/notify",
      status: 200,
      latencyMs: 120,
      dstSvc: "legacy-partner",
      dstPort: 443,
      tlsVersion: "TLS 1.1",
      tlsSni: "legacy-hooks.external-example.net",
      verdict: "DROPPED",
    }),
  );

  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            kvStr("service.name", "owlpane-network"),
            kvStr("deployment.environment", ENV),
            kvStr("k8s.cluster.name", CLUSTER),
          ],
        },
        scopeLogs: [{ scope: { name: "owlpane.network-probe.demo" }, logRecords: logs }],
      },
    ],
  };
}

async function main() {
  const payload = buildDemoL7Payload();
  const count = payload.resourceLogs[0].scopeLogs[0].logRecords.length;
  if (DRY_RUN) {
    console.log(JSON.stringify({ ok: true, dryRun: true, cluster: CLUSTER, env: ENV, records: count }));
    return;
  }
  if (!INGEST_KEY) {
    console.error("Set OWLPANE_INGEST_KEY (or pass --dry-run) to emit OTLP L7 demo traffic.");
    process.exit(1);
  }
  const res = await fetch(`${INGEST_URL}/v1/logs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${INGEST_KEY}` },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Ingest HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  console.log(`Seeded ${count} redacted L7/MITRE/drift records to ${INGEST_URL}/v1/logs for ${CLUSTER} (${ENV}).`);

  if (API_URL && API_TOKEN) {
    const schedRes = await fetch(`${API_URL}/v1/carbon/sleep/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({
        name: `${CLUSTER} staging off-hours sleep`,
        cluster: CLUSTER,
        namespace: "staging",
        timezone: "Europe/Berlin",
        sleepCron: "0 20 * * 1-5",
        wakeCron: "0 7 * * 1-5",
        dryRun: true,
        suspendCronJobs: true,
      }),
    });
    console.log(`Carbon Sleep schedule seed status: HTTP ${schedRes.status}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
