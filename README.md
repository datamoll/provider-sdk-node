# Datamoll Provider SDK for Node.js

Official Node.js / TypeScript SDK for the Datamoll External Provider API.

This SDK is intended for partner backends only. Do not use it in browser
frontends because `X-Provider-Key` contains a secret.

## Status

`0.3.1` starter SDK. The public API surface maps to the current Datamoll
External OpenAPI contract and adds checkout-safe helpers:

- balance
- additive total, held, credit-limit, active-hold, and available balance fields
- categories
- catalog
- product details
- orders and order recovery
- polling helpers for catalog, orders, and balance transactions with adaptive
  rate-limit sleeps
- balance transactions
- disputes, plus one-call forwarding of buyer disputes (`forwardDispute()`)
  and a decision sync for cron jobs (`refreshDisputes()`)
- OpenAPI-derived request/response models
- typed API errors with `X-Request-ID`

Changes between versions, including what `0.2.0` started to reject, are listed in
`CHANGELOG.md`.

## Install

```bash
npm install @datamoll/provider-sdk
```

Requires Node.js 18 or newer. The package is published on npm as
[`@datamoll/provider-sdk`](https://www.npmjs.com/package/@datamoll/provider-sdk)
with provenance, so `npm audit signatures` can check where it was built.

Setups that point the `@datamoll` scope at the Datamoll docs host
(`@datamoll:registry=https://docs.datamollcore.com/npm/` in `.npmrc`) keep
working and keep receiving every version; archives with a `.sha256` file stay
at `https://docs.datamollcore.com/downloads/`. From `0.3.1` on, a version there
is the same file as on npm. To move to npm, remove that line from `.npmrc`.

## Usage

```ts
import { DatamollProviderClient } from "@datamoll/provider-sdk";

const datamoll = new DatamollProviderClient({
  apiKey: process.env.DATAMOLL_PROVIDER_API_KEY!,
  apiSecret: process.env.DATAMOLL_PROVIDER_API_SECRET!,
});

const catalog = await datamoll.listCatalog({ language: "en" });

const order = await datamoll.createOrderWithRecovery({
  product_id: 5,
  quantity: 1,
  external_order_id: "partner-order-10001",
});

console.log({
  orderId: order.data.order_id,
  status: order.data.status,
  requestId: order.requestId,
});
```

## Main Methods

Direct API wrappers:

- `getBalance()`
- `listCategories()`
- `listCatalog()`
- `getProduct(productId)`
- `createOrder(input)`
- `getOrder(orderId)`
- `getOrderByExternalId(externalOrderId)`
- `getOrderByIdempotency(idempotencyKey)`
- `listOrders(params)`
- `listTransactions(params)`
- `createDispute(input)`
- `listDisputes(params)`
- `getDispute(disputeId)`
- `getDisputeEvidence(disputeId, position)`
- `getDisputeReplyEvidence(disputeId, position)`

Checkout-safe helpers:

- `createOrderWithRecovery(input, options)`
- `waitForOrder(locator, options)`

Buyer dispute helpers:

- `forwardDispute(input, options)`
- `createDisputeEvidence(bytes)`
- `refreshDisputes(disputeIds, options)`
- `getDatamollDisputeLineOutcomes(dispute, lines)`
- `isFinalDatamollDispute(dispute)`
- `getDatamollDisputeIdFromTransaction(transaction)`

Polling helpers for cron/worker flows:

- `pollCatalog(params, options)`
- `pollOrders(params, options)`
- `pollTransactions(params, options)`

Error helpers:

- `isDatamollApiError(error)`
- `isRetryableDatamollError(error)`
- `getDatamollRequestId(error)`
- `getDatamollRetryAfterMs(error)`

OpenAPI-derived TypeScript models:

- `CreateOrderInput`
- `ProviderProduct`
- `ProviderOrder`
- `ProviderTransaction`
- `ProviderDispute`
- `ProviderDisputeItem`
- `DatamollSchema<"SchemaName">`
- `DatamollOpenApiComponents`
- `DatamollOpenApiOperations`

## Description Blocks and Order Archive

```ts
const catalog = await datamoll.listCatalog({ description: "product" });
const { description, faq, rules, refund_policy } = catalog.data.items[0] ?? {};
```

With `description: "product"` the product's `description` holds only the text
about the product, and `faq`, `rules` and `refund_policy` carry the
description blocks without their headings (`null` when the product has none).
The default `"full"` answers as before, without the three keys.
`createOrder()` and `createOrderWithRecovery()` pass `archive` and
`archive_fallback`, and the order carries `archive_url` when Datamoll
assembled the archive (see the Datamoll External guide). Since `0.3.0` the
TypeScript types know these fields.

## Safe Checkout Pattern

Always create partner-side local orders first and pass their stable id as
`external_order_id`. Use letters, digits, `-`, `_`, `.` or `:`: an id with `/`
cannot be looked up again, and an id with leading or trailing spaces is
trimmed by Datamoll, so the SDK rejects both. Ids that differ only in letter
case are the same order for Datamoll.

```ts
import { isDatamollApiError } from "@datamoll/provider-sdk";

try {
  const order = await datamoll.createOrderWithRecovery({
    product_id: product.datamollProductId,
    quantity: 1,
    external_order_id: `partner-order-${localOrder.id}`,
  });
  await deliverToBuyer(localOrder.id, order.data.items);
} catch (error) {
  if (!isDatamollApiError(error)) {
    throw error;
  }
  if (error.retryable) {
    // Not final: keep the order pending and call createOrderWithRecovery()
    // again later (for example from cron) with the same external_order_id.
    await markPending(localOrder.id, error.code, error.requestId);
  } else {
    // Final for this external_order_id; see the table below.
    await markFailed(localOrder.id, error.code, error.requestId);
  }
}
```

`createOrderWithRecovery()` returns only a delivered order
(`status=fulfilled`, `payment_status=paid`, with `items`). Along the way it:

- waits out HTTP `202 order_processing` and `503 order_processing_pending` by
  polling the same `external_order_id`, honoring `Retry-After`, for up to
  `processingTimeoutMs` (60 seconds by default);
- after a timeout or network failure first looks the order up, and repeats
  the original `POST /orders` with the same payload and idempotency key only
  when Datamoll does not know the order;
- after `429` repeats the `POST` after `Retry-After`, without a lookup;
- caps every pause, including a long `Retry-After`, by the time left.

What an error means (`error.code`; `error.retryable` and
`isRetryableDatamollError(error)` are true exactly for the rows that are not
final):

| Error | Final? | What to do |
| --- | --- | --- |
| `wait_timeout`, `order_processing` | No | The order is still being assembled, for example by a slow supplier. `error.details` holds the last status and the `requested_quantity` / `delivered_quantity` progress. Check again later with the same id. |
| `order_manual_review`, `order_result_unavailable` | No | A person has to look at the order. It may still complete or be rejected, possibly hours later. Check again later with the same id; contact Datamoll support with the request id if it stays there. |
| `timeout`, `network_error`, HTTP `429`, `5xx` (including `order_timeout` with `details.retry=same_idempotency_key`, `provider_busy`) | No | The result is unknown or the request was not processed. Retry later with the same id. |
| `order_timeout` with `details.retry=new_idempotency_key` | Yes | Datamoll stopped the purchase and will not charge it. This id is spent; buy again with a new id. |
| `order_rejected`, `order_failed` | Yes | The purchase failed after it was accepted; nothing was charged. `details.error_code` says why. |
| `insufficient_balance`, `out_of_stock`, `product_unavailable`, `product_not_found`, validation errors | Yes | Nothing was charged. The id stays rejected even after a top-up or restock: buy again with a new id, for example `partner-order-10001-2`. |
| `order_not_delivered` | Yes | Datamoll cancelled or refunded the order. Do not hand anything over. |
| `idempotency_mismatch` | Yes | Integration error: the id was already used with another product or quantity. Look the original order up before doing anything else. |

The lower-level methods do not interpret results: `createOrder()` throws
`202` as a retryable `order_processing` error, and `getOrder*()` /
`waitForOrder()` return a cancelled order as is. Do not rely on
`reused_existing`: an order recovered after a server-side timeout can come back
as `201` with `reused_existing=false`.

If an id keeps getting the same retryable answer for hours, contact Datamoll
support with the request id instead of retrying it forever. Never replace the
id of an order that may still complete with a new local order id or
idempotency key.

In a web request keep the whole wait short, for example
`{ processingTimeoutMs: 20_000 }`, and let a cron job finish pending orders:
web servers often cut requests after 30-60 seconds, and some supplier
deliveries take minutes. `processingIntervalMs` and `processingMaxAttempts`
tune the polling inside that time.

Do not log `order.data.items` in production logs. Delivered item lines are
customer secrets and should only be stored in the partner order-delivery path.

## Delegating Buyer Disputes

When a buyer opens a dispute on your storefront about goods you bought from
Datamoll, forward it with one call. Keep the `external_order_id` of the
Datamoll purchase on your sale record, and forward as soon as the buyer
complains: Datamoll accepts disputes for 24 hours after the order.

```ts
const result = await datamoll.forwardDispute({
  ticket_id: `ticket-${ticket.id}`,        // your id: visible ASCII, up to 200 characters
  external_order_id: sale.datamollOrderId, // or order_id: Datamoll's order id
  reason: ticket.buyerMessage,             // longer text is cut to 5000 characters
  lines: ticket.disputedLines,             // required; null disputes every line of the order
});

for (const row of result.lines) {
  await saveTicketLine(ticket.id, row.line, row.status, row.dispute_id);
}
```

What `forwardDispute()` takes care of:

- It reads the Datamoll order and sends only lines that belong to it, in the
  exact form Datamoll delivered them. The buyer's copy may differ in spaces,
  line breaks and field separators (`:`, `|`, `;`, `,`, tab, `----`); letter
  case must match, because passwords are case sensitive.
- It never sends an empty line list, which Datamoll would read as the whole
  order. `lines` is required: pass `lines: null` to dispute the whole order
  on purpose. A missing `lines` key, or any key other than `ticket_id`,
  `external_order_id`, `order_id`, `reason`, `lines` and `evidence`, is an error, so a
  typo such as `line` never disputes the whole order.
- Surrounding whitespace of `external_order_id` is stripped, as Datamoll
  strips it; the id must still be non-empty, without `/`, and at most 255
  characters.
- Lines that already have a Datamoll dispute or refund do not block the rest.
  They are reported, together with the dispute that holds them when Datamoll
  lists it.
- It is safe to repeat: one ticket never opens a second dispute for the same
  line. After a crash or a retryable error, call it again with the same
  arguments.
- A usual forward costs two requests. Orders of more than 1000 lines, or with
  very long lines, are sent in several requests, one dispute each. Every
  Datamoll SDK splits an order into the same requests, so forwards of one
  ticket from different SDKs meet the same disputes.

`result.outcome`:

| Outcome | Meaning |
|---|---|
| `opened` | At least one new Datamoll dispute; track `result.disputeIds()`. |
| `already_open` | Nothing new: the lines already sit in disputes of this ticket, which `disputeIds()` returns. |
| `not_forwarded` | Every matched line was refused: already disputed or refunded under another ticket, or not accepted. |
| `no_matching_lines` | No line belongs to this Datamoll order; nothing was sent. |
| `window_expired` | More than 24 hours passed since the order. Lines forwarded in time still show as `forwarded`. |
| `order_not_found` | Datamoll has no such order for your key. |
| `order_not_delivered` | The order is still processing, failed, or was cancelled and refunded. |

Line statuses: `forwarded`, `not_in_order`, `ambiguous` (the buyer's text fits
two delivered lines; send the exact line), `duplicate_line` (repeated in the
buyer's list), `already_disputed`, `already_refunded`, `not_accepted`,
`window_expired`. For `forwarded`, `already_disputed` and `already_refunded`,
`dispute_id` names the Datamoll dispute when it is known. `result.isForwarded()`
is true for `opened` and `already_open`, and `result.linesWithStatus(status)`
lists the lines with one status. `result.deadlineAt` is when the dispute window
closes.

Invalid arguments reject with a `TypeError` before any request. Network
errors, `429` and `5xx` reject with a `DatamollApiError` that
`isRetryableDatamollError()` accepts: queue the ticket and forward it again
later with the same arguments. Every dispute request carries its own derived
idempotency key, so `options.idempotencyKey` and `options.requestId` are not
used; `timeoutMs`, `headers` and `signal` apply to every request. See
`examples/forward-dispute.ts`.

### Screenshots

Up to 3 screenshots go with a dispute: PNG, JPEG or WebP, at most 2 MiB each.
Build each from the picture file's bytes with `createDisputeEvidence()` and
pass them as `evidence` to `forwardDispute()` or `createDispute()`:

```ts
import { createDisputeEvidence } from "@datamoll/provider-sdk";

const result = await datamoll.forwardDispute({
  ticket_id: `ticket-${ticket.id}`,
  external_order_id: sale.datamollOrderId,
  reason: ticket.buyerMessage,
  lines: ticket.disputedLines,
  evidence: ticket.screenshotFiles.map((bytes) => createDisputeEvidence(bytes)),
});
```

- Screenshots are checked before any request: more than 3, an empty file, a
  file above 2 MiB or anything but PNG, JPEG or WebP is a `TypeError`.
  Datamoll also refuses a side above 10000 px (`422 evidence_invalid`).
- Every Datamoll dispute the call opens carries them, and each request with
  them counts toward Datamoll's 60 disputes with screenshots an hour. A
  dispute Datamoll already has keeps its pictures: forwarding again never adds
  or replaces them.
- `409 evidence_unavailable` means Datamoll does not take screenshots now:
  forward again without `evidence`. `503 evidence_busy` is retryable.
- `evidence_count` and `reply_evidence_count` of a dispute say how many
  pictures can be downloaded: yours with `getDisputeEvidence(disputeId,
  position)`, the operator's (while the decision's reason is shown to you) with
  `getDisputeReplyEvidence(disputeId, position)`. Both resolve to
  `{ contentType, content }` with the bytes as a `Uint8Array`; show them to
  buyers only as a picture, never as HTML. Datamoll deletes the pictures 90
  days after the decision.

### Applying Datamoll decisions

A cron job follows the tracked disputes and settles each line with the buyer:

```ts
import { getDatamollDisputeLineOutcomes } from "@datamoll/provider-sdk";

// trackedLines: Map of Datamoll dispute id => the ticket lines forwarded into it
const state = await datamoll.refreshDisputes([...trackedLines.keys()]);
for (const [disputeId, dispute] of state.final) {
  for (const row of getDatamollDisputeLineOutcomes(dispute, trackedLines.get(disputeId) ?? [])) {
    if (row.status === "refunded") {
      await refundBuyer(disputeId, row.line, row.refund_amount);
    } else if (row.status === "rejected") {
      await explainRejection(disputeId, row.line, dispute.admin_reason);
    }
  }
}
```

`refreshDisputes()` reads the dispute list newest first, about one request per
100 disputes opened since the oldest tracked one, and returns `final`
(`resolved` or `rejected`) and `pending` as `Map`s keyed by dispute id in the
order the ids were given, `missing` (not listed for your key) and `unchecked`
(not reached within `maxPages`, 20 by default; check again on the next run).

Datamoll credits each refund to your balance as a `dispute_refund`
transaction; `getDatamollDisputeIdFromTransaction(transaction)` returns its
dispute id for ledger reconciliation. The Datamoll order stays `fulfilled` and
`paid` after a partial refund. See `examples/sync-disputes.ts`.

Dispute lines are credentials: keep them out of logs.

## Catalog Sync Pattern

For a cron/worker process, call polling helpers from the partner backend:

```ts
await datamoll.pollCatalog(
  { updated_since: lastSyncAt, limit: 100, language: "en" },
  {
    respectRateLimit: true,
    maxRateLimitRetries: 3,
    onItem: async (product) => {
      await upsertLocalProduct(product);
    },
    onCheckpoint: async (checkpoint) => {
      await saveSyncCheckpoint({
        lastRequestId: checkpoint.lastRequestId,
        pages: checkpoint.pages,
        items: checkpoint.items,
        startedAt: checkpoint.startedAt,
        finishedAt: checkpoint.finishedAt,
      });
    },
  },
);
```

The SDK handles keyset pagination through `after_id`, retries `429` pages by
sleeping for `Retry-After`, and can pause before the next page when
`RateLimit-Remaining` reaches the configured threshold. The returned
`DatamollPollResult` includes page/item counters, rate-limit retry/sleep
counters, `lastRequestId`, and `startedAt` / `finishedAt` timestamps for local
checkpoint storage. Datamoll API returns `Retry-After` on `429`; the SDK
60-second fallback is only for malformed intermediary/proxy responses.

`updated_since` is not a tombstone/delete feed. Use delta sync for frequent
updates, but also run a periodic full sync, for example every 6-24 hours, to
hide products that were disabled or removed from the partner catalog.
Use a 15-60 minute full sync interval only for small catalogs or stricter
stale-item removal requirements.

The scheduler, persistent sync state, distributed locks, and product table
mapping belong in the Starter Kit or partner backend because cron/PM2/Docker/
Kubernetes setup differs by project.

## Security Notes

- Keep `DATAMOLL_PROVIDER_API_KEY` and `DATAMOLL_PROVIDER_API_SECRET` only on a backend.
- The SDK rejects non-HTTPS `baseUrl` values unless `allowInsecureHttp` is set
  for localhost development.
- Extra request headers cannot override `X-Provider-Key`, `X-Request-ID`, or
  `User-Agent`.
- Polling has a `maxPagesPerCycle` guard, adaptive `Retry-After` handling, and
  `maxRateLimitSleepMs` / `maxRateLimitRetries` caps so worker loops do not run
  unbounded on malformed pagination or rate-limit responses.

## Local Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run pack:local
```

The types follow the public Datamoll External OpenAPI contract
(https://docs.datamollcore.com/datamoll-external/openapi.yaml); the repository keeps a copy in
`openapi/datamoll-external.yaml`. `npm run generate:types` rebuilds
`src/generated/openapi.ts` from it, and CI fails when the committed types
differ from the contract.

Releases are published to npm from a `vX.Y.Z` tag by the `Release` workflow.
