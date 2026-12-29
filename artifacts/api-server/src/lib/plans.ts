export interface PlanLimits {
  audits: number;
  monitors: number;
  reports: number;
  exports: number;
  teamMembers: number;
  workspaces: number;
  retention: number;
}

export interface PlanDefinition {
  id: string;
  name: string;
  priceEur: number;
  badge: string;
  tagline: string;
  limits: PlanLimits;
  aiCredits: number;
  aiTokens: number;
  features: string[];
  locked: string[];
}

/* ════════════════════════════════════════════════════════════════════════════
   PLAN_DEFINITIONS — Single source of truth for all plan data.
   Every surface (dashboard, pricing.html, backend, /api/me) reads from here.
   Do NOT duplicate these numbers anywhere else.
   ════════════════════════════════════════════════════════════════════════════ */
export const PLAN_DEFINITIONS: Record<string, PlanDefinition> = {
  standard: {
    id: "standard",
    name: "Standard",
    priceEur: 29,
    badge: "Démarrage",
    tagline: "Pour les indépendants et PME",
    limits: {
      audits: 30,
      monitors: 10,
      reports: 30,
      exports: 30,
      teamMembers: 1,
      workspaces: 1,
      retention: 30,
    },
    aiCredits: 100_000,
    aiTokens: 50_000,
    features: [
      "30 audits/mois", "10 monitors", "30 rapports PDF/mois",
      "30 exports/mois", "1 membre d'équipe", "100 000 crédits IA/mois",
      "Local SEO basique", "Export CSV", "Support email 48h", "White-label",
    ],
    locked: [
      "IA Insights", "API Access",
      "Analytics concurrents", "Multi-workspace",
      "SSO SAML", "Onboarding dédié", "Facturation client",
    ],
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceEur: 79,
    badge: "Recommandé",
    tagline: "Pour les agences et équipes growth",
    limits: {
      audits: 300,
      monitors: 50,
      reports: 300,
      exports: 300,
      teamMembers: 5,
      workspaces: 5,
      retention: 90,
    },
    aiCredits: 500_000,
    aiTokens: 150_000,
    features: [
      "300 audits/mois", "50 monitors", "300 rapports PDF/mois",
      "300 exports/mois", "5 membres d'équipe", "500 000 crédits IA/mois",
      "IA Insights Pro", "Local SEO avancé", "White-label rapports",
      "API Access", "Support prioritaire 4h", "Analytics concurrents",
    ],
    locked: [
      "Multi-workspace", "SSO SAML",
      "Onboarding dédié", "SLA garanti 99.9%",
    ],
  },
  ultra: {
    id: "ultra",
    name: "Ultra",
    priceEur: 149,
    badge: "Ultra",
    tagline: "Pour les grandes agences et entreprises",
    limits: {
      audits: 1_000,
      monitors: 300,
      reports: 1_000,
      exports: 1_000,
      teamMembers: 10,
      workspaces: 10,
      retention: 365,
    },
    aiCredits: 10_000_000,
    aiTokens: 750_000,
    features: [
      "1 000 audits/mois", "300 monitors", "1 000 rapports PDF/mois",
      "1 000 exports/mois", "10 membres d'équipe", "10 000 000 crédits IA/mois",
      "Multi-workspace", "IA Stratégiste complet", "White-label portail",
      "SSO SAML", "API illimitée", "Custom domain",
      "SLA 99.9% garanti", "Support dédié < 1h", "Rétention 365 jours",
      "Onboarding dédié", "Agency Lab complet", "Facturation client",
    ],
    locked: [],
  },
};

/* ── Derived exports — NEVER hardcode these values elsewhere ── */
export const PLAN_LIMITS: Record<string, PlanLimits> = Object.fromEntries(
  Object.entries(PLAN_DEFINITIONS).map(([k, v]) => [k, v.limits])
);

/**
 * Profondeur d'historique effectivement due : celle du plan, relevee par les add-ons de retention
 * (retention90d => 90 j, retention365d => 365 j). Source unique pour /api/me, /api/addons et les
 * routes d'historique (avant : plafond fixe a 90 j pour tous, le pack 90 j n'avait aucun effet).
 */
export function effectiveRetentionDays(
  plan: string,
  addons: Record<string, boolean | number> | null | undefined,
): number {
  const base = PLAN_LIMITS[String(plan ?? "").toLowerCase()]?.retention ?? PLAN_LIMITS["standard"]?.retention ?? 30;
  const a = addons ?? {};
  if (a["retention365d"]) return Math.max(base, 365);
  if (a["retention90d"]) return Math.max(base, 90);
  return base;
}

export const PLAN_AI_CREDITS: Record<string, number> = Object.fromEntries(
  Object.entries(PLAN_DEFINITIONS).map(([k, v]) => [k, v.aiCredits])
);

export const PLAN_AI_TOKENS: Record<string, number> = Object.fromEntries(
  Object.entries(PLAN_DEFINITIONS).map(([k, v]) => [k, v.aiTokens])
);

/** Premiere variable d'environnement non vide parmi `names` ("" si aucune). */
function firstEnv(names: readonly string[]): string {
  for (const n of names) { const v = process.env[n]; if (v) return v; }
  return "";
}

// ── Plan price IDs (live Stripe — confirmed 23/06/2026) ───────────────────────
// Abonnement Standard 29€/mois | Abonnement Pro 79€/mois | Abonnement Ultra 149€/mois
export const PLAN_PRICE_IDS: Record<string, string> = {
  standard: process.env["STRIPE_PRICE_ID_STANDARD"] ?? "price_1StVzQ9eqtbj6iPBNOLjgwHm",
  pro:      process.env["STRIPE_PRICE_ID_PRO"]      ?? "price_1StW0A9eqtbj6iPB8GcUCuwQ",
  ultra:    process.env["STRIPE_PRICE_ID_ULTRA"]    ?? "price_1StW109eqtbj6iPBgiD1uRtP",
};

// ── Test-mode plan price IDs (Stripe CLI / test dashboard) ───────────────────
// Set these env vars when running webhook tests in Stripe test mode so that
// getPlanForPriceId() can resolve the plan even when metadata.plan is absent.
// In production all FlowPoint checkouts set metadata.plan so this is a safety net only.
/** Variables TEST des prix de plan (mapping final : une variable par plan). */
export const PLAN_TEST_PRICE_ENV_VARS: Record<string, readonly string[]> = {
  standard: ["STRIPE_TEST_PRICE_ID_STANDARD"],
  pro:      ["STRIPE_TEST_PRICE_ID_PRO"],
  ultra:    ["STRIPE_TEST_PRICE_ID_ULTRA"],
};
export const PLAN_PRICE_IDS_TEST: Record<string, string> = Object.fromEntries(
  Object.entries(PLAN_TEST_PRICE_ENV_VARS)
    .map(([plan, names]) => [plan, firstEnv(names)] as const)
    .filter(([, v]) => v !== "")
);

// ── Add-on price IDs — test-mode overrides (Stripe CLI / test dashboard) ─────
// Set STRIPE_TEST_PRICE_ID_ADDON_<KEY> to override any addon price in test mode.
// These are resolved at call-time in getAddonPriceId() below.
/**
 * Variables TEST par add-on (mapping final, une ligne par add-on facture). En mode TEST (cle
 * sk_test_), le prix vient UNIQUEMENT de ces variables : jamais de repli sur un id LIVE. Variable
 * absente -> ADDON_TEST_PRICE_NOT_CONFIGURED, sans appel Stripe. Les add-ons « garde prix »
 * (PRICE_GATED_ADDONS) declarent leurs variables TEST dans leur propre section.
 */
