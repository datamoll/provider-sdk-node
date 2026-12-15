import {
  DatamollProviderClient,
  getDatamollDisputeIdFromTransaction,
  getDatamollDisputeLineOutcomes,
} from "../src/index.js";

// Cron job: applies Datamoll decisions to your tickets. `tracked` stands in for
// your storage: Datamoll dispute id => the ticket lines forwarded into it.
const tracked = new Map<number, string[]>([
  [501, ["user1:pass1|mail1@example.com", "user2 pass2 | mail2@example.com"]],
]);

const client = new DatamollProviderClient({
  apiKey: process.env.DATAMOLL_PROVIDER_API_KEY,
  apiSecret: process.env.DATAMOLL_PROVIDER_API_SECRET,
  baseUrl: process.env.DATAMOLL_PROVIDER_BASE_URL,
});

const state = await client.refreshDisputes([...tracked.keys()]);
for (const [disputeId, dispute] of state.final) {
  getDatamollDisputeLineOutcomes(dispute, tracked.get(disputeId) ?? []).forEach((row, index) => {
    // "refunded": Datamoll credited refund_amount to your balance, refund the buyer.
    // "rejected": tell the buyer; dispute.admin_reason explains the decision.
    console.log(`dispute ${disputeId} line ${index}: ${row.status} ${row.refund_amount}`);
  });
}
console.log(
  `pending: ${state.pending.size}, missing: ${state.missing.length}, check later: ${state.unchecked.length}`,
);

// Ledger: each refund arrives as a dispute_refund transaction.
const transactions = await client.listTransactions({ type: "dispute_refund", limit: 50 });
for (const transaction of transactions.data.items) {
  const disputeId = getDatamollDisputeIdFromTransaction(transaction);
  console.log(`transaction ${transaction.id}: dispute ${disputeId}, ${transaction.amount}`);
}
