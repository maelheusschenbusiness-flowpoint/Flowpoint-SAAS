/**
 * access-config.ts — configuration de la regle d'acces (annulation / past_due).
 *
 *  PAST_DUE_GRACE_DAYS   entier 0..30, defaut 3. Valeur invalide → 3 + log.
 *  PAST_DUE_RULE_ACTIVATED_AT  (optionnel, ISO) ancre des organisations deja
 *                        past_due SANS past_due_since. Defaut : demarrage du
 *                        processus (le backfill de initDataTables pose de toute
 *                        facon past_due_since = NOW() au premier deploiement).
 *
 *  CANCELED_UNKNOWN_END_GRACE_DAYS  entier 0..60, defaut 14 : grace d'un `canceled` SANS current_period_end,
 *                        ancree sur PAST_DUE_RULE_ACTIVATED_AT. DECISION PRODUIT A CONFIRMER PAR LE PROPRIETAIRE :
 *                        14 jours est une valeur provisoire ; la variable permet de la changer sans deploiement de code.
 *  PAST_DUE_RULE_ACTIVATED_AT  OBLIGATOIRE pour `enforce` (hors tests) : sans date ISO valide, `enforce` est refuse
 *                        (retour a report + erreur journalisee), car l'ancre retomberait sur le demarrage du processus.
 *  PAID_ACCESS_MODE     off | report | enforce. DEFAUT : report.
 *                        off      → aucun controle (retour arriere immediat, aucune requete de facturation en plus)
 *                        report   → la decision est calculee et JOURNALISEE (PAID_ACCESS_WOULD_BLOCK), jamais appliquee
 *                        enforce  → 402 SUBSCRIPTION_REQUIRED / SUBSCRIPTION_READ_ONLY, 503 si l'etat est illisible
 *                        Valeur inconnue → report (jamais enforce par accident) + log.
 *  PAID_ACCESS_CACHE_TTL_MS  entier 0..60000, defaut 5000 : duree de vie du contexte de facturation par organisation
 *                        (invalide a chaque ecriture d'etat d'abonnement). 0 = pas de cache.
 *
 * Lu a chaque appel (pas de cache de valeur) pour que les tests et un
 * redemarrage a chaud voient la valeur courante ; seul le log d'invalidite est
 * dedoublonne.
 */
import { logger } from "./logger.js";
import {
  parsePastDueGraceDays, DEFAULT_PAST_DUE_GRACE_DAYS, DEFAULT_RECONCILE_TOLERANCE_MS, DEFAULT_CANCELED_UNKNOWN_END_GRACE_DAYS, type AccessConfig,
} from "./subscription-state.js";

const PROCESS_START = new Date();
let lastInvalidLogged: string | null = null;

export function getAccessConfig(env: NodeJS.ProcessEnv = process.env): AccessConfig {
  const raw = env["PAST_DUE_GRACE_DAYS"];
  const { days, valid } = parsePastDueGraceDays(raw);
  if (!valid && lastInvalidLogged !== (raw ?? null)) {
    lastInvalidLogged = raw ?? null;
    logger.warn({ value: raw, fallback: DEFAULT_PAST_DUE_GRACE_DAYS },
      "[AccessConfig] PAST_DUE_GRACE_DAYS invalide (entier 0..30 attendu) — valeur par defaut utilisee");
  }
  let anchor = PROCESS_START;
  const rawAnchor = env["PAST_DUE_RULE_ACTIVATED_AT"];
  if (rawAnchor) {
    const d = new Date(rawAnchor);
    if (Number.isNaN(d.getTime())) {
      logger.warn({ value: rawAnchor }, "[AccessConfig] PAST_DUE_RULE_ACTIVATED_AT invalide — demarrage du processus utilise");
    } else anchor = d;
  }
  const rawC = env["CANCELED_UNKNOWN_END_GRACE_DAYS"];
  const c = rawC !== undefined && /^\d+$/.test(String(rawC).trim()) && Number(rawC) <= 60 ? Number(rawC) : DEFAULT_CANCELED_UNKNOWN_END_GRACE_DAYS;
  return { pastDueGraceDays: days, legacyPastDueAnchor: anchor, canceledUnknownEndGraceDays: c };
}

