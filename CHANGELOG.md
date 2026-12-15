# Changelog

All notable changes to `@datamoll/provider-sdk` are tracked here.

This project follows Semantic Versioning. Before `1.0.0`, minor versions may
change beta APIs, but breaking changes are called out here.

## 0.3.2 - 2026-12-15

### Changed

- Published on npm by the GitHub `Release` workflow with npm provenance; the
  code is the same as `0.3.1`.
- `0.3.1` is no longer on npm; it stays on the Datamoll docs host unchanged.

## 0.3.1 - 2026-12-11

### Changed

- Published on npm as `@datamoll/provider-sdk`; the code is the same as
  `0.3.0`. The package now carries the MIT `LICENSE` and links to
  its source repository and issues.
- `0.3.0` stays on the Datamoll docs host unchanged; it is not on npm.

## 0.3.0 - 2026-12-10

### Added

- Dispute screenshots: `createDispute()` and `forwardDispute()` take up to 3
  pictures in `evidence`, each built with `createDisputeEvidence(bytes)` from a
  PNG, JPEG or WebP file of at most 2 MiB and checked before any request;
  `forwardDispute()` sends them with every dispute it opens. Disputes carry
  `evidence_count` and `reply_evidence_count`, and `getDisputeEvidence()` /
  `getDisputeReplyEvidence()` download the partner's and the operator's
  pictures as `{ contentType, content }`.
- `listCatalog()` and `getProduct()` accept `description: "product"`: the
  product's `description` is then only the text about the product, and the
  product carries `faq`, `rules` and `refund_policy`, the FAQ, rules and refund
  policy blocks of the description, each without its heading, or `null` when
  the product has none. The default `"full"` answers as before, without the
  three keys, so existing integrations see no change.
- Types for the order archive: `CreateOrderInput` accepts `archive` and
  `archive_fallback`, `ProviderOrder` carries `archive_url` and
  `ProviderProduct` carries `telegram_order_archive`.

0.2.0 already sends these parameters and returns these fields at runtime
(`createDispute()` also passes `evidence` through, while `forwardDispute()`
refuses the key);
only its TypeScript types do not know them, so TypeScript code that uses them
does not compile against 0.2.0.

## 0.2.0 - 2026-10-01

### Added

- `forwardDispute()`: one call forwards a buyer's dispute from the partner
  storefront to Datamoll. It sends only lines of the given order, in the exact
  delivered form (the buyer's copy may differ in spacing and field
  separators), isolates lines that already have a dispute or refund and names
  the dispute holding them, splits orders above 1000 lines or 192 KiB of lines
  into several requests, and is idempotent per ticket. It resolves to a
  `DatamollDisputeForwardResult` with one row per submitted line. `lines` is
  required (`null` disputes the whole order) and unknown keys are rejected, so
  a misspelled `lines` can never open a whole-order dispute; a padded
  `external_order_id` is trimmed, as Datamoll trims the ids it stores. Lines
  are split into requests by the same measure every Datamoll SDK uses, so the
  dispute ids match across SDKs. The dispute request names the order by the
  `order_id` just read, so an order bought with only an `Idempotency-Key` can
  be disputed too.
- `refreshDisputes()` for cron jobs (`DatamollDisputeRefreshResult`) and the
  helpers `getDatamollDisputeLineOutcomes()`, `isFinalDatamollDispute()` and
  `getDatamollDisputeIdFromTransaction()` to apply Datamoll decisions per line
  and match `dispute_refund` transactions.
- Types `ForwardDisputeInput`, `DatamollDisputeForwardLine`,
  `DatamollDisputeForwardOutcome`, `DatamollDisputeLineStatus`,
  `DatamollDisputeLineOutcome`, `RefreshDisputesOptions` and
  `ProviderDisputeItem`; examples `forward-dispute.ts` and `sync-disputes.ts`.

### Changed

These changes can reject input or results that 0.1.4 accepted.

