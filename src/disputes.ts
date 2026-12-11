import { preview as linePreview, previewMatches } from "./internal/dispute-lines.js";
import type {
  DatamollDisputeForwardLine,
  DatamollDisputeForwardOrder,
  DatamollDisputeForwardOutcome,
  DatamollDisputeLineOutcome,
  DatamollDisputeLineStatus,
  ProviderDispute,
} from "./types.js";

export interface DatamollDisputeForwardResultParams {
  outcome: DatamollDisputeForwardOutcome;
  disputes: ProviderDispute[];
  lines: DatamollDisputeForwardLine[];
  order: DatamollDisputeForwardOrder | null;
  deadlineAt: string | null;
  requestIds: string[];
}

/**
 * What forwardDispute() did with a buyer complaint.
 *
 * `lines` repeats the lines it was given (or, for a whole-order dispute, the
 * order's lines): they are credentials, so keep them out of logs.
 */
export class DatamollDisputeForwardResult {
  readonly outcome: DatamollDisputeForwardOutcome;
  /** Datamoll disputes of this ticket that hold its forwarded lines, opened now or before. */
  readonly disputes: ProviderDispute[];
  /** One row per submitted line, in the order given (blank lines dropped). */
  readonly lines: DatamollDisputeForwardLine[];
  readonly order: DatamollDisputeForwardOrder | null;
  /** When Datamoll stops accepting disputes for the order, when known. */
  readonly deadlineAt: string | null;
  readonly requestIds: string[];

  constructor(params: DatamollDisputeForwardResultParams) {
    this.outcome = params.outcome;
    this.disputes = params.disputes;
    this.lines = params.lines;
    this.order = params.order;
    this.deadlineAt = params.deadlineAt;
    this.requestIds = params.requestIds;
  }

  /** True when Datamoll holds a dispute for at least one of the lines. */
  isForwarded(): boolean {
    return this.outcome === "opened" || this.outcome === "already_open";
  }

  disputeIds(): number[] {
    const ids: number[] = [];
    for (const dispute of this.disputes) {
      if (isInteger(dispute.id)) {
        ids.push(dispute.id);
      }
    }

    return ids;
  }

  /** Lines with the given status, for example `not_in_order`. */
  linesWithStatus(status: DatamollDisputeLineStatus): string[] {
    return this.lines.filter((row) => row.status === status).map((row) => row.line);
  }
}

/**
 * True once Datamoll has decided the dispute: `resolved` (with refunded and
 * possibly some rejected items) or `rejected`.
 */
export function isFinalDatamollDispute(dispute: { readonly status?: unknown }): boolean {
  return isRecord(dispute) && (dispute.status === "resolved" || dispute.status === "rejected");
}

/**
 * What happened to each forwarded line in one dispute, matched through the
 * `submitted_preview` Datamoll keeps for every item: `refunded`, `rejected`,
 * `pending`, or `unknown` when the line is not in this dispute (or two items
 * share its 140-character preview). `refund_amount` is what Datamoll credited
 * for the line, as a decimal string.
 */
export function getDatamollDisputeLineOutcomes(
  dispute: { readonly items?: unknown },
  lines: readonly string[],
): DatamollDisputeLineOutcome[] {
  if (!Array.isArray(lines)) {
    throw new TypeError("lines must be an array of strings.");
  }
  const items: PreviewedItem[] = [];
  for (const item of isRecord(dispute) && Array.isArray(dispute.items) ? dispute.items : []) {
    if (isRecord(item) && typeof item.submitted_preview === "string") {
      items.push(item as PreviewedItem);
    }
  }

  return lines.map((line): DatamollDisputeLineOutcome => {
    if (typeof line !== "string") {
      throw new TypeError("Each dispute line must be a string.");
    }
    const candidates = itemsForLine(items, line);
    const item = candidates.length === 1 ? candidates[0] : undefined;
    if (item === undefined) {
      return { line, status: "unknown", refund_amount: "0.00", item_id: null };
    }

    const status = (typeof item.status === "string" ? item.status : "unknown") as DatamollDisputeLineOutcome["status"];
    return {
      line,
      status,
      refund_amount: status === "refunded" ? String(item.partner_refund_amount ?? "0.00") : "0.00",
      item_id: isInteger(item.id) ? item.id : null,
    };
  });
}

/** The dispute behind a `dispute_refund` balance transaction, or null for any other transaction. */
export function getDatamollDisputeIdFromTransaction(transaction: {
  readonly type?: unknown;
  readonly reference_id?: unknown;
}): number | null {
  if (!isRecord(transaction) || transaction.type !== "dispute_refund") {
    return null;
  }

  const reference = typeof transaction.reference_id === "string" ? transaction.reference_id : "";
  const match = /^provider_dispute:(\d+):partner_refund$/.exec(reference);
  if (match === null) {
    return null;
  }

  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

type PreviewedItem = Record<string, unknown> & { submitted_preview: string };

/**
 * Items whose preview is this line: exactly, or after the same spacing and
 * separator tolerance forwardDispute() applies (the preview holds the delivered
 * text, the partner may hold the buyer's copy of it).
 */
function itemsForLine(items: readonly PreviewedItem[], line: string): PreviewedItem[] {
  const preview = linePreview(line);
  const exact = items.filter((item) => item.submitted_preview === preview);
  if (exact.length > 0) {
    return exact;
  }

  return items.filter((item) => previewMatches(item.submitted_preview, line));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}
