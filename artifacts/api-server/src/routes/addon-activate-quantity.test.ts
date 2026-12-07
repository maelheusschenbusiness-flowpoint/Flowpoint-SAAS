/**
 * addon-activate-quantity.test.ts — quantity flow integration tests
 *
 * Proves that a UI/API request `POST /addons/:key/activate { quantity: N }`
 * carries N end-to-end:
 *   1. syncAddonWithStripe receives quantity N (Stripe subscription item qty).
 *   2. activateAddon receives quantity N (persisted to org_addons.quantity).
 *   3. quantity is clamped server-side (1..20) and defaults to 1 when absent.
 *   4. flag add-ons ignore quantity (always 1 pack semantics).
 *
 * Strategy: mount only the addons router with a minimal Express app; all
 * heavy deps (Stripe sync, DB persistence, org data) are mocked so no real
 * DB/Stripe connection is needed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

// ─── Recorded calls ───────────────────────────────────────────────────────────
let stripeSyncCalls: Array<{ key: string; action: string; quantity?: number }>;
let activateCalls: Array<{ key: string; orgId: string; quantity?: number }>;
let mockPlan = "standard";
// Configurable sync result — lets tests simulate every unsynced Stripe outcome.
let mockSyncResult: { synced: boolean; reason: string };

// The route requires an active-mode price before reaching mocked billing. Keep
// these quantity tests independent of Stripe catalog environment configuration.
const { mockGetAddonPriceId } = vi.hoisted(() => ({
  mockGetAddonPriceId: vi.fn((): string | undefined => "price_test_fixture"),
}));

// ─── Mocks (must precede dynamic import of the router) ────────────────────────
vi.mock("../lib/plans.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/plans.js")>();
  return { ...actual, getAddonPriceId: mockGetAddonPriceId };
});

vi.mock("../services/addon-stripe-sync.js", () => ({
  syncAddonWithStripe: vi.fn(async (_orgId: string, key: string, action: string, quantity?: number) => {
    stripeSyncCalls.push({ key, action, quantity });
    return mockSyncResult;
  }),
}));

vi.mock("../services/addons-service.js", () => ({
  activateAddon: vi.fn(async (key: string, orgId: string, quantity?: number) => {
    activateCalls.push({ key, orgId, quantity });
    return true;
  }),
  deactivateAddon: vi.fn(async () => true),
  getOrgAddons: vi.fn(async () => ({})),
  addExtraAICredits: vi.fn(async () => true),
  getQuotaLimits: vi.fn(() => ({ audits: 0, monitors: 0, reports: 0, exports: 0, seats: 0, retention: 30 })),
  ADDON_DEFINITIONS: {
    monitorsPack10:  { name: "+10 Monitors" },
    monitorsPack50:  { name: "+50 Monitors" },
    auditsPack200:   { name: "+200 Audits" },
    auditsPack1000:  { name: "+1,000 Audits" },
    pdfPack200:      { name: "+200 PDF exports" },
    exportsPack1000: { name: "+1,000 exports" },
    extraSeats:      { name: "+5 Seats" },
    whiteLabel:      { name: "White Label" },
    retention90d:    { name: "90-day retention" },
    advancedSeoLab: { name: "Advanced SEO Lab" },
    advancedWebhooks: { name: "Advanced Webhooks" },
    aiCreditsPack50k: { name: "50k AI credits" },
    keywordDomination: { name: "Keyword Domination" },
  },
}));

vi.mock("../services/org-data.js", () => ({
  loadOrgData: vi.fn(async () => ({ plan: mockPlan, addons: {} })),
}));

vi.mock("../services/ensure-stripe-customer.js", () => ({
  ensureStripeCustomer: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../services/store.js", () => ({
  store: {
    logActivity: vi.fn(async () => {}),
    broadcast: vi.fn(),
  },
}));

vi.mock("../middlewares/requireRole.js", () => ({
  ownerOnly: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));

vi.mock("@workspace/db", () => ({
  db: {},
  pool: { connect: vi.fn(), query: vi.fn(async () => ({ rows: [] })) },
  orgAddonsTable: {},
}));

// ─── App builder ──────────────────────────────────────────────────────────────
async function buildApp() {
  const { default: addonsRouter } = await import("./addons.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { orgId: string }).orgId = "org-qty-test";
    next();
  });
  app.use(addonsRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("STRIPE_TEST_MODE", "false");
  vi.stubEnv("STRIPE_TEST_KEY", "");
  mockGetAddonPriceId.mockReturnValue("price_test_fixture");
  stripeSyncCalls = [];
  activateCalls = [];
  mockPlan = "standard";
  mockSyncResult = { synced: true, reason: "item_added" };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("POST /addons/:key/activate — quantity carried end-to-end", () => {
  it("quantity 3 reaches BOTH Stripe sync and DB activation", async () => {
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 3 });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(stripeSyncCalls).toEqual([{ key: "monitorsPack10", action: "activate", quantity: 3 }]);
    expect(activateCalls).toEqual([{ key: "monitorsPack10", orgId: "org-qty-test", quantity: 3 }]);
  });

  it("lets the four quota packs (Additional Usage Packs) be purchased with a quantity", async () => {
    const app = await buildApp();
    const packs = ["auditsPack200", "auditsPack1000", "pdfPack200", "exportsPack1000"];
    for (const key of packs) {
      const res = await request(app).post(`/addons/${key}/activate`).send({ quantity: 5 });
      expect(res.status, key).toBe(200);
      expect(res.body.ok, key).toBe(true);
    }
    expect(stripeSyncCalls).toEqual(packs.map(key => ({ key, action: "activate", quantity: 5 })));
    expect(activateCalls).toEqual(packs.map(key => ({ key, orgId: "org-qty-test", quantity: 5 })));
  });

  it("still lets existing entitlements for all four packs be deactivated", async () => {
    const app = await buildApp();
    const { deactivateAddon } = await import("../services/addons-service.js");
    const retiredPacks = ["auditsPack200", "auditsPack1000", "pdfPack200", "exportsPack1000"];
    for (const key of retiredPacks) {
      const res = await request(app).post(`/addons/${key}/deactivate`);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(deactivateAddon).toHaveBeenCalledWith(key, "org-qty-test");
    }
    expect(stripeSyncCalls).toEqual(retiredPacks.map(key => ({
      key, action: "deactivate", quantity: undefined,
    })));
  });

  it("missing quantity defaults to 1", async () => {
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack50/activate").send({});
    expect(res.status).toBe(200);
    expect(stripeSyncCalls[0]?.quantity).toBe(1);
    expect(activateCalls[0]?.quantity).toBe(1);
  });

  it("no body at all defaults to 1 (legacy dashboard callers)", async () => {
    const app = await buildApp();
    const res = await request(app).post("/addons/extraSeats/activate");
    expect(res.status).toBe(200);
    expect(activateCalls[0]?.quantity).toBe(1);
  });

  it("quantity is clamped to 20 max", async () => {
    const app = await buildApp();
    await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 999 });
    expect(stripeSyncCalls[0]?.quantity).toBe(20);
    expect(activateCalls[0]?.quantity).toBe(20);
  });

  it("quantity is clamped to 1 min (zero/negative/garbage)", async () => {
    const app = await buildApp();
    await request(app).post("/addons/monitorsPack10/activate").send({ quantity: -4 });
    expect(activateCalls[0]?.quantity).toBe(1);
    activateCalls = [];
    await request(app).post("/addons/monitorsPack10/activate").send({ quantity: "garbage" });
    expect(activateCalls[0]?.quantity).toBe(1);
  });

  it("fractional quantity is floored (2.9 → 2)", async () => {
    const app = await buildApp();
    await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 2.9 });
    expect(activateCalls[0]?.quantity).toBe(2);
  });

  it("unknown addon key is rejected before any Stripe/DB call", async () => {
    const app = await buildApp();
    const res = await request(app).post("/addons/notARealAddon/activate").send({ quantity: 3 });
    expect(res.status).toBe(400);
    expect(stripeSyncCalls).toHaveLength(0);
    expect(activateCalls).toHaveLength(0);
  });

  it("rejects an add-on outside the current plan before customer creation or billing", async () => {
    const app = await buildApp();
    const res = await request(app).post("/addons/advancedSeoLab/activate").send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ADDON_PLAN_GATE");
    const { ensureStripeCustomer } = await import("../services/ensure-stripe-customer.js");
    expect(ensureStripeCustomer).not.toHaveBeenCalled();
    expect(stripeSyncCalls).toHaveLength(0);
    expect(activateCalls).toHaveLength(0);
  });

  it("routes one-time credit packs through checkout before any subscription mutation", async () => {
    const app = await buildApp();
    const res = await request(app).post("/addons/aiCreditsPack50k/activate").send({});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("ADDON_CHECKOUT_REQUIRED");
    const { ensureStripeCustomer } = await import("../services/ensure-stripe-customer.js");
    expect(ensureStripeCustomer).not.toHaveBeenCalled();
    expect(stripeSyncCalls).toHaveLength(0);
    expect(activateCalls).toHaveLength(0);
  });

  it("rejects an add-on with no TEST price before creating a Stripe customer", async () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("STRIPE_TEST_PRICE")) vi.stubEnv(key, "");
    }
    vi.stubEnv("STRIPE_TEST_MODE", "true");
    vi.stubEnv("STRIPE_TEST_KEY", "sk_test_addon_activation_fixture");
    mockGetAddonPriceId.mockReturnValue(undefined);
    vi.resetModules();

    mockPlan = "pro"; // Keyword Domination : Pro/Ultra seulement
    const app = await buildApp();
    const res = await request(app).post("/addons/keywordDomination/activate").send({});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("ADDON_PRICE_UNAVAILABLE");
    const { ensureStripeCustomer } = await import("../services/ensure-stripe-customer.js");
    expect(ensureStripeCustomer).not.toHaveBeenCalled();
    expect(stripeSyncCalls).toHaveLength(0);
    expect(activateCalls).toHaveLength(0);
  });

  it("grants an included entitlement without a separate Stripe mutation", async () => {
    mockPlan = "pro";
    const app = await buildApp();
    const res = await request(app).post("/addons/retention90d/activate").send({});
    expect(res.status).toBe(200);
    expect(res.body.includedInPlan).toBe(true);
    expect(stripeSyncCalls).toHaveLength(0);
    expect(activateCalls).toHaveLength(0);
  });
});

// ─── Billing fail-closed: any unsynced Stripe result must NOT grant the addon ─
describe("POST /addons/:key/activate — unsynced Stripe results are rejected (no free entitlement)", () => {
  it("no_stripe_key → 503, no DB grant", async () => {
    mockSyncResult = { synced: false, reason: "no_stripe_key" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 2 });
    expect(res.status).toBe(503);
    expect(activateCalls).toHaveLength(0);
  });

  it("no_live_subscription → 402, no DB grant", async () => {
    mockSyncResult = { synced: false, reason: "no_live_subscription" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 2 });
    expect(res.status).toBe(402);
    expect(activateCalls).toHaveLength(0);
  });

  it("no_subscription_id → 402, no DB grant", async () => {
    mockSyncResult = { synced: false, reason: "no_subscription_id" };
    const app = await buildApp();
    const res = await request(app).post("/addons/extraSeats/activate").send({ quantity: 3 });
    expect(res.status).toBe(402);
    expect(activateCalls).toHaveLength(0);
  });

  it("payment_required → 402, no DB grant", async () => {
    mockSyncResult = { synced: false, reason: "payment_required" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 1 });
    expect(res.status).toBe(402);
    expect(activateCalls).toHaveLength(0);
  });

  it("stripe_error → 502, no DB grant", async () => {
    mockSyncResult = { synced: false, reason: "stripe_error" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack50/activate").send({ quantity: 1 });
    expect(res.status).toBe(502);
    expect(activateCalls).toHaveLength(0);
  });

  it("no_price_id → 422, no DB grant", async () => {
    mockSyncResult = { synced: false, reason: "no_price_id" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({});
    expect(res.status).toBe(422);
    expect(activateCalls).toHaveLength(0);
  });

  it("one_time_addon → 422, no DB grant (one-time packs use the dedicated checkout)", async () => {
    mockSyncResult = { synced: false, reason: "one_time_addon" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({});
    expect(res.status).toBe(422);
    expect(activateCalls).toHaveLength(0);
  });

  it("unknown unsynced reason → 402 fail-closed, no DB grant", async () => {
    mockSyncResult = { synced: false, reason: "some_future_reason" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({});
    expect(res.status).toBe(402);
    expect(activateCalls).toHaveLength(0);
  });

  it("included_in_plan (synced:false) → grant allowed, nothing to bill", async () => {
    mockSyncResult = { synced: false, reason: "included_in_plan" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 2 });
    expect(res.status).toBe(200);
    expect(activateCalls).toHaveLength(1);
  });

  it("already_on_subscription (synced:true) → grant allowed", async () => {
    mockSyncResult = { synced: true, reason: "already_on_subscription" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 2 });
    expect(res.status).toBe(200);
    expect(activateCalls).toHaveLength(1);
  });

  it("quantity_updated (synced:true) → grant allowed", async () => {
    mockSyncResult = { synced: true, reason: "quantity_updated" };
    const app = await buildApp();
    const res = await request(app).post("/addons/monitorsPack10/activate").send({ quantity: 4 });
    expect(res.status).toBe(200);
    expect(activateCalls[0]?.quantity).toBe(4);
  });
});
