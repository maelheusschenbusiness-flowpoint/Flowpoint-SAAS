import { describe, expect, it } from "vitest";
import { ADDON_DEFINITIONS, BETA_ADDONS, COMING_SOON_ADDONS, PLAN_INCLUDED_ADDONS, FLAG_ADDONS, QTY_ADDONS, getAddonAvailability, isPlanAllowedAddon } from "./plans.js";
import { createBillingQuote } from "../services/billing-quote.js";

describe("retrait temporaire de la vente : gbpSlots10 et reviewIntelligence", () => {
  for (const key of ["gbpSlots10", "reviewIntelligence"]) {
    it(`${key} : non vendable, reconnu pour les droits existants`, () => {
      expect(getAddonAvailability(key)).toBe("coming_soon");
      for (const plan of ["standard", "pro", "ultra"]) expect(isPlanAllowedAddon(plan, key)).toBe(false);
      // La definition reste connue : les droits et abonnements existants continuent d'etre reconnus.
      expect(ADDON_DEFINITIONS[key]).toBeDefined();
      expect(FLAG_ADDONS.has(key) || QTY_ADDONS.has(key)).toBe(true);
    });
  }
});

// ── REMISE EN VENTE (2026-12-01) : six add-ons certifies en achat TEST (prix LIVE verifies par le proprietaire).
describe("remise en vente : marketIntelligence, aiCro, revenueLeak, behavioralAI, aiForecasting", () => {
  for (const key of ["marketIntelligence", "aiCro", "revenueLeak", "behavioralAI", "aiForecasting"]) {
    it(`${key} : beta, achetable Pro et Ultra, refuse sur Standard`, () => {
      expect(COMING_SOON_ADDONS.has(key)).toBe(false);
      expect(getAddonAvailability(key)).toBe("beta");
      expect(isPlanAllowedAddon("pro", key)).toBe(true);
      expect(isPlanAllowedAddon("ultra", key)).toBe(true);
      expect(isPlanAllowedAddon("standard", key)).toBe(false);
    });
  }
  it("behavioralAI : 34 EUR/mois (aligne sur le prix LIVE), inclus Ultra sans facturation", () => {
    expect(ADDON_DEFINITIONS["behavioralAI"]!.priceEur).toBe(34);
    expect(PLAN_INCLUDED_ADDONS["ultra"]!.has("behavioralAI")).toBe(true);
    const q = createBillingQuote({ plan: "ultra", addons: { behavioralAI: true } } as never);
    expect(q.lines.find(l => l.key === "behavioralAI")!.amountMinor).toBe(0);
  });
  it("aiGbpPosting : coming_soon (API Google Business Profile non operationnelle), definition conservee, devis refuse", () => {
    expect(COMING_SOON_ADDONS.has("aiGbpPosting")).toBe(true);
    expect(ADDON_DEFINITIONS["aiGbpPosting"]).toBeDefined();
    expect(getAddonAvailability("aiGbpPosting")).toBe("coming_soon");
    expect(() => createBillingQuote({ plan: "pro", addons: { aiGbpPosting: true } } as never)).toThrowError("ADDON_COMING_SOON");
  });
  it("crmIntegration : remis en vente (available), achetable Standard/Pro/Ultra, devis accepte", () => {
    expect(COMING_SOON_ADDONS.has("crmIntegration")).toBe(false);
    expect(getAddonAvailability("crmIntegration")).toBe("available");
    for (const plan of ["standard", "pro", "ultra"]) expect(isPlanAllowedAddon(plan, "crmIntegration")).toBe(true);
    const q = createBillingQuote({ plan: "pro", addons: { crmIntegration: true } } as never);
    expect(q.lines.find(l => l.key === "crmIntegration")!.amountMinor).toBe(2900);
  });
});

describe("remise en vente : localDominationMaps et zapierIntegration", () => {
  for (const key of ["localDominationMaps", "zapierIntegration"]) {
    it(`${key} : vendable Pro/Ultra, pas Standard, pas coming_soon`, () => {
      expect(COMING_SOON_ADDONS.has(key)).toBe(false);
      expect(getAddonAvailability(key)).not.toBe("coming_soon");
      expect(isPlanAllowedAddon("pro", key)).toBe(true);
      expect(isPlanAllowedAddon("ultra", key)).toBe(true);
      expect(isPlanAllowedAddon("standard", key)).toBe(false);
      expect(ADDON_DEFINITIONS[key]).toBeDefined();
    });
  }
});
