import { init, type OwlpaneBrowser } from "@owlpane/browser";

declare global {
  interface Window {
    __OWLPANE_CONFIG__?: {
      ingestUrl: string;
      projectKey: string;
      serviceName: string;
      environment: string;
      release: string;
    };
  }
}

type Product = { id: number; slug: string; name: string; category: string; price_cents: number; stock: number; description: string };
type CartItem = { id: number; product_id: number; quantity: number; name: string; price_cents: number };
type Order = { id: number; customer_email: string; total_cents: number; status: string; created_at: string };

const cfg = window.__OWLPANE_CONFIG__ ?? {
  ingestUrl: "/otlp",
  projectKey: "",
  serviceName: "owlpane-web-sqlite-browser",
  environment: "development",
  release: "0.2.1",
};

const resolvedEndpoint = cfg.ingestUrl.startsWith("/") ? `${window.location.origin}${cfg.ingestUrl}` : cfg.ingestUrl;

const rum: OwlpaneBrowser = init({
  endpoint: resolvedEndpoint,
  projectKey: cfg.projectKey,
  serviceName: cfg.serviceName,
  environment: cfg.environment,
  release: cfg.release,
  recordDomReplay: Boolean(cfg.projectKey),
  replay: { maskAllText: false, maskTextSelector: ".pii-mask" },
  propagateTraceTo: [window.location.origin],
  propagateBaggageTo: [window.location.origin],
});

rum.setFeatureFlag("checkout-v2", "enabled");
rum.setExperiment("pricing-banner-2026", "variant-a");

const badge = document.getElementById("rum-badge");
if (badge) {
  badge.textContent = cfg.projectKey ? `RUM + Replay · sid ${rum.sessionId.slice(0, 8)}` : "RUM idle (set OWLPANE_INGEST_KEY_BROWSER)";
}

function fmtUsd(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

async function api<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      "X-Session-Id": rum.sessionId || "local-session",
      ...(opts?.headers ?? {}),
    },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as T;
}

async function refreshCartBadge() {
  try {
    const { items } = await api<{ items: CartItem[] }>("/api/cart");
    const total = items.reduce((s, i) => s + i.quantity, 0);
    const el = document.getElementById("cart-count");
    if (el) el.textContent = String(total);
    return items;
  } catch {
    return [];
  }
}

const app = document.getElementById("app")!;

async function renderHome(searchQuery = "") {
  const { products } = await api<{ products: Product[] }>(`/api/products${searchQuery ? `?q=${encodeURIComponent(searchQuery)}` : ""}`);
  rum.track("storefront_viewed", { product_count: products.length, has_search: Boolean(searchQuery) });
  app.innerHTML = `
    <div class="row" style="justify-content:space-between;margin-bottom:16px">
      <div>
        <h1 style="margin:0">Observability Storefront</h1>
        <p class="muted" style="margin:4px 0 0">Backed by live SQLite + @owlpane/node + @owlpane/browser (RUM, Sessions, Session Replay & Product Analytics).</p>
      </div>
      <form id="search-form" class="row">
        <input id="search-input" class="input" type="search" placeholder="Search SQLite catalog…" value="${searchQuery.replace(/"/g, "&quot;")}" />
        <button class="btn" type="submit">Search</button>
      </form>
    </div>
    <div class="grid">
      ${products
        .map(
          (p) => `
        <article class="card">
          <div class="row" style="justify-content:space-between">
            <span class="badge">${p.category}</span>
            <strong>${fmtUsd(p.price_cents)}</strong>
          </div>
          <h3 style="margin:4px 0"><a href="/products/${p.id}" data-link>${p.name}</a></h3>
          <p class="muted" style="margin:0;flex:1">${p.description}</p>
          <div class="row" style="margin-top:8px">
            <a class="btn btn-secondary" href="/products/${p.id}" data-link>Inspect</a>
            <button class="btn" data-add="${p.id}" data-name="${p.name}" data-price="${p.price_cents}">Add to cart</button>
          </div>
        </article>`,
        )
        .join("")}
    </div>
  `;
  document.getElementById("search-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = (document.getElementById("search-input") as HTMLInputElement).value.trim();
    rum.track("search_performed", { query_length: q.length });
    void renderHome(q);
  });
  app.querySelectorAll<HTMLButtonElement>("[data-add]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const productId = Number(btn.dataset.add);
      await api("/api/cart", { method: "POST", body: JSON.stringify({ productId, quantity: 1 }) });
      rum.track("add_to_cart", { product_id: productId, price_cents: Number(btn.dataset.price) });
      await refreshCartBadge();
      btn.textContent = "Added!";
    });
  });
}

async function renderProduct(id: string) {
  const { product } = await api<{ product: Product }>(`/api/products/${encodeURIComponent(id)}`);
  rum.track("product_viewed", { product_id: product.id, category: product.category, price_cents: product.price_cents });
  app.innerHTML = `
    <p><a href="/" data-link>← Back to storefront</a></p>
    <div class="card">
      <span class="badge">${product.category}</span>
      <h1 style="margin:4px 0">${product.name}</h1>
      <p class="muted">${product.description}</p>
      <p><strong>${fmtUsd(product.price_cents)}</strong> · ${product.stock} in SQLite inventory</p>
      <div class="row">
        <button id="buy-btn" class="btn">Add to cart &amp; view cart</button>
      </div>
    </div>
  `;
  document.getElementById("buy-btn")?.addEventListener("click", async () => {
    await api("/api/cart", { method: "POST", body: JSON.stringify({ productId: product.id, quantity: 1 }) });
    rum.track("add_to_cart", { product_id: product.id, price_cents: product.price_cents });
    await refreshCartBadge();
    window.location.href = "/cart";
  });
}

