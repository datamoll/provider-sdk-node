import { DatamollProviderClient } from "../src/index.js";

const client = new DatamollProviderClient({
  apiKey: process.env.DATAMOLL_PROVIDER_API_KEY,
  apiSecret: process.env.DATAMOLL_PROVIDER_API_SECRET,
  baseUrl: process.env.DATAMOLL_PROVIDER_BASE_URL,
  defaultLanguage: "en",
});

const lastSyncAt = process.env.DATAMOLL_CATALOG_SYNC_FROM;

const result = await client.pollCatalog(
  {
    updated_since: lastSyncAt,
    limit: 100,
    only_in_stock: true,
  },
  {
    onItem: async (product) => {
      console.log("Sync product:", product);
    },
  },
);

console.log("Catalog sync result:", result);
