import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createDisputeEvidence,
  DatamollApiError,
  DatamollDisputeForwardResult,
  DatamollProviderClient,
  getDatamollDisputeIdFromTransaction,
  getDatamollDisputeLineOutcomes,
  getDatamollRequestId,
  getDatamollRetryAfterMs,
  isDatamollApiError,
  isFinalDatamollDispute,
  isRetryableDatamollError,
} from "../src/index.js";
import * as disputeLines from "../src/internal/dispute-lines.js";
import { sha256Hex } from "../src/internal/sha256.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json",
      ...init.headers,
    },
  });
}

function disputePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 55,
    channel_id: 7,
    partner_name: "Partner",
    order_id: 10,
    external_order_id: "partner-order-1",
    external_dispute_id: "ticket-555",
    product_id: 5,
    product_name: "Product",
    status: "pending",
    resolution: null,
    reason: "Invalid credentials",
    admin_reason: null,
    requested_count: 1,
    matched_count: 1,
    refund_amount: "0.00",
    created_at: "2026-05-22T00:00:00Z",
    resolved_at: null,
    reused_existing: false,
    items: [
      {
        id: 100,
        product_id: 5,
        status: "pending",
        resolution: null,
        partner_refund_amount: "0.00",
        submitted_preview: "login:***",
        created_at: "2026-05-22T00:00:00Z",
        resolved_at: null,
      },
    ],
    ...overrides,
  };
}

