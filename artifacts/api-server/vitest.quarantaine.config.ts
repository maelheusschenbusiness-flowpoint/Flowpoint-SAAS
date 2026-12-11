// Lance UNIQUEMENT les tests en QUARANTAINE de vitest.exclusions.mjs (jamais en CI) :
//   pnpm exec vitest run --config vitest.quarantaine.config.ts [fichier]
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config";
import { EXCLUSIONS } from "./vitest.exclusions.mjs";

const quarantaine = EXCLUSIONS.filter((e) => e.raison.startsWith("QUARANTAINE")).map((e) => e.fichier);

export default mergeConfig(
  { ...base, test: { ...base.test, include: [], exclude: [] } },
  defineConfig({ test: { include: quarantaine, exclude: ["**/node_modules/**"] } }),
);
