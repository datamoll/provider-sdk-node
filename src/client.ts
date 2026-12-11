import { DatamollDisputeForwardResult, isFinalDatamollDispute } from "./disputes.js";
import {
  DatamollApiError,
  getDatamollRetryAfterMs,
  isDatamollApiError,
  isRetryableDatamollError,
} from "./errors.js";
import {
  codePointCount,
  disputeId,
  disputeLineSize,
  index as indexDisputeLines,
  isBlank,
  isWellFormed,
  linesForPreview,
  match as matchDisputeLines,
  sortUtf8,
  stripWhitespace,
  utf8Length,
} from "./internal/dispute-lines.js";
import type { DisputeLineMatch } from "./internal/dispute-lines.js";
import { checkEvidence, IMAGE_TYPES, imageType, MAX_EVIDENCE } from "./internal/evidence.js";
import type { DisputeEvidence } from "./internal/evidence.js";
import type {
  CreateDisputeInput,
  CreateOrderInput,
  CreateOrderWithRecoveryOptions,
  DatamollApiResponse,
  DatamollClientOptions,
  DatamollDisputeEvidenceFile,
  DatamollDisputeForwardLine,
  DatamollDisputeForwardOrder,
  DatamollDisputeForwardOutcome,
  DatamollDisputeLineStatus,
  DatamollDisputeRefreshResult,
  DatamollPage,
  DatamollLanguage,
  DatamollPollOptions,
  DatamollPollResult,
  DatamollRateLimitInfo,
  DatamollRequestOptions,
  DatamollSleep,
  ForwardDisputeInput,
  GetProductParams,
  ListCatalogParams,
  ListCategoriesParams,
  ListDisputesParams,
  ListOrdersParams,
  ListTransactionsParams,
  MaybePromise,
  ProviderBalance,
  ProviderCatalog,
  ProviderCategoryList,
  ProviderDispute,
  ProviderDisputeList,
  ProviderOrder,
  ProviderOrderList,
  ProviderProduct,
  ProviderOrderSummary,
  ProviderTransaction,
  ProviderTransactionList,
  QueryValue,
  RefreshDisputesOptions,
  WaitForOrderInput,
  WaitForOrderOptions,
} from "./types.js";

const DEFAULT_BASE_URL = "https://datamollcore.com/api/v1/provider";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_USER_AGENT = "datamoll-provider-sdk-node/0.3.1";
const DEFAULT_MAX_PAGES_PER_CYCLE = 1_000;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_MAX_RATE_LIMIT_SLEEP_MS = 60_000;
const DEFAULT_RATE_LIMIT_RETRY_DELAY_MS = 60_000;
const DEFAULT_REFRESH_DISPUTES_MAX_PAGES = 20;
/** Datamoll accepts disputes for 24 hours after delivery. */
const DISPUTE_WINDOW_SECONDS = 86_400;
/** Clock skew allowance: only an order older than this is refused locally. */
const DISPUTE_WINDOW_GRACE_SECONDS = 300;
const DISPUTE_PAGE_SIZE = 100;
/** Pages of the dispute list read to find the disputes of one order. */
const DISPUTE_LIST_MAX_PAGES = 10;
/** Lines Datamoll accepts in one dispute. */
const DISPUTE_MAX_ITEMS = 1_000;
/** Line sizes (disputeLineSize) per request, under the API's 256 KiB request body limit. */
const DISPUTE_MAX_ITEM_BYTES = 196_608;
/** Lines one forwardDispute() call takes. */
const FORWARD_MAX_LINES = 10_000;
/** Longest credential line Datamoll accepts, in UTF-8 bytes. */
const DISPUTE_LINE_MAX_BYTES = 65_536;
const DISPUTE_REASON_MAX_CHARACTERS = 5_000;
const DISPUTE_EXTERNAL_ID_MAX_CHARACTERS = 255;
const DISPUTE_TICKET_MAX_BYTES = 200;
const DISPUTE_TICKET_PATTERN = /^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/;
const FORWARD_DISPUTE_KEYS: readonly string[] = ["ticket_id", "external_order_id", "order_id", "reason", "lines", "evidence"];

interface RequestParams extends DatamollRequestOptions {
  query?: Record<string, QueryValue> | undefined;
  body?: unknown;
  /** The answer is a dispute screenshot, not JSON. */
  image?: boolean;
}