describe("DatamollProviderClient", () => {
  it("sends auth, request id, and idempotency headers", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });

      return new Response(JSON.stringify({ order_id: 1, items: ["login:password"] }), {
        status: 201,
        headers: { "x-request-id": "req_test" },
      });
    };

    const client = new DatamollProviderClient({
      apiKey: "key",
      apiSecret: "secret",
      baseUrl: "https://example.test/api/v1/provider/",
      fetch: fetchImpl,
      defaultLanguage: "en",
    });

    const result = await client.createOrder({
      product_id: 5,
      quantity: 1,
      external_order_id: "partner-order-1",
    });

    expect(result.requestId).toBe("req_test");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://example.test/api/v1/provider/orders");
    expect(calls[0]?.init.headers).toMatchObject({
      "X-Provider-Key": "key:secret",
      "Idempotency-Key": "partner-order-1",
      "Content-Type": "application/json",
    });
  });

  it("sends description=product and the order archive flags, and keeps the fields they bring", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const blocks = { faq: null, rules: "Check within 24 hours.", refund_policy: "Replaced if it does not log in." };
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (init?.method === "POST") {
        return jsonResponse({ order_id: 1, items: ["a", "b"], archive_url: "https://example.test/a.zip" }, { status: 201 });
      }
      const product = { product_id: 5, description: "Fresh accounts.", ...blocks };
      return jsonResponse(String(url).includes("/catalog") ? { items: [product] } : product);
    };
    const client = new DatamollProviderClient({
      apiKey: "key",
      apiSecret: "secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: fetchImpl,
    });

    const catalog = await client.listCatalog({ description: "product" });
    const product = await client.getProduct(5, { description: "product" });
    const order = await client.createOrder({
      product_id: 5,
      quantity: 2,
      external_order_id: "partner-order-1",
      archive: true,
      archive_fallback: true,
    });

    expect(new URL(calls[0]!.url).searchParams.get("description")).toBe("product");
    expect(new URL(calls[1]!.url).searchParams.get("description")).toBe("product");
    expect(catalog.data.items[0]).toMatchObject(blocks);
    expect(product.data).toMatchObject(blocks);
    expect(JSON.parse(String(calls[2]!.init.body))).toMatchObject({ archive: true, archive_fallback: true });
    expect(order.data.archive_url).toBe("https://example.test/a.zip");
  });

  it("rejects insecure non-local base URLs and preserves security headers", async () => {
    expect(
      () =>
        new DatamollProviderClient({
          providerKey: "key:secret",
          baseUrl: "http://evil.example/api/v1/provider",
          fetch: async () => jsonResponse({}),
        }),
    ).toThrow("baseUrl must use HTTPS");

    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "http://localhost:9000/api/v1/provider",
      allowInsecureHttp: true,
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return jsonResponse({});
      },
    });

    await client.getBalance({
      headers: {
        "X-Provider-Key": "attacker",
        "X-Request-ID": "attacker-request",
        "User-Agent": "attacker-agent",
      },
      requestId: "safe-request",
    });

    expect(calls[0]?.url).toBe("http://localhost:9000/api/v1/provider/balance");
    expect(calls[0]?.init.headers).toMatchObject({
      "X-Provider-Key": "key:secret",
      "X-Request-ID": "safe-request",
      "User-Agent": "datamoll-provider-sdk-node/0.3.1",
    });
  });

  it("rejects invalid constructor and request values before HTTP calls", async () => {
    expect(
      () =>
        new DatamollProviderClient({
          providerKey: " ",
          fetch: async () => jsonResponse({}),
        }),
    ).toThrow("providerKey must be a non-empty string");

    expect(
      () =>
        new DatamollProviderClient({
          providerKey: "key:secret",
          baseUrl: "https://example.test/api/v1/provider?token=bad",
          fetch: async () => jsonResponse({}),
        }),
    ).toThrow("baseUrl must not include query");

    let calls = 0;
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () => {
        calls += 1;
        return jsonResponse({});
      },
    });

    expect(() => client.createOrder({ product_id: "5" as never, quantity: 1 })).toThrow("product_id must be a positive integer");
    expect(() => client.createDispute({ reason: "" })).toThrow("reason must be a non-empty string");
    expect(() => client.getProduct(0)).toThrow("productId must be a positive integer");
    expect(() => client.getOrder(0)).toThrow("orderId must be a positive integer");
    expect(() => client.getDispute(0)).toThrow("disputeId must be a positive integer");
    expect(() => client.getOrderByExternalId(" ")).toThrow("externalOrderId must be a non-empty string");
    expect(() => client.getOrderByIdempotency(" ")).toThrow("idempotencyKey must be a non-empty string");
    await expect(client.getBalance({ requestId: " " })).rejects.toThrow("requestId must be a non-empty string");
    await expect(client.getBalance({ timeoutMs: 0 })).rejects.toThrow("timeoutMs must be a positive integer");
    await expect(client.listDisputes({ status: ["pending"] as never })).rejects.toThrow("Datamoll query parameter status");
    await expect(client.getBalance({ headers: { "X-Datamoll-Test": "bad\nvalue" } })).rejects.toThrow("Invalid HTTP header value");
    expect(calls).toBe(0);
  });

  it("throws typed errors with request id and retry hints", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "rate_limited", message: "Too many requests" } }), {
        status: 429,
        headers: { "x-request-id": "req_rate", "retry-after": "30" },
      });

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: fetchImpl,
    });

    const error = await client.getBalance().catch((caught: unknown) => caught);

    expect(isDatamollApiError(error)).toBe(true);
    expect(isRetryableDatamollError(error)).toBe(true);
    expect(getDatamollRequestId(error)).toBe("req_rate");
    expect(getDatamollRetryAfterMs(error)).toBe(30_000);
    expect(error).toMatchObject({
      status: 429,
      code: "rate_limited",
      requestId: "req_rate",
      retryable: true,
    });
  });

  it("requires external_order_id for safe order recovery", async () => {
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () => jsonResponse({}),
    });

    await expect(client.createOrderWithRecovery({ product_id: 5, quantity: 1 })).rejects.toThrow(
      "external_order_id is required",
    );
  });

  it("recovers an order by external id after an ambiguous network failure", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);

      if (calls.length === 1) {
        throw new TypeError("socket closed");
      }

      return jsonResponse(
        { order_id: 10, external_order_id: "partner order+1 ü", status: "fulfilled", items: ["login:password"] },
        { status: 200, headers: { "x-request-id": "req_recovered" } },
      );
    };

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: fetchImpl,
    });

    const order = await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner order+1 ü" },
      { sleep: async () => undefined },
    );

    expect(order.data).toMatchObject({ order_id: 10, status: "fulfilled" });
    expect(calls).toEqual([
      "POST https://example.test/api/v1/provider/orders",
      "GET https://example.test/api/v1/provider/orders/by-external-id/partner%20order%2B1%20%C3%BC",
    ]);
  });

  it("polls the same external order after HTTP 202 order_processing", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const sleeps: number[] = [];
    const responses = [
      jsonResponse(
        {
          error: {
            code: "order_processing",
            message: "Order was accepted and is still processing",
            details: {
              operation_id: 41,
              status: "accepted",
              external_order_id: "partner-order-202",
              retry: "same_idempotency_key",
            },
          },
        },
        { status: 202, headers: { "retry-after": "2", "x-request-id": "req_accepted" } },
      ),
      jsonResponse(
        {
          error: {
            code: "order_processing",
            message: "Order is processing",
            details: { operation_id: 41, status: "processing" },
          },
        },
        { status: 202, headers: { "retry-after": "1", "x-request-id": "req_processing" } },
      ),
      jsonResponse(
        {
          order_id: 41,
          external_order_id: "partner-order-202",
          status: "fulfilled",
          items: ["login:password"],
        },
        { status: 200, headers: { "x-request-id": "req_fulfilled" } },
      ),
    ];
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return responses.shift() ?? jsonResponse({});
      },
    });

    const order = await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner-order-202" },
      {
        processingIntervalMs: 0,
        processingMaxAttempts: 3,
        sleep: async (delayMs) => {
          sleeps.push(delayMs);
        },
      },
    );

    expect(order.status).toBe(200);
    expect(order.requestId).toBe("req_fulfilled");
    expect(order.data).toMatchObject({ order_id: 41, status: "fulfilled" });
    expect(calls.map((call) => call.init.method)).toEqual(["POST", "GET", "GET"]);
    expect(calls[1]?.url).toContain("/orders/by-external-id/partner-order-202");
    expect(calls[2]?.url).toBe(calls[1]?.url);
    expect(calls[0]?.init.headers).toMatchObject({
      "Idempotency-Key": "partner-order-202",
    });
    expect(sleeps).toEqual([2_000, 1_000]);
  });

  it("exposes HTTP 202 as typed processing from raw createOrder", async () => {
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () => jsonResponse(
        { error: { code: "order_processing", message: "Accepted" } },
        { status: 202, headers: { "retry-after": "3", "x-request-id": "req_202" } },
      ),
    });

    await expect(client.createOrder({
      product_id: 5,
      quantity: 1,
      external_order_id: "partner-order-raw-202",
    })).rejects.toMatchObject({
      status: 202,
      code: "order_processing",
      requestId: "req_202",
      retryAfter: "3",
      retryable: true,
    });
  });

  it("retries the original order payload when recovery lookup returns order_not_found", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });

      if (calls.length === 1) {
        throw new TypeError("timeout");
      }

      if (calls.length === 2) {
        return jsonResponse(
          { error: { code: "order_not_found", message: "Order not found" } },
          { status: 404, headers: { "x-request-id": "req_missing" } },
        );
      }

      return jsonResponse(
        { order_id: 11, external_order_id: "partner-order-2", status: "fulfilled", items: ["login:password"] },
        { status: 201, headers: { "x-request-id": "req_created" } },
      );
    };

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: fetchImpl,
    });

    const order = await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner-order-2" },
      { sleep: async () => undefined },
    );

    expect(order.requestId).toBe("req_created");
    expect(calls.map((call) => call.init.method)).toEqual(["POST", "GET", "POST"]);
    expect(calls[0]?.init.body).toBe(calls[2]?.init.body);
    expect(calls[2]?.init.headers).toMatchObject({ "Idempotency-Key": "partner-order-2" });
  });

  it("does not retry terminal business errors", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);

      return jsonResponse(
        { error: { code: "idempotency_mismatch", message: "Payload changed" } },
        { status: 422, headers: { "x-request-id": "req_bad" } },
      );
    };

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: fetchImpl,
    });

    await expect(
      client.createOrderWithRecovery(
        { product_id: 5, quantity: 1, external_order_id: "partner-order-3" },
        { sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ code: "idempotency_mismatch", retryable: false });
    expect(calls).toHaveLength(1);
  });

  it("waits for an order until it exists and becomes ready", async () => {
    const statuses = [
      jsonResponse(
        { error: { code: "order_not_found", message: "Order not found" } },
        { status: 404, headers: { "x-request-id": "req_missing" } },
      ),
      jsonResponse(
        { order_id: 12, external_order_id: "partner-order-4", status: "processing" },
        { status: 200, headers: { "x-request-id": "req_processing" } },
      ),
      jsonResponse(
        { order_id: 12, external_order_id: "partner-order-4", status: "fulfilled" },
        { status: 200, headers: { "x-request-id": "req_done" } },
      ),
    ];

    const fetchImpl: typeof fetch = async () => statuses.shift() ?? jsonResponse({});
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const order = await client.waitForOrder(
      { external_order_id: "partner-order-4" },
      { intervalMs: 0, maxAttempts: 3, sleep: async () => undefined },
    );

    expect(order.requestId).toBe("req_done");
    expect(order.data).toMatchObject({ status: "fulfilled" });
  });

  it("creates and reads disputes with idempotency and request correlation", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });

      if (calls.length === 1) {
        return jsonResponse(disputePayload(), { status: 201, headers: { "x-request-id": "req_dispute_create" } });
      }

      if (calls.length === 2) {
        return jsonResponse(
          { items: [disputePayload()], total: 1, page: 1, size: 20 },
          { status: 200, headers: { "x-request-id": "req_dispute_list" } },
        );
      }

      return jsonResponse(disputePayload({ id: 55 }), { status: 200, headers: { "x-request-id": "req_dispute_get" } });
    };

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: fetchImpl,
    });

    const created = await client.createDispute({
      external_order_id: "partner-order-1",
      external_dispute_id: "ticket-555",
      reason: "Invalid credentials",
      items: ["login:password"],
    });
    const listed = await client.listDisputes({ status: "pending", page: 1, size: 20 });
    const fetched = await client.getDispute(55);

    expect(created.requestId).toBe("req_dispute_create");
    expect(listed.requestId).toBe("req_dispute_list");
    expect(fetched.requestId).toBe("req_dispute_get");
    expect(calls[0]?.url).toBe("https://example.test/api/v1/provider/disputes");
    expect(calls[0]?.init.headers).toMatchObject({ "Idempotency-Key": "ticket-555" });
    expect(calls[0]?.init.body).toBe(
      JSON.stringify({
        external_order_id: "partner-order-1",
        external_dispute_id: "ticket-555",
        reason: "Invalid credentials",
        items: ["login:password"],
      }),
    );
    expect(calls[1]?.url).toContain("/disputes?status=pending&page=1&size=20");
    expect(calls[2]?.url).toBe("https://example.test/api/v1/provider/disputes/55");
  });

  it("surfaces dispute business errors as non-retryable typed errors", async () => {
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () =>
        jsonResponse(
          { error: { code: "duplicate_dispute_account", message: "Account already disputed" } },
          { status: 409, headers: { "x-request-id": "req_duplicate_dispute" } },
        ),
    });

    await expect(
      client.createDispute({
        external_order_id: "partner-order-1",
        external_dispute_id: "ticket-duplicate",
        reason: "Invalid credentials",
        items: ["login:password"],
      }),
    ).rejects.toMatchObject({
      code: "duplicate_dispute_account",
      requestId: "req_duplicate_dispute",
      retryable: false,
    });
  });

  it("polls paginated orders and forwards every item", async () => {
    const urls: string[] = [];
    const seenItems: unknown[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));

      if (urls.length === 1) {
        return jsonResponse(
          { items: [{ order_id: 1 }], has_more: true, next_after_id: 1 },
          { status: 200, headers: { "x-request-id": "req_page_1" } },
        );
      }

      return jsonResponse(
        { items: [{ order_id: 2 }], has_more: false, next_after_id: null },
        { status: 200, headers: { "x-request-id": "req_page_2" } },
      );
    };

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: fetchImpl,
    });

    const result = await client.pollOrders(
      { created_from: "2026-05-21T00:00:00Z", limit: 1 },
      {
        onItem: (item) => {
          seenItems.push(item);
        },
      },
    );

    expect(result).toMatchObject({ cycles: 1, pages: 2, items: 2, lastRequestId: "req_page_2" });
    expect(seenItems).toEqual([{ order_id: 1 }, { order_id: 2 }]);
    expect(urls[1]).toContain("after_id=1");
  });

  it("retries rate-limited polling pages and sleeps before exhausted next page", async () => {
    const urls: string[] = [];
    const sleeps: number[] = [];
    const rateEvents: Array<{ reason: string; delayMs: number; attempt: number; requestId: string | null }> = [];
    const checkpoints: Array<{ pages: number; nextAfterId: number | null }> = [];
    const responses = [
      jsonResponse(
        { error: { code: "rate_limited", message: "Too many requests" } },
        { status: 429, headers: { "x-request-id": "req_rate", "retry-after": "2" } },
      ),
      jsonResponse(
        { items: [{ order_id: 1 }], has_more: true, next_after_id: 1 },
        {
          status: 200,
          headers: { "x-request-id": "req_page_1", "ratelimit-remaining": "0", "ratelimit-reset": "3" },
        },
      ),
      jsonResponse(
        { items: [{ order_id: 2 }], has_more: false, next_after_id: null },
        { status: 200, headers: { "x-request-id": "req_page_2", "ratelimit-remaining": "10", "ratelimit-reset": "0" } },
      ),
    ];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));
      return responses.shift() ?? jsonResponse({ items: [], has_more: false, next_after_id: null });
    };

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: fetchImpl,
    });

    const result = await client.pollOrders(
      { limit: 1 },
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        onRateLimit: (event) => {
          rateEvents.push({
            reason: event.reason,
            delayMs: event.delayMs,
            attempt: event.attempt,
            requestId: event.requestId,
          });
        },
        onCheckpoint: (checkpoint) => {
          checkpoints.push({ pages: checkpoint.pages, nextAfterId: checkpoint.nextAfterId });
        },
      },
    );

    expect(result).toMatchObject({
      cycles: 1,
      pages: 2,
      items: 2,
      rateLimitRetries: 1,
      rateLimitSleeps: 2,
      rateLimitSleepMs: 5_000,
      stoppedReason: "completed",
      lastRequestId: "req_page_2",
    });
    expect(result.startedAt).toEqual(expect.any(String));
    expect(result.finishedAt).toEqual(expect.any(String));
    expect(sleeps).toEqual([2_000, 3_000]);
    expect(rateEvents).toEqual([
      { reason: "retry-after", delayMs: 2_000, attempt: 1, requestId: "req_rate" },
      { reason: "reset", delayMs: 3_000, attempt: 2, requestId: "req_page_1" },
    ]);
    expect(checkpoints).toEqual([
      { pages: 1, nextAfterId: 1 },
      { pages: 2, nextAfterId: null },
    ]);
    expect(urls[0]).toBe(urls[1]);
    expect(urls[2]).toContain("after_id=1");
  });

  it("does not hide rate-limit failures when polling retry budget is exhausted", async () => {
    const calls: string[] = [];
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async (url) => {
        calls.push(String(url));
        return jsonResponse(
          { error: { code: "rate_limited", message: "Too many requests" } },
          { status: 429, headers: { "x-request-id": "req_rate", "retry-after": "1" } },
        );
      },
    });

    await expect(client.pollOrders({}, { maxRateLimitRetries: 0, sleep: async () => undefined })).rejects.toMatchObject({
      code: "rate_limited",
      requestId: "req_rate",
    });
    expect(calls).toHaveLength(1);
  });

  it("uses a conservative fallback when rate-limited polling lacks retry-after", async () => {
    const sleeps: number[] = [];
    const responses = [
      jsonResponse(
        { error: { code: "rate_limited", message: "Too many requests" } },
        { status: 429, headers: { "x-request-id": "req_rate" } },
      ),
      jsonResponse(
        { items: [], has_more: false, next_after_id: null },
        { status: 200, headers: { "x-request-id": "req_page" } },
      ),
    ];
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () => responses.shift() ?? jsonResponse({ items: [], has_more: false, next_after_id: null }),
    });

    const result = await client.pollOrders({}, { sleep: async (ms) => sleeps.push(ms) });

    expect(result).toMatchObject({ rateLimitRetries: 1, rateLimitSleeps: 1, rateLimitSleepMs: 60_000 });
    expect(sleeps).toEqual([60_000]);
  });

  it("fails fast when the required rate-limit sleep exceeds the polling cap", async () => {
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () =>
        jsonResponse(
          { items: [{ order_id: 1 }], has_more: true, next_after_id: 1 },
          { status: 200, headers: { "x-request-id": "req_page_1", "ratelimit-remaining": "0", "ratelimit-reset": "10" } },
        ),
    });

    await expect(
      client.pollOrders({}, { maxRateLimitSleepMs: 1_000, sleep: async () => undefined }),
    ).rejects.toMatchObject({
      code: "rate_limit_sleep_exceeded",
      requestId: "req_page_1",
    });
  });

  it("polls with string next_after_id from lenient JSON serializers", async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));

      if (urls.length === 1) {
        return jsonResponse(
          { items: [{ order_id: 1 }], has_more: true, next_after_id: "1" },
          { status: 200, headers: { "x-request-id": "req_page_1" } },
        );
      }

      return jsonResponse(
        { items: [], has_more: false, next_after_id: null },
        { status: 200, headers: { "x-request-id": "req_page_2" } },
      );
    };

    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      baseUrl: "https://example.test/api/v1/provider",
      fetch: fetchImpl,
    });

    const result = await client.pollOrders();

    expect(result).toMatchObject({ pages: 2, nextAfterId: null });
    expect(urls[1]).toContain("after_id=1");
  });

  it.each([
    [[], "must be a JSON object"],
    [{ items: null, has_more: false }, "items must be an array"],
    [{ items: [], has_more: "yes", next_after_id: null }, "has_more must be a boolean"],
    [{ items: [], has_more: true, next_after_id: null }, "requires next_after_id"],
  ])("turns malformed paginated responses into typed errors", async (payload, message) => {
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () => jsonResponse(payload, { status: 200, headers: { "x-request-id": "req_invalid_page" } }),
    });

    const error = await client.pollOrders().catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "invalid_response",
      requestId: "req_invalid_page",
    });
    expect(error).toHaveProperty("message", expect.stringContaining(message));
  });

  it("stops malformed pagination loops at maxPagesPerCycle", async () => {
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () =>
        jsonResponse(
          { items: [{ order_id: 1 }], has_more: true, next_after_id: 1 },
          { status: 200, headers: { "x-request-id": "req_loop" } },
        ),
    });

    await expect(client.pollOrders({}, { maxPagesPerCycle: 2 })).rejects.toMatchObject({
      code: "pagination_limit_exceeded",
      requestId: "req_loop",
    });
  });

  it("rejects ambiguous waitForOrder locators before making HTTP calls", async () => {
    let calls = 0;
    const client = new DatamollProviderClient({
      providerKey: "key:secret",
      fetch: async () => {
        calls += 1;
        return jsonResponse({});
      },
    });

    await expect(
      client.waitForOrder({ order_id: 1, external_order_id: "partner-order-5" }),
    ).rejects.toThrow("Provide exactly one order locator");
    expect(calls).toBe(0);
  });
});

type Step = Response | Error;