async function renderCart() {
  const items = await refreshCartBadge();
  const total = items.reduce((s, i) => s + i.price_cents * i.quantity, 0);
  rum.track("cart_viewed", { item_count: items.length, total_cents: total });
  app.innerHTML = `
    <h1>Your Cart</h1>
    ${
      items.length === 0
        ? `<div class="card"><p class="muted">Cart is empty.</p><div><a class="btn" href="/" data-link>Browse products</a></div></div>`
        : `<div class="card">
            ${items
              .map(
                (i) => `<div class="row" style="justify-content:space-between;border-bottom:1px solid var(--border);padding:8px 0">
                  <span>${i.name} × ${i.quantity}</span>
                  <div class="row">
                    <strong>${fmtUsd(i.price_cents * i.quantity)}</strong>
                    <button class="btn btn-secondary" data-remove="${i.id}">Remove</button>
                  </div>
                </div>`,
              )
              .join("")}
            <div class="row" style="justify-content:space-between;margin-top:12px">
              <strong>Total: ${fmtUsd(total)}</strong>
              <a class="btn" href="/checkout">Proceed to Checkout →</a>
            </div>
          </div>`
    }
  `;
  app.querySelectorAll<HTMLButtonElement>("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/cart/${btn.dataset.remove}`, { method: "DELETE" });
      await renderCart();
    });
  });
}

async function renderCheckout() {
  const items = await refreshCartBadge();
  const total = items.reduce((s, i) => s + i.price_cents * i.quantity, 0);
  rum.track("checkout_started", { item_count: items.length, total_cents: total });
  app.innerHTML = `
    <h1>Checkout</h1>
    <div class="card">
      <p class="muted">Items: ${items.length} · Total: <strong>${fmtUsd(total)}</strong></p>
      <form id="checkout-form" class="row" style="flex-direction:column;align-items:stretch">
        <label>Customer email (masked in Session Replay)
          <input id="email-input" class="input pii-mask" type="email" required value="buyer@owlshop.test" style="width:100%;margin-top:4px" />
        </label>
        <div class="row" style="margin-top:8px">
          <button class="btn" type="submit">Complete SQLite Order</button>
          <button id="btn-slow-order" class="btn btn-secondary" type="button">Slow Checkout (600ms)</button>
          <button id="btn-fail-order" class="btn btn-danger" type="button">Simulate Payment 503</button>
        </div>
        <p id="checkout-msg" class="muted" style="margin:6px 0 0"></p>
      </form>
    </div>
  `;
  const submitOrder = async (opts: { simulateError?: boolean; slowMs?: number } = {}) => {
    const email = (document.getElementById("email-input") as HTMLInputElement).value;
    const msg = document.getElementById("checkout-msg")!;
    try {
      const { order } = await api<{ order: Order }>("/api/checkout", {
        method: "POST",
        body: JSON.stringify({ email, ...opts }),
      });
      rum.track("order_completed", { order_id: order.id, total_cents: order.total_cents });
      await rum.flush();
      window.location.href = `/order/confirmed?id=${order.id}`;
    } catch (err) {
      rum.captureException(err);
      msg.textContent = err instanceof Error ? err.message : "Checkout failed";
    }
  };
  document.getElementById("checkout-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitOrder();
  });
  document.getElementById("btn-slow-order")?.addEventListener("click", () => void submitOrder({ slowMs: 600 }));
  document.getElementById("btn-fail-order")?.addEventListener("click", () => void submitOrder({ simulateError: true }));
}

async function renderOrderConfirmed() {
  const id = new URLSearchParams(window.location.search).get("id") ?? "";
  const { orders } = await api<{ orders: Order[] }>("/api/orders");
  rum.track("order_confirmation_viewed", { order_id: id || "latest" });
  app.innerHTML = `
    <div class="card">
      <h1 style="margin:0;color:var(--ok)">Order Confirmed ${id ? `#${id}` : ""}</h1>
      <p class="muted">Persisted in SQLite and traced end-to-end from browser RUM to SQLite DB spans.</p>
      <div><a class="btn" href="/">Back to Storefront</a></div>
    </div>
    <h2 style="margin-top:24px">Recent SQLite Orders</h2>
    <div class="card">
      ${orders
        .slice(0, 8)
        .map((o) => `<div class="row" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border)">
          <span>Order #${o.id} · <span class="pii-mask">${o.customer_email}</span></span>
          <strong>${fmtUsd(o.total_cents)} · ${o.status}</strong>
        </div>`)
        .join("")}
    </div>
  `;
}

document.getElementById("btn-js-err")?.addEventListener("click", () => {
  const err = new TypeError("Simulated storefront UI exception: Cannot read properties of undefined (reading 'promoCode')");
  rum.captureException(err);
  void rum.flush();
});

async function boot() {
  await refreshCartBadge();
  const path = window.location.pathname;
  const prod = path.match(/^\/products\/([^/]+)$/);
  if (prod) await renderProduct(prod[1]!);
  else if (path === "/cart") await renderCart();
  else if (path === "/checkout") await renderCheckout();
  else if (path === "/order/confirmed") await renderOrderConfirmed();
  else await renderHome();
}

void boot();
