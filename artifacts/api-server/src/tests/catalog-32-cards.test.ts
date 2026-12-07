/**
 * catalog-32-cards.test.ts — ANTI-RÉGRESSION du catalogue commercial cible : exactement
 * 8 sections / 32 cartes principales (4 / 6 / 5 / 4 / 3 / 2 / 4 / 4), noms et prix inchangés.
 *
 * Le même catalogue est verrouillé sur QUATRE surfaces, sans tolérance :
 *   (1) les données serveur  : lib/plans.ts (COMMERCIAL_SECTIONS) + GET /api/plans/catalog (cardSections, showAsCard)
 *   (2) Billing > Add-ons    : allAddons des DEUX copies de dashboard.js (identiques)
 *   (3) pricing.html         : sections, cartes, modale « Additional Usage Packs », comparatif des forfaits
 *   (4) addon-catalog.reference.json (référence versionnée)
 *
 * Il verrouille aussi : prix, statuts (5 bêta, coming_soon imposés), plans d'achat et inclusions
 * (matrice de rétention, Keyword Domination Pro/Ultra), absence d'aiWorkspaceLaunch / des 4 clés remplacées /
 * des 5 fonctionnalités incluses comme cartes, packs de quotas regroupés (mêmes prix, mêmes droits), garde de
 * prix (9 add-ons invisibles et non achetables sans variable de prix, servis avec), et l'impossibilité d'acheter
 * un add-on coming_soon, inclus uniquement ou déjà inclus dans le forfait (devis ET activation).
 *
 * Extraction purement statique du HTML / JS : aucune requête réseau, aucun Stripe.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.hoisted(() => {
  process.env["STRIPE_TEST_MODE"] = "false";
});
vi.mock("../services/stripe-factory.js", () => ({
  getStripeKey: vi.fn(() => "sk_live_catalog32_fixture"),
  isStripeTestMode: vi.fn(() => false),
  createStripeClient: vi.fn(async () => null),
}));

// ─── Mocks de la route d'activation (aucune base, aucun Stripe) ───────────────
let stripeSyncCalls: Array<{ key: string; action: string }> = [];
let mockPlan = "standard";
vi.mock("../services/addon-stripe-sync.js", () => ({
  syncAddonWithStripe: vi.fn(async (_orgId: string, key: string, action: string) => {
    stripeSyncCalls.push({ key, action });
    return { synced: true, reason: "item_added" };
  }),
}));
vi.mock("../services/addons-service.js", async () => {
  const actual = await vi.importActual<typeof import("../lib/plans.js")>("../lib/plans.js");
  return {
    activateAddon: vi.fn(async () => true),
    deactivateAddon: vi.fn(async () => true),
    getOrgAddons: vi.fn(async () => ({})),
    addExtraAICredits: vi.fn(async () => true),
    getQuotaLimits: vi.fn(() => ({ audits: 0, monitors: 0, reports: 0, exports: 0, seats: 0, retention: 30 })),
    get ADDON_DEFINITIONS() { return actual.ADDON_DEFINITIONS; },
  };
});
vi.mock("../services/org-data.js", () => ({
  loadOrgData: vi.fn(async () => ({ plan: mockPlan, addons: {}, createdAt: "2026-12-01T00:00:00.000Z" })),
}));
vi.mock("../services/store.js", () => ({ store: { logActivity: vi.fn(async () => {}), broadcast: vi.fn() } }));
vi.mock("../middlewares/requireRole.js", () => ({
  ownerOnly: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
vi.mock("@workspace/db", () => ({
  db: {},
  pool: { connect: vi.fn(), query: vi.fn(async () => ({ rows: [] })) },
  orgAddonsTable: {},
}));

import * as plans from "../lib/plans.js";
import plansRouter from "../routes/plans.js";
import addonsRouter from "../routes/addons.js";
import { createBillingQuote, quoteToStripeLineItems } from "../services/billing-quote.js";

// ─── Sources ─────────────────────────────────────────────────────────────────
const EXPORT = (f: string) => readFileSync(resolve(process.cwd(), "../flowpoint-export", f), "utf8");
const pricing = EXPORT("pricing.html");
const dashboards: Array<[string, string]> = [
  ["src/frontend/dashboard.js", readFileSync(resolve(process.cwd(), "../../src/frontend/dashboard.js"), "utf8")],
  ["artifacts/flowpoint-export/dashboard.js", EXPORT("dashboard.js")],
];
const reference = JSON.parse(readFileSync(resolve(process.cwd(), "src/lib/addon-catalog.reference.json"), "utf8")) as {
  addons: Array<{ key: string; status: string; showAsCard: boolean; section: string | null; inclusionOnly?: boolean; cardGroup?: string }>;
  ui: { expectedCards: { priceGateClosed: number; priceGateOpen: number }; commercialSections: Array<{ name: string; cards: string[] }> };
};

// ─── Le catalogue cible, écrit EN DUR (indépendant de plans.ts) ──────────────
const USAGE = "additionalUsagePacks";
const TARGET: Array<{ name: string; cards: string[] }> = [
  { name: "Monitoring", cards: ["monitorsPack10", "monitorsPack50", "globalMonitoring", "slaMonitoring"] },
  { name: "SEO", cards: ["keywordDomination", "aiContentStrategist", "seoContentDecayRadar", "seoChangeImpact", "technicalSeoFixVerification", "organicCampaignTracker"] },
  { name: "Local SEO", cards: ["localDominationMaps", "gbpPerformanceLeads", "localLandingOpportunities", "localPresenceOptimizer", "aiGbpPosting"] },
  { name: "Conversion", cards: ["aiCro", "conversionOpportunityEngine", "behavioralAI", "revenueLeak"] },
  { name: "Reporting", cards: ["agencyPacks", "aiExecutiveReport", "agencyPortfolioPriorities"] },
  { name: "AI Intelligence", cards: ["aiForecasting", "marketIntelligence"] },
  { name: "Capacity & Storage", cards: ["extraSeats", "retention90d", "retention365d", USAGE] },
  { name: "Integrations & Enterprise", cards: ["zapierIntegration", "crmIntegration", "customDomain", "ssoEnterprise"] },
];
const SECTION_NAMES = TARGET.map((s) => s.name);
const COUNTS = [4, 6, 5, 4, 3, 2, 4, 4];
const CARD_KEYS = TARGET.flatMap((s) => s.cards);
const ADDON_CARD_KEYS = CARD_KEYS.filter((k) => k !== USAGE); // 31 clés d'add-on
const USAGE_PACKS = ["auditsPack200", "auditsPack1000", "pdfPack200", "exportsPack1000"];
const USAGE_PRICES: Record<string, number> = { auditsPack200: 12, auditsPack1000: 39, pdfPack200: 12, exportsPack1000: 14 };
const INCLUSION_ONLY = ["advancedSeoLab", "backlinkIntelligence", "whiteLabel", "enterprisePermissions", "advancedWebhooks"];
const REPLACED = ["gbpSlots10", "reviewIntelligence", "abTestingAI", "aiWorkflows"];
const CREDIT_PACKS = ["aiCreditsPack50k", "aiCreditsPack200k", "aiCreditsPack500k"];
const GATED = [
  "seoContentDecayRadar", "seoChangeImpact", "technicalSeoFixVerification", "organicCampaignTracker",
  "gbpPerformanceLeads", "localLandingOpportunities", "localPresenceOptimizer",
  "conversionOpportunityEngine", "agencyPortfolioPriorities",
];

type P = "standard" | "pro" | "ultra";
const S: P = "standard", Pr: P = "pro", U: P = "ultra";
const PLAN_IDS: P[] = [S, Pr, U];
/** Table de vérité : prix (EUR), statut, plans d'achat, plans qui l'incluent. */
const TABLE: Record<string, { price: number; status: "available" | "beta" | "coming_soon"; buy: P[]; incl: P[] }> = {
  monitorsPack10: { price: 9, status: "available", buy: [S, Pr, U], incl: [] },
  monitorsPack50: { price: 19, status: "available", buy: [S, Pr, U], incl: [] },
  globalMonitoring: { price: 49, status: "coming_soon", buy: [], incl: [] },
  slaMonitoring: { price: 19, status: "coming_soon", buy: [], incl: [] },
  keywordDomination: { price: 39, status: "available", buy: [Pr, U], incl: [] },
  aiContentStrategist: { price: 34, status: "coming_soon", buy: [], incl: [] },
  seoContentDecayRadar: { price: 12, status: "available", buy: [S, Pr, U], incl: [] },
  seoChangeImpact: { price: 15, status: "available", buy: [S, Pr, U], incl: [] },
  technicalSeoFixVerification: { price: 19, status: "available", buy: [S, Pr, U], incl: [] },
  organicCampaignTracker: { price: 12, status: "available", buy: [S, Pr, U], incl: [] },
  localDominationMaps: { price: 24, status: "available", buy: [Pr, U], incl: [] },
  gbpPerformanceLeads: { price: 15, status: "available", buy: [S, Pr, U], incl: [] },
  localLandingOpportunities: { price: 15, status: "available", buy: [S, Pr, U], incl: [] },
  localPresenceOptimizer: { price: 9, status: "available", buy: [Pr, U], incl: [] },
  aiGbpPosting: { price: 29, status: "coming_soon", buy: [], incl: [] },
  aiCro: { price: 34, status: "beta", buy: [Pr, U], incl: [] },
  conversionOpportunityEngine: { price: 12, status: "available", buy: [S, Pr, U], incl: [] },
  behavioralAI: { price: 34, status: "beta", buy: [Pr, U], incl: [U] },
  revenueLeak: { price: 29, status: "beta", buy: [Pr, U], incl: [] },
  agencyPacks: { price: 49, status: "coming_soon", buy: [], incl: [] },
  aiExecutiveReport: { price: 24, status: "coming_soon", buy: [], incl: [] },
  agencyPortfolioPriorities: { price: 19, status: "available", buy: [S, Pr, U], incl: [] },
  aiForecasting: { price: 39, status: "beta", buy: [Pr, U], incl: [U] },
  marketIntelligence: { price: 49, status: "beta", buy: [Pr, U], incl: [] },
  extraSeats: { price: 35, status: "available", buy: [S, Pr, U], incl: [] },
  // Matrice de rétention : 90 j = achat Standard seulement, inclus Pro et Ultra ; 365 j = achat Standard et Pro, inclus Ultra.
  retention90d: { price: 9, status: "available", buy: [S], incl: [Pr, U] },
  retention365d: { price: 19, status: "available", buy: [S, Pr], incl: [U] },
  zapierIntegration: { price: 19, status: "available", buy: [Pr, U], incl: [] },
  crmIntegration: { price: 29, status: "coming_soon", buy: [], incl: [] },
  customDomain: { price: 9, status: "coming_soon", buy: [], incl: [U] },
  ssoEnterprise: { price: 49, status: "coming_soon", buy: [], incl: [] },
};
const eur = (n: number) => (Number.isInteger(n) ? String(n) : String(n).replace(".", ",")) + "€";
const strip = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

