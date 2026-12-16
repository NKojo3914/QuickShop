/**
 * QuickShop security regression tests (see SECURITY_AUDIT.md).
 *
 * Each test asserts the SECURE behaviour, so a failing test = an open finding.
 *
 * Run (from artifacts/api-server):
 *   ../../scripts/node_modules/.bin/tsx --test security-tests/security.test.mts
 *
 * Part A runs fully in-process (no DB, no network) against the storage router.
 * Part B probes a running API over HTTP and is skipped unless SEC_BASE_URL is set:
 *   SEC_BASE_URL=http://localhost:3000 SEC_STORE_SLUG=<slug> SEC_STORE_ID=<id> ...
 * Part B is read-only by default. Checks that would trigger side effects on the
 * target (e.g. re-registering a Telegram webhook) only run when
 * SEC_ALLOW_SIDE_EFFECTS=1 — never set that against production.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

import cookieParser from "cookie-parser";

const here = path.dirname(fileURLToPath(import.meta.url));

// In-process tests never touch a real database: the pg Pool only connects on
// first query, and every assertion below is answered before any query runs.
process.env.JWT_SECRET ||= "security-test-only-secret";
process.env.DATABASE_URL ||= "postgres://invalid:invalid@127.0.0.1:1/none";
delete process.env.R2_ACCOUNT_ID; // force the local-storage code paths

async function serve(router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api", router);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, close: () => server.close() };
}

// Load both storage router variants up front, one after the other, so the
// NODE_ENV switch for the production copy can't leak into the dev copy.
const { default: storageRouter } = await import("../src/routes/storage.ts");
const prevEnv = process.env.NODE_ENV;
process.env.NODE_ENV = "production";
const { default: prodStorageRouter } = await import("../src/routes/storage.ts?prod=1");
process.env.NODE_ENV = prevEnv;

// ─── Part A: storage path traversal (SEC-03 / SEC-04) + upload auth (SEC-09) ─
describe("storage routes (in-process)", async () => {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use("/api", storageRouter);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  after(() => server.close());

  test("SEC-03: GET /storage/objects/uploads/<..> cannot read files outside the uploads dir", async () => {
    // From either src/ or dist/ layouts, one of these resolves to a real package.json.
    for (const p of ["..%2Fpackage.json", "..%2F..%2Fpackage.json", "..%2F..%2F..%2Fpackage.json"]) {
      const res = await fetch(`${base}/api/storage/objects/uploads/${p}`);
      const body = await res.text();
      assert.ok(
        !(res.status === 200 && body.includes('"name"')),
        `traversal read succeeded via ${p}`,
      );
    }
  });

  test("SEC-04: PUT /storage/uploads/<..> cannot write outside the uploads dir", async () => {
    const probeName = `SEC_AUDIT_probe_${Date.now()}.txt`;
    // storage.ts resolves uploads to <routes>/../../../local-uploads → <artifacts>/local-uploads
    const escaped = path.resolve(here, "..", "..", probeName);
    try {
      await fetch(`${base}/api/storage/uploads/..%2F${probeName}`, { method: "PUT", body: "probe" });
      assert.equal(fs.existsSync(escaped), false, "traversal write created a file outside local-uploads");
    } finally {
      fs.rmSync(escaped, { force: true });
    }
  });

  test("SEC-09: upload URL issuance requires a seller session", async () => {
    const res = await fetch(`${base}/api/storage/uploads/request-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x.png", size: 10, contentType: "image/png" }),
    });
    assert.equal(res.status, 401);
  });

  test("SEC-09: only images up to 10 MB can be requested", async () => {
    const { signToken } = await import("../src/lib/jwt.ts");
    const cookie = `auth_token=${signToken({ sellerId: 1, email: "t@example.com" })}`;
    const ask = (body: object) => fetch(`${base}/api/storage/uploads/request-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify(body),
    });
    assert.equal((await ask({ name: "x.html", size: 10, contentType: "text/html" })).status, 400);
    assert.equal((await ask({ name: "x.png", size: 50 * 1024 * 1024, contentType: "image/png" })).status, 400);
    assert.equal((await ask({ name: "x.png", size: 10, contentType: "image/png" })).status, 200);
  });
});

// ─── Part A2: local storage routes are not registered in production ──────────
describe("storage routes in production mode (in-process)", async () => {
  const { base, close } = await serve(prodStorageRouter);
  after(close);

  test("SEC-04: PUT /storage/uploads/:id does not exist in production", async () => {
    const res = await fetch(`${base}/api/storage/uploads/00000000-0000-4000-8000-000000000000`, { method: "PUT", body: "x" });
    assert.equal(res.status, 404);
  });

  test("SEC-03: GET /storage/objects/uploads/* never reads local files in production", async () => {
    const res = await fetch(`${base}/api/storage/objects/uploads/..%2F..%2Fpackage.json`);
    assert.equal(res.status, 404);
  });
});

// ─── Part A3: order list requires the owner's session (SEC-02) ───────────────
describe("orders routes (in-process)", async () => {
  const { default: ordersRouter } = await import("../src/routes/orders.ts");
  const { base, close } = await serve(ordersRouter);
  after(close);

  test("SEC-02: GET /stores/:id/orders without a session is rejected before any DB access", async () => {
    const res = await fetch(`${base}/api/stores/1/orders`);
    assert.equal(res.status, 401);
  });
});

describe("telegram routes (in-process)", async () => {
  const { default: telegramRouter } = await import("../src/routes/telegram.ts");
  const { telegramWebhookSecret, registerCodesMatch, generateRegisterCode } = await import(
    "../src/lib/telegramSecurity.ts"
  );
  const { base, close } = await serve(telegramRouter);
  after(close);

  const post = (url: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}", // empty update: nothing is processed even when accepted
    });

  test("SEC-08: webhook without the secret header is rejected", async () => {
    assert.equal((await post("/api/telegram/webhook/1")).status, 401);
  });

  test("SEC-08: webhook with a wrong secret, or another store's secret, is rejected", async () => {
    assert.equal((await post("/api/telegram/webhook/1", { "X-Telegram-Bot-Api-Secret-Token": "guess" })).status, 401);
    const otherStore = telegramWebhookSecret(2);
    assert.equal((await post("/api/telegram/webhook/1", { "X-Telegram-Bot-Api-Secret-Token": otherStore })).status, 401);
  });

  test("SEC-08: webhook with the store's secret is accepted", async () => {
    const res = await post("/api/telegram/webhook/1", { "X-Telegram-Bot-Api-Secret-Token": telegramWebhookSecret(1) });
    assert.equal(res.status, 200);
  });

  test("SEC-12: Telegram setup requires a seller session", async () => {
    assert.equal((await post("/api/stores/any-store/telegram/setup")).status, 401);
  });

  test("SEC-06: registration codes can only be issued to a seller session", async () => {
    assert.equal((await post("/api/stores/any-store/telegram/register-code")).status, 401);
  });

  test("SEC-06: registration codes are random, single-format and compared exactly", () => {
    const a = generateRegisterCode();
    assert.match(a, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.notEqual(a, generateRegisterCode());
    assert.ok(registerCodesMatch(a, ` ${a.toLowerCase()} `));
    assert.equal(registerCodesMatch(a, a.slice(0, 7)), false);
    assert.equal(registerCodesMatch(null, a), false);
    assert.equal(registerCodesMatch(a, ""), false);
  });
});

describe("auth and store routes (in-process)", async () => {
  const { default: authRouter } = await import("../src/routes/auth.ts");
  const { default: storesRouter } = await import("../src/routes/stores.ts");
  const { FailureLimiter, passwordProblem } = await import("../src/lib/rateLimit.ts");
  const auth = await serve(authRouter);
  const stores = await serve(storesRouter);
  after(() => { auth.close(); stores.close(); });

  test("SEC-10: the API rejects weak passwords even if the frontend is skipped", async () => {
    for (const password of ["a", "1234567", "password123", "aaaaaaaaaa"]) {
      const res = await fetch(`${auth.base}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "x@example.test", password }),
      });
      assert.equal(res.status, 400, `accepted weak password ${JSON.stringify(password)}`);
    }
    assert.equal(passwordProblem("correct-horse-battery"), null);
  });

  test("SEC-10: failure limiter blocks after the limit and resets on success", () => {
    const l = new FailureLimiter(3, 60_000);
    for (let i = 0; i < 3; i++) { assert.equal(l.retryAfter("k"), 0); l.fail("k"); }
    assert.ok(l.retryAfter("k") > 0);
    assert.equal(l.retryAfter("other"), 0);
    l.reset("k");
    assert.equal(l.retryAfter("k"), 0);
  });

  test("SEC-23: store summary requires a seller session", async () => {
    assert.equal((await fetch(`${stores.base}/api/stores/1/summary`)).status, 401);
  });
});

// ─── Part B: HTTP checks against a running API ───────────────────────────────
const BASE = process.env.SEC_BASE_URL?.replace(/\/+$/, "");
const SLUG = process.env.SEC_STORE_SLUG;
const STORE_ID = process.env.SEC_STORE_ID;
const SIDE_EFFECTS = process.env.SEC_ALLOW_SIDE_EFFECTS === "1";

describe("HTTP API", { skip: !BASE || !SLUG || !STORE_ID ? "set SEC_BASE_URL, SEC_STORE_SLUG, SEC_STORE_ID" : false }, () => {
  test("SEC-01: public store endpoint does not expose secrets", async () => {
    const res = await fetch(`${BASE}/api/stores/${SLUG}`);
    assert.equal(res.status, 200);
    const store = (await res.json()) as Record<string, unknown>;
    for (const k of ["telegramBotToken", "sellerTelegramChatId", "paystackRecipientCode", "paystackAccountNumber", "vendorDebt"]) {
      assert.ok(!store[k], `public store response contains ${k}`);
    }
  });

  test("SEC-02: order list requires authentication", async () => {
    const res = await fetch(`${BASE}/api/stores/${STORE_ID}/orders`);
    assert.ok([401, 403].includes(res.status), `unauthenticated order list returned ${res.status}`);
  });

  test("SEC-09: upload URL issuance requires authentication", async () => {
    const res = await fetch(`${BASE}/api/storage/uploads/request-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x.png", size: 10, contentType: "image/png" }),
    });
    assert.ok([401, 403].includes(res.status), `unauthenticated upload URL returned ${res.status}`);
  });

  test("SEC-08: Telegram webhook rejects requests without the secret token", async () => {
    // Empty update: harmless even if accepted (no message → nothing processed).
    const res = await fetch(`${BASE}/api/telegram/webhook/${STORE_ID}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.ok([401, 403].includes(res.status), `unsigned webhook returned ${res.status}`);
  });

  test("SEC-12: Telegram setup requires authentication", { skip: !SIDE_EFFECTS && "side effects disabled" }, async () => {
    const res = await fetch(`${BASE}/api/stores/${SLUG}/telegram/setup`, { method: "POST" });
    assert.ok([401, 403].includes(res.status), `unauthenticated telegram setup returned ${res.status}`);
  });

  test("SEC-13: public product list does not expose floor prices", async () => {
    const res = await fetch(`${BASE}/api/stores/${STORE_ID}/products`);
    assert.equal(res.status, 200);
    const products = (await res.json()) as { floorPrice?: string | null }[];
    assert.ok(products.every((p) => p.floorPrice == null), "a public product response includes floorPrice");
  });

  test("SEC-23: store summary requires authentication", async () => {
    assert.equal((await fetch(`${BASE}/api/stores/${STORE_ID}/summary`)).status, 401);
  });

  test("SEC-14: unknown routes / errors do not leak internals", async () => {
    const res = await fetch(`${BASE}/api/products/not-a-number`);
    const text = await res.text();
    assert.ok(!/select |insert |postgres|at .*\.m?js:\d+/i.test(text), "response leaks SQL or stack details");
  });
});
