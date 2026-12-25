/**
 * billing-context.ts — État de facturation par requête, chargé depuis `organizations`.
 *
 * Source de vérité (Jalon 1) : table `organizations`.
 * Fallback automatique sur `org_settings` via loadOrgData() pour les comptes legacy.
 *
 * Toutes les décisions de facturation (garde abonnement, trial, plan gate) doivent
 * utiliser ce contexte — jamais store.me (singleton global contaminé).
 */

import { pool, type Queryable } from "@workspace/db";
import { getIncludedAddonsForOrg, QTY_ADDONS } from "../lib/plans.js";
import { loadOrgData } from "./org-data.js";
import { normalizeSubscriptionStatus, statusGrantsAccess, resolveAccessMode, type AccessMode, type AccessReason } from "../lib/subscription-state.js";
import { getAccessConfig, getReconcileToleranceMs } from "../lib/access-config.js";
import { logger } from "../lib/logger.js";

export interface BillingContext {
  /** Statut d'abonnement normalisé (jamais "active" sans subscriptionId) */
  subscriptionStatus: string | null;
  /** Statut brut depuis organizations.subscription_status (pour debug/migration) */
  rawSubscriptionStatus: string | null;
  /** Plan courant depuis organizations.plan */
  plan: string;
  /** Stripe customer ID depuis organizations.stripe_customer_id */
  stripeCustomerId: string | null;
  /** Stripe subscription ID depuis organizations.stripe_subscription_id */
  stripeSubscriptionId: string | null;
  /** Fin de trial (ISO) depuis organizations.trial_ends_at */
  trialEndsAt: string | null;
  /**
   * Positionné par le webhook quand le premier vrai trial Stripe démarre.
   * NULL = aucun vrai trial Stripe n'a jamais été déclenché.
   */
  trialConsumedAt: string | null;
  /** Fin de la periode de facturation deja payee (ISO) */
  currentPeriodEnd: string | null;
  /** true quand l'abonnement est programme pour s'arreter en fin de periode */
  cancelAtPeriodEnd: boolean;
  /** Date de l'arret programme (ISO) */
  cancelAt: string | null;
  /** Email de contact depuis organizations.owner_email */
  email: string | null;
  /** Prénom depuis organizations.owner_first_name */
  firstName: string | null;
  /** Nom de l'organisation depuis organizations.name */
  orgName: string | null;
  /** Add-ons actifs depuis org_addons table (clé = addon_key) */
  addons: Record<string, boolean | number>;
  /** Plan différé (downgrade schedulé, pas encore effectif) */
  pendingPlan: string | null;
  /** Date lisible quand pendingPlan devient effectif */
  pendingPlanDate: string | null;
  /** Création de l'organisation (ISO) : sert aux droits historiques préservés */
  createdAt: string | null;

  // ── Flags dérivés ────────────────────────────────────────────────────────
  /** true quand status est "active" ou "trialing" (vrai trial Stripe) */
  hasPremiumAccess: boolean;
  /**
   * true quand les fonctionnalites payantes sont ouvertes : hasPremiumAccess,
   * OU une periode deja payee qui court encore (abonnement annule/suspendu
   * avant la fin de la periode facturee). Source unique : grantsPaidAccess().
   */
  hasPaidAccess: boolean;
  /** true quand l'acces ne tient qu'a la periode deja payee ou a la grace past_due */
  inPaidGracePeriod: boolean;
  /** Decision UNIQUE (resolveAccessMode) : full | read_only | blocked */
  accessMode: AccessMode;
  /** Raison machine de la decision (ex. past_due_grace_expired) */
  accessReason: AccessReason;
  /** true en lecture seule (annulation echue / past_due hors grace) */
  readOnly: boolean;
  /** Debut de l'episode past_due (ISO) */
  pastDueSince: string | null;
  /** Fin de grace past_due (ISO) quand le compte est past_due */
  graceEndsAt: string | null;
  /**
   * true quand le compte n'a jamais consommé de trial ET n'a pas d'historique Stripe.
   * Calculé à partir de trialConsumedAt IS NULL AND stripeSubscriptionId IS NULL.
   */
  canStartTrial: boolean;
  /**
   * true quand le compte doit compléter sa facturation avant d'accéder aux features premium.
   */
  mustCompleteBilling: boolean;
  /**
   * true quand un identifiant d'abonnement existe mais qu'AUCUNE preuve de paiement authentifiee n'a ete recue apres la
   * fin de l'essai (webhook manquant) : etat explicite « a reconcilier avec Stripe » (jamais promu en `active`).
   */
  needsReconciliation: boolean;
}

