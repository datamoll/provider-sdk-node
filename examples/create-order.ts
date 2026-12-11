import { DatamollApiError, DatamollProviderClient } from "../src/index.js";

const client = new DatamollProviderClient({
  apiKey: process.env.DATAMOLL_PROVIDER_API_KEY,
  apiSecret: process.env.DATAMOLL_PROVIDER_API_SECRET,
  baseUrl: process.env.DATAMOLL_PROVIDER_BASE_URL,
  defaultLanguage: "en",
});

try {
  const order = await client.createOrderWithRecovery({
    product_id: 5,
    quantity: 1,
    external_order_id: `demo-${Date.now()}`,
  });

  console.log("Order created:", {
    orderId: order.data.order_id,
    status: order.data.status,
    requestId: order.requestId,
  });
} catch (error) {
  if (error instanceof DatamollApiError) {
    console.error("Datamoll error:", {
      status: error.status,
      code: error.code,
      requestId: error.requestId,
      retryable: error.retryable,
    });
    process.exitCode = 1;
  } else {
    throw error;
  }
}
