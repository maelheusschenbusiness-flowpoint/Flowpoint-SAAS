import { Router, type Request, type Response } from "express";
import {
  ADDON_DEFINITIONS,
  PLAN_DEFINITIONS,
  PLAN_INCLUDED_ADDONS,
  PLAN_ALLOWED_ADDONS,
  QTY_ADDONS,
  getAddonAvailability,
  REMOVED_ADDONS,
  RETIRED_ADDONS,
  INCLUSION_ONLY_ADDONS,
  USAGE_PACK_ADDONS,
  USAGE_PACKS_CARD_ID,
  USAGE_PACKS_CARD_NAME,
  COMMERCIAL_SECTIONS,
  getAddonCardSection,
  isAddonShownAsCard,
} from "../lib/plans.js";

const router = Router();

// ── GET /api/plans/definitions ──────────────────────────────────────────────────────────────
// Public endpoint — returns the canonical plan definitions without Stripe IDs.
// All frontend surfaces (dashboard, pricing.html) read from here.
router.get("/plans/definitions", (_req: Request, res: Response): void => {
  const defs = Object.fromEntries(
    Object.entries(PLAN_DEFINITIONS).map(([key, def]) => [
      key,
      {
        id:          def.id,
        name:        def.name,
        priceEur:    def.priceEur,
        badge:       def.badge,
        tagline:     def.tagline,
        limits:      def.limits,
        aiCredits:   def.aiCredits,
        aiTokens:    def.aiTokens,
        features:    def.features,
        locked:      def.locked,
      },
    ])
  );
  res.json(defs);
});

// ── GET /api/plans/catalog ───────────────────────────────────────────────────
// Public, canonical catalogue: every plan, every add-on, and the plan-inclusion
// matrix. This is the ONLY place a browser may learn a name, a price or whether
// an add-on is bundled. Amounts are in minor EUR units so no surface has to do
// float arithmetic; billable totals still come from POST /api/billing/quote.
router.get("/plans/catalog", (_req: Request, res: Response): void => {
  const plans = Object.values(PLAN_DEFINITIONS).map(def => ({
    id:              def.id,
    name:            def.name,
    priceEur:        def.priceEur,
    priceMinor:      Math.round(def.priceEur * 100),
    badge:           def.badge,
    tagline:         def.tagline,
    limits:          def.limits,
    aiCredits:       def.aiCredits,
    aiTokens:        def.aiTokens,
    features:        def.features,
    locked:          def.locked,
    includedAddons:  [...(PLAN_INCLUDED_ADDONS[def.id] ?? new Set<string>())],
  }));

  // Build allowedPlans lookup: for each addon, which plans permit purchasing it.
  const _addonAllowedPlans: Record<string, string[]> = {};
  for (const [planId, allowed] of Object.entries(PLAN_ALLOWED_ADDONS)) {
    if (!["standard", "pro", "ultra"].includes(planId)) continue;
    for (const addonKey of allowed) {
      if (!_addonAllowedPlans[addonKey]) _addonAllowedPlans[addonKey] = [];
      _addonAllowedPlans[addonKey]!.push(planId);
    }
  }

  // Une clé retirée du catalogue (REMOVED_ADDONS, ex. prioritySupport) ou remplacée (RETIRED_ADDONS,
  // ex. reviewIntelligence) n'est jamais publiée : ni carte, ni vente. Leurs clés backend et droits
  // acquis restent gérés côté serveur (GET /api/addons, quotas, requireAddon).
  const addons = Object.entries(ADDON_DEFINITIONS).filter(([key]) => !REMOVED_ADDONS.has(key) && !RETIRED_ADDONS.has(key)).map(([key, def]) => {
    const availability = getAddonAvailability(key);
    const allowedPlans = availability === "coming_soon" ? [] : (_addonAllowedPlans[key] ?? []);
    const includedByPlanForKey = Object.fromEntries(
      Object.entries(PLAN_INCLUDED_ADDONS)
        .filter(([, set]) => set.has(key))
        .map(([planId]) => [planId, true])
    );
    // Add-on inclus uniquement (ex. enterprisePermissions, advancedWebhooks) : aucun plan vendeur,
    // droit fourni par le plan. Jamais presente comme achetable ; priceEur/priceMinor restent la
    // valeur de reference du catalogue (non facturee) et ne doivent pas etre affichees comme un prix.
    const includedOnly = availability !== "coming_soon" && allowedPlans.length === 0 && Object.keys(includedByPlanForKey).length > 0;
    return {
      key,
      name:          def.name,
      category:      def.category,
      description:   def.description,
      priceEur:      def.priceEur,
      priceMinor:    Math.round(def.priceEur * 100),
      oneTime:       def.oneTime,
      quantity:      def.quantity || QTY_ADDONS.has(key),
      availability,
      status:        availability,
      comingSoon:    availability === "coming_soon",
      beta:          availability === "beta",
      allowedPlans,
      includedOnly,
      purchasable:   availability !== "coming_soon" && allowedPlans.length > 0,
      includedByPlan: includedByPlanForKey,
      // Catalogue commercial (8 sections / 32 cartes) : showAsCard=false pour les fonctionnalités
      // exclusivement incluses (inclusionOnly), les packs de quotas regroupés (cardGroup) et les
      // crédits IA (interface d'achat séparée). Les clés et droits restent inchangés.
      showAsCard:    isAddonShownAsCard(key),
      inclusionOnly: INCLUSION_ONLY_ADDONS.has(key),
      section:       getAddonCardSection(key),
      cardGroup:     USAGE_PACK_ADDONS.includes(key) ? USAGE_PACKS_CARD_ID : null,
    };
  });
  const publishedKeys = new Set(addons.map(a => a.key));
  // Sections et cartes publiées : un add-on « garde prix » n'apparaît que si son prix est configuré.
  const cardSections = COMMERCIAL_SECTIONS.map(section => ({
    id: section.id,
    name: section.name,
    cards: section.cards.filter(id => id === USAGE_PACKS_CARD_ID
      ? USAGE_PACK_ADDONS.some(k => publishedKeys.has(k))
      : publishedKeys.has(id)),
  }));
  const usagePacks = {
    id: USAGE_PACKS_CARD_ID,
    name: USAGE_PACKS_CARD_NAME,
    section: "Capacity & Storage",
    items: USAGE_PACK_ADDONS.filter(k => publishedKeys.has(k)),
  };

  const includedByPlan = Object.fromEntries(
    Object.keys(PLAN_DEFINITIONS).map(planId => [
      planId,
      [...(PLAN_INCLUDED_ADDONS[planId] ?? new Set<string>())],
    ])
  );

  res.json({ catalogVersion: 1, currency: "EUR", plans, addons, includedByPlan, cardSections, usagePacks });
});

export default router;
