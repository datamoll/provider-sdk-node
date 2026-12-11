import type { components, operations } from "./generated/openapi.js";

export type DatamollLanguage = "ru" | "en" | "vi" | "zh";

export type QueryValue = string | number | boolean | null | undefined;
export type DatamollSleep = (ms: number, signal?: AbortSignal | undefined) => Promise<void>;
export type MaybePromise<T> = T | Promise<T>;
export type DatamollOpenApiComponents = components;
export type DatamollOpenApiOperations = operations;
export type DatamollSchema<Name extends keyof components["schemas"]> = components["schemas"][Name];
type OperationQuery<Name extends keyof operations> = NonNullable<operations[Name]["parameters"]["query"]>;

export interface DatamollClientOptions {
  apiKey?: string;
  apiSecret?: string;
  providerKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  userAgent?: string;
  defaultLanguage?: DatamollLanguage;
  allowInsecureHttp?: boolean;
  fetch?: typeof fetch;
}

export interface DatamollRequestOptions {
  idempotencyKey?: string | undefined;
  requestId?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  headers?: Record<string, string> | undefined;
}

export interface DatamollApiResponse<T> {
  data: T;
  status: number;
  requestId: string | null;
  rateLimit: DatamollRateLimitInfo;
}

export interface DatamollRateLimitInfo {
  limit: string | null;
  remaining: string | null;
  reset: string | null;
  retryAfter: string | null;
}

export type DatamollRateLimitReason = "retry-after" | "reset";

export interface DatamollRateLimitEvent {
  reason: DatamollRateLimitReason;
  delayMs: number;
  attempt: number;
  requestId: string | null;
  rateLimit: DatamollRateLimitInfo | null;
  error?: unknown;
}

export type ListCatalogParams = OperationQuery<"listProviderCatalog">;
export type ListCategoriesParams = OperationQuery<"listProviderCategories">;
export type GetProductParams = OperationQuery<"getProviderProduct">;
export type ListOrdersParams = OperationQuery<"listProviderOrders">;
export type ListTransactionsParams = OperationQuery<"listProviderTransactions">;
export type ListDisputesParams = OperationQuery<"listProviderDisputes">;

export type CreateOrderInput = DatamollSchema<"ProviderOrderRequest">;

export interface CreateOrderWithRecoveryOptions extends DatamollRequestOptions {
  maxAttempts?: number | undefined;
  retryDelayMs?: number | undefined;
  lookupDelayMs?: number | undefined;
  lookupAfterFailure?: boolean | undefined;
  processingTimeoutMs?: number | undefined;
  processingIntervalMs?: number | undefined;
  processingMaxAttempts?: number | undefined;
  sleep?: DatamollSleep | undefined;
}

export type CreateDisputeInput = DatamollSchema<"ProviderDisputeCreateRequest">;

export interface ForwardDisputeInput {
  /**
   * The partner's own dispute or ticket id, up to 200 visible ASCII characters.
   * Forwarding the same ticket again is safe.
   */
  ticket_id: string;
  /**
   * The Datamoll order the goods came from: exactly one of `external_order_id`
   * (surrounding whitespace is stripped, as Datamoll does) and `order_id`.
   */
  external_order_id?: string | null | undefined;
  order_id?: number | null | undefined;
  /** The buyer's complaint; text beyond 5000 characters is cut off. */
  reason: string;
  /**
   * Required: the disputed credential lines as the buyer or the storefront has
   * them, at most 10000, or `null` to dispute every line of the order. A
   * missing key is an error, so a typo never disputes the whole order.
   */
  lines: readonly string[] | null;
  /** Up to 3 screenshots, each from createDisputeEvidence(). */
  evidence?: DatamollSchema<"DisputeEvidence">[] | null | undefined;
}

/** A downloaded dispute screenshot: show it only as a picture, never as HTML. */
export interface DatamollDisputeEvidenceFile {
  /** Checked against the file itself. */
  contentType: "image/png" | "image/jpeg" | "image/webp";
  content: Uint8Array;
}

/**
 * What forwardDispute() did:
 * - `opened`: at least one new Datamoll dispute was opened by this call;
 * - `already_open`: nothing new, the lines already sit in disputes of this ticket;
 * - `not_forwarded`: every matched line was refused (disputed or refunded
 *   elsewhere, or not accepted);
 * - `no_matching_lines`: none of the lines belongs to this order; nothing was sent;
 * - `window_expired`: more than 24 hours passed since the order; lines
 *   forwarded in time stay `forwarded`;
 * - `order_not_found`: Datamoll has no such order for this partner;
 * - `order_not_delivered`: the order was not delivered, or Datamoll already
 *   cancelled or refunded it.
 */
export type DatamollDisputeForwardOutcome =
  | "opened"
  | "already_open"
  | "not_forwarded"
  | "no_matching_lines"
  | "window_expired"
  | "order_not_found"
  | "order_not_delivered";