function scripted(steps: Step[]): { fetchImpl: typeof fetch; methods: string[]; urls: string[] } {
  const methods: string[] = [];
  const urls: string[] = [];
  const queue = [...steps];
  const fetchImpl: typeof fetch = async (url, init) => {
    methods.push(init?.method ?? "GET");
    urls.push(String(url));
    const next = queue.shift();
    if (next === undefined) {
      throw new Error("unexpected extra request");
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
  return { fetchImpl, methods, urls };
}

function order(orderId: number, status = "fulfilled", extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    order_id: orderId,
    external_order_id: `partner-order-${orderId}`,
    status,
    payment_status: status === "fulfilled" ? "paid" : "unpaid",
    product_id: 5,
    quantity: 1,
    unit_price: "1.00",
    total_amount: "1.00",
    currency: "USD",
    items: status === "fulfilled" ? ["login:password"] : [],
    created_at: "2026-09-29T00:00:00Z",
    reused_existing: false,
    ...extra,
  };
}

function processing(details: Record<string, unknown> = {}, retryAfter = "2"): Response {
  return jsonResponse(
    { error: { code: "order_processing", message: "Order is processing", details } },
    { status: 202, headers: { "retry-after": retryAfter, "x-request-id": "req_processing" } },
  );
}

/** The 409 body Core returns for an operation that ended without an order. */
function terminalOperation(code: string, errorCode: string, status = "rejected"): Response {
  return jsonResponse(
    {
      error: {
        code,
        message: "Order did not complete",
        details: { operation_id: 77, status, error_code: errorCode, external_order_id: "partner-order-40", retry: "contact_support" },
      },
    },
    { status: 409, headers: { "x-request-id": `req_${code}` } },
  );
}

async function rejection(promise: Promise<unknown>): Promise<DatamollApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DatamollApiError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a DatamollApiError");
}

const noSleep = async (): Promise<void> => undefined;

