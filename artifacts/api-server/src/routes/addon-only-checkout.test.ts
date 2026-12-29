/**
 * addon-only-checkout.test.ts
 *
 * End-to-end regression for the dashboard → Pricing → Checkout add-on flow of
 * an ACTIVE subscriber. The dashboard intentionally builds a cart with
 * `plan: null` (the user's subscription is untouched); checkout.html then
 * sends `plan: ""` to POST /api/billing/quote and /api/public/payment-intent.
 *
 * The reviewer-rejected regression: the quote route rejected an empty plan,
 * so subscribed users could never pay for add-ons through the required
 * pricing/cart path. These tests pin the corrected behaviour:
 *
 *  1. Empty-plan + paid add-on quotes successfully (checkoutType addon_only).
 *  2. The subscriber's EXISTING plan drives inclusion checks server-side —
 *     an add-on bundled with their plan is never charged.
 *  3. /public/payment-intent creates a PaymentIntent for the quoted amount.
 *  4. AI-credit-only carts quote as one-time (ai_credits_only).
 *  5. An empty cart (no plan, no add-ons) is still rejected.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Ces scenarios utilisent les ids de prix LIVE (PLAN_PRICE_IDS / ADDON_PRICE_IDS) avec STRIPE_SECRET_KEY :
// ils tournent en mode LIVE (separation TEST/LIVE stricte : un id LIVE n'est jamais utilise en mode TEST).
vi.hoisted(() => { process.env["STRIPE_TEST_MODE"] = "false"; });
import express from "express";
import request from "supertest";
import { PLAN_INCLUDED_ADDONS, ADDON_DEFINITIONS, ADDON_PRICE_IDS_TEST, getAddonPriceId, applyPriceGatedAddons } from "../lib/plans.js";
import { setStripeForTesting } from "../services/stripe-factory.js";

vi.hoisted(() => {
  process.env["STRIPE_TEST_PRICE_ID_STANDARD"] = "price_ci_test_standard";
  process.env["STRIPE_TEST_PRICE_ID_PRO"] = "price_ci_test_pro";
  process.env["STRIPE_TEST_PRICE_ID_ADDON_MONITORS10"] = "price_ci_test_monitors10";
  process.env["STRIPE_TEST_PRICE_AI_50K"] = "price_ci_test_ai50k";
  process.env["STRIPE_TEST_PRICE_AI_500K"] = "price_ci_test_ai500k";
});

vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

// Authenticated subscriber context: active Pro plan, trial already consumed.
const loadBillingContext = vi.fn(async (_orgId: string) => ({
  plan: "pro",
  subscriptionStatus: "active",
  stripeCustomerId: "cus_test_sub",
  email: "subscriber@x.co",
  canStartTrial: false,
  trialEndsAt: null,
}));
vi.mock("../services/billing-context.js", () => ({
  loadBillingContext: (orgId: string) => loadBillingContext(orgId),
}));
vi.mock("../services/sessions.js", () => ({
  getSession: vi.fn(async (token: string) =>
    token === "tok-subscriber" ? { orgId: "org-uuid-1", userId: "user-1" } :
    token === "tok-uuid-subscriber"
      ? { orgId: "10000000-0000-4000-8000-000000000003", userId: "user-1" }
      : null
  ),
}));
vi.mock("../services/ensure-stripe-customer.js", () => ({
  ensureStripeCustomer: vi.fn(async () => "cus_test_sub"),
}));

// Rate limiter → pass-through (its plan lookup would hit the DB).
vi.mock("../middlewares/rateLimiter.js", () => ({
  createRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  createIpRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  // public-billing now imports a per-IP limiter instead of an org-keyed one.
  publicCheckoutRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
  // Ajoute le 18/10/2026 : public-billing importe desormais aussi ce limiteur,
  // pour la telemetrie du tunnel. Ce mock enumere ses exports, il faut donc
  // l'y declarer sinon le module ne se charge plus.
  funnelEventRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

// DB pool used by finalize-checkout (session lookup + AI credit insert).
const dbQueries: Array<{ sql: string; values: unknown[] }> = [];
let canonicalAnchorCustomer: string | null = null;
vi.mock("@workspace/db", () => ({
  pool: {
    connect: async () => ({
      query: async (sql: string, values: unknown[] = []) => {
        dbQueries.push({ sql, values });
  // Verrou anti-double-facturation (checkout_subscription_claims) : le stub
  // accorde la propriete, comme le ferait un INSERT reel qui a insere.
  if (/checkout_subscription_claims/.test(sql)) {
    return /^\s*INSERT/i.test(sql)
      ? { rows: [{ subscription_id: null, inserted: true }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
        if (/FROM organizations WHERE id = \$1::uuid/.test(sql)) return { rows: [{ ok: 1 }] };
        if (/FROM user_sessions/.test(sql)) {
          return values[0] === "tok-subscriber"
            ? { rows: [{ org_id: "org-uuid-1" }] }
            : values[0] === "tok-uuid-subscriber"
              ? { rows: [{ org_id: "10000000-0000-4000-8000-000000000003" }] }
              : { rows: [] };
        }
        return { rows: [] };
      },
      release: () => {},
    }),
    query: async (sql: string, values: unknown[] = []) => {
      dbQueries.push({ sql, values });
  // Verrou anti-double-facturation (checkout_subscription_claims) : le stub
  // accorde la propriete, comme le ferait un INSERT reel qui a insere.
  if (/checkout_subscription_claims/.test(sql)) {
    return /^\s*INSERT/i.test(sql)
      ? { rows: [{ subscription_id: null, inserted: true }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
      if (/FROM organizations WHERE id = \$1::uuid/.test(sql)) return { rows: [{ ok: 1 }] };
      if (/FROM organizations WHERE id::text/.test(sql)) {
        return canonicalAnchorCustomer
          ? { rows: [{ stripe_customer_id: canonicalAnchorCustomer, subscription_status: "active" }] }
          : { rows: [] };
      }
      return { rows: [] };
    },
  },
}));

const activatedAddons: Array<{ key: string; orgId: string; qty: number }> = [];
vi.mock("../services/addons-service.js", () => ({
  activateAddon: vi.fn(async (key: string, orgId: string, qty = 1) => {
    activatedAddons.push({ key, orgId, qty });
    return true;
  }),
  deactivateAddon: vi.fn(async () => true),
  provisionPlanAddons: vi.fn(async () => {}),
}));

// Le customer Stripe du PaymentIntent appartient a l'organisation UUID authentifiee.
const CREDIT_ORG = "10000000-0000-4000-8000-000000000003";
vi.mock("../services/org-data.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/org-data.js")>()),
  findOrgByStripeCustomer: vi.fn(async () => "10000000-0000-4000-8000-000000000003"),
}));

// The router snapshots its known add-on keys at module load. Mirror Render's
// configured TEST catalogue before importing it, not after parsing has frozen.
applyPriceGatedAddons({ STRIPE_TEST_PRICE_ID_ADDON_SEO_CONTENT_DECAY_RADAR: "price_ci_test_radar" }, true);
const { default: publicBillingRouter } = await import("./public-billing.js");

function makeApp(orgId?: string, cookieToken?: string) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    if (orgId) { req.orgId = orgId; req.orgContext = { orgId, email: "subscriber@x.co" }; }
    req.cookies = cookieToken ? { fp_token: cookieToken } : {};
    next();
  });
  app.use("/api", publicBillingRouter);
  return app;
}

/** PaymentIntent de credits tel que cree par /public/payment-intent : panier serveur dans metadata.addons. */
function creditPi(addons: Record<string, number>, amount: number, extra: Record<string, string> = {}, status = "succeeded") {
  return {
    intentMetadata: { type: "ai_credits", addons: JSON.stringify(addons), orgId: CREDIT_ORG, ...extra },
    intentAmount: amount, intentStatus: status,
  };
}