export const ADDON_TEST_PRICE_ENV_VARS: Record<string, readonly string[]> = {
  monitorsPack10:        ["STRIPE_TEST_PRICE_ID_ADDON_MONITORS10", "STRIPE_TEST_PRICE_ID_10MONITORS"],
  monitorsPack50:        ["STRIPE_TEST_PRICE_ID_ADDON_MONITORS50", "STRIPE_TEST_PRICE_ID_50MONITORS"],
  advancedSeoLab:        ["STRIPE_TEST_PRICE_ID_ADDON_SEOLA"],
  keywordDomination:     ["STRIPE_TEST_PRICE_ID_ADDON_KDE"],
  backlinkIntelligence:  ["STRIPE_TEST_PRICE_ID_ADDON_BACKLINK"],
  behavioralAI:          ["STRIPE_TEST_PRICE_ID_ADDON_BEHAVAI"],
  aiCro:                 ["STRIPE_TEST_PRICE_ID_ADDON_AI_CRO"],
  revenueLeak:           ["STRIPE_TEST_PRICE_ID_ADDON_REVENUE_LEAK"],
  aiForecasting:         ["STRIPE_TEST_PRICE_ID_ADDON_FORECAST"],
  marketIntelligence:    ["STRIPE_TEST_PRICE_ID_ADDON_MARKET_INTELLIGENCE"],
  enterprisePermissions: ["STRIPE_TEST_PRICE_ID_ADDON_ENT"],
  advancedWebhooks:      ["STRIPE_TEST_PRICE_ID_ADDON_WEBHOOKS"],
  retention365d:         ["STRIPE_TEST_PRICE_ID_ADDON_RET365"],
  whiteLabel:            ["STRIPE_TEST_PRICE_ID_ADDON_WL"],
  customDomain:          ["STRIPE_TEST_PRICE_ID_ADDON_CD"],
  extraSeats:            ["STRIPE_TEST_PRICE_ID_ADDON_SEATS"],
  gbpSlots10:            ["STRIPE_TEST_PRICE_ID_ADDON_GBP10"],
  aiGbpPosting:          ["STRIPE_TEST_PRICE_ID_ADDON_AI_GBP_POSTING"],
  crmIntegration:        ["STRIPE_TEST_PRICE_ID_ADDON_CRM_INTEGRATION"],
  auditsPack200:         ["STRIPE_TEST_PRICE_ID_ADDON_AUDITS200"],
  auditsPack1000:        ["STRIPE_TEST_PRICE_ID_ADDON_AUDITS1000"],
  pdfPack200:            ["STRIPE_TEST_PRICE_ID_ADDON_PDF200"],
  exportsPack1000:       ["STRIPE_TEST_PRICE_ID_ADDON_EXPORTS1000"],
  localDominationMaps:   ["STRIPE_TEST_PRICE_ID_ADDON_LOCAL_DOMINATION_MAPS"],
  zapierIntegration:     ["STRIPE_TEST_PRICE_ID_ADDON_ZAPIER"],
  aiCreditsPack50k:      ["STRIPE_TEST_PRICE_AI_50K"],
  aiCreditsPack200k:     ["STRIPE_TEST_PRICE_AI_200K"],
  aiCreditsPack500k:     ["STRIPE_TEST_PRICE_AI_500K"],
  // Prix LIVE existants sans variable TEST jusqu'ici (retention90d est achetable Standard+ : son
  // mode TEST retombait sur l'id LIVE). Les add-ons COMING_SOON sont listes pour leur mise en vente.
  retention90d:          ["STRIPE_TEST_PRICE_ID_ADDON_RET90"],
  globalMonitoring:      ["STRIPE_TEST_PRICE_ID_ADDON_GLOBAL_MONITORING"],
  slaMonitoring:         ["STRIPE_TEST_PRICE_ID_ADDON_SLA_MONITORING"],
  aiContentStrategist:   ["STRIPE_TEST_PRICE_ID_ADDON_AI_CONTENT_STRATEGIST"],
  reviewIntelligence:    ["STRIPE_TEST_PRICE_ID_ADDON_REVIEW_INTELLIGENCE"],
  abTestingAI:           ["STRIPE_TEST_PRICE_ID_ADDON_AB_TESTING_AI"],
  agencyPacks:           ["STRIPE_TEST_PRICE_ID_ADDON_AGENCY_PACKS"],
  aiExecutiveReport:     ["STRIPE_TEST_PRICE_ID_ADDON_AI_EXECUTIVE_REPORT"],
  aiWorkflows:           ["STRIPE_TEST_PRICE_ID_ADDON_AI_WORKFLOWS"],
  ssoEnterprise:         ["STRIPE_TEST_PRICE_ID_ADDON_SSO_ENTERPRISE"],
  // prioritySupport / aiWorkspaceLaunch : RETIRES de l'offre, aucune variable TEST.
};
export const ADDON_PRICE_IDS_TEST: Record<string, string> = Object.fromEntries(
  Object.entries(ADDON_TEST_PRICE_ENV_VARS)
    .map(([key, names]) => [key, firstEnv(names)] as const)
    .filter(([, v]) => v !== "")
);

// ── Separation stricte TEST / LIVE des identifiants de prix ───────────────────
// Mode TEST (cle sk_test_) : uniquement PLAN_PRICE_IDS_TEST / ADDON_PRICE_IDS_TEST, JAMAIS un id LIVE.
// Mode LIVE : uniquement PLAN_PRICE_IDS / ADDON_PRICE_IDS, JAMAIS un id TEST.
// Id TEST manquant -> PriceNotConfiguredError (503, code explicite) AVANT tout appel Stripe.
export type StripePriceMode = "test" | "live";

export const ADDON_TEST_PRICE_NOT_CONFIGURED = "ADDON_TEST_PRICE_NOT_CONFIGURED";
export const PLAN_TEST_PRICE_NOT_CONFIGURED = "PLAN_TEST_PRICE_NOT_CONFIGURED";
export const ADDON_LIVE_PRICE_NOT_CONFIGURED = "ADDON_LIVE_PRICE_NOT_CONFIGURED";
export const PLAN_LIVE_PRICE_NOT_CONFIGURED = "PLAN_LIVE_PRICE_NOT_CONFIGURED";

export class PriceNotConfiguredError extends Error {
  readonly status = 503;
  constructor(
    readonly code: string,
    readonly priceKey: string,
    readonly mode: StripePriceMode,
    readonly envVars: readonly string[],
  ) {
    super(code);
    this.name = "PriceNotConfiguredError";
  }
}

/** Mode d'une cle Stripe : « test » si sk_test_, sinon « live ». */
export function priceModeFromStripeKey(stripeKey: string | null | undefined): StripePriceMode {
  return stripeKey && stripeKey.startsWith("sk_test_") ? "test" : "live";
}

/** Mode courant de l'environnement (STRIPE_TEST_MODE=true + cle sk_test_), quand aucune cle n'est fournie. */
export function currentPriceMode(): StripePriceMode {
  return isStripeTestModeActive() ? "test" : "live";
}

const modeOf = (stripeKey?: string | null): StripePriceMode =>
  stripeKey === undefined || stripeKey === null ? currentPriceMode() : priceModeFromStripeKey(stripeKey);

/** Variables TEST d'un add-on (mapping final), y compris les add-ons « garde prix ». */
export function getAddonTestPriceEnvVars(key: string): readonly string[] {
  return ADDON_TEST_PRICE_ENV_VARS[key] ?? PRICE_GATED_ADDONS[key]?.testPriceEnvVars ?? [];
}

/**
 * Prix Stripe d'un add-on pour le mode de `stripeKey` (mode courant si omise).
 * TEST -> ADDON_PRICE_IDS_TEST seul ; LIVE -> ADDON_PRICE_IDS seul. Jamais de repli croise.
 */
export function getAddonPriceId(key: string, stripeKey?: string | null): string | undefined {
  if (modeOf(stripeKey) === "test") return ADDON_PRICE_IDS_TEST[key] || undefined;
  return ADDON_PRICE_IDS[key] || undefined;
}

/** Prix Stripe d'un plan pour le mode de `stripeKey` (mode courant si omise), sans repli croise. */
export function getPlanPriceId(plan: string, stripeKey?: string | null): string | undefined {
  const k = plan.toLowerCase();
  if (modeOf(stripeKey) === "test") return PLAN_PRICE_IDS_TEST[k] || undefined;
  return PLAN_PRICE_IDS[k] || undefined;
}

/** Comme getAddonPriceId mais leve PriceNotConfiguredError (503) quand le prix du mode est absent. */
export function requireAddonPriceId(key: string, stripeKey?: string | null): string {
  const mode = modeOf(stripeKey);
  const id = getAddonPriceId(key, stripeKey);
  if (id) return id;
  throw new PriceNotConfiguredError(
    mode === "test" ? ADDON_TEST_PRICE_NOT_CONFIGURED : ADDON_LIVE_PRICE_NOT_CONFIGURED,
    key, mode,
    mode === "test" ? getAddonTestPriceEnvVars(key) : [],
  );
}

/** Comme getPlanPriceId mais leve PriceNotConfiguredError (503) quand le prix du mode est absent. */
export function requirePlanPriceId(plan: string, stripeKey?: string | null): string {
  const mode = modeOf(stripeKey);
  const id = getPlanPriceId(plan, stripeKey);
  if (id) return id;
  throw new PriceNotConfiguredError(
    mode === "test" ? PLAN_TEST_PRICE_NOT_CONFIGURED : PLAN_LIVE_PRICE_NOT_CONFIGURED,
    plan.toLowerCase(), mode,
    mode === "test" ? (PLAN_TEST_PRICE_ENV_VARS[plan.toLowerCase()] ?? []) : [],
  );
}

/** Vrai pour une erreur « prix du mode non configure » (a repondre en 503, sans appel Stripe). */
export function isPriceNotConfiguredError(err: unknown): err is PriceNotConfiguredError {
  return err instanceof PriceNotConfiguredError;
}

