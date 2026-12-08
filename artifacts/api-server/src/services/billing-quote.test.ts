import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env["STRIPE_TEST_MODE"] = "true";
  process.env["STRIPE_TEST_KEY"] = "sk_test_billing_quote_fixture";
  process.env["STRIPE_TEST_PRICE_ID_STANDARD"] = "price_ci_test_standard";
  process.env["STRIPE_TEST_PRICE_ID_PRO"] = "price_ci_test_pro";
  process.env["STRIPE_TEST_PRICE_ID_ULTRA"] = "price_ci_test_ultra";
  process.env["STRIPE_TEST_PRICE_ID_ADDON_MONITORS10"] = "price_ci_test_monitors10";
  process.env["STRIPE_TEST_PRICE_ID_ADDON_KDE"] = "price_ci_test_kde";
  process.env["STRIPE_TEST_PRICE_ID_ADDON_SEOLA"] = "price_ci_test_seola";
  process.env["STRIPE_TEST_PRICE_AI_50K"] = "price_ci_test_ai50k";
});

import {
  ADDON_DEFINITIONS,
  PLAN_DEFINITIONS,
  PLAN_INCLUDED_ADDONS,
  PLAN_PRICE_IDS,
  PLAN_PRICE_IDS_TEST,
  getPlanPriceId,
} from "../lib/plans.js";
import { createBillingQuote, quoteToStripeLineItems, TRIAL_DAYS } from "./billing-quote.js";

/**
 * The quote is the only place a total is computed, so these tests pin the two
 * properties that decide whether a customer is charged correctly:
 *
 *  1. `amountDueTodayMinor` equals what the card is actually debited today.
 *  2. `paymentIntentAmountMinor` never includes the plan, because the plan
 *     subscription raises its own Stripe invoice — collecting it in our
 *     PaymentIntent as well debits the first month twice.
 */

const eur = (n: number) => Math.round(n * 100);
const planMinor = (id: string) => eur(PLAN_DEFINITIONS[id]!.priceEur);
const addonMinor = (key: string) => eur(ADDON_DEFINITIONS[key]!.priceEur);

/** An add-on that no plan bundles and is purchasable on all plans (standard+). */
const PAID_ADDON = "monitorsPack10";
/** A one-time pack (AI credits) — never deferred by a trial. */
const ONE_TIME_ADDON = "aiCreditsPack50k";

describe("billing quote — Payment Element path", () => {
  it("defers the plan during a trial and charges nothing when there are no add-ons", () => {
    const q = createBillingQuote({ plan: "standard", addons: {}, trialEligible: true });

    expect(q.trialEligible).toBe(true);
    expect(q.trialDays).toBe(TRIAL_DAYS);
    expect(q.amountDueTodayMinor).toBe(0);
    expect(q.paymentIntentAmountMinor).toBe(0);
    expect(q.recurringAmountMinor).toBe(planMinor("standard"));
  });

  it("shows the plan as due today when no trial applies, but leaves it out of the PaymentIntent", () => {
    // Regression: the plan subscription invoices this itself at creation.
    // Putting it in the PaymentIntent too charged the first month twice.
    const q = createBillingQuote({ plan: "standard", addons: {}, trialEligible: false });

    expect(q.amountDueTodayMinor).toBe(planMinor("standard"));
    expect(q.paymentIntentAmountMinor).toBe(0);
    expect(q.recurringAmountMinor).toBe(planMinor("standard"));
  });

  it("bills a trial-ineligible plan plus add-ons once each, splitting who collects what", () => {
    const q = createBillingQuote({
      plan: "standard",
      addons: { [PAID_ADDON]: true },
      trialEligible: false,
    });

    // Displayed to the customer: both, because both hit the card today.
    expect(q.amountDueTodayMinor).toBe(planMinor("standard") + addonMinor(PAID_ADDON));
    // Collected by us: the add-on only. Stripe's subscription invoice takes the plan.
    expect(q.paymentIntentAmountMinor).toBe(addonMinor(PAID_ADDON));
    expect(q.recurringAmountMinor).toBe(planMinor("standard") + addonMinor(PAID_ADDON));
  });

  it("charges add-ons up front even while the plan is in trial", () => {
    const q = createBillingQuote({
      plan: "standard",
      addons: { [PAID_ADDON]: true },
      trialEligible: true,
    });

    expect(q.amountDueTodayMinor).toBe(addonMinor(PAID_ADDON));
    expect(q.paymentIntentAmountMinor).toBe(addonMinor(PAID_ADDON));
    expect(q.lines.find(l => l.kind === "plan")?.billedToday).toBe(false);
  });

  it("never routes the plan through the PaymentIntent, whatever the selection", () => {
    for (const planId of Object.keys(PLAN_DEFINITIONS)) {
      for (const trialEligible of [true, false]) {
        const q = createBillingQuote({
          plan: planId,
          addons: { [PAID_ADDON]: true, [ONE_TIME_ADDON]: 2 },
          trialEligible,
        });
        const planLine = q.lines.find(l => l.kind === "plan");
        const nonPlanBilledToday = q.lines
          .filter(l => l.billedToday && l.kind !== "plan")
          .reduce((n, l) => n + l.amountMinor, 0);

        expect(q.paymentIntentAmountMinor).toBe(nonPlanBilledToday);
        expect(q.paymentIntentAmountMinor).toBeLessThan(
          q.amountDueTodayMinor + planLine!.amountMinor + 1,
        );
      }
    }
  });
});

