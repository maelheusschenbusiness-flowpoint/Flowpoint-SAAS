/**
 * Separation stricte des identifiants de prix Stripe TEST / LIVE — TEST BLOQUANT.
 *
 *  - Mode TEST (cle sk_test_) : jamais d'id LIVE. Variable TEST absente -> ADDON_TEST_PRICE_NOT_CONFIGURED /
 *    PLAN_TEST_PRICE_NOT_CONFIGURED (503), AUCUN appel Stripe.
 *  - Mode LIVE : jamais d'id TEST, meme quand les variables TEST sont posees.
 *  - Variables presentes : comportement inchange (id du mode renvoye).
 * Couvre CHAQUE add-on facture (ADDON_PRICE_IDS) et CHAQUE plan (standard, pro, ultra).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PLANS = ["standard", "pro", "ultra"] as const;

async function loadPlans(env: Record<string, string>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  // Environnement vierge : aucune variable de prix TEST heritee.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("STRIPE_TEST_PRICE") || k === "STRIPE_TEST_MODE" || k === "STRIPE_TEST_KEY" || k === "STRIPE_TEST_SECRET_KEY") vi.stubEnv(k, "");
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const plans = await import("./plans.js");
  const quote = await import("../services/billing-quote.js");
  return { plans, quote };
}

const TEST_MODE = { STRIPE_TEST_MODE: "true", STRIPE_TEST_KEY: "sk_test_fixture" };

/** Toutes les variables TEST connues, avec un id distinct par cle. */
async function allTestVars(): Promise<Record<string, string>> {
  const { plans } = await loadPlans({});
  const env: Record<string, string> = {};
  for (const [key, names] of Object.entries(plans.ADDON_TEST_PRICE_ENV_VARS)) env[names[0]!] = `price_test_${key}`;
  for (const [plan, names] of Object.entries(plans.PLAN_TEST_PRICE_ENV_VARS)) env[names[0]!] = `price_test_plan_${plan}`;
  return env;
}

const priced = (plans: Awaited<ReturnType<typeof loadPlans>>["plans"]) =>
  Object.keys(plans.ADDON_PRICE_IDS).filter(k => plans.ADDON_PRICE_IDS[k]);
const billable = (plans: Awaited<ReturnType<typeof loadPlans>>["plans"]) =>
  priced(plans).filter(k => plans.ADDON_DEFINITIONS[k] && !plans.REMOVED_ADDONS.has(k) && !plans.COMING_SOON_ADDONS.has(k));

beforeEach(() => vi.unstubAllEnvs());
afterEach(() => vi.unstubAllEnvs());

describe("couverture : chaque add-on facture a une variable TEST declaree", () => {
  it("toutes les cles de ADDON_PRICE_IDS (hors retirees) ont au moins une variable STRIPE_TEST_*", async () => {
    const { plans } = await loadPlans({});
    const missing = priced(plans).filter(k => !plans.REMOVED_ADDONS.has(k) && plans.getAddonTestPriceEnvVars(k).length === 0);
    expect(missing, "add-on facture sans variable TEST").toEqual([]);
    for (const k of priced(plans)) {
      for (const n of plans.getAddonTestPriceEnvVars(k)) expect(n).toMatch(/^STRIPE_TEST_PRICE_/);
    }
    for (const plan of PLANS) expect(plans.PLAN_TEST_PRICE_ENV_VARS[plan]?.length).toBeGreaterThan(0);
  });
});

describe("mode TEST sans variable TEST : jamais d'id LIVE, erreur explicite", () => {
  it("chaque add-on facture : getAddonPriceId undefined, requireAddonPriceId -> ADDON_TEST_PRICE_NOT_CONFIGURED", async () => {
    const { plans } = await loadPlans(TEST_MODE);
    for (const key of priced(plans)) {
      expect(plans.getAddonPriceId(key, "sk_test_x"), key).toBeUndefined();
      expect(plans.getAddonPriceId(key), `${key} (mode courant TEST)`).toBeUndefined();
      let err: unknown;
      try { plans.requireAddonPriceId(key, "sk_test_x"); } catch (e) { err = e; }
      expect(plans.isPriceNotConfiguredError(err), key).toBe(true);
      const e = err as InstanceType<typeof plans.PriceNotConfiguredError>;
      expect(e.code).toBe("ADDON_TEST_PRICE_NOT_CONFIGURED");
      expect(e.status).toBe(503);
      expect(e.mode).toBe("test");
    }
  });

  it("chaque plan : getPlanPriceId undefined, requirePlanPriceId -> PLAN_TEST_PRICE_NOT_CONFIGURED", async () => {
    const { plans } = await loadPlans(TEST_MODE);
    for (const plan of PLANS) {
      expect(plans.getPlanPriceId(plan, "sk_test_x"), plan).toBeUndefined();
      expect(() => plans.requirePlanPriceId(plan, "sk_test_x")).toThrowError("PLAN_TEST_PRICE_NOT_CONFIGURED");
    }
  });

  it("devis : chaque add-on vendable et chaque plan echouent avec le code explicite (aucun id LIVE dans une ligne)", async () => {
    const { plans, quote } = await loadPlans(TEST_MODE);
    expect(plans.currentPriceMode()).toBe("test");
    for (const key of billable(plans)) {
      expect(() => quote.createBillingQuote({ plan: "", addons: { [key]: true }, inclusionPlan: "ultra" } as never), key)
        .toThrowError("ADDON_TEST_PRICE_NOT_CONFIGURED");
    }
    for (const plan of PLANS) {
      expect(() => quote.createBillingQuote({ plan, addons: {} } as never), plan).toThrowError("PLAN_TEST_PRICE_NOT_CONFIGURED");
    }
  });
});