// ── Add-on price IDs (live Stripe — confirmed 23/06/2026) ────────────────────
export const ADDON_PRICE_IDS: Record<string, string> = {
  // ── Monitoring ──────────────────────────────────────────────────────────────
  monitorsPack10:       process.env["STRIPE_PRICE_ID_10MONITORS"]               ?? "price_1TYolz9eqtbj6iPBpcIOUuhn",
  monitorsPack50:       process.env["STRIPE_PRICE_ID_50MONITORS"]               ?? "price_1TYonA9eqtbj6iPB4t0y0qzn",
  globalMonitoring:     process.env["STRIPE_PRICE_ID_GLOBAL_MONITORING"]        ?? "price_1TYoo69eqtbj6iPBPJR4JfSY",
  // La variable de production s'appelle STRIPE_PRICE_ID_SLA_MONITORING ; l'ancien nom _ADVANCED reste lu.
  slaMonitoring:        process.env["STRIPE_PRICE_ID_SLA_MONITORING"] ?? process.env["STRIPE_PRICE_ID_SLA_MONITORING_ADVANCED"] ?? "price_1TYop19eqtbj6iPBK45u2xVZ",

  // ── SEO ────────────────────────────────────────────────────────────────────
  advancedSeoLab:       process.env["STRIPE_PRICE_ID_ADVANCED_SEO_LAB"]         ?? "price_1TYopx9eqtbj6iPBkW2CZHf0",
  keywordDomination:    process.env["STRIPE_PRICE_ID_KEYBORD_DOMINATION_ENGINE"] ?? "price_1TYor69eqtbj6iPBWqq0GAK0",
  backlinkIntelligence: process.env["STRIPE_PRICE_ID_BACKLINK_INTELLIGENCE"]    ?? "price_1TYos19eqtbj6iPBTDIY2ROG",
  aiContentStrategist:  process.env["STRIPE_PRICE_ID_AI_CONTENT_STRATEGIST"]    ?? "price_1TYotM9eqtbj6iPBPxxtdisN",

  // ── Local SEO ─────────────────────────────────────────────────────────────
  gbpSlots10:           process.env["STRIPE_PRICE_ID_10GBPLOCATIONS"]           ?? "price_1TYouI9eqtbj6iPBAykG6DyI",
  aiGbpPosting:         process.env["STRIPE_PRICE_ID_AI_GBP_POSTING"]           ?? "price_1TYovC9eqtbj6iPBw0C7qgjS",
  reviewIntelligence:   process.env["STRIPE_PRICE_ID_REVIEW_INTELLIGENCE"]      ?? "price_1TYow19eqtbj6iPB1HLzhN1U",
  localDominationMaps:  process.env["STRIPE_PRICE_ID_LOCAL_DOMINATION_MAPS"]    ?? "price_1TYowh9eqtbj6iPBqI7YxqYu",

  // ── Conversion / AI ────────────────────────────────────────────────────────
  aiCro:                process.env["STRIPE_PRICE_ID_AI_CRO_STRATEGIST"]        ?? "price_1TYpDs9eqtbj6iPBGyjqL3mu",
  behavioralAI:         process.env["STRIPE_PRICE_ID_BEHAVORIAL_AI"]            ?? "price_1TYpEc9eqtbj6iPBxC4zlNeN",
  revenueLeak:          process.env["STRIPE_PRICE_ID_REVENUE_LEAK_AI"]          ?? "price_1TYpFR9eqtbj6iPBvVtyBkWo",
  abTestingAI:          process.env["STRIPE_PRICE_ID_AB_TESTING_AI"]            ?? "price_1TYpVd9eqtbj6iPB1kbXUas2",

  // ── Reporting ─────────────────────────────────────────────────────────────
  whiteLabel:           process.env["STRIPE_PRICE_ID_WHITE_LABEL_EXPORTS"]      ?? "price_1TYpGu9eqtbj6iPBI38CmZ5H",
  agencyPacks:          process.env["STRIPE_PRICE_ID_AGENCY_REPORTING_PACKS"]   ?? "price_1TYpHj9eqtbj6iPBq3PXuoin",
  aiExecutiveReport:    process.env["STRIPE_PRICE_ID_AI_EXECUTIVE_REPORTING"]   ?? "price_1TYpIN9eqtbj6iPBSwY4sKax",
  aiForecasting:        process.env["STRIPE_PRICE_ID_AI_FORECASTING_ENGINE"]    ?? "price_1TYpJ39eqtbj6iPBTvx8Rrxi",

  // ── Intelligence ──────────────────────────────────────────────────────────
  marketIntelligence:   process.env["STRIPE_PRICE_ID_AI_MARKET_INTELLIGENCE"]   ?? "price_1TYpJl9eqtbj6iPBHhR5XF3L",
  aiWorkflows:          process.env["STRIPE_PRICE_ID_AI_AUTOMATION_WORKFLOWS"]  ?? "price_1TYpKP9eqtbj6iPBUZRTBNhx",

  // ── Team ──────────────────────────────────────────────────────────────────
  extraSeats:            process.env["STRIPE_PRICE_ID_5SEATS"]                  ?? "price_1TYpLB9eqtbj6iPBQ9R46jSC",
  enterprisePermissions: process.env["STRIPE_PRICE_ID_ENTERPRISE_PERMISSIONS"]  ?? "price_1TYpLn9eqtbj6iPBKKZEcSSU",

  // ── Data retention ────────────────────────────────────────────────────────
  retention90d:         process.env["STRIPE_PRICE_ID_RETENTION90D"]             ?? "price_1T6AFo9eqtbj6iPBz8eEQaWu",
  retention365d:        process.env["STRIPE_PRICE_ID_RETENTION365D"]            ?? "price_1T6AIu9eqtbj6iPBKFWQBxXz",

  // ── Integrations ──────────────────────────────────────────────────────────
  advancedWebhooks:     process.env["STRIPE_PRICE_ID_ADVANCED_WEBHOOKS"]        ?? "price_1TYpOa9eqtbj6iPBxgGvaQwc",
  zapierIntegration:    process.env["STRIPE_PRICE_ID_ZAPIER_MAKE_INTEGRATION"]  ?? "price_1TYpPJ9eqtbj6iPBXgpbTxwr",
  crmIntegration:       process.env["STRIPE_PRICE_ID_CRM_INTEGRATIONS"]         ?? "price_1TYpQ79eqtbj6iPBxlJOYVMN",

  // ── Enterprise ─────────────────────────────────────────────────────────────
  customDomain:         process.env["STRIPE_PRICE_ID_CUSTOM_DOMAIN"]            ?? "price_1T6AZ39eqtbj6iPB93TgRJvI",
  ssoEnterprise:        process.env["STRIPE_PRICE_ID_SSO_ENTERPRISE"]           ?? "price_1TYpSc9eqtbj6iPBm2SuIBkS",

  // ── Support ────────────────────────────────────────────────────────────────
  prioritySupport:      process.env["STRIPE_PRICE_ID_PRIORITY_SUPPORT"]         ?? "price_1T6AXP9eqtbj6iPBVSbenAbR",

  // ── Legacy packs ───────────────────────────────────────────────────────────
  auditsPack200:        process.env["STRIPE_PRICE_ID_AUDITS_PACK200"]  ?? process.env["auditsPack200"]  ?? "price_1T6AMF9eqtbj6iPB03qrHCdP",
  auditsPack1000:       process.env["STRIPE_PRICE_ID_AUDITS_PACK1000"] ?? process.env["auditsPack1000"] ?? "price_1T6AOu9eqtbj6iPBxmABnPUs",
  pdfPack200:           process.env["STRIPE_PRICE_ID_PDF_PACK200"]              ?? "price_1T6ARC9eqtbj6iPBHu7KoqLn",
  exportsPack1000:      process.env["STRIPE_PRICE_ID_EXPORTS_PACK1000"]         ?? "price_1T6ATb9eqtbj6iPBTc6dCm5q",

  // ── AI Credit packs (one-time) ─────────────────────────────────────────────
  aiCreditsPack50k:     process.env["STRIPE_PRICE_AI_50K"]  ?? process.env["STRIPE_PRICE_ID_AI_CREDITS_50K"]  ?? "price_1TknW49eqtbj6iPB2zvBynz9",
  aiCreditsPack200k:    process.env["STRIPE_PRICE_AI_200K"] ?? process.env["STRIPE_PRICE_ID_AI_CREDITS_200K"] ?? "price_1TknXo9eqtbj6iPBsYW4F6Tu",
  aiCreditsPack500k:    process.env["STRIPE_PRICE_AI_500K"] ?? process.env["STRIPE_PRICE_ID_AI_CREDITS_500K"] ?? "price_1TknZP9eqtbj6iPBFLPnUbQ0",
};

