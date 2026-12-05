import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  owlpane,
  shutdown,
  trace,
  metrics,
  logs,
  SpanKind,
  SpanStatusCode,
  SeverityNumber,
} from "@owlpane/node";
import { OwlShopDb } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

process.env.OWLPANE_METRICS_EXPORT_INTERVAL_MS ??= "5000";
process.env.OTEL_METRIC_EXPORT_TIMEOUT ??= "5000";

const ingestUrl = (process.env.OWLPANE_INGEST_URL ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const apiKey =
  process.env.OWLPANE_INGEST_KEY_WEB_SQLITE ||
  process.env.OWLPANE_INGEST_KEY_WEB_SQLLITE ||
  process.env.OWLPANE_INGEST_KEY_WEB_SQLLTE ||
  process.env.OWLPANE_INGEST_KEY_NODE ||
  process.env.OWLPANE_INGEST_KEY ||
  "";
const browserKey = process.env.OWLPANE_INGEST_KEY_BROWSER || apiKey;
const environment = process.env.OWLPANE_ENVIRONMENT ?? "development";
const release = process.env.OWLPANE_SERVICE_VERSION ?? process.env.OWLPANE_SDK_VERSION ?? "0.2.1";
const serviceName = process.env.OTEL_SERVICE_NAME ?? "owlpane-web-sqlite";
const browserServiceName = process.env.OWLPANE_BROWSER_SERVICE_NAME ?? "owlpane-web-sqlite-browser";

if (apiKey) {
  owlpane.start({
    service: serviceName,
    endpoint: ingestUrl,
    ingestKey: apiKey,
    environment,
    release,
  });
}

const tracer = trace.getTracer(serviceName);
const meter = metrics.getMeter(serviceName);
const logger = logs.getLogger(serviceName);
const reqCounter = meter.createCounter("owlshop.http.requests", { unit: "{request}" });
const orderRevenue = meter.createCounter("owlshop.orders.revenue_cents", { unit: "cents" });

const dbPath = process.env.SQLITE_DB_PATH ?? path.join(appRoot, "data/owlshop.sqlite");
const webDistDir = path.join(appRoot, "dist/web");
const db = await OwlShopDb.open(dbPath);

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, traceparent, tracestate, baggage, x-session-id",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  });
  res.end(JSON.stringify(body));
}

function extractSessionId(req: http.IncomingMessage): string {
  const hdr = String(req.headers["x-session-id"] ?? "").trim();
  if (hdr) return hdr.slice(0, 64);
  const bag = String(req.headers.baggage ?? "");
  const m = bag.match(/session\.id=([^,;\s]+)/);
  if (m?.[1]) return m[1].slice(0, 64);
  return "anon-session";
}