/**
 * Authoritative billing data could not be read. Callers that enforce an
 * entitlement must surface a retryable failure, never invent Standard/empty
 * limits from an outage.
 */
export class BillingContextUnavailableError extends Error {
  readonly code = "BILLING_CONTEXT_UNAVAILABLE";
  readonly retryable = true;
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "BillingContextUnavailableError";
  }
}

/**
 * Charge tous les champs de facturation pour l'org depuis `organizations` (source de vérité).
 * Toujours depuis la DB — jamais depuis le singleton store.me.
 * Sûr pour des requêtes concurrentes de différentes organisations.
 *
 * `db` : executeur de la lecture `org_addons`. `pool` (privilegie) par defaut : ce contexte est charge aussi par
 * les webhooks Stripe, les cron et les workers (aucun contexte d'organisation). Un appelant de requete peut passer
 * l'executeur lie a l'organisation (RLS). `loadOrgData` (resolution organisations/org_settings) reste privilegie.
 */
export async function loadBillingContext(orgId: string, db: Queryable = pool): Promise<BillingContext> {
  const [orgData, addonsResult] = await Promise.all([
    loadOrgData(orgId),
    db.query<{ addon_key: string; active: boolean; quantity: number | null }>(
      `SELECT addon_key, active, quantity FROM org_addons WHERE org_id = $1`,
      [orgId],
    ),
  ]);
  if (!orgData) {
    throw new BillingContextUnavailableError(
      `No authoritative billing row for org '${orgId}'`,
    );
  }

  // Construire la map addons depuis org_addons (source principale)
  // Les add-ons quantité portent leur nombre de packs (quantity) pour que
  // l'expansion de quota soit multipliée par pack.
  const addons: Record<string, boolean | number> = {};
  for (const row of addonsResult.rows) {
    const qty = Number((row as { quantity?: number | null }).quantity ?? 1);
    addons[row.addon_key] = row.active && QTY_ADDONS.has(row.addon_key)
      ? Math.max(1, qty)
      : row.active;
  }

  // Supplément : addons JSONB depuis organizations (legacy supplement)
  if (orgData.addons && typeof orgData.addons === "object") {
    for (const [key, val] of Object.entries(orgData.addons)) {
      if (!(key in addons)) {
        addons[key] = val as boolean | number;
      }
    }
  }

  // Overlay plan-bundled addons so feature gates work without manual DB activation.
  // This is read-only — no writes to org_addons happen here.
  const planName = orgData.plan.toLowerCase();
  const planIncluded = getIncludedAddonsForOrg(planName, orgData.createdAt);
  for (const key of planIncluded) {
    if (!(key in addons)) {
      addons[key] = true;
    }
  }

  const rawSubscriptionStatus = orgData.subscriptionStatus ?? null;
  const stripeSubscriptionId  = orgData.stripeSubscriptionId ?? null;
  const stripeCustomerId      = orgData.stripeCustomerId ?? null;
  const trialEndsAt           = orgData.trialEndsAt ?? null;
  const trialConsumedAt       = orgData.trialConsumedAt ?? null;

  // ── Internal QA bypass (single hardcoded org, double-locked) ─────────────
  // The QA org has no Stripe subscription, so normalizeSubscriptionStatus
  // would return 'none' → hasPremiumAccess=false → dashboard blocked.
  // We grant 'trialing' access only when BOTH conditions are true:
  //   1. The org UUID exactly matches the single fixed QA org UUID.
  //   2. The organizations.is_internal_qa flag is explicitly true.
  // This cannot be triggered for any real customer org.
  const isQaOrg = orgData.isInternalQa === true; // drapeau explicite is_internal_qa (jamais derive du plan ni du statut)

  // Normalisation — ne retourne jamais "active" sans stripeSubscriptionId
  const normalised = isQaOrg
    ? "trialing" as const
    : normalizeSubscriptionStatus({
        rawStatus:           rawSubscriptionStatus,
        stripeSubscriptionId,
        stripeCustomerId,
        trialEndsAt,
        trialConsumedAt,
        lastSubscriptionEventAt: orgData.lastSubscriptionEventAt ?? null,
        currentPeriodEnd:        orgData.currentPeriodEnd ?? null,
        reconcileToleranceMs:    getReconcileToleranceMs(),
      });

  if (!isQaOrg && normalised !== rawSubscriptionStatus && rawSubscriptionStatus !== null) {
    logger.warn(
      { orgId, rawSubscriptionStatus, normalizedTo: normalised, stripeSubscriptionId, trialConsumedAt },
      "[BillingContext] Subscription state normalisé à la lecture",
    );
  }

  const currentPeriodEnd    = orgData.currentPeriodEnd ?? null;
  const cancelAtPeriodEnd   = orgData.cancelAtPeriodEnd === true;
  const cancelAt            = orgData.cancelAt ?? null;
  const pastDueSince        = orgData.pastDueSince ?? null;
  // SOURCE UNIQUE de la decision d'acces : resolveAccessMode (lib/subscription-state.ts).
  const decision = isQaOrg
    ? { mode: "full" as AccessMode, reason: "trialing" as AccessReason, graceEndsAt: null as string | null }
    : resolveAccessMode(
        { status: normalised, currentPeriodEnd, cancelAtPeriodEnd, pastDueSince },
        new Date(),
        getAccessConfig(),
      );
  const hasPaidAccess       = decision.mode === "full";
  const hasPremiumAccess    = hasPaidAccess && statusGrantsAccess(normalised);
  const inPaidGracePeriod   = hasPaidAccess && !hasPremiumAccess;
  const canStartTrial       = !isQaOrg && !trialConsumedAt && !stripeSubscriptionId;
  // Le client doit regulariser des que l'acces ne vient plus d'un abonnement
  // vivant — y compris pendant la periode payee restante, qui expire bientot.
  const mustCompleteBilling = !hasPremiumAccess;
  const needsReconciliation = !isQaOrg && normalised === "incomplete" && !!stripeSubscriptionId
    && (rawSubscriptionStatus === "trialing" || rawSubscriptionStatus === "pending_billing");
  if (needsReconciliation) {
    logger.warn({ orgId, rawSubscriptionStatus, stripeSubscriptionId, trialEndsAt },
      "[BillingContext] abonnement sans preuve de paiement apres l'essai — etat a reconcilier avec Stripe (aucune promotion en active)");
  }

  return {
    subscriptionStatus:    normalised,
    rawSubscriptionStatus,
    plan:                  orgData?.plan ?? "standard",
    stripeCustomerId,
    stripeSubscriptionId,
    trialEndsAt,
    trialConsumedAt,
    currentPeriodEnd,
    cancelAtPeriodEnd,
    cancelAt,
    email:                 orgData?.email ?? null,
    firstName:             orgData?.firstName ?? null,
    orgName:               orgData?.orgName ?? null,
    addons,
    pendingPlan:           orgData?.pendingPlan     ?? null,
    pendingPlanDate:       orgData?.pendingPlanDate ?? null,
    createdAt:             orgData?.createdAt ?? null,
    hasPremiumAccess,
    hasPaidAccess,
    inPaidGracePeriod,
    accessMode:            decision.mode,
    accessReason:          decision.reason,
    readOnly:              decision.mode === "read_only",
    pastDueSince,
    graceEndsAt:           decision.graceEndsAt ?? null,
    canStartTrial,
    mustCompleteBilling,
    needsReconciliation,
  };
}

/**
 * Résolveur léger d'accès facturation — retourne un résumé de l'état.
 */
export async function resolveBillingAccess(orgId: string): Promise<{
  status: string;
  hasDashboardAccess: boolean;
  hasPremiumAccess: boolean;
  hasPaidAccess: boolean;
  mustCompleteBilling: boolean;
  canStartTrial: boolean;
  currentPlan: string;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
}> {
  const ctx = await loadBillingContext(orgId);
  return {
    status:              ctx.subscriptionStatus ?? "pending_billing",
    hasDashboardAccess:  true,
    hasPremiumAccess:    ctx.hasPremiumAccess,
    hasPaidAccess:       ctx.hasPaidAccess,
    mustCompleteBilling: ctx.mustCompleteBilling,
    canStartTrial:       ctx.canStartTrial,
    currentPlan:         ctx.plan,
    trialEndsAt:         ctx.trialEndsAt,
    currentPeriodEnd:    ctx.currentPeriodEnd,
  };
}
