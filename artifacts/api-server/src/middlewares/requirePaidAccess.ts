/**
 * requirePaidAccess — controle serveur de l'acces aux fonctionnalites payantes.
 *
 * PORTAGE de Test-Replit (6d059a03 « lecture seule apres annulation et grace past_due », b43147ce, f773b079),
 * avec UN AJOUT DE SECURITE DE DEPLOIEMENT propre a Flowpoint : le mode PAID_ACCESS_MODE.
 *
 *   off      aucun controle ni lecture de facturation (retour arriere immediat)
 *   report   (DEFAUT) la decision est calculee et journalisee (PAID_ACCESS_WOULD_BLOCK) mais JAMAIS appliquee :
 *            aucune requete cliente n'est refusee, aucun en-tete ajoute. Sert a mesurer l'impact reel avant enforce.
 *   enforce  la regle est appliquee (402 / 503 ci-dessous)
 *
 * POLITIQUE PRODUIT (mode enforce)
 *  - essai valide / abonnement actif   → acces selon le plan et les quotas (planGate)
 *  - essai expire sans abonnement      → fonctionnalites payantes bloquees (402 SUBSCRIPTION_REQUIRED)
 *  - annule                            → acces complet jusqu'a current_period_end, puis LECTURE SEULE
 *  - past_due                          → acces complet pendant PAST_DUE_GRACE_DAYS (defaut 3) depuis past_due_since,
 *                                        puis LECTURE SEULE ; unpaid / paused : lecture seule immediate
 *  - lecture seule : GET/HEAD/OPTIONS passent (exports de ses propres donnees inclus), toute ecriture est refusee en
 *    402 SUBSCRIPTION_READ_ONLY, SAUF regularisation et compte (READ_ONLY_WRITE_ALLOWED : facturation, reactivation,
 *    authentification, profil, droit d'effacement). AUCUNE donnee n'est supprimee.
 *  - compte, authentification, facturation, webhooks, achats : toujours joignables (EXEMPT_PREFIXES)
 *
 * PAS DE SECOND SYSTEME DE PERMISSIONS : la decision vient de loadBillingContext() → resolveAccessMode()
 * (lib/subscription-state.ts) ; les quotas et droits par plan restent a planGate.
 *
 * MONTE CENTRALEMENT sur /api (app.ts) : allowlist explicite — tout chemin non exempte est protege par defaut.
 * Les requetes SANS contexte d'organisation (webhooks Stripe signes, routes publiques, appel de service) ne sont
 * JAMAIS evaluees : orgId absent ou « default » → allowed.
 *
 * RLS (#636) : loadBillingContext lit `org_addons` SOUS RLS (requestExecutor : executeur lie a req.orgId, organisation de
 * la session verifiee) ; la resolution de la ligne `organizations` (loadOrgData, repli legacy par e-mail) reste privilegiee
 * dans le service, comme pour les webhooks et les cron qui chargent le meme contexte sans session.
 */

import type { Request, Response, NextFunction } from "express";
import { logger } from "../lib/logger.js";
import { loadBillingContext, BillingContextUnavailableError, type BillingContext } from "../services/billing-context.js";
import { getPaidAccessMode } from "../lib/access-config.js";
import { requestExecutor } from "../lib/rls-misc-db.js";
import { getPaidAccessCached, setPaidAccessCached } from "../lib/paid-access-cache.js";

const isProd = () => process.env["NODE_ENV"] === "production" && !process.env["REPLIT_DEV_DOMAIN"];

/**
 * Chemins toujours accessibles (pas de blocage « abonnement requis »), quel que soit l'etat de l'abonnement.
 * Comparaison sur le chemin relatif au montage, exacte ou par prefixe de SEGMENT : "/me" n'ouvre pas "/members".
 */
const EXEMPT_PREFIXES: readonly string[] = [
  // Infrastructure et sonde
  "/health", "/healthz", "/status", "/version", "/diagnostics",
  // Authentification et session
  "/auth", "/sessions", "/sso",
  // Parcours public : devis, paiement, finalisation d'inscription
  "/public", "/plans",
  // Facturation : factures, portail, moyens de paiement, REACTIVATION, suppression de compte (/billing/account)
  "/billing", "/stripe", "/webhooks",
  // Webhooks CRM signes (serveur a serveur) et rappel OAuth
  "/crm/webhook", "/crm/oauth",
  // Achats : add-ons et credits IA doivent rester payables
  "/addons", "/ai-credits",
  // Compte, profil, preferences, parametres, securite du compte
  "/me", "/org", "/organizations", "/settings", "/preferences", "/security",
  // Droits : un client bloque doit pouvoir lire ses propres permissions
  "/permissions", "/roles",
  // Reprise d'inscription et acceptation d'invitation
  "/onboarding", "/team/invitations",
  // Administration interne et fixtures QA (deja protegees par cle)
  "/admin", "/qa",
];