- `createOrderWithRecovery()` follows the server's real outcomes, checked
  against Core:
  - a lookup that finds the order still processing (HTTP 202 or a
    not-yet-final order) is waited out instead of being returned or retried
    as a new `POST`, and `503 order_processing_pending` is waited out like
    `202`;
  - `wait_timeout` is retryable and its `details` carry the last status code,
    error code, order status and `requested_quantity` /
    `delivered_quantity`; `waitForOrder()` throws the same error;
  - `order_manual_review` and `order_result_unavailable` are reported at once
    and are retryable: the order may still complete later;
  - `503 order_timeout` with `details.retry=new_idempotency_key` is final and
    no longer repeated with the same id;
  - a cancelled or refunded order is thrown as `order_not_delivered` instead
    of being returned as a result;
  - every pause, including a long `Retry-After`, is capped by the time left,
    and a `429` answer to `POST` is retried without an order lookup.
- `isRetryableDatamollError()` is true exactly for results that are not final:
  it now also covers `order_processing_pending`, `order_manual_review`,
  `order_result_unavailable` and `wait_timeout`, and is false for
  `order_timeout` with `details.retry=new_idempotency_key`.
- `external_order_id` values with `/` (Datamoll cannot look them up) are
  rejected by `createOrderWithRecovery()` and `getOrderByExternalId()`, and
  `createOrder()` rejects leading or trailing whitespace (Datamoll trims it)
  before any request. A dispute idempotency key longer than 255 bytes is
  rejected.
- `createDispute()` now rejects before any request: both `order_id` and
  `external_order_id` (Datamoll used `order_id` and ignored the other) or
  neither, `items: []` (Datamoll disputes the whole order for it), a repeated
  line (Datamoll rejects the whole request) and a blank item or `reason` by
  Datamoll's rule, Unicode spaces included. Its limits follow Datamoll:
  `reason` up to 5000 characters and ids up to 255 characters (were bytes),
  items up to 65536 bytes (was 10000).
- A header value `fetch` cannot send now throws a `TypeError` naming the field
  before any request: characters above U+00FF (Cyrillic, CJK, Vietnamese),
  line breaks and other control characters in an idempotency key (explicit,
  or taken from `external_order_id` / `external_dispute_id`), `requestId`,
  custom header values, credentials or `userAgent`. Before, `fetch` failed and
  the SDK reported a retryable `network_error`, so such a call could be
  retried forever. Printable ASCII and U+0080 to U+00FF still go out as before.
- OpenAPI-derived types are regenerated from the current Datamoll External
  contract.

## 0.1.4 - 2026-08-04

- The balance response carries the additive `total_balance`, `held_balance`,
  `active_holds_count`, `credit_limit` and `available_balance` fields; the
  legacy `balance` stays.

## 0.1.3 - 2026-07-10

- `createOrderWithRecovery()` treats HTTP `202` with `code=order_processing`
  as accepted work and polls the same `external_order_id`, honoring
  `Retry-After`, until the order is final or the wait times out. `createOrder()`
  reports that answer as a retryable `DatamollApiError`; no helper creates a
  new idempotency key or repeats the purchase `POST`.

## 0.1.2 - 2026-05-23

- Polling helpers retry `429` pages inside the same cycle using `Retry-After`,
  can pause before the next page when `RateLimit-Remaining` reaches a
  threshold, and report rate-limit retry/sleep counters plus started/finished
  checkpoint timestamps.

## 0.1.1 - 2026-05-22

- Dispute create/list/get coverage, typed duplicate-dispute errors, stricter
  runtime validation of ids, lookups and payload bounds, and protected
  Datamoll headers.

## 0.1.0 - 2026-05-21

- First release: typed client for the Datamoll External Provider API with
  OpenAPI-derived models, `createOrderWithRecovery()`, `waitForOrder()`,
  catalog/order/transaction polling helpers, typed errors with the request
  id, and HTTPS-only base URLs outside local development.