interface CatalogAddon {
  key: string; name: string; priceEur: number; priceMinor: number; availability: string; comingSoon: boolean; beta: boolean;
  allowedPlans: string[]; includedOnly: boolean; purchasable: boolean; includedByPlan: Record<string, boolean>;
  showAsCard: boolean; inclusionOnly: boolean; section: string | null; cardGroup: string | null;
}
interface Catalog {
  addons: CatalogAddon[];
  includedByPlan: Record<string, string[]>;
  cardSections: Array<{ id: string; name: string; cards: string[] }>;
  usagePacks: { id: string; name: string; section: string; items: string[] };
}

async function fetchCatalog(): Promise<Catalog> {
  const app = express();
  app.use(plansRouter);
  return (await request(app).get("/plans/catalog").expect(200)).body as Catalog;
}
function quoteError(plan: string, key: string, qty: number | boolean = true): string | null {
  try { createBillingQuote({ plan, addons: { [key]: qty } }); return null; } catch (e) { return (e as Error).message; }
}

let closed: Catalog;
let open: Catalog;
let closedQuoteErrors: Record<string, string | null> = {};

beforeAll(async () => {
  closed = await fetchCatalog();
  for (const k of GATED) closedQuoteErrors[k] = quoteError("pro", k);
  const env = Object.fromEntries(Object.values(plans.PRICE_GATED_ADDONS).map((g) => [g.priceEnvVar, "price_fake_local_test"]));
  plans.applyPriceGatedAddons(env, false);
  open = await fetchCatalog();
});