/**
 * En LECTURE SEULE, ces chemins restent ECRIVABLES (regularisation + compte). Tout le reste des ecritures — y compris
 * celles des prefixes exemptes du blocage total (/org, /settings, /addons, /ai-credits, /permissions, /roles) — est refuse.
 */
const READ_ONLY_WRITE_ALLOWED: readonly string[] = [
  "/health", "/healthz", "/status", "/version", "/diagnostics",
  "/auth", "/sessions", "/sso",
  "/public", "/plans",
  "/billing", "/stripe", "/webhooks", "/crm/webhook", "/crm/oauth",
  "/me", "/preferences", "/security",
  "/onboarding", "/team/invitations",
  "/admin", "/qa",
  "/settings/data",
];
/** Sous-chemins de READ_ONLY_WRITE_ALLOWED qui restent des ecritures metier a refuser. */
const READ_ONLY_WRITE_BLOCKED: readonly string[] = ["/me/addons", "/me/settings", "/me/dataforseo"];

/**
 * Routes GET qui ne sont PAS de simples lectures : elles ECRIVENT (jeton, journal d'usage) ou declenchent un calcul /
 * un appel externe PAYANT (IA, DataForSEO, Google Maps, PageSpeed). En lecture seule elles sont traitees comme des
 * ecritures (402 SUBSCRIPTION_READ_ONLY en enforce, « would_read_only » en report) : sinon « lecture seule » laisserait
 * consommer des credits ou des API payantes par simple GET. Segment-prefixe, comme les autres listes.
 * Liste a revoir a chaque nouvelle route GET a effet de bord (test : paid-access-get-side-effects.test.ts).
 */
const READ_ONLY_GET_BLOCKED: readonly string[] = [
  "/overview/insights",       // generation IA + ecriture d'usage
  "/behavioral/snippet",      // cree / remplace le jeton de site (INSERT ... ON CONFLICT DO UPDATE)
  "/seo/maps",                // Google Maps (API payante)
  "/local-seo/citations",     // DataForSEO (API payante)
  "/competitors/suggestions", // DataForSEO + mise a jour
  "/pagespeed",               // appels PageSpeed Insights (quota) : mobile, desktop, history, opportunities
];

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const rawIsSafeMethod = (m: string | undefined) => SAFE_METHODS.has((m ?? "GET").toUpperCase());

/** true quand la requete est un GET a effet de bord ou a cout (voir READ_ONLY_GET_BLOCKED). */
export function isSideEffectGetPath(method: string | undefined, path: string): boolean {
  return rawIsSafeMethod(method) && matchesPrefix(path, READ_ONLY_GET_BLOCKED);
}
export const PAID_ACCESS_READ_ONLY_GET_BLOCKED = READ_ONLY_GET_BLOCKED;

/** Methode « sure » ET chemin qui n'est pas un GET a effet de bord : seule une vraie lecture passe en lecture seule. */
export const isSafeMethod = (m: string | undefined, path?: string) =>
  rawIsSafeMethod(m) && !(path !== undefined && isSideEffectGetPath(m, path));

function matchesPrefix(path: string, list: readonly string[]): boolean {
  for (const prefix of list) {
    if (path === prefix || path.startsWith(prefix + "/")) return true;
  }
  return false;
}

/** true quand une ECRITURE sur ce chemin reste permise en lecture seule. */
export function isReadOnlyWriteAllowedPath(path: string): boolean {
  return matchesPrefix(path, READ_ONLY_WRITE_ALLOWED) && !matchesPrefix(path, READ_ONLY_WRITE_BLOCKED);
}

function isExempt(path: string): boolean {
  return matchesPrefix(path, EXEMPT_PREFIXES);
}

/** Expose les listes pour les tests de non-regression. */
export const PAID_ACCESS_EXEMPT_PREFIXES = EXEMPT_PREFIXES;
export const PAID_ACCESS_READ_ONLY_WRITE_ALLOWED = READ_ONLY_WRITE_ALLOWED;
export { isExempt as isPaidAccessExemptPath };

/** Decision d'acces mise en cache sur la requete (evite un 2e chargement de facturation). */
export type PaidAccessDecision =
  | { status: "allowed"; ctx?: BillingContext }
  | { status: "denied"; ctx: BillingContext }
  | { status: "read_only"; ctx: BillingContext }
  | { status: "unavailable"; err: unknown };

const DECISION_KEY = "__paidAccessDecision";

