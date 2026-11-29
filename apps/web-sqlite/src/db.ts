import fs from "node:fs";
import path from "node:path";
import initSqlJs, { type Database, type SqlValue } from "sql.js";
import { trace, SpanKind, SpanStatusCode } from "@owlpane/node";

export type ProductRow = {
  id: number;
  slug: string;
  name: string;
  category: string;
  price_cents: number;
  stock: number;
  description: string;
};

export type CartItemRow = {
  id: number;
  session_id: string;
  product_id: number;
  quantity: number;
  name: string;
  price_cents: number;
};

export type OrderRow = {
  id: number;
  session_id: string;
  customer_email: string;
  total_cents: number;
  status: string;
  items_json: string;
  created_at: string;
};

const tracer = trace.getTracer("owlshop-sqlite");

const SEED_PRODUCTS: Array<Omit<ProductRow, "id">> = [
  { slug: "ebpf-sensor-pro", name: "eBPF Telemetry Probe Kit", category: "Hardware", price_cents: 14900, stock: 24, description: "Kernel-level network and process visibility appliance for edge clusters." },
  { slug: "otel-gateway-mini", name: "OTLP Edge Gateway", category: "Hardware", price_cents: 29900, stock: 12, description: "Compact OpenTelemetry collector with local ring buffer and mTLS export." },
  { slug: "sre-oncall-hoodie", name: "Owlpane Night-Watch Hoodie", category: "Apparel", price_cents: 6800, stock: 50, description: "Heavyweight organic cotton hoodie built for calm 3 AM incident response." },
  { slug: "trace-mug-ceramic", name: "Distributed Trace Mug", category: "Desk", price_cents: 2200, stock: 85, description: "Matte ceramic mug printed with a clean W3C traceparent waterfall." },
  { slug: "k8s-policy-handbook", name: "Zero-Trust NetworkPolicy Field Guide", category: "Books", price_cents: 3900, stock: 40, description: "Practical patterns for Kubernetes NetworkPolicy, Cilium L7, and Hubble flows." },
  { slug: "mechanical-keycaps", name: "Observability Keycap Set", category: "Desk", price_cents: 8400, stock: 18, description: "PBT double-shot keycaps featuring P95, SLO, and trace-waterfall legends." },
];

export class OwlShopDb {
  private constructor(
    private readonly db: Database,
    public readonly filePath: string,
  ) {}

