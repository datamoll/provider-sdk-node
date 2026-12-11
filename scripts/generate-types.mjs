// Regenerates src/generated/openapi.ts from the Datamoll External contract.
// Inside the Datamoll monorepo the contract lives with the public docs; the
// public SDK repository carries a copy in openapi/datamoll-external.yaml.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const candidates = [
  resolve(packageDir, "../../../web/docs/provider-api/methods/datamoll-external/openapi.yaml"),
  resolve(packageDir, "openapi/datamoll-external.yaml"),
];
const spec = candidates.find((path) => existsSync(path));
if (!spec) {
  console.error("Datamoll External OpenAPI contract not found:\n" + candidates.join("\n"));
  process.exit(1);
}

const bin = resolve(packageDir, "node_modules/.bin", process.platform === "win32" ? "openapi-typescript.cmd" : "openapi-typescript");
const result = spawnSync(bin, [spec, "-o", resolve(packageDir, "src/generated/openapi.ts")], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