async function loadContextCached(orgId: string, req: Request): Promise<BillingContext> {
  const hit = getPaidAccessCached<BillingContext>(orgId);
  if (hit) return hit;
  // Les add-ons de l'organisation sont lus SOUS RLS (executeur lie a l'organisation de la session verifiee) ;
  // seule la resolution de la ligne `organizations` (loadOrgData, avec repli legacy par e-mail) reste privilegiee.
  const ctx = await loadBillingContext(orgId, requestExecutor(req as Request & { orgId?: string }));
  setPaidAccessCached(orgId, ctx);
  return ctx;
}

/**
 * Evalue (une seule fois par requete) si l'abonnement de l'organisation ouvre l'acces payant. Partage entre le
 * middleware global et les gardes de planGate. Mode « off » : jamais de lecture, toujours « allowed ».
 */
export async function evaluatePaidAccess(req: Request): Promise<PaidAccessDecision> {
  const bag = req as unknown as Record<string, PaidAccessDecision | undefined>;
  const cached = bag[DECISION_KEY];
  if (cached) return cached;

  const orgId = (req as Request & { orgId?: string }).orgId;
  let decision: PaidAccessDecision;
  if (getPaidAccessMode() === "off" || !orgId || orgId === "default") {
    // Pas de contexte d'organisation : requete non authentifiee ou appel de service. Le garde d'authentification de
    // la route tranche — transformer cela en 402 masquerait un 401 et casserait les appels internes.
    decision = { status: "allowed" };
  } else {
    try {
      const ctx = await loadContextCached(orgId, req);
      decision = ctx.accessMode === "full" ? { status: "allowed", ctx }
        : ctx.accessMode === "read_only" ? { status: "read_only", ctx }
        : { status: "denied", ctx };
    } catch (err) {
      if (err instanceof BillingContextUnavailableError || isProd()) {
        // Etat de facturation illisible : on ne devine pas un droit (enforce : 503 retryable ; report : journalise).
        decision = { status: "unavailable", err };
      } else {
        logger.warn({ err, orgId, path: req.path },
          "[PaidAccess] etat de facturation illisible — passage autorise (hors production)");
        decision = { status: "allowed" };
      }
    }
  }
  bag[DECISION_KEY] = decision;
  return decision;
}

// ── Journal du mode « report » (dedoublonne : une ligne / organisation / type / minute) ───────────────────────
const REPORT_DEDUP_MS = 60_000;
const reportSeen = new Map<string, number>();
const reportCounters = { would_deny: 0, would_read_only: 0, would_unavailable: 0 };

export function getPaidAccessReportCounters(): Readonly<typeof reportCounters> { return { ...reportCounters }; }
export function resetPaidAccessReportState(): void {
  reportSeen.clear(); reportCounters.would_deny = 0; reportCounters.would_read_only = 0; reportCounters.would_unavailable = 0;
}

type WouldBlockKind = "would_deny" | "would_read_only" | "would_unavailable";

function reportWouldBlock(req: Request, kind: WouldBlockKind, ctx?: BillingContext, err?: unknown): void {
  reportCounters[kind]++;
  const orgId = (req as Request & { orgId?: string }).orgId;
  const key = `${orgId}|${kind}|${req.method}`;
  const now = Date.now();
  const last = reportSeen.get(key);
  if (last !== undefined && now - last < REPORT_DEDUP_MS) return;
  if (reportSeen.size > 5000) reportSeen.clear();
  reportSeen.set(key, now);
  // Aucune donnee personnelle : identifiant d'organisation, statut, motif, chemin sans query string.
  logger.warn({
    tag: "PAID_ACCESS_WOULD_BLOCK", kind, orgId, method: req.method, path: req.path,
    status: ctx?.subscriptionStatus, plan: ctx?.plan, reason: ctx?.accessReason, graceEndsAt: ctx?.graceEndsAt,
    currentPeriodEnd: ctx?.currentPeriodEnd, err: err ? String((err as Error)?.message ?? err) : undefined,
  }, `[PaidAccess:report] PAID_ACCESS_WOULD_BLOCK ${kind} — non applique (PAID_ACCESS_MODE=report)`);
}

/**
 * Garde reutilisable (planGate et middleware) : renvoie true quand l'appelant doit poursuivre.
 * report : toujours true (journalise ce qui serait refuse). enforce : repond 402 / 503 et renvoie false.
 */
