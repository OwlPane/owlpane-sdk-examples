/**
 * Drives real multi-step user sessions against the running OwlShop SQLite web app
 * and emits correlated Browser RUM, Core Web Vitals, Product Analytics events,
 * and rrweb DOM Session Replay logs to Owlpane ingest.
 */
import crypto from "node:crypto";

const appUrl = (process.env.WEB_SQLITE_URL ?? "http://127.0.0.1:4410").replace(/\/+$/, "");
const ingestUrl = (process.env.OWLPANE_INGEST_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const browserKey =
  process.env.OWLPANE_INGEST_KEY_WEB_SQLITE ||
  process.env.OWLPANE_INGEST_KEY_WEB_SQLLITE ||
  process.env.OWLPANE_INGEST_KEY_WEB_SQLLTE ||
  process.env.OWLPANE_INGEST_KEY_BROWSER ||
  process.env.OWLPANE_INGEST_KEY ||
  "";
const serviceName = process.env.OWLPANE_BROWSER_SERVICE_NAME ?? "owlpane-web-sqlite-browser";
const environment = process.env.OWLPANE_ENVIRONMENT ?? "development";
const release = process.env.OWLPANE_SERVICE_VERSION ?? process.env.OWLPANE_SDK_VERSION ?? "0.2.0";

const hex = (bytes: number) => crypto.randomBytes(bytes).toString("hex");
const nsStr = (ms: number) => `${Math.floor(ms)}000000`;

function attr(key: string, val: string | number | boolean) {
  if (typeof val === "number") return { key, value: Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val } };
  if (typeof val === "boolean") return { key, value: { boolValue: val } };
  return { key, value: { stringValue: val } };
}

const resourceAttrs = [
  attr("service.name", serviceName),
  attr("service.version", release),
  attr("deployment.environment.name", environment),
  attr("telemetry.sdk.name", "owlpane-browser"),
  attr("telemetry.sdk.language", "webjs"),
  attr("telemetry.sdk.version", release),
  attr("owlpane.rum", "true"),
];