/** Recording fake Stripe client — no network. */
function makeFakeStripe(opts?: {
  existingPlanSubId?: string;
  intentCustomerId?: string;
  intentMetadata?: Record<string, string>;
  intentAmount?: number;
  intentStatus?: string;
  intentLivemode?: boolean;
  refunded?: boolean;
  paymentCurrency?: string;
  failAddonSubCreate?: boolean;
  intentCreated?: number;
  paymentMethodCustomer?: string | null;
  failPaymentMethodAttach?: boolean;
}) {
  const created: any[] = [];
  const setupCreated: any[] = [];
  const subsCreated: any[] = [];
  const subsItemsCreated: any[] = [];
  const intentCreated = opts?.intentCreated ?? Math.floor(Date.now() / 1000);
  const live = opts?.intentLivemode ?? process.env["STRIPE_TEST_MODE"] !== "true";

  const existingSubData = opts?.existingPlanSubId
    ? [{
        id: opts.existingPlanSubId,
        status: "active",
        // No "source" key → not an add-on-only sub, qualifies as plan sub.
        metadata: { plan: "pro" },
        items: { data: [{ price: { id: "price_plan_pro_monthly" } }] },
      }]
    : [];
  return {
    created,
    setupCreated,
    subsCreated,
    subsItemsCreated,
    paymentIntents: {
      create: vi.fn(async (params: any) => {
        created.push(params);
        return { id: "pi_fake_1", client_secret: "pi_fake_1_secret", ...params };
      }),
      retrieve: vi.fn(async (id: string) => ({
        id,
        status: opts?.intentStatus ?? "succeeded",
        created: intentCreated,
        payment_method: "pm_fake_1",
        customer: opts?.intentCustomerId ?? "cus_test_sub",
        amount: opts?.intentAmount ?? 0, amount_received: opts?.intentAmount ?? 0,
        currency: opts?.paymentCurrency ?? "eur", livemode: live,
        latest_charge: { id: "ch_fake", paid: true, refunded: opts?.refunded ?? false,
          amount_refunded: opts?.refunded ? (opts?.intentAmount ?? 0) : 0, disputed: false,
          amount: opts?.intentAmount ?? 0, currency: opts?.paymentCurrency ?? "eur" },
        metadata: opts?.intentMetadata ?? {},
      })),
    },
    prices: {
      retrieve: vi.fn(async (priceId: string) => {
        const key = Object.keys(ADDON_DEFINITIONS).find(k => getAddonPriceId(k) === priceId);
        return { id: priceId, active: true, livemode: live, currency: "eur",
          unit_amount: key ? eur(key) : -1, recurring: { interval: "month", interval_count: 1 } };
      }),
    },
    setupIntents: {
      retrieve: vi.fn(async (id: string) => ({ id, status: "succeeded", created: intentCreated,
        payment_method: "pm_fake_1", customer: "cus_test_sub", metadata: opts?.intentMetadata ?? {} })),
      create: vi.fn(async (params: any) => {
        setupCreated.push(params);
        return { id: "seti_fake_1", client_secret: "seti_fake_1_secret", ...params };
      }),
    },
    subscriptions: {
      list: vi.fn(async () => ({
        data: [
          ...existingSubData,
          ...subsCreated.map((params: any, index: number) => ({
            id: `sub_fake_addon_${index + 1}`,
            status: "trialing",
            customer: params.customer,
            trial_end: params.trial_end,
            metadata: params.metadata,
            items: {
              data: (params.items ?? []).map((item: any, itemIndex: number) => ({
                id: `si_fake_${index}_${itemIndex}`,
                price: { id: item.price },
                quantity: item.quantity,
              })),
            },
          })),
        ],
      })),
      create: vi.fn(async (params: any) => {
        if (opts?.failAddonSubCreate) throw new Error("stripe addon subscription unavailable");
        subsCreated.push(params);
        return {
          ...params,
          id: `sub_fake_addon_${subsCreated.length}`,
          status: "trialing",
          metadata: params.metadata,
          items: {
            data: (params.items ?? []).map((item: any, index: number) => ({
              id: `si_fake_created_${index}`,
              price: { id: item.price },
              quantity: item.quantity,
            })),
          },
        };
      }),
    },
    subscriptionItems: {
      create: vi.fn(async (params: any) => {
        subsItemsCreated.push(params);
        return { id: "si_fake_1", ...params };
      }),
    },
    paymentMethods: {
      attach: vi.fn(async () => {
        if (opts?.failPaymentMethodAttach) throw Object.assign(new Error("payment method cannot be reused"), {
          type: "StripeInvalidRequestError", param: "payment_method", statusCode: 400,
        });
        return {};
      }),
      retrieve: vi.fn(async () => ({
        billing_details: { email: "subscriber@x.co" },
        customer: opts?.paymentMethodCustomer === undefined ? "cus_test_sub" : opts.paymentMethodCustomer,
      })),
    },
    customers: {
      retrieve: vi.fn(async () => ({ id: "cus_test_sub", deleted: false })),
      list: vi.fn(async () => ({ data: [] })),
      update: vi.fn(async () => ({})),
      create: vi.fn(async () => ({ id: "cus_test_sub" })),
    },
  };
}

