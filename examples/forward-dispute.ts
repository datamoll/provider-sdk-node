import { DatamollProviderClient, getDatamollRequestId, isRetryableDatamollError } from "../src/index.js";

// Run when a buyer opens a dispute on your storefront. The ticket below stands
// in for your own ticket record and the sale it belongs to.
const ticket = {
  id: "4512",
  datamollExternalOrderId: process.env.DATAMOLL_EXTERNAL_ORDER_ID ?? "partner-order-8c1f",
  message: "Two of the accounts ask for a phone number at login.",
  lines: ["user1:pass1|mail1@example.com", "user2 pass2 | mail2@example.com"],
};

const client = new DatamollProviderClient({
  apiKey: process.env.DATAMOLL_PROVIDER_API_KEY,
  apiSecret: process.env.DATAMOLL_PROVIDER_API_SECRET,
  baseUrl: process.env.DATAMOLL_PROVIDER_BASE_URL,
});

try {
  const result = await client.forwardDispute({
    ticket_id: `ticket-${ticket.id}`,
    external_order_id: ticket.datamollExternalOrderId,
    reason: ticket.message,
    lines: ticket.lines,
  });

  // Store per line: row.line, row.status, row.dispute_id.
  // Print statuses only: the lines themselves are credentials.
  console.log({
    outcome: result.outcome,
    disputeIds: result.disputeIds(),
    lineStatuses: result.lines.map((row) => row.status),
    deadlineAt: result.deadlineAt,
  });
} catch (error) {
  if (isRetryableDatamollError(error)) {
    // Network, rate limit or server error: keep the ticket in a retry queue and
    // forward it again later with the same arguments.
    console.error("Retry later, request", getDatamollRequestId(error));
    process.exitCode = 75;
  } else {
    throw error;
  }
}