export interface AddonDefinition {
  name: string;
  category: string;
  description: string;
  priceEur: number;
  oneTime: boolean;
  quantity: boolean;
}

/**
 * Public lifecycle/entitlement state used by every add-on catalogue surface.
 * The first three values describe an organisation's entitlement; the final
 * three describe the product lifecycle when there is no entitlement.
 */
export type AddonStatus = "included" | "active" | "beta" | "coming_soon" | "available";
export type AddonAvailability = "beta" | "coming_soon" | "available";

/**
 * Canonical public add-on catalogue.
 * Stripe price IDs above control collection; this metadata controls every
 * customer-facing label and amount. Frontends must obtain it from the API.
 */
export const ADDON_DEFINITIONS: Record<string, AddonDefinition> = {
  monitorsPack10:       { name: "+10 Monitors",             category: "Monitoring",   description: "+10 monitors actifs", priceEur: 9, oneTime: false, quantity: true },
  monitorsPack50:       { name: "+50 Monitors",             category: "Monitoring",   description: "+50 monitors actifs", priceEur: 19, oneTime: false, quantity: true },
  globalMonitoring:     { name: "Global Monitoring",        category: "Monitoring",   description: "Monitoring géographique multi-régions", priceEur: 49, oneTime: false, quantity: false },
  slaMonitoring:        { name: "SLA Monitoring Avancé",    category: "Monitoring",   description: "Suivi SLA et rapports de disponibilité", priceEur: 19, oneTime: false, quantity: false },
  advancedSeoLab:       { name: "Advanced SEO Lab",         category: "SEO",          description: "Audit SEO avancé et recommandations IA", priceEur: 29, oneTime: false, quantity: false },
  keywordDomination:    { name: "Keyword Domination Engine",category: "SEO",          description: "Suivi et stratégie mots-clés avancée", priceEur: 39, oneTime: false, quantity: false },
  backlinkIntelligence: { name: "Backlink Intelligence",    category: "SEO",          description: "Analyse de backlinks", priceEur: 24, oneTime: false, quantity: false },
  aiContentStrategist:  { name: "AI Content Strategist",    category: "SEO",          description: "Stratégie de contenu assistée par IA", priceEur: 34, oneTime: false, quantity: false },
  gbpSlots10:           { name: "+10 Emplacements GBP",     category: "Local SEO",    description: "+10 fiches Google Business Profile", priceEur: 19, oneTime: false, quantity: true },
  aiGbpPosting:         { name: "AI GBP Posting",           category: "Local SEO",    description: "Publication GBP assistée par IA", priceEur: 29, oneTime: false, quantity: false },
  reviewIntelligence:   { name: "Review Intelligence",      category: "Local SEO",    description: "Analyse des avis et réponses IA", priceEur: 19, oneTime: false, quantity: false },
  localDominationMaps:  { name: "Local Domination Maps",    category: "Local SEO",    description: "Cartographie de visibilité locale", priceEur: 24, oneTime: false, quantity: false },
  aiCro:                { name: "AI CRO Strategist",        category: "Conversion",   description: "Recommandations CRO et A/B tests IA", priceEur: 34, oneTime: false, quantity: false },
  behavioralAI:         { name: "Behavioral AI",            category: "Conversion",   description: "Analyse comportementale et insights IA", priceEur: 34, oneTime: false, quantity: false },
  revenueLeak:          { name: "Revenue Leak AI",          category: "Conversion",   description: "Détection des pertes de revenus", priceEur: 29, oneTime: false, quantity: false },
  abTestingAI:          { name: "AB Testing IA",            category: "Conversion",   description: "Expérimentation A/B assistée par IA", priceEur: 24, oneTime: false, quantity: false },
  whiteLabel:           { name: "White-Label Exports",      category: "Reporting",    description: "Exports PDF à votre marque", priceEur: 17, oneTime: false, quantity: false },
  agencyPacks:          { name: "Agency Reporting Packs",   category: "Reporting",    description: "Templates de rapports multi-clients", priceEur: 49, oneTime: false, quantity: false },
  aiExecutiveReport:    { name: "AI Executive Reporting",   category: "Reporting",    description: "Résumés exécutifs IA", priceEur: 24, oneTime: false, quantity: false },
  aiForecasting:        { name: "AI Forecasting Engine",    category: "IA",           description: "Prévisions SEO, trafic et conversion", priceEur: 39, oneTime: false, quantity: false },
  marketIntelligence:   { name: "AI Market Intelligence",   category: "IA",           description: "Veille concurrentielle IA", priceEur: 49, oneTime: false, quantity: false },
  aiWorkflows:          { name: "AI Automation Workflows",  category: "IA",           description: "Workflows IA multi-étapes", priceEur: 34, oneTime: false, quantity: false },
  extraSeats:           { name: "+5 Sièges",                category: "Équipe",       description: "+5 membres supplémentaires", priceEur: 35, oneTime: false, quantity: true },
  enterprisePermissions:{ name: "Enterprise Permissions",   category: "Équipe",       description: "Permissions avancées", priceEur: 19, oneTime: false, quantity: false },
  retention90d:         { name: "Rétention 90 jours",       category: "Storage",      description: "90 jours de données historiques", priceEur: 9, oneTime: false, quantity: false },
  retention365d:        { name: "Rétention 365 jours",      category: "Storage",      description: "365 jours de données historiques", priceEur: 19, oneTime: false, quantity: false },
  advancedWebhooks:     { name: "Webhooks Avancés",          category: "API",          description: "Webhooks configurables", priceEur: 14, oneTime: false, quantity: false },
  zapierIntegration:    { name: "Zapier / Make",             category: "API",          description: "Intégration Zapier et Make", priceEur: 19, oneTime: false, quantity: false },
  crmIntegration:       { name: "Intégration CRM",           category: "API",          description: "Synchronisation CRM", priceEur: 29, oneTime: false, quantity: false },
  customDomain:         { name: "Custom Domain",             category: "Enterprise",   description: "Domaine personnalisé pour le portail", priceEur: 9, oneTime: false, quantity: false },
  ssoEnterprise:        { name: "SSO Enterprise",            category: "Enterprise",   description: "SSO SAML 2.0 (Okta, Microsoft Entra ID, OneLogin…)", priceEur: 49, oneTime: false, quantity: false },
  aiWorkspaceLaunch:    { name: "AI Workspace Launch",       category: "Enterprise",   description: "Configuration d'espace de travail par IA", priceEur: 49, oneTime: false, quantity: false },
  prioritySupport:      { name: "Support Prioritaire",       category: "Support",      description: "Canal prioritaire", priceEur: 29, oneTime: false, quantity: false },
  auditsPack200:        { name: "Pack audits +200",          category: "SEO",          description: "+200 audits mensuels", priceEur: 12, oneTime: false, quantity: true },
  auditsPack1000:       { name: "Pack audits +1 000",        category: "SEO",          description: "+1 000 audits mensuels", priceEur: 39, oneTime: false, quantity: true },
  pdfPack200:           { name: "Pack PDF +200",             category: "Reporting",    description: "+200 exports PDF", priceEur: 12, oneTime: false, quantity: true },
  exportsPack1000:      { name: "Pack exports +1 000",       category: "Reporting",    description: "+1 000 exports", priceEur: 14, oneTime: false, quantity: true },
  aiCreditsPack50k:     { name: "+50 000 crédits IA",        category: "IA",           description: "Pack de crédits IA", priceEur: 4, oneTime: true, quantity: true },
  aiCreditsPack200k:    { name: "+200 000 crédits IA",       category: "IA",           description: "Pack de crédits IA", priceEur: 9, oneTime: true, quantity: true },
  aiCreditsPack500k:    { name: "+500 000 crédits IA",       category: "IA",           description: "Pack de crédits IA", priceEur: 19, oneTime: true, quantity: true },
};

export const FLAG_ADDONS = new Set([
  "globalMonitoring","slaMonitoring",
  "advancedSeoLab","keywordDomination","backlinkIntelligence","aiContentStrategist",
  "aiGbpPosting","reviewIntelligence","localDominationMaps",
  "aiCro","behavioralAI","revenueLeak","abTestingAI",
  "whiteLabel","agencyPacks","aiExecutiveReport","aiForecasting",
  "marketIntelligence","aiWorkflows",
  "enterprisePermissions",
  "retention90d","retention365d",
  "advancedWebhooks","zapierIntegration","crmIntegration",
  "customDomain","ssoEnterprise",
  // NOTE: "aiWorkspaceLaunch" removed (owner arbitration 24/11/2026) — no entitlement flag
  // NOTE: "prioritySupport" removed — feature not implemented, no commercial exposure
]);