function contentTypeFor(file: string): string {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".json") || file.endsWith(".map")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  const pathname = url.pathname;
  const method = req.method ?? "GET";

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, traceparent, tracestate, baggage, x-session-id",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    });
    res.end();
    return;
  }

  // Same-origin OTLP proxy (/otlp/v1/traces, /otlp/v1/logs, /otlp/v1/metrics) so browser RUM & rrweb replay avoid CORS issues.
  if (pathname.startsWith("/otlp/")) {
    const targetPath = pathname.slice("/otlp".length);
    try {
      const raw = await readBody(req);
      const auth = req.headers.authorization || (browserKey ? `Bearer ${browserKey}` : "");
      const upstream = await fetch(`${ingestUrl}${targetPath}`, {
        method,
        headers: {
          "Content-Type": String(req.headers["content-type"] ?? "application/json"),
          ...(auth ? { Authorization: auth } : {}),
        },
        body: raw.length ? new Uint8Array(raw) : undefined,
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(text);
    } catch (err) {
      sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : "Ingest unreachable" });
    }
    return;
  }

  // Runtime browser SDK configuration (injected before main bundle boots).
  if (pathname === "/config.js") {
    const cfg = {
      ingestUrl: process.env.OWLPANE_BROWSER_DIRECT_INGEST === "1" ? ingestUrl : "/otlp",
      projectKey: browserKey,
      serviceName: browserServiceName,
      environment,
      release,
    };
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`window.__OWLPANE_CONFIG__ = ${JSON.stringify(cfg)};`);
    return;
  }

  if (pathname === "/healthz") {
    const stats = db.stats();
    sendJson(res, 200, { ok: true, service: serviceName, db: "sqlite", ...stats });
    return;
  }

  if (pathname.startsWith("/api/")) {
    const sessionId = extractSessionId(req);
    await tracer.startActiveSpan(
      `${method} ${pathname}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          "http.request.method": method,
          "http.route": pathname.replace(/\/\d+$/, "/:id"),
          "session.id": sessionId,
        },
      },
      async (span) => {
        try {
          if (method === "GET" && pathname === "/api/products") {
            const items = db.listProducts(url.searchParams.get("q") ?? undefined);
            reqCounter.add(1, { route: "/api/products", status: 200 });
            span.setAttribute("http.response.status_code", 200);
            sendJson(res, 200, { products: items });
            return;
          }
          const prodMatch = pathname.match(/^\/api\/products\/([^/]+)$/);
          if (method === "GET" && prodMatch) {
            const product = db.getProduct(decodeURIComponent(prodMatch[1]!));
            if (!product) {
              span.setAttribute("http.response.status_code", 404);
              sendJson(res, 404, { error: "Product not found" });
              return;
            }
            reqCounter.add(1, { route: "/api/products/:id", status: 200 });
            span.setAttribute("http.response.status_code", 200);
            sendJson(res, 200, { product });
            return;
          }
          if (method === "GET" && pathname === "/api/cart") {
            const items = db.getCart(sessionId);
            span.setAttribute("http.response.status_code", 200);
            sendJson(res, 200, { items });
            return;
          }
          if (method === "POST" && pathname === "/api/cart") {
            const raw = await readBody(req);
            const body = JSON.parse(raw.toString("utf8") || "{}") as { productId?: number; quantity?: number };
            if (!body.productId) {
              span.setAttribute("http.response.status_code", 400);
              sendJson(res, 400, { error: "productId required" });
              return;
            }
            const items = db.addToCart(sessionId, Number(body.productId), Number(body.quantity ?? 1));
            logger.emit({
              severityNumber: SeverityNumber.INFO,
              severityText: "INFO",
              body: `Added product ${body.productId} to SQLite cart`,
              attributes: { "session.id": sessionId, "product.id": Number(body.productId) },
            });
            reqCounter.add(1, { route: "/api/cart", status: 201 });
            span.setAttribute("http.response.status_code", 201);
            sendJson(res, 201, { items });
            return;
          }
          const delCart = pathname.match(/^\/api\/cart\/(\d+)$/);
          if (method === "DELETE" && delCart) {
            const items = db.removeFromCart(sessionId, Number(delCart[1]));
            span.setAttribute("http.response.status_code", 200);
            sendJson(res, 200, { items });
            return;
          }
          if (method === "POST" && pathname === "/api/checkout") {
            const raw = await readBody(req);
            const body = JSON.parse(raw.toString("utf8") || "{}") as { email?: string; simulateError?: boolean; slowMs?: number };
            if (body.slowMs && body.slowMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(2000, Number(body.slowMs))));
            }
            if (body.simulateError || url.searchParams.get("fail") === "1") {
              const err = new Error("Payment authorization declined by upstream processor (503)");
              span.recordException(err);
              span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
              span.setAttribute("http.response.status_code", 503);
              logger.emit({
                severityNumber: SeverityNumber.ERROR,
                severityText: "ERROR",
                body: err.message,
                attributes: { "session.id": sessionId, "http.route": "/api/checkout" },
              });
              reqCounter.add(1, { route: "/api/checkout", status: 503 });
              sendJson(res, 503, { error: err.message });
              return;
            }
            const order = db.createOrder(sessionId, (body.email ?? "demo@owlshop.test").trim());
            orderRevenue.add(order.total_cents, { currency: "USD" });
            reqCounter.add(1, { route: "/api/checkout", status: 201 });
            span.setAttribute("http.response.status_code", 201);
            logger.emit({
              severityNumber: SeverityNumber.INFO,
              severityText: "INFO",
              body: `SQLite order #${order.id} confirmed ($${(order.total_cents / 100).toFixed(2)})`,
              attributes: { "session.id": sessionId, "order.id": order.id, "order.total_cents": order.total_cents },
            });
            sendJson(res, 201, { order });
            return;
          }
          if (method === "GET" && pathname === "/api/orders") {
            const orders = db.listOrders(25);
            span.setAttribute("http.response.status_code", 200);
            sendJson(res, 200, { orders });
            return;
          }
          span.setAttribute("http.response.status_code", 404);
          sendJson(res, 404, { error: "Not found" });
        } catch (err) {
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
          span.setAttribute("http.response.status_code", 500);
          sendJson(res, 500, { error: err instanceof Error ? err.message : "Internal error" });
        } finally {
          span.end();
        }
      },
    );
    return;
  }

  // Static frontend assets + SPA fallback for all funnel routes (/, /products/:id, /cart, /checkout, /order/confirmed).
  const candidate = pathname === "/" ? path.join(webDistDir, "index.html") : path.join(webDistDir, pathname.replace(/^\/+/, ""));
  const resolved = path.resolve(candidate);
  const filePath = resolved.startsWith(webDistDir) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()
    ? resolved
    : path.join(webDistDir, "index.html");

  if (!fs.existsSync(filePath)) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Frontend bundle missing. Run `npm run build:web` inside apps/web-sqlite.");
    return;
  }
  res.writeHead(200, { "Content-Type": contentTypeFor(filePath) });
  fs.createReadStream(filePath).pipe(res);
});

const port = Number(process.env.WEB_SQLITE_PORT ?? 4410);
const host = process.env.WEB_SQLITE_HOST ?? "127.0.0.1";
server.listen(port, host, () => {
  console.log(`OwlShop SQLite web app listening on http://${host}:${port} (db: ${db.filePath}, ingest: ${ingestUrl})`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    server.close();
    await shutdown();
    process.exit(0);
  });
}