export class DatamollProviderClient {
  private readonly baseUrl: string;
  private readonly providerKey: string;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly defaultLanguage: DatamollLanguage | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DatamollClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL, options.allowInsecureHttp ?? false);
    this.providerKey = resolveProviderKey(options);
    this.timeoutMs = normalizePositiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs");
    this.userAgent = normalizeNonEmptyString(options.userAgent ?? DEFAULT_USER_AGENT, "userAgent");
    requireHeaderValue(this.providerKey, options.providerKey !== undefined ? "providerKey" : "apiKey/apiSecret", "X-Provider-Key");
    requireHeaderValue(this.userAgent, "userAgent", "User-Agent");
    this.defaultLanguage = normalizeLanguage(options.defaultLanguage);
    this.fetchImpl = options.fetch ?? globalThis.fetch;

    if (typeof this.fetchImpl !== "function") {
      throw new TypeError("A fetch implementation is required. Use Node.js 18+ or pass options.fetch.");
    }
  }

  getBalance(options?: DatamollRequestOptions): Promise<DatamollApiResponse<ProviderBalance>> {
    return this.request("GET", "/balance", options);
  }

  listCategories(
    params: ListCategoriesParams = {},
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderCategoryList>> {
    return this.request("GET", "/categories", {
      ...options,
      query: withDefaultLanguage(params, this.defaultLanguage),
    });
  }

  listCatalog(
    params: ListCatalogParams = {},
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderCatalog>> {
    return this.request("GET", "/catalog", {
      ...options,
      query: withDefaultLanguage(params, this.defaultLanguage),
    });
  }

  getProduct(
    productId: number,
    params: GetProductParams = {},
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderProduct>> {
    const normalizedProductId = normalizePositiveIntegerInput(productId, "productId");

    return this.request("GET", `/products/${encodeURIComponent(String(normalizedProductId))}`, {
      ...options,
      query: withDefaultLanguage(params, this.defaultLanguage),
    });
  }

  listOrders(
    params: ListOrdersParams = {},
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderOrderList>> {
    return this.request("GET", "/orders", { ...options, query: params });
  }

  createOrder(input: CreateOrderInput, options?: DatamollRequestOptions): Promise<DatamollApiResponse<ProviderOrder>> {
    validateCreateOrderInput(input);
    if (options?.idempotencyKey === undefined && typeof input.external_order_id === "string") {
      requireHeaderValue(input.external_order_id, "external_order_id", "Idempotency-Key");
    }
    return this.request("POST", "/orders", {
      ...options,
      idempotencyKey: options?.idempotencyKey ?? input.external_order_id ?? undefined,
      body: input,
    });
  }

  /**
   * Creates an order and returns it only once it is delivered.
   *
   * HTTP 202 `order_processing`, and a lookup that finds the order still
   * processing, are waited out for up to `processingTimeoutMs`. Retryable errors
   * (`wait_timeout`, `order_manual_review`, network errors, 5xx) mean the order
   * may still complete: keep it pending and call again later with the same
   * `external_order_id`. Other errors are final for that id; nothing was charged
   * for it except on `idempotency_mismatch`. A cancelled or refunded order is
   * thrown as `order_not_delivered`.
   */
  async createOrderWithRecovery(
    input: CreateOrderInput,
    options: CreateOrderWithRecoveryOptions = {},
  ): Promise<DatamollApiResponse<ProviderOrder>> {
    const externalOrderId = requireNonEmptyString(input.external_order_id, "external_order_id");
    assertExternalOrderIdAddressable(externalOrderId);
    if (options.idempotencyKey === undefined) {
      requireHeaderValue(externalOrderId, "external_order_id", "Idempotency-Key");
    }
    const maxAttempts = normalizePositiveInteger(options.maxAttempts ?? 2, "maxAttempts");
    const retryDelayMs = normalizeNonNegativeInteger(options.retryDelayMs ?? 500, "retryDelayMs");
    const lookupDelayMs = normalizeNonNegativeInteger(options.lookupDelayMs ?? 0, "lookupDelayMs");
    const processingTimeoutMs = normalizeNonNegativeInteger(
      options.processingTimeoutMs ?? 60_000,
      "processingTimeoutMs",
    );
    const processingIntervalMs = normalizeNonNegativeInteger(
      options.processingIntervalMs ?? 3_000,
      "processingIntervalMs",
    );
    const processingMaxAttempts = options.processingMaxAttempts === undefined
      ? undefined
      : normalizePositiveInteger(options.processingMaxAttempts, "processingMaxAttempts");
    const sleep = options.sleep ?? defaultSleep;
    const processingOptions: WaitForOrderOptions = {
      ...toRequestOptions(options),
      totalTimeoutMs: processingTimeoutMs,
      intervalMs: processingIntervalMs,
      maxAttempts: processingMaxAttempts,
      sleep,
    };
    const locator: WaitForOrderInput = { external_order_id: externalOrderId };
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      throwIfAborted(options.signal);

      let response: DatamollApiResponse<ProviderOrder> | undefined;
      let processing: DatamollApiError | undefined;
      try {
        response = await this.createOrder(
          { ...input, external_order_id: externalOrderId },
          {
            ...toRequestOptions(options),
            idempotencyKey: options.idempotencyKey ?? externalOrderId,
          },
        );
      } catch (error) {
        if (isOrderProcessingError(error)) {
          processing = error;
        } else if (isOrderStalledError(error) || !isRetryableDatamollError(error)) {
          throw error;
        } else {
          lastError = error;
        }
      }

      if (processing) {
        return requireDelivered(await this.waitUntilOrderReady(locator, processingOptions, processing));
      }
      if (response) {
        return requireDelivered(await this.finalOrderOrWait(locator, processingOptions, response));
      }

      // A rate-limited POST never reached the purchase, so a lookup would only
      // spend quota.
      if (options.lookupAfterFailure !== false && !isRateLimitedError(lastError)) {
        if (lookupDelayMs > 0) {
          await sleep(lookupDelayMs, options.signal);
        }

        let recovered: DatamollApiResponse<ProviderOrder> | undefined;
        try {
          recovered = await this.getOrderByExternalId(externalOrderId, toRequestOptions(options));
        } catch (error) {
          if (isOrderProcessingError(error)) {
            processing = error;
          } else if (
            isOrderStalledError(error) ||
            (!isOrderNotFoundError(error) && !isRetryableDatamollError(error))
          ) {
            throw error;
          }
        }

        if (processing) {
          return requireDelivered(await this.waitUntilOrderReady(locator, processingOptions, processing));
        }
        if (recovered) {
          return requireDelivered(await this.finalOrderOrWait(locator, processingOptions, recovered));
        }
      }

      if (attempt < maxAttempts) {
        await sleep(resolveRetryDelayMs(lastError, retryDelayMs), options.signal);
      }
    }

    throw lastError;
  }

  getOrder(orderId: number, options?: DatamollRequestOptions): Promise<DatamollApiResponse<ProviderOrder>> {
    const normalizedOrderId = normalizePositiveIntegerInput(orderId, "orderId");

    return this.request("GET", `/orders/${encodeURIComponent(String(normalizedOrderId))}`, options);
  }

  getOrderByExternalId(
    externalOrderId: string,
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderOrder>> {
    const normalizedExternalOrderId = normalizeNonEmptyString(externalOrderId, "externalOrderId");
    assertExternalOrderIdAddressable(normalizedExternalOrderId);

    return this.request("GET", `/orders/by-external-id/${encodeURIComponent(normalizedExternalOrderId)}`, options);
  }

  getOrderByIdempotency(
    idempotencyKey: string,
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderOrder>> {
    const normalizedIdempotencyKey = normalizeNonEmptyString(idempotencyKey, "idempotencyKey");

    return this.request("GET", "/orders/by-idempotency", {
      ...options,
      query: { idempotency_key: normalizedIdempotencyKey },
    });
  }

  listTransactions(
    params: ListTransactionsParams = {},
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderTransactionList>> {
    return this.request("GET", "/transactions", { ...options, query: params });
  }

  createDispute(
    input: CreateDisputeInput,
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderDispute>> {
    validateCreateDisputeInput(input);
    const idempotencyKey = options?.idempotencyKey ?? input.external_dispute_id ?? undefined;
    if (options?.idempotencyKey === undefined && typeof idempotencyKey === "string") {
      requireHeaderValue(idempotencyKey, "external_dispute_id", "Idempotency-Key");
    }
    if (typeof idempotencyKey === "string" && byteLength(idempotencyKey) > 255) {
      throw new TypeError("Datamoll dispute idempotency key must be at most 255 bytes.");
    }
    return this.request("POST", "/disputes", {
      ...options,
      idempotencyKey,
      body: input,
    });
  }

  listDisputes(
    params: ListDisputesParams = {},
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderDisputeList>> {
    return this.request("GET", "/disputes", { ...options, query: params });
  }

  getDispute(disputeId: number, options?: DatamollRequestOptions): Promise<DatamollApiResponse<ProviderDispute>> {
    const normalizedDisputeId = normalizePositiveIntegerInput(disputeId, "disputeId");

    return this.request("GET", `/disputes/${encodeURIComponent(String(normalizedDisputeId))}`, options);
  }

  /**
   * One of your screenshots of a dispute (`1..evidence_count`). Show it to
   * buyers only as a picture, never as HTML.
   */
  getDisputeEvidence(
    disputeId: number,
    position: number,
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<DatamollDisputeEvidenceFile>> {
    return this.readEvidence("evidence", disputeId, position, options);
  }

  /**
   * One of the operator's screenshots of the decision
   * (`1..reply_evidence_count`), available while the decision's reason is
   * shown to you (`admin_reason` is not null). Show it to buyers only as a
   * picture, never as HTML.
   */
  getDisputeReplyEvidence(
    disputeId: number,
    position: number,
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<DatamollDisputeEvidenceFile>> {
    return this.readEvidence("reply-evidence", disputeId, position, options);
  }

  /**
   * Forwards a buyer's complaint about Datamoll goods to Datamoll as one or
   * more disputes, so a partner storefront can hand its disputes over from a
   * single call.
   *
   * - `ticket_id` (required): the partner's own dispute or ticket id, up to 200
   *   visible ASCII characters. Forwarding the same ticket again is safe: lines
   *   already forwarded under it come back as `forwarded`, with their dispute,
   *   and nothing is opened twice.
   * - `external_order_id` or `order_id` (exactly one): the Datamoll order the
   *   goods came from. Surrounding whitespace of `external_order_id` is
   *   stripped, as Datamoll strips it.
   * - `reason` (required): the buyer's complaint; text beyond 5000 characters
   *   is cut off.
   * - `lines` (required): the disputed credential lines as the buyer or the
   *   storefront has them, at most 10000. Spacing and field separators may
   *   differ from the delivered text; lines from other orders or suppliers are
   *   skipped. Pass `null` to dispute every line of the order.
   * - `evidence` (optional): up to 3 screenshots, each built with
   *   `createDisputeEvidence()`. Every Datamoll dispute this call opens carries
   *   them; each request with them counts toward Datamoll's 60 disputes with
   *   screenshots an hour. A dispute Datamoll already has keeps its pictures:
   *   forwarding again never adds or replaces them.
   *
   * A missing `lines` key or any other key rejects, so a typo such as `line`
   * never disputes the whole order. Lines that already have a Datamoll dispute
   * or refund are reported instead of blocking the rest. Invalid arguments
   * reject with a `TypeError` before any request. Retryable errors (network,
   * 429, 5xx) reject with a `DatamollApiError`; calling again with the same
   * arguments continues where the previous call stopped. Every dispute request
   * carries its own derived idempotency key and request id, so
   * `options.idempotencyKey` and `options.requestId` are not used.
   */
  async forwardDispute(
    input: ForwardDisputeInput,
    options: DatamollRequestOptions = {},
  ): Promise<DatamollDisputeForwardResult> {
    if (!isRecord(input)) {
      throw new TypeError("Datamoll dispute request must be an object.");
    }
    const unknownKeys = Object.keys(input).filter((key) => !FORWARD_DISPUTE_KEYS.includes(key));
    if (unknownKeys.length > 0) {
      throw new TypeError(
        `Unknown dispute request keys: ${unknownKeys.join(", ")}. Allowed: ${FORWARD_DISPUTE_KEYS.join(", ")}.`,
      );
    }
    const ticketId = normalizeNonEmptyString(input.ticket_id, "ticket_id");
    if (utf8Length(ticketId) > DISPUTE_TICKET_MAX_BYTES || !DISPUTE_TICKET_PATTERN.test(ticketId)) {
      throw new TypeError(
        "ticket_id must be at most 200 visible ASCII characters without leading or trailing spaces.",
      );
    }
    const reason = disputeReason(input.reason);
    const reference = disputeOrderReference(input);
    const lines = forwardDisputeLines(input);
    const evidence = checkEvidence(input.evidence);
    // Reads carry no idempotency key or fixed request id.
    const readOptions: DatamollRequestOptions = {
      timeoutMs: options.timeoutMs,
      headers: options.headers,
      signal: options.signal,
    };

    throwIfAborted(options.signal);
    let orderResponse: DatamollApiResponse<ProviderOrder>;
    try {
      orderResponse = "order_id" in reference
        ? await this.getOrder(reference.order_id, readOptions)
        : await this.getOrderByExternalId(reference.external_order_id, readOptions);
    } catch (error) {
      if (isOrderNotFoundError(error)) {
        return forwardResult("order_not_found", lines ?? [], null, [error.requestId]);
      }
      if (isOrderProcessingError(error) || isOrderStalledError(error) || isOrderFailedError(error)) {
        return forwardResult("order_not_delivered", lines ?? [], null, [error.requestId]);
      }
      throw error;
    }

    if (!isRecord(orderResponse.data)) {
      throw invalidOrderResponse(orderResponse);
    }
    const order: Record<string, unknown> = orderResponse.data;
    const orderSummary: DatamollDisputeForwardOrder = {
      order_id: isInteger(order.order_id) ? order.order_id : null,
      external_order_id: typeof order.external_order_id === "string" ? order.external_order_id : null,
      created_at: typeof order.created_at === "string" ? order.created_at : null,
    };
    const orderLines = [
      ...new Set(
        (Array.isArray(order.items) ? order.items : []).filter(
          (item): item is string => typeof item === "string" && !isBlank(item),
        ),
      ),
    ];
    const delivered =
      order.status === "fulfilled" && (order.payment_status ?? "paid") === "paid" && orderLines.length > 0;
    if (!delivered) {
      return forwardResult("order_not_delivered", lines ?? [], orderSummary, [orderResponse.requestId]);
    }

    const orderCreatedAt = utcSeconds(orderSummary.created_at);
    const deadlineAt = orderCreatedAt !== null ? isoSeconds(orderCreatedAt + DISPUTE_WINDOW_SECONDS) : null;
    const report: DisputeLineMatch[] = lines === null
      ? orderLines.map((line) => ({ line, status: "matched", matched: line }))
      : matchDisputeLines(lines, orderLines);
    const candidates = sortUtf8(report.flatMap((row) => (row.matched === null ? [] : [row.matched])));
    if (candidates.length === 0) {
      return new DatamollDisputeForwardResult({
        outcome: "no_matching_lines",
        disputes: [],
        lines: report.map((row) => ({ line: row.line, status: unmatchedLineStatus(row), dispute_id: null })),
        order: orderSummary,
        deadlineAt,
        requestIds: requestIdList([orderResponse.requestId]),
      });
    }

    const state: ForwardState = {
      disputes: new Map(),
      created: false,
      lineStatus: new Map(),
      lineDispute: new Map(),
      // Past the window (with a margin for clock skew) nothing is sent.
      windowExpired:
        orderCreatedAt !== null &&
        Math.floor(Date.now() / 1000) > orderCreatedAt + DISPUTE_WINDOW_SECONDS + DISPUTE_WINDOW_GRACE_SECONDS,
      deadlineAt,
      requestIds: [orderResponse.requestId],
    };
    // Name the order by the id Datamoll just returned: the lookup by
    // external_order_id also finds an order created with only an
    // Idempotency-Key, while POST /disputes matches external_order_id alone.
    const orderReference: DisputeOrderReference =
      orderSummary.order_id !== null ? { order_id: orderSummary.order_id } : reference;
    const dispatch: DisputeDispatch = {
      reference: orderReference,
      ticketId,
      reason,
      evidence: evidence !== null && evidence.length > 0 ? evidence : null,
      options,
    };

    // The usual case costs one request per 1000 lines.
    const conflicts: Array<[string[], DisputeConflict]> = [];
    for (const chunk of disputeChunks(candidates)) {
      if (state.windowExpired) {
        break;
      }
      const conflict = await this.sendDisputeSet(dispatch, chunk, state);
      if (conflict !== null && conflict.code !== "dispute_window_expired") {
        conflicts.push([chunk, conflict]);
      }
    }

    // Datamoll refused some lines, or the window is over: only now is it worth
    // reading which lines it already holds, and under which dispute.
    if (unresolvedLines(candidates, state).length > 0) {
      const known = orderSummary.order_id !== null
        ? disputedLines(
            await this.orderDisputes(orderSummary.order_id, orderCreatedAt, readOptions, state.requestIds),
            orderLines,
            ticketId,
          )
        : new Map<string, KnownDisputeLine>();
      for (const line of unresolvedLines(candidates, state)) {
        const holder = known.get(line);
        if (holder === undefined) {
          continue;
        }
        state.lineDispute.set(line, holder.disputeId);
        if (holder.own) {
          state.lineStatus.set(line, "forwarded");
          state.disputes.set(holder.disputeId, holder.dispute);
        } else {
          state.lineStatus.set(line, holder.refunded ? "already_refunded" : "already_disputed");
        }
      }
      for (const [chunk, conflict] of conflicts) {
        const rest = unresolvedLines(chunk, state);
        if (rest.length > 0) {
          // Nothing learned about this set: split it without sending it again.
          await this.forwardDisputeSet(dispatch, rest, state, rest.length === chunk.length ? conflict : null);
        }
      }
      for (const line of unresolvedLines(candidates, state)) {
        state.lineStatus.set(line, state.windowExpired ? "window_expired" : "not_accepted");
      }
    }

    const rows = report.map((row): DatamollDisputeForwardLine => {
      if (row.matched === null) {
        return { line: row.line, status: unmatchedLineStatus(row), dispute_id: null };
      }

      return {
        line: row.line,
        status: state.lineStatus.get(row.matched) ?? "not_accepted",
        dispute_id: state.lineDispute.get(row.matched) ?? null,
      };
    });

    let outcome: DatamollDisputeForwardOutcome;
    if (state.created) {
      outcome = "opened";
    } else if (state.disputes.size > 0) {
      outcome = "already_open";
    } else if (state.windowExpired) {
      outcome = "window_expired";
    } else {
      outcome = "not_forwarded";
    }

    return new DatamollDisputeForwardResult({
      outcome,
      disputes: [...state.disputes.values()],
      lines: rows,
      order: orderSummary,
      deadlineAt: state.deadlineAt,
      requestIds: requestIdList(state.requestIds),
    });
  }

  /**
   * Current state of disputes the partner tracks, for a cron job. Lists
   * disputes newest first and stops once every tracked id is found or a whole
   * page is older than the oldest tracked id, so it costs about one request per
   * 100 disputes opened since then. `options.maxPages` (default 20) caps the
   * pages read; ids not reached come back as `unchecked`.
   */
  async refreshDisputes(
    disputeIds: readonly number[],
    options: RefreshDisputesOptions = {},
  ): Promise<DatamollDisputeRefreshResult> {
    const maxPages = normalizePositiveInteger(options.maxPages ?? DEFAULT_REFRESH_DISPUTES_MAX_PAGES, "maxPages");
    if (!Array.isArray(disputeIds)) {
      throw new TypeError("disputeIds must be an array of positive integers.");
    }
    const wanted = new Set<number>();
    for (const disputeId of disputeIds) {
      if (!isInteger(disputeId) || disputeId < 1) {
        throw new TypeError("disputeIds must be positive integers.");
      }
      wanted.add(disputeId);
    }
    const result: DatamollDisputeRefreshResult = {
      final: new Map(),
      pending: new Map(),
      missing: [],
      unchecked: [],
      requestIds: [],
    };
    if (wanted.size === 0) {
      return result;
    }

    let oldestWanted = Number.POSITIVE_INFINITY;
    for (const disputeId of wanted) {
      oldestWanted = Math.min(oldestWanted, disputeId);
    }
    const requestOptions = toRequestOptions(options);
    const found = new Map<number, ProviderDispute>();
    const requestIds: Array<string | null> = [];
    let scanComplete = false;
    for (let page = 1; page <= maxPages; page += 1) {
      throwIfAborted(options.signal);
      const response = await this.listDisputes({ page, size: DISPUTE_PAGE_SIZE }, requestOptions);
      requestIds.push(response.requestId);
      const items = disputeListItems(response);

      // Datamoll lists by creation time, so ids of disputes opened in the same
      // second may come out of order: only a page that is entirely older than
      // the oldest tracked id proves it is not further down.
      let newestOnPage: number | null = null;
      for (const dispute of items) {
        if (!isRecord(dispute) || !isInteger(dispute.id)) {
          continue;
        }
        newestOnPage = newestOnPage === null ? dispute.id : Math.max(newestOnPage, dispute.id);
        if (wanted.has(dispute.id)) {
          found.set(dispute.id, dispute as ProviderDispute);
        }
      }

      const total = disputeListTotal(response);
      if (
        found.size === wanted.size ||
        (newestOnPage !== null && newestOnPage < oldestWanted) ||
        items.length < DISPUTE_PAGE_SIZE ||
        (total !== null && page * DISPUTE_PAGE_SIZE >= total)
      ) {
        scanComplete = true;
        break;
      }
    }

    for (const disputeId of wanted) {
      const dispute = found.get(disputeId);
      if (dispute === undefined) {
        (scanComplete ? result.missing : result.unchecked).push(disputeId);
      } else if (isFinalDatamollDispute(dispute)) {
        result.final.set(disputeId, dispute);
      } else {
        result.pending.set(disputeId, dispute);
      }
    }
    result.requestIds = requestIdList(requestIds);

    return result;
  }

  /**
   * Polls one order until it is final. Throws a retryable `wait_timeout` error
   * when it is still not final after `totalTimeoutMs` or `maxAttempts`
   * lookups; its `details` describe the last observation.
   */
  waitForOrder(
    locator: WaitForOrderInput,
    options: WaitForOrderOptions = {},
  ): Promise<DatamollApiResponse<ProviderOrder>> {
    return this.waitUntilOrderReady(locator, options, undefined);
  }

  pollCatalog(
    params: ListCatalogParams = {},
    options: DatamollPollOptions<ProviderCatalog, ProviderProduct> = {},
  ): Promise<DatamollPollResult> {
    return this.pollPaginated(params, options, (query, requestOptions) =>
      this.listCatalog(query as ListCatalogParams, requestOptions),
    );
  }

  pollOrders(
    params: ListOrdersParams = {},
    options: DatamollPollOptions<ProviderOrderList, ProviderOrderSummary> = {},
  ): Promise<DatamollPollResult> {
    return this.pollPaginated(params, options, (query, requestOptions) =>
      this.listOrders(query as ListOrdersParams, requestOptions),
    );
  }

  pollTransactions(
    params: ListTransactionsParams = {},
    options: DatamollPollOptions<ProviderTransactionList, ProviderTransaction> = {},
  ): Promise<DatamollPollResult> {
    return this.pollPaginated(params, options, (query, requestOptions) =>
      this.listTransactions(query as ListTransactionsParams, requestOptions),
    );
  }

  private readEvidence(
    kind: "evidence" | "reply-evidence",
    disputeId: number,
    position: number,
    options?: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<DatamollDisputeEvidenceFile>> {
    const normalizedDisputeId = normalizePositiveIntegerInput(disputeId, "disputeId");
    const normalizedPosition = normalizePositiveIntegerInput(position, "position");
    if (normalizedPosition > MAX_EVIDENCE) {
      throw new TypeError("position must be 1, 2 or 3.");
    }

    return this.request(
      "GET",
      `/disputes/${encodeURIComponent(String(normalizedDisputeId))}/${kind}/${normalizedPosition}`,
      { ...options, image: true },
    );
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    params: RequestParams = {},
  ): Promise<DatamollApiResponse<T>> {
    const requestId = normalizeOptionalNonEmptyString(params.requestId, "requestId") ?? createRequestId();
    const idempotencyKey = normalizeOptionalNonEmptyString(params.idempotencyKey, "idempotencyKey");
    requireHeaderValue(requestId, "requestId", "X-Request-ID");
    if (idempotencyKey !== undefined) {
      requireHeaderValue(idempotencyKey, "idempotencyKey", "Idempotency-Key");
    }
    const headers = buildHeaders({
      providerKey: this.providerKey,
      userAgent: this.userAgent,
      requestId,
      idempotencyKey,
      hasBody: params.body !== undefined,
      extra: params.headers,
      accept: params.image === true ? `${IMAGE_TYPES.join(", ")}, application/json` : "application/json",
    });
    const url = buildUrl(this.baseUrl, path, params.query);
    const timeoutMs = normalizePositiveInteger(params.timeoutMs ?? this.timeoutMs, "timeoutMs");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const abortListener = () => controller.abort();

    params.signal?.addEventListener("abort", abortListener, { once: true });

    try {
      const requestInit: RequestInit = {
        method,
        headers,
        signal: controller.signal,
      };

      if (params.body !== undefined) {
        requestInit.body = JSON.stringify(params.body);
      }

      const response = await this.fetchImpl(url, requestInit);
      const responseRequestId = response.headers.get("x-request-id") ?? requestId;

      if (params.image === true && response.ok) {
        return (await readEvidenceResponse(response, responseRequestId)) as DatamollApiResponse<T>;
      }

      const payload = await readJson(response);

      if (!response.ok || isOrderProcessingResponse(response.status, payload)) {
        throw buildApiError(response.status, responseRequestId, payload, response.headers);
      }

      return {
        data: payload as T,
        status: response.status,
        requestId: responseRequestId,
        rateLimit: readRateLimit(response.headers),
      };
    } catch (error) {
      if (error instanceof DatamollApiError) {
        throw error;
      }

      throw new DatamollApiError({
        status: 0,
        code: controller.signal.aborted ? "timeout" : "network_error",
        message: controller.signal.aborted ? `Datamoll request timed out after ${timeoutMs}ms` : "Datamoll network request failed",
        requestId,
        cause: error,
      });
    } finally {
      clearTimeout(timeout);
      params.signal?.removeEventListener("abort", abortListener);
    }
  }

  /** Returns a final order as is; waits out an order that is still processing. */
  private async finalOrderOrWait(
    locator: WaitForOrderInput,
    options: WaitForOrderOptions,
    response: DatamollApiResponse<ProviderOrder>,
  ): Promise<DatamollApiResponse<ProviderOrder>> {
    if (!isRecord(response.data)) {
      throw invalidOrderResponse(response);
    }
    if (isOrderReady(response.data)) {
      return response;
    }

    return this.waitUntilOrderReady(locator, options, undefined, response);
  }

  /**
   * The one polling loop behind waitForOrder() and the processing phase of
   * createOrderWithRecovery(). Every pause, including a long Retry-After, is
   * capped by the time left, so the whole wait stays within totalTimeoutMs
   * plus one lookup.
   */
  private async waitUntilOrderReady(
    locator: WaitForOrderInput,
    options: WaitForOrderOptions,
    processing: DatamollApiError | undefined,
    notReady?: DatamollApiResponse<ProviderOrder>,
  ): Promise<DatamollApiResponse<ProviderOrder>> {
    assertSingleOrderLocator(locator);

    const totalTimeoutMs = normalizeNonNegativeInteger(options.totalTimeoutMs ?? 60_000, "totalTimeoutMs");
    const intervalMs = normalizeNonNegativeInteger(options.intervalMs ?? 3_000, "intervalMs");
    const maxAttempts = options.maxAttempts === undefined ? Number.POSITIVE_INFINITY : normalizePositiveInteger(options.maxAttempts, "maxAttempts");
    const sleep = options.sleep ?? defaultSleep;
    const isReady = options.isReady ?? isOrderReady;
    const deadline = Date.now() + totalTimeoutMs;
    let lastError: DatamollApiError | undefined = processing;
    let lastResponse: DatamollApiResponse<ProviderOrder> | undefined = notReady;
    let nextDelayMs = processing ? resolveRetryDelayMs(processing, intervalMs) : notReady ? intervalMs : 0;
    let attempts = 0;

    for (;;) {
      throwIfAborted(options.signal);
      const delayMs = Math.min(nextDelayMs, Math.max(0, deadline - Date.now()));
      if (delayMs > 0) {
        await sleep(delayMs, options.signal);
      }

      attempts += 1;
      try {
        const response = await this.getOrderByLocator(locator, options);
        if (!isRecord(response.data)) {
          throw invalidOrderResponse(response);
        }
        if (isReady(response.data)) {
          return response;
        }

        lastResponse = response;
        lastError = undefined;
        nextDelayMs = intervalMs;
      } catch (error) {
        // Manual review is not final, but it will not resolve within a
        // polling window either, so report it at once.
        if (
          !(error instanceof DatamollApiError) ||
          isOrderStalledError(error) ||
          (!isOrderNotFoundError(error) && !isRetryableDatamollError(error))
        ) {
          throw error;
        }

        lastError = error;
        nextDelayMs = resolveRetryDelayMs(error, intervalMs);
      }

      if (attempts >= maxAttempts || Date.now() >= deadline) {
        break;
      }
    }

    throw waitTimeoutError(locator, attempts, lastError, lastResponse);
  }

  private getOrderByLocator(
    locator: WaitForOrderInput,
    options: DatamollRequestOptions,
  ): Promise<DatamollApiResponse<ProviderOrder>> {
    const requestOptions = toRequestOptions(options);

    if (locator.order_id !== undefined) {
      return this.getOrder(locator.order_id, requestOptions);
    }

    if (locator.external_order_id !== undefined) {
      return this.getOrderByExternalId(locator.external_order_id, requestOptions);
    }

    return this.getOrderByIdempotency(locator.idempotency_key as string, requestOptions);
  }

  /**
   * One dispute request for one set of lines. Returns null when Datamoll opened
   * the dispute or returned the one it already had for this set; otherwise why
   * it refused the set, with how many of its lines caused that when Datamoll
   * says so.
   */
  private async sendDisputeSet(
    dispatch: DisputeDispatch,
    set: string[],
    state: ForwardState,
  ): Promise<DisputeConflict | null> {
    throwIfAborted(dispatch.options.signal);
    const disputeKey = disputeId(dispatch.ticketId, set);
    let response: DatamollApiResponse<ProviderDispute>;
    try {
      response = await this.createDispute(
        {
          ...dispatch.reference,
          external_dispute_id: disputeKey,
          reason: dispatch.reason,
          items: set,
          ...(dispatch.evidence !== null ? { evidence: dispatch.evidence } : {}),
        },
        {
          idempotencyKey: disputeKey,
          timeoutMs: dispatch.options.timeoutMs,
          headers: dispatch.options.headers,
          signal: dispatch.options.signal,
        },
      );
    } catch (error) {
      if (!(error instanceof DatamollApiError)) {
        throw error;
      }
      state.requestIds.push(error.requestId);
      const details = isRecord(error.details) ? error.details : {};
      switch (error.code) {
        case "dispute_window_expired":
          state.windowExpired = true;
          if (typeof details.deadline_at === "string") {
            state.deadlineAt = details.deadline_at;
          }
          return { code: "dispute_window_expired", count: null };
        case "duplicate_dispute_account":
        case "duplicate_pending_dispute":
        case "account_already_refunded":
          return { code: error.code, count: isInteger(details.count) ? details.count : null };
        case "account_not_found":
          return { code: "account_not_found", count: isInteger(details.unmatched_count) ? details.unmatched_count : null };
      }
      throw error;
    }

    state.requestIds.push(response.requestId);
    const dispute: unknown = response.data;
    if (!isRecord(dispute) || !isInteger(dispute.id)) {
      throw invalidResponse("Datamoll dispute response must contain an id", response);
    }
    state.disputes.set(dispute.id, dispute as ProviderDispute);
    if (response.status === 201 && dispute.reused_existing !== true) {
      state.created = true;
    }
    for (const line of set) {
      state.lineStatus.set(line, "forwarded");
      state.lineDispute.set(line, dispute.id);
    }

    return null;
  }

  /**
   * Sends a set of lines Datamoll may partly refuse. A refusal only says how
   * many lines caused it, so the set is split in halves until they are isolated
   * and the other lines still reach Datamoll. The split is deterministic, which
   * keeps repeated forwards idempotent. `knownConflict` is the refusal this
   * exact set already got, so it is not sent again.
   */
  private async forwardDisputeSet(
    dispatch: DisputeDispatch,
    set: string[],
    state: ForwardState,
    knownConflict: DisputeConflict | null = null,
  ): Promise<void> {
    const conflict: DisputeConflict | null = state.windowExpired
      ? { code: "dispute_window_expired", count: null }
      : knownConflict ?? (await this.sendDisputeSet(dispatch, set, state));
    if (conflict === null) {
      return;
    }

    if (set.length === 1 || conflict.code === "dispute_window_expired" || conflict.count === set.length) {
      for (const line of set) {
        state.lineStatus.set(line, CONFLICT_LINE_STATUS[conflict.code]);
      }
      return;
    }

    const half = Math.ceil(set.length / 2);
    await this.forwardDisputeSet(dispatch, set.slice(0, half), state);
    await this.forwardDisputeSet(dispatch, set.slice(half), state);
  }

  /**
   * The partner's Datamoll disputes on one order. A dispute can only follow its
   * order, so the list (newest first) is read back to the order's creation, at
   * most DISPUTE_LIST_MAX_PAGES pages.
   */
  private async orderDisputes(
    orderId: number,
    orderCreatedAt: number | null,
    options: DatamollRequestOptions,
    requestIds: Array<string | null>,
  ): Promise<Array<Record<string, unknown>>> {
    const found: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= DISPUTE_LIST_MAX_PAGES; page += 1) {
      throwIfAborted(options.signal);
      const response = await this.listDisputes({ page, size: DISPUTE_PAGE_SIZE }, options);
      requestIds.push(response.requestId);
      const items = disputeListItems(response);

      let reachesOrder = false;
      for (const dispute of items) {
        if (!isRecord(dispute)) {
          continue;
        }
        if (dispute.order_id === orderId) {
          found.push(dispute);
        }
        const createdAt = utcSeconds(dispute.created_at);
        // Timestamps are whole seconds: allow for rounding.
        if (orderCreatedAt === null || createdAt === null || createdAt >= orderCreatedAt - 2) {
          reachesOrder = true;
        }
      }

      const total = disputeListTotal(response);
      if (
        !reachesOrder ||
        items.length < DISPUTE_PAGE_SIZE ||
        (total !== null && page * DISPUTE_PAGE_SIZE >= total)
      ) {
        break;
      }
    }

    return found;
  }

  private async pollPaginated<TPage extends DatamollPage<TItem>, TItem>(
    params: Record<string, QueryValue>,
    options: DatamollPollOptions<TPage, TItem>,
    listPage: (query: Record<string, QueryValue>, options: DatamollRequestOptions) => Promise<DatamollApiResponse<TPage>>,
  ): Promise<DatamollPollResult> {
    const maxCycles = normalizePositiveInteger(options.maxCycles ?? 1, "maxCycles");
    const maxPagesPerCycle = normalizePositiveInteger(
      options.maxPagesPerCycle ?? DEFAULT_MAX_PAGES_PER_CYCLE,
      "maxPagesPerCycle",
    );
    const intervalMs = normalizeNonNegativeInteger(options.intervalMs ?? 0, "intervalMs");
    const respectRateLimit = options.respectRateLimit !== false;
    const maxRateLimitRetries = normalizeNonNegativeInteger(
      options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES,
      "maxRateLimitRetries",
    );
    const maxRateLimitSleepMs = normalizeNonNegativeInteger(
      options.maxRateLimitSleepMs ?? DEFAULT_MAX_RATE_LIMIT_SLEEP_MS,
      "maxRateLimitSleepMs",
    );
    const rateLimitMinRemaining = normalizeNonNegativeInteger(
      options.rateLimitMinRemaining ?? 0,
      "rateLimitMinRemaining",
    );
    const sleep = options.sleep ?? defaultSleep;
    const result: DatamollPollResult = {
      startedAt: new Date().toISOString(),
      finishedAt: null,
      cycles: 0,
      pages: 0,
      items: 0,
      lastRequestId: null,
      nextAfterId: null,
      stoppedBySignal: false,
      stoppedReason: null,
      rateLimitRetries: 0,
      rateLimitSleeps: 0,
      rateLimitSleepMs: 0,
    };

    for (let cycle = 0; cycle < maxCycles; cycle += 1) {
      if (options.signal?.aborted) {
        result.stoppedBySignal = true;
        break;
      }

      let query: Record<string, QueryValue> = { ...params };

      let reachedEnd = false;

      for (let pageIndex = 0; pageIndex < maxPagesPerCycle; pageIndex += 1) {
        throwIfAborted(options.signal);

        let page: DatamollApiResponse<TPage>;

        while (true) {
          try {
            page = await listPage(query, toRequestOptions(options));
            break;
          } catch (error) {
            if (!shouldRetryRateLimit(error, respectRateLimit) || result.rateLimitRetries >= maxRateLimitRetries) {
              throw error;
            }

            const delayMs = getDatamollRetryAfterMs(error, DEFAULT_RATE_LIMIT_RETRY_DELAY_MS);
            if (delayMs > maxRateLimitSleepMs) {
              throw error;
            }

            result.rateLimitRetries += 1;
            await waitForPollRateLimit({
              result,
              reason: "retry-after",
              delayMs,
              attempt: result.rateLimitRetries,
              requestId: error.requestId,
              rateLimit: null,
              error,
              onRateLimit: options.onRateLimit,
              sleep,
              signal: options.signal,
            });
          }
        }

        assertPage(page);
        result.pages += 1;
        result.lastRequestId = page.requestId;
        await options.onPage?.(page);

        for (const item of page.data.items) {
          result.items += 1;
          await options.onItem?.(item, page);
        }

        const nextAfterId = normalizeNullableInteger(page.data.next_after_id);
        result.nextAfterId = nextAfterId;

        if (page.data.has_more === true && nextAfterId === null) {
          throw new DatamollApiError({
            status: 0,
            code: "invalid_response",
            message: "Datamoll paginated response has_more=true requires next_after_id",
            requestId: page.requestId,
            responseBody: page.data,
          });
        }

        await options.onCheckpoint?.(result, page);

        if (page.data.has_more !== true) {
          reachedEnd = true;
          break;
        }

        query = { ...query, after_id: nextAfterId };

        if (respectRateLimit) {
          const delayMs = getRateLimitResetDelayMs(page.rateLimit, rateLimitMinRemaining);
          if (delayMs !== null) {
            if (delayMs > maxRateLimitSleepMs) {
              throw new DatamollApiError({
                status: 0,
                code: "rate_limit_sleep_exceeded",
                message: `Datamoll polling rate-limit reset delay ${delayMs}ms exceeds maxRateLimitSleepMs`,
                requestId: page.requestId,
              });
            }

            await waitForPollRateLimit({
              result,
              reason: "reset",
              delayMs,
              attempt: result.rateLimitSleeps + 1,
              requestId: page.requestId,
              rateLimit: page.rateLimit,
              onRateLimit: options.onRateLimit,
              sleep,
              signal: options.signal,
            });
          }
        }
      }

      if (!reachedEnd) {
        throw new DatamollApiError({
          status: 0,
          code: "pagination_limit_exceeded",
          message: `Datamoll polling exceeded ${maxPagesPerCycle} pages in one cycle`,
          requestId: result.lastRequestId,
        });
      }

      result.cycles += 1;

      if (cycle + 1 < maxCycles) {
        await sleep(intervalMs, options.signal);
      }
    }

    result.stoppedReason = result.stoppedBySignal ? "aborted" : "completed";
    result.finishedAt = new Date().toISOString();
    return result;
  }
}

type DisputeOrderReference = { order_id: number } | { external_order_id: string };

type DisputeConflictCode =
  | "dispute_window_expired"
  | "duplicate_dispute_account"
  | "duplicate_pending_dispute"
  | "account_already_refunded"
  | "account_not_found";

/** Why Datamoll refused one set of lines, and how many of them caused it when it says so. */
interface DisputeConflict {
  code: DisputeConflictCode;
  count: number | null;
}

const CONFLICT_LINE_STATUS: Record<DisputeConflictCode, DatamollDisputeLineStatus> = {
  dispute_window_expired: "window_expired",
  duplicate_dispute_account: "already_disputed",
  duplicate_pending_dispute: "already_disputed",
  account_already_refunded: "already_refunded",
  account_not_found: "not_accepted",
};

/** What every dispute request of one forwardDispute() call shares. */
interface DisputeDispatch {
  reference: DisputeOrderReference;
  ticketId: string;
  reason: string;
  /** Screenshots sent with every dispute request of the call, or null. */
  evidence: DisputeEvidence[] | null;
  options: DatamollRequestOptions;
}

interface ForwardState {
  /** Disputes of this ticket that hold its lines, by id, in the order found. */
  disputes: Map<number, ProviderDispute>;
  /** Whether a dispute was opened by this call. */
  created: boolean;
  lineStatus: Map<string, DatamollDisputeLineStatus>;
  lineDispute: Map<string, number>;
  windowExpired: boolean;
  deadlineAt: string | null;
  requestIds: Array<string | null>;
}

interface KnownDisputeLine {
  dispute: ProviderDispute;
  disputeId: number;
  own: boolean;
  refunded: boolean;
}

/**
 * Order lines that already sit in one of these disputes, found through the
 * `submitted_preview` Datamoll keeps for each item. An item counts only when it
 * points to exactly one order line; a dispute of this ticket wins over another
 * one.
 */
function disputedLines(
  disputes: ReadonlyArray<Record<string, unknown>>,
  orderLines: readonly string[],
  ticketId: string,
): Map<string, KnownDisputeLine> {
  const lineIndex = indexDisputeLines(orderLines);
  const known = new Map<string, KnownDisputeLine>();
  for (const dispute of disputes) {
    if (!isInteger(dispute.id) || !Array.isArray(dispute.items)) {
      continue;
    }
    const own = isOwnDisputeId(dispute.external_dispute_id, ticketId);
    for (const item of dispute.items) {
      if (!isRecord(item) || typeof item.submitted_preview !== "string") {
        continue;
      }
      const lines = linesForPreview(item.submitted_preview, lineIndex);
      const line = lines.length === 1 ? lines[0] : undefined;
      if (line === undefined) {
        continue;
      }
      const earlier = known.get(line);
      if (earlier !== undefined && (earlier.own || !own)) {
        continue;
      }
      known.set(line, {
        dispute: dispute as ProviderDispute,
        disputeId: dispute.id,
        own,
        refunded: item.status === "refunded",
      });
    }
  }

  return known;
}

/** A dispute this ticket opened: its id is `<ticket_id>:<16 hex digits>`, as disputeId() derives it. */
function isOwnDisputeId(externalDisputeId: unknown, ticketId: string): boolean {
  const prefix = `${ticketId}:`;

  return (
    typeof externalDisputeId === "string" &&
    externalDisputeId.startsWith(prefix) &&
    /^[0-9a-f]{16}$/.test(externalDisputeId.slice(prefix.length))
  );
}

/** Lines of `lines` that have no outcome yet. */
function unresolvedLines(lines: readonly string[], state: ForwardState): string[] {
  return lines.filter((line) => !state.lineStatus.has(line));
}

/**
 * Splits sorted lines into request-sized sets: at most DISPUTE_MAX_ITEMS lines
 * and DISPUTE_MAX_ITEM_BYTES of disputeLineSize() each, as every Datamoll SDK
 * splits them.
 */
function disputeChunks(lines: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = disputeLineSize(line);
    if (chunk.length > 0 && (chunk.length >= DISPUTE_MAX_ITEMS || bytes + size > DISPUTE_MAX_ITEM_BYTES)) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(line);
    bytes += size;
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

/** A date-time with no zone, as Datamoll writes dispute timestamps. */
const ZONELESS_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/**
 * Unix time (seconds) of a Datamoll timestamp. Dispute timestamps come without
 * a zone and are UTC, while Date.parse() would read them in the local zone.
 */
function utcSeconds(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  const text = value.trim();
  const parsed = Date.parse(ZONELESS_DATE_TIME.test(text) ? `${text}Z` : text);

  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function isoSeconds(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function disputeReason(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("reason must be a non-empty string.");
  }
  if (!isWellFormed(value)) {
    throw new TypeError("reason must be well-formed Unicode text.");
  }
  // Datamoll trims Unicode whitespace too (a bare ideographic space is no reason).
  let reason = stripWhitespace(value);
  if (reason === "") {
    throw new TypeError("reason must be a non-empty string.");
  }
  const characters = Array.from(reason);
  if (characters.length > DISPUTE_REASON_MAX_CHARACTERS) {
    reason = stripWhitespace(characters.slice(0, DISPUTE_REASON_MAX_CHARACTERS).join(""));
  }

  return reason;
}

function disputeOrderReference(input: ForwardDisputeInput): DisputeOrderReference {
  // Datamoll strips the id both when it looks the order up and in the dispute,
  // so a padded copy of the id still names the order, and a blank one names
  // none (Datamoll then uses order_id, as here).
  const rawExternal: unknown = input.external_order_id;
  const externalOrderId = typeof rawExternal === "string" ? stripWhitespace(rawExternal) : rawExternal;
  const hasExternal = externalOrderId !== undefined && externalOrderId !== null && externalOrderId !== "";
  const hasOrderId = input.order_id !== undefined && input.order_id !== null;
  if (hasExternal === hasOrderId) {
    throw new TypeError("Provide exactly one of external_order_id or order_id.");
  }
  if (hasOrderId) {
    return { order_id: normalizePositiveIntegerInput(input.order_id, "order_id") };
  }

  if (typeof externalOrderId !== "string") {
    throw new TypeError("external_order_id must be a non-empty string.");
  }
  assertExternalOrderIdAddressable(externalOrderId);
  if (!isWellFormed(externalOrderId) || codePointCount(externalOrderId) > DISPUTE_EXTERNAL_ID_MAX_CHARACTERS) {
    throw new TypeError("external_order_id must be well-formed text of at most 255 characters.");
  }

  return { external_order_id: externalOrderId };
}

/** The lines to dispute, blank ones dropped; null disputes the whole order. */
function forwardDisputeLines(input: ForwardDisputeInput): string[] | null {
  // Only an explicit null disputes the whole order: a missing key is more
  // likely a typo than a decision.
  const value: unknown = input.lines;
  if (value === undefined) {
    throw new TypeError("lines is required: pass a list of lines, or null to dispute the whole order.");
  }
  if (value === null) {
    return null;
  }
  if (!Array.isArray(value) || value.length > FORWARD_MAX_LINES) {
    throw new TypeError("lines must be an array with at most 10000 entries, or null for the whole order.");
  }

  const lines: string[] = [];
  for (const line of value) {
    if (typeof line !== "string") {
      throw new TypeError("Each dispute line must be a string.");
    }
    if (!isBlank(line)) {
      lines.push(line);
    }
  }
  // An empty list would make Datamoll dispute the whole order.
  if (lines.length === 0) {
    throw new TypeError("lines must contain at least one non-empty line; pass null to dispute the whole order.");
  }

  return lines;
}

/** A matched row has no status of its own until the lines are sent. */
function unmatchedLineStatus(row: DisputeLineMatch): DatamollDisputeLineStatus {
  return row.status === "matched" ? "not_accepted" : row.status;
}

function forwardResult(
  outcome: DatamollDisputeForwardOutcome,
  lines: readonly string[],
  order: DatamollDisputeForwardOrder | null,
  requestIds: Array<string | null>,
): DatamollDisputeForwardResult {
  return new DatamollDisputeForwardResult({
    outcome,
    disputes: [],
    lines: lines.map((line) => ({ line, status: "not_in_order", dispute_id: null })),
    order,
    deadlineAt: null,
    requestIds: requestIdList(requestIds),
  });
}

function requestIdList(requestIds: ReadonlyArray<string | null>): string[] {
  return requestIds.filter((requestId): requestId is string => typeof requestId === "string");
}

function disputeListItems(response: DatamollApiResponse<ProviderDisputeList>): unknown[] {
  const items: unknown = isRecord(response.data) ? response.data.items : undefined;
  if (!Array.isArray(items)) {
    throw invalidResponse("Datamoll dispute list must contain an items list", response);
  }

  return items;
}

function disputeListTotal(response: DatamollApiResponse<ProviderDisputeList>): number | null {
  const total: unknown = isRecord(response.data) ? response.data.total : undefined;

  return isInteger(total) ? total : null;
}

async function waitForPollRateLimit(params: {
  result: DatamollPollResult;
  reason: "retry-after" | "reset";
  delayMs: number;
  attempt: number;
  requestId: string | null;
  rateLimit: DatamollRateLimitInfo | null;
  error?: unknown;
  onRateLimit?: ((event: {
    reason: "retry-after" | "reset";
    delayMs: number;
    attempt: number;
    requestId: string | null;
    rateLimit: DatamollRateLimitInfo | null;
    error?: unknown;
  }) => MaybePromise<void>) | undefined;
  sleep: DatamollSleep;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  await params.onRateLimit?.({
    reason: params.reason,
    delayMs: params.delayMs,
    attempt: params.attempt,
    requestId: params.requestId,
    rateLimit: params.rateLimit,
    error: params.error,
  });

  if (params.delayMs <= 0) {
    return;
  }

  params.result.rateLimitSleeps += 1;
  params.result.rateLimitSleepMs += params.delayMs;
  await params.sleep(params.delayMs, params.signal);
}

function normalizeBaseUrl(baseUrl: string, allowInsecureHttp: boolean): string {
  const parsed = new URL(baseUrl);

  if (!parsed.hostname) {
    throw new TypeError("Datamoll Provider API baseUrl must include a host.");
  }

  if (parsed.search || parsed.hash) {
    throw new TypeError("Datamoll Provider API baseUrl must not include query strings or fragments.");
  }

  if (parsed.protocol !== "https:" && !(allowInsecureHttp && parsed.protocol === "http:" && isLocalhost(parsed.hostname))) {
    throw new TypeError("Datamoll Provider API baseUrl must use HTTPS. Set allowInsecureHttp only for localhost development.");
  }

  return parsed.toString().replace(/\/+$/, "");
}

function isLocalhost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function resolveProviderKey(options: DatamollClientOptions): string {
  if (options.providerKey !== undefined) {
    return normalizeNonEmptyString(options.providerKey, "providerKey");
  }

  if (options.apiKey !== undefined || options.apiSecret !== undefined) {
    return `${normalizeNonEmptyString(options.apiKey, "apiKey")}:${normalizeNonEmptyString(options.apiSecret, "apiSecret")}`;
  }

  throw new TypeError("Provide either providerKey or both apiKey and apiSecret.");
}

function withDefaultLanguage<T extends { language?: string }>(
  params: T,
  defaultLanguage: DatamollLanguage | undefined,
): T {
  if (params.language || !defaultLanguage) {
    return params;
  }

  return { ...params, language: defaultLanguage };
}

function buildUrl(baseUrl: string, path: string, query: Record<string, QueryValue> | undefined): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${baseUrl}${normalizedPath}`);

  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, normalizeQueryValue(value, key));
    }
  }

  return url.toString();
}

function buildHeaders(params: {
  providerKey: string;
  userAgent: string;
  requestId: string;
  idempotencyKey: string | undefined;
  hasBody: boolean;
  extra: Record<string, string> | undefined;
  accept: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: params.accept,
    "X-Provider-Key": params.providerKey,
    "X-Request-ID": params.requestId,
    "User-Agent": params.userAgent,
  };

  for (const [name, value] of Object.entries(params.extra ?? {})) {
    if (isProtectedHeader(name)) {
      continue;
    }
    validateHeader(name, value);
    headers[name] = value;
  }

  if (params.hasBody) {
    headers["Content-Type"] = "application/json";
  }

  if (params.idempotencyKey) {
    headers["Idempotency-Key"] = params.idempotencyKey;
  }

  return headers;
}

/** A screenshot download, accepted only as one of the three picture types. */
async function readEvidenceResponse(
  response: Response,
  requestId: string | null,
): Promise<DatamollApiResponse<DatamollDisputeEvidenceFile>> {
  const declared = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const content = new Uint8Array(await response.arrayBuffer());
  const contentType = imageType(content);
  if (contentType === null || contentType !== declared) {
    throw new DatamollApiError({
      status: response.status,
      code: "invalid_response",
      message: "Datamoll screenshot response must be a PNG, JPEG or WebP picture",
      requestId,
    });
  }

  return {
    data: { contentType, content },
    status: response.status,
    requestId,
    rateLimit: readRateLimit(response.headers),
  };
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();

  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function buildApiError(status: number, requestId: string | null, payload: unknown, headers: Headers): DatamollApiError {
  const envelope = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
  const code = typeof envelope?.code === "string" ? envelope.code : `http_${status}`;
  const message = typeof envelope?.message === "string" ? envelope.message : `Datamoll API request failed with status ${status}`;

  return new DatamollApiError({
    status,
    code,
    message,
    requestId,
    retryAfter: headers.get("retry-after"),
    responseBody: payload,
    details: envelope?.details,
  });
}

function readRateLimit(headers: Headers): DatamollRateLimitInfo {
  return {
    limit: headers.get("ratelimit-limit"),
    remaining: headers.get("ratelimit-remaining"),
    reset: headers.get("ratelimit-reset"),
    retryAfter: headers.get("retry-after"),
  };
}

function shouldRetryRateLimit(error: unknown, respectRateLimit: boolean): error is DatamollApiError {
  return respectRateLimit && error instanceof DatamollApiError && (error.status === 429 || error.code === "rate_limited");
}

function getRateLimitResetDelayMs(rateLimit: DatamollRateLimitInfo, minRemaining: number): number | null {
  const remaining = parseNonNegativeHeaderNumber(rateLimit.remaining);
  if (remaining === null || remaining > minRemaining) {
    return null;
  }

  const resetSeconds = parseNonNegativeHeaderNumber(rateLimit.reset);
  if (resetSeconds === null) {
    return null;
  }

  return Math.ceil(resetSeconds * 1000);
}

function parseNonNegativeHeaderNumber(value: string | null): number | null {
  if (value === null || value.trim() === "") {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }

  return parsed;
}

function createRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && "randomUUID" in cryptoApi) {
    return `dm-${cryptoApi.randomUUID()}`;
  }

  return `dm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function requireNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} is required for safe recovery.`);
  }

  return value;
}

function normalizeNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string.`);
  }

  return value;
}

function normalizeOptionalNonEmptyString(value: string | undefined, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  return normalizeNonEmptyString(value, name);
}

function normalizeLanguage(value: DatamollLanguage | undefined): DatamollLanguage | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!["ru", "en", "vi", "zh"].includes(value)) {
    throw new TypeError("defaultLanguage must be one of ru, en, vi, zh.");
  }

  return value;
}

function normalizePositiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer.`);
  }

  return value;
}

function normalizePositiveIntegerInput(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer.`);
  }

  return value;
}

function normalizeNonNegativeInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer.`);
  }

  return value;
}

function normalizeNullableInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }

  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value);
  }

  return null;
}

function toRequestOptions(options: DatamollRequestOptions): DatamollRequestOptions {
  return {
    idempotencyKey: options.idempotencyKey,
    requestId: options.requestId,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    headers: options.headers,
  };
}

function isOrderNotFoundError(error: unknown): error is DatamollApiError {
  return error instanceof DatamollApiError && (error.status === 404 || error.code === "order_not_found");
}

function isOrderProcessingError(error: unknown): error is DatamollApiError {
  return error instanceof DatamollApiError && (error.code === "order_processing" || error.code === "order_processing_pending");
}

/** Not final, but needs a person: the order may still complete or be rejected hours later. */
function isOrderStalledError(error: unknown): error is DatamollApiError {
  return error instanceof DatamollApiError && (error.code === "order_manual_review" || error.code === "order_result_unavailable");
}

/** The purchase ended without an order. */
function isOrderFailedError(error: unknown): error is DatamollApiError {
  return error instanceof DatamollApiError && (error.code === "order_rejected" || error.code === "order_failed");
}

function isRateLimitedError(error: unknown): boolean {
  return error instanceof DatamollApiError && error.status === 429;
}

/**
 * Order lookup takes the id as one path segment, and Datamoll decodes %2F
 * before routing, so an id with "/" can be created but never found again.
 */
function assertExternalOrderIdAddressable(externalOrderId: string): void {
  if (externalOrderId.includes("/")) {
    throw new TypeError(
      'external_order_id must not contain "/": Datamoll cannot look such an order up, so a timeout could not be recovered. Use another separator.',
    );
  }
}

function invalidOrderResponse(response: DatamollApiResponse<unknown>): DatamollApiError {
  return invalidResponse("Datamoll order response must be a JSON object", response);
}

function invalidResponse(message: string, response: DatamollApiResponse<unknown>): DatamollApiError {
  return new DatamollApiError({
    status: response.status,
    code: "invalid_response",
    message,
    requestId: response.requestId,
    responseBody: response.data,
  });
}

/** createOrderWithRecovery() returns only goods that can be handed over. */
function requireDelivered(response: DatamollApiResponse<ProviderOrder>): DatamollApiResponse<ProviderOrder> {
  const order: Record<string, unknown> = isRecord(response.data) ? { ...response.data } : {};
  const status = typeof order.status === "string" ? order.status : null;
  const paymentStatus = typeof order.payment_status === "string" ? order.payment_status : null;
  if (status === "fulfilled" && (paymentStatus === null || paymentStatus === "paid")) {
    return response;
  }

  delete order.items;
  throw new DatamollApiError({
    status: response.status,
    code: "order_not_delivered",
    message: `Datamoll order is ${status ?? "unknown"}/${paymentStatus ?? "unknown"} and has nothing to deliver. Do not hand it over; contact Datamoll support with the request id if this is unexpected.`,
    requestId: response.requestId,
    responseBody: order,
    details: { order_id: order.order_id ?? null, status, payment_status: paymentStatus },
  });
}

function waitTimeoutError(
  locator: WaitForOrderInput,
  attempts: number,
  lastError: DatamollApiError | undefined,
  lastResponse: DatamollApiResponse<ProviderOrder> | undefined,
): DatamollApiError {
  let orderStatus: string | null = null;
  if (!lastError && lastResponse && isRecord(lastResponse.data)) {
    const status = (lastResponse.data as Record<string, unknown>).status;
    orderStatus = typeof status === "string" ? status : null;
  }
  const progress = lastError && isRecord(lastError.details) ? lastError.details : {};

  return new DatamollApiError({
    status: 0,
    code: "wait_timeout",
    message: "Datamoll order is not final yet; it may still complete. Keep the local order pending and check it again later with the same identifier.",
    requestId: lastError ? lastError.requestId : (lastResponse ? lastResponse.requestId : null),
    retryAfter: lastError ? lastError.retryAfter : null,
    details: {
      locator,
      attempts,
      last_status_code: lastError ? lastError.status : (lastResponse ? lastResponse.status : null),
      last_error_code: lastError ? lastError.code : null,
      last_order_status: orderStatus,
      requested_quantity: progress.requested_quantity ?? null,
      delivered_quantity: progress.delivered_quantity ?? null,
    },
    cause: lastError,
  });
}

function isOrderProcessingResponse(status: number, payload: unknown): boolean {
  if (status !== 202 || !isRecord(payload) || !isRecord(payload.error)) {
    return false;
  }
  return payload.error.code === "order_processing";
}

function resolveRetryDelayMs(error: unknown, fallbackMs: number): number {
  return getDatamollRetryAfterMs(error, fallbackMs);
}

function assertSingleOrderLocator(locator: WaitForOrderInput): void {
  const values = [locator.order_id, locator.external_order_id, locator.idempotency_key].filter((value) => value !== undefined && value !== null && value !== "");

  if (values.length !== 1) {
    throw new TypeError("Provide exactly one order locator: order_id, external_order_id, or idempotency_key.");
  }
}

function isOrderReady(order: ProviderOrder): boolean {
  const status = typeof order.status === "string" ? order.status.toLowerCase() : null;
  return status === null || !["created", "pending", "processing", "queued"].includes(status);
}

function validateCreateOrderInput(input: CreateOrderInput): void {
  if (!isRecord(input)) {
    throw new TypeError("Datamoll order payload must be a JSON object.");
  }

  normalizePositiveIntegerInput(input.product_id, "product_id");
  normalizePositiveIntegerInput(input.quantity, "quantity");
  validateOptionalString(input.external_order_id, "external_order_id", 255);
  // Datamoll trims the stored id, so a padded id would never be found again by
  // the value the caller keeps.
  if (typeof input.external_order_id === "string" && input.external_order_id.trim() !== input.external_order_id) {
    throw new TypeError("external_order_id must not start or end with whitespace.");
  }
}

function validateCreateDisputeInput(input: CreateDisputeInput): void {
  if (!isRecord(input)) {
    throw new TypeError("Datamoll dispute payload must be a JSON object.");
  }
  checkEvidence(input.evidence);

  // Datamoll strips the reason with its own whitespace set and refuses an empty one.
  const reason: unknown = input.reason;
  if (typeof reason !== "string" || isBlank(reason)) {
    throw new TypeError("reason must be a non-empty string.");
  }
  // Datamoll counts these limits in characters, before trimming.
  if (!isWellFormed(reason) || codePointCount(reason) > DISPUTE_REASON_MAX_CHARACTERS) {
    throw new TypeError("reason must be well-formed text of at most 5000 characters.");
  }

  for (const name of ["external_order_id", "external_dispute_id"] as const) {
    const value = input[name];
    if (value !== undefined && value !== null) {
      const text = normalizeNonEmptyString(value, name);
      if (!isWellFormed(text) || codePointCount(text) > DISPUTE_EXTERNAL_ID_MAX_CHARACTERS) {
        throw new TypeError(`${name} must be well-formed text of at most 255 characters.`);
      }
    }
  }

  const hasOrderId = input.order_id !== undefined && input.order_id !== null;
  if (hasOrderId) {
    normalizePositiveIntegerInput(input.order_id, "order_id");
  }

  // Datamoll uses order_id and ignores a different external_order_id.
  const hasExternalOrderId = input.external_order_id !== undefined && input.external_order_id !== null;
  if (hasOrderId === hasExternalOrderId) {
    throw new TypeError("Provide exactly one of order_id or external_order_id.");
  }

  if (input.items !== undefined && input.items !== null) {
    if (!Array.isArray(input.items) || input.items.length > DISPUTE_MAX_ITEMS) {
      throw new TypeError("items must be an array with at most 1000 entries.");
    }
    // Datamoll drops blank items, and an empty list disputes the whole order.
    if (input.items.length === 0) {
      throw new TypeError("items must contain at least one line; omit items to dispute the whole order.");
    }

    const seen = new Set<string>();
    for (const item of input.items) {
      if (typeof item !== "string" || isBlank(item)) {
        throw new TypeError("items[] must be a non-empty string.");
      }
      if (byteLength(item) > DISPUTE_LINE_MAX_BYTES) {
        throw new TypeError("items[] must be at most 65536 bytes.");
      }
      // A repeated line makes Datamoll reject the whole request.
      if (seen.has(item)) {
        throw new TypeError("items must not repeat a line.");
      }
      seen.add(item);
    }
  }
}

function validateOptionalString(value: unknown, name: string, maxBytes: number): void {
  if (value === undefined || value === null) {
    return;
  }

  const normalized = normalizeNonEmptyString(value, name);
  if (byteLength(normalized) > maxBytes) {
    throw new TypeError(`${name} must be at most ${maxBytes} bytes.`);
  }
}

function assertPage(page: DatamollApiResponse<DatamollPage<unknown>>): void {
  if (!isRecord(page.data)) {
    throw new DatamollApiError({
      status: page.status,
      code: "invalid_response",
      message: "Datamoll paginated response must be a JSON object",
      requestId: page.requestId,
      responseBody: page.data,
    });
  }

  if (!Array.isArray(page.data.items)) {
    throw new DatamollApiError({
      status: page.status,
      code: "invalid_response",
      message: "Datamoll paginated response items must be an array",
      requestId: page.requestId,
      responseBody: page.data,
    });
  }

  if (page.data.has_more !== undefined && typeof page.data.has_more !== "boolean") {
    throw new DatamollApiError({
      status: page.status,
      code: "invalid_response",
      message: "Datamoll paginated response has_more must be a boolean",
      requestId: page.requestId,
      responseBody: page.data,
    });
  }
}

function normalizeQueryValue(value: QueryValue, name: string): string {
  if (["string", "number", "boolean"].includes(typeof value)) {
    return String(value);
  }

  throw new TypeError(`Datamoll query parameter ${name} must be a scalar value.`);
}

function isProtectedHeader(name: string): boolean {
  return ["accept", "content-type", "host", "idempotency-key", "user-agent", "x-provider-key", "x-request-id"].includes(
    name.toLowerCase(),
  );
}

function validateHeader(name: string, value: string): void {
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
    throw new TypeError(`Invalid HTTP header name: ${name}`);
  }

  if (typeof value !== "string" || !HEADER_VALUE_PATTERN.test(value)) {
    throw new TypeError(`Invalid HTTP header value for ${name}: ${HEADER_VALUE_RULE}.`);
  }
}

/**
 * What fetch can send as a header value: tab, printable ASCII and U+0080 to
 * U+00FF. It refuses anything else (Cyrillic, CJK, line breaks, other control
 * characters) with an error the SDK would report as a retryable network_error,
 * so a call could be retried forever; such values are refused here, before
 * any request.
 */
const HEADER_VALUE_PATTERN = /^[\t\x20-\x7e\x80-\xff]*$/;
const HEADER_VALUE_RULE =
  "HTTP header values may contain only printable ASCII and U+0080 to U+00FF, without line breaks or other control characters";

function requireHeaderValue(value: string, field: string, header: string): void {
  if (!HEADER_VALUE_PATTERN.test(value)) {
    throw new TypeError(`${field} cannot be sent as the ${header} HTTP header: ${HEADER_VALUE_RULE}.`);
  }
}

function byteLength(value: string): number {
  return utf8Length(value);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DatamollApiError({
      status: 0,
      code: "aborted",
      message: "Datamoll SDK operation was aborted",
      requestId: null,
    });
  }
}

const defaultSleep: DatamollSleep = (ms, signal) => {
  throwIfAborted(signal);

  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timeout);
      cleanup();
      reject(
        new DatamollApiError({
          status: 0,
          code: "aborted",
          message: "Datamoll SDK operation was aborted",
          requestId: null,
        }),
      );
    };

    signal?.addEventListener("abort", abort, { once: true });
  });
};