/**
 * Legacy keys retained only for historical Stripe/DB reconciliation.
 * "aiWorkspaceLaunch" : retire definitivement de l'offre commerciale (arbitrage du
 * proprietaire, 24/11/2026). La definition reste pour que la cle soit reconnue comme
 * retiree (activation -> 410, devis -> ADDON_REMOVED) ; aucun prix, aucun plan, aucune
 * carte, aucune inclusion. Ne PAS la remettre dans COMING_SOON_ADDONS ni dans un plan.
 */
export const REMOVED_ADDONS = new Set<string>(["prioritySupport", "aiWorkspaceLaunch"]);

/**
 * Clés REMPLACÉES par le catalogue commercial cible (32 cartes / 8 sections) : plus aucune carte,
 * aucune ligne de pricing, aucune publication dans /api/plans/catalog. Contrairement à
 * REMOVED_ADDONS, la clé garde sa définition, son statut « bientôt » (COMING_SOON_ADDONS : jamais
 * achetable, devis -> ADDON_COMING_SOON, activation -> 503) et SURTOUT ses droits acquis : une
 * ligne org_addons existante continue d'être lue (GET /api/addons, quotas, requireAddon).
 * gbpSlots10 -> Local Presence Optimizer / GBP Performance & Leads ; reviewIntelligence et
 * abTestingAI / aiWorkflows -> nouvelles cartes du catalogue cible.
 */
export const RETIRED_ADDONS = new Set<string>(["gbpSlots10", "reviewIntelligence", "abTestingAI", "aiWorkflows"]);

/**
 * Fonctionnalités EXCLUSIVEMENT incluses dans un forfait : jamais une carte commerciale d'add-on
 * (Billing, pricing.html, catalogue de cartes). Leurs clés, gardes serveur (requireAddon), droits
 * par forfait (PLAN_INCLUDED_ADDONS) et l'API (includedByPlan) restent intacts ; elles restent
 * visibles dans le comparatif des forfaits. Publiées par l'API avec showAsCard=false / inclusionOnly=true.
 */
export const INCLUSION_ONLY_ADDONS = new Set<string>([
  "advancedSeoLab", "backlinkIntelligence", "whiteLabel", "enterprisePermissions", "advancedWebhooks",
]);

/**
 * Quatre packs de quotas existants regroupés sous UNE carte « Additional Usage Packs »
 * (Capacity & Storage). Mêmes clés, mêmes prix, mêmes produits Stripe, mêmes droits
 * (QTY_ADDON_GRANTS) : seule l'interface change (un bouton ouvre la liste des 4 packs).
 */
export const USAGE_PACK_ADDONS: readonly string[] = ["auditsPack200", "auditsPack1000", "pdfPack200", "exportsPack1000"];
export const USAGE_PACKS_CARD_ID = "additionalUsagePacks";
export const USAGE_PACKS_CARD_NAME = "Additional Usage Packs";

/**
 * Catalogue commercial cible : 8 sections, 32 cartes principales (ordre = ordre d'affichage).
 * Les identifiants sont des clés d'add-on, sauf USAGE_PACKS_CARD_ID (carte regroupée).
 * Les crédits IA (aiCreditsPack*) restent dans leur interface d'achat séparée, hors cartes.
 * Les add-ons « garde prix » (PRICE_GATED_ADDONS) figurent ici mais ne sont publiés/achetables
 * que si leur variable de prix existe.
 */
export const COMMERCIAL_SECTIONS: ReadonlyArray<{ id: string; name: string; cards: readonly string[] }> = [
  { id: "monitoring", name: "Monitoring", cards: ["monitorsPack10", "monitorsPack50", "globalMonitoring", "slaMonitoring"] },
  { id: "seo", name: "SEO", cards: ["keywordDomination", "aiContentStrategist", "seoContentDecayRadar", "seoChangeImpact", "technicalSeoFixVerification", "organicCampaignTracker"] },
  { id: "local-seo", name: "Local SEO", cards: ["localDominationMaps", "gbpPerformanceLeads", "localLandingOpportunities", "localPresenceOptimizer", "aiGbpPosting"] },
  { id: "conversion", name: "Conversion", cards: ["aiCro", "conversionOpportunityEngine", "behavioralAI", "revenueLeak"] },
  { id: "reporting", name: "Reporting", cards: ["agencyPacks", "aiExecutiveReport", "agencyPortfolioPriorities"] },
  { id: "ai-intelligence", name: "AI Intelligence", cards: ["aiForecasting", "marketIntelligence"] },
  { id: "capacity-storage", name: "Capacity & Storage", cards: ["extraSeats", "retention90d", "retention365d", USAGE_PACKS_CARD_ID] },
  { id: "integrations-enterprise", name: "Integrations & Enterprise", cards: ["zapierIntegration", "crmIntegration", "customDomain", "ssoEnterprise"] },
];

/** Section commerciale d'une clé d'add-on portée par une carte (null : aucune carte, ex. inclus seulement). */
export function getAddonCardSection(addonKey: string): string | null {
  for (const section of COMMERCIAL_SECTIONS) {
    if (section.cards.includes(addonKey)) return section.name;
  }
  if (USAGE_PACK_ADDONS.includes(addonKey)) return "Capacity & Storage";
  return null;
}

/** Vrai quand l'add-on est une carte principale du catalogue (jamais inclus seulement, pack regroupé ou retiré). */
export function isAddonShownAsCard(addonKey: string): boolean {
  if (INCLUSION_ONLY_ADDONS.has(addonKey) || RETIRED_ADDONS.has(addonKey) || REMOVED_ADDONS.has(addonKey)) return false;
  return COMMERCIAL_SECTIONS.some(section => section.cards.includes(addonKey));
}

/**
 * COMING_SOON_ADDONS — add-ons visible in the UI (roadmap) but NOT yet
 * available for purchase.  Activation is blocked at every layer:
 *   1. API  — POST /api/addons/:key/activate returns 503
 *   2. Checkout — public-billing.ts must reject these keys
 *   3. Frontend — UI renders disabled "Bientôt disponible" badge/button
 *
 * When an add-on ships, remove it from this set and add a Stripe price.
 */
export const COMING_SOON_ADDONS = new Set<string>([
  // ── Retrait temporaire de la vente (audit du 21/11/2026, aucune organisation concernee) ──
  // gbpSlots10: la capacite « +10 emplacements GBP » n'est appliquee nulle part (vendue sans effet).
  "gbpSlots10",
  // reviewIntelligence: Pro/Ultra ont deja la fonction par leur plan ; l'achat ne debloque rien de plus.
  "reviewIntelligence",
  // localDominationMaps / zapierIntegration : remis en vente (Pro/Ultra, via _PRO_EXCLUSIVE) apres certification.
  // ── globalMonitoring / slaMonitoring : mis en vente (bêta 2.0, 20/12/2026) ──
  // Retires d'ici : routes gardees (requireAddon), creation des moniteurs Better Stack reservee aux
  // organisations titulaires d'un des deux add-ons, regions reservees a globalMonitoring, panneaux et
  // 503 explicite sans jeton. Voir routes/betterstack.ts et services/betterstack-addons-db.test.ts.
  // aiContentStrategist / abTestingAI: no routes exist.
  // backlinkIntelligence: moved to BETA_ADDONS — route /seo/backlinks exists with
  // requireAddon gate. DFS integration partial (backlinks endpoint live, citation
  // health fallback). Included in Pro & Ultra plans.
  "abTestingAI",
  "aiWorkflows",

  // ── Routes exist but not commercially released ─────────────────────────────
  // crmIntegration : REMIS EN VENTE (HubSpot : OAuth, contacts en lecture seule, webhooks signes ;
  // les autres CRM restent annonces « bientot » dans l'interface et repondent 501).
  // Prerequis d'exploitation avant fusion : HUBSPOT_CLIENT_ID / HUBSPOT_CLIENT_SECRET /
  // CRM_TOKEN_ENCRYPTION_KEY / FRONTEND_URL sur Render (sinon /crm/providers => configured:false et
  // connexion 503 explicite). Voir docs/CRM-INTEGRATIONS.md.

  // ssoEnterprise : SAML 2.0 SP implemente (services/saml-sso.ts) -> BETA_ADDONS, vendu Pro/Ultra.

  // aiGbpPosting : publication via l'API Google Business Profile, dont le quota est a 0 (acces non approuve ;
  // FlowPoint n'a pas de fiche d'etablissement). Vente fermee tant que l'API n'est pas operationnelle.
  // Definition, lignes org_addons, droits et abonnements existants CONSERVES ; routes /gbp-posts protegees par requireAddon.
  "aiGbpPosting",

  // customDomain: route exists but feature is not commercially available yet for
  // Standard/Pro. Included in Ultra but still "coming soon" functionally.
  // getAddonStatus returns "included" first for Ultra users so this is safe.
  "customDomain",
]);