const PRO_BUNDLE = PLAN_INCLUDED_ADDONS["pro"] ?? new Set<string>();
/** A recurring add-on the mocked pro subscriber genuinely has to pay for. */
const PAID_ADDON = Object.entries(ADDON_DEFINITIONS)
  .find(([k, d]) => !d.oneTime && !PRO_BUNDLE.has(k))![0];
const eur = (k: string) => Math.round(ADDON_DEFINITIONS[k]!.priceEur * 100);
const paidAddonPi = (addons: Record<string, boolean | number> = { [PAID_ADDON]: true }, orgId = "org-uuid-1") => ({
  intentMetadata: { source: "checkout_payment", flowpoint_cart: "true", plan: "", orgId, org_id: orgId,
    addons: JSON.stringify(addons), addon_quote_plan: "pro" },
  intentAmount: Object.entries(addons).reduce((sum, [k, q]) => sum + eur(k) * Number(q), 0),
});

/** An add-on the mocked subscriber's plan (pro) already bundles, if any. */
const PRO_INCLUDED = [...PRO_BUNDLE].find(k => ADDON_DEFINITIONS[k]);

const PREV_NODE_ENV = process.env["NODE_ENV"];
beforeEach(() => {
  // setStripeForTesting refuses to run under NODE_ENV=production (correct in
  // prod; here we are in vitest, so force a test env for the injection).
  process.env["NODE_ENV"] = "test";
  process.env["STRIPE_SECRET_KEY"] ||= "sk_live_dummy_for_tests";
  // CI force STRIPE_TEST_MODE=true : en mode test seule une cle sk_test_ est utilisable (jamais LIVE).
  process.env["STRIPE_TEST_KEY"] ||= "sk_test_dummy_for_tests";
  canonicalAnchorCustomer = null;
  setStripeForTesting(makeFakeStripe());
});
afterEach(() => {
  setStripeForTesting(null);
  canonicalAnchorCustomer = null;
  if (PREV_NODE_ENV === undefined) delete process.env["NODE_ENV"];
  else process.env["NODE_ENV"] = PREV_NODE_ENV;
});

