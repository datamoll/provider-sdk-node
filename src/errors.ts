export interface DatamollApiErrorParams {
  status: number;
  code: string;
  message: string;
  requestId: string | null;
  retryAfter?: string | null;
  responseBody?: unknown;
  details?: unknown;
  cause?: unknown;
}

export class DatamollApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly retryAfter: string | null;
  readonly responseBody?: unknown;
  readonly details?: unknown;

  constructor(params: DatamollApiErrorParams) {
    super(params.message, { cause: params.cause });
    this.name = "DatamollApiError";
    this.status = params.status;
    this.code = params.code;
    this.requestId = params.requestId;
    this.retryAfter = params.retryAfter ?? null;
    this.responseBody = params.responseBody;
    this.details = params.details;
  }

  get retryable(): boolean {
    return isRetryableDatamollError(this);
  }
}

export function isDatamollApiError(error: unknown): error is DatamollApiError {
  return error instanceof DatamollApiError;
}

/**
 * Codes after which the order may still complete (or was never sent):
 * transport failures, rate limits, processing, manual review and a lookup that
 * could not read a finished order.
 */
const NOT_FINAL_CODES = new Set([
  "timeout",
  "network_error",
  "rate_limited",
  "order_processing",
  "order_processing_pending",
  "order_manual_review",
  "order_result_unavailable",
  "wait_timeout",
]);

export function isRetryableDatamollError(error: unknown): boolean {
  if (!(error instanceof DatamollApiError)) {
    return false;
  }

  // "Will not be charged later": this identifier is spent, so repeating it can
  // never succeed. A new purchase needs a new external_order_id.
  if (error.code === "order_timeout" && detail(error, "retry") === "new_idempotency_key") {
    return false;
  }

  // The order is not final yet and may still complete, so checking again later
  // with the same identifier is the only safe move.
  return NOT_FINAL_CODES.has(error.code) || error.status === 429 || error.status >= 500;
}

function detail(error: DatamollApiError, name: string): unknown {
  const details = error.details;
  return typeof details === "object" && details !== null && !Array.isArray(details)
    ? (details as Record<string, unknown>)[name]
    : undefined;
}

export function getDatamollRequestId(error: unknown): string | null {
  return error instanceof DatamollApiError ? error.requestId : null;
}

export function getDatamollRetryAfterMs(error: unknown, fallbackMs = 0): number {
  if (!(error instanceof DatamollApiError) || !error.retryAfter) {
    return fallbackMs;
  }

  const seconds = Number(error.retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const dateMs = Date.parse(error.retryAfter);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return fallbackMs;
}