describe("createOrderWithRecovery outcomes against Core responses", () => {
  it("classifies Core purchase outcomes into retry-later and final", () => {
    const cases: Array<[number, string, Record<string, unknown> | undefined, boolean]> = [
      [0, "timeout", undefined, true],
      [0, "network_error", undefined, true],
      [0, "wait_timeout", undefined, true],
      [202, "order_processing", { status: "processing" }, true],
      [503, "order_processing_pending", { retry: "same_idempotency_key" }, true],
      [503, "order_timeout", { retry: "same_idempotency_key" }, true],
      [503, "order_timeout", { retry: "new_idempotency_key" }, false],
      [503, "provider_busy", undefined, true],
      [409, "order_manual_review", { retry: "contact_support" }, true],
      [409, "order_result_unavailable", undefined, true],
      [409, "order_rejected", { error_code: "product_unavailable" }, false],
      [409, "order_failed", undefined, false],
      [409, "out_of_stock", undefined, false],
      [402, "insufficient_balance", undefined, false],
      [422, "idempotency_mismatch", undefined, false],
      [404, "order_not_found", undefined, false],
      [429, "429", undefined, true],
      [500, "INTERNAL_SERVER_ERROR", undefined, true],
      [200, "order_not_delivered", undefined, false],
    ];
    for (const [status, code, details, retryable] of cases) {
      const error = new DatamollApiError({ status, code, message: "m", requestId: "req", details });
      expect(isRetryableDatamollError(error), `${status} ${code}`).toBe(retryable);
    }
  });

  it("waits out an order that the recovery lookup finds still processing", async () => {
    const { fetchImpl, methods } = scripted([
      new TypeError("connection reset"),
      jsonResponse(order(30, "processing"), { status: 200 }),
      jsonResponse(order(30), { status: 200, headers: { "x-request-id": "req_final" } }),
    ]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const result = await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner-order-30" },
      { sleep: noSleep },
    );

    expect(result.requestId).toBe("req_final");
    expect(methods).toEqual(["POST", "GET", "GET"]);
  });

  it("a recovery lookup answering 202 switches to waiting even on the last attempt", async () => {
    const sleeps: number[] = [];
    const { fetchImpl, methods } = scripted([
      new TypeError("timed out"),
      processing({ status: "processing" }),
      jsonResponse(order(31), { status: 200 }),
    ]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const result = await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner-order-31" },
      { maxAttempts: 1, sleep: async (ms) => { sleeps.push(ms); } },
    );

    expect(result.data.order_id).toBe(31);
    expect(methods).toEqual(["POST", "GET", "GET"]);
    expect(sleeps).toEqual([2000]);
  });

  it("processing that outlives the wait ends in a retryable wait_timeout with the last observation", async () => {
    const fetchImpl: typeof fetch = async () =>
      processing({ status: "processing", requested_quantity: 100, delivered_quantity: 47 });
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const error = await rejection(
      client.createOrderWithRecovery(
        { product_id: 5, quantity: 100, external_order_id: "partner-order-32" },
        { processingMaxAttempts: 2, sleep: noSleep },
      ),
    );

    expect(error.code).toBe("wait_timeout");
    expect(error.retryable).toBe(true);
    expect(error.requestId).toBe("req_processing");
    expect(error.details).toEqual({
      locator: { external_order_id: "partner-order-32" },
      attempts: 2,
      last_status_code: 202,
      last_error_code: "order_processing",
      last_order_status: null,
      requested_quantity: 100,
      delivered_quantity: 47,
    });
    expect(error.cause).toBeInstanceOf(DatamollApiError);
  });

  it("caps every pause, including a long Retry-After, by the time left", async () => {
    const sleeps: number[] = [];
    const { fetchImpl } = scripted([processing({}, "120"), jsonResponse(order(34), { status: 200 })]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner-order-34" },
      { processingTimeoutMs: 5000, processingMaxAttempts: 1, sleep: async (ms) => { sleeps.push(ms); } },
    );

    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(4000);
    expect(sleeps[0]).toBeLessThanOrEqual(5000);
  });

  it("a rate-limited POST is retried after Retry-After without an order lookup", async () => {
    const sleeps: number[] = [];
    const { fetchImpl, methods } = scripted([
      jsonResponse({ error: { code: "429", message: "Too many requests" } }, { status: 429, headers: { "retry-after": "3" } }),
      jsonResponse(order(35), { status: 201, headers: { "x-request-id": "req_created" } }),
    ]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const result = await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner-order-35" },
      { sleep: async (ms) => { sleeps.push(ms); } },
    );

    expect(result.requestId).toBe("req_created");
    expect(methods).toEqual(["POST", "POST"]);
    expect(sleeps).toEqual([3000]);
  });

  it("a manual-review answer is reported at once as retry-later", async () => {
    const { fetchImpl, methods } = scripted([terminalOperation("order_manual_review", "external_supplier_manual_review", "manual_review")]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const error = await rejection(
      client.createOrderWithRecovery({ product_id: 5, quantity: 1, external_order_id: "partner-order-40" }, { sleep: noSleep }),
    );

    expect(error.code).toBe("order_manual_review");
    expect(error.retryable).toBe(true);
    expect(methods).toEqual(["POST"]);
  });

  it("manual review met while waiting stops the wait at once", async () => {
    const { fetchImpl, methods } = scripted([
      processing({ status: "accepted" }),
      terminalOperation("order_manual_review", "provider_purchase_retry_exhausted", "manual_review"),
    ]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const error = await rejection(
      client.createOrderWithRecovery(
        { product_id: 5, quantity: 1, external_order_id: "partner-order-40" },
        { processingMaxAttempts: 5, sleep: noSleep },
      ),
    );

    expect(error.code).toBe("order_manual_review");
    expect(methods).toEqual(["POST", "GET"]);
  });

  it("a rejection after acceptance ends the wait as a final error", async () => {
    const { fetchImpl, methods } = scripted([processing({ status: "processing" }), terminalOperation("order_rejected", "external_supplier_rejected")]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const error = await rejection(
      client.createOrderWithRecovery(
        { product_id: 5, quantity: 1, external_order_id: "partner-order-40" },
        { processingMaxAttempts: 5, sleep: noSleep },
      ),
    );

    expect(error.code).toBe("order_rejected");
    expect(error.retryable).toBe(false);
    expect(error.details).toMatchObject({ error_code: "external_supplier_rejected" });
    expect(methods).toEqual(["POST", "GET"]);
  });

  it("order_timeout that spent the id is final and not repeated", async () => {
    const { fetchImpl, methods } = scripted([
      jsonResponse(
        { error: { code: "order_timeout", message: "will not be charged later", details: { retry: "new_idempotency_key" } } },
        { status: 503 },
      ),
    ]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const error = await rejection(
      client.createOrderWithRecovery({ product_id: 5, quantity: 1, external_order_id: "partner-order-41" }, { sleep: noSleep }),
    );

    expect(error.code).toBe("order_timeout");
    expect(error.retryable).toBe(false);
    expect(methods).toEqual(["POST"]);
  });

  it("order_processing_pending is waited out like order_processing", async () => {
    const { fetchImpl, methods } = scripted([
      jsonResponse(
        { error: { code: "order_processing_pending", message: "processing", details: { status: "processing", retry: "same_idempotency_key" } } },
        { status: 503, headers: { "retry-after": "2" } },
      ),
      processing({ status: "processing" }),
      jsonResponse(order(43), { status: 200, headers: { "x-request-id": "req_final" } }),
    ]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const result = await client.createOrderWithRecovery(
      { product_id: 5, quantity: 1, external_order_id: "partner-order-43" },
      { maxAttempts: 1, lookupAfterFailure: false, sleep: noSleep },
    );

    expect(result.requestId).toBe("req_final");
    expect(methods).toEqual(["POST", "GET", "GET"]);
  });

  it("a cancelled or refunded order is never returned as delivered", async () => {
    const cancelled = order(44, "cancelled", { payment_status: "refunded" });
    const { fetchImpl } = scripted([jsonResponse(cancelled, { status: 201, headers: { "x-request-id": "req_cancelled" } })]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    const error = await rejection(
      client.createOrderWithRecovery({ product_id: 5, quantity: 1, external_order_id: "partner-order-44" }),
    );

    expect(error.code).toBe("order_not_delivered");
    expect(error.retryable).toBe(false);
    expect(error.details).toEqual({ order_id: 44, status: "cancelled", payment_status: "refunded" });
    expect(error.responseBody).not.toHaveProperty("items");

    const lookup = scripted([jsonResponse(cancelled, { status: 200 })]);
    const reader = new DatamollProviderClient({ providerKey: "key:secret", fetch: lookup.fetchImpl });
    const found = await reader.waitForOrder({ external_order_id: "partner-order-44" }, { maxAttempts: 1 });
    expect(found.data.status).toBe("cancelled");
  });

  it("rejects order ids that Datamoll could not look up again", async () => {
    const { fetchImpl, methods } = scripted([]);
    const client = new DatamollProviderClient({ providerKey: "key:secret", fetch: fetchImpl });

    await expect(client.createOrderWithRecovery({ product_id: 5, quantity: 1, external_order_id: "shop/10001" })).rejects.toThrow(/must not contain/);
    expect(() => client.getOrderByExternalId("shop/10001")).toThrow(/must not contain/);
    expect(() => client.createOrder({ product_id: 5, quantity: 1, external_order_id: " order-1" })).toThrow(/whitespace/);
    expect(() =>
      client.createDispute({ reason: "Invalid", external_order_id: "order-1" }, { idempotencyKey: "k".repeat(256) }),
    ).toThrow(/at most 255/);
    expect(methods).toEqual([]);
  });
});

const LINE_A = "alpha_user:Pass-A|a@example.test";
const LINE_B = "bravo_user:Pass-B|b@example.test";
const LINE_C = "charlie_user:Pass-C|c@example.test";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** A fetch that answers from a script and fails on any request beyond it. */
function recorded(steps: Step[]): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const queue = [...steps];
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push({
      method: init?.method ?? "GET",
      url: String(url),
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const next = queue.shift();
    if (next === undefined) {
      throw new Error("unexpected extra request");
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
  return { fetchImpl, requests };
}

function methodsOf(requests: RecordedRequest[]): string[] {
  return requests.map((request) => request.method);
}

function sentDisputeItems(requests: RecordedRequest[]): string[][] {
  return requests
    .filter((request) => request.method === "POST")
    .map((request) => (JSON.parse(request.body ?? "{}") as { items: string[] }).items);
}

function rowsOf(result: DatamollDisputeForwardResult): Array<[string, string, number | null]> {
  return result.lines.map((row) => [row.line, row.status, row.dispute_id]);
}

function ownDisputeId(ticketId: string, lines: string[]): string {
  return disputeLines.disputeId(ticketId, lines);
}

function forwardClient(fetchImpl: typeof fetch): DatamollProviderClient {
  return new DatamollProviderClient({
    providerKey: "key:secret",
    baseUrl: "https://example.test/api/v1/provider",
    fetch: fetchImpl,
  });
}

function utcIso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** A delivered Datamoll order as GET /orders/by-external-id returns it, created `ageMs` ago. */
function deliveredOrder(items: string[], ageMs = MINUTE_MS): Record<string, unknown> {
  return {
    order_id: 70,
    external_order_id: "shop-70",
    status: "fulfilled",
    payment_status: "paid",
    product_id: 5,
    quantity: items.length,
    unit_price: "1.00",
    total_amount: items.length.toFixed(2),
    currency: "USD",
    items,
    created_at: utcIso(Date.now() - ageMs),
    reused_existing: false,
  };
}

/** A dispute as Datamoll returns it, one item per line. Like Datamoll, its timestamps carry no zone. */
function disputeFor(
  id: number,
  lines: string[],
  status = "pending",
  externalId: string | null = null,
  itemStatuses: string[] | null = null,
  ageMs = 0,
): Record<string, unknown> {
  const createdAt = utcIso(Date.now() - ageMs).slice(0, -1);
  return disputePayload({
    id,
    order_id: 70,
    external_order_id: "shop-70",
    external_dispute_id: externalId,
    status,
    requested_count: lines.length,
    matched_count: lines.length,
    created_at: createdAt,
    items: lines.map((line, index) => ({
      id: id * 100 + index,
      product_id: 5,
      status: itemStatuses?.[index] ?? status,
      resolution: null,
      partner_refund_amount: "1.00",
      submitted_preview: disputeLines.preview(line),
      created_at: createdAt,
      resolved_at: null,
    })),
  });
}

function disputeList(disputes: unknown[], total?: number): Response {
  return jsonResponse({ items: disputes, total: total ?? disputes.length, page: 1, size: 100 });
}

function disputeError(code: string, status = 409, details: Record<string, unknown> | null = null): Response {
  return jsonResponse({ error: { code, message: code, details } }, { status, headers: { "x-request-id": `req_${code}` } });
}

describe("dispute bridge", () => {
  it("dispute line keys survive storefront reformatting but not a changed value", () => {
    const { key, match, disputeId, preview } = disputeLines;
    expect(key(" user | Pass ; mail@x.test\n")).toBe(key("user:Pass|mail@x.test"));
    expect(key("user----Pass----mail@x.test")).toBe(key("user:Pass|mail@x.test"));
    expect(key("user\tPass,mail@x.test")).toBe(key("user:Pass|mail@x.test"));
    expect(key("user:Pass"), "passwords are case sensitive").not.toBe(key("user:pass"));
    expect(key("user:Pass-1"), "a single dash is part of the value").not.toBe(key("user:Pass1"));
    expect(key("\ud800:\udc00"), "text without a UTF-8 form only equals itself").toBe("\ud800:\udc00");

    const report = match(["a:b|c", "a b c", "x:y", "\ud800", "q:w|e"], ["a:b|c", "q:w;e", "q|w:e"]);
    expect(report.map((row) => row.status)).toEqual(["matched", "duplicate_line", "not_in_order", "not_in_order", "ambiguous"]);

    expect(disputeId("t-1", [LINE_A, LINE_B])).toBe(disputeId("t-1", [LINE_B, LINE_A]));
    expect(disputeId("t-1", [LINE_A])).not.toBe(disputeId("t-1", [LINE_A, LINE_B]));
    expect(disputeId("t-1", [LINE_A])).not.toBe(disputeId("t-2", [LINE_A]));

    expect(preview("  a \n b\tc  ")).toBe("a b c");
    // Exactly Python's str.split(), which Datamoll uses for the preview.
    expect(preview("a\x1fb\u0085c\u3000d")).toBe("a b c d");
    expect(preview("a\ufeffb\u200bc")).toBe("a\ufeffb\u200bc");
    expect(preview("ж".repeat(150)), "cut by characters, not bytes").toBe(`${"ж".repeat(139)}...`);
    expect(preview("ж".repeat(140))).toBe("ж".repeat(140));
    // A character above U+FFFF is one character, not two UTF-16 units.
    expect(preview("😀".repeat(140))).toBe("😀".repeat(140));
    expect(preview("😀".repeat(141))).toBe(`${"😀".repeat(139)}...`);
  });

  it("treats exactly Python's str.isspace() characters as whitespace", () => {
    const python = [
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
      0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
    ];
    const splitting: number[] = [];
    const stripped: number[] = [];
    for (let code = 0; code <= 0xffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) {
        continue;
      }
      const character = String.fromCharCode(code);
      if (disputeLines.preview(`a${character}b`) === "a b") {
        splitting.push(code);
      }
      if (disputeLines.stripWhitespace(`${character}a${character}`) === "a") {
        stripped.push(code);
      }
    }
    expect(splitting).toEqual(python);
    expect(stripped).toEqual(python);
  });

  it("derives the same dispute ids as the PHP SDK, sorting lines in UTF-8 byte order", () => {
    const mixed = ["\uff5e", "\u{1f600}", "a", "\ue000", "\uffff", "\u{10000}", "zz", "z", "\u00e9", "e\u0301"];
    // Computed by the PHP SDK (DisputeLines::disputeId).
    expect(disputeLines.disputeId("t-1", mixed)).toBe("t-1:e9c95f28c0db5018");
    expect(disputeLines.disputeId("t-1", [LINE_A, LINE_B])).toBe("t-1:fc526656ebe9c619");
    expect(disputeLines.disputeId("t-1", ["b", "a", "B", "A", "\u0000", " "])).toBe("t-1:c73fa3bbafc433d0");
    expect(disputeLines.disputeId("t-1", ["single"])).toBe("t-1:947f187506f7629c");

    // JavaScript's default sort() puts U+1F600 before U+FF5E; UTF-8 byte order does not.
    const bytewise = [...mixed].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    expect(disputeLines.sortUtf8(mixed)).toEqual(bytewise);
    expect([...mixed].sort()).not.toEqual(bytewise);
    expect(disputeLines.disputeId("t-1", mixed)).toBe(
      `t-1:${createHash("sha256").update(bytewise.join("\n"), "utf8").digest("hex").slice(0, 16)}`,
    );

    for (let length = 0; length < 200; length += 1) {
      const bytes = new Uint8Array(randomBytes(length));
      expect(sha256Hex(bytes)).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
    const large = new Uint8Array(randomBytes(196_608));
    expect(sha256Hex(large)).toBe(createHash("sha256").update(large).digest("hex"));
  });

  it("a stored preview points back to its order line", () => {
    const { index, linesForPreview, preview } = disputeLines;
    const long = `https://example.test/files/${"k".repeat(130)}|+10000000000|https://example.test/code`;
    const longSibling = `https://example.test/files/${"k".repeat(130)}|+19999999999|https://example.test/code`;
    const lineIndex = index([LINE_A, LINE_B, long]);

    expect(linesForPreview(preview(LINE_A), lineIndex)).toEqual([LINE_A]);
    expect(linesForPreview("bravo_user----Pass-B----b@example.test", lineIndex), "a preview of the ---- form").toEqual([LINE_B]);
    expect(linesForPreview(preview(long), lineIndex)).toEqual([long]);
    expect(linesForPreview(preview(long.replaceAll("|", " | ")), lineIndex), "cut preview of a spaced copy").toEqual([long]);
    expect(linesForPreview("something:else", lineIndex)).toEqual([]);

    // Separators near the start: the buyer's spacing changes the cut preview itself.
    const cookie = `login:password|${"c".repeat(200)}`;
    const spaced = preview(`login : password | ${"c".repeat(200)}`);
    expect(spaced).not.toBe(preview(cookie));
    expect(linesForPreview(spaced, index([cookie, LINE_A]))).toEqual([cookie]);
    expect(linesForPreview("...", lineIndex)).toEqual([]);

    const sameKey = index(["a:b|c", "a|b:c"]);
    expect(linesForPreview("a:b|c", sameKey), "the exact preview decides between lines with one key").toEqual(["a:b|c"]);
    expect(linesForPreview("a b c", sameKey)).toHaveLength(2);

    const both = index([long, longSibling]);
    expect(linesForPreview(preview(long), both), "a cut preview both lines share stays ambiguous").toHaveLength(2);
  });

  it("forwardDispute sends the exact order lines under a derived, repeatable id", async () => {
    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B, LINE_C]), { status: 200, headers: { "x-request-id": "req_order" } }),
      jsonResponse(disputeFor(501, [LINE_A, LINE_B]), { status: 201, headers: { "x-request-id": "req_opened" } }),
    ]);

    const result = await forwardClient(fetchImpl).forwardDispute(
      {
        ticket_id: "ticket-9",
        external_order_id: "shop-70",
        reason: " \u3000 Buyer cannot log in  ",
        lines: ["bravo_user Pass-B | b@example.test", LINE_A, "someone:else", "   ", LINE_A],
      },
      { idempotencyKey: "caller-key", requestId: "caller-request", headers: { "X-Partner-Trace": "t-9" } },
    );

    expect(result).toBeInstanceOf(DatamollDisputeForwardResult);
    expect(result.outcome).toBe("opened");
    expect(result.disputeIds()).toEqual([501]);
    expect(result.lines.map((row) => row.status), "blank lines are dropped, the rest keep their order").toEqual([
      "forwarded",
      "forwarded",
      "not_in_order",
      "duplicate_line",
    ]);
    expect(result.lines.map((row) => row.dispute_id)).toEqual([501, 501, null, null]);
    expect(result.requestIds).toEqual(["req_order", "req_opened"]);
    expect(result.order?.order_id).toBe(70);

    const [lookup, create] = requests;
    expect(`${lookup?.method} ${lookup?.url}`).toBe("GET https://example.test/api/v1/provider/orders/by-external-id/shop-70");
    const expectedId = `ticket-9:${createHash("sha256").update(`${LINE_A}\n${LINE_B}`).digest("hex").slice(0, 16)}`;
    // The order is named by the id just read; Unicode spaces in the reason are
    // trimmed like Datamoll trims them.
    expect(create?.body).toBe(
      JSON.stringify({
        order_id: 70,
        external_dispute_id: expectedId,
        reason: "Buyer cannot log in",
        items: [LINE_A, LINE_B],
      }),
    );
    expect(create?.headers["Idempotency-Key"]).toBe(expectedId);
    // The order read carries no idempotency key, and no request reuses the caller's request id.
    expect(lookup?.headers).not.toHaveProperty("Idempotency-Key");
    expect(lookup?.headers["X-Request-ID"]).not.toBe("caller-request");
    expect(create?.headers["X-Request-ID"]).not.toBe("caller-request");
    expect(create?.headers["X-Partner-Trace"]).toBe("t-9");
  });

  it("forwardDispute addresses an order by Datamoll order id", async () => {
    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A])),
      jsonResponse(disputeFor(503, [LINE_A]), { status: 201 }),
    ]);

    const result = await forwardClient(fetchImpl).forwardDispute({ ticket_id: "t", order_id: 70, reason: "x", lines: [LINE_A] });

    expect(result.outcome).toBe("opened");
    expect(requests[0]?.url).toBe("https://example.test/api/v1/provider/orders/70");
    expect(requests[1]?.body).toBe(
      JSON.stringify({ order_id: 70, external_dispute_id: ownDisputeId("t", [LINE_A]), reason: "x", items: [LINE_A] }),
    );
  });

  it("forwardDispute strips the external order id the way Datamoll does", async () => {
    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A])),
      jsonResponse(disputeFor(504, [LINE_A]), { status: 201 }),
    ]);

    const result = await forwardClient(fetchImpl).forwardDispute({
      ticket_id: "t",
      external_order_id: " \u3000shop-70\u001c\u0085\n",
      reason: "x",
      lines: [LINE_A],
    });

    expect(result.outcome).toBe("opened");
    expect(requests[0]?.url).toBe("https://example.test/api/v1/provider/orders/by-external-id/shop-70");
    expect(requests[1]?.body).toBe(
      JSON.stringify({ order_id: 70, external_dispute_id: ownDisputeId("t", [LINE_A]), reason: "x", items: [LINE_A] }),
    );

    // A blank external id names no order, so order_id decides, as in Datamoll.
    const blank = recorded([jsonResponse(deliveredOrder([LINE_A])), jsonResponse(disputeFor(506, [LINE_A]), { status: 201 })]);
    await forwardClient(blank.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: " \u3000", order_id: 70, reason: "x", lines: [LINE_A] });
    expect(blank.requests[0]?.url).toBe("https://example.test/api/v1/provider/orders/70");
    expect((JSON.parse(blank.requests[1]?.body ?? "{}") as Record<string, unknown>).order_id).toBe(70);
    expect(JSON.parse(blank.requests[1]?.body ?? "{}")).not.toHaveProperty("external_order_id");

    // The 255-character limit applies to the stripped id.
    const longId = "我".repeat(255);
    const long = recorded([jsonResponse(deliveredOrder([LINE_A])), jsonResponse(disputeFor(505, [LINE_A]), { status: 201 })]);
    await forwardClient(long.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: ` ${longId}\u3000`, reason: "x", lines: [LINE_A] });
    expect(long.requests[0]?.url).toBe(`https://example.test/api/v1/provider/orders/by-external-id/${encodeURIComponent(longId)}`);
    expect(long.requests).toHaveLength(2);
  });

  it("forwardDispute names the order by the id it read, so an order bought with only an Idempotency-Key can be disputed", async () => {
    // Datamoll finds such an order by its key at /orders/by-external-id, but
    // POST /disputes matches external_order_id alone and would answer 404.
    const keyOnly = { ...deliveredOrder([LINE_A]), order_id: 95, external_order_id: null };
    const { fetchImpl, requests } = recorded([jsonResponse(keyOnly), jsonResponse(disputeFor(507, [LINE_A]), { status: 201 })]);

    const result = await forwardClient(fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "key-only-1", reason: "x", lines: [LINE_A] });

    expect(result.outcome).toBe("opened");
    expect(requests[0]?.url).toBe("https://example.test/api/v1/provider/orders/by-external-id/key-only-1");
    expect(JSON.parse(requests[1]?.body ?? "{}")).toEqual({
      order_id: 95,
      external_dispute_id: ownDisputeId("t", [LINE_A]),
      reason: "x",
      items: [LINE_A],
    });

    // An answer without a usable order id falls back to the caller's reference.
    const noId = { ...deliveredOrder([LINE_A]), order_id: "95" };
    const fallback = recorded([jsonResponse(noId), jsonResponse(disputeFor(508, [LINE_A]), { status: 201 })]);
    await forwardClient(fallback.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
    expect(JSON.parse(fallback.requests[1]?.body ?? "{}")).toMatchObject({ external_order_id: "shop-70" });
    expect(JSON.parse(fallback.requests[1]?.body ?? "{}")).not.toHaveProperty("order_id");
  });

  it("refuses header values fetch cannot send before any request, instead of a retryable network error", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({});
    };
    const client = forwardClient(fetchImpl);
    const dispute = { order_id: 5, reason: "x", items: ["a:b"] };

    // fetch refuses characters above U+00FF: Cyrillic, CJK and Vietnamese ids.
    expect(() => client.createDispute({ ...dispute, external_dispute_id: "Спор-15" })).toThrow(
      "external_dispute_id cannot be sent as the Idempotency-Key HTTP header",
    );
    expect(() => client.createDispute({ ...dispute, external_dispute_id: "tranh-chấp" })).toThrow(TypeError);
    expect(() => client.createDispute({ ...dispute, external_dispute_id: "a\r\nb" })).toThrow(TypeError);
    await expect(client.createDispute(dispute, { idempotencyKey: "争议" })).rejects.toThrow(
      "idempotencyKey cannot be sent as the Idempotency-Key HTTP header",
    );
    expect(() => client.createOrder({ product_id: 5, quantity: 1, external_order_id: "заказ-1" })).toThrow(
      "external_order_id cannot be sent as the Idempotency-Key HTTP header",
    );
    await expect(
      client.createOrderWithRecovery({ product_id: 5, quantity: 1, external_order_id: "заказ-1" }),
    ).rejects.toThrow("external_order_id cannot be sent as the Idempotency-Key HTTP header");
    await expect(client.getBalance({ requestId: "req\u0001" })).rejects.toThrow(
      "requestId cannot be sent as the X-Request-ID HTTP header",
    );
    await expect(client.getBalance({ headers: { "X-Partner-Trace": "заявка" } })).rejects.toThrow(
      "Invalid HTTP header value for X-Partner-Trace",
    );
    await expect(client.getBalance({ headers: { "X-Partner-Trace": "a\u007fb" } })).rejects.toThrow(
      "Invalid HTTP header value for X-Partner-Trace",
    );
    await expect(
      client.forwardDispute({ ticket_id: "t", order_id: 5, reason: "x", lines: [LINE_A] }, { headers: { "X-Partner-Trace": "工单" } }),
    ).rejects.toThrow(TypeError);
    expect(
      () => new DatamollProviderClient({ providerKey: "key:secret", baseUrl: "https://example.test", userAgent: "shop/1 — beta", fetch: fetchImpl }),
    ).toThrow("userAgent cannot be sent as the User-Agent HTTP header");
    expect(calls).toBe(0);

    // What fetch does send still goes out: tab, inner spaces and U+0080 to U+00FF.
    await client.getBalance({ requestId: "req\tcafé ü", headers: { "X-Partner-Trace": "Zürich 1" } });
    expect(calls).toBe(1);
  });

  it("measures lines like every Datamoll SDK, so all of them split an order the same way", () => {
    // Size + 1 separator, as the Python and PHP SDKs compute it.
    const golden: Array<[string, number]> = [
      ["user:pass|mail@example.com", 29],
      ["a/b\"c\\d\ne\tf\u0001g\u007f", 31],
      ["Пароль:секрет|почта@пример.рф", 157],
      ["用户:密码|邮箱", 41],
      ["emoji\u{1f600}:x|y", 24],
      ["\u2028\ufeff\u3000", 21],
    ];
    for (const [line, size] of golden) {
      expect(disputeLines.disputeLineSize(line), JSON.stringify(line)).toBe(size);
    }
    // Every escape class of Python's json.dumps(ensure_ascii=True), a lone surrogate included.
    expect(disputeLines.disputeLineSize("\b\f\r\u0000\u001f \u0080\uffff\u{10ffff}\ud800")).toBe(52);
  });

  it("forwardDispute validates its input before any request", async () => {
    const { fetchImpl, requests } = recorded([jsonResponse(deliveredOrder([LINE_A]))]);
    const client = forwardClient(fetchImpl);

    const result = await client.forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: ["not:ours"] });
    expect(result.outcome).toBe("no_matching_lines");
    expect(rowsOf(result)).toEqual([["not:ours", "not_in_order", null]]);
    expect(methodsOf(requests), "foreign lines are never sent").toEqual(["GET"]);

    for (const lines of [[], ["  ", "\n"], ["\u3000", "\u001c\u0085"]]) {
      await expect(
        client.forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines }),
      ).rejects.toThrow("pass null to dispute the whole order");
    }
    // Blank means Datamoll whitespace only: U+FEFF is text to Datamoll.
    const bom = recorded([jsonResponse(deliveredOrder([LINE_A]))]);
    const bomResult = await forwardClient(bom.fetchImpl).forwardDispute({
      ticket_id: "t",
      external_order_id: "shop-70",
      reason: "x",
      lines: ["\ufeff", " \u3000 "],
    });
    expect(rowsOf(bomResult)).toEqual([["\ufeff", "not_in_order", null]]);
    const valid = { ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] };
    const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
      ["missing ticket", { external_order_id: "shop-70", reason: "x", lines: [LINE_A] }, /ticket_id must be a non-empty string/],
      ["both order refs", { ...valid, order_id: 70 }, /exactly one/],
      ["no order ref", { ticket_id: "t", reason: "x", lines: [LINE_A] }, /exactly one/],
      ["long ticket", { ...valid, ticket_id: "t".repeat(201) }, /visible ASCII/],
      ["non-ASCII ticket", { ...valid, ticket_id: "工单-1" }, /visible ASCII/],
      ["ticket with a line break", { ...valid, ticket_id: "t\r\nX-Injected: 1" }, /visible ASCII/],
      ["ticket with edge spaces", { ...valid, ticket_id: " t" }, /visible ASCII/],
      ["blank reason", { ...valid, reason: " \u3000\u001c " }, /reason must be a non-empty string/],
      ["reason not a string", { ...valid, reason: 5 }, /reason must be a non-empty string/],
      ["reason without a UTF-8 form", { ...valid, reason: "\ud800" }, /well-formed/],
      ["slash id", { ...valid, external_order_id: "shop/70" }, /must not contain/],
      ["slash id with padding", { ...valid, external_order_id: " shop/70 " }, /must not contain/],
      ["external id blank after stripping", { ...valid, external_order_id: " \u3000\u0085" }, /exactly one/],
      ["external id over 255 characters", { ...valid, external_order_id: "我".repeat(256) }, /at most 255 characters/],
      ["order id not an integer", { ticket_id: "t", order_id: "70", reason: "x", lines: [LINE_A] }, /order_id must be a positive integer/],
      ["missing lines", { ticket_id: "t", external_order_id: "shop-70", reason: "x" }, /lines is required: pass a list of lines, or null to dispute the whole order/],
      ["undefined lines", { ...valid, lines: undefined }, /lines is required/],
      ["misspelt lines", { ticket_id: "t", external_order_id: "shop-70", reason: "x", line: [LINE_A] }, /Unknown dispute request keys: line\./],
      ["unknown keys", { ...valid, Reason: "x", extra: 1 }, /Unknown dispute request keys: Reason, extra\./],
      ["line not a string", { ...valid, lines: [1] }, /must be a string/],
      ["too many lines", { ...valid, lines: Array(10_001).fill("a") }, /at most 10000 entries/],
    ];
    for (const [label, request, message] of invalid) {
      const attempt = client.forwardDispute(request as never);
      await expect(attempt, label).rejects.toBeInstanceOf(TypeError);
      await expect(attempt, label).rejects.toThrow(message);
    }
    expect(requests).toHaveLength(1);

    const long = recorded([jsonResponse(deliveredOrder([LINE_A])), jsonResponse(disputeFor(502, [LINE_A]), { status: 201 })]);
    await forwardClient(long.fetchImpl).forwardDispute({
      ticket_id: `Ticket 7${"x".repeat(192)}`,
      external_order_id: "shop-70",
      reason: "我".repeat(5003),
      lines: [LINE_A],
    });
    const sent = JSON.parse(long.requests[1]?.body ?? "{}") as { reason: string };
    expect(sent.reason, "a long complaint is cut to 5000 characters, not refused").toBe("我".repeat(5000));
  });

  it("forwardDispute names the other dispute that already holds a line", async () => {
    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B, LINE_C])),
      disputeError("duplicate_dispute_account", 409, { count: 1 }),
      disputeList([disputeFor(900, [LINE_A], "pending", "bot-dispute-1")]),
      jsonResponse(disputeFor(601, [LINE_B, LINE_C]), { status: 201 }),
    ]);

    const result = await forwardClient(fetchImpl).forwardDispute({
      ticket_id: "t",
      external_order_id: "shop-70",
      reason: "x",
      lines: [LINE_C, LINE_B, LINE_A],
    });

    expect(result.outcome).toBe("opened");
    expect(result.disputeIds(), "another ticket's dispute is not this ticket's").toEqual([601]);
    expect(rowsOf(result)).toEqual([
      [LINE_C, "forwarded", 601],
      [LINE_B, "forwarded", 601],
      [LINE_A, "already_disputed", 900],
    ]);
    expect(methodsOf(requests)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(requests[2]?.url).toBe("https://example.test/api/v1/provider/disputes?page=1&size=100");
    expect(requests[2]?.headers).not.toHaveProperty("Idempotency-Key");
    expect(sentDisputeItems(requests)).toEqual([[LINE_A, LINE_B, LINE_C], [LINE_B, LINE_C]]);
  });

  it("forwarding the same ticket again finds its earlier disputes", async () => {
    const earlier = disputeFor(501, [LINE_A, LINE_B], "pending", ownDisputeId("t-5", [LINE_A, LINE_B]));

    const superset = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B, LINE_C])),
      disputeError("duplicate_dispute_account", 409, { count: 2 }),
      disputeList([earlier]),
      jsonResponse(disputeFor(502, [LINE_C]), { status: 201 }),
    ]);
    let result = await forwardClient(superset.fetchImpl).forwardDispute({
      ticket_id: "t-5",
      external_order_id: "shop-70",
      reason: "x",
      lines: [LINE_A, LINE_B, LINE_C],
    });
    expect(result.outcome).toBe("opened");
    expect(result.disputeIds()).toEqual([501, 502]);
    expect(result.lines.map((row) => row.dispute_id)).toEqual([501, 501, 502]);
    expect(result.lines.map((row) => row.status)).toEqual(["forwarded", "forwarded", "forwarded"]);

    const subset = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B, LINE_C])),
      disputeError("duplicate_dispute_account", 409, { count: 1 }),
      disputeList([earlier]),
    ]);
    result = await forwardClient(subset.fetchImpl).forwardDispute({
      ticket_id: "t-5",
      external_order_id: "shop-70",
      reason: "x",
      lines: ["alpha_user Pass-A | a@example.test"],
    });
    expect(result.outcome).toBe("already_open");
    expect(result.disputeIds()).toEqual([501]);
    expect(result.isForwarded()).toBe(true);

    // Other tickets, even when one ticket id starts with another; the id must
    // be the whole external id, in the same letter case.
    const own = ownDisputeId("t-5", [LINE_A]);
    const foreign: Array<[string, Record<string, unknown>]> = [
      ["t", earlier],
      ["t-5x", earlier],
      ["t-5", disputeFor(501, [LINE_A], "pending", ownDisputeId("t-5:9", [LINE_A]))],
      ["t-5", disputeFor(501, [LINE_A], "pending", "t-5:manual")],
      ["t-5", disputeFor(501, [LINE_A], "pending", `x${own}`)],
      ["t-5", disputeFor(501, [LINE_A], "pending", `${own}0`)],
      ["t-5", disputeFor(501, [LINE_A], "pending", `${own}\n`)],
      ["t-5", disputeFor(501, [LINE_A], "pending", `t-5:${own.slice(4).toUpperCase()}`)],
      ["T-5", disputeFor(501, [LINE_A], "pending", own)],
    ];
    for (const [ticketId, held] of foreign) {
      const other = recorded([
        jsonResponse(deliveredOrder([LINE_A, LINE_B])),
        disputeError("duplicate_dispute_account", 409, { count: 1 }),
        disputeList([held]),
      ]);
      result = await forwardClient(other.fetchImpl).forwardDispute({
        ticket_id: ticketId,
        external_order_id: "shop-70",
        reason: "x",
        lines: [LINE_A],
      });
      const label = `${ticketId} / ${JSON.stringify(held.external_dispute_id)}`;
      expect(result.outcome, label).toBe("not_forwarded");
      expect(rowsOf(result), label).toEqual([[LINE_A, "already_disputed", 501]]);
    }

    const replay = recorded([
      jsonResponse(deliveredOrder([LINE_A])),
      jsonResponse({ ...disputeFor(701, [LINE_A]), reused_existing: true }, { status: 200 }),
    ]);
    result = await forwardClient(replay.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
    expect(result.outcome).toBe("already_open");
    expect(methodsOf(replay.requests), "a replay needs no dispute list").toEqual(["GET", "POST"]);

    // A replay reported as 201 with reused_existing is not a new dispute either.
    const reused = recorded([
      jsonResponse(deliveredOrder([LINE_A])),
      jsonResponse({ ...disputeFor(702, [LINE_A]), reused_existing: true }, { status: 201 }),
    ]);
    result = await forwardClient(reused.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
    expect(result.outcome).toBe("already_open");
    expect(result.disputeIds()).toEqual([702]);
  });

  it("forwardDispute splits a refused set only when the list cannot tell", async () => {
    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B, LINE_C])),
      disputeError("duplicate_dispute_account", 409, { count: 1 }),
      disputeList([]),
      disputeError("duplicate_dispute_account", 409, { count: 1 }),
      disputeError("duplicate_dispute_account", 409, { count: 1 }),
      jsonResponse(disputeFor(601, [LINE_B]), { status: 201 }),
      jsonResponse(disputeFor(602, [LINE_C]), { status: 201 }),
    ]);

    const result = await forwardClient(fetchImpl).forwardDispute({
      ticket_id: "t",
      external_order_id: "shop-70",
      reason: "x",
      lines: [LINE_C, LINE_B, LINE_A],
    });

    expect(result.outcome).toBe("opened");
    expect(result.lines.map((row) => row.dispute_id)).toEqual([602, 601, null]);
    expect(result.lines.map((row) => row.status)).toEqual(["forwarded", "forwarded", "already_disputed"]);
    expect(sentDisputeItems(requests), "sorted halves, never the refused set again").toEqual([
      [LINE_A, LINE_B, LINE_C],
      [LINE_A, LINE_B],
      [LINE_A],
      [LINE_B],
      [LINE_C],
    ]);

    const all = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B, LINE_C])),
      disputeError("account_already_refunded", 409, { count: 3 }),
      disputeList([]),
    ]);
    const allResult = await forwardClient(all.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });
    expect(allResult.outcome).toBe("not_forwarded");
    expect(allResult.lines.map((row) => row.status)).toEqual(["already_refunded", "already_refunded", "already_refunded"]);
    expect(methodsOf(all.requests), "a refusal covering every line is not split").toEqual(["GET", "POST", "GET"]);

    const foreign = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B])),
      disputeError("account_not_found", 422, { requested_count: 2, matched_count: 0, unmatched_count: 2 }),
      disputeList([]),
    ]);
    const foreignResult = await forwardClient(foreign.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });
    expect(foreignResult.lines.map((row) => row.status)).toEqual(["not_accepted", "not_accepted"]);
    expect(methodsOf(foreign.requests), "no line matched: nothing to split").toEqual(["GET", "POST", "GET"]);

    const mixed = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B])),
      disputeError("account_already_refunded", 409, { count: 1 }),
      disputeList([disputeFor(801, [LINE_A], "resolved", "bot-2", ["refunded"])]),
      disputeError("account_not_found", 422, { requested_count: 1, matched_count: 0, unmatched_count: 1 }),
    ]);
    const mixedResult = await forwardClient(mixed.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });
    expect(mixedResult.outcome).toBe("not_forwarded");
    expect(rowsOf(mixedResult)).toEqual([
      [LINE_A, "already_refunded", 801],
      [LINE_B, "not_accepted", null],
    ]);
    expect(mixedResult.isForwarded()).toBe(false);
  });

  it("forwardDispute keeps each request under Datamoll's limits", async () => {
    const lines = Array.from({ length: 1001 }, (_, i) => {
      const n = String(i).padStart(4, "0");
      return `user${n}:pass|m${n}@example.test`;
    });
    const sorted = [...lines].sort();
    let flow = recorded([
      jsonResponse(deliveredOrder(lines)),
      jsonResponse(disputeFor(901, sorted.slice(0, 1000)), { status: 201 }),
      jsonResponse(disputeFor(902, sorted.slice(1000)), { status: 201 }),
    ]);
    const result = await forwardClient(flow.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });
    expect(result.outcome).toBe("opened");
    expect(result.disputeIds()).toEqual([901, 902]);
    expect(sentDisputeItems(flow.requests).map((items) => items.length)).toEqual([1000, 1]);

    const cookie = (i: number): string => `user${i}:pass|${String.fromCharCode(97 + i).repeat(60_000)}`;
    const big = [0, 1, 2, 3, 4].map(cookie);
    flow = recorded([
      jsonResponse(deliveredOrder(big)),
      jsonResponse(disputeFor(911, big.slice(0, 3)), { status: 201 }),
      jsonResponse(disputeFor(912, big.slice(3)), { status: 201 }),
    ]);
    await forwardClient(flow.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "我".repeat(5000), lines: null });
    expect(sentDisputeItems(flow.requests).map((items) => items.length)).toEqual([3, 2]);
    for (const request of flow.requests) {
      expect(Buffer.byteLength(request.body ?? ""), "every body fits nginx's 256 KiB limit").toBeLessThan(256 * 1024);
    }

    // Lines are measured as every Datamoll SDK measures them (ASCII-escaped
    // JSON, 6 per CJK character), not as the raw UTF-8 this SDK sends, so all
    // SDKs cut the same sets: 60005 per line, 3 lines per request.
    const cjk = [0, 1, 2, 3, 4].map((i) => `${i}:${"我".repeat(10_000)}`);
    flow = recorded([
      jsonResponse(deliveredOrder(cjk)),
      jsonResponse(disputeFor(921, cjk.slice(0, 3)), { status: 201 }),
      jsonResponse(disputeFor(922, cjk.slice(3)), { status: 201 }),
    ]);
    await forwardClient(flow.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "我".repeat(5000), lines: null });
    expect(sentDisputeItems(flow.requests).map((items) => items.length)).toEqual([3, 2]);
    for (const request of flow.requests) {
      expect(Buffer.byteLength(request.body ?? "")).toBeLessThan(256 * 1024);
    }
  });

  it("forwardDispute respects the 24-hour window without losing earlier forwards", async () => {
    const lateOrder = deliveredOrder([LINE_A], 2 * DAY_MS);
    const late = recorded([jsonResponse(lateOrder), disputeList([])]);
    const result = await forwardClient(late.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
    expect(result.outcome).toBe("window_expired");
    expect(result.lines.map((row) => row.status)).toEqual(["window_expired"]);
    expect(result.deadlineAt).toBe(utcIso(Date.parse(lateOrder.created_at as string) + DAY_MS));
    expect(methodsOf(late.requests), "nothing is sent after the window").toEqual(["GET", "GET"]);

    // A retry after the window still finds what this ticket forwarded in time.
    const done = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B], 2 * DAY_MS)),
      disputeList([disputeFor(501, [LINE_A], "resolved", ownDisputeId("t", [LINE_A]), ["refunded"], 47 * HOUR_MS)]),
    ]);
    const doneResult = await forwardClient(done.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });
    expect(doneResult.outcome).toBe("already_open");
    expect(rowsOf(doneResult)).toEqual([
      [LINE_A, "forwarded", 501],
      [LINE_B, "window_expired", null],
    ]);

    const server = recorded([
      jsonResponse(deliveredOrder([LINE_A], DAY_MS + 2 * MINUTE_MS)),
      disputeError("dispute_window_expired", 409, { deadline_at: "2026-09-29T10:00:00+00:00" }),
      disputeList([]),
    ]);
    const serverResult = await forwardClient(server.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
    expect(serverResult.outcome).toBe("window_expired");
    expect(serverResult.deadlineAt, "Datamoll's deadline wins").toBe("2026-09-29T10:00:00+00:00");
    expect(methodsOf(server.requests), "inside the clock-skew margin Datamoll decides").toEqual(["GET", "POST", "GET"]);
  });

  it("dispute times are UTC whatever the server's timezone", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Shanghai";
    try {
      // Only meaningful where local time is not UTC.
      expect(new Date(Date.UTC(2026, 8, 29)).getTimezoneOffset()).toBe(-480);

      // Order 20 hours old: inside the window in UTC, past it if read as Shanghai time.
      for (const createdAt of [utcIso(Date.now() - 20 * HOUR_MS), utcIso(Date.now() - 20 * HOUR_MS).slice(0, -1)]) {
        const recent = recorded([
          jsonResponse({ ...deliveredOrder([LINE_A]), created_at: createdAt }),
          jsonResponse(disputeFor(1, [LINE_A]), { status: 201 }),
        ]);
        const result = await forwardClient(recent.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
        expect(result.outcome, createdAt).toBe("opened");
      }

      // Disputes listed without a zone: the page of disputes opened after the
      // order must not look older than the order.
      const newer: Array<Record<string, unknown>> = [];
      for (let id = 400; id > 300; id -= 1) {
        newer.push(disputeFor(id, [`other:line${id}`], "pending", "x", null, HOUR_MS));
      }
      const paged = recorded([
        jsonResponse(deliveredOrder([LINE_A, LINE_B], 3 * HOUR_MS)),
        disputeError("duplicate_dispute_account", 409, { count: 1 }),
        disputeList(newer, 150),
        disputeList([disputeFor(300, [LINE_A], "pending", "bot-3", null, 2 * HOUR_MS)], 150),
        jsonResponse(disputeFor(401, [LINE_B]), { status: 201 }),
      ]);
      const result = await forwardClient(paged.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });
      expect(rowsOf(result)).toEqual([
        [LINE_A, "already_disputed", 300],
        [LINE_B, "forwarded", 401],
      ]);
      expect(methodsOf(paged.requests)).toEqual(["GET", "POST", "GET", "GET", "POST"]);
    } finally {
      if (zone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = zone;
      }
    }
  });

  it("the dispute list is read only back to the order", async () => {
    const older: Array<Record<string, unknown>> = [];
    for (let id = 200; id > 100; id -= 1) {
      older.push(disputeFor(id, [`other:line${id}`], "pending", "x", null, 5 * HOUR_MS));
    }
    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B], HOUR_MS)),
      disputeError("account_already_refunded", 409, { count: 1 }),
      disputeList(older, 5000),
      disputeError("account_already_refunded", 409, { count: 1 }),
      jsonResponse(disputeFor(201, [LINE_B]), { status: 201 }),
    ]);

    const result = await forwardClient(fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });

    expect(result.lines.map((row) => row.status)).toEqual(["already_refunded", "forwarded"]);
    expect(methodsOf(requests), "one page of older disputes ends the search").toEqual(["GET", "POST", "GET", "POST", "POST"]);

    // A short page, or one that reaches `total`, ends it too.
    const newer = (count: number): Array<Record<string, unknown>> =>
      Array.from({ length: count }, (_, i) => disputeFor(400 - i, [`other:line${i}`], "pending", "x"));
    for (const [label, list] of [["short page", disputeList(newer(50), 1000)], ["total reached", disputeList(newer(100), 100)]] as const) {
      const flow = recorded([
        jsonResponse(deliveredOrder([LINE_A, LINE_B], HOUR_MS)),
        disputeError("duplicate_dispute_account", 409, { count: 1 }),
        list,
        disputeError("duplicate_dispute_account", 409, { count: 1 }),
        jsonResponse(disputeFor(401, [LINE_B]), { status: 201 }),
      ]);
      const flowResult = await forwardClient(flow.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: null });
      expect(flowResult.lines.map((row) => row.status), label).toEqual(["already_disputed", "forwarded"]);
      expect(methodsOf(flow.requests), label).toEqual(["GET", "POST", "GET", "POST", "POST"]);
    }
  });

  it("a dispute of this ticket wins over another one holding the same line", async () => {
    const own = (id: number): Record<string, unknown> => disputeFor(id, [LINE_A], "pending", ownDisputeId("t", [LINE_A]));
    const other = (id: number): Record<string, unknown> => disputeFor(id, [LINE_A], "pending", `bot-${id}`);
    const cases: Array<[Array<Record<string, unknown>>, string, number]> = [
      [[own(501), other(900)], "forwarded", 501],
      [[other(900), own(501)], "forwarded", 501],
      [[own(501), own(502)], "forwarded", 501],
      [[other(900), other(901)], "already_disputed", 900],
    ];
    for (const [disputes, status, disputeId] of cases) {
      const { fetchImpl } = recorded([
        jsonResponse(deliveredOrder([LINE_A, LINE_B])),
        disputeError("duplicate_dispute_account", 409, { count: 1 }),
        disputeList(disputes),
      ]);
      const result = await forwardClient(fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
      const label = disputes.map((dispute) => dispute.id).join(", ");
      expect(rowsOf(result), label).toEqual([[LINE_A, status, disputeId]]);
      expect(result.disputeIds(), label).toEqual(status === "forwarded" ? [disputeId] : []);
    }
  });

  it("forwardDispute handles orders that cannot be disputed", async () => {
    const cases: Array<[string, Response, string]> = [
      ["unknown", jsonResponse({ error: { code: "order_not_found", message: "Order not found", details: null } }, { status: 404 }), "order_not_found"],
      ["processing", processing({ status: "processing" }), "order_not_delivered"],
      ["rejected", terminalOperation("order_rejected", "product_unavailable"), "order_not_delivered"],
      ["failed", terminalOperation("order_failed", "provider_busy", "failed"), "order_not_delivered"],
      ["manual review", terminalOperation("order_manual_review", "external_supplier_manual_review", "manual_review"), "order_not_delivered"],
      ["cancelled", jsonResponse({ ...deliveredOrder([]), status: "cancelled", payment_status: "refunded", items: [] }), "order_not_delivered"],
      ["refunded", jsonResponse({ ...deliveredOrder([LINE_A]), payment_status: "refunded" }), "order_not_delivered"],
      ["not fulfilled", jsonResponse({ ...deliveredOrder([LINE_A]), status: "pending" }), "order_not_delivered"],
    ];
    for (const [label, response, outcome] of cases) {
      const { fetchImpl, requests } = recorded([response]);
      const result = await forwardClient(fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] });
      expect(result.outcome, label).toBe(outcome);
      expect(requests, label).toHaveLength(1);
      expect(result.requestIds, label).toHaveLength(1);
      expect(result.isForwarded(), label).toBe(false);
      expect(rowsOf(result), label).toEqual([[LINE_A, "not_in_order", null]]);
    }

    const limited = recorded([
      jsonResponse(deliveredOrder([LINE_A])),
      jsonResponse({ error: { code: "429", message: "Too many requests" } }, { status: 429, headers: { "retry-after": "5" } }),
    ]);
    const error = await rejection(
      forwardClient(limited.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] }),
    );
    expect(isRetryableDatamollError(error), "a rate-limited forward is retried later with the same arguments").toBe(true);
    expect(getDatamollRetryAfterMs(error)).toBe(5_000);

    const invalid = recorded([jsonResponse(deliveredOrder([LINE_A])), disputeError("validation_error", 422)]);
    await expect(
      forwardClient(invalid.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] }),
    ).rejects.toThrow("validation_error");

    const malformed = recorded([
      jsonResponse(deliveredOrder([LINE_A])),
      disputeError("duplicate_dispute_account", 409, { count: 1 }),
      jsonResponse({ items: null, total: 0 }, { headers: { "x-request-id": "req_bad_list" } }),
    ]);
    await expect(
      forwardClient(malformed.fetchImpl).forwardDispute({ ticket_id: "t", external_order_id: "shop-70", reason: "x", lines: [LINE_A] }),
    ).rejects.toMatchObject({ code: "invalid_response", requestId: "req_bad_list" });
  });

  it("refreshDisputes pages newest first and stops at the oldest tracked id", async () => {
    const page = (ids: Array<[number, string]>, total: number): Response =>
      jsonResponse({ items: ids.map(([id, status]) => ({ id, status, items: [] })), total, page: 1, size: 100 });
    const first: Array<[number, string]> = [];
    for (let id = 300; id > 200; id -= 1) {
      first.push([id, id === 250 ? "resolved" : "pending"]);
    }
    const second: Array<[number, string]> = [];
    for (let id = 200; id > 100; id -= 1) {
      second.push([id, id === 150 ? "rejected" : "pending"]);
    }
    const { fetchImpl, requests } = recorded([page(first, 400), page(second, 400)]);

    const result = await forwardClient(fetchImpl).refreshDisputes([250, 150, 299, 150]);

    expect([...result.final.keys()]).toEqual([250, 150]);
    expect([...result.pending.keys()]).toEqual([299]);
    expect(result.final.get(150)?.status).toBe("rejected");
    expect(result.missing).toEqual([]);
    expect(result.unchecked).toEqual([]);
    expect(result.requestIds).toHaveLength(2);
    expect(requests.map((request) => request.url)).toEqual([
      "https://example.test/api/v1/provider/disputes?page=1&size=100",
      "https://example.test/api/v1/provider/disputes?page=2&size=100",
    ]);

    // 251 never existed: page 1 still reaches past it (ids can be out of order
    // within a second), page 2 is entirely older, so the scan ends.
    const odd: Array<[number, string]> = [];
    for (let id = 300; id > 100; id -= 2) {
      odd.push([id, "pending"]);
    }
    const older: Array<[number, string]> = [];
    for (let id = 100; id > 0; id -= 1) {
      older.push([id, "pending"]);
    }
    const gone = recorded([page(odd, 1000), page(older, 1000)]);
    expect((await forwardClient(gone.fetchImpl).refreshDisputes([251], { maxPages: 5 })).missing).toEqual([251]);
    expect(gone.requests).toHaveLength(2);

    // Ids out of order at a page boundary: 250 is found on page 2 even though
    // page 1 already showed an older id.
    const boundary: Array<[number, string]> = [...first.filter(([id]) => id !== 250), [200, "pending"]];
    const next: Array<[number, string]> = [[250, "resolved"], ...second.filter(([id]) => id !== 200)];
    expect(boundary).toHaveLength(100);
    expect(next).toHaveLength(100);
    const skew = recorded([page(boundary, 1000), page(next, 1000)]);
    expect([...(await forwardClient(skew.fetchImpl).refreshDisputes([250], { maxPages: 5 })).final.keys()]).toEqual([250]);

    const short = recorded([page([[90, "pending"]], 1000)]);
    expect((await forwardClient(short.fetchImpl).refreshDisputes([95], { maxPages: 5 })).missing, "a short page is the end of the list").toEqual([95]);
    const shortNewer = recorded([page([[99, "pending"]], 1000)]);
    expect((await forwardClient(shortNewer.fetchImpl).refreshDisputes([95], { maxPages: 5 })).missing, "even when it is newer").toEqual([95]);
    const whole = recorded([page(first, 100)]);
    expect((await forwardClient(whole.fetchImpl).refreshDisputes([150], { maxPages: 5 })).missing, "so is a page that reaches total").toEqual([150]);

    const capped = recorded([page(first, 400)]);
    const cappedResult = await forwardClient(capped.fetchImpl).refreshDisputes([150], { maxPages: 1 });
    expect(cappedResult.unchecked, "stopped by maxPages, check again later").toEqual([150]);
    expect(cappedResult.missing).toEqual([]);

    const empty = recorded([]);
    expect((await forwardClient(empty.fetchImpl).refreshDisputes([])).final.size).toBe(0);
    await expect(forwardClient(empty.fetchImpl).refreshDisputes([0])).rejects.toBeInstanceOf(TypeError);
    await expect(forwardClient(empty.fetchImpl).refreshDisputes([1], { maxPages: 0 })).rejects.toBeInstanceOf(TypeError);
    expect(empty.requests).toHaveLength(0);

    const malformed = recorded([jsonResponse({ items: "none", total: 1 }, { headers: { "x-request-id": "req_bad" } })]);
    await expect(forwardClient(malformed.fetchImpl).refreshDisputes([1])).rejects.toMatchObject({
      code: "invalid_response",
      requestId: "req_bad",
    });
  });

  it("lineOutcomes maps decisions back to the partner's lines", () => {
    const long = `https://example.test/files/${"x".repeat(150)}|+10000000000|https://example.test/code`;
    const dispute = disputeFor(801, [LINE_A, LINE_B, long], "resolved", null, ["refunded", "rejected", "refunded"]);

    const outcomes = getDatamollDisputeLineOutcomes(dispute, [
      "alpha_user Pass-A | a@example.test",
      LINE_B,
      long.replaceAll("|", " | "),
      "unknown:line",
    ]);

    expect(outcomes.map((row) => row.status)).toEqual(["refunded", "rejected", "refunded", "unknown"]);
    expect(outcomes.map((row) => row.refund_amount)).toEqual(["1.00", "0.00", "1.00", "0.00"]);
    expect(outcomes[0]?.item_id).toBe(80100);
    const items = dispute.items as Array<{ submitted_preview: string }>;
    expect(items[2]?.submitted_preview.length, "Datamoll keeps 139 characters and an ellipsis").toBe(142);

    // Lines with one key: the exact preview decides, the key alone cannot.
    const sameKey = disputeFor(802, ["a:b|c", "a|b:c"], "resolved", null, ["refunded", "rejected"]);
    expect(getDatamollDisputeLineOutcomes(sameKey, ["a|b:c", "a b c"]).map((row) => row.status)).toEqual(["rejected", "unknown"]);

    expect(isFinalDatamollDispute(dispute)).toBe(true);
    expect(isFinalDatamollDispute({ status: "pending" })).toBe(false);
    expect(getDatamollDisputeIdFromTransaction({ type: "dispute_refund", reference_id: "provider_dispute:501:partner_refund" })).toBe(501);
    expect(getDatamollDisputeIdFromTransaction({ type: "purchase", reference_id: "provider_purchase:7" })).toBeNull();
    expect(getDatamollDisputeIdFromTransaction({ type: "credit", reference_id: "provider_dispute:501:partner_refund" })).toBeNull();
    expect(getDatamollDisputeIdFromTransaction({ type: "dispute_refund", reference_id: "provider_dispute:x" })).toBeNull();
    expect(getDatamollDisputeIdFromTransaction({ type: "dispute_refund", reference_id: "provider_dispute:0:partner_refund" })).toBeNull();
  });

  it("createDispute refuses what Datamoll would misread, before any request", () => {
    const { fetchImpl, requests } = recorded([]);
    const client = forwardClient(fetchImpl);
    const base = { external_order_id: "shop-70", reason: "x" };
    const refused: Array<[string, Record<string, unknown>, RegExp]> = [
      ["both order references", { ...base, order_id: 70 }, /exactly one/],
      ["no order reference", { reason: "x" }, /exactly one/],
      ["empty items: Datamoll would dispute the whole order", { ...base, items: [] }, /at least one line/],
      ["blank item", { ...base, items: [LINE_A, " \n"] }, /non-empty/],
      ["item Datamoll strips to nothing", { ...base, items: ["\u3000\u001c\u0085"] }, /non-empty/],
      ["repeated line", { ...base, items: [LINE_A, LINE_A] }, /repeat/],
      ["too many items", { ...base, items: Array.from({ length: 1001 }, (_, i) => `line-${i}`) }, /at most 1000/],
      ["item over 65536 bytes", { ...base, items: ["我".repeat(21_846)] }, /65536 bytes/],
      ["reason Datamoll strips to nothing", { ...base, reason: "\u3000\u001c\u0085" }, /reason must be a non-empty string/],
      ["reason of spaces", { ...base, reason: " \n\t" }, /reason must be a non-empty string/],
      ["reason over 5000 characters", { ...base, reason: "我".repeat(5001) }, /5000 characters/],
      ["reason without a UTF-8 form", { ...base, reason: "x\ud800" }, /well-formed/],
      ["external_dispute_id over 255 characters", { ...base, external_dispute_id: "工".repeat(256) }, /255 characters/],
    ];
    for (const [label, input, message] of refused) {
      expect(() => client.createDispute(input as never), label).toThrow(message);
    }
    expect(requests).toHaveLength(0);
  });

  it("createDispute accepts Datamoll's own limits", async () => {
    const { fetchImpl, requests } = recorded([
      jsonResponse(disputePayload(), { status: 201 }),
      jsonResponse(disputePayload(), { status: 201 }),
      jsonResponse(disputePayload(), { status: 201 }),
    ]);
    const client = forwardClient(fetchImpl);

    await client.createDispute(
      { order_id: 70, reason: "我".repeat(5000), external_dispute_id: "工".repeat(255), items: ["x".repeat(65_536)] },
      { idempotencyKey: "dispute-key-1" },
    );
    await client.createDispute({ external_order_id: "shop-70", reason: "😀".repeat(5000), items: [LINE_A, LINE_B] });

    await client.createDispute({ external_order_id: "shop-70", reason: "\ufeff", items: [LINE_A] });

    expect(methodsOf(requests)).toEqual(["POST", "POST", "POST"]);
  });
});