/**
 * crmIntegration n'est vendable que si HubSpot est REELLEMENT configure : application OAuth (client id +
 * secret) et cle de chiffrement des jetons (32 octets en hexadecimal). Sinon l'achat serait possible alors que
 * la connexion repondrait 503 « non configure » : l'add-on reste « bientot disponible » jusqu'a la pose des
 * variables Render, puis devient vendable au demarrage suivant (aucun changement de code).
 */
export function isHubspotConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(
    env["HUBSPOT_CLIENT_ID"]?.trim() &&
    env["HUBSPOT_CLIENT_SECRET"]?.trim() &&
    /^[0-9a-fA-F]{64}$/.test(env["CRM_TOKEN_ENCRYPTION_KEY"] ?? ""),
  );
}
if (!isHubspotConfigured()) COMING_SOON_ADDONS.add("crmIntegration");

/**
 * Audit fonctionnel (2026-08-24) — critère BETA :
 * "route réelle, activable, mais partielle ou dépendante d'une intégration externe."
 *
 *   behavioralAI      → behavioral.ts:377 gate réelle. Mais dépend du snippet JS
 *                        installé côté client (intégration externe). Sans snippet,
 *                        les insights sont vides. → BETA
 *
 *   aiForecasting     → forecast.ts:11 gate réelle. Memory documente "fabricated
 *                        past curves" pour les pages forecast. Couverture données
 *                        limitée. → BETA
 *
 *   marketIntelligence → market-intelligence.ts:12 gate réelle. Task PROPOSÉE
 *                        "Remplacer données concurrentes hardcodées par vraies DFS"
 *                        non terminée. Données partiellement mockées. → BETA
 *
 *   revenueLeak       → revenue-leak.ts:15 gate réelle. Dépend de behavioral data
 *                        (snippet onsite requis). Sans snippet = détection vide. → BETA
 *
 *   aiCro             → cro.ts:17 gate réelle. Dépend de behavioral data (snippet).
 *                        Recommandations génériques sans données visiteurs. → BETA
 *
 *   reviewIntelligence → review-intelligence.ts:23 gate réelle. Analyse DFS/GBP
 *                        reviews — intégration DFS partielle. → BETA
 *
 *   aiGbpPosting      → gbp-posts.ts:86 gate réelle sur génération IA. Dépend
 *                        d'une connexion OAuth GBP active (intégration externe). → BETA
 *
 *   zapierIntegration → integrations.ts:131/158 gate réelle. Dépend OAuth
 *                        Zapier/Make (connexion externe non bundlée). Vendu Pro/Ultra,
 *                        volontairement hors BETA_ADDONS.
 */
export const BETA_ADDONS = new Set<string>([
  // Beta describes feature maturity, NOT commercial mode.
  // A beta add-on CAN be included in a plan (e.g. Ultra) — it then shows as
  // "🧪 Beta — Inclus dans votre plan" and cannot be re-purchased.
  // BETA_ADDONS ∩ PLAN_INCLUDED_ADDONS is a valid non-empty set by design.
  //
  // Dépendance snippet onsite
  "behavioralAI",
  "revenueLeak",
  "aiCro",
  // Couverture données partielle / DFS non complète
  "aiForecasting",
  "marketIntelligence",
  // Route /seo/backlinks réelle + requireAddon gate. DFS backlink integration
  // partielle (endpoint live, couverture données limitée). Inclus Pro & Ultra.
  "backlinkIntelligence",
  // SAML 2.0 SP-initiated complet, prouve contre un IdP local (signatures reelles, anti-rejeu, domaine DNS).
  // Pas encore valide contre un IdP de production (Okta / Entra ID) -> bêta.
  "ssoEnterprise",
]);

/** Product lifecycle independent of an organisation's current entitlements. */
export function getAddonAvailability(addonKey: string): AddonAvailability {
  // COMING_SOON is authoritative even if a key is accidentally classified
  // elsewhere while catalogue metadata is being updated.
  if (COMING_SOON_ADDONS.has(addonKey)) return "coming_soon";
  if (BETA_ADDONS.has(addonKey)) return "beta";
  return "available";
}

/**
 * Resolve the single display state for an add-on in an organisation catalogue.
 * Roadmap state has highest precedence, followed by bundled and paid
 * entitlements; beta is only shown when neither entitlement applies.
 */
export function getAddonStatus(
  addonKey: string,
  options: { included?: boolean; active?: boolean | number } = {},
): AddonStatus {
  const availability = getAddonAvailability(addonKey);
  if (availability === "coming_soon") return "coming_soon";
  if (options.included) return "included";
  if (options.active === true || (typeof options.active === "number" && options.active > 0)) return "active";
  return availability;
}

export const QTY_ADDONS = new Set([
  "monitorsPack10","monitorsPack50","gbpSlots10","extraSeats",
  "auditsPack200","auditsPack1000","pdfPack200","exportsPack1000",
  "aiCreditsPack50k","aiCreditsPack200k","aiCreditsPack500k",
]);

/**
 * QTY_ADDON_GRANTS — canonical per-pack quota grants for recurring quantity
 * add-ons.  SINGLE SOURCE OF TRUTH: every entitlement surface (getQuotaLimits,
 * checkQuota, getUsageSummary, /billing/usage-details) MUST derive pack
 * expansion from this map — never hardcode per-addon branches locally.
 *
 * `resource` names match PlanLimits keys.  One-time AI credit packs are NOT
 * here: they are consumed via ai_credit_purchases, not a recurring limit.
 * gbpSlots10 expands GBP location slots (tracked outside PlanLimits — consumers
 * that don't track GBP simply ignore the key).
 */
export const QTY_ADDON_GRANTS: Record<string, { resource: "monitors" | "audits" | "reports" | "exports" | "teamMembers" | "gbpLocations"; perPack: number }> = {
  monitorsPack10:  { resource: "monitors",     perPack: 10 },
  monitorsPack50:  { resource: "monitors",     perPack: 50 },
  auditsPack200:   { resource: "audits",       perPack: 200 },
  auditsPack1000:  { resource: "audits",       perPack: 1000 },
  pdfPack200:      { resource: "reports",      perPack: 200 },
  exportsPack1000: { resource: "exports",      perPack: 1000 },
  extraSeats:      { resource: "teamMembers",  perPack: 5 },
  gbpSlots10:      { resource: "gbpLocations", perPack: 10 },
};

/**
 * computeQtyAddonExtras — expands an addons map (key → boolean|packCount) into
 * per-resource extra capacity using QTY_ADDON_GRANTS.  `true` counts as 1 pack;
 * numeric values count as pack counts; falsy/0 grants nothing.
 */
export function computeQtyAddonExtras(addons: Record<string, boolean | number>): Record<string, number> {
  const extras: Record<string, number> = {};
  for (const [key, grant] of Object.entries(QTY_ADDON_GRANTS)) {
    const raw = addons[key];
    const packs = raw === true ? 1 : Math.max(0, Math.floor(Number(raw) || 0));
    if (packs > 0) extras[grant.resource] = (extras[grant.resource] ?? 0) + packs * grant.perPack;
  }
  return extras;
}

/**
 * PLAN_INCLUDED_ADDONS — single source of truth for which add-ons are bundled
 * into each plan at no extra charge.  All consumers (billing.ts, public-billing.ts,
 * addon-stripe-sync.ts) MUST import from here; never duplicate this map locally.
 *
 * Invariants:
 *   • ultra ⊇ pro ⊇ standard (cumulative sets)
 *   • No key here unless it also has a price ID in ADDON_PRICE_IDS
 *   • One-time credit packs must never appear here
 *
 * Standard plan: white-label is included (unlocked for Standard and above).
 * Pro plan: white-label is a listed feature; customDomain is NOT (ultra only).
 * Ultra plan: adds customDomain + retention365d + advanced AI add-ons.
 */
export const PLAN_INCLUDED_ADDONS: Record<string, ReadonlySet<string>> = {
  standard: new Set<string>(["whiteLabel"]),
  pro: new Set<string>([
    "whiteLabel",
    "advancedWebhooks",
    "retention90d",
    "advancedSeoLab",
    // BETA + included: status=beta, commercial mode=included. Renders as "🧪 Bêta — Inclus".
    "backlinkIntelligence",
    // Granular RBAC (custom roles, workspace permissions, SSO compat). Live price ID.
    // Included-only (non vendable, comme advancedWebhooks) ; garde serveur requireAddon sur les routes de roles personnalises (routes/permissions.ts).
    "enterprisePermissions",
  ]),
  ultra: new Set<string>([
    "whiteLabel",
    "customDomain",
    "advancedWebhooks",
    "advancedSeoLab",
    // BETA + included: status=beta, commercial mode=included. Renders as "🧪 Bêta — Inclus".
    "backlinkIntelligence",
    // behavioralAI: BETA + included in Ultra → shows as "🧪 Beta — Inclus dans votre plan"
    "behavioralAI",
    // aiForecasting: BETA + included in Ultra → same "🧪 Beta — Inclus" rendering
    "aiForecasting",
    "enterprisePermissions",
    // Matrice officielle (billing-addon-included-matrix) : Ultra hérite des six inclusions
    // Pro (dont retention90d) + quatre propres (customDomain, behavioralAI, aiForecasting,
    // retention365d) = 10. keywordDomination n'est PAS inclus : achat séparé Pro/Ultra.
    "retention90d",
    "retention365d",
  ]),
};