export type DatamollDisputeLineStatus =
  | "forwarded"
  | "not_in_order"
  | "ambiguous"
  | "duplicate_line"
  | "already_disputed"
  | "already_refunded"
  | "not_accepted"
  | "window_expired";

export interface DatamollDisputeForwardLine {
  line: string;
  status: DatamollDisputeLineStatus;
  /**
   * The Datamoll dispute holding the line when known: this ticket's for
   * `forwarded`, another one's for `already_disputed` and `already_refunded`.
   */
  dispute_id: number | null;
}

export interface DatamollDisputeForwardOrder {
  order_id: number | null;
  external_order_id: string | null;
  created_at: string | null;
}

export interface RefreshDisputesOptions extends DatamollRequestOptions {
  /** Pages of 100 disputes read at most (default 20); ids not reached come back as `unchecked`. */
  maxPages?: number | undefined;
}

export interface DatamollDisputeRefreshResult {
  /** Disputes Datamoll has decided (`resolved` or `rejected`), by id, in the order the ids were given. */
  final: Map<number, ProviderDispute>;
  /** Disputes still `pending`, by id. */
  pending: Map<number, ProviderDispute>;
  /** Ids Datamoll does not list for this partner. */
  missing: number[];
  /** Ids not reached before the page limit; refresh them again later. */
  unchecked: number[];
  requestIds: string[];
}

export interface DatamollDisputeLineOutcome {
  line: string;
  /**
   * `refunded`, `rejected`, `pending`, or `unknown` when the line is not in this
   * dispute (or two items share its 140-character preview).
   */
  status: ProviderDisputeItem["status"] | "unknown";
  /** What Datamoll credited for the line, as a decimal string. */
  refund_amount: string;
  item_id: number | null;
}

export interface WaitForOrderInput {
  order_id?: number | undefined;
  external_order_id?: string | undefined;
  idempotency_key?: string | undefined;
}

export interface WaitForOrderOptions extends DatamollRequestOptions {
  totalTimeoutMs?: number | undefined;
  intervalMs?: number | undefined;
  maxAttempts?: number | undefined;
  isReady?: ((order: ProviderOrder) => boolean) | undefined;
  sleep?: DatamollSleep | undefined;
}

export interface DatamollPage<TItem = Record<string, unknown>> {
  items: TItem[];
  has_more?: boolean | undefined;
  next_after_id?: number | null | undefined;
  [key: string]: unknown;
}

export interface DatamollPollOptions<TPage extends DatamollPage<TItem>, TItem> extends DatamollRequestOptions {
  maxCycles?: number | undefined;
  maxPagesPerCycle?: number | undefined;
  intervalMs?: number | undefined;
  respectRateLimit?: boolean | undefined;
  maxRateLimitRetries?: number | undefined;
  maxRateLimitSleepMs?: number | undefined;
  rateLimitMinRemaining?: number | undefined;
  sleep?: DatamollSleep | undefined;
  onPage?: ((page: DatamollApiResponse<TPage>) => MaybePromise<void>) | undefined;
  onItem?: ((item: TItem, page: DatamollApiResponse<TPage>) => MaybePromise<void>) | undefined;
  onCheckpoint?: ((result: DatamollPollResult, page: DatamollApiResponse<TPage>) => MaybePromise<void>) | undefined;
  onRateLimit?: ((event: DatamollRateLimitEvent) => MaybePromise<void>) | undefined;
}

export interface DatamollPollResult {
  startedAt: string;
  finishedAt: string | null;
  cycles: number;
  pages: number;
  items: number;
  lastRequestId: string | null;
  nextAfterId: number | null;
  stoppedBySignal: boolean;
  stoppedReason: "completed" | "aborted" | null;
  rateLimitRetries: number;
  rateLimitSleeps: number;
  rateLimitSleepMs: number;
}

export type ProviderBalance = DatamollSchema<"ProviderBalanceResponse">;
export type ProviderCategory = DatamollSchema<"ProviderCategory">;
export type ProviderCategoryList = DatamollSchema<"ProviderCategoriesResponse">;
export type ProviderProduct = DatamollSchema<"ProviderProduct">;
export type ProviderCatalog = DatamollSchema<"ProviderCatalogResponse">;
export type ProviderOrder = DatamollSchema<"ProviderOrderResponse">;
export type ProviderOrderSummary = DatamollSchema<"ProviderOrderSummary">;
export type ProviderOrderList = DatamollSchema<"ProviderOrderListResponse">;
export type ProviderTransaction = DatamollSchema<"ProviderTransactionResponse">;
export type ProviderTransactionList = DatamollSchema<"ProviderTransactionListResponse">;
export type ProviderDispute = DatamollSchema<"ProviderDisputeResponse">;
export type ProviderDisputeItem = DatamollSchema<"ProviderDisputeItemResponse">;
export type ProviderDisputeList = DatamollSchema<"ProviderDisputeListResponse">;