describe("dispute screenshots", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array<number>(24).fill(0)]);
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array<number>(24).fill(0)]);
  const WEBP = new Uint8Array([...Buffer.from("RIFF"), 0x10, 0, 0, 0, ...Buffer.from("WEBPVP8 "), ...new Array<number>(16).fill(0)]);
  const MIB2 = 2 * 1024 * 1024;

  function sized(size: number): Uint8Array {
    const bytes = new Uint8Array(size);
    bytes.set(PNG);
    return bytes;
  }

  function picture(body: Uint8Array, contentType: string, headers: Record<string, string> = {}): Response {
    return new Response(body, { status: 200, headers: { "content-type": contentType, ...headers } });
  }

  it("createDisputeEvidence builds a screenshot from a picture file and refuses anything else", () => {
    expect(createDisputeEvidence(PNG)).toEqual({ content_type: "image/png", data: Buffer.from(PNG).toString("base64") });
    expect(createDisputeEvidence(JPEG.buffer).content_type).toBe("image/jpeg");
    expect(createDisputeEvidence(WEBP).content_type).toBe("image/webp");
    expect(createDisputeEvidence(sized(MIB2)).data).toBe(Buffer.from(sized(MIB2)).toString("base64"));

    for (const refused of [new Uint8Array(), Buffer.from("GIF89a0000000000"), sized(MIB2 + 1), "iVBORw0KGgo=", null]) {
      expect(() => createDisputeEvidence(refused as Uint8Array)).toThrow(TypeError);
    }
  });

  it("createDispute sends screenshots and keeps their counts", async () => {
    const screenshots = [createDisputeEvidence(PNG), { ...createDisputeEvidence(JPEG), content_type: "image/jpg" }];
    const { fetchImpl, requests } = recorded([
      jsonResponse(disputePayload({ evidence_count: 2, reply_evidence_count: 0 }), { status: 201 }),
    ]);

    const created = await forwardClient(fetchImpl).createDispute({
      external_order_id: "partner-order-1",
      reason: "Banned at first login",
      items: ["login:password"],
      evidence: screenshots,
    });

    expect(JSON.parse(requests[0]?.body ?? "{}").evidence).toEqual(screenshots);
    expect(created.data.evidence_count).toBe(2);
    expect(created.data.reply_evidence_count).toBe(0);
  });

  it("createDispute refuses screenshots Datamoll would refuse, before any request", async () => {
    const good = createDisputeEvidence(PNG);
    const refused: unknown[] = [
      [good, good, good, good],
      good,
      "not a list",
      [{ content_type: "image/png" }],
      [{ ...good, name: "shot.png" }],
      [{ ...good, content_type: "png" }],
      [{ ...good, data: `data:image/png;base64,${good.data}` }],
      [{ ...good, data: `${good.data.slice(0, 8)}\n${good.data.slice(8)}` }],
      [{ ...good, data: `${good.data}!` }],
      [{ ...good, data: Buffer.from("GIF89a0000000000").toString("base64") }],
      [{ ...good, data: "" }],
      [{ ...good, data: 123 }],
      [{ ...good, data: Buffer.from(sized(MIB2 + 1)).toString("base64") }],
    ];
    const { fetchImpl, requests } = recorded([]);
    const client = forwardClient(fetchImpl);

    for (const evidence of refused) {
      expect(() =>
        client.createDispute({ order_id: 7, reason: "Banned", evidence } as unknown as Parameters<typeof client.createDispute>[0]),
      ).toThrow(TypeError);
    }
    expect(requests).toEqual([]);
  });

  it("reads dispute screenshots only as pictures", async () => {
    const { fetchImpl, requests } = recorded([
      picture(PNG, "image/png", { "x-request-id": "req_shot", "content-disposition": 'attachment; filename="dispute-55-evidence1.png"' }),
      picture(WEBP, "image/webp"),
      jsonResponse({ error: { code: "evidence_not_found", message: "Screenshot not found", details: null } }, { status: 404 }),
      picture(Buffer.from("<html></html>"), "text/html"),
      picture(Buffer.from("<svg/>"), "image/png"),
    ]);
    const client = forwardClient(fetchImpl);

    const shot = await client.getDisputeEvidence(55, 1);
    const reply = await client.getDisputeReplyEvidence(55, 3);
    const missing = await client.getDisputeEvidence(55, 2).catch((error: unknown) => error);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const wrong = await client.getDisputeEvidence(55, 1).catch((error: unknown) => error);
      expect(wrong).toBeInstanceOf(DatamollApiError);
      expect((wrong as DatamollApiError).code).toBe("invalid_response");
    }
    for (const [disputeId, position] of [[55, 0], [55, 4], [0, 1]] as const) {
      expect(() => client.getDisputeEvidence(disputeId, position)).toThrow(TypeError);
    }

    expect(shot.data.contentType).toBe("image/png");
    expect(Array.from(shot.data.content)).toEqual(Array.from(PNG));
    expect(shot.requestId).toBe("req_shot");
    expect(reply.data.contentType).toBe("image/webp");
    expect(missing).toBeInstanceOf(DatamollApiError);
    expect((missing as DatamollApiError).code).toBe("evidence_not_found");
    expect((missing as DatamollApiError).status).toBe(404);
    expect(requests.map((request) => new URL(request.url).pathname).slice(0, 3)).toEqual([
      "/api/v1/provider/disputes/55/evidence/1",
      "/api/v1/provider/disputes/55/reply-evidence/3",
      "/api/v1/provider/disputes/55/evidence/2",
    ]);
    expect(requests).toHaveLength(5);
    expect(requests[0]?.headers.Accept?.startsWith("image/png")).toBe(true);
  });

  it("forwardDispute attaches screenshots to the disputes it opens", async () => {
    const screenshots = [createDisputeEvidence(PNG)];
    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A, LINE_B])),
      jsonResponse(disputeFor(501, [LINE_A, LINE_B]), { status: 201 }),
    ]);

    const result = await forwardClient(fetchImpl).forwardDispute({
      ticket_id: "ticket-9",
      external_order_id: "shop-70",
      reason: "Banned at first login",
      lines: [LINE_A, LINE_B],
      evidence: screenshots,
    });

    expect(result.outcome).toBe("opened");
    const body = JSON.parse(requests[1]?.body ?? "{}") as Record<string, unknown>;
    expect(body.evidence).toEqual(screenshots);
    expect(Object.keys(body)).toEqual(["order_id", "external_dispute_id", "reason", "items", "evidence"]);

    const plain = recorded([jsonResponse(deliveredOrder([LINE_A])), jsonResponse(disputeFor(502, [LINE_A]), { status: 201 })]);
    await forwardClient(plain.fetchImpl).forwardDispute({
      ticket_id: "ticket-10",
      external_order_id: "shop-70",
      reason: "Banned",
      lines: [LINE_A],
      evidence: [],
    });
    expect(JSON.parse(plain.requests[1]?.body ?? "{}")).not.toHaveProperty("evidence");
  });

  it("forwardDispute checks screenshots first and never hides their refusal", async () => {
    const untouched = recorded([]);
    await expect(
      forwardClient(untouched.fetchImpl).forwardDispute({
        ticket_id: "ticket-9",
        external_order_id: "shop-70",
        reason: "Banned",
        lines: [LINE_A],
        evidence: [createDisputeEvidence(PNG), createDisputeEvidence(PNG), createDisputeEvidence(PNG), createDisputeEvidence(PNG)],
      }),
    ).rejects.toThrow(TypeError);
    expect(untouched.requests).toEqual([]);

    const { fetchImpl, requests } = recorded([
      jsonResponse(deliveredOrder([LINE_A])),
      jsonResponse({ error: { code: "evidence_unavailable", message: "Screenshots are not accepted now", details: null } }, { status: 409 }),
    ]);
    const refused = await forwardClient(fetchImpl)
      .forwardDispute({
        ticket_id: "ticket-9",
        external_order_id: "shop-70",
        reason: "Banned",
        lines: [LINE_A],
        evidence: [createDisputeEvidence(PNG)],
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DatamollApiError);
    expect((refused as DatamollApiError).code).toBe("evidence_unavailable");
    expect(requests).toHaveLength(2);
  });
});
