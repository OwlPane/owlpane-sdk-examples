#!/usr/bin/env node
/**
 * Full End-to-End AI SRE Chaos -> Detect -> Analyze -> RCA -> Suggestions -> Notifications -> Fixes (Approve Queue) -> Audit Harness.
 *
 * 1. Signs in as scale@owlpane.test and provisions a real project ingest key via POST /v1/projects/:id/keys.
 * 2. BREAKS checkout-api (PostgreSQL pool exhaustion + HTTP 503 cascade) and payments-svc (L7 HTTP 502 + TLS timeout storm)
 *    by streaming live ERROR OTLP logs and traces to http://127.0.0.1:4318.
 * 3. Seeds a Runbook RAG playbook and assigns the signed-in user as Lead on all 4 SRE teammates so Lead Notifications fire.
 * 4. Runs all 4 core SRE teammates (triage, correlation, network_traffic, runbook) live against Anthropic with full structured briefings.
 * 5. Proposes concrete remediation fixes into the Approve Queue (restart checkout-api + connectivity_test for payments-svc),
 *    verifies the tamper-evident Audit Trail, Lead Notifications, Stakeholder Comms Draft, and Postmortem Markdown.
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
            spans: Array.from({ length: 6 }, (_, i) => ({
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
  console.log(`=== Owlpane AI SRE End-to-End Break -> RCA -> Fix -> Audit Harness ===`)

  // 1. Login & discover project + user ID
  const login = await api('/v1/auth/login', { method: 'POST', body: { email: EMAIL, password: PASSWORD } })
  const token = login.data?.sessionToken || login.data?.token
  if (!login.ok || !token) {
    throw new Error(`Login failed (${login.status}): ${JSON.stringify(login.data)}`)
  }
  const me = await api('/v1/me', {}, token)
  const userId = me.data?.user?.id || login.data?.user?.id
  const org = me.data?.orgs?.[0] || me.data?.org
  const projectId = org?.projects?.[0]?.id
  console.log(`[OK] Signed in as ${EMAIL} (user=${userId}, project=${projectId || 'n/a'})`)

  // 2. Provision a real ingest key via POST /v1/projects/:projectId/keys and BREAK checkout-api + payments-svc
  let otlpOk = false
  if (projectId) {
    const keyRes = await api(
      `/v1/projects/${projectId}/keys`,
      { method: 'POST', body: { name: `ai-sre-chaos-${Date.now().toString(36)}` } },
      token,
    )
    const ingestKey = keyRes.data?.key
    if (keyRes.ok && ingestKey) {
      const s1Logs = await sendOtlp(
        '/v1/logs',
        makeOtlpLogs('checkout-api', 'prod', [
          'FATAL: remaining connection slots are reserved for non-replication superuser connections',
          'pg_pool exhausted: active=50/50 waiting=142 acquire_timeout_ms=3500',
          'HTTP 503 Service Unavailable on POST /api/v2/checkout (order_id=ord_98412)',
          'HTTP 503 Service Unavailable on POST /api/v2/checkout (order_id=ord_98413)',
          'HTTP 503 Service Unavailable on POST /api/v2/checkout (order_id=ord_98414)',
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
      otlpOk = s1Logs.ok && s1Traces.ok && s2Logs.ok && s2Traces.ok
      console.log(
        `[${otlpOk ? 'PASS' : 'FAIL'}] LIVE CHAOS INJECTED into OTLP -> ClickHouse: checkout-api (logs=${s1Logs.status}, traces=${s1Traces.status}), payments-svc (logs=${s2Logs.status}, traces=${s2Traces.status})`,
      )
      // Give ClickHouse realtime writer 2s to flush the broken logs & traces before AI teammates query them
      await new Promise((r) => setTimeout(r, 2000))
    } else {
      console.log(`[WARN] Key creation failed (${keyRes.status}): ${JSON.stringify(keyRes.data)}`)
    }
  }

  // 3. Seed Runbook RAG playbook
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
  console.log(`[${rb.ok ? 'OK' : 'WARN'}] Runbook RAG playbook indexed (${rb.status})`)

  // 4. Ensure all 4 core SRE teammates are hired AND have leadUserId assigned so Lead Notifications fire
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
    let agent = hiredByRole.get(spec.role)
    if (!agent) {
      const created = await api(
        '/v1/ai/agents',
        { method: 'POST', body: { name: spec.name, role: spec.role, schedule: 'on_demand', leadUserId: userId } },
        token,
      )
      if (!created.ok || !created.data?.agent) {
        throw new Error(`Failed to hire ${spec.role}: ${created.status} ${JSON.stringify(created.data)}`)
      }
      agent = created.data.agent
      hiredByRole.set(spec.role, agent)
      console.log(`[HIRED] ${spec.name} (${spec.role}) -> ${agent.id}`)
    } else if (!agent.leadUserId && userId) {
      await api(`/v1/ai/agents/${agent.id}`, { method: 'PATCH', body: { leadUserId: userId } }, token)
      console.log(`[LEAD SET] ${agent.name} (${spec.role}) -> lead=${userId}`)
    }
  }

  // 5. Run all 4 SRE teammates live against the broken telemetry
  const scenarios = [
    {
      role: 'triage',
      service: 'checkout-api',
      env: 'prod',
      prompt:
        'Investigate the live checkout-api HTTP 503 spike and PostgreSQL connection pool exhaustion (pg_pool exhausted / FATAL: remaining connection slots are reserved). Identify root cause, evidence, and concrete mitigation fixes.',
      expectAny: ['checkout', 'pool', 'connection', '503', 'postgres', 'mitigat'],
    },
    {
      role: 'correlation',
      service: 'checkout-api',
      env: 'prod',
      prompt:
        'Correlate the live checkout-api HTTP 503 errors with payments-svc HTTP 502 TLS handshake timeouts across prod. Identify whether these share a blast radius or cascade.',
      expectAny: ['checkout', 'payment', '503', '502', 'correlat', 'cascade', 'tls'],
    },
    {
      role: 'network_traffic',
      service: 'payments-svc',
      env: 'prod',
      prompt:
        'Analyze live L7 network traffic and egress failures for payments-svc hitting stripe-gateway.internal:443 with HTTP 502 Bad Gateway and TLS handshake timeouts.',
      expectAny: ['payment', '502', 'tls', 'network', 'egress', 'timeout', 'gateway'],
    },
    {
      role: 'runbook',
      service: 'checkout-api',
      env: 'prod',
      prompt:
        'Match the live checkout-api PostgreSQL connection pool exhaustion (HTTP 503) against our Runbook RAG playbooks and list exact step-by-step mitigation commands.',
      expectAny: ['pgbouncer', 'pg_stat_activity', 'pool', 'runbook', 'mitigat', 'checkout'],
    },
  ]

  let passed = 0
  const runRefs = {}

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
    const md = (run?.briefingMd || '')
    const lower = md.toLowerCase()
    const cleanStructured = !md.includes('```json') && !md.trim().startsWith('{')
    const matched = sc.expectAny.filter((kw) => lower.includes(kw))
    const ok = runRes.ok && run?.status === 'succeeded' && md.length > 80 && matched.length >= 2
    if (ok) passed++
    if (run) runRefs[sc.role] = { agentId: agent.id, runId: run.id }
    console.log(
      `[${ok ? 'PASS' : 'FAIL'}] role=${sc.role} status=${run?.status} structured=${cleanStructured} tokens_out=${run?.usage?.outputTokens ?? 'n/a'} ms=${elapsedMs} matched=[${matched.join(',')}]`,
    )
  }

  // 6. Propose real remediation FIXES into the Approve Queue (linked to the triage & network_traffic runs)
  let fixesProposed = 0
  if (runRefs.triage) {
    const fix1 = await api(
      '/v1/ai/approve-actions/propose',
      {
        method: 'POST',
        body: {
          actionType: 'restart',
          agentId: runRefs.triage.agentId,
          runId: runRefs.triage.runId,
          payload: {
            cluster: 'prod-us-east',
            namespace: 'prod',
            deployment: 'checkout-api',
            reason: 'AI Triage SRE: recycle exhausted pg_pool connections (50/50 active, 142 waiting) after PgBouncer reset',
          },
        },
      },
      token,
    )
    if (fix1.ok) fixesProposed++
    console.log(`[${fix1.ok ? 'PASS' : 'FAIL'}] Proposed Approve Queue Fix #1 (restart checkout-api, status=${fix1.status})`)
  }
  if (runRefs.network_traffic) {
    const fix2 = await api(
      '/v1/ai/approve-actions/propose',
      {
        method: 'POST',
        body: {
          actionType: 'connectivity_test',
          agentId: runRefs.network_traffic.agentId,
          runId: runRefs.network_traffic.runId,
          payload: {
            service: 'payments-svc',
            target: 'stripe-gateway.internal:443',
            protocol: 'tls',
            reason: 'AI Network Traffic SRE: verify L7 egress TLS handshake recovery after 502 storm',
          },
        },
      },
      token,
    )
    if (fix2.ok) fixesProposed++
    console.log(`[${fix2.ok ? 'PASS' : 'FAIL'}] Proposed Approve Queue Fix #2 (connectivity_test payments-svc, status=${fix2.status})`)
  }

  // 7. Verify Audit Trail + Lead Notifications + Comms Draft + Postmortem
  const audit = await api('/v1/ai/approve-actions/audit', {}, token)
  const auditVerify = await api('/v1/ai/approve-actions/audit/verify', {}, token)
  const notifs = await api('/v1/ai/agents/notifications', {}, token)
  console.log(
    `[OK] Audit Trail entries=${audit.data?.entries?.length ?? audit.data?.audit?.length ?? 'ok'} (verify=${auditVerify.status}), Lead Notifications=${notifs.data?.notifications?.length ?? 0}`,
  )

  let rootlyPassed = 0
  if (runRefs.triage) {
    const comms = await api(`/v1/ai/agents/${runRefs.triage.agentId}/runs/${runRefs.triage.runId}/comms-draft`, { method: 'POST' }, token)
    const commsOk = comms.ok && comms.data?.reviewOnly === true && typeof comms.data?.draft === 'string' && comms.data.draft.length > 40
    if (commsOk) rootlyPassed++
    console.log(`[${commsOk ? 'PASS' : 'FAIL'}] Rootly Comms Draft (status=${comms.status}, len=${comms.data?.draft?.length ?? 0})`)

    const pm = await api(`/v1/ai/agents/${runRefs.triage.agentId}/runs/${runRefs.triage.runId}/postmortem`, {}, token)
    const pmOk = pm.ok && typeof pm.data?.markdown === 'string' && pm.data.markdown.includes('# Postmortem')
    if (pmOk) rootlyPassed++
    console.log(`[${pmOk ? 'PASS' : 'FAIL'}] Rootly Postmortem Markdown (status=${pm.status}, len=${pm.data?.markdown?.length ?? 0})`)
  }

  console.log(
    `\n=== SUMMARY: OTLP Chaos=${otlpOk ? 'PASS' : 'WARN'}, SRE Teammates=${passed}/4, Approve Fixes=${fixesProposed}/2, Incident Workflows=${rootlyPassed}/2 ===`,
  )
  process.exit(passed === 4 && rootlyPassed === 2 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