/**
 * SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS : entier 0..720, defaut 72. Retard de webhook toleré apres la fin d'un essai
 * avant que l'etat « essai expire sans preuve de paiement » devienne `incomplete` (a reconcilier). Voir
 * normalizeSubscriptionStatus : un identifiant d'abonnement seul ne prouve jamais un abonnement actif.
 */
export function getReconcileToleranceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS"];
  const t = raw === undefined ? "" : String(raw).trim();
  if (t !== "" && /^\d+$/.test(t) && Number(t) <= 720) return Number(t) * 3_600_000;
  return DEFAULT_RECONCILE_TOLERANCE_MS;
}

export type PaidAccessMode = "off" | "report" | "enforce";
export const DEFAULT_PAID_ACCESS_MODE: PaidAccessMode = "report";
let lastInvalidModeLogged: string | null = null;

/** Parse PAID_ACCESS_MODE ; toute valeur inconnue retombe sur « report » (jamais enforce par accident). */
export function parsePaidAccessMode(raw: string | undefined | null): { mode: PaidAccessMode; valid: boolean } {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { mode: DEFAULT_PAID_ACCESS_MODE, valid: true };
  const t = String(raw).trim().toLowerCase();
  if (t === "off" || t === "report" || t === "enforce") return { mode: t, valid: true };
  return { mode: DEFAULT_PAID_ACCESS_MODE, valid: false };
}

/**
 * ANCRE STABLE obligatoire avant `enforce` : PAST_DUE_RULE_ACTIVATED_AT (ISO) fixe le debut des graces des organisations
 * deja past_due sans `past_due_since` et des `canceled` sans date de fin. Sans elle, l'ancre retombe sur le DEMARRAGE du
 * processus : chaque redemarrage (deploiement, crash) REINITIALISERAIT les graces. `enforce` est donc REFUSE (retour a
 * `report`, erreur journalisee) tant qu'une ancre ISO valide n'est pas definie. Ne s'applique pas sous NODE_ENV=test
 * (les suites fixent leurs propres dates).
 */
export function hasStableAccessAnchor(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["PAST_DUE_RULE_ACTIVATED_AT"];
  if (!raw || !String(raw).trim()) return false;
  return !Number.isNaN(new Date(String(raw)).getTime());
}

let lastAnchorRefusalLogged = false;

export function getPaidAccessMode(env: NodeJS.ProcessEnv = process.env): PaidAccessMode {
  const raw = env["PAID_ACCESS_MODE"];
  const { mode, valid } = parsePaidAccessMode(raw);
  if (!valid && lastInvalidModeLogged !== (raw ?? null)) {
    lastInvalidModeLogged = raw ?? null;
    logger.warn({ value: raw, fallback: DEFAULT_PAID_ACCESS_MODE },
      "[AccessConfig] PAID_ACCESS_MODE invalide (off|report|enforce attendu) — mode report utilise");
  }
  if (mode === "enforce" && env["NODE_ENV"] !== "test" && !hasStableAccessAnchor(env)) {
    if (!lastAnchorRefusalLogged) {
      lastAnchorRefusalLogged = true;
      logger.error({ variable: "PAST_DUE_RULE_ACTIVATED_AT" },
        "[AccessConfig] PAID_ACCESS_MODE=enforce REFUSE : aucune ancre stable (PAST_DUE_RULE_ACTIVATED_AT absente ou invalide) — " +
        "les graces se reinitialiseraient a chaque redemarrage. Mode report conserve ; definir une date ISO fixe puis redemarrer.");
    }
    return DEFAULT_PAID_ACCESS_MODE;
  }
  return mode;
}

/** Tests uniquement : reinitialise le dedoublonnage des journaux. */
export function _resetAccessConfigLogs(): void { lastAnchorRefusalLogged = false; lastInvalidModeLogged = null; lastInvalidLogged = null; }

export function getPaidAccessCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["PAID_ACCESS_CACHE_TTL_MS"];
  if (raw === undefined || String(raw).trim() === "") return 5000;
  const t = String(raw).trim();
  if (!/^\d+$/.test(t)) return 5000;
  const n = Number(t);
  return n > 60000 ? 5000 : n;
}