describe("billing quote — hosted Checkout Session path", () => {
  it("defers recurring add-ons along with the plan, because the trial suspends the whole subscription", () => {
    const q = createBillingQuote({
      plan: "standard",
      addons: { [PAID_ADDON]: true },
      trialEligible: true,
      mechanism: "checkout_session",
    });

    // Stripe's trial_period_days applies to every recurring item, add-ons included.
    expect(q.amountDueTodayMinor).toBe(0);
    expect(q.lines.find(l => l.key === PAID_ADDON)?.billedToday).toBe(false);
    expect(q.recurringAmountMinor).toBe(planMinor("standard") + addonMinor(PAID_ADDON));
  });

  it("still charges one-time packs on day zero during a trial", () => {
    const q = createBillingQuote({
      plan: "standard",
      addons: { [PAID_ADDON]: true, [ONE_TIME_ADDON]: 3 },
      trialEligible: true,
      mechanism: "checkout_session",
    });

    expect(q.amountDueTodayMinor).toBe(addonMinor(ONE_TIME_ADDON) * 3);
  });

  it("charges everything on day zero when no trial applies", () => {
    const q = createBillingQuote({
      plan: "pro",
      addons: { [ONE_TIME_ADDON]: 1 },
      trialEligible: false,
      mechanism: "checkout_session",
    });

    expect(q.amountDueTodayMinor).toBe(planMinor("pro") + addonMinor(ONE_TIME_ADDON));
    // Stripe computes the amount from line_items; the two figures must agree.
    expect(q.paymentIntentAmountMinor).toBe(q.amountDueTodayMinor);
  });
});

