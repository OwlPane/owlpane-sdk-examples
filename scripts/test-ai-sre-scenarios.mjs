#!/usr/bin/env node
/**
 * End-to-end AI SRE Chaos & Scenario Verification Harness.
 * Injects realistic OTLP production failure scenarios (DB pool exhaustion + L7 502/TLS storm),
 * hires all 4 core SRE teammates (triage, correlation, network_traffic, runbook),
 * executes live LLM runs, validates RCA accuracy, and verifies Comms Draft + Postmortem APIs.
 */

const API = process.env.OWLPANE_API_URL || 'http://127.0.0.1:4100'
const INGEST = process.env.OWLPANE_INGEST_URL || 'http://127.0.0.1:4318'
const EMAIL = process.env.OWLPANE_EMAIL || 'scale@owlpane.test'
const PASSWORD = process.env.OWLPANE_PASSWORD || 'owlpane'

async function api(path, opts = {}, token) {
  const res = await fetch(`${API}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  return { status: res.status, ok: res.ok, data: json }
}

function makeOtlpLogs(service, env, messages) {
  const nowNs = BigInt(Date.now()) * 1_000_000n
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: service } },
            { key: 'deployment.environment', value: { stringValue: env } },
          ],
        },
        scopeLogs: [
          {
            scope: { name: 'owlpane.chaos.harness', version: '1.0.0' },
            logRecords: messages.map((msg, i) => ({
              timeUnixNano: String(nowNs - BigInt((messages.length - i) * 500) * 1_000_000n),
              severityNumber: 17,
              severityText: 'ERROR',
              body: { stringValue: msg },
              attributes: [
                { key: 'chaos.scenario', value: { stringValue: service } },
                { key: 'http.status_code', value: { intValue: service === 'checkout-api' ? '503' : '502' } },
              ],
            })),
          },
        ],
      },
    ],
  }
}

function makeOtlpTraces(service, env, spanName, durationMs, httpStatus, peer, errMsg) {
  const endNs = BigInt(Date.now()) * 1_000_000n
  const startNs = endNs - BigInt(durationMs) * 1_000_000n
  const randHex = (bytes) =>
    Array.from({ length: bytes }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0')).join('')
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: service } },
            { key: 'deployment.environment', value: { stringValue: env } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'owlpane.chaos.harness', version: '1.0.0' },
            spans: Array.from({ length: 4 }, (_, i) => ({
              traceId: randHex(16),
              spanId: randHex(8),
              name: spanName,
              kind: 2,
              startTimeUnixNano: String(startNs - BigInt(i * 1000) * 1_000_000n),
              endTimeUnixNano: String(endNs - BigInt(i * 1000) * 1_000_000n),
              status: { code: 2, message: errMsg },
              attributes: [
                { key: 'http.status_code', value: { intValue: String(httpStatus) } },
                { key: 'net.peer.name', value: { stringValue: peer } },
                { key: 'error.message', value: { stringValue: errMsg } },
              ],
            })),
          },
        ],
      },
    ],
  }
}

async function sendOtlp(path, payload, apiKey) {
  const res = await fetch(`${INGEST}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  })
  return { status: res.status, ok: res.ok }
}