/**
 * Droits historiques préservés (grandfathering).
 *
 * Avant l'alignement sur la matrice officielle, Ultra incluait keywordDomination.
 * Les organisations créées AVANT GRANDFATHER_CUTOFF_ISO conservent ce droit (jamais
 * retiré à un abonné existant) ; les organisations créées après suivent la matrice.
 * Source unique : tout consommateur d'inclusion par organisation passe par
 * getIncludedAddonsForOrg().
 */
export const GRANDFATHER_CUTOFF_ISO = "2026-11-25T00:00:00.000Z";
export const GRANDFATHERED_INCLUDED_ADDONS: Record<string, ReadonlySet<string>> = {
  ultra: new Set<string>(["keywordDomination"]),
};

/** Vrai quand l'organisation (date de création) existait avant la bascule de matrice. */
export function isGrandfatheredOrg(orgCreatedAt: Date | string | null | undefined): boolean {
  if (!orgCreatedAt) return false;
  const t = orgCreatedAt instanceof Date ? orgCreatedAt.getTime() : Date.parse(String(orgCreatedAt));
  return Number.isFinite(t) && t < Date.parse(GRANDFATHER_CUTOFF_ISO);
}

/**
 * Add-ons inclus pour une organisation : inclusions du plan + droits historiques
 * préservés pour les organisations antérieures à la bascule. Sans date de création
 * (inconnue), seule la matrice courante s'applique.
 */
export function getIncludedAddonsForOrg(
  plan: string,
  orgCreatedAt?: Date | string | null,
): ReadonlySet<string> {
  const planKey = plan.toLowerCase();
  const base = PLAN_INCLUDED_ADDONS[planKey] ?? new Set<string>();
  const legacy = GRANDFATHERED_INCLUDED_ADDONS[planKey];
  if (!legacy || !isGrandfatheredOrg(orgCreatedAt)) return base;
  return new Set<string>([...base, ...legacy]);
}

/**
 * PLAN_ALLOWED_ADDONS — which add-ons can be PURCHASED (paid) per plan tier.
 * Distinct from PLAN_INCLUDED_ADDONS (bundled for free).
 * An add-on absent from this set for the user's plan is BLOCKED at:
 *   1. API level   — POST /api/addons/:key/activate returns 403
 *   2. Checkout    — public-billing.ts strips incompatible add-on keys
 *   3. Frontend    — UI should grey-out/hide (enforced by /api/addons response)
 *
 * Hierarchy: standard ⊂ pro ⊂ ultra.
 */
const _STANDARD_PURCHASABLE = new Set<string>([
  // Capacity packs — available on all plans
  "monitorsPack10", "monitorsPack50",
  "extraSeats",
  "auditsPack200", "auditsPack1000",
  "pdfPack200", "exportsPack1000",
  "aiCreditsPack50k", "aiCreditsPack200k", "aiCreditsPack500k",
  "retention90d",
  // crmIntegration : achetable sur tous les plans (plafond de connexions 1 / 3 / 10, CORE_QUOTAS.crmIntegrations).
  "crmIntegration",
  // NOTE: "prioritySupport" removed — feature not implemented
]);

/**
 * Matrice de rétention (catalogue cible validé par le propriétaire) :
 *   • retention90d  : achat STANDARD seulement ; inclus Pro et Ultra (PLAN_INCLUDED_ADDONS).
 *   • retention365d : achat STANDARD et PRO ; inclus Ultra.
 * Un plan qui INCLUT déjà la rétention ne peut pas l'acheter : aucun achat inutile.
 * L'éligibilité n'est contrôlée qu'à l'activation et au devis (non rétroactive) : les lignes
 * org_addons existantes et les droits inclus par forfait continuent de fonctionner.
 */
const _RETENTION_STANDARD_ONLY = new Set<string>(["retention90d"]);
const _RETENTION_STANDARD_PRO = new Set<string>(["retention365d"]);
const _CAPACITY_ALL_PLANS = new Set<string>(
  [..._STANDARD_PURCHASABLE].filter(k => !_RETENTION_STANDARD_ONLY.has(k)),
);

const _PRO_EXCLUSIVE = new Set<string>([
  // NOTE: COMING_SOON_ADDONS must never appear here — they are not purchasable.
  // Removed: aiContentStrategist, abTestingAI,
  //          crmIntegration, aiExecutiveReport, aiWorkflows, localDominationMaps,
  //          zapierIntegration (all COMING_SOON)
  "keywordDomination",
  // Reporting (24 € / 49 €) : livres en bêta 2.0, achetables Pro/Ultra (+ plan agency), comme la
  // matrice des add-ons IA/agence ; jamais Standard (quota de rapports et crédits IA).
  "agencyPacks", "aiExecutiveReport",
  // aiContentStrategist : routes /api/content-strategist gardees par requireAddon (Pro/Ultra/Agency).
  "aiContentStrategist",
  // localDominationMaps / zapierIntegration : remis en vente (Pro/Ultra), hors COMING_SOON.
  "localDominationMaps",
  "zapierIntegration",
  "aiCro", "behavioralAI", "revenueLeak",
  "aiForecasting", "marketIntelligence",
  // ssoEnterprise : SAML 2.0 (bêta), achat Pro/Ultra.
  "ssoEnterprise",
  // enterprisePermissions / advancedWebhooks : inclus Pro/Ultra (PLAN_INCLUDED_ADDONS), non vendables.
]);

/**
 * Monitoring Better Stack : achetables sur tous les forfaits payants. Le cout Better Stack est borne par le
 * plafond de moniteurs du forfait (packs +10 / +50 compris) ; Global Monitoring ajoute le choix des regions.
 */
const _MONITORING_ADDONS = new Set<string>(["globalMonitoring", "slaMonitoring"]);

// NOTE: agencyPacks, ssoEnterprise sont COMING_SOON — non achetables. aiWorkspaceLaunch est REMOVED.
// retention365d n'est plus « Ultra exclusif » : inclus Ultra, achetable Standard et Pro (cf. ci-dessus).

export const PLAN_ALLOWED_ADDONS: Record<string, ReadonlySet<string>> = {
  standard: new Set<string>([..._CAPACITY_ALL_PLANS, ..._MONITORING_ADDONS, ..._RETENTION_STANDARD_ONLY, ..._RETENTION_STANDARD_PRO]),
  pro:      new Set<string>([..._CAPACITY_ALL_PLANS, ..._MONITORING_ADDONS, ..._PRO_EXCLUSIVE, ..._RETENTION_STANDARD_PRO]),
  ultra:    new Set<string>([..._CAPACITY_ALL_PLANS, ..._MONITORING_ADDONS, ..._PRO_EXCLUSIVE]),
  agency:   new Set<string>([..._CAPACITY_ALL_PLANS, ..._MONITORING_ADDONS, ..._PRO_EXCLUSIVE]),
};

/** Returns true when a plan is allowed to purchase the given add-on key. */
export function isPlanAllowedAddon(plan: string, addonKey: string): boolean {
  const planNorm = plan.toLowerCase();
  const allowed = PLAN_ALLOWED_ADDONS[planNorm];
  if (!allowed) {
    // Unknown/free plan: only capacity packs
    return _STANDARD_PURCHASABLE.has(addonKey);
  }
  return allowed.has(addonKey);
}

/** Mode d'une recherche inverse : cle sk_test_/sk_live_, ou « test »/« live » explicite ; null = les deux tables. */
function reverseLookupMode(stripeKeyOrMode?: string | null): StripePriceMode | null {
  if (!stripeKeyOrMode) return null;
  if (stripeKeyOrMode === "test" || stripeKeyOrMode === "live") return stripeKeyOrMode;
  return priceModeFromStripeKey(stripeKeyOrMode);
}

/**
 * Recherche inverse prix -> plan. Avec `stripeKey` (ou « test »/« live »), seule la table du mode de la cle est consultee
 * (un id TEST n'est jamais reconnu en LIVE, ni l'inverse) ; sans cle, les deux tables (historique).
 */