describe("active subscriber — add-on-only quote (empty plan)", () => {
  it("quotes a paid add-on with plan:'' instead of rejecting the cart", async () => {
    const r = await request(makeApp("org-uuid-1"))
      .post("/api/billing/quote")
      .send({ plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(200);
    expect(r.body.quote.checkoutType).toBe("addon_only");
    expect(r.body.quote.plan).toBeNull();
    expect(r.body.quote.amountDueTodayMinor).toBe(eur(PAID_ADDON));
    expect(r.body.quote.paymentIntentAmountMinor).toBe(eur(PAID_ADDON));
  });

  it("honours the subscriber's existing plan for inclusions (bundled add-on costs 0)", async () => {
    if (!PRO_INCLUDED) return; // pro bundles nothing billable — nothing to pin
    const r = await request(makeApp("org-uuid-1"))
      .post("/api/billing/quote")
      .send({ plan: "", addons: { [PRO_INCLUDED]: true } });
    expect(r.status).toBe(200);
    const line = r.body.quote.lines.find((l: any) => l.key === PRO_INCLUDED);
    expect(line.includedInPlan).toBe(true);
    expect(line.amountMinor).toBe(0);
    expect(r.body.quote.amountDueTodayMinor).toBe(0);
    expect(loadBillingContext).toHaveBeenCalledWith("org-uuid-1");
  });

  it("still charges full price for an anonymous empty-plan cart (no plan context)", async () => {
    if (!PRO_INCLUDED) return;
    const r = await request(makeApp())
      .post("/api/billing/quote")
      .send({ plan: "", addons: { [PRO_INCLUDED]: true } });
    expect(r.status).toBe(200);
    expect(r.body.quote.amountDueTodayMinor).toBe(eur(PRO_INCLUDED));
  });

  it("quotes AI credit packs as a one-time purchase", async () => {
    const r = await request(makeApp("org-uuid-1"))
      .post("/api/billing/quote")
      .send({ plan: "", addons: { aiCreditsPack50k: 1 } });
    expect(r.status).toBe(200);
    expect(r.body.quote.checkoutType).toBe("ai_credits_only");
    expect(r.body.quote.lines[0].interval).toBe("one_time");
  });

  it("rejects a cart with neither plan nor billable add-ons", async () => {
    const r = await request(makeApp("org-uuid-1"))
      .post("/api/billing/quote")
      .send({ plan: "", addons: {} });
    expect(r.status).toBe(400);
  });
});

describe("active subscriber — payment initiation (checkout.html path)", () => {
  it("creates a PaymentIntent for exactly the quoted add-on amount", async () => {
    const fake = makeFakeStripe();
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1"))
      .post("/api/public/payment-intent")
      .send({ plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe("payment");
    expect(r.body.immediateAmount).toBe(eur(PAID_ADDON));
    expect(r.body.clientSecret).toBe("pi_fake_1_secret");
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0].amount).toBe(eur(PAID_ADDON));
    // Charged to the subscriber's own Stripe customer, not an anonymous PI.
    expect(fake.created[0].customer).toBe("cus_test_sub");
    expect(fake.created[0].setup_future_usage).toBe("off_session");
  });

  it("prepares recurring add-on renewals in a mixed cart without saving a card for credits alone", async () => {
    const fake = makeFakeStripe();
    setStripeForTesting(fake);
    const mixed = await request(makeApp("org-uuid-1"))
      .post("/api/public/payment-intent")
      .send({ plan: "", addons: { [PAID_ADDON]: true, aiCreditsPack50k: 1 } });
    expect(mixed.status).toBe(200);
    expect(fake.created[0].setup_future_usage).toBe("off_session");
    const credits = await request(makeApp("org-uuid-1"))
      .post("/api/public/payment-intent")
      .send({ plan: "", addons: { aiCreditsPack50k: 1 } });
    expect(credits.status).toBe(200);
    expect(fake.created[1].setup_future_usage).toBeUndefined();
  });

  it("does not charge a standalone monthly add-on when the customer cannot be resolved", async () => {
    const fake = makeFakeStripe();
    setStripeForTesting(fake);
    const { ensureStripeCustomer } = await import("../services/ensure-stripe-customer.js");
    vi.mocked(ensureStripeCustomer).mockRejectedValueOnce(new Error("customer unavailable"));
    const r = await request(makeApp("org-uuid-1"))
      .post("/api/public/payment-intent")
      .send({ plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("BILLING_CUSTOMER_UNAVAILABLE");
    expect(fake.created).toHaveLength(0);
  });

  it("never asks a bundled add-on to be paid at payment initiation", async () => {
    if (!PRO_INCLUDED) return;
    const fake = makeFakeStripe();
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1"))
      .post("/api/public/payment-intent")
      .send({ plan: "", addons: { [PRO_INCLUDED]: true } });
    // Nothing to collect and no plan → the route must not mint a bogus 0€ PI.
    expect(fake.created).toHaveLength(0);
    expect(r.status).toBe(400);
  });

  it("resolves an authenticated Bearer session before creating a plan SetupIntent", async () => {
    const fake = makeFakeStripe();
    setStripeForTesting(fake);
    const r = await request(makeApp())
      .post("/api/public/payment-intent")
      .set("Authorization", "Bearer tok-subscriber")
      .send({ plan: "pro", addons: {} });

    expect(r.status).toBe(200);
    expect(r.body.mode).toBe("setup");
    expect(fake.setupCreated).toHaveLength(1);
    expect(fake.setupCreated[0].customer).toBe("cus_test_sub");
    expect(fake.setupCreated[0].metadata.orgId).toBe("org-uuid-1");
  });
});

describe("authenticated plan finalize — canonical Customer invariant", () => {
  it("accepts the payment return when intent and organization share the same Customer", async () => {
    canonicalAnchorCustomer = "cus_test_sub";
    const fake = makeFakeStripe({ intentCustomerId: "cus_test_sub" });
    setStripeForTesting(fake);

    const r = await request(makeApp(undefined, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_same_customer", intentType: "payment", plan: "pro", addons: {} });

    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(fake.customers.create).not.toHaveBeenCalled();
    expect(fake.subsCreated).toHaveLength(1);
    expect(fake.subsCreated[0].customer).toBe("cus_test_sub");
  });

  it("fails closed instead of attaching a different Customer to the organization", async () => {
    canonicalAnchorCustomer = "cus_test_sub";
    const fake = makeFakeStripe({ intentCustomerId: "cus_other" });
    setStripeForTesting(fake);

    const r = await request(makeApp(undefined, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_other_customer", intentType: "payment", plan: "pro", addons: {} });

    expect(r.status).toBe(409);
    expect(r.body.error).toBe("billing_customer_mismatch");
    expect(fake.customers.create).not.toHaveBeenCalled();
    expect(fake.subsCreated).toHaveLength(0);
  });
});

describe("active subscriber — finalize-checkout provisions the add-on (no plan)", () => {
  beforeEach(() => { activatedAddons.length = 0; dbQueries.length = 0; });

  it("creates a dedicated add-on subscription without moving items onto the plan", async () => {
    // Plan subscription is not modified; each checkout gets an independently renewing add-on sub.
    const intentCreated = Math.floor(Date.now() / 1000) - 120;
    const fake = makeFakeStripe({ ...paidAddonPi(), intentCreated });
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_fake_1", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.checkoutType).toBe("addon_only");
    expect(r.body.addons).toContain(PAID_ADDON);
    // Recurring subscription starts at month 2 (trial_end set) — month 1 was the PI.
    expect(fake.subsCreated).toHaveLength(1);
    expect(fake.subsCreated[0].items).toEqual([{ price: expect.stringMatching(/^price_/), quantity: 1 }]);
    expect(fake.subsCreated[0].trial_end).toBe(intentCreated + 30 * 24 * 60 * 60);
    expect(fake.paymentMethods.attach).not.toHaveBeenCalled();
    expect(fake.subsCreated[0].metadata.org_id).toBe("org-uuid-1");
    expect(fake.subsCreated[0].metadata.addonSub).toBe("true");
    // No subscriptionItems.create called (no existing sub to add to).
    expect(fake.subsItemsCreated).toHaveLength(0);
    // Entitlement granted immediately, not left to webhook latency.
    expect(activatedAddons).toEqual([{ key: PAID_ADDON, orgId: "org-uuid-1", qty: 1 }]);
  });

  it("leaves the existing plan subscription unchanged when buying an add-on", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi(), existingPlanSubId: "sub_existing_plan" });
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_fake_5", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.checkoutType).toBe("addon_only");
    expect(fake.subsCreated).toHaveLength(1);
    expect(fake.subsCreated[0].metadata.addonSub).toBe("true");
    expect(fake.subsItemsCreated).toHaveLength(0);
    // Entitlement granted immediately regardless of which Stripe path was taken.
    expect(activatedAddons.some(a => a.key === PAID_ADDON && a.orgId === "org-uuid-1")).toBe(true);
  });

  it("sums the same quantity add-on across independent monthly subscriptions", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi({ monitorsPack10: 1 }), existingPlanSubId: "sub_existing_plan" });
    setStripeForTesting(fake);

    for (const intentId of ["pi_qty_purchase_1", "pi_qty_purchase_2"]) {
      const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
        .post("/api/public/finalize-checkout")
        .send({ intentId, intentType: "payment", plan: "", addons: { monitorsPack10: 1 } });
      expect(r.status).toBe(200);
    }

    expect(fake.subsCreated).toHaveLength(2);
    expect(fake.subsCreated.every((sub: any) => sub.metadata.addonSub === "true")).toBe(true);
    expect(activatedAddons.filter(a => a.key === "monitorsPack10").at(-1)?.qty).toBe(2);
  });

  it("does not attempt a subscription or new charge after an unusable legacy payment method", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi(), paymentMethodCustomer: null, failPaymentMethodAttach: true });
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_legacy_single_use", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(500);
    expect(r.body.addonProvisioningFailed).toBe(true);
    expect(fake.paymentMethods.attach).toHaveBeenCalledTimes(1);
    expect(fake.subsCreated).toHaveLength(0);
    expect(fake.created).toHaveLength(0);
    expect(activatedAddons).toHaveLength(0);
  });

  it("rejects a recurring add-on intent for a different Stripe customer", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi(), intentCustomerId: "cus_other" });
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_wrong_customer", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(409);
    expect(fake.paymentMethods.attach).not.toHaveBeenCalled();
    expect(fake.subsCreated).toHaveLength(0);
    expect(activatedAddons).toHaveLength(0);
  });

  it("rejects a payment method attached to another customer", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi(), paymentMethodCustomer: "cus_other" });
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_wrong_method_customer", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(409);
    expect(fake.paymentMethods.attach).not.toHaveBeenCalled();
    expect(fake.subsCreated).toHaveLength(0);
    expect(activatedAddons).toHaveLength(0);
  });

  it("does not grant an entitlement when Stripe cannot create the recurring subscription", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi(), failAddonSubCreate: true });
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_failed_addon_sub", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });

    expect(r.status).toBe(500);
    expect(r.body.addonProvisioningFailed).toBe(true);
    expect(activatedAddons).toHaveLength(0);
  });

  it("rejects a fake cart, underpayment, refund, foreign tenant and mismatched mode before any renewal", async () => {
    const base = paidAddonPi();
    for (const opts of [
      { ...base, intentMetadata: {} },
      { ...base, intentAmount: base.intentAmount - 1 },
      { ...base, refunded: true },
      { ...base, paymentCurrency: "usd" },
      { ...base, intentLivemode: false },
      paidAddonPi({ [PAID_ADDON]: true }, "other-org"),
    ]) {
      const fake = makeFakeStripe(opts);
      setStripeForTesting(fake);
      const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
        .post("/api/public/finalize-checkout")
        .send({ intentId: "pi_invalid_proof", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
      expect([409, 422]).toContain(r.status);
      expect(fake.subsCreated).toHaveLength(0);
      expect(activatedAddons).toHaveLength(0);
    }
  });

  it("does not grant a monthly add-on for a SetupIntent", async () => {
    const fake = makeFakeStripe(paidAddonPi());
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "seti_unpaid", intentType: "setup", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(422);
    expect(fake.subsCreated).toHaveLength(0);
    expect(activatedAddons).toHaveLength(0);
  });

  it("ignores an altered browser selection and reuses the already provisioned renewal on replay", async () => {
    const fake = makeFakeStripe(paidAddonPi());
    setStripeForTesting(fake);
    for (const attempted of [{ monitorsPack10: 2 }, {}]) {
      const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
        .post("/api/public/finalize-checkout")
        .send({ intentId: "pi_replayed", intentType: "payment", plan: "", addons: attempted });
      expect(r.status, r.body.error).toBe(200);
      expect(r.body.addons).toEqual([PAID_ADDON]);
    }
    expect(fake.subsCreated).toHaveLength(1);
    expect(fake.created).toHaveLength(0);
  });

  it("sends a stale unpaid-renewal attempt to reconciliation rather than creating a second charge", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi(), intentCreated: Math.floor(Date.now()/1000) - 25*3600 });
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_old", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(409);
    expect(r.body.reconciliation_required).toBe(true);
    expect(fake.subsCreated).toHaveLength(0);
    expect(activatedAddons).toHaveLength(0);
  });

  it("credits AI packs idempotently for a credits-only cart", async () => {
    const fake = makeFakeStripe(creditPi({ aiCreditsPack50k: 1 }, 400));
    setStripeForTesting(fake);
    const r = await request(makeApp(CREDIT_ORG, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_fake_2", intentType: "payment", plan: "", addons: { aiCreditsPack50k: 1 } });
    expect(r.status).toBe(200);
    expect(r.body.checkoutType).toBe("ai_credits_only");
    const insert = dbQueries.find(q => /INSERT INTO ai_credit_purchases/.test(q.sql));
    expect(insert).toBeDefined();
    // Key must match acp_pi_<intentId> — same format the payment_intent.succeeded webhook uses.
    expect(insert!.values[0]).toBe("acp_pi_pi_fake_2");
    expect(insert!.values[1]).toBe(CREDIT_ORG);
    expect(insert!.values[3]).toBe(50000);
    expect(fake.subsCreated).toHaveLength(0); // one-time — no subscription
  });

  it("rejects finalize without an authenticated session", async () => {
    const r = await request(makeApp())
      .post("/api/public/finalize-checkout")
      .send({ intentId: "pi_fake_3", intentType: "payment", plan: "", addons: { [PAID_ADDON]: true } });
    expect(r.status).toBe(401);
    expect(activatedAddons).toHaveLength(0);
  });
});