// ═════════════════════════════════════════════════════════════════════════════
// (1) Données serveur
// ═════════════════════════════════════════════════════════════════════════════
describe("catalogue cible : données serveur (plans.ts, API, référence)", () => {
  it("exactement 8 sections, dans l'ordre, avec les clés exactes et 4/6/5/4/3/2/4/4 cartes (32 au total)", () => {
    expect(plans.COMMERCIAL_SECTIONS.map((s) => s.name)).toEqual(SECTION_NAMES);
    expect(plans.COMMERCIAL_SECTIONS.map((s) => [...s.cards])).toEqual(TARGET.map((s) => s.cards));
    expect(plans.COMMERCIAL_SECTIONS.map((s) => s.cards.length)).toEqual(COUNTS);
    expect(plans.COMMERCIAL_SECTIONS.flatMap((s) => s.cards)).toHaveLength(32);
    expect(new Set(CARD_KEYS).size, "aucune carte en double").toBe(32);
    expect(reference.ui.commercialSections.map((s) => s.name)).toEqual(SECTION_NAMES);
    expect(reference.ui.commercialSections.map((s) => s.cards)).toEqual(TARGET.map((s) => s.cards));
    expect(reference.ui.expectedCards).toEqual({ priceGateClosed: 23, priceGateOpen: 32 });
  });

  it("l'API publie les mêmes sections : 32 cartes, garde de prix ouverte comme fermée (sur Test les 9 add-ons restent visibles, non achetables tant que la garde est fermée)", () => {
    expect(open.cardSections.map((s) => s.name)).toEqual(SECTION_NAMES);
    expect(open.cardSections.map((s) => s.cards)).toEqual(TARGET.map((s) => s.cards));
    expect(open.cardSections.map((s) => s.cards.length)).toEqual(COUNTS);
    expect(open.cardSections.flatMap((s) => s.cards)).toHaveLength(32);
    expect(closed.cardSections.map((s) => s.name)).toEqual(SECTION_NAMES);
    expect(closed.cardSections.map((s) => s.cards)).toEqual(TARGET.map((s) => s.cards));
    expect(closed.cardSections.map((s) => s.cards.length)).toEqual(COUNTS);
    expect(closed.cardSections.flatMap((s) => s.cards)).toHaveLength(32);
  });

  it("showAsCard : vrai pour exactement les 31 add-ons-cartes ; faux pour les 5 inclus, les 4 packs de quotas, les 3 crédits IA", () => {
    const shown = open.addons.filter((a) => a.showAsCard).map((a) => a.key).sort();
    expect(shown).toEqual([...ADDON_CARD_KEYS].sort());
    for (const k of INCLUSION_ONLY) {
      const a = open.addons.find((x) => x.key === k)!;
      expect(a, `${k} reste dans l'API (includedByPlan)`).toBeDefined();
      expect(a.showAsCard, `${k} showAsCard`).toBe(false);
      expect(a.inclusionOnly, `${k} inclusionOnly`).toBe(true);
      expect(a.purchasable, `${k} non achetable`).toBe(false);
      expect(Object.keys(a.includedByPlan).length, `${k} inclus par forfait`).toBeGreaterThan(0);
    }
    for (const k of USAGE_PACKS) {
      const a = open.addons.find((x) => x.key === k)!;
      expect(a.showAsCard, `${k} showAsCard`).toBe(false);
      expect(a.cardGroup, `${k} cardGroup`).toBe(USAGE);
      expect(a.section, `${k} section`).toBe("Capacity & Storage");
    }
    for (const k of CREDIT_PACKS) expect(open.addons.find((x) => x.key === k)?.showAsCard, k).toBe(false);
    for (const k of ADDON_CARD_KEYS) {
      const a = open.addons.find((x) => x.key === k)!;
      expect(a.inclusionOnly, `${k} inclusionOnly`).toBe(false);
      expect(a.section, `${k} section`).toBe(TARGET.find((s) => s.cards.includes(k))!.name);
    }
  });

  it("la carte « Additional Usage Packs » regroupe les 4 packs de quotas existants (mêmes clés, mêmes prix)", () => {
    expect(open.usagePacks).toEqual({ id: USAGE, name: "Additional Usage Packs", section: "Capacity & Storage", items: USAGE_PACKS });
    expect([...plans.USAGE_PACK_ADDONS]).toEqual(USAGE_PACKS);
    for (const k of USAGE_PACKS) {
      expect(open.addons.find((a) => a.key === k)?.priceEur, `${k} prix`).toBe(USAGE_PRICES[k]);
      expect(plans.ADDON_DEFINITIONS[k]!.priceEur).toBe(USAGE_PRICES[k]);
    }
    // Aucune modification de droits : QTY_ADDON_GRANTS inchangés.
    expect(plans.QTY_ADDON_GRANTS["auditsPack200"]).toEqual({ resource: "audits", perPack: 200 });
    expect(plans.QTY_ADDON_GRANTS["auditsPack1000"]).toEqual({ resource: "audits", perPack: 1000 });
    expect(plans.QTY_ADDON_GRANTS["pdfPack200"]).toEqual({ resource: "reports", perPack: 200 });
    expect(plans.QTY_ADDON_GRANTS["exportsPack1000"]).toEqual({ resource: "exports", perPack: 1000 });
    for (const k of USAGE_PACKS) expect(plans.QTY_ADDONS.has(k), `${k} reste une quantité`).toBe(true);
  });

  it("référence JSON : showAsCard / section / inclusionOnly cohérents avec le catalogue cible", () => {
    const byKey = new Map(reference.addons.map((a) => [a.key, a]));
    for (const k of ADDON_CARD_KEYS) {
      expect(byKey.get(k)?.showAsCard, `${k} showAsCard`).toBe(true);
      expect(byKey.get(k)?.section, `${k} section`).toBe(TARGET.find((s) => s.cards.includes(k))!.name);
    }
    for (const k of INCLUSION_ONLY) { expect(byKey.get(k)?.showAsCard).toBe(false); expect(byKey.get(k)?.inclusionOnly).toBe(true); }
    for (const k of USAGE_PACKS) { expect(byKey.get(k)?.showAsCard).toBe(false); expect(byKey.get(k)?.cardGroup).toBe(USAGE); }
    for (const k of REPLACED) { expect(byKey.get(k)?.status).toBe("retired"); expect(byKey.get(k)?.showAsCard).toBe(false); }
  });

  it("prix inchangés (table des prix) : ADDON_DEFINITIONS, API et Behavioral AI = 34 €", () => {
    for (const [key, row] of Object.entries(TABLE)) {
      expect(plans.ADDON_DEFINITIONS[key]?.priceEur, `${key} ADDON_DEFINITIONS`).toBe(row.price);
      expect(open.addons.find((a) => a.key === key)?.priceEur, `${key} API`).toBe(row.price);
      expect(open.addons.find((a) => a.key === key)?.priceMinor, `${key} API minor`).toBe(row.price * 100);
    }
    expect(plans.ADDON_DEFINITIONS["behavioralAI"]!.priceEur).toBe(34);
    expect(Object.keys(TABLE)).toHaveLength(31);
  });

  it("statuts : 5 bêta jamais rétrogradées, 4 coming_soon imposés, jamais d'écart avec la table", () => {
    const beta = ["aiCro", "behavioralAI", "revenueLeak", "aiForecasting", "marketIntelligence"];
    for (const k of beta) {
      expect(plans.BETA_ADDONS.has(k), `${k} BETA_ADDONS`).toBe(true);
      expect(plans.COMING_SOON_ADDONS.has(k), `${k} pas coming_soon`).toBe(false);
      expect(open.addons.find((a) => a.key === k)?.availability).toBe("beta");
    }
    for (const k of ["globalMonitoring", "agencyPacks", "crmIntegration", "aiGbpPosting"]) {
      expect(plans.COMING_SOON_ADDONS.has(k), `${k} coming_soon imposé`).toBe(true);
      expect(open.addons.find((a) => a.key === k)?.comingSoon).toBe(true);
    }
    for (const [key, row] of Object.entries(TABLE)) {
      expect(plans.getAddonAvailability(key), `${key} statut`).toBe(row.status);
      expect(open.addons.find((a) => a.key === key)?.availability, `${key} statut API`).toBe(row.status);
    }
    const soon = Object.entries(TABLE).filter(([, r]) => r.status === "coming_soon").map(([k]) => k).sort();
    expect(soon).toEqual(["aiContentStrategist", "aiExecutiveReport", "aiGbpPosting", "agencyPacks", "crmIntegration", "customDomain", "globalMonitoring", "slaMonitoring", "ssoEnterprise"].sort());
  });

  it("plans d'achat et inclusions de chaque carte = table (matrice de rétention, Keyword Domination Pro/Ultra)", () => {
    for (const [key, row] of Object.entries(TABLE)) {
      const buy = PLAN_IDS.filter((p) => plans.isPlanAllowedAddon(p, key));
      expect(buy, `${key} plans d'achat`).toEqual(row.buy);
      const incl = PLAN_IDS.filter((p) => plans.PLAN_INCLUDED_ADDONS[p]!.has(key));
      expect(incl, `${key} plans inclus`).toEqual(row.incl);
      const api = open.addons.find((a) => a.key === key)!;
      // API : plans où l'achat est utile (table d'achat moins les forfaits qui incluent déjà l'add-on).
      expect(api.allowedPlans, `${key} allowedPlans API`).toEqual(row.buy.filter((p) => !row.incl.includes(p)));
      expect(Object.keys(api.includedByPlan), `${key} includedByPlan API`).toEqual(row.incl);
    }
    expect(plans.isPlanAllowedAddon("standard", "keywordDomination")).toBe(false);
    for (const p of [Pr, U]) expect(plans.isPlanAllowedAddon(p, "keywordDomination")).toBe(true);
    for (const p of PLAN_IDS) expect(plans.PLAN_INCLUDED_ADDONS[p]!.has("keywordDomination")).toBe(false);
  });

  it("matrice de rétention vérifiée plan par plan, jamais d'achat inutile quand c'est déjà inclus", () => {
    expect(PLAN_IDS.map((p) => plans.isPlanAllowedAddon(p, "retention90d"))).toEqual([true, false, false]);
    expect(PLAN_IDS.map((p) => plans.PLAN_INCLUDED_ADDONS[p]!.has("retention90d"))).toEqual([false, true, true]);
    expect(PLAN_IDS.map((p) => plans.isPlanAllowedAddon(p, "retention365d"))).toEqual([true, true, false]);
    expect(PLAN_IDS.map((p) => plans.PLAN_INCLUDED_ADDONS[p]!.has("retention365d"))).toEqual([false, false, true]);
    // Rétention : jamais « achetable » ET « inclus » pour un même forfait (aucun achat inutile). Pour les autres
    // inclusions Ultra (Behavioral AI, AI Forecasting), l'achat Pro/Ultra est inchangé : sur Ultra le devis les
    // inclut à 0 € et l'activation répond includedInPlan (voir les tests de devis / d'activation ci-dessous).
    for (const p of PLAN_IDS) for (const k of ["retention90d", "retention365d"]) {
      if (plans.PLAN_INCLUDED_ADDONS[p]!.has(k)) expect(plans.isPlanAllowedAddon(p, k), `${k} ne doit pas etre achetable sur ${p} (deja inclus)`).toBe(false);
    }
  });

  it("droits acquis préservés : PLAN_INCLUDED_ADDONS (1 / 6 / 10) et droit Ultra historique de keywordDomination inchangés", () => {
    expect([...plans.PLAN_INCLUDED_ADDONS["standard"]!]).toEqual(["whiteLabel"]);
    expect([...plans.PLAN_INCLUDED_ADDONS["pro"]!].sort()).toEqual(["advancedSeoLab", "advancedWebhooks", "backlinkIntelligence", "enterprisePermissions", "retention90d", "whiteLabel"]);
    expect([...plans.PLAN_INCLUDED_ADDONS["ultra"]!].sort()).toEqual([
      "advancedSeoLab", "advancedWebhooks", "aiForecasting", "backlinkIntelligence", "behavioralAI", "customDomain",
      "enterprisePermissions", "retention365d", "retention90d", "whiteLabel",
    ]);
    expect(plans.getIncludedAddonsForOrg("ultra", "2026-10-01T00:00:00Z").has("keywordDomination")).toBe(true);
    expect(plans.getIncludedAddonsForOrg("ultra", "2026-12-01T00:00:00Z").has("keywordDomination")).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Absences : AI Workspace Launch, 4 clés remplacées, 5 fonctionnalités incluses
// ═════════════════════════════════════════════════════════════════════════════
describe("catalogue cible : ce qui n'est PAS une carte", () => {
  it("aiWorkspaceLaunch reste supprimé de toutes les surfaces", () => {
    expect(plans.REMOVED_ADDONS.has("aiWorkspaceLaunch")).toBe(true);
    for (const cat of [closed, open]) expect(JSON.stringify(cat)).not.toContain("aiWorkspaceLaunch");
    for (const [name, src] of dashboards) expect(src, name).not.toContain("aiWorkspaceLaunch");
    expect(pricing).not.toContain("aiWorkspaceLaunch");
    expect(pricing).not.toContain("AI Workspace Launch");
  });

  it("les 4 clés remplacées : ni carte, ni pricing, ni API publique de vente ; clés backend et définitions conservées", () => {
    for (const k of REPLACED) {
      expect(plans.RETIRED_ADDONS.has(k), `${k} RETIRED_ADDONS`).toBe(true);
      expect(plans.ADDON_DEFINITIONS[k], `${k} garde sa définition (droits acquis)`).toBeDefined();
      for (const cat of [closed, open]) expect(cat.addons.map((a) => a.key), `${k} API`).not.toContain(k);
      for (const [name, src] of dashboards) expect(src, `${name} ${k}`).not.toMatch(new RegExp(`key:\\s*'${k}'`));
      expect(pricing, `pricing ${k}`).not.toContain(`'${k}'`);
      expect(pricing, `pricing data-addon ${k}`).not.toContain(`data-addon="${k}"`);
      expect(pricing, `pricing data-addon-key ${k}`).not.toContain(`data-addon-key="${k}"`);
      for (const p of PLAN_IDS) expect(plans.isPlanAllowedAddon(p, k), `${k}/${p} jamais achetable`).toBe(false);
    }
  });

  it("les 5 fonctionnalités exclusivement incluses : aucune carte (Billing, pricing, catalogue de cartes)", () => {
    for (const k of INCLUSION_ONLY) {
      expect(CARD_KEYS, `${k} dans le catalogue de cartes`).not.toContain(k);
      expect(plans.INCLUSION_ONLY_ADDONS.has(k), `${k} INCLUSION_ONLY_ADDONS`).toBe(true);
      expect(open.cardSections.flatMap((s) => s.cards), `${k} cardSections`).not.toContain(k);
      for (const [name, src] of dashboards) expect(src, `${name} ${k}`).not.toMatch(new RegExp(`\\{\\s*key:\\s*'${k}'`));
      expect(pricing, `pricing carte ${k}`).not.toContain(`data-addon-key="${k}"`);
      expect(pricing, `pricing bouton ${k}`).not.toContain(`addToCart(this,'${k}'`);
    }
  });

  it("…mais gardent leurs clés, gardes serveur, droits par forfait et restent dans le comparatif des forfaits et l'API", () => {
    const table = pricing.slice(pricing.indexOf('<table class="fp-compare-table"'), pricing.indexOf("</table>"));
    for (const k of INCLUSION_ONLY) {
      expect(plans.ADDON_DEFINITIONS[k], `${k} définition`).toBeDefined();
      expect(plans.FLAG_ADDONS.has(k), `${k} FLAG_ADDONS (requireAddon)`).toBe(true);
      expect(table, `comparatif ${k}`).toContain(`data-addon="${k}"`);
      const a = open.addons.find((x) => x.key === k)!;
      expect(Object.keys(a.includedByPlan).length, `${k} includedByPlan API`).toBeGreaterThan(0);
    }
    // Droits par forfait : inchangés.
    expect(plans.PLAN_INCLUDED_ADDONS["standard"]!.has("whiteLabel")).toBe(true);
    for (const p of [Pr, U]) for (const k of ["advancedSeoLab", "backlinkIntelligence", "enterprisePermissions", "advancedWebhooks", "whiteLabel"]) {
      expect(plans.PLAN_INCLUDED_ADDONS[p]!.has(k), `${p} inclut ${k}`).toBe(true);
    }
    expect(open.includedByPlan["pro"]).toEqual(expect.arrayContaining(INCLUSION_ONLY));
    expect(open.includedByPlan["ultra"]).toEqual(expect.arrayContaining(INCLUSION_ONLY));
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// (2) Billing > Add-ons (les deux dashboard.js)
// ═════════════════════════════════════════════════════════════════════════════
interface DashCard { key: string; cat: string; name: string; gated: boolean }
function dashBlock(src: string, decl: string): string {
  const start = src.indexOf(decl);
  expect(start, `${decl} introuvable`).toBeGreaterThan(-1);
  const end = src.indexOf("\n    ];", start);
  return src.slice(start, end);
}
function dashCards(src: string): DashCard[] {
  return [...dashBlock(src, "const allAddons = [").matchAll(/\{\s*key:\s*'([^']+)'([^\n]*)/g)].map((m) => ({
    key: m[1]!,
    cat: /\bcat:\s*'((?:[^'\\]|\\.)*)'/.exec(m[2]!)![1]!,
    name: /\bname:\s*'((?:[^'\\]|\\.)*)'/.exec(m[2]!)![1]!.replace(/\\'/g, "'"),
    gated: /gated:\s*true/.test(m[2]!),
  }));
}