export function getPlanForPriceId(priceId: string, stripeKey?: string | null): string | null {
  if (!priceId) return null;
  const mode = reverseLookupMode(stripeKey);
  if (mode !== "test") {
    for (const [plan, id] of Object.entries(PLAN_PRICE_IDS)) {
      if (id && id === priceId) return plan;
    }
  }
  if (mode !== "live") {
    for (const [plan, id] of Object.entries(PLAN_PRICE_IDS_TEST)) {
      if (id && id === priceId) return plan;
    }
  }
  return null;
}

/** Recherche inverse prix -> add-on, meme regle de mode que getPlanForPriceId. */
export function getAddonForPriceId(priceId: string, stripeKey?: string | null): string | null {
  if (!priceId) return null;
  const mode = reverseLookupMode(stripeKey);
  if (mode !== "test") {
    for (const [addon, id] of Object.entries(ADDON_PRICE_IDS)) {
      if (id && id === priceId) return addon;
    }
  }
  // Mode TEST : addon-stripe-sync facture avec ADDON_PRICE_IDS_TEST (cf. getAddonPriceId).
  // Sans cette recherche, la reconciliation du webhook (customer.subscription.updated) ne
  // reconnait aucun item TEST et desactive TOUS les add-ons payants des qu'un 2e item est ajoute.
  if (mode !== "live") {
    for (const [addon, id] of Object.entries(ADDON_PRICE_IDS_TEST)) {
      if (id && id === priceId) return addon;
    }
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Add-ons « garde prix » (lots 1 et 2 de portage depuis Test-Replit)
//
// Un add-on déclaré ici est INVISIBLE ET NON ACHETABLE tant qu'aucun prix
// Stripe n'est configuré pour lui :
//   • LIVE  : variable `priceEnvVar` (convention STRIPE_PRICE_ID_<NOM>) non vide.
//             Aucun identifiant de prix n'est codé en dur ni utilisé par défaut.
//   • TEST  : uniquement si STRIPE_TEST_MODE=true avec une clé sk_test_, ET
//             une variable STRIPE_TEST_PRICE_ID_ADDON_* non vide.
// Tant que la garde est fermée, la clé n'est ajoutée à AUCUNE structure
// (ADDON_DEFINITIONS, FLAG_ADDONS, PLAN_ALLOWED_ADDONS, ADDON_PRICE_IDS) :
// /api/plans/catalog, /api/addons, /api/billing/plans, le checkout et
// l'activation se comportent exactement comme avant le portage.
// Une section par add-on, sans interaction entre elles (revert isolé possible).
// ═══════════════════════════════════════════════════════════════════════════
export interface PriceGatedAddon {
  definition: AddonDefinition;
  /** Variable LIVE (nom seul) : STRIPE_PRICE_ID_<NOM>. Pas de valeur par défaut. */
  priceEnvVar: string;
  /** Variables TEST, la première renseignée l'emporte. */
  testPriceEnvVars: readonly string[];
  /** Plans payants où l'add-on est achetable (défaut : standard, pro, ultra, agency). */
  plans?: readonly string[];
}

export const PRICE_GATED_ADDONS: Record<string, PriceGatedAddon> = {};

// [lot1:organicCampaignTracker]
PRICE_GATED_ADDONS["organicCampaignTracker"] = {
  definition: { name: "Organic Campaign Tracker", category: "SEO", description: "Suivez les objectifs de clics et de position à partir des données GSC mesurées.", priceEur: 12, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_ORGANIC_CAMPAIGN_TRACKER",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_ORGANIC_CAMPAIGN_TRACKER"],
};

// [lot1:technicalSeoFixVerification]
PRICE_GATED_ADDONS["technicalSeoFixVerification"] = {
  definition: { name: "Technical SEO Fix Verification", category: "SEO", description: "Comparez le nombre de problèmes signalés entre deux audits de la même URL.", priceEur: 19, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_TECHNICAL_SEO_FIX_VERIFICATION",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_TECHNICAL_SEO_FIX_VERIFICATION"],
};

// [lot1:seoChangeImpact]
PRICE_GATED_ADDONS["seoChangeImpact"] = {
  definition: { name: "SEO Change Impact", category: "SEO", description: "Comparez les variations réellement mesurées entre audits SEO terminés.", priceEur: 15, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_SEO_CHANGE_IMPACT",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_SEO_CHANGE_IMPACT"],
};

// [lot1:conversionOpportunityEngine]
PRICE_GATED_ADDONS["conversionOpportunityEngine"] = {
  definition: { name: "Conversion Opportunity Engine", category: "Conversion", description: "Repérez les pages à optimiser à partir des sessions et conversions GA4 mesurées.", priceEur: 12, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_CONVERSION_OPPORTUNITY_ENGINE",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_CONVERSION_OPPORTUNITY"],
};

// [lot2:agencyPortfolioPriorities]
PRICE_GATED_ADDONS["agencyPortfolioPriorities"] = {
  definition: { name: "Agency Portfolio Priorities", category: "Reporting", description: "Priorisez les sites clients selon les audits SEO et les clics organiques réellement mesurés.", priceEur: 19, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_AGENCY_PORTFOLIO_PRIORITIES",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_AGENCY_PORTFOLIO_PRIORITIES"],
};

// [lot2:localLandingOpportunities]
PRICE_GATED_ADDONS["localLandingOpportunities"] = {
  definition: { name: "Local Landing Opportunities", category: "Local SEO", description: "Repérez les recherches locales réelles qui justifient une page de service ou de zone.", priceEur: 15, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_LOCAL_LANDING_OPPORTUNITIES",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_LOCAL_LANDING"],
};

// [lot2:localPresenceOptimizer]
PRICE_GATED_ADDONS["localPresenceOptimizer"] = {
  definition: { name: "Local Presence Optimizer", category: "Local SEO", description: "Priorisation des informations manquantes sur vos fiches GBP", priceEur: 9, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_LOCAL_PRESENCE_OPTIMIZER",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_LOCAL_PRESENCE"],
  // Test-Replit : _PRO_EXCLUSIVE (pas d'achat sur Standard).
  plans: ["pro", "ultra", "agency"],
};

// [lot2:gbpPerformanceLeads]
PRICE_GATED_ADDONS["gbpPerformanceLeads"] = {
  definition: { name: "GBP Performance & Leads", category: "Local SEO", description: "Performances GBP réelles, objectifs configurables et alertes de baisse des actions locales.", priceEur: 15, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_GBP_PERFORMANCE_LEADS",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_GBP_PERFORMANCE"],
};

// [portage:seoContentDecayRadar] cle distincte de aiContentStrategist (« AI Content Strategist », 34 EUR, disponible Pro/Ultra/Agency).
PRICE_GATED_ADDONS["seoContentDecayRadar"] = {
  definition: { name: "SEO Content Decay Radar", category: "SEO", description: "Repère les baisses de clics, de position et les CTR faibles par rapport aux pages GSC comparables.", priceEur: 12, oneTime: false, quantity: false },
  priceEnvVar: "STRIPE_PRICE_ID_SEO_CONTENT_DECAY_RADAR",
  testPriceEnvVars: ["STRIPE_TEST_PRICE_ID_ADDON_SEO_CONTENT_DECAY_RADAR"],
};

function isStripeTestModeActive(): boolean {
  if (process.env["STRIPE_TEST_MODE"] !== "true") return false;
  const key = process.env["STRIPE_TEST_KEY"] || process.env["STRIPE_TEST_SECRET_KEY"] || "";
  return key.startsWith("sk_test_");
}

/**
 * Ouvre la garde des add-ons dont un prix est configuré. Exécutée une fois au
 * chargement du module (comme le reste de la configuration par environnement).
 * Retourne les clés ouvertes (utile aux tests).
 */
export function applyPriceGatedAddons(
  env: Record<string, string | undefined> = process.env,
  testMode: boolean = isStripeTestModeActive(),
): string[] {
  const opened: string[] = [];
  for (const [key, gated] of Object.entries(PRICE_GATED_ADDONS)) {
    const live = (env[gated.priceEnvVar] ?? "").trim();
    const test = testMode
      ? gated.testPriceEnvVars.map(name => (env[name] ?? "").trim()).find(v => v !== "") ?? ""
      : "";
    if (!live && !test) continue;
    if (live) ADDON_PRICE_IDS[key] = live;
    if (test) ADDON_PRICE_IDS_TEST[key] = test;
    ADDON_DEFINITIONS[key] = gated.definition;
    FLAG_ADDONS.add(key);
    for (const planId of gated.plans ?? ["standard", "pro", "ultra", "agency"]) {
      (PLAN_ALLOWED_ADDONS[planId] as Set<string>).add(key);
    }
    opened.push(key);
  }
  return opened;
}

applyPriceGatedAddons();

/** Clés déclarées « garde prix » (ouvertes ou non) : sert à taire les avertissements des vues dérivées. */
export function isPriceGatedAddonKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(PRICE_GATED_ADDONS, key);
}