export async function enforcePaidAccess(req: Request, res: Response): Promise<boolean> {
  const mode = getPaidAccessMode();
  if (mode === "off") return true;
  const decision = await evaluatePaidAccess(req);
  if (decision.status === "allowed") return true;
  const orgId = (req as Request & { orgId?: string }).orgId;

  if (decision.status === "read_only") {
    if (isSafeMethod(req.method, req.path)) { if (mode === "enforce") markReadOnly(res); return true; }
    if (mode === "report") { reportWouldBlock(req, "would_read_only", decision.ctx); return true; }
    refuseReadOnly(req, res, decision.ctx);
    return false;
  }

  if (decision.status === "unavailable") {
    if (mode === "report") { reportWouldBlock(req, "would_unavailable", undefined, decision.err); return true; }
    logger.error({ err: decision.err, orgId, path: req.path },
      "[PaidAccess] etat de facturation illisible — acces refuse (retryable)");
    res.status(503).json({
      ok: false,
      error: "Impossible de verifier votre abonnement. Reessayez dans un instant.",
      code: "BILLING_STATE_UNAVAILABLE",
      retryable: true,
    });
    return false;
  }

  const ctx = decision.ctx;
  if (mode === "report") { reportWouldBlock(req, "would_deny", ctx); return true; }
  logger.info({ orgId, status: ctx.subscriptionStatus, plan: ctx.plan, path: req.path, method: req.method },
    "[PaidAccess] fonctionnalite payante refusee — abonnement inactif");
  res.status(402).json({
    ok: false,
    error: "Cette fonctionnalite necessite un abonnement actif. Reprenez un abonnement pour retrouver vos donnees.",
    code: "SUBSCRIPTION_REQUIRED",
    subscriptionStatus: ctx.subscriptionStatus,
    plan:               ctx.plan,
    trialEndsAt:        ctx.trialEndsAt,
    currentPeriodEnd:   ctx.currentPeriodEnd,
    canStartTrial:      ctx.canStartTrial,
    billingUrl:         "/pricing.html",
    recovery:           { plans: "/api/plans/catalog", subscription: "/api/billing/subscription", reactivate: "/api/billing/reactivate" },
  });
  return false;
}

function markReadOnly(res: Response): void {
  if (typeof res.setHeader === "function") res.setHeader("X-FP-Access-Mode", "read_only");
}

/** 402 SUBSCRIPTION_READ_ONLY : l'organisation est en lecture seule. */
function refuseReadOnly(req: Request, res: Response, ctx: BillingContext): void {
  const orgId = (req as Request & { orgId?: string }).orgId;
  logger.info({ orgId, status: ctx.subscriptionStatus, reason: ctx.accessReason, path: req.path, method: req.method },
    "[PaidAccess] ecriture refusee — organisation en lecture seule");
  markReadOnly(res);
  res.status(402).json({
    ok: false,
    error: "Votre abonnement n'est plus actif : votre espace est en lecture seule. Vos donnees sont conservees ; reprenez un abonnement pour modifier ou generer du contenu.",
    code: "SUBSCRIPTION_READ_ONLY",
    readOnly: true,
    accessMode:         ctx.accessMode,
    accessReason:       ctx.accessReason,
    subscriptionStatus: ctx.subscriptionStatus,
    plan:               ctx.plan,
    currentPeriodEnd:   ctx.currentPeriodEnd,
    graceEndsAt:        ctx.graceEndsAt,
    billingUrl:         "/pricing.html",
    recovery:           { plans: "/api/plans/catalog", subscription: "/api/billing/subscription", reactivate: "/api/billing/reactivate" },
  });
}

export async function requirePaidAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const mode = getPaidAccessMode();
    if (mode === "off") { next(); return; }

    if (isExempt(req.path)) {
      // Prefixe exempte du blocage total. En lecture seule, une ECRITURE n'est pourtant permise que sur les chemins
      // de regularisation / de compte.
      if (isSafeMethod(req.method, req.path) || isReadOnlyWriteAllowedPath(req.path)) { next(); return; }
      const d = await evaluatePaidAccess(req);
      if (d.status === "read_only") {
        if (mode === "report") { reportWouldBlock(req, "would_read_only", d.ctx); next(); return; }
        refuseReadOnly(req, res, d.ctx); return;
      }
      next();
      return;
    }

    const decision = await evaluatePaidAccess(req);
    if (decision.status === "allowed") {
      if (decision.ctx?.inPaidGracePeriod) {
        logger.info({ orgId: (req as Request & { orgId?: string }).orgId, status: decision.ctx.subscriptionStatus,
          currentPeriodEnd: decision.ctx.currentPeriodEnd, path: req.path },
          "[PaidAccess] acces accorde par la periode deja payee / la grace past_due");
      }
      next();
      return;
    }
    // read_only + lecture : enforcePaidAccess renvoie true ; ecriture / blocage / 503 : reponse deja envoyee (enforce).
    if (await enforcePaidAccess(req, res)) next();
  } catch (err) {
    // Le controle d'acces ne doit jamais faire tomber une requete en mode report.
    if (getPaidAccessMode() !== "enforce") {
      logger.error({ err, path: req.path }, "[PaidAccess] erreur interne du controle — requete laissee passer (mode non enforce)");
      next();
      return;
    }
    next(err);
  }
}