describe.each(dashboards)("Billing > Add-ons : grille du catalogue cible (%s)", (_file, src) => {
  const cards = dashCards(src);

  it("exactement 8 sections dans l'ordre, 32 cartes, 4/6/5/4/3/2/4/4 par section, clés exactes dans l'ordre", () => {
    expect(cards).toHaveLength(32);
    const sections = [...new Set(cards.map((c) => c.cat))];
    expect(sections).toEqual(SECTION_NAMES);
    expect(sections.map((s) => cards.filter((c) => c.cat === s).length)).toEqual(COUNTS);
    for (const s of TARGET) expect(cards.filter((c) => c.cat === s.name).map((c) => c.key), s.name).toEqual(s.cards);
    expect(new Set(cards.map((c) => c.key)).size).toBe(32);
    // Filtre de la grille : « Tous » + les 8 sections, dans l'ordre.
    const catsLine = /const cats = \[('Tous'[^\]]*)\];/.exec(src)![1]!;
    expect([...catsLine.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual(["Tous", ...SECTION_NAMES]);
  });

  it("23 cartes visibles garde de prix fermée (les 9 add-ons garde de prix sont marqués gated:true)", () => {
    expect(cards.filter((c) => c.gated).map((c) => c.key).sort()).toEqual([...GATED].sort());
    expect(cards.filter((c) => !c.gated)).toHaveLength(23);
    const perSection = SECTION_NAMES.map((s) => cards.filter((c) => c.cat === s && !c.gated).length);
    expect(perSection).toEqual([4, 2, 2, 3, 2, 2, 4, 4]);
  });

  it("noms identiques à ADDON_DEFINITIONS ; aucune carte pour les 5 inclus, les 4 remplacés, les 4 packs, les crédits IA", () => {
    for (const c of cards) {
      if (c.key === USAGE) { expect(c.name).toBe("Additional Usage Packs"); continue; }
      expect(c.name, `nom ${c.key}`).toBe(plans.ADDON_DEFINITIONS[c.key]!.name);
    }
    const keys = cards.map((c) => c.key);
    for (const k of [...INCLUSION_ONLY, ...REPLACED, ...USAGE_PACKS, ...CREDIT_PACKS, "aiWorkspaceLaunch"]) expect(keys, k).not.toContain(k);
  });

  it("les 4 packs de quotas sont dans l'interface « Additional Usage Packs » avec les mêmes prix, jamais des cartes", () => {
    const block = dashBlock(src, "const usagePackDefs = [");
    const packs = [...block.matchAll(/\{\s*key:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(packs).toEqual(USAGE_PACKS);
    // Les prix viennent du catalogue serveur (enrichissement), jamais d'un montant local.
    expect(block).not.toMatch(/price(Minor)?:\s*\d/);
    expect(src).toContain("allAddons.concat(usagePackDefs).forEach(a => {");
    for (const k of USAGE_PACKS) expect(open.addons.find((a) => a.key === k)?.priceEur).toBe(USAGE_PRICES[k]);
    // Un seul bouton sur la carte, qui ouvre l'interface ; la modale réutilise le même parcours panier -> pricing -> checkout.
    expect(src).toContain("window.fpOpenUsagePacks = function()");
    expect(src).toContain("data-usage-packs-open");
    expect(src).toContain("window.fpActivateUsagePack = function(key)");
    expect(src).toContain("'/pricing.html?from=dashboard&addon=' + encodeURIComponent(key)");
    expect(src).toContain("if (a.usagePacks) { window.fpOpenUsagePacks(); return; }");
    // Même garde que l'activation d'un add-on : jamais de panier pour un pack indisponible.
    expect(src).toMatch(/if \(_p\.catalogMissing \|\| _p\.availability === 'coming_soon' \|\| _p\.includedOnly \|\| isPlanBlocked\(_p\)\)/);
  });
});

describe("Billing > Add-ons : les deux copies de dashboard.js sont identiques sur le catalogue", () => {
  it("allAddons, usagePackDefs, filtre de sections et interface des packs : texte identique", () => {
    const [a, b] = dashboards.map(([, src]) => src);
    expect(dashBlock(a!, "const allAddons = [")).toBe(dashBlock(b!, "const allAddons = ["));
    expect(dashBlock(a!, "const usagePackDefs = [")).toBe(dashBlock(b!, "const usagePackDefs = ["));
    const slice = (s: string) => s.slice(s.indexOf("window.fpOpenUsagePacks = function()"), s.indexOf("window.fpShowAddonDetail = function"));
    expect(slice(a!)).toBe(slice(b!));
    expect(/const cats = \['Tous'[^\]]*\];/.exec(a!)![0]).toBe(/const cats = \['Tous'[^\]]*\];/.exec(b!)![0]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// (3) pricing.html
// ═════════════════════════════════════════════════════════════════════════════
describe("pricing.html : sections, cartes et modale Additional Usage Packs", () => {
  const start = pricing.indexOf('<div class="fp-addons-sections"');
  const addonsHtml = pricing.slice(start, pricing.indexOf("</section>", start));
  const sectionChunks = addonsHtml.split('<div class="fp-addon-section"').slice(1);
  const sections = sectionChunks.map((chunk) => {
    const name = /data-section="([^"]+)"/.exec(chunk)![1]!.replace(/&amp;/g, "&");
    const cardsHtml = chunk.split('<div class="fp-addon-card').slice(1);
    const cards = cardsHtml.map((c) => {
      const head = c.slice(0, c.indexOf(">"));
      return {
        key: /data-addon-key="([^"]+)"/.exec(head)?.[1] ?? /data-addon-card="([^"]+)"/.exec(head)?.[1] ?? "",
        hidden: /\shidden(\s|$)/.test(head),
        gated: /data-addon-gated="1"/.test(head),
        name: strip(/<div class="fp-addon-name">([\s\S]*?)<\/div>/.exec(c)![1]!),
        price: strip(/<div class="fp-addon-price">([\s\S]*?)<\/div>/.exec(c)?.[1] ?? ""),
        raw: c,
      };
    });
    return { name, cards };
  });

  it("exactement 8 sections dans l'ordre, 32 cartes, 4/6/5/4/3/2/4/4 par section, clés exactes", () => {
    expect(sections.map((s) => s.name)).toEqual(SECTION_NAMES);
    expect(sections.map((s) => s.cards.length)).toEqual(COUNTS);
    for (const [i, s] of TARGET.entries()) expect(sections[i]!.cards.map((c) => c.key), s.name).toEqual(s.cards);
    expect(sections.flatMap((s) => s.cards)).toHaveLength(32);
    const titles = [...addonsHtml.matchAll(/<h3 class="fp-addon-section-title">([^<]+)<\/h3>/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
    expect(titles).toEqual(SECTION_NAMES);
  });

  it("garde de prix fermée : 23 cartes visibles, les 9 add-ons garde de prix cachés (hidden) jusqu'à publication par le catalogue", () => {
    const all = sections.flatMap((s) => s.cards);
    expect(all.filter((c) => c.gated).map((c) => c.key).sort()).toEqual([...GATED].sort());
    for (const c of all.filter((x) => x.gated)) expect(c.hidden, `${c.key} hidden`).toBe(true);
    expect(all.filter((c) => !c.hidden)).toHaveLength(23);
    expect(pricing).toContain("card.hidden = !(def.purchasable || def.comingSoon);");
    // Aucune carte masquée derrière un bouton « Voir tous les add-ons » : tout est visible par section.
    expect(all.filter((c) => c.raw.includes("fp-addon-hidden"))).toEqual([]);
    expect(pricing).not.toContain("toggleAddons");
  });

  it("noms et prix des cartes = ADDON_DEFINITIONS (aucun prix inchangé n'a bougé) ; Behavioral AI = 34 €", () => {
    for (const c of sections.flatMap((s) => s.cards)) {
      if (c.key === USAGE) { expect(c.name).toBe("Additional Usage Packs"); continue; }
      const def = plans.PRICE_GATED_ADDONS[c.key]?.definition ?? plans.ADDON_DEFINITIONS[c.key]!;
      expect(c.name, `nom ${c.key}`).toBe(def.name);
      expect(c.price.startsWith(eur(def.priceEur)), `${c.key} : « ${c.price} » doit commencer par ${eur(def.priceEur)}`).toBe(true);
    }
    expect(sections.flatMap((s) => s.cards).find((c) => c.key === "behavioralAI")!.price.startsWith("34€")).toBe(true);
  });

  it("aucune carte pour les 5 inclus, les 4 remplacés, les 4 packs de quotas, les crédits IA, aiWorkspaceLaunch", () => {
    const keys = sections.flatMap((s) => s.cards).map((c) => c.key);
    for (const k of [...INCLUSION_ONLY, ...REPLACED, ...USAGE_PACKS, ...CREDIT_PACKS, "aiWorkspaceLaunch"]) expect(keys, k).not.toContain(k);
    // Les crédits IA gardent leur interface d'achat séparée.
    expect(pricing).toContain('<section class="fp-credits-section"');
    for (const k of CREDIT_PACKS) expect(pricing).toContain(`'${k}'`);
  });

  it("la carte « Additional Usage Packs » a UN bouton qui ouvre la modale ; la modale liste les 4 packs aux mêmes prix et réutilise addToCart", () => {
    const usage = sections.flatMap((s) => s.cards).find((c) => c.key === USAGE)!;
    expect(usage.raw.match(/<button/g)).toHaveLength(1);
    expect(usage.raw).toContain('onclick="openUsagePacks(this)"');
    expect(usage.raw).not.toContain("addToCart");
    const modalStart = pricing.indexOf('id="fp-usage-packs-modal"');
    expect(modalStart).toBeGreaterThan(-1);
    const modal = pricing.slice(modalStart, pricing.indexOf("<!-- ── AI Credits Section", modalStart));
    expect(modal).toContain('role="dialog"');
    const rows = [...modal.matchAll(/<div class="fp-pack-row" data-pack-key="([^"]+)">([\s\S]*?)(?=<div class="fp-pack-row"|$)/g)];
    expect(rows.map((r) => r[1])).toEqual(USAGE_PACKS);
    for (const r of rows) {
      const key = r[1]!;
      const price = strip(/<div class="fp-pack-price">([\s\S]*?)<\/div>/.exec(r[2]!)![1]!);
      expect(price.startsWith(eur(USAGE_PRICES[key]!)), `${key} : ${price}`).toBe(true);
      expect(r[2]).toContain(`onclick="addToCart(this,'${key}',true)"`); // même parcours panier -> checkout.html -> devis
      expect(r[2]).toContain(`id="qty-${key}"`);
    }
    // Hors modale : aucun bouton d'achat des packs dans les cartes.
    for (const k of USAGE_PACKS) expect(addonsHtml, `${k} hors modale`).not.toContain(`addToCart(this,'${k}'`);
    expect(pricing).toContain("window.openUsagePacks = function");
    expect(pricing).toContain("window.closeUsagePacks = function");
  });

  it("comparatif des forfaits : les 5 fonctionnalités incluses y figurent, pas les 4 clés remplacées", () => {
    const table = pricing.slice(pricing.indexOf('<table class="fp-compare-table"'), pricing.indexOf("</table>"));
    for (const k of INCLUSION_ONLY) {
      const row = new RegExp(`<tr[^>]*data-addon="${k}"[^>]*>([\\s\\S]*?)</tr>`).exec(table);
      expect(row, `${k} dans le comparatif`).not.toBeNull();
      expect(strip(row![1]!), `${k} : ✓ Inclus`).toContain("✓ Inclus");
    }
    for (const k of REPLACED) expect(table).not.toContain(`data-addon="${k}"`);
    // Rétention : 365 j achetable Standard et Pro, incluse Ultra ; 90 j achat Standard, incluse Pro et Ultra.
    const cells = (k: string) => [...new RegExp(`<tr[^>]*data-addon="${k}"[^>]*>([\\s\\S]*?)</tr>`).exec(table)![1]!.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].slice(1).map((c) => strip(c[1]!));
    expect(cells("retention365d")).toEqual(["Add-on · 19€", "Add-on · 19€", "✓ Inclus"]);
    expect(cells("retention90d")).toEqual(["Add-on · 9€", "✓ Inclus", "✓ Inclus"]);
  });

  it("libellés Achat / Inclus des cartes de rétention = matrice", () => {
    const card = (k: string) => sections.flatMap((s) => s.cards).find((c) => c.key === k)!.raw;
    expect(card("retention90d")).toContain('<span class="fp-ap-buy">Achat : Standard</span><span class="fp-ap-incl">Inclus : Pro · Ultra</span>');
    expect(card("retention365d")).toContain('<span class="fp-ap-buy">Achat : Standard · Pro</span><span class="fp-ap-incl">Inclus : Ultra</span>');
    expect(card("keywordDomination")).toContain('<span class="fp-ap-buy">Achat : Pro · Ultra</span>');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Garde de prix : 9 add-ons non servis sans variable de prix, servis avec
// ═════════════════════════════════════════════════════════════════════════════
describe("garde de prix : invisibles et non achetables sans variable, servis avec", () => {
  it("les 5 add-ons nommés par le propriétaire (et les 4 autres) sont déclarés garde de prix", () => {
    expect(Object.keys(plans.PRICE_GATED_ADDONS).sort()).toEqual([...GATED].sort());
    for (const k of ["seoContentDecayRadar", "agencyPortfolioPriorities", "gbpPerformanceLeads", "localLandingOpportunities", "localPresenceOptimizer"]) {
      expect(plans.isPriceGatedAddonKey(k)).toBe(true);
    }
  });

  it("sans variable de prix : visibles (« Bientôt »), non achetables, et le devis les refuse (coming_soon / validation requise)", () => {
    for (const k of GATED) {
      const a = closed.addons.find((x) => x.key === k);
      expect(a, `${k} visible dans l'API`).toBeDefined();
      expect(a!.purchasable, `${k} non achetable`).toBe(false);
      expect(["coming_soon", "validation_required"], `${k} statut fermé`).toContain(a!.availability);
      expect(closed.cardSections.flatMap((s) => s.cards), `${k} présent dans les sections`).toContain(k);
      expect(["ADDON_COMING_SOON", "ADDON_VALIDATION_REQUIRED"], `${k} devis refusé`).toContain(closedQuoteErrors[k]);
    }
    expect(closed.cardSections.flatMap((s) => s.cards)).toHaveLength(32);
  });

  it("avec variable de prix : servis, achetables, au prix du catalogue et aux plans de la table", () => {
    for (const k of GATED) {
      const a = open.addons.find((x) => x.key === k)!;
      expect(a, `${k} servi`).toBeDefined();
      expect(a.purchasable, `${k} achetable`).toBe(true);
      expect(a.priceEur, `${k} prix`).toBe(TABLE[k]!.price);
      expect(a.allowedPlans, `${k} plans`).toEqual(TABLE[k]!.buy);
      for (const plan of TABLE[k]!.buy) expect(quoteError(plan, k), `${k}/${plan} devis`).toBeNull();
    }
    expect(quoteError("standard", "localPresenceOptimizer")).toBe("ADDON_NOT_ALLOWED_FOR_PLAN");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Aucun achat inutile ou interdit : devis ET activation
// ═════════════════════════════════════════════════════════════════════════════
describe("aucun achat d'un add-on coming_soon, inclus seulement ou déjà inclus dans le forfait", () => {
  const COMING_SOON = Object.entries(TABLE).filter(([, r]) => r.status === "coming_soon").map(([k]) => k);

  it("devis : coming_soon (cartes et clés remplacées) refusés sur chaque forfait, même si le forfait l'inclut (customDomain Ultra)", () => {
    for (const k of [...COMING_SOON, ...REPLACED]) for (const p of PLAN_IDS) {
      // Test-Replit : une clé remplacée (retirée du catalogue) répond ADDON_RETIRED, plus précis que coming_soon.
      expect(quoteError(p, k), `${k}/${p}`).toBe(REPLACED.includes(k) ? "ADDON_RETIRED" : "ADDON_COMING_SOON");
    }
  });

  it("devis : une fonctionnalité incluse seulement n'est jamais facturée (ligne incluse à 0 € hors Stripe, ou refus)", () => {
    for (const k of INCLUSION_ONLY) for (const p of PLAN_IDS) {
      const err = quoteError(p, k);
      if (err) { expect(["ADDON_NOT_ALLOWED_FOR_PLAN", "ADDON_NOT_SOLD_SEPARATELY"], `${k}/${p}`).toContain(err); continue; }
      const q = createBillingQuote({ plan: p, addons: { [k]: true } });
      const line = q.lines.find((l) => l.key === k)!;
      expect(line.includedInPlan, `${k}/${p} inclus`).toBe(true);
      expect(line.amountMinor, `${k}/${p} montant`).toBe(0);
      expect(quoteToStripeLineItems(q).map((i) => i.price), `${k}/${p} jamais envoyé à Stripe`).not.toContain(line.priceId);
      expect(q.lines.filter((l) => l.kind === "addon" && !l.includedInPlan), `${k}/${p} aucune ligne d'add-on facturée`).toEqual([]);
      expect(q.paymentIntentAmountMinor, `${k}/${p} rien à débiter pour l'add-on`).toBe(0);
    }
  });

  it("devis : un add-on déjà inclus dans le forfait n'est jamais facturé (rétention, Behavioral AI, AI Forecasting)", () => {
    for (const [key, row] of Object.entries(TABLE)) for (const p of row.incl) {
      if (row.status === "coming_soon") continue;
      const q = createBillingQuote({ plan: p, addons: { [key]: true } });
      const line = q.lines.find((l) => l.key === key)!;
      expect(line.includedInPlan, `${key}/${p}`).toBe(true);
      expect(line.amountMinor, `${key}/${p}`).toBe(0);
      expect(quoteToStripeLineItems(q).some((i) => i.price === line.priceId), `${key}/${p} Stripe`).toBe(false);
    }
  });

  it("devis : achat refusé hors des plans d'achat de la table (ADDON_NOT_ALLOWED_FOR_PLAN)", () => {
    for (const [key, row] of Object.entries(TABLE)) {
      if (row.status === "coming_soon" || GATED.includes(key)) continue;
      for (const p of PLAN_IDS) {
        if (row.incl.includes(p)) continue;
        const err = quoteError(p, key, plans.QTY_ADDONS.has(key) ? 2 : true);
        expect(err, `${key}/${p}`).toBe(row.buy.includes(p) ? null : "ADDON_NOT_ALLOWED_FOR_PLAN");
      }
    }
    expect(quoteError("pro", "retention90d")).toBeNull(); // inclus : ligne gratuite, pas une erreur
    expect(quoteError("standard", "retention365d")).toBeNull();
    expect(quoteError("pro", "retention365d")).toBeNull();
  });

  it("les 4 packs de quotas : même parcours de devis, même prix, sur chaque forfait", () => {
    for (const k of USAGE_PACKS) for (const p of PLAN_IDS) {
      const q = createBillingQuote({ plan: p, addons: { [k]: 2 } });
      const line = q.lines.find((l) => l.key === k)!;
      expect(line.unitAmountMinor).toBe(USAGE_PRICES[k]! * 100);
      expect(line.amountMinor).toBe(USAGE_PRICES[k]! * 100 * 2);
      expect(line.includedInPlan).toBe(false);
      expect(line.interval).toBe("month");
    }
  });

  describe("activation (POST /api/addons/:key/activate)", () => {
    beforeEach(() => { stripeSyncCalls = []; mockPlan = "standard"; });
    async function activate(plan: string, key: string) {
      mockPlan = plan;
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { (req as express.Request & { orgId: string }).orgId = "org-catalog32"; next(); });
      app.use(addonsRouter);
      return request(app).post(`/addons/${key}/activate`).send({});
    }

    it("coming_soon et clés remplacées : 503 ADDON_COMING_SOON, aucun appel Stripe, sur chaque forfait", async () => {
      for (const k of [...COMING_SOON, ...REPLACED]) for (const p of PLAN_IDS) {
        const res = await activate(p, k);
        // Test-Replit : clé remplacée = 410 ADDON_RETIRED ; coming_soon = 503 ADDON_COMING_SOON.
        expect(res.status, `${k}/${p}`).toBe(REPLACED.includes(k) ? 410 : 503);
        expect(res.body.code, `${k}/${p}`).toBe(REPLACED.includes(k) ? "ADDON_RETIRED" : "ADDON_COMING_SOON");
      }
      expect(stripeSyncCalls).toEqual([]);
    });

    it("déjà inclus dans le forfait (rétention, Behavioral AI, AI Forecasting, inclus seulement) : aucun appel Stripe, includedInPlan", async () => {
      const included: Array<[P, string]> = [
        [Pr, "retention90d"], [U, "retention90d"], [U, "retention365d"], [U, "behavioralAI"], [U, "aiForecasting"],
        [Pr, "advancedSeoLab"], [Pr, "backlinkIntelligence"], [Pr, "enterprisePermissions"], [Pr, "advancedWebhooks"],
        [S, "whiteLabel"], [Pr, "whiteLabel"], [U, "whiteLabel"],
      ];
      for (const [p, k] of included) {
        const res = await activate(p, k);
        expect(res.status, `${k}/${p}`).toBe(200);
        expect(res.body.includedInPlan, `${k}/${p}`).toBe(true);
      }
      expect(stripeSyncCalls).toEqual([]);
    });

    it("fonctionnalité incluse seulement sur un forfait qui ne l'inclut pas : 403 ADDON_PLAN_GATE, aucun appel Stripe", async () => {
      for (const k of ["advancedSeoLab", "backlinkIntelligence", "enterprisePermissions", "advancedWebhooks"]) {
        const res = await activate(S, k);
        expect(res.status, k).toBe(403);
        expect(res.body.code, k).toBe("ADDON_PLAN_GATE");
      }
      expect(stripeSyncCalls).toEqual([]);
    });

    it("matrice de rétention à l'activation : 90 j Standard ; 365 j Standard et Pro ; rien d'autre", async () => {
      expect((await activate(S, "retention90d")).status).toBe(200);
      expect((await activate(S, "retention365d")).status).toBe(200);
      expect((await activate(Pr, "retention365d")).status).toBe(200);
      expect(stripeSyncCalls.map((c) => c.key)).toEqual(["retention90d", "retention365d", "retention365d"]);
    });

    it("les 4 packs de quotas restent activables sur chaque forfait (mêmes droits)", async () => {
      for (const k of USAGE_PACKS) for (const p of PLAN_IDS) expect((await activate(p, k)).status, `${k}/${p}`).toBe(200);
      expect(stripeSyncCalls).toHaveLength(12);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Droits acquis : les clés remplacées et incluses gardent leurs droits côté serveur
// ═════════════════════════════════════════════════════════════════════════════
describe("droits acquis : rien n'est retiré à un abonné existant", () => {
  it("GET /api/addons continue de lire une ligne org_addons existante d'une clé remplacée (non filtrée comme les clés supprimées)", () => {
    const route = readFileSync(resolve(process.cwd(), "src/routes/addons.ts"), "utf8");
    expect(route).toContain("for (const removedKey of REMOVED_ADDONS) delete liveAddons[removedKey];");
    // Test-Replit : une clé remplacée n'est masquée de GET /api/addons que si aucune ligne org_addons n'existe (droit acquis lu).
    expect(route).toContain("!RETIRED_ADDONS.has(key) || Boolean(liveAddons[key])");
  });

  it("les clés remplacées gardent leurs gardes (FLAG_ADDONS / QTY_ADDON_GRANTS) pour les droits existants", () => {
    for (const k of ["reviewIntelligence", "abTestingAI", "aiWorkflows"]) expect(plans.FLAG_ADDONS.has(k), `${k} FLAG_ADDONS`).toBe(true);
    expect(plans.QTY_ADDON_GRANTS["gbpSlots10"]).toEqual({ resource: "gbpLocations", perPack: 10 });
    expect(plans.QTY_ADDONS.has("gbpSlots10")).toBe(true);
    for (const k of REPLACED) expect(plans.ADDON_PRICE_IDS[k], `${k} prix Stripe conservé (réconciliation)`).toBeTruthy();
  });

  it("aucun identifiant de prix Stripe n'est codé en dur pour les add-ons garde de prix (aucune variable posée par le catalogue)", () => {
    const src = readFileSync(resolve(process.cwd(), "src/lib/plans.ts"), "utf8");
    const gatedSection = src.slice(src.indexOf("const _GATE_META"), src.indexOf("export function isPriceGatedAddonKey"));
    expect(gatedSection.length).toBeGreaterThan(1000);
    expect(gatedSection).not.toMatch(/price_[A-Za-z0-9]{8,}/);
    for (const k of GATED) expect(closed.addons.find((a) => a.key === k)?.purchasable, `${k} non achetable sans variable`).toBe(false);
  });
});
