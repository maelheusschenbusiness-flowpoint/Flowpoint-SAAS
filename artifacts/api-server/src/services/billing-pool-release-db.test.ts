/**
 * Billing Stripe : aucune connexion PostgreSQL retenue pendant les appels reseau
 * (ensureStripeCustomer). Base reelle. Verifie aussi la convergence vers UN seul
 * Customer quand un autre processus ancre un Customer pendant nos appels Stripe.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import type { PoolClient } from "pg";
import { pool } from "@workspace/db";
import { ensureStripeCustomer, _setStripeForTest } from "./ensure-stripe-customer.js";

const ORGS = Array.from({ length: 12 }, (_, i) => `bpr-org-${i}`);
const busy = () => pool.totalCount - pool.idleCount;

async function clean() {
  await pool.query(`DELETE FROM org_settings WHERE org_id = ANY($1::text[])`, [ORGS]);
}
beforeAll(clean);
afterAll(async () => { _setStripeForTest(undefined); await clean(); });

function makeStripe(samples: number[], delayMs = 80, onCreate?: (orgId: string) => Promise<void>) {
  const wait = async () => { samples.push(busy()); await new Promise((r) => setTimeout(r, delayMs)); };
  return {
    customers: {
      retrieve: vi.fn(async (id: string) => { await wait(); return { id, deleted: false }; }),
      search: vi.fn(async () => { await wait(); return { data: [] }; }),
      create: vi.fn(async (params: { metadata: { orgId: string } }, opts: { idempotencyKey: string }) => {
        await wait();
        if (onCreate) await onCreate(params.metadata.orgId);
        return { id: `cus_${opts.idempotencyKey.slice(-12)}` };
      }),
      update: vi.fn(async () => ({})),
    },
  };
}

describe("ensureStripeCustomer — connexions et concurrence (base reelle)", () => {
  it("ne retient AUCUNE connexion pendant les appels Stripe", async () => {
    const samples: number[] = [];
    _setStripeForTest(makeStripe(samples));
    const id = await ensureStripeCustomer(ORGS[0]!, { stripeCustomerId: null, email: "bpr0@example.test", firstName: "A", orgName: null }, "sk_test_x");
    expect(id).toMatch(/^cus_/);
    expect(samples.length).toBeGreaterThanOrEqual(2);        // search + create
    expect(Math.max(...samples)).toBe(0);
    const row = await pool.query(`SELECT stripe_customer_id FROM org_settings WHERE org_id=$1`, [ORGS[0]]);
    expect(row.rows[0].stripe_customer_id).toBe(id);
  });

  it("un autre processus ancre un Customer pendant nos appels Stripe : on adopte le sien (un seul Customer)", async () => {
    const org = ORGS[1]!;
    _setStripeForTest(makeStripe([], 40, async () => {
      // simule l'autre instance : elle ancre son Customer pendant notre create()
      await pool.query(`INSERT INTO org_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [org]);
      await pool.query(`UPDATE org_settings SET stripe_customer_id='cus_autre_instance' WHERE org_id=$1`, [org]);
    }));
    const id = await ensureStripeCustomer(org, { stripeCustomerId: null, email: "bpr1@example.test", firstName: "B", orgName: null }, "sk_test_x");
    expect(id).toBe("cus_autre_instance");
    const row = await pool.query(`SELECT stripe_customer_id FROM org_settings WHERE org_id=$1`, [org]);
    expect(row.rows[0].stripe_customer_id).toBe("cus_autre_instance");
  });

  it("pool reduit a 2 connexions, 10 organisations en parallele, appels Stripe lents : aucun blocage", async () => {
    // Le pool de production (max 20) est ramene a 2 connexions utilisables. Si une connexion
    // etait retenue pendant les appels Stripe (~300 ms par organisation), les 10 resolutions
    // passeraient 2 par 2 : >= 5 x 300 ms. Sans connexion retenue, elles se chevauchent.
    const max = pool.options.max ?? 20;
    const hogs = await Promise.all(Array.from({ length: max - 2 }, () => pool.connect() as unknown as Promise<PoolClient>));
    try {
      const samples: number[] = [];
      _setStripeForTest(makeStripe(samples, 150));
      const t0 = Date.now();
      const ids = await Promise.all(ORGS.slice(2).map((o, i) =>
        ensureStripeCustomer(o, { stripeCustomerId: null, email: `bpr-par-${i}@example.test`, firstName: "C", orgName: null }, "sk_test_x")));
      const ms = Date.now() - t0;
      expect(new Set(ids).size).toBe(10);                     // un Customer par organisation
      expect(Math.max(...samples) - hogs.length).toBeLessThanOrEqual(2);
      expect(ms).toBeLessThan(1_200);                         // retenue : >= 1 500 ms
    } finally {
      for (const h of hogs) h.release();
    }
  });
});
