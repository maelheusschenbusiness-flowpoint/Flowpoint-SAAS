/**
 * Billing Stripe : aucune connexion PostgreSQL retenue pendant les appels reseau.
 * Base reelle, pool reduit. Verifie aussi la convergence vers UN seul Customer
 * quand deux resolutions concurrentes se chevauchent.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import type Stripe from "stripe";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import { pool } from "@workspace/db";
import { ensurePendingSignupStripeCustomer } from "./pending-signup-stripe-customer.js";

const TOKENS = ["bpr-tok-1", "bpr-tok-2", "bpr-tok-3"];
const busy = () => pool.totalCount - pool.idleCount;

async function clean() {
  await pool.query(`DELETE FROM pending_signups WHERE token = ANY($1::text[])`, [TOKENS]);
}
beforeAll(async () => {
  await clean();
  for (const [i, t] of TOKENS.entries()) {
    await pool.query(
      `INSERT INTO pending_signups (token, email, first_name, last_name, company_name)
       VALUES ($1,$2,'A','B','C')`, [t, `bpr${i}@example.test`]);
  }
});
afterAll(async () => { await clean(); });

function makeStripe(samples: number[], delayMs = 60) {
  const customers = new Map<string, any>();
  const wait = async () => { samples.push(busy()); await new Promise((r) => setTimeout(r, delayMs)); };
  return {
    customers: {
      retrieve: vi.fn(async (id: string) => { await wait(); return customers.get(id) ?? { id, deleted: true }; }),
      list: vi.fn(async () => { await wait(); return { data: [...customers.values()] }; }),
      create: vi.fn(async (params: any, opts: any) => {
        await wait();
        const id = `cus_${opts.idempotencyKey.slice(-12)}`; // deterministe, comme l'idempotence Stripe
        const c = customers.get(id) ?? { id, email: params.email, metadata: params.metadata, deleted: false };
        customers.set(id, c);
        return c;
      }),
      update: vi.fn(async () => { await wait(); return {}; }),
    },
    paymentMethods: { retrieve: vi.fn(), attach: vi.fn() },
    subscriptions: { list: vi.fn(async () => { await wait(); return { data: [] }; }) },
  };
}

describe("ensurePendingSignupStripeCustomer — connexions et concurrence (base reelle)", () => {
  it("ne retient AUCUNE connexion pendant les appels Stripe", async () => {
    const samples: number[] = [];
    const stripe = makeStripe(samples);
    const r = await ensurePendingSignupStripeCustomer(stripe as unknown as Stripe, TOKENS[0]!, null);
    expect(r.customerId).toMatch(/^cus_/);
    expect(samples.length).toBeGreaterThan(2);
    expect(Math.max(...samples)).toBe(0);
    expect((await pool.query(`SELECT stripe_customer_id FROM pending_signups WHERE token=$1`, [TOKENS[0]])).rows[0].stripe_customer_id).toBe(r.customerId);
  });

  it("deux resolutions concurrentes convergent vers un seul Customer ancre", async () => {
    const stripe = makeStripe([]);
    const [a, b] = await Promise.all([
      ensurePendingSignupStripeCustomer(stripe as unknown as Stripe, TOKENS[1]!, null),
      ensurePendingSignupStripeCustomer(stripe as unknown as Stripe, TOKENS[1]!, null),
    ]);
    expect(a.customerId).toBe(b.customerId);
    expect((await pool.query(`SELECT stripe_customer_id FROM pending_signups WHERE token=$1`, [TOKENS[1]])).rows[0].stripe_customer_id).toBe(a.customerId);
  });

  it("un pool sature de resolutions lentes ne se bloque pas (12 appels simultanes, pool reduit)", async () => {
    const stripe = makeStripe([], 120);
    const t0 = Date.now();
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      ensurePendingSignupStripeCustomer(stripe as unknown as Stripe, TOKENS[2]!, null)));
    expect(new Set(results.map((r) => r.customerId)).size).toBe(1);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});