describe("mode TEST avec variables TEST : id TEST renvoye (comportement inchange)", () => {
  it("chaque add-on : id TEST en mode TEST, id LIVE en mode LIVE, jamais l'inverse", async () => {
    const { plans } = await loadPlans({ ...TEST_MODE, ...(await allTestVars()) });
    for (const key of Object.keys(plans.ADDON_TEST_PRICE_ENV_VARS)) {
      const test = plans.getAddonPriceId(key, "sk_test_x");
      expect(test, key).toBe(`price_test_${key}`);
      const live = plans.getAddonPriceId(key, "sk_live_x");
      expect(live, key).toBe(plans.ADDON_PRICE_IDS[key] || undefined);
      expect(live, `${key} : LIVE jamais un id TEST`).not.toBe(test);
      expect(plans.requireAddonPriceId(key, "sk_test_x")).toBe(test);
    }
  });

  it("chaque plan : id TEST en mode TEST, id LIVE en mode LIVE", async () => {
    const { plans } = await loadPlans({ ...TEST_MODE, ...(await allTestVars()) });
    for (const plan of PLANS) {
      expect(plans.getPlanPriceId(plan, "sk_test_x")).toBe(`price_test_plan_${plan}`);
      expect(plans.getPlanPriceId(plan, "sk_live_x")).toBe(plans.PLAN_PRICE_IDS[plan]);
      expect(plans.getPlanPriceId(plan, "sk_live_x")).not.toBe(`price_test_plan_${plan}`);
    }
  });

  it("devis en mode TEST : les lignes portent les ids TEST (plan et add-ons), aucun id LIVE", async () => {
    const { plans, quote } = await loadPlans({ ...TEST_MODE, ...(await allTestVars()) });
    for (const plan of PLANS) {
      const q = quote.createBillingQuote({ plan, addons: {} } as never);
      expect(q.lines[0]!.priceId).toBe(`price_test_plan_${plan}`);
    }
    for (const key of billable(plans)) {
      const q = quote.createBillingQuote({ plan: "", addons: { [key]: true }, inclusionPlan: "ultra" } as never);
      const line = q.lines.find(l => l.key === key)!;
      expect(line.priceId, key).toBe(`price_test_${key}`);
      expect(Object.values(plans.ADDON_PRICE_IDS)).not.toContain(line.priceId);
    }
  });
});

describe("mode LIVE : jamais d'id TEST, meme avec des variables TEST posees", () => {
  it("getAddonPriceId / getPlanPriceId / devis utilisent uniquement les ids LIVE", async () => {
    const { plans, quote } = await loadPlans({ ...(await allTestVars()) }); // pas de STRIPE_TEST_MODE
    expect(plans.currentPriceMode()).toBe("live");
    const testIds = new Set([...Object.values(plans.ADDON_PRICE_IDS_TEST), ...Object.values(plans.PLAN_PRICE_IDS_TEST)]);
    for (const key of priced(plans)) {
      expect(testIds.has(plans.getAddonPriceId(key, "sk_live_x")!), key).toBe(false);
      expect(testIds.has(plans.getAddonPriceId(key)!), `${key} (mode courant)`).toBe(false);
    }
    for (const plan of PLANS) {
      expect(testIds.has(plans.getPlanPriceId(plan, "sk_live_x")!), plan).toBe(false);
      expect(plans.getPlanPriceId(plan)).toBe(plans.PLAN_PRICE_IDS[plan]);
      const q = quote.createBillingQuote({ plan, addons: {} } as never);
      expect(q.lines[0]!.priceId).toBe(plans.PLAN_PRICE_IDS[plan]);
    }
    for (const key of billable(plans)) {
      const q = quote.createBillingQuote({ plan: "", addons: { [key]: true }, inclusionPlan: "ultra" } as never);
      expect(testIds.has(q.lines.find(l => l.key === key)!.priceId), key).toBe(false);
    }
  });
});

