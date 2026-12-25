import { getQuota } from "./config.js";

/**
 * Plafond reel de mots-cles suivis, identique a celui applique par routes/keywords.ts :
 * plafond du plan (CORE_QUOTAS) ; 10 000 avec l'add-on Keyword Domination Engine.
 * /api/me affichait 500 pour tout le monde (valeur de repli inexistante dans PLAN_LIMITS).
 */
export function keywordLimitFor(plan: string, addons: Record<string, boolean | number>): number {
  const base = getQuota(plan, "keywords");
  return addons["keywordDomination"] ? Math.max(base, 10000) : base;
}