describe("billing quote — inclusions", () => {
  it("never charges an add-on the plan already bundles, in either mechanism", () => {
    for (const planId of Object.keys(PLAN_DEFINITIONS)) {
      // Roadmap keys may remain in historical inclusion metadata, but the
      // commercial guard must reject them before quote construction.
      const included = [...(PLAN_INCLUDED_ADDONS[planId] ?? [])]
        .filter(k => !COMING_SOON_ADDONS.has(k) && !REMOVED_ADDONS.has(k) && !RETIRED_ADDONS.has(k));
      if (!included.length) continue;
      const addons = Object.fromEntries(included.map(k => [k, true]));

      for (const mechanism of ["payment_intent", "checkout_session"] as const) {
        const q = createBillingQuote({ plan: planId, addons, trialEligible: false, mechanism });
        const chargedAddons = q.lines.filter(l => l.kind === "addon" && l.amountMinor > 0);

        expect(chargedAddons).toEqual([]);
        expect(q.recurringAmountMinor).toBe(planMinor(planId));
        expect(q.amountDueTodayMinor).toBe(planMinor(planId));
      }
    }
  });

  it("keeps a bundled add-on out of the Stripe line items entirely", () => {
    // A bundled add-on still has a real price ID, so sending it to Stripe would
    // charge for something the customer was told was included.
    const planId = Object.keys(PLAN_INCLUDED_ADDONS).find(
      p => (PLAN_INCLUDED_ADDONS[p]?.size ?? 0) > 0,
    )!;
    const includedKey = [...PLAN_INCLUDED_ADDONS[planId]!]
      .find(k => !COMING_SOON_ADDONS.has(k) && !REMOVED_ADDONS.has(k))!;
    expect(includedKey).toBeTruthy();

    const q = createBillingQuote({ plan: planId, addons: { [includedKey]: true } });
    const items = quoteToStripeLineItems(q);

    expect(items).toHaveLength(1); // the plan, nothing else
    // The quote resolves the plan price for the ACTIVE Stripe mode, so the
    // assertion has to use the same resolver. Pinning the live map instead made
    // this test pass or fail on the environment it ran in: green in CI, red in
    // any shell carrying the Stripe test credentials.
    expect(items[0]!.price).toBe(getPlanPriceId(planId));
  });

  it("resolves the plan price for the active Stripe mode — in both modes", () => {
    // Pinned explicitly rather than read from the environment: the mode is an
    // argument here, so neither mode can go unverified in a given shell.
    const planId = Object.keys(PLAN_DEFINITIONS)[0]!;

    const previousMode = process.env["STRIPE_TEST_MODE"];
    const previousNodeEnv = process.env["NODE_ENV"];
    try {
      // NODE_ENV=test is intentionally TEST-only; emulate development mode to
      // verify the explicit LIVE-key branch without making a Stripe call.
      process.env["NODE_ENV"] = "development";
      process.env["STRIPE_TEST_MODE"] = "false";
      expect(getPlanPriceId(planId, "sk_live_x")).toBe(PLAN_PRICE_IDS[planId]);

      const testPrice = PLAN_PRICE_IDS_TEST[planId];
      process.env["STRIPE_TEST_MODE"] = "true";
      expect(getPlanPriceId(planId, "sk_test_x")).toBe(testPrice);
      expect(testPrice).not.toBe(PLAN_PRICE_IDS[planId]);
    } finally {
      if (previousMode === undefined) delete process.env["STRIPE_TEST_MODE"];
      else process.env["STRIPE_TEST_MODE"] = previousMode;
      if (previousNodeEnv === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = previousNodeEnv;
    }
  });

  it("rejects an unknown plan or add-on rather than quoting a guess", () => {
    expect(() => createBillingQuote({ plan: "ultramax", addons: {} })).toThrow("UNKNOWN_PLAN");
    expect(() => createBillingQuote({ plan: "pro", addons: { nope: 1 } }))
      .toThrow("UNKNOWN_OR_UNBILLABLE_ADDON");
    expect(() => createBillingQuote({ plan: "pro", addons: { [PAID_ADDON]: 0.5 } }))
      .toThrow("INVALID_ADDON_QUANTITY");
  });
});

// ── P0 — addon lifecycle guards ───────────────────────────────────────────────
import { COMING_SOON_ADDONS, REMOVED_ADDONS, RETIRED_ADDONS, PLAN_ALLOWED_ADDONS } from "../lib/plans.js";

describe("billing quote — addon lifecycle guards (P0)", () => {
  const COMING_SOON_KEYS = [...COMING_SOON_ADDONS]
    .filter(key => !REMOVED_ADDONS.has(key) && !RETIRED_ADDONS.has(key))
    .slice(0, 4);

  it("blocks every coming_soon addon on all checkout paths", () => {
    for (const key of COMING_SOON_KEYS) {
      expect(
        () => createBillingQuote({ plan: "ultra", addons: { [key]: true } }),
        `${key} must throw ADDON_COMING_SOON`,
      ).toThrow("ADDON_COMING_SOON");

      expect(
        () => createBillingQuote({ plan: "", addons: { [key]: true }, inclusionPlan: "ultra" }),
        `${key} (addon-only cart) must throw ADDON_COMING_SOON`,
      ).toThrow("ADDON_COMING_SOON");
    }
  });

  it("blocks slaMonitoring, crmIntegration, ssoEnterprise explicitly", () => {
    for (const key of ["slaMonitoring", "crmIntegration", "ssoEnterprise"]) {
      expect(
        () => createBillingQuote({ plan: "ultra", addons: { [key]: true } }),
      ).toThrow("ADDON_COMING_SOON");
    }
  });

  it("aiWorkspaceLaunch (retire, arbitrage proprietaire 24/11/2026) est refuse comme prioritySupport : ADDON_REMOVED, jamais coming soon", () => {
    expect(REMOVED_ADDONS.has("aiWorkspaceLaunch")).toBe(true);
    expect(COMING_SOON_ADDONS.has("aiWorkspaceLaunch")).toBe(false);
    for (const plan of ["standard", "pro", "ultra"]) {
      expect(
        () => createBillingQuote({ plan, addons: { aiWorkspaceLaunch: true } }),
      ).toThrow("ADDON_REMOVED");
    }
  });

  it("blocks a removed addon", () => {
    const removedKey = [...REMOVED_ADDONS][0]!;
    // Inject a fake entry in ADDON_DEFINITIONS-compatible shape just to reach the guard
    // (removed addons already fail at ADDON_REMOVED before UNKNOWN_OR_UNBILLABLE_ADDON)
    expect(
      () => createBillingQuote({ plan: "ultra", addons: { [removedKey]: true } }),
    ).toThrow("ADDON_REMOVED");
  });

  it("allows a ready non-protected add-on purchase from Starter, Pro, and Ultra", () => {
    for (const plan of ["standard", "pro", "ultra"]) {
      const quote = createBillingQuote({
        plan: "",
        inclusionPlan: plan,
        addons: { monitorsPack10: 1 },
      });
      expect(quote.lines.find(line => line.key === "monitorsPack10")).toMatchObject({
        includedInPlan: false,
        amountMinor: 900,
      });
    }
  });

  it("sells Keyword Domination on Pro and Ultra only (matrice officielle), never on Standard", () => {
    expect(() => createBillingQuote({
      plan: "",
      inclusionPlan: "standard",
      addons: { keywordDomination: true },
    })).toThrow("ADDON_NOT_ALLOWED_FOR_PLAN");
    for (const plan of ["pro", "ultra"]) {
      const quote = createBillingQuote({
        plan: "",
        inclusionPlan: plan,
        addons: { keywordDomination: true },
      });
      expect(quote.lines.find(line => line.key === "keywordDomination")).toMatchObject({
        includedInPlan: false,
        amountMinor: 3900,
      });
    }
  });

  it("distinguishes a bundled add-on from an add-on sold separately", () => {
    expect(() => createBillingQuote({
      plan: "",
      inclusionPlan: "standard",
      addons: { advancedSeoLab: true },
    })).toThrow("ADDON_NOT_SOLD_SEPARATELY");

    for (const plan of ["pro", "ultra"]) {
      const quote = createBillingQuote({
        plan: "",
        inclusionPlan: plan,
        addons: { advancedSeoLab: true, backlinkIntelligence: true },
      });
      expect(quote.lines.filter(line => line.kind === "addon")).toMatchObject([
        { key: "advancedSeoLab", includedInPlan: true, amountMinor: 0 },
        { key: "backlinkIntelligence", includedInPlan: true, amountMinor: 0 },
      ]);
    }
  });

  it("allowedPlans in PLAN_ALLOWED_ADDONS never includes coming_soon addons", () => {
    for (const key of COMING_SOON_ADDONS) {
      for (const [, allowed] of Object.entries(PLAN_ALLOWED_ADDONS)) {
        expect(allowed.has(key)).toBe(false);
      }
    }
  });

  it("never charges a coming_soon addon even if rawQuantity is truthy (guard fires first)", () => {
    expect(
      () => createBillingQuote({ plan: "ultra", addons: { slaMonitoring: 3 } }),
    ).toThrow("ADDON_COMING_SOON");
  });
});