  static async open(filePath: string): Promise<OwlShopDb> {
    const SQL = await initSqlJs();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath) : undefined;
    const db = new SQL.Database(existing);
    const inst = new OwlShopDb(db, filePath);
    inst.initSchema();
    return inst;
  }

  private persist() {
    const bytes = this.db.export();
    fs.writeFileSync(this.filePath, Buffer.from(bytes));
  }

  private initSchema() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        price_cents INTEGER NOT NULL,
        stock INTEGER NOT NULL,
        description TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cart_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        product_id INTEGER NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        customer_email TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        status TEXT NOT NULL,
        items_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    const countRes = this.db.exec("SELECT COUNT(*) FROM products");
    const count = Number(countRes[0]?.values?.[0]?.[0] ?? 0);
    if (count === 0) {
      const stmt = this.db.prepare(
        "INSERT INTO products (slug, name, category, price_cents, stock, description) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const p of SEED_PRODUCTS) {
        stmt.run([p.slug, p.name, p.category, p.price_cents, p.stock, p.description]);
      }
      stmt.free();
      this.persist();
    }
  }

  private tracedQuery<T>(op: string, table: string, sql: string, fn: () => T): T {
    return tracer.startActiveSpan(
      `sqlite ${op} ${table}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "db.system": "sqlite",
          "db.name": path.basename(this.filePath),
          "db.operation.name": op,
          "db.sql.table": table,
          "db.statement": sql,
        },
      },
      (span) => {
        try {
          return fn();
        } catch (err) {
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  private queryAll<T extends Record<string, unknown>>(sql: string, params: SqlValue[] = []): T[] {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const out: T[] = [];
    while (stmt.step()) {
      out.push(stmt.getAsObject() as T);
    }
    stmt.free();
    return out;
  }

  listProducts(query?: string): ProductRow[] {
    const q = (query ?? "").trim().toLowerCase();
    const sql = q
      ? "SELECT id, slug, name, category, price_cents, stock, description FROM products WHERE lower(name) LIKE ? OR lower(category) LIKE ? ORDER BY id ASC"
      : "SELECT id, slug, name, category, price_cents, stock, description FROM products ORDER BY id ASC";
    return this.tracedQuery("SELECT", "products", sql, () =>
      q ? this.queryAll<ProductRow>(sql, [`%${q}%`, `%${q}%`]) : this.queryAll<ProductRow>(sql),
    );
  }

  getProduct(idOrSlug: string): ProductRow | null {
    const isNum = /^\d+$/.test(idOrSlug);
    const sql = isNum
      ? "SELECT id, slug, name, category, price_cents, stock, description FROM products WHERE id = ?"
      : "SELECT id, slug, name, category, price_cents, stock, description FROM products WHERE slug = ?";
    return this.tracedQuery("SELECT", "products", sql, () => {
      const rows = this.queryAll<ProductRow>(sql, [isNum ? Number(idOrSlug) : idOrSlug]);
      return rows[0] ?? null;
    });
  }

  getCart(sessionId: string): CartItemRow[] {
    const sql = `SELECT c.id, c.session_id, c.product_id, c.quantity, p.name, p.price_cents
                 FROM cart_items c JOIN products p ON p.id = c.product_id
                 WHERE c.session_id = ? ORDER BY c.id ASC`;
    return this.tracedQuery("SELECT", "cart_items", sql, () => this.queryAll<CartItemRow>(sql, [sessionId]));
  }

  addToCart(sessionId: string, productId: number, quantity = 1): CartItemRow[] {
    const sql = "INSERT INTO cart_items (session_id, product_id, quantity) VALUES (?, ?, ?)";
    this.tracedQuery("INSERT", "cart_items", sql, () => {
      this.db.run(sql, [sessionId, productId, Math.max(1, Math.min(20, quantity))]);
      this.persist();
    });
    return this.getCart(sessionId);
  }

  removeFromCart(sessionId: string, itemId: number): CartItemRow[] {
    const sql = "DELETE FROM cart_items WHERE id = ? AND session_id = ?";
    this.tracedQuery("DELETE", "cart_items", sql, () => {
      this.db.run(sql, [itemId, sessionId]);
      this.persist();
    });
    return this.getCart(sessionId);
  }

  createOrder(sessionId: string, customerEmail: string): OrderRow {
    const items = this.getCart(sessionId);
    if (!items.length) throw new Error("Cart is empty");
    const totalCents = items.reduce((s, i) => s + i.price_cents * i.quantity, 0);
    const itemsJson = JSON.stringify(items.map((i) => ({ productId: i.product_id, name: i.name, qty: i.quantity, priceCents: i.price_cents })));
    const insertSql = "INSERT INTO orders (session_id, customer_email, total_cents, status, items_json) VALUES (?, ?, ?, 'confirmed', ?)";
    const orderId = this.tracedQuery("INSERT", "orders", insertSql, () => {
      this.db.run(insertSql, [sessionId, customerEmail, totalCents, itemsJson]);
      const idRes = this.db.exec("SELECT last_insert_rowid()");
      const id = Number(idRes[0]?.values?.[0]?.[0] ?? 0);
      this.db.run("DELETE FROM cart_items WHERE session_id = ?", [sessionId]);
      this.persist();
      return id;
    });
    const rows = this.tracedQuery("SELECT", "orders", "SELECT * FROM orders WHERE id = ?", () =>
      this.queryAll<OrderRow>("SELECT * FROM orders WHERE id = ?", [orderId]),
    );
    return rows[0]!;
  }

  listOrders(limit = 20): OrderRow[] {
    const sql = "SELECT id, session_id, customer_email, total_cents, status, items_json, created_at FROM orders ORDER BY id DESC LIMIT ?";
    return this.tracedQuery("SELECT", "orders", sql, () => this.queryAll<OrderRow>(sql, [limit]));
  }

  stats(): { products: number; orders: number } {
    return this.tracedQuery("SELECT", "products", "SELECT COUNT(*) FROM products", () => {
      const p = Number(this.db.exec("SELECT COUNT(*) FROM products")[0]?.values?.[0]?.[0] ?? 0);
      const o = Number(this.db.exec("SELECT COUNT(*) FROM orders")[0]?.values?.[0]?.[0] ?? 0);
      return { products: p, orders: o };
    });
  }
}