describe("recherches inverses : un id n'est reconnu que dans son mode", () => {
  it("id LIVE inconnu en TEST, id TEST inconnu en LIVE (add-ons et plans)", async () => {
    const { plans } = await loadPlans({ ...TEST_MODE, ...(await allTestVars()) });
    for (const key of Object.keys(plans.ADDON_TEST_PRICE_ENV_VARS)) {
      const live = plans.ADDON_PRICE_IDS[key];
      expect(plans.getAddonForPriceId(`price_test_${key}`, "sk_test_x"), key).toBe(key);
      expect(plans.getAddonForPriceId(`price_test_${key}`, "sk_live_x"), `${key} TEST en LIVE`).toBeNull();
      if (live) {
        expect(plans.getAddonForPriceId(live, "sk_live_x"), key).toBe(key);
        expect(plans.getAddonForPriceId(live, "sk_test_x"), `${key} LIVE en TEST`).toBeNull();
      }
    }
    for (const plan of PLANS) {
      expect(plans.getPlanForPriceId(`price_test_plan_${plan}`, "sk_test_x")).toBe(plan);
      expect(plans.getPlanForPriceId(`price_test_plan_${plan}`, "sk_live_x")).toBeNull();
      expect(plans.getPlanForPriceId(plans.PLAN_PRICE_IDS[plan]!, "sk_live_x")).toBe(plan);
      expect(plans.getPlanForPriceId(plans.PLAN_PRICE_IDS[plan]!, "sk_test_x")).toBeNull();
      expect(plans.getPlanForPriceId(plans.PLAN_PRICE_IDS[plan]!, "live")).toBe(plan);
      expect(plans.getPlanForPriceId(plans.PLAN_PRICE_IDS[plan]!, "test")).toBeNull();
    }
  });
});

describe("activation d'add-on (addon-stripe-sync) : aucun appel Stripe sans prix TEST", () => {
  const stripeCalls: string[] = [];

  async function loadSync(env: Record<string, string>) {
    stripeCalls.length = 0;
    vi.resetModules();
    vi.doMock("./../services/stripe-factory.js", () => ({
      getStripeKey: () => "sk_test_fixture",
      createStripeClient: vi.fn(async () => { stripeCalls.push("createStripeClient"); return {}; }),
    }));
    vi.doMock("../services/billing-context.js", () => ({
      loadBillingContext: vi.fn(async () => { stripeCalls.push("loadBillingContext"); return {}; }),
    }));
    const loaded = await loadPlans(env);
    const sync = await import("../services/addon-stripe-sync.js");
    return { ...loaded, sync };
  }

  it("chaque add-on recurrent : reason addon_test_price_not_configured, ni client Stripe ni contexte de facturation", async () => {
    const { plans, sync } = await loadSync(TEST_MODE);
    const keys = priced(plans).filter(k => !["aiCreditsPack50k", "aiCreditsPack200k", "aiCreditsPack500k"].includes(k));
    for (const key of keys) {
      const r = await sync.syncAddonWithStripe("org-1", key, "activate", 1);
      expect(r, key).toEqual({ synced: false, reason: "addon_test_price_not_configured" });
    }
    expect(stripeCalls).toEqual([]);
  });
});

describe("route /addons/:key/activate : 503 ADDON_TEST_PRICE_NOT_CONFIGURED", () => {
  it("la raison addon_test_price_not_configured est refusee (pas d'activation) avec le code explicite", async () => {
    vi.resetModules();
    vi.doMock("../services/addon-stripe-sync.js", () => ({
      syncAddonWithStripe: vi.fn(async () => ({ synced: false, reason: "addon_test_price_not_configured" })),
    }));
    const activate = vi.fn(async () => true);
    const actualPlans = await import("./plans.js");
    vi.doMock("../services/addons-service.js", () => ({
      activateAddon: activate, deactivateAddon: vi.fn(), getOrgAddons: vi.fn(async () => ({})),
      addExtraAICredits: vi.fn(), getQuotaLimits: vi.fn(() => ({})),
      ADDON_DEFINITIONS: Object.fromEntries(Object.entries(actualPlans.ADDON_DEFINITIONS).map(([k, d]) => [k, { name: d.name }])),
    }));
    vi.doMock("../services/org-data.js", () => ({ loadOrgData: vi.fn(async () => ({ plan: "ultra", addons: {} })) }));
    vi.doMock("../services/store.js", () => ({ store: { logActivity: vi.fn(async () => {}), broadcast: vi.fn() } }));
    vi.doMock("../services/ensure-stripe-customer.js", () => ({ ensureStripeCustomer: vi.fn(async () => "cus_1") }));
    vi.doMock("../middlewares/requireRole.js", () => ({
      ownerOnly: (_q: unknown, _s: unknown, next: () => void) => next(),
    }));
    vi.doMock("@workspace/db", () => ({ db: {}, pool: { connect: vi.fn(), query: vi.fn(async () => ({ rows: [] })) }, orgAddonsTable: {} }));
    const express = (await import("express")).default;
    const request = (await import("supertest")).default;
    const { default: router } = await import("../routes/addons.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { orgId: string }).orgId = "org-1"; next(); });
    app.use(router);
    const res = await request(app).post("/addons/keywordDomination/activate").send({});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("ADDON_TEST_PRICE_NOT_CONFIGURED");
    expect(activate).not.toHaveBeenCalled();
  });
});
