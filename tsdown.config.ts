import { defineConfig } from "tsdown";

export default defineConfig([
  { entry: ["src/index.ts"], format: ["esm", "cjs"], dts: true, clean: true, target: "node20", platform: "node" },
  { entry: ["src/cli.ts"], format: ["esm"], dts: false, clean: false, target: "node20", platform: "node" },
]);
