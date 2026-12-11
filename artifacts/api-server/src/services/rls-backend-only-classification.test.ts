/**
 * Classification des tables « backend-only » de l'audit RLS au demarrage.
 *
 * checkout_post_tokens porte org_id et pose volontairement quatre policies
 * tenant_* (init-checkout-post-tokens.ts). La lister comme backend-only
 * produisait, a chaque boot, l'avertissement faux
 * « backend-only table has 4 client-facing policy(ies) — unexpected ».
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@workspace/db", () => ({ pool: {} }));
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import fs from "node:fs";
import path from "node:path";
import { BACKEND_ONLY_TABLES } from "./init-rls-migration.js";
import { CHECKOUT_POST_TOKENS_TABLE } from "./init-checkout-post-tokens.js";

describe("audit RLS — classification backend-only", () => {
  it("checkout_post_tokens n'est pas backend-only (elle a des policies tenant voulues)", () => {
    expect(BACKEND_ONLY_TABLES).not.toContain(CHECKOUT_POST_TOKENS_TABLE);
  });

  it("l'init de checkout_post_tokens pose bien 4 policies tenant_* sur org_id", () => {
    const src = fs.readFileSync(path.join(__dirname, "init-checkout-post-tokens.ts"), "utf8");
    for (const op of ["select", "insert", "update", "delete"]) {
      expect(src).toContain(`"tenant_${op}" ON checkout_post_tokens`);
    }
  });

  it("les vraies tables backend-only restent classees (deny-all explicite)", () => {
    for (const t of ["pending_signups", "checkout_subscription_claims", "schema_migrations"]) {
      expect(BACKEND_ONLY_TABLES).toContain(t);
    }
  });
});
