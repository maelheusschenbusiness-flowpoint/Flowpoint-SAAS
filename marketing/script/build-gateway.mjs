import { mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist/gateway", { recursive: true });
await build({
  entryPoints: ["gateway/src/worker.mjs"],
  outfile: "dist/gateway/worker.mjs",
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: false,
});