async function postOtlp(path: string, body: unknown) {
  if (!browserKey) return;
  const res = await fetch(`${ingestUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${browserKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`OTLP ${path} failed (${res.status}): ${t.slice(0, 200)}`);
  }
}

function buildRrwebEvents(sessionUrl: string, baseMs: number, title: string) {
  return [
    { type: 4, timestamp: baseMs, data: { href: sessionUrl, width: 1280, height: 800 } },
    {
      type: 2,
      timestamp: baseMs + 40,
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            { type: 1, id: 2, name: "html", publicId: "", systemId: "" },
            {
              type: 2,
              id: 3,
              tagName: "html",
              attributes: { lang: "en" },
              childNodes: [
                {
                  type: 2,
                  id: 4,
                  tagName: "head",
                  attributes: {},
                  childNodes: [{ type: 2, id: 5, tagName: "title", attributes: {}, childNodes: [{ type: 3, id: 6, textContent: title }] }],
                },
                {
                  type: 2,
                  id: 7,
                  tagName: "body",
                  attributes: { style: "margin:0;padding:24px;font-family:system-ui;background:#0f172a;color:#f8fafc" },
                  childNodes: [
                    { type: 2, id: 8, tagName: "h1", attributes: {}, childNodes: [{ type: 3, id: 9, textContent: `OwlShop SQLite - ${title}` }] },
                    {
                      type: 2,
                      id: 10,
                      tagName: "p",
                      attributes: { style: "color:#94a3b8" },
                      childNodes: [{ type: 3, id: 11, textContent: `Recorded session at ${sessionUrl}` }],
                    },
                    {
                      type: 2,
                      id: 12,
                      tagName: "button",
                      attributes: { style: "padding:10px 16px;background:#38bdf8;color:#0f172a;border:0;border-radius:8px;font-weight:600" },
                      childNodes: [{ type: 3, id: 13, textContent: "Complete SQLite Order" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        initialOffset: { left: 0, top: 0 },
      },
    },
    { type: 3, timestamp: baseMs + 420, data: { source: 2, type: 2, id: 12, x: 180, y: 140 } },
  ];
}

async function runJourney(opts: {
  label: string;
  ua: string;
  productId: number;
  completeCheckout: boolean;
  triggerError?: boolean;
  bounceOnly?: boolean;
}) {
  const sessionId = hex(8);
  const now = Date.now();
  const spans: unknown[] = [];
  const vitalMetrics: Array<{ name: string; value: number; path: string; ts: number }> = [];
  const replayRecords: unknown[] = [];
  let seq = 0;

  const pushPageLoad = (routePath: string, title: string, tStart: number, loadMs: number, lcpMs: number) => {
    const traceId = hex(16);
    const spanId = hex(8);
    const fullUrl = `${appUrl}${routePath}`;
    spans.push({
      traceId,
      spanId,
      name: `documentLoad ${routePath}`,
      kind: 1,
      startTimeUnixNano: nsStr(tStart),
      endTimeUnixNano: nsStr(tStart + loadMs),
      attributes: [
        attr("session.id", sessionId),
        attr("url.path", routePath),
        attr("url.full", fullUrl),
        attr("user_agent.original", opts.ua),
        attr("browser.lcp_ms", lcpMs),
        attr("browser.fcp_ms", Math.round(lcpMs * 0.6)),
        attr("browser.ttfb_ms", Math.round(loadMs * 0.25)),
        attr("browser.cls", 0.02),
        attr("browser.inp_ms", 42),
        attr("feature_flag.key", "checkout-v2"),
        attr("feature_flag.variant", "enabled"),
        attr("owlpane.experiment.id", "pricing-banner-2026"),
        attr("owlpane.experiment.variant", "variant-a"),
      ],
      status: { code: 1 },
    });
    vitalMetrics.push(
      { name: "browser.web_vital.lcp", value: lcpMs, path: routePath, ts: tStart + loadMs },
      { name: "browser.web_vital.inp", value: 42, path: routePath, ts: tStart + loadMs },
      { name: "browser.web_vital.cls", value: 0.02, path: routePath, ts: tStart + loadMs },
      { name: "browser.web_vital.fcp", value: Math.round(lcpMs * 0.6), path: routePath, ts: tStart + loadMs },
      { name: "browser.web_vital.ttfb", value: Math.round(loadMs * 0.25), path: routePath, ts: tStart + loadMs },
    );
    for (const ev of buildRrwebEvents(fullUrl, tStart, title)) {
      replayRecords.push({
        timeUnixNano: nsStr(ev.timestamp),
        severityNumber: 9,
        severityText: "INFO",
        body: { stringValue: JSON.stringify(ev) },
        attributes: [
          attr("owlpane.replay.kind", "rrweb"),
          attr("owlpane.replay.session_id", sessionId),
          attr("owlpane.replay.seq", seq++),
        ],
      });
    }
    return { traceId, spanId };
  };

  const pushEvent = (name: string, routePath: string, tMs: number, props: Record<string, string | number | boolean>) => {
    const attrs = [
      attr("session.id", sessionId),
      attr("owlpane.event.name", name),
      attr("url.path", routePath),
      attr("user_agent.original", opts.ua),
      ...Object.entries(props).map(([k, v]) => attr(`owlpane.event.prop.${k}`, v)),
    ];
    spans.push({
      traceId: hex(16),
      spanId: hex(8),
      name: `event ${name}`,
      kind: 1,
      startTimeUnixNano: nsStr(tMs),
      endTimeUnixNano: nsStr(tMs + 2),
      attributes: attrs,
      status: { code: 1 },
    });
  };

  const tracedApiCall = async (method: string, apiPath: string, body?: unknown) => {
    const traceId = hex(16);
    const spanId = hex(8);
    const t0 = Date.now();
    const res = await fetch(`${appUrl}${apiPath}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        traceparent: `00-${traceId}-${spanId}-01`,
        baggage: `session.id=${sessionId}`,
        "X-Session-Id": sessionId,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t1 = Date.now();
    spans.push({
      traceId,
      spanId,
      name: `HTTP ${method} ${apiPath}`,
      kind: 3,
      startTimeUnixNano: nsStr(t0),
      endTimeUnixNano: nsStr(Math.max(t1, t0 + 5)),
      attributes: [
        attr("session.id", sessionId),
        attr("http.request.method", method),
        attr("http.response.status_code", res.status),
        attr("url.path", apiPath),
        attr("url.full", `${appUrl}${apiPath}`),
      ],
      status: { code: res.ok ? 1 : 2 },
    });
    return res;
  };

  // Step 1: Home / Storefront
  pushPageLoad("/", "Storefront", now - 28_000, 185, 620);
  await tracedApiCall("GET", "/api/products");
  pushEvent("storefront_viewed", "/", now - 27_500, { product_count: 6 });

  if (!opts.bounceOnly) {
    // Step 2: Product detail (/products/:id)
    pushPageLoad(`/products/${opts.productId}`, `Product #${opts.productId}`, now - 22_000, 145, 510);
    await tracedApiCall("GET", `/api/products/${opts.productId}`);
    pushEvent("product_viewed", `/products/${opts.productId}`, now - 21_500, { product_id: opts.productId });

    // Step 3: Add to cart + Cart page (/cart)
    await tracedApiCall("POST", "/api/cart", { productId: opts.productId, quantity: 1 });
    pushEvent("add_to_cart", `/products/${opts.productId}`, now - 18_000, { product_id: opts.productId });
    pushPageLoad("/cart", "Cart", now - 15_000, 130, 440);
    await tracedApiCall("GET", "/api/cart");

    // Step 4: Checkout (/checkout)
    pushPageLoad("/checkout", "Checkout", now - 10_000, 165, 580);
    pushEvent("checkout_started", "/checkout", now - 9_500, { item_count: 1 });

    if (opts.triggerError) {
      await tracedApiCall("POST", "/api/checkout", { email: "err@owlshop.test", simulateError: true });
      spans.push({
        traceId: hex(16),
        spanId: hex(8),
        name: "exception",
        kind: 1,
        startTimeUnixNano: nsStr(now - 8_000),
        endTimeUnixNano: nsStr(now - 7_995),
        attributes: [
          attr("session.id", sessionId),
          attr("url.path", "/checkout"),
          attr("exception.type", "TypeError"),
          attr("exception.message", "Payment authorization declined by upstream processor (503)"),
          attr("user_agent.original", opts.ua),
        ],
        status: { code: 2, message: "Payment authorization declined" },
      });
    } else if (opts.completeCheckout) {
      await tracedApiCall("POST", "/api/checkout", { email: `${opts.label}@owlshop.test` });
      pushEvent("order_completed", "/checkout", now - 5_000, { product_id: opts.productId });
      // Step 5: Order confirmed (/order/confirmed)
      pushPageLoad("/order/confirmed", "Order Confirmed", now - 3_000, 120, 390);
      await tracedApiCall("GET", "/api/orders");
    }
  }

  await postOtlp("/v1/traces", {
    resourceSpans: [{ resource: { attributes: resourceAttrs }, scopeSpans: [{ scope: { name: "@owlpane/browser", version: release }, spans }] }],
  });

  if (vitalMetrics.length) {
    const byName = new Map<string, typeof vitalMetrics>();
    for (const m of vitalMetrics) {
      const list = byName.get(m.name) ?? [];
      list.push(m);
      byName.set(m.name, list);
    }
    const metricsPayload = [...byName.entries()].map(([name, pts]) => ({
      name,
      unit: name.endsWith(".cls") ? "1" : "ms",
      gauge: {
        dataPoints: pts.map((p) => ({
          timeUnixNano: nsStr(p.ts),
          asDouble: p.value,
          attributes: [attr("url.path", p.path), attr("session.id", sessionId)],
        })),
      },
    }));
    await postOtlp("/v1/metrics", {
      resourceMetrics: [{ resource: { attributes: resourceAttrs }, scopeMetrics: [{ scope: { name: "@owlpane/browser", version: release }, metrics: metricsPayload }] }],
    });
  }

  if (replayRecords.length) {
    await postOtlp("/v1/logs", {
      resourceLogs: [{ resource: { attributes: resourceAttrs }, scopeLogs: [{ scope: { name: "@owlpane/browser", version: release }, logRecords: replayRecords }] }],
    });
  }

  return { sessionId, spans: spans.length, replayEvents: replayRecords.length };
}

const results = [];
results.push(await runJourney({ label: "alice", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", productId: 1, completeCheckout: true }));
results.push(await runJourney({ label: "bob", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0", productId: 2, completeCheckout: true }));
results.push(await runJourney({ label: "carol", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1", productId: 3, completeCheckout: false, triggerError: true }));
results.push(await runJourney({ label: "dave", ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", productId: 4, completeCheckout: false, bounceOnly: true }));

console.log(JSON.stringify({ ok: true, appUrl, ingestUrl, browserKeyConfigured: Boolean(browserKey), sessions: results }, null, 2));