async function main() {
  console.log(`=== Owlpane AI SRE Scenario Harness (${API}) ===`)

  // 1. Login
  const login = await api('/v1/auth/login', { method: 'POST', body: { email: EMAIL, password: PASSWORD } })
  const token = login.data?.sessionToken || login.data?.token
  if (!login.ok || !token) {
    throw new Error(`Login failed (${login.status}): ${JSON.stringify(login.data)}`)
  }
  console.log(`[OK] Logged in as ${EMAIL}`)

  // 2. Provision a fresh ingest key for chaos telemetry injection
  const keyRes = await api(
    '/v1/api-keys',
    { method: 'POST', body: { name: `ai-sre-chaos-${Date.now().toString(36)}`, scopes: ['ingest'] } },
    token,
  )
  const ingestKey = keyRes.data?.key || keyRes.data?.rawKey || keyRes.data?.apiKey?.key
  if (keyRes.ok && ingestKey) {
    console.log(`[OK] Created temporary ingest key for OTLP chaos injection`)

    // Scenario 1: checkout-api DB connection pool exhaustion + 503 cascade
    const s1Logs = await sendOtlp(
      '/v1/logs',
      makeOtlpLogs('checkout-api', 'prod', [
        'FATAL: remaining connection slots are reserved for non-replication superuser connections',
        'pg_pool exhausted: active=50/50 waiting=142 acquire_timeout_ms=3500',
        'HTTP 503 Service Unavailable on POST /api/v2/checkout (order_id=ord_98412)',
        'HTTP 503 Service Unavailable on POST /api/v2/checkout (order_id=ord_98413)',
        'Circuit breaker OPEN for primary-postgres.prod.svc:5432 after 25 consecutive timeouts',
      ]),
      ingestKey,
    )
    const s1Traces = await sendOtlp(
      '/v1/traces',
      makeOtlpTraces(
        'checkout-api',
        'prod',
        'POST /api/v2/checkout',
        3840,
        503,
        'primary-postgres.prod.svc',
        'pg_pool_exhausted: remaining connection slots reserved',
      ),
      ingestKey,
    )

    // Scenario 2: payments-svc L7 502 + TLS handshake timeout storm
    const s2Logs = await sendOtlp(
      '/v1/logs',
      makeOtlpLogs('payments-svc', 'prod', [
        'upstream connect error or disconnect/reset before headers: TLS handshake timeout to stripe-gateway.internal:443',
        'HTTP 502 Bad Gateway on POST /v1/charges (retry=3/3 exhausted)',
        'L7 egress proxy reset: TLS handshake timeout on stripe-gateway.internal:443 after 5000ms',
        'HTTP 502 Bad Gateway on POST /v1/charges (downstream checkout-api affected)',
      ]),
      ingestKey,
    )
    const s2Traces = await sendOtlp(
      '/v1/traces',
      makeOtlpTraces(
        'payments-svc',
        'prod',
        'POST /v1/charges',
        5120,
        502,
        'stripe-gateway.internal',
        'TLS handshake timeout (HTTP 502 Bad Gateway)',
      ),
      ingestKey,
    )
    console.log(
      `[OK] Chaos OTLP injected — checkout-api (logs=${s1Logs.status}, traces=${s1Traces.status}), payments-svc (logs=${s2Logs.status}, traces=${s2Traces.status})`,
    )
  } else {
    console.log(`[WARN] Could not create ingest key (${keyRes.status}); continuing with existing workspace telemetry`)
  }

  // 3. Seed Runbook RAG playbook for the runbook SRE teammate
  const rb = await api(
    '/v1/ai/runbooks',
    {
      method: 'POST',
      body: {
        title: 'Checkout DB Pool Exhaustion & Payments 502 Playbook',
        source: 'https://runbooks.owlpane.internal/checkout-db-pool',
        body: [
          '## Symptoms',
          '- `checkout-api` returns HTTP 503 with `pg_pool exhausted` or `FATAL: remaining connection slots are reserved`.',
          '- `payments-svc` returns HTTP 502 with `TLS handshake timeout` to `stripe-gateway.internal:443`.',
          '## Immediate Mitigation',
          '1. Check PgBouncer / PostgreSQL active connections: `SELECT state, count(*) FROM pg_stat_activity GROUP BY 1;`.',
          '2. Terminate idle-in-transaction sessions older than 60s and scale `checkout-api` pool max from 50 to 20 per pod with PgBouncer transaction pooling.',
          '3. For `payments-svc` 502/TLS timeouts, verify egress NAT / Envoy upstream TLS certificate rotation and fail over to secondary payment gateway.',
        ].join('\n'),
      },
    },
    token,
  )
  console.log(`[${rb.ok ? 'OK' : 'WARN'}] Runbook RAG upsert (${rb.status})`)

  // 4. Ensure all 4 core SRE teammates are hired
  const listRes = await api('/v1/ai/agents', {}, token)
  const existing = listRes.data?.agents || []
  const desiredSre = [
    { role: 'triage', name: 'E2E On-Call SRE' },
    { role: 'correlation', name: 'Correlation Owl SRE' },
    { role: 'network_traffic', name: 'Network Traffic Owl SRE' },
    { role: 'runbook', name: 'Runbook Owl SRE' },
  ]

  const hiredByRole = new Map()
  for (const a of existing) {
    if (a.status === 'hired' && !hiredByRole.has(a.role)) {
      hiredByRole.set(a.role, a)
    }
  }

  for (const spec of desiredSre) {
    if (!hiredByRole.has(spec.role)) {
      const created = await api(
        '/v1/ai/agents',
        { method: 'POST', body: { name: spec.name, role: spec.role, schedule: 'on_demand' } },
        token,
      )
      if (!created.ok || !created.data?.agent) {
        throw new Error(`Failed to hire ${spec.role}: ${created.status} ${JSON.stringify(created.data)}`)
      }
      hiredByRole.set(spec.role, created.data.agent)
      console.log(`[HIRED] ${spec.name} (${spec.role}) -> ${created.data.agent.id}`)
    } else {
      console.log(`[EXISTS] ${hiredByRole.get(spec.role).name} (${spec.role}) -> ${hiredByRole.get(spec.role).id}`)
    }
  }

  // 5. Run all 4 SRE teammates against our chaos scenarios and verify accuracy
  const scenarios = [
    {
      role: 'triage',
      service: 'checkout-api',
      env: 'prod',
      prompt:
        'Investigate the checkout-api HTTP 503 spike and PostgreSQL connection pool exhaustion (pg_pool exhausted / FATAL: remaining connection slots are reserved). Identify root cause and immediate mitigation.',
      expectAny: ['checkout', 'pool', 'connection', '503', 'postgres', 'mitigat'],
    },
    {
      role: 'correlation',
      service: 'checkout-api',
      env: 'prod',
      prompt:
        'Correlate the checkout-api HTTP 503 errors with downstream payments-svc HTTP 502 TLS handshake timeouts across prod. Identify whether these share a blast radius or cascade.',
      expectAny: ['checkout', 'payment', '503', '502', 'correlat', 'cascade', 'tls'],
    },
    {
      role: 'network_traffic',
      service: 'payments-svc',
      env: 'prod',
      prompt:
        'Analyze L7 network traffic and egress failures for payments-svc hitting stripe-gateway.internal:443 with HTTP 502 Bad Gateway and TLS handshake timeouts.',
      expectAny: ['payment', '502', 'tls', 'network', 'egress', 'timeout', 'gateway'],
    },
    {
      role: 'runbook',
      service: 'checkout-api',
      env: 'prod',
      prompt:
        'Match the checkout-api PostgreSQL connection pool exhaustion (HTTP 503) against our Runbook RAG playbooks and list exact step-by-step mitigation commands.',
      expectAny: ['pgbouncer', 'pg_stat_activity', 'pool', 'runbook', 'mitigat', 'checkout'],
    },
  ]

  let passed = 0
  let triageRun = null

  for (const sc of scenarios) {
    const agent = hiredByRole.get(sc.role)
    const t0 = Date.now()
    const runRes = await api(
      `/v1/ai/agents/${agent.id}/run`,
      { method: 'POST', body: { prompt: sc.prompt, service: sc.service, env: sc.env } },
      token,
    )
    const elapsedMs = Date.now() - t0
    const run = runRes.data?.run
    const md = (run?.briefingMd || '').toLowerCase()
    const matched = sc.expectAny.filter((kw) => md.includes(kw))
    const ok = runRes.ok && run?.status === 'succeeded' && md.length > 80 && matched.length >= 2
    if (ok) passed++
    if (sc.role === 'triage' && run) triageRun = { agentId: agent.id, runId: run.id }
    console.log(
      `[${ok ? 'PASS' : 'FAIL'}] role=${sc.role} status=${run?.status} provider=${run?.llmProvider || 'n/a'} tokens_out=${run?.usage?.outputTokens ?? 'n/a'} ms=${elapsedMs} matched=[${matched.join(',')}]`,
    )
    if (!ok) {
      console.log(`   -> detail: status=${runRes.status} briefingLen=${md.length} err=${run?.error || JSON.stringify(runRes.data).slice(0, 200)}`)
    }
  }

  // 6. Verify Rootly-style Comms Draft + Postmortem APIs on the triage run
  let rootlyPassed = 0
  if (triageRun) {
    const comms = await api(`/v1/ai/agents/${triageRun.agentId}/runs/${triageRun.runId}/comms-draft`, { method: 'POST' }, token)
    const commsOk = comms.ok && comms.data?.reviewOnly === true && typeof comms.data?.draft === 'string' && comms.data.draft.length > 40
    if (commsOk) rootlyPassed++
    console.log(`[${commsOk ? 'PASS' : 'FAIL'}] Rootly Comms Draft (status=${comms.status}, len=${comms.data?.draft?.length ?? 0})`)

    const pm = await api(`/v1/ai/agents/${triageRun.agentId}/runs/${triageRun.runId}/postmortem`, {}, token)
    const pmOk = pm.ok && typeof pm.data?.markdown === 'string' && pm.data.markdown.includes('# Postmortem')
    if (pmOk) rootlyPassed++
    console.log(`[${pmOk ? 'PASS' : 'FAIL'}] Rootly Postmortem Markdown (status=${pm.status}, len=${pm.data?.markdown?.length ?? 0})`)
  }

  console.log(`\n=== SUMMARY: ${passed}/4 SRE Teammates PASSED, ${rootlyPassed}/2 Rootly Incident Workflows PASSED ===`)
  process.exit(passed === 4 && rootlyPassed === 2 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
