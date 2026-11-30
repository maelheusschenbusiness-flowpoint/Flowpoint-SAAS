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

// ── RETRAIT TEMPORAIRE DE LA VENTE (audit achetabilite production, 2026-11-30) ─────────────────
// TEMPORAIRE jusqu'a certification de l'achat. Remise en vente : retirer les quatre cles de
// COMING_SOON_ADDONS, restaurer _PRO_EXCLUSIVE, poser STRIPE_TEST_PRICE_ID_ADDON_* et certifier l'achat TEST.
describe("retrait temporaire : aiGbpPosting, marketIntelligence, aiCro, revenueLeak (coming_soon)", () => {
  for (const key of ["aiGbpPosting", "marketIntelligence", "aiCro", "revenueLeak"]) {
    it(`${key} : coming_soon, non achetable, definition conservee, devis refuse`, () => {
      expect(COMING_SOON_ADDONS.has(key)).toBe(true);
      expect(BETA_ADDONS.has(key)).toBe(false);
      expect(getAddonAvailability(key)).toBe("coming_soon");
      expect(ADDON_DEFINITIONS[key]).toBeDefined();
      for (const plan of ["standard", "pro", "ultra"]) {
        expect(isPlanAllowedAddon(plan, key)).toBe(false);
        expect(() => createBillingQuote({ plan, addons: { [key]: true } } as never)).toThrowError("ADDON_COMING_SOON");
      }
    });
  }
  it("crmIntegration reste coming_soon", () => {
    expect(getAddonAvailability("crmIntegration")).toBe("coming_soon");
  });
});

describe("retrait temporaire : behavioralAI et aiForecasting (achat Pro ferme, Ultra inclus)", () => {
  for (const key of ["behavioralAI", "aiForecasting"]) {
    it(`${key} : plus achetable en Pro, reste inclus Ultra (sans facturation), reste beta`, () => {
      expect(isPlanAllowedAddon("pro", key)).toBe(false);
      expect(PLAN_INCLUDED_ADDONS["ultra"]!.has(key)).toBe(true);
      expect(PLAN_INCLUDED_ADDONS["pro"]!.has(key)).toBe(false);
      expect(getAddonAvailability(key)).toBe("beta");
      expect(() => createBillingQuote({ plan: "pro", addons: { [key]: true } } as never)).toThrowError("ADDON_NOT_ALLOWED_FOR_PLAN");
      const q = createBillingQuote({ plan: "ultra", addons: { [key]: true } } as never);
      const line = q.lines.find(l => l.key === key)!;
      expect(line.includedInPlan).toBe(true);
      expect(line.amountMinor).toBe(0);
    });
  }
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
