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
 *                        ancree sur PAST_DUE_RULE_ACTIVATED_AT (a FIXER avant enforce, sinon demarrage du processus).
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
  parsePastDueGraceDays, DEFAULT_PAST_DUE_GRACE_DAYS, DEFAULT_CANCELED_UNKNOWN_END_GRACE_DAYS, type AccessConfig,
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

export function getPaidAccessMode(env: NodeJS.ProcessEnv = process.env): PaidAccessMode {
  const raw = env["PAID_ACCESS_MODE"];
  const { mode, valid } = parsePaidAccessMode(raw);
  if (!valid && lastInvalidModeLogged !== (raw ?? null)) {
    lastInvalidModeLogged = raw ?? null;
    logger.warn({ value: raw, fallback: DEFAULT_PAID_ACCESS_MODE },
      "[AccessConfig] PAID_ACCESS_MODE invalide (off|report|enforce attendu) — mode report utilise");
  }
  return mode;
}

export function getPaidAccessCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["PAID_ACCESS_CACHE_TTL_MS"];
  if (raw === undefined || String(raw).trim() === "") return 5000;
  const t = String(raw).trim();
  if (!/^\d+$/.test(t)) return 5000;
  const n = Number(t);
  return n > 60000 ? 5000 : n;
}