// ── AI credits idempotency — all order combinations ───────────────────────────
// The idempotency guarantee: regardless of which actor (webhook or finalize-checkout)
// credits the org first, and regardless of replays, the org receives credits exactly once.
// Both paths use the same key: acp_pi_<intentId>.  The DB UNIQUE constraint + ON CONFLICT
// DO NOTHING enforces the invariant at persistence time.
describe("AI credits idempotency — all order combinations", () => {
  const AI_PACK   = "aiCreditsPack500k";
  const CREDITS   = 500000;
  const INTENT_ID = "pi_idem_test";

  beforeEach(() => { dbQueries.length = 0; activatedAddons.length = 0; });

  function allCreditInserts() {
    return dbQueries.filter(q => /INSERT INTO ai_credit_purchases/.test(q.sql));
  }

  // ── T1: Normal — finalize-checkout runs, credits ×1 ──────────────────────
  it("T1 — normal return: finalize-checkout credits the org exactly once", async () => {
    const fake = makeFakeStripe(creditPi({ [AI_PACK]: 1 }, 1900));
    setStripeForTesting(fake);
    const r = await request(makeApp(CREDIT_ORG, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: INTENT_ID, intentType: "payment", plan: "", addons: { [AI_PACK]: 1 } });
    expect(r.status).toBe(200);
    expect(r.body.checkoutType).toBe("ai_credits_only");
    expect(r.body.credits).toBe(CREDITS);
    const inserts = allCreditInserts();
    expect(inserts).toHaveLength(1);
    // Key matches the payment_intent.succeeded webhook exactly.
    expect(inserts[0].values[0]).toBe(`acp_pi_${INTENT_ID}`);
    expect(inserts[0].values[3]).toBe(CREDITS);
    expect(inserts[0].values[6]).toBe(INTENT_ID); // stripe_payment_intent column
    expect(fake.subsCreated).toHaveLength(0); // one-time — no recurring subscription
  });

  // ── T2: finalize-checkout called twice (browser reload / double-submit) ───
  it("T2 — double finalize: both calls return 200, same idempotency key used both times", async () => {
    const fake = makeFakeStripe(creditPi({ [AI_PACK]: 1 }, 1900));
    setStripeForTesting(fake);
    const body = { intentId: INTENT_ID, intentType: "payment", plan: "", addons: { [AI_PACK]: 1 } };
    const r1 = await request(makeApp(CREDIT_ORG, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout").send(body);
    expect(r1.status).toBe(200);
    const r2 = await request(makeApp(CREDIT_ORG, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout").send(body);
    expect(r2.status).toBe(200);
    const inserts = allCreditInserts();
    // Two SQL statements were issued — both ON CONFLICT DO NOTHING.
    // The DB constraint prevents the second row from being persisted.
    expect(inserts).toHaveLength(2);
    expect(inserts[0].values[0]).toBe(`acp_pi_${INTENT_ID}`);
    expect(inserts[1].values[0]).toBe(`acp_pi_${INTENT_ID}`); // same key → DB no-op
  });

  // ── T3: Webhook arrives first, then finalize-checkout ───────────────────
  // Simulated by pre-inserting the webhook's row into the in-memory query log,
  // then verifying finalize uses the identical key (which the DB would reject).
  it("T3 — webhook then finalize: finalize uses the same key the webhook would have used", async () => {
    // Pre-populate the mock DB log as if the webhook already ran.
    dbQueries.push({
      sql: `INSERT INTO ai_credit_purchases (id, org_id, pack, credits, ...) VALUES ($1,...) ON CONFLICT (id) DO NOTHING`,
      values: [`acp_pi_${INTENT_ID}`, "org-uuid-1", AI_PACK, CREDITS, 0, "", INTENT_ID],
    });
    const insertsBefore = allCreditInserts().length;

    const fake = makeFakeStripe(creditPi({ [AI_PACK]: 1 }, 1900));
    setStripeForTesting(fake);
    const r = await request(makeApp(CREDIT_ORG, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: INTENT_ID, intentType: "payment", plan: "", addons: { [AI_PACK]: 1 } });
    expect(r.status).toBe(200);

    const insertsAfter = allCreditInserts();
    // The new finalize insert has the same key as the pre-existing "webhook" row.
    const finalizeInsert = insertsAfter[insertsBefore]; // the one finalize added
    expect(finalizeInsert).toBeDefined();
    expect(finalizeInsert.values[0]).toBe(`acp_pi_${INTENT_ID}`); // collides → DB no-op
  });

  // ── T4: finalize-checkout first, then webhook ────────────────────────────
  // Verified by confirming finalize uses acp_pi_<intentId> — the same key
  // the payment_intent.succeeded handler inserts at stripe-webhook.ts line 903.
  it("T4 — finalize then webhook: idempotency key is acp_pi_<intentId> on BOTH sides", async () => {
    const fake = makeFakeStripe(creditPi({ [AI_PACK]: 1 }, 1900));
    setStripeForTesting(fake);
    const r = await request(makeApp(CREDIT_ORG, "tok-uuid-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: INTENT_ID, intentType: "payment", plan: "", addons: { [AI_PACK]: 1 } });
    expect(r.status).toBe(200);
    const inserts = allCreditInserts();
    expect(inserts[0].values[0]).toBe(`acp_pi_${INTENT_ID}`); // finalize key
    // Webhook key (from stripe-webhook.ts:903): `acp_pi_${piId}` where piId = intentId.
    const webhookKey = `acp_pi_${INTENT_ID}`;
    expect(inserts[0].values[0]).toBe(webhookKey); // same key — DB constraint prevents duplicate
  });

  // ── T5: PaymentIntent metadata carries type=ai_credits for webhook fallback ──
  // (closed-tab recovery: user pays but closes browser before checkout-return runs)
  it("T5 — closed-tab recovery: payment-intent endpoint tags PI metadata with type=ai_credits + orgId", async () => {
    const fake = makeFakeStripe();
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/payment-intent")
      .send({ plan: "", addons: { [AI_PACK]: 1 }, mode: "payment" });
    expect(r.status).toBe(200);
    // The PaymentIntent must have been created with type=ai_credits in metadata.
    expect(fake.created).toHaveLength(1);
    const piParams = fake.created[0];
    expect(piParams.metadata?.type).toBe("ai_credits");
    expect(piParams.metadata?.pack).toBe(AI_PACK);
    expect(piParams.metadata?.credits).toBe(String(CREDITS));
    expect(piParams.metadata?.orgId).toBe("org-uuid-1");
    // The webhook can now attribute credits even if finalize is never called.
  });

  // ── T6: Failed payment — 0 credits ──────────────────────────────────────
  it("T6 — failed payment: finalize-checkout requires intentType=payment and a succeeded PI — 400 if PI not succeeded", async () => {
    const fake = makeFakeStripe();
    // Override retrieve to return a failed PI.
    fake.paymentIntents.retrieve = vi.fn(async (id: string) => ({
      id,
      status: "requires_payment_method", // payment failed
      created: Math.floor(Date.now() / 1000),
      payment_method: "" as string,        // no PM attached on failure
      customer: "cus_test_sub",
      amount: 0, amount_received: 0, currency: "eur", livemode: false,
      latest_charge: { id: "ch_failed_fixture", paid: false, refunded: false, amount_refunded: 0, disputed: false, amount: 0, currency: "eur" },
      metadata: {} as Record<string, string>,
    }));
    setStripeForTesting(fake);
    const r = await request(makeApp("org-uuid-1", "tok-subscriber"))
      .post("/api/public/finalize-checkout")
      .send({ intentId: INTENT_ID, intentType: "payment", plan: "", addons: { [AI_PACK]: 1 } });
    // Must reject the finalize — payment did not succeed.
    expect([400, 402, 422]).toContain(r.status);
    expect(allCreditInserts()).toHaveLength(0); // 0 credits attributed
  });
});


// ── Composition du panier : finalize-checkout applique la MEME source de verite que le webhook ──
describe("finalize-checkout — credits = panier serveur du PaymentIntent (jamais le corps)", () => {
  beforeEach(() => { dbQueries.length = 0; activatedAddons.length = 0; });
  const inserts = () => dbQueries.filter(q => /INSERT INTO ai_credit_purchases/.test(q.sql));
  const finalize = (fake: unknown, body: Record<string, unknown>) => {
    setStripeForTesting(fake as never);
    return request(makeApp(CREDIT_ORG, "tok-uuid-subscriber")).post("/api/public/finalize-checkout")
      .send({ intentType: "payment", plan: "", ...body });
  };

  it("quantite 2 : 100 000 credits (ancien code : 50 000, sous-credit)", async () => {
    const r = await finalize(makeFakeStripe(creditPi({ aiCreditsPack50k: 2 }, 800)), { intentId: "pi_q2", addons: { aiCreditsPack50k: 2 } });
    expect(r.status).toBe(200);
    expect(r.body.credits).toBe(100000);
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]!.values[3]).toBe(100000);
  });
  it("corps de requete gonfle (500k) alors que le PaymentIntent paye 50k : seuls 50 000 credits", async () => {
    const r = await finalize(makeFakeStripe(creditPi({ aiCreditsPack50k: 1 }, 400)), { intentId: "pi_inflate", addons: { aiCreditsPack500k: 1 } });
    expect(r.status).toBe(200);
    expect(inserts()[0]!.values[3]).toBe(50000);
  });
  it("corps de requete tronque : les credits payes ne sont pas perdus", async () => {
    const r = await finalize(makeFakeStripe(creditPi({ aiCreditsPack50k: 3 }, 1200)), { intentId: "pi_trunc", addons: { monitorsPack10: 1 } });
    expect(r.status).toBe(200);
    expect(inserts()[0]!.values[3]).toBe(150000);
  });
  it("montant recu different du catalogue : aucun credit, 422", async () => {
    const r = await finalize(makeFakeStripe(creditPi({ aiCreditsPack50k: 2 }, 400)), { intentId: "pi_short", addons: { aiCreditsPack50k: 2 } });
    expect(r.status).toBe(422);
    expect(inserts()).toHaveLength(0);
  });
  it("paiement en cours (processing) : aucun credit tant que non reussi (le webhook creditera)", async () => {
    const r = await finalize(makeFakeStripe(creditPi({ aiCreditsPack50k: 1 }, 400, {}, "processing")), { intentId: "pi_proc", addons: { aiCreditsPack50k: 1 } });
    expect(inserts()).toHaveLength(0);
    expect([200, 202, 400]).toContain(r.status);
  });
  it("quantite invalide dans le panier du PaymentIntent : aucun credit", async () => {
    const r = await finalize(makeFakeStripe(creditPi({ aiCreditsPack50k: 0.5 }, 400)), { intentId: "pi_badq", addons: { aiCreditsPack50k: 1 } });
    expect(r.status).toBe(422);
    expect(inserts()).toHaveLength(0);
  });
  it("panier mixte credits x2 + add-on recurrent : credits = 100 000 exactement", async () => {
    const fake = makeFakeStripe({ ...paidAddonPi({ aiCreditsPack50k: 2, [PAID_ADDON]: 1 }, CREDIT_ORG), existingPlanSubId: "sub_existing_plan" });
    const r = await finalize(fake, { intentId: "pi_mixed", addons: { aiCreditsPack50k: 2, [PAID_ADDON]: 1 } });
    expect(r.status).toBe(200);
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]!.values[3]).toBe(100000);
  });
});

describe("Render TEST regression — SEO Content Decay Radar as standalone purchase", () => {
  it("collects exactly 1200 EUR minor units and prepares the recurring TEST payment method", async () => {
    const fake = makeFakeStripe();
    setStripeForTesting(fake);
    vi.stubEnv("STRIPE_TEST_MODE", "true");
    vi.stubEnv("STRIPE_TEST_KEY", "sk_test_ci_radar_dummy");
    try {
      const r = await request(makeApp("org-uuid-1"))
        .post("/api/public/payment-intent")
        .send({ plan: "", addons: { seoContentDecayRadar: true } });
      expect(r.status, r.body.error ?? r.body.code ?? "Radar TEST checkout").toBe(200);
      expect(r.body.quote.checkoutType).toBe("addon_only");
      expect(r.body.quote.lines[0].priceId).toBe("price_ci_test_radar");
      expect(fake.created).toHaveLength(1);
      expect(fake.created[0]).toMatchObject({
        amount: 1200, currency: "eur", customer: "cus_test_sub", setup_future_usage: "off_session",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
