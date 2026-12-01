#!/usr/bin/env node
// Benchmarks live query latency (Cold vs Warm) across all paid plans (Starter, Business, Enterprise)
// and all 3 storage modes (lake, lake_realtime, realtime/ClickHouse) against local Owlpane API.
const API = (process.env.OWLPANE_API_URL || 'http://127.0.0.1:4100').replace(/\/+$/, '');
const PASSWORD = process.env.OWLPANE_SEED_PASSWORD || 'owlpane';

const ACCOUNTS = [
  { email: 'starter-lake@owlpane.test', plan: 'Starter', mode: 'lake' },
  { email: 'starter-lake-realtime@owlpane.test', plan: 'Starter', mode: 'lake_realtime' },
  { email: 'starter-realtime@owlpane.test', plan: 'Starter', mode: 'realtime' },
  { email: 'business-lake@owlpane.test', plan: 'Business', mode: 'lake' },
  { email: 'business-lake-realtime@owlpane.test', plan: 'Business', mode: 'lake_realtime' },
  { email: 'business-realtime@owlpane.test', plan: 'Business', mode: 'realtime' },
  { email: 'enterprise-lake@owlpane.test', plan: 'Enterprise', mode: 'lake' },
  { email: 'enterprise-lake-realtime@owlpane.test', plan: 'Enterprise', mode: 'lake_realtime' },
  { email: 'enterprise-realtime@owlpane.test', plan: 'Enterprise', mode: 'realtime' },
];

async function login(email) {
  const res = await fetch(`${API}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login ${email} -> HTTP ${res.status}`);
  const data = await res.json();
  return data.token || data.sessionToken || res.headers.get('set-cookie');
}

async function timed(token, path) {
  const t0 = performance.now();
  const headers = token?.startsWith?.('owl_') || !String(token).includes('=')
    ? { authorization: `Bearer ${token}` }
    : { cookie: token };
  const res = await fetch(`${API}${path}`, { headers });
  await res.text();
  return { ms: Math.round((performance.now() - t0) * 10) / 10, status: res.status };
}

async function main() {
  const to = new Date().toISOString();
  const from = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const endpoints = [
    ['logs', `/v1/logs/histogram?minutes=1440&env=production&level=debug`],
    ['services', `/v1/services/red?minutes=1440&env=production`],
    ['deps', `/v1/dependencies?minutes=1440&env=production`],
  ];

  console.log('Plan       | Mode          | Logs Hist (c/w)  | Services RED (c/w) | Dependencies (c/w)   | Status');
  console.log('-----------+---------------+------------------+--------------------+----------------------+-------');

  for (const acc of ACCOUNTS) {
    try {
      const token = await login(acc.email);
      const out = {};
      let allOk = true;
      for (const [name, ep] of endpoints) {
        const cold = await timed(token, ep);
        const warm = await timed(token, ep);
        out[name] = `${cold.ms}ms / ${warm.ms}ms`;
        if (cold.status >= 400 || warm.status >= 400) allOk = false;
      }
      console.log(
        `${acc.plan.padEnd(10)} | ${acc.mode.padEnd(13)} | ${out.logs.padEnd(16)} | ${out.services.padEnd(18)} | ${out.deps.padEnd(20)} | ${allOk ? 'PASS' : 'WARN'}`,
      );
    } catch (e) {
      console.log(`${acc.plan.padEnd(10)} | ${acc.mode.padEnd(13)} | ERROR: ${e.message}`);
    }
  }
}

main();
