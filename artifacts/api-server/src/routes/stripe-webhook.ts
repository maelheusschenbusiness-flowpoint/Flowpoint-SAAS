import { Router, type Request, type Response } from "express";
import type Stripe from "stripe";
import { subPeriodEnd } from "./billing.js";
import { applySignupBillingDetails } from "../services/billing-details.js";
import { applySignupLanguage, defaultOrganizationName, normalizeSignupLanguage } from "../services/signup-language.js";
import { createHash } from "crypto";

function sha256hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}
import { store } from "../services/store.js";
import { logger } from "../lib/logger.js";
import { getPlanForPriceId, getPlanPriceId, getAddonForPriceId, getAddonPriceId, currentPriceMode, FLAG_ADDONS, QTY_ADDONS, getIncludedAddonsForOrg } from "../lib/plans.js";
import { createSubscriptionForAttempt } from "../services/checkout-subscription-create.js";
import { mailer } from "../services/mailer.js";
import { persistOrgData, loadOrgData, findOrgByStripeCustomer } from "../services/org-data.js";
import { getStripeKey, createStripeClient } from "../services/stripe-factory.js";
import { loadOrgSettings } from "../services/org-settings.js";
import { normalizeFpLid } from "../lib/fp-lid.js";
import { lockSignupEmail, lockPendingSignup, resolveOwnerOrgId } from "../services/signup-activation-lock.js";
import { type ConversionStage } from "../lib/conversion-events.js";
import { queueConversionEvent } from "../lib/conversion-outbox.js";
import { growthFactsFor } from "../lib/growth-facts.js";
import { enregistrerEtape, enregistrerEtapeTransactionnelle, lireAttributionFunnel, metadataAttributionFunnel } from "../services/funnel-events.js";
import { resolveAiCreditPurchase, verifyAiCreditBeneficiary, recordAiCreditPurchase } from "../services/ai-credit-verification.js";
import { resolveAiCreditsFromLineItems, resolveAiCreditsFromPaymentIntentCart, fetchSessionLineItems, type CartVerdict } from "../services/ai-credit-cart.js";
import { AddonReconciliationError, readIntentAddons, hasRecurringIntentAddons, verifyStandaloneAddonPayment, reconcileStandaloneAddonPayment } from "../services/standalone-addon-reconciliation.js";

/** (5) Le mode de l'objet doit etre celui de l'evenement (deja controle vs. la cle). */
async function rejectIfObjectModeMismatch(
  obj: Record<string, unknown>, eventLivemode: unknown,
): Promise<{ code: string; detail: string } | null> {
  if (typeof obj["livemode"] === "boolean" && obj["livemode"] !== eventLivemode) {
    return { code: "livemode_mismatch", detail: "livemode de l'objet different de celui de l'evenement" };
  }
  return null;
}

// ── P0-1: persistSubscriptionMeta requires explicit orgId — never defaults to "default"
// If orgId cannot be resolved, the caller must NOT invoke this function.
/**
 * Garde d'ordonnancement pour les evenements d'abonnement.
 *
 * Stripe ne garantit PAS l'ordre de livraison : une relivraison ou un retard
 * reseau peut faire arriver un `customer.subscription.updated` ancien APRES un
 * plus recent. Sans garde, le handler ecrasait l'etat courant avec l'etat
 * perime — un client Pro paye repassait en Standard/trialing.
 *
 * Compare-and-set atomique sur organizations.last_subscription_event_at :
 * l'UPDATE ne renvoie une ligne que si l'evenement est au moins aussi recent
 * que le dernier applique. Deux livraisons concurrentes se serialisent donc
 * sur la ligne, sans verrou applicatif.
 *
 * `<=` et non `<` : deux evenements de la meme seconde doivent tous deux
 * passer — Stripe horodate a la seconde et en rejeter un ferait perdre une
 * transition legitime.
 *
 * Retourne true quand l'evenement doit etre applique.
 *
 * Exporte pour le test de regression stripe-webhook-ordering-db.test.ts.
 */
export async function claimSubscriptionEventOrder(orgId: string, eventCreatedUnix: number | null): Promise<boolean> {
  // Sans horodatage exploitable, on ne peut pas ordonner : on applique.
  if (!orgId || orgId === "default" || !eventCreatedUnix || !Number.isFinite(eventCreatedUnix)) return true;
  try {
    const { pool: pgPool } = await import("@workspace/db");
    const client = await pgPool.connect();
    try {
      const claimed = await client.query(
        `UPDATE organizations
            SET last_subscription_event_at = to_timestamp($2::double precision)
          WHERE (id::text = $1 OR owner_email = $1)
            AND (last_subscription_event_at IS NULL
                 OR last_subscription_event_at <= to_timestamp($2::double precision))
          RETURNING id`,
        [orgId, eventCreatedUnix]
      );
      if (claimed.rowCount && claimed.rowCount > 0) return true;
      // 0 ligne : soit l'evenement est perime, soit l'org n'existe pas encore.
      // Le second cas doit passer (l'activation cree la ligne juste apres).
      const exists = await client.query(
        `SELECT 1 FROM organizations WHERE id::text = $1 OR owner_email = $1 LIMIT 1`,
        [orgId]
      );
      if (exists.rowCount === 0) return true;
      logger.warn({ orgId, eventCreatedUnix },
        "[Webhook] evenement d'abonnement perime (anterieur au dernier applique) — etat NON ecrase");
      return false;
    } finally { client.release(); }
  } catch (err) {
    // Fail-open : une garde indisponible ne doit pas bloquer une transition
    // de facturation legitime. Le defaut corrige est une regression d'etat,
    // pas une absence d'etat.
    // La colonne absente est signalee en ERROR : la protection est alors
    // inactive et silencieuse. Elle est posee par initDataTables (donc par
    // migrate.mjs en Pre-Deploy) et par migrations/020_*.sql ; un demarrage
    // en « fast path » sur une base qui n'a jamais migre ne la cree pas.
    if ((err as { code?: string })?.code === "42703") {
      logger.error({ orgId },
        "[Webhook] organizations.last_subscription_event_at ABSENTE — la protection contre les evenements d'abonnement perimes est INACTIVE (appliquer migrations/020 ou migrate.mjs)");
    } else {
      logger.warn({ err, orgId }, "[Webhook] garde d'ordonnancement indisponible — evenement applique");
    }
    return true;
  }
}

async function persistSubscriptionMeta(opts: {
  subscriptionStatus?: string;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  plan?: string;
  orgId: string;          // required — no default
  trialEndsAt?: string;
  /** ISO timestamp: set when the first real Stripe trialing subscription is confirmed */
  trialConsumedAt?: string;
  trialStartedAt?: string;
  /** Fin de la periode de facturation deja payee (ISO) */
  currentPeriodEnd?: string;
  /** Annulation programmee en fin de periode */
  cancelAtPeriodEnd?: boolean;
  /** Date de l'arret programme (ISO) */
  cancelAt?: string | null;
}): Promise<void> {
  const { orgId, subscriptionStatus, stripeCustomerId, stripeSubscriptionId, plan, trialEndsAt, trialConsumedAt, trialStartedAt, currentPeriodEnd, cancelAtPeriodEnd, cancelAt } = opts;

  if (!subscriptionStatus && !stripeCustomerId && !stripeSubscriptionId && !plan && !currentPeriodEnd
      && cancelAtPeriodEnd === undefined && cancelAt === undefined) return;

  // Guard: refuse writes to "default" — they would corrupt or shadow other orgs
  if (!orgId || orgId === "default") {
    logger.error({ opts }, "[Webhook] persistSubscriptionMeta: orgId is unresolved — write aborted");
    return;
  }

  try {
    const fields: Parameters<typeof persistOrgData>[1] = {};
    if (subscriptionStatus)    fields.subscriptionStatus    = subscriptionStatus;
    if (stripeCustomerId)      fields.stripeCustomerId      = stripeCustomerId;
    if (stripeSubscriptionId)  fields.stripeSubscriptionId  = stripeSubscriptionId;
    if (plan)                  fields.plan                  = plan;
    if (trialEndsAt)           fields.trialEndsAt           = trialEndsAt;
    if (trialConsumedAt)       fields.trialConsumedAt       = trialConsumedAt;
    if (trialStartedAt)        fields.trialStartedAt        = trialStartedAt;
    if (currentPeriodEnd)      fields.currentPeriodEnd      = currentPeriodEnd;
    // Booleen : comparaison explicite a undefined, sinon le retour a false
    // (annulation levee) ne serait jamais persiste.
    if (cancelAtPeriodEnd !== undefined) fields.cancelAtPeriodEnd = cancelAtPeriodEnd;
    if (cancelAt !== undefined)          fields.cancelAt          = cancelAt;

    await persistOrgData(orgId, fields);
    logger.info({ orgId, subscriptionStatus, stripeSubscriptionId, plan }, "[Webhook] Subscription meta persisted to organizations");
  } catch (err) {
    logger.error({ err, orgId }, "[Webhook] Failed to persist subscription meta");
    // A failed authoritative billing write must make this webhook retryable.
    // The outer handler records `failed` and returns 500, rather than turning
    // a paid entitlement into a silent false success.
    throw err;
  }
}

// ── P0-5: Load org email from organizations — never from store.me
async function loadOrgEmail(orgId: string): Promise<{ email: string | null; firstName: string | null; plan: string }> {
  try {
    const data = await loadOrgData(orgId);
    return {
      email:     data?.email     ?? null,
      firstName: data?.firstName ?? null,
      plan:      data?.plan      ?? "standard",
    };
  } catch (err) {
    logger.warn({ err, orgId }, "[Webhook] Failed to load org email from DB — email notification skipped");
    return { email: null, firstName: null, plan: "standard" };
  }
}

async function sendWelcomeOnce(orgId: string, email: string, name: string): Promise<void> {
  const { pool: pgPool } = await import("@workspace/db");
  const client = await pgPool.connect();
  try {
    // Claim only after activation. A failed provider call releases the claim,
    // so a later Stripe delivery or lifecycle retry can safely try again.
    const claim = await client.query(
      `UPDATE organizations SET welcome_email_claimed_at = NOW()
       WHERE id = $1 AND welcome_email_eligible_at IS NOT NULL
         AND welcome_email_sent_at IS NULL
         AND (welcome_email_claimed_at IS NULL OR welcome_email_claimed_at < NOW() - INTERVAL '15 minutes')
       RETURNING id`,
      [orgId],
    );
    if (!claim.rowCount) return;
    const result = await mailer.sendWelcome({ to: email, name, orgId });
    if (result.ok) {
      await client.query(
        `UPDATE organizations
         SET welcome_email_sent_at = NOW(), welcome_email_claimed_at = NULL
         WHERE id = $1`,
        [orgId],
      );
      logger.info({ orgId, email, emailId: result.id }, "[Webhook] Welcome email delivered");
      return;
    }
    await client.query(`UPDATE organizations SET welcome_email_claimed_at = NULL WHERE id = $1`, [orgId]);
    logger.error({ orgId, email, error: result.error }, "[Webhook] Welcome email failed; claim released for retry");
  } catch (err) {
    await client.query(`UPDATE organizations SET welcome_email_claimed_at = NULL WHERE id = $1`, [orgId]).catch(() => {});
    logger.error({ err, orgId, email }, "[Webhook] Welcome email lifecycle delivery failed");
  } finally {
    client.release();
  }
}

async function sendTrialStartedOnce(opts: {
  orgId: string; email: string; name: string; plan: string; trialEndsAt: string;
}): Promise<void> {
  const { pool: pgPool } = await import("@workspace/db");
  const client = await pgPool.connect();
  try {
    const claim = await client.query(
      `UPDATE organizations SET trial_started_email_claimed_at = NOW()
       WHERE id = $1 AND trial_started_email_eligible_at IS NOT NULL
         AND trial_started_email_sent_at IS NULL
         AND (trial_started_email_claimed_at IS NULL OR trial_started_email_claimed_at < NOW() - INTERVAL '15 minutes')
       RETURNING id`,
      [opts.orgId],
    );
    if (!claim.rowCount) return;

    // The activation magic-link email is now sent immediately by finalize-checkout
    // (ML-3/ML-4) for both trial and non-trial signups.  sendTrialStartedOnce no
    // longer needs to embed a magic link — it just marks the DB row so we don't
    // fire a duplicate.  Skipping the email send here keeps the 1-email-per-signup
    // promise and removes the webhook-timing dependency.
    await client.query(
      `UPDATE organizations
       SET trial_started_email_sent_at = NOW(), trial_started_email_claimed_at = NULL
       WHERE id = $1`,
      [opts.orgId],
    );
    logger.info({ orgId: opts.orgId, email: opts.email },
      "[Webhook] Trial-started: activation email already sent by finalize-checkout — marking sent_at only");
  } catch (err) {
    await client.query(`UPDATE organizations SET trial_started_email_claimed_at = NULL WHERE id = $1`, [opts.orgId]).catch(() => {});
    logger.error({ err, orgId: opts.orgId, email: opts.email }, "[Webhook] Trial-started lifecycle delivery failed");
  } finally {
    client.release();
  }
}

const router = Router();

function parsePlanFromSubscription(subscription: Record<string, unknown>): string | null {
  // ── P0: Check subscription-level metadata first.
  // All FlowPoint checkout sessions and direct API calls set metadata.plan on the subscription.
  // This is the most reliable signal and handles both test-mode and live-mode price IDs.
  const subMeta = subscription["metadata"] as Record<string, string> | undefined;
  if (subMeta?.["plan"] && ["standard","pro","ultra"].includes(subMeta["plan"].toLowerCase())) {
    return subMeta["plan"].toLowerCase();
  }

  // ── Fallback: derive plan from subscription items (price ID, price metadata, nickname)
  const items = subscription.items as { data?: Array<{ price?: { id?: string; nickname?: string; metadata?: Record<string, string> } }> } | undefined;
  if (!items?.data?.length) return null;

  for (const item of items.data) {
    const price = item?.price;
    if (!price) continue;
    if (price.metadata?.["plan"]) return price.metadata["plan"];
    if (price.id) {
      const found = getPlanForPriceId(price.id, currentPriceMode());
      if (found) return found;
    }
    if (price.nickname && ["standard","pro","ultra"].includes(price.nickname.toLowerCase())) {
      return price.nickname.toLowerCase();
    }
  }
  return null;
}

// ── P0-3: syncAddonsFromSubscription no longer mutates store.me
// Returns the addon key→value map parsed from subscription items.
function parseAddonsFromSubscription(subscription: Record<string, unknown>): Record<string, boolean | number> {
  const addons: Record<string, boolean | number> = {};
  const items = subscription.items as { data?: Array<{
    price?: { id?: string };
    quantity?: number;
    metadata?: Record<string, string>;
  }> } | undefined;
  if (!items?.data?.length) return addons;

  for (const item of items.data) {
    if (!item.price?.id) continue;

    // Primary: match by registered price ID in ADDON_PRICE_IDS
    let addonKey = getAddonForPriceId(item.price.id, currentPriceMode());

    // Fallback: item-level metadata.addonKey — set by addon-stripe-sync.ts and E2E tests.
    // Validates the key against known addon sets to prevent arbitrary key injection.
    if (!addonKey && item.metadata?.["addonKey"]) {
      const metaKey = item.metadata["addonKey"];
      if (FLAG_ADDONS.has(metaKey) || QTY_ADDONS.has(metaKey)) {
        addonKey = metaKey;
      }
    }

    if (!addonKey) {
      // ── P0 WARN: non-plan SubscriptionItem not recognised — would be silently skipped.
      // This is the root cause when a Stripe item is charged but org_addons never updated.
      // Log price ID + product so ops can add the mapping to ADDON_PRICE_IDS.
      logger.warn(
        { priceId: item.price?.id, productId: (item.price as { product?: string } | undefined)?.product,
          metadata: item.metadata },
        "[Webhook] parseAddonsFromSubscription: SubscriptionItem not recognised — no addon_key found. " +
        "Add this price ID to ADDON_PRICE_IDS or set item.metadata.addonKey on the Stripe object."
      );
      continue;
    }

    if (FLAG_ADDONS.has(addonKey) && addonKey !== "whiteLabel") {
      addons[addonKey] = true;
    } else if (QTY_ADDONS.has(addonKey)) {
      addons[addonKey] = Number(item.quantity ?? 1);
    }
  }
  return addons;
}

/**
 * persistAddonsFromSubscription
 *
 * @param subscription  - The Stripe subscription object from the webhook event.
 * @param orgId         - Resolved org UUID.
 * @param stripeCustomerId - Stripe customer ID, used to aggregate all live subs when deactivating.
 * @param reconcileDeactivations - When true (subscription.updated / deleted only) deactivate
 *   paid org_addons that are absent from the UNION of all live subscriptions for this customer.
 *   MUST be false for subscription.created to avoid wrongly revoking addons on other subs.
 */
async function persistAddonsFromSubscription(
  subscription: Record<string, unknown>,
  orgId: string,
  stripeCustomerId: string | null,
  reconcileDeactivations: boolean,
  /** When true (subscription.deleted) skip activation of the deleted sub's items —
   *  only reconcile deactivations against the customer's remaining live subs. */
  skipActivation = false,
): Promise<void> {
  if (!orgId || orgId === "default") return;
  const addons = parseAddonsFromSubscription(subscription);

  try {
    const { activateAddon, deactivateAddon } = await import("../services/addons-service.js");
    const { getIncludedAddonsForOrg, getAddonPriceId: _apid } = await import("../lib/plans.js"); // prix du mode courant uniquement
    const { loadOrgData } = await import("../services/org-data.js");
    const orgInfo = await loadOrgData(orgId).catch(() => null);
    const planName = (orgInfo?.plan ?? "standard").toLowerCase();
    const planIncluded = getIncludedAddonsForOrg(planName, orgInfo?.createdAt);

    // ── 1. Activate addons present in this subscription's items ──────────────
    // Quantity add-ons persist their Stripe line-item quantity to org_addons.quantity
    // so entitlement surfaces expand per pack (e.g. 2× monitorsPack10 = +20 monitors).
    // Skipped on subscription.deleted: the deleted sub's items must not be re-activated.
    if (!skipActivation) {
      for (const [key, val] of Object.entries(addons)) {
        if (val === true || (typeof val === "number" && val > 0)) {
          const qty = typeof val === "number" ? val : 1;
          const activated = await activateAddon(key, orgId, qty);
          if (!activated) {
            throw new Error(`Failed to activate add-on '${key}' for org '${orgId}'`);
          }
        }
      }
    }

    // Build the aggregate add-on quantities across every live subscription.
    // New PaymentIntent checkouts can have separate renewal dates, so the same
    // quantity add-on may exist on more than one dedicated subscription.
    let aggregateAddonQuantities: Map<string, number>;
    try {
      if (!stripeCustomerId) {
        // No customer ID available — cannot safely aggregate; skip deactivation (fail-open).
        logger.warn({ orgId }, "[Webhook] reconcile: no stripeCustomerId — skipping deactivation to avoid false revocations");
        return;
      }

      // Use the same mode (live vs test) as the incoming subscription to avoid
      // cross-mode customer-not-found errors when the environment runs test webhooks.
      const subLivemode = Boolean((subscription as Record<string, unknown>)?.livemode ?? true);
      const stripeKey = subLivemode
        ? getStripeKey()
        : (process.env["STRIPE_TEST_KEY"] ?? getStripeKey());
      if (!stripeKey) {
        logger.warn({ orgId }, "[Webhook] reconcile: no Stripe API key — skipping deactivation (fail-open)");
        return;
      }

      const { default: Stripe } = await import("stripe");
      const stripe = new Stripe(stripeKey, { apiVersion: "2026-04-22.dahlia" });

      // expand items.data.price so item.price is always an object with .id
      // Without expand, Stripe may return price as a bare string in list responses,
      // causing item.price?.id to be undefined and every addon to be wrongly deactivated.
      const allSubs = await stripe.subscriptions.list({
        customer: stripeCustomerId,
        status: "all",
        limit: 100,
        expand: ["data.items.data.price"],
      });

      if (allSubs.has_more || allSubs.data.some(s => s.items.has_more)) {
        throw new Error("Incomplete subscription snapshot");
      }
      // A deleted event must never be treated as an active entitlement.
      const liveSubs = allSubs.data.filter(s =>
        (!skipActivation || s.id !== subscription["id"]) &&
        (s.status === "active" || s.status === "trialing" || s.status === "past_due")
      );

      aggregateAddonQuantities = new Map<string, number>();
      for (const sub of liveSubs) {
        for (const item of sub.items.data) {
          // Defensive: price may be an object OR a bare string depending on expand status
          const rawPrice = item.price as unknown;
          const priceId = typeof rawPrice === "string"
            ? rawPrice
            : (rawPrice as { id?: string } | null)?.id ?? "";
          // Primary: match by price ID in ADDON_PRICE_IDS
          let addonKey: string | null = null;
          if (priceId) {
            const { getAddonForPriceId: _gafp } = await import("../lib/plans.js");
            addonKey = _gafp(priceId, currentPriceMode());
          }
          // Fallback: item-level metadata.addonKey (set by addon-stripe-sync.ts and
          // E2E/test subscriptions). Same validation as parseAddonsFromSubscription.
          if (!addonKey) {
            const metaKey = (item as { metadata?: Record<string, string> }).metadata?.["addonKey"];
            if (metaKey && (FLAG_ADDONS.has(metaKey) || QTY_ADDONS.has(metaKey))) {
              addonKey = metaKey;
            }
          }
          if (addonKey) {
            const itemQuantity = QTY_ADDONS.has(addonKey)
              ? Math.max(1, Math.floor(Number(item.quantity) || 1))
              : 1;
            aggregateAddonQuantities.set(
              addonKey,
              (aggregateAddonQuantities.get(addonKey) ?? 0) + itemQuantity,
            );
          }
        }
      }
      // Stripe can briefly omit a just-created subscription from list results.
      // Include the event object itself when it is live, without double-counting.
      const eventSubId = String(subscription["id"] ?? "");
      if (
        !skipActivation && eventSubId &&
        liveSubs.every(s => s.id !== eventSubId) &&
        (subscription["status"] === "active" || subscription["status"] === "trialing" || subscription["status"] === "past_due")
      ) {
        for (const [key, value] of Object.entries(addons)) {
          if (value !== true && !(typeof value === "number" && value > 0)) continue;
          const quantity = QTY_ADDONS.has(key)
            ? Math.max(1, Math.floor(Number(value) || 1))
            : 1;
          aggregateAddonQuantities.set(key, (aggregateAddonQuantities.get(key) ?? 0) + quantity);
        }
      }
      logger.info({
        orgId,
        stripeCustomerId,
        liveSubCount: liveSubs.length,
        addonQuantities: Object.fromEntries(aggregateAddonQuantities),
      }, "[Webhook] reconcile: aggregated add-on quantities across all live subscriptions");
    } catch (stripeErr) {
      // Stripe API failure — fail-open: skip deactivation entirely, never revoke on incomplete data
      logger.error({ stripeErr, orgId, stripeCustomerId }, "[Webhook] reconcile: Stripe subscription list failed — skipping deactivation (fail-open)");
      return;
    }

    // Reconcile DB quantities from the live Stripe aggregate. This also runs on
    // subscription.created so a second pack purchase cannot overwrite the
    // cumulative entitlement with only the latest subscription's quantity.
    for (const [key, quantity] of aggregateAddonQuantities) {
      if (planIncluded.has(key)) continue;
      const activated = await activateAddon(key, orgId, quantity);
      if (!activated) {
        logger.warn({ key, orgId, quantity }, "[Webhook] aggregate add-on activation returned false");
      }
    }

    // Deactivate stale paid addons only for subscription.updated / deleted.
    // Created events aggregate quantities but never revoke unrelated add-ons.
    if (!reconcileDeactivations) return;

    // ── 3. Deactivate paid addons absent from the aggregate set ───────────────
    const { pool: pgPool } = await import("@workspace/db");
    const client = await pgPool.connect();
    try {
      const activeRows = await client.query<{ addon_key: string }>(
        `SELECT addon_key FROM org_addons WHERE org_id = $1 AND active = true`,
        [orgId]
      );
      for (const row of activeRows.rows) {
        const key = row.addon_key;
        // Never deactivate plan-included addons via subscription reconciliation
        if (planIncluded.has(key)) continue;
        // Only deactivate addons that have a Stripe price ID (paid add-ons)
        if (!_apid(key)) continue;
        // If not found in ANY live subscription → deactivate
        if (!aggregateAddonQuantities.has(key)) {
          await deactivateAddon(key, orgId).catch(err =>
            logger.warn({ err, key, orgId }, "[Webhook] reconcile: Failed to deactivate removed addon")
          );
          logger.info({ key, orgId }, "[Webhook] reconcile: deactivated addon absent from all live subscriptions");
        }
      }
    } finally {
      client.release();
    }
  } catch (err) {
    logger.warn({ err, orgId }, "[Webhook] persistAddonsFromSubscription: non-critical failure");
  }
}

/**
 * Cette facture porte-t-elle un abonnement d'add-on plutot que l'abonnement principal ?
 *
 * Les add-ons vivent sur leur PROPRE abonnement Stripe, marque
 * `metadata.addonSub = "true"` — voir `services/addon-stripe-sync.ts`, qui
 * reconnait l'abonnement principal exactement ainsi : « exclude addon subs »
 * quand ce marqueur est present. Le renouvellement d'un add-on produit donc une
 * facture positive, avec `billing_reason: "subscription_cycle"` et un abonnement
 * renseigne : elle passait les trois autres gardes.
 *
 * C'est le meme danger que la facture a 0 EUR, pour la meme raison : le funnel ne
 * retient qu'un jalon par prospect et par etape. Un add-on renouvele avant le
 * premier prelevement du plan aurait verrouille « payant » sur un paiement qui
 * n'est pas la conversion.
 *
 * On lit le marqueur la ou Stripe le place sur une facture : les metadonnees de
 * l'abonnement, et celles des lignes. Comparer l'abonnement a
 * `organizations.stripe_subscription_id` serait plus direct, mais cette colonne
 * n'est ecrite que par un seul chemin de `routes/billing.ts` : s'y fier ferait
 * taire de vrais paiements, ce qui est pire que d'en compter un de trop.
 *
 * En l'absence de marqueur, on emet : un signal absent n'est pas un signal
 * negatif, et perdre la conversion serait le plus couteux des deux.
 */
function isAddonMetadata(meta: unknown): boolean {
  if (!meta || typeof meta !== "object") return false;
  const m = meta as Record<string, unknown>;
  // Marqueur de `services/addon-stripe-sync.ts` : `metadata.addonSub = "true"`.
  if (m["addonSub"]) return true;
  // Marqueur du parcours public reel : `finalize-checkout` etiquette l'abonnement
  // d'add-on `source: "checkout_payment_addons"` et NE POSE PAS `addonSub`.
  // C'est deja ainsi que `public-billing.ts` le reconnait et l'ecarte quand il
  // cherche l'abonnement de plan (lignes 1899 et 1908).
  return String(m["source"] ?? "").startsWith("checkout_payment_addons");
}

/**
 * Dedicated subscription changes must not advance the ordering watermark or
 * consume the main plan trial. For deletion, reconcile only the affected
 * rights, not every org_addons row (manual grants and separate purchases exist).
 */
function isDedicatedAddonSubscription(obj: Record<string, unknown>): boolean {
  return isAddonMetadata(obj["metadata"]) ||
    (parsePlanFromSubscription(obj) === null && Object.keys(parseAddonsFromSubscription(obj)).length > 0);
}

async function reconcileSubscriptionLifecycle(args: {
  orgId: string; stripeKey: string; obj: Record<string, unknown>;
  deleted: boolean; removedPlan?: string; previous?: Record<string, unknown>;
  created?: boolean; onPrepaidReview?: () => void;
}): Promise<boolean> {
  const { orgId, stripeKey, obj, deleted, removedPlan, previous, created } = args;
  const customer = typeof obj["customer"] === "string" ? obj["customer"] : null;
  const subId = typeof obj["id"] === "string" ? obj["id"] : null;
  const org = await loadOrgData(orgId);
  if (!customer || !subId || !org || org.stripeCustomerId !== customer) {
    throw new Error("Subscription lifecycle customer not confirmed");
  }
  const live = /^(sk|rk)_live_/.test(stripeKey);
  const stripe = await createStripeClient(stripeKey);
  const snapshot: Stripe.ApiList<Stripe.Subscription> = await stripe.subscriptions.list({
    customer, status: "all", limit: 100,
  });
  // An incomplete/mismatched provider response cannot justify any revocation.
  if (snapshot.has_more !== false || !Array.isArray(snapshot.data) ||
      snapshot.data.some(sub => sub.livemode !== live ||
        (typeof sub.customer === "string" ? sub.customer : sub.customer?.id) !== customer ||
        sub.items?.has_more !== false || !Array.isArray(sub.items.data))) {
    throw new Error("Incomplete or inconsistent subscription lifecycle snapshot");
  }
  if (removedPlan && org.stripeSubscriptionId && org.stripeSubscriptionId !== subId &&
      snapshot.data.some(sub => sub.id === org.stripeSubscriptionId &&
        ["active", "trialing", "past_due"].includes(sub.status))) {
    // Deletion of a superseded plan is not a cancellation of the current plan.
    return false;
  }
  if (!deleted && !snapshot.data.some(sub => sub.id === subId)) {
    throw new Error("Changed subscription not yet visible to reconciliation");
  }
  const affected = new Set([
    ...Object.keys(parseAddonsFromSubscription(obj)),
    ...Object.keys(parseAddonsFromSubscription(previous ?? {})),
    ...(removedPlan ? getIncludedAddonsForOrg(removedPlan, org.createdAt) : []),
  ]);
  const included = getIncludedAddonsForOrg(removedPlan ? "standard" : org.plan, org.createdAt);
  const aggregate = new Map<string, number>();
  let unknownItem = false;
  for (const sub of snapshot.data) {
    if ((deleted && sub.id === subId) || !["active", "trialing", "past_due"].includes(sub.status)) continue;
    for (const item of sub.items.data) {
      const priceId = typeof item.price === "string" ? item.price : item.price?.id;
      if (!priceId) { unknownItem = true; continue; }
      const mapped = getAddonForPriceId(priceId, stripeKey);
      const metaKey = item.metadata?.["addonKey"];
      const key = mapped ?? (metaKey && (FLAG_ADDONS.has(metaKey) || QTY_ADDONS.has(metaKey)) ? metaKey : null);
      if (!key) {
        if (!getPlanForPriceId(priceId, stripeKey)) unknownItem = true;
        continue;
      }
      const quantity = QTY_ADDONS.has(key) ? item.quantity ?? 1 : 1;
      if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("Invalid subscription item quantity");
      aggregate.set(key, (aggregate.get(key) ?? 0) + quantity);
    }
  }
  const { withOrgDb } = await import("@workspace/db");
  const { activateAddon, deactivateAddon } = await import("../services/addons-service.js");
  const active = await withOrgDb(orgId, client => client.query<{ addon_key: string }>(
    "SELECT addon_key FROM org_addons WHERE org_id = $1 AND active = true", [orgId],
  ));
  let toRevoke = active.rows.map(row => row.addon_key).filter(key =>
    !created && affected.has(key) && !included.has(key) && !aggregate.has(key),
  );
  if (unknownItem && toRevoke.length) throw new Error("Unmapped Stripe price prevents safe revocation");
  // A first prepaid month and the renewal are separate facts. A cancellation
  // of a renewal before its paid anchor must NOT immediately remove that month.
  // Until a durable expiry/reversal worker exists, retain affected existing
  // rights and flag the event for manual reconciliation (never grant new ones).
  const canceledSources: Record<string, unknown>[] = snapshot.data
    .filter(sub => (deleted && sub.id === subId) || !["active", "trialing", "past_due"].includes(sub.status))
    .map(sub => sub as unknown as Record<string, unknown>);
  if (deleted && !snapshot.data.some(sub => sub.id === subId)) canceledSources.push(obj);
  const protectedPrepaid = new Set<string>();
  for (const source of canceledSources) {
    const md = source["metadata"] as Record<string, string> | undefined;
    const origin = md?.["origin_intent"];
    if (!origin?.startsWith("pi_")) continue;
    const keys = Object.keys(parseAddonsFromSubscription(source)).filter(key => toRevoke.includes(key));
    if (!keys.length) continue;
    // The renewal cannot predate its original payment. Old subscriptions need
    // no extra provider lookup; recent/unknown dates must prove the paid anchor.
    const createdAt = Number(source["created"] ?? 0);
    const now = Math.floor(Date.now() / 1000);
    if (createdAt > 0 && createdAt + 30 * 86400 <= now) continue;
    const payment: Stripe.PaymentIntent = await stripe.paymentIntents.retrieve(origin, { expand: ["latest_charge"] });
    const paymentCustomer = typeof payment.customer === "string" ? payment.customer : payment.customer?.id;
    if (payment.id !== origin || payment.livemode !== live || paymentCustomer !== customer ||
        payment.status !== "succeeded" || !Number.isSafeInteger(payment.created) || payment.created <= 0 ||
        payment.amount_received <= 0) {
      // Uncertain origin or reversal: retain the existing right for review.
      keys.forEach(key => protectedPrepaid.add(key));
      continue;
    }
    if (payment.created + 30 * 86400 > now) keys.forEach(key => protectedPrepaid.add(key));
  }
  if (protectedPrepaid.size > 0) {
    args.onPrepaidReview?.();
    toRevoke = toRevoke.filter(key => !protectedPrepaid.has(key));
    logger.warn("[Webhook] First prepaid month preserved — expiry/reversal review required");
  }
  for (const [key, quantity] of aggregate) {
    if (affected.has(key) && !included.has(key) && !(await activateAddon(key, orgId, quantity))) {
      throw new Error("Subscription lifecycle activation failed");
    }
  }
  for (const key of toRevoke) {
    if (!(await deactivateAddon(key, orgId))) throw new Error("Subscription lifecycle revocation failed");
  }
  return true;
}

function isAddonInvoice(obj: Record<string, unknown>): boolean {
  const details = obj["subscription_details"] as { metadata?: Record<string, unknown> } | undefined;
  if (isAddonMetadata(details?.metadata) || isAddonMetadata(invoiceSubscriptionDetails(obj).metadata)) return true;
  if (isAddonMetadata(obj["subscription_metadata"])) return true;
  const lines = (obj["lines"] as { data?: Array<{ metadata?: Record<string, unknown> }> } | undefined)?.data ?? [];
  return lines.some((line) => isAddonMetadata(line?.metadata));
}

/**
 * L'etape de funnel que prouve cet evenement Stripe, ou `null`.
 *
 * `trial` demande que l'abonnement soit reellement en essai :
 * `customer.subscription.created` arrive aussi pour un abonnement payant
 * d'emblee, et le compter comme essai ferait entrer dans l'etape « essai » des
 * prospects qui ne l'ont jamais vue.
 *
 * `paid` est le cas qui demande le plus de soin, parce qu'une facture reussie ne
 * prouve pas un premier paiement positif de l'abonnement principal. Le handler
 * metier de ce meme fichier enonce deja la regle pour l'etat d'abonnement : « A
 * €0 invoice (trial start, add-on trial month) does not mean the subscription is
 * active ». Elle vaut tout autant ici, et pour une raison plus brutale : le
 * funnel contraint un seul jalon par prospect et par etape, donc la PREMIERE
 * facture gagne. Une facture a 0 € au demarrage de l'essai marquerait « payant »
 * un prospect qui n'a rien paye, definitivement.
 *
 * Trois exclusions, toutes lues sur des champs que Stripe fournit :
 *   - montant nul : essai qui demarre, mois d'essai d'un add-on ;
 *   - `subscription_update` : proration ou changement d'add-on en cours de
 *     periode, qui n'est pas la conversion de l'abonnement ;
 *   - facture sans abonnement : achat ponctuel, hors funnel.
 *
 * Les renouvellements ne sont pas distinguables du premier prelevement apres
 * essai — Stripe donne `subscription_cycle` aux deux. C'est l'unicite
 * `(prospect, etape)` du funnel qui tranche : le premier passage gagne, et c'est
 * bien le premier paiement reel. Les suivants arrivent en doublons inoffensifs.
 */
/**
 * Les etats dans lesquels un abonnement principal qui vient de naitre prouve un
 * checkout abouti. `incomplete` et `incomplete_expired` en sont exclus a
 * dessein : Stripe les donne quand le paiement n'a PAS abouti, et
 * `addon-stripe-sync.ts` cree justement ses abonnements en
 * `payment_behavior: "default_incomplete"`. `canceled`, `unpaid` et `paused`
 * ne sont pas des entrees dans le funnel.
 */
const CHECKOUT_SUBSCRIPTION_STATUSES = new Set(["trialing", "active", "past_due"]);

function conversionStagesFor(type: string, obj: Record<string, unknown>): ConversionStage[] {
  if (type === "invoice.payment_succeeded") {
    if (Number(obj["amount_paid"] ?? 0) <= 0) return [];
    if (obj["billing_reason"] === "subscription_update") return [];
    if (!obj["subscription"]) return [];
    if (isAddonInvoice(obj)) return [];
    return ["paid"];
  }
  // Conserve pour les parcours qui passent encore par une Checkout Session
  // hebergee (`/public/checkout-session`, et les mises a niveau de
  // `billing.ts`). Le parcours public actuel ne la declenche jamais.
  if (type === "checkout.session.completed") return ["checkout"];
  if (type === "customer.subscription.created" || type === "customer.subscription.updated") {
    // Un abonnement d'add-on nait `trialing` par construction : `finalize-checkout`
    // lui pose `trial_end = +30 jours` parce que le premier mois a deja ete
    // encaisse par PaymentIntent. Ce n'est pas un essai de plan, et le prendre
    // pour tel verrouillait « essai » sur un prospect qui n'en a jamais eu —
    // definitivement, le funnel ne retenant qu'un jalon par etape.
    if (isDedicatedAddonSubscription(obj)) return [];
    const stages: ConversionStage[] = [];
    // ── `checkout` : le parcours public reel ne cree AUCUNE Checkout Session ──
    //
    // Les pages du funnel appellent `/public/payment-intent` puis
    // `/public/finalize-checkout` (checkout-payment.html, checkout-return.html).
    // Rien n'appelle `/public/checkout-session`, donc
    // `checkout.session.completed` ne part jamais et l'etape restait vide.
    //
    // L'evenement serveur fiable qui marque l'engagement, dans ce parcours, est
    // la CREATION de l'abonnement principal : `finalize-checkout` ne la fait
    // qu'apres un moyen de paiement valide, et Stripe l'emet signee.
    //
    // Trois garde-fous :
    //   - `created` seulement, jamais `updated` : l'engagement a lieu une fois.
    //     Un changement de plan ou de quantite n'est pas un nouveau checkout.
    //   - abonnement PRINCIPAL : `parsePlanFromSubscription` est le mecanisme
    //     deja utilise par ce fichier pour reconnaitre un abonnement de plan.
    //     Un abonnement d'add-on ou de credits n'en est pas un.
    //   - etat abouti : voir `CHECKOUT_SUBSCRIPTION_STATUSES`.
    //
    // Les doublons restent impossibles de deux cotes : Stripe ne cree
    // l'abonnement qu'une fois, et le funnel ne garde qu'un jalon par
    // `(prospect, etape)` — un second abonnement arrive en doublon inoffensif.
    if (type === "customer.subscription.created"
        && parsePlanFromSubscription(obj) !== null
        && CHECKOUT_SUBSCRIPTION_STATUSES.has(String(obj["status"] ?? ""))) {
      stages.push("checkout");
    }
    // `trial` inchange : un abonnement reellement en essai, add-ons exclus.
    if (obj["status"] === "trialing") stages.push("trial");
    return stages;
  }
  return [];
}

// ── Shared activation helper — called by checkout.session.completed AND
//    payment_intent.succeeded (new signup PaymentElement recovery flow).
//    Idempotent: all DB writes use ON CONFLICT DO NOTHING / DO UPDATE.
//    Exported for QA fixture endpoint (qa-fixtures.ts /qa/billing/activate-signup).

export async function activateNewSignup(opts: {
  preRegToken:  string;
  orgId:        string;   // email = orgId in FlowPoint
  customerId?:  string;   // Stripe customer ID resolved after confirmed payment/setup
  subscriptionId?: string; // #410 — souscription Stripe reelle (ou `subscription`, ou requireSubscription)
  selectedPlan: string;
  isTrial:      boolean;
  /** #410 — fin d'essai REELLE de la souscription (jamais calculee localement). */
  trialEndsAt?: Date | null;
  /**
   * A-09 — souscription Stripe deja creee pour cet intent (webhook setup_intent /
   * payment_intent.succeeded). Quand elle est fournie, l'organisation naît avec
   * son stripe_subscription_id, son statut REEL et le vrai trial_end de Stripe.
   */
  subscription?: {
    subscriptionId: string;
    status: string;
    trialEndUnix: number | null;
    currentPeriodEndUnix: number | null;
  } | null;
  /**
   * A-09 — chemin « intent » : l'organisation ne passe `trialing` QUE si une
   * souscription est connue. Sans elle : `pending_billing` (aucun acces premium,
   * pas de trial_ends_at). Les autres appelants gardent leur comportement.
   */
  requireSubscription?: boolean;
}): Promise<void> {
  const { preRegToken, orgId, customerId, selectedPlan, isTrial } = opts;
  // Contrat unique (#390 A-09 + #410) : une organisation ne nait `trialing` ou
  // `active` qu'avec une souscription Stripe REELLE (objet `subscription` ou
  // `subscriptionId` + `trialEndsAt`). Sans souscription, seul le chemin intent
  // (`requireSubscription`) est admis, et il cree un etat NON premium
  // (`pending_billing`). Tout autre appel sans souscription est refuse.
  const _wbSub = opts.subscription ?? (opts.subscriptionId
    ? {
        subscriptionId: opts.subscriptionId,
        status: isTrial ? "trialing" : "active",
        trialEndUnix: opts.trialEndsAt ? Math.floor(opts.trialEndsAt.getTime() / 1000) : null,
        currentPeriodEndUnix: null,
      }
    : null);
  const _wbOrgStatus = _wbSub
    ? (_wbSub.status === "trialing" ? "trialing" : _wbSub.status === "active" ? "active" : "trialing")
    : (opts.requireSubscription ? "pending_billing" : (isTrial ? "trialing" : "active"));
  const _wbTrialEnds: string | null = _wbSub
    ? (_wbSub.trialEndUnix ? new Date(_wbSub.trialEndUnix * 1000).toISOString() : null)
    : (opts.requireSubscription ? null : (isTrial ? new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString() : null));

  if (!preRegToken || !orgId || orgId === "default") {
    logger.error({ preRegToken, orgId }, "[Webhook/activate] Missing preRegToken or orgId — skipping");
    return;
  }
  if (!opts.subscription && opts.subscriptionId && isTrial && !opts.trialEndsAt) {
    throw new Error("stripe_trial_end_required_before_signup_activation");
  }
  if (!_wbSub && !opts.requireSubscription) {
    throw new Error("stripe_subscription_required_before_signup_activation");
  }

  const { pool: pgPool } = await import("@workspace/db");
  const { randomBytes, randomUUID: _wbRandUUID } = await import("crypto");

  // ── 1. Load pending_signups ──────────────────────────────────────────────
  const dbClient = await pgPool.connect();
  let signupRow: Record<string, string | null> | null = null;
  try {
    const r = await dbClient.query(
      `SELECT email, first_name, last_name, company_name, country, address, city, postal_code, phone, vat, seller_id, fp_lid, language
       FROM pending_signups WHERE token = $1 AND consumed_at IS NULL AND expires_at > NOW() LIMIT 1`,
      [preRegToken]
    );
    if (r.rows.length > 0) signupRow = r.rows[0];
  } finally {
    dbClient.release();
  }

  if (!signupRow) {
    // If consumed_at is already set, the account was already activated (idempotent — not an error)
    const check = await pgPool.connect();
    try {
      const r = await check.query(
        `SELECT consumed_at FROM pending_signups WHERE token = $1 LIMIT 1`,
        [preRegToken]
      );
      if (r.rows[0]?.consumed_at) {
        logger.info({ preRegToken, orgId }, "[Webhook/activate] pending_signups already consumed — account already activated, skipping");
        return;
      }
    } finally { check.release(); }
    logger.warn({ preRegToken, orgId }, "[Webhook/activate] pending_signups row not found — skipping activation");
    return;
  }

  const email     = signupRow["email"] ?? orgId;
  const firstName = signupRow["first_name"] ?? "";

  // ── 1b. Guard: skip if the org already has an active subscription ─────────
  // Look up by owner_email (organizations.id is UUID — cannot query by email string).
  // Also capture the existing org UUID for idempotent re-runs.
  let _existingOrgUUID: string | null = null;
  {
    const orgCheck = await pgPool.connect();
    try {
      const r = await orgCheck.query<{ id: string; subscription_status: string }>(
        `SELECT id::text, subscription_status FROM organizations WHERE lower(owner_email) = lower($1) LIMIT 1`,
        [email]
      );
      const existingRow = r.rows[0] ?? null;
      if (existingRow) {
        _existingOrgUUID = existingRow.id;
        const existingStatus = existingRow.subscription_status ?? null;
        if (existingStatus && existingStatus !== "pending_billing" && existingStatus !== "incomplete") {
          logger.info({ orgId: _existingOrgUUID, existingStatus }, "[Webhook/activate] Org already active — skipping duplicate magic link");
          // Mark token consumed so it can't fire again
          await pgPool.connect().then(async c => {
            try {
              await c.query(`UPDATE pending_signups SET consumed_at = NOW() WHERE token = $1 AND consumed_at IS NULL`, [preRegToken]);
            } finally { c.release(); }
          }).catch(() => {});
          return;
        }
      }
    } finally { orgCheck.release(); }
  }
  // Use existing UUID for idempotency, or generate a fresh one for new orgs
  // `let` : l'identifiant definitif est resolu DANS la transaction, sous verrou (A-06).
  let orgUUID = _existingOrgUUID ?? _wbRandUUID();

  // ── 2. Upsert org_settings for profile data only ────────────────────────
  // IMPORTANT: org_settings is keyed by org_id. New-user signups have an email-shaped
  // orgId in session.metadata.orgId (no UUID yet), but me.ts reads org_settings by the
  // session UUID. We write TWICE — once under the email key (legacy compat) and once
  // under orgUUID — so the address is found regardless of which key is used.
  const { upsertOrgSettings, loadOrgSettings: _loadSettings } = await import("../services/org-settings.js");
  const _existing = await _loadSettings(orgId).catch(() => null);
  if (!_existing) {
    await upsertOrgSettings(orgId, {
      email,
      orgName:            String(signupRow["company_name"] ?? "").trim() || defaultOrganizationName(signupRow["language"]),
      language:           normalizeSignupLanguage(signupRow["language"]),
      firstName,
      lastName:           (signupRow["last_name"] as string | undefined)    ?? "",
      country:            (signupRow["country"] as string | undefined)      ?? null,
      city:               (signupRow["city"] as string | undefined)         ?? null,
      address:            (signupRow["address"] as string | undefined)      ?? null,
      postalCode:         (signupRow["postal_code"] as string | undefined)  ?? null,
      phone:              (signupRow["phone"] as string | undefined)        ?? null,
      vat:                (signupRow["vat"] as string | undefined)          ?? null,
      locationConfigured: !!(signupRow["city"] || signupRow["address"]),
      locationSource:     "manual",
    });
    logger.info({ orgId }, "[Webhook/activate] org_settings profile row created");
    // Mirror address under the UUID key so me.ts (which reads by UUID session orgId)
    // can find the location data. The write above uses the email-shaped orgId from
    // session.metadata; after org creation the session will carry the UUID instead.
    if (orgUUID !== orgId && (signupRow["address"] || signupRow["city"])) {
      await upsertOrgSettings(orgUUID, {
        email,
        orgName:            String(signupRow["company_name"] ?? "").trim() || defaultOrganizationName(signupRow["language"]),
        language:           normalizeSignupLanguage(signupRow["language"]),
        firstName,
        lastName:           (signupRow["last_name"] as string | undefined)    ?? "",
        country:            (signupRow["country"] as string | undefined)      ?? null,
        city:               (signupRow["city"] as string | undefined)         ?? null,
        address:            (signupRow["address"] as string | undefined)      ?? null,
        postalCode:         (signupRow["postal_code"] as string | undefined)  ?? null,
        phone:              (signupRow["phone"] as string | undefined)        ?? null,
        vat:                (signupRow["vat"] as string | undefined)          ?? null,
        locationConfigured: !!(signupRow["city"] || signupRow["address"]),
        locationSource:     "manual",
      }).catch((e) => logger.warn({ e, orgUUID }, "[Webhook/activate] UUID org_settings mirror failed (non-fatal)"));
      logger.info({ orgId, orgUUID }, "[Webhook/activate] org_settings address mirrored to UUID key");
    }
  } else if ((signupRow["address"] || signupRow["city"]) && !_existing.address && !_existing.city) {
    // Existing profile row without any address (e.g. created by an earlier
    // contact-only upsert) — fill the missing fields from the signup form so
    // Workspace/Settings/Localisation show the address entered at signup.
    await upsertOrgSettings(orgId, {
      country:            _existing.country    ?? (signupRow["country"] as string | undefined)     ?? null,
      city:               (signupRow["city"] as string | undefined)         ?? null,
      address:            (signupRow["address"] as string | undefined)      ?? null,
      postalCode:         _existing.postalCode ?? (signupRow["postal_code"] as string | undefined) ?? null,
      phone:              _existing.phone      ?? (signupRow["phone"] as string | undefined)       ?? null,
      locationConfigured: !!(signupRow["city"] || signupRow["address"]),
      locationSource:     "manual",
    }).catch((e) => logger.warn({ e, orgId }, "[Webhook/activate] org_settings address self-heal failed (non-fatal)"));
    logger.info({ orgId }, "[Webhook/activate] org_settings address self-healed from signup data");
  }

  // ── 3. Activate user + org + membership (transaction) ───────────────────
  const activateClient = await pgPool.connect();
  let newOrgId: string | null = null;
  try {
    await activateClient.query("BEGIN");

    // A-06 — serialiser avec finalize-checkout pour ce meme e-mail, relire le
    // jeton sous verrou, et reutiliser l'organisation que l'autre chemin vient de
    // creer. Si finalize a deja active ce jeton, il n'y a plus rien a faire ici.
    await lockSignupEmail(activateClient, email);
    const _wbLocked = await lockPendingSignup(activateClient, preRegToken);
    if (_wbLocked.consumed || !_wbLocked.found) {
      await activateClient.query("ROLLBACK");
      logger.info({ preRegToken, orgId }, "[Webhook/activate] pending_signups deja consomme sous verrou — activation deja faite par finalize-checkout, rien a recreer");
      return;
    }
    const _wbResolved = await resolveOwnerOrgId(activateClient, email, orgUUID);
    if (_wbResolved.reused) {
      logger.info({ orgUUID: _wbResolved.orgId }, "[Webhook/activate] organisation existante reutilisee pour ce proprietaire");
      orgUUID = _wbResolved.orgId;
    }

    // Supply an explicit UUID so activation never fails when users.id has no DEFAULT.
    const _wbNewUserId = _wbRandUUID();
    const upsertUser = await activateClient.query<{ id: string }>(
      `INSERT INTO users (id, email, first_name, last_name, auth_provider, email_verified, status)
       VALUES ($4, $1, $2, $3, 'magic_link', TRUE, 'active')
       ON CONFLICT (email) DO UPDATE
         SET status         = 'active',
             email_verified = TRUE,
             first_name     = COALESCE(EXCLUDED.first_name, users.first_name),
             last_name      = COALESCE(EXCLUDED.last_name, users.last_name),
             updated_at     = NOW()
       RETURNING id`,
      [email, firstName, signupRow["last_name"] ?? "", _wbNewUserId]
    );
    const userId = upsertUser.rows[0]?.id;
    if (!userId) throw new Error(`Failed to upsert user for email=${email}`);

    // orgUUID is a proper UUID — either the existing org's UUID or a freshly generated one.
    // Email (orgId) is stored only in owner_email; never used as the primary key.
    // Sans société : nom neutre localisé et slug opaque (jamais l'e-mail dans un nom ou une URL publics).
    const _hasCompany = !!String(signupRow["company_name"] ?? "").trim();
    const newOrgSlug = (_hasCompany ? String(signupRow["company_name"]).trim() : `org-${orgUUID.slice(0, 8)}`).replace(/[^a-z0-9]/gi, "-").toLowerCase().slice(0, 60);
    // Seller attribution: propagate seller_id from pending_signup → organization.
    // Pure data propagation — does not affect plan, trial, customer, or billing logic.
    const _wbSellerId = (signupRow["seller_id"] as string | null) ?? null;
    // Conversion B: opaque lead id, copied before the pending row is consumed. First wins.
    const _wbFpLid = normalizeFpLid(signupRow["fp_lid"]);

    const orgInsert = await activateClient.query<{ id: string }>(
      `INSERT INTO organizations
         (id, name, slug, owner_user_id, status, plan, subscription_status,
          owner_email, stripe_customer_id, stripe_subscription_id, trial_ends_at, seller_id, fp_lid,
          trial_consumed_at, current_period_end)
       VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (id) DO UPDATE
         SET status              = 'active',
             plan                = EXCLUDED.plan,
             subscription_status = EXCLUDED.subscription_status,
             stripe_customer_id  = COALESCE(EXCLUDED.stripe_customer_id, organizations.stripe_customer_id),
             seller_id           = COALESCE(organizations.seller_id, EXCLUDED.seller_id),
             fp_lid              = COALESCE(organizations.fp_lid, EXCLUDED.fp_lid),
             stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, organizations.stripe_subscription_id),
             trial_consumed_at   = COALESCE(organizations.trial_consumed_at, EXCLUDED.trial_consumed_at),
             current_period_end  = COALESCE(EXCLUDED.current_period_end, organizations.current_period_end),
             trial_ends_at       = CASE WHEN EXCLUDED.stripe_subscription_id IS NOT NULL THEN EXCLUDED.trial_ends_at ELSE organizations.trial_ends_at END,
             updated_at          = NOW()
       RETURNING id`,
      [
        orgUUID,
        String(signupRow["company_name"] ?? "").trim() || defaultOrganizationName(signupRow["language"]),
        newOrgSlug,
        userId,
        selectedPlan,
        _wbOrgStatus,
        email,
        customerId ?? null,
        _wbSub?.subscriptionId ?? null,
        _wbTrialEnds,
        _wbSellerId,
        _wbFpLid,
        _wbSub && _wbSub.status === "trialing" ? new Date().toISOString() : null,
        _wbSub?.currentPeriodEndUnix ? new Date(_wbSub.currentPeriodEndUnix * 1000).toISOString() : null,
      ]
    );
    newOrgId = orgInsert.rows[0]?.id ?? orgUUID;

    await activateClient.query(
      `INSERT INTO organization_members (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active')
       ON CONFLICT (organization_id, user_id) DO UPDATE
         SET status = 'active', role = 'owner', updated_at = NOW()`,
      [newOrgId, userId]
    );

    // Langue d'inscription -> user_prefs / organizations, sans écraser un choix existant.
    await applySignupLanguage(activateClient, { orgId: newOrgId, language: signupRow["language"] });
    await applySignupBillingDetails(activateClient, { orgId: newOrgId, token: preRegToken });

    await activateClient.query(
      `UPDATE pending_signups SET consumed_at = NOW()
       WHERE token = $1 AND consumed_at IS NULL`,
      [preRegToken]
    );

    await activateClient.query("COMMIT");
    logger.info({ orgId: newOrgId, userId, email }, "[Webhook/activate] User + org + membership activated");

    // ── Reprise de l'etat de facturation deja etabli par finalize-checkout ────
    // Ordre reel du parcours : finalize-checkout cree l'abonnement Stripe et
    // persiste son etat AVANT que cette organisation n'existe (l'activation est
    // declenchee par le webhook de l'intent). Son ancrage sur la ligne
    // canonique echouait donc silencieusement — mesure : 0 ancrage reussi — et
    // `organizations` restait sans stripe_subscription_id ni current_period_end.
    // L'etat n'etait alors porte que par org_settings[e-mail], c'est-a-dire la
    // ligne legacy : un paiement reussi laissait l'organisation sans abonnement
    // canonique, et les droits ne tenaient qu'a la completion de lecture.
    //
    // On reprend ici l'etat deja etabli, sans rien creer : aucun utilisateur ni
    // organisation supplementaire, et aucune valeur vide n'ecrase une valeur
    // existante (COALESCE cote SQL, champs omis cote persistOrgData).
    try {
      const { loadOrgSettings } = await import("../services/org-settings.js");
      const legacy = await loadOrgSettings(orgId).catch(() => null);
      if (legacy?.stripeSubscriptionId) {
        const { persistOrgData } = await import("../services/org-data.js");
        await persistOrgData(newOrgId, {
          stripeSubscriptionId: legacy.stripeSubscriptionId,
          ...(legacy.plan               ? { plan: legacy.plan } : {}),
          ...(legacy.subscriptionStatus ? { subscriptionStatus: legacy.subscriptionStatus } : {}),
          ...(legacy.stripeCustomerId   ? { stripeCustomerId: legacy.stripeCustomerId } : {}),
          ...(legacy.trialEndsAt        ? { trialEndsAt: legacy.trialEndsAt } : {}),
          ...(legacy.trialConsumedAt    ? { trialConsumedAt: legacy.trialConsumedAt } : {}),
        });
        logger.info({ orgId: newOrgId, subscriptionId: legacy.stripeSubscriptionId },
          "[Webhook/activate] etat de facturation repris sur la ligne canonique");
      }
    } catch (err) {
      // Non fatal : le webhook customer.subscription.* reste un second filet.
      // Journalise en ERROR car l'organisation reste alors sans abonnement
      // canonique, ce qui est precisement le defaut a empecher.
      logger.error({ err, orgId: newOrgId },
        "[Webhook/activate] reprise de l'etat de facturation impossible — organisation sans abonnement canonique");
    }

    // Seller attribution (beta): propagate seller metadata to Stripe Customer + Subscription.
    // Commission is NOT created here — it is deferred to invoice.payment_succeeded so that
    // the real first-payment amount can be used (prevents €0 commission on trial signups).
    if (_wbSellerId && customerId) {
      (async () => {
        try {
          // Resolve seller_code for Stripe metadata
          const _sellerRow = await pgPool.query<{ seller_code: string }>(
            `SELECT seller_code FROM sellers WHERE id = $1 AND status = 'active' LIMIT 1`, [_wbSellerId]
          );
          const _sellerCode = _sellerRow.rows[0]?.seller_code;
          if (!_sellerCode) return;
          const _stripeKey = getStripeKey();
          if (!_stripeKey) return;
          const { default: _StripeC } = await import("stripe");
          const _stripeS = new _StripeC(_stripeKey, { apiVersion: "2026-04-22.dahlia" });
          const _smeta = { seller_id: _sellerCode, seller_attribution: "ref_link" };
          // Update customer metadata
          await _stripeS.customers.update(customerId!, { metadata: _smeta });
          // Update subscription metadata (if any subscription exists on this customer)
          const _activeSubs = await _stripeS.subscriptions.list({ customer: customerId!, status: "all", limit: 5 });
          for (const _sub of _activeSubs.data) {
            if (!(_sub.metadata as Record<string,string>)["addonSub"]) {
              await _stripeS.subscriptions.update(_sub.id, { metadata: _smeta });
            }
          }
        } catch (_smErr) {
          logger.warn({ _smErr, orgId: newOrgId, _wbSellerId }, "[Webhook/activate] Stripe seller metadata update failed (non-fatal)");
        }
      })().catch(() => {});
    }
  } catch (activateErr) {
    await activateClient.query("ROLLBACK").catch(() => {});
    logger.error({ activateErr, orgId, email }, "[Webhook/activate] Transaction rolled back");
    throw activateErr;
  } finally {
    activateClient.release();
  }

  // ── 3b. Normalize Stripe customer metadata to UUID (fire-and-forget) ──────
  // The pre-register flow stamps metadata.orgId = email at customer creation time
  // (before the UUID org exists). Now that we have orgUUID, update the metadata so
  // ESC Step 3 (metadata['orgId']:UUID search) can find this customer on re-subscription.
  if (customerId && orgUUID && orgUUID !== orgId) {
    const _stripeKeyForMeta = getStripeKey();
    if (_stripeKeyForMeta) {
      import("stripe").then(({ default: _StripeClass }) => {
        const _stripeMeta = new _StripeClass(_stripeKeyForMeta, { apiVersion: "2026-04-22.dahlia" });
        return _stripeMeta.customers.update(customerId!, {
          metadata: { orgId: orgUUID, org_id: orgUUID, flowpointOrgId: orgUUID },
        });
      }).then(() => {
        logger.info({ customerId, orgUUID }, "[Webhook/activate] Stripe customer metadata normalized to UUID");
      }).catch((_metaErr: unknown) => {
        logger.warn({ _metaErr, customerId, orgUUID }, "[Webhook/activate] Stripe customer metadata normalization failed (non-fatal)");
      });
    }
  }

  // ── 4. Generate magic link token (24h TTL) ───────────────────────────────
  const magicToken = randomBytes(32).toString("hex");
  const tokenClient = await pgPool.connect();
  try {
    await tokenClient.query(
      `INSERT INTO magic_link_tokens (token, email, expires_at, used)
       VALUES ($1, $2, NOW() + INTERVAL '24 hours', FALSE)
       ON CONFLICT (token) DO NOTHING`,
      [magicToken, email]
    );
  } finally {
    tokenClient.release();
  }

  // ── 5. Send activation magic link email ─────────────────────────────────
  const publicUrl    = process.env["PUBLIC_URL"] || "https://app.flowpoint.pro";
  const magicLinkUrl = `${publicUrl}/login-verify.html?token=${magicToken}`;

  const { mailer: _mailer } = await import("../services/mailer.js").catch((impErr: unknown) => {
    logger.error({ impErr }, "[Webhook/activate] mailer import failed — magic link NOT sent");
    return { mailer: null };
  });
  // Trial signups: skip the activation email and welcome email.
  // sendTrialStartedOnce (triggered by customer.subscription.created) reuses
  // the magic token created above and embeds it directly in
  // "Ton essai FlowPoint est lancé" — the single first-login email.
  if (isTrial) {
    logger.info({ email, orgId }, "[Webhook/activate] Trial signup — activation email skipped; trial-started email carries the magic link");
  } else {
    if (_mailer) {
      const mailResult = await _mailer.sendActivationMagicLink({
        to:          email,
        name:        firstName || email.split("@")[0],
        plan:        selectedPlan,
        magicLinkUrl,
        isTrial,
        // Langue choisie à l'inscription : e-mail d'activation dans la langue du formulaire.
        language: signupRow["language"],
      }).catch((mailErr: unknown) => {
        logger.error({ mailErr, email }, "[Webhook/activate] Failed to send activation magic link email");
        return { ok: false as const, error: String(mailErr) };
      });
      if (mailResult && mailResult.ok) {
        logger.info({ email, orgId, id: (mailResult as { id?: string }).id }, "[Webhook/activate] Activation magic link email sent");
      } else {
        logger.error({ email, orgId, error: (mailResult as { error?: string })?.error ?? "unknown" }, "[Webhook/activate] Activation magic link email NOT delivered");
      }
    } else {
      logger.warn({ email }, "[Webhook/activate] Mailer not available — magic link NOT sent");
    }

    // Welcome email (non-trial only — trial email replaces the welcome for trial signups)
    if (_mailer && newOrgId) {
      const { pool: pgPool } = await import("@workspace/db");
      await pgPool.query(
        `UPDATE organizations
         SET welcome_email_eligible_at = COALESCE(welcome_email_eligible_at, NOW())
         WHERE id = $1`,
        [newOrgId],
      );
      const recipientName = firstName || email.split("@")[0] || "Utilisateur";
      await sendWelcomeOnce(newOrgId, email, recipientName);
    }
  }
}

// ── Invoice shape compatibility ───────────────────────────────────────────
// Stripe API ≥ 2025-03-31.basil moved invoice.subscription and
// invoice.subscription_details to invoice.parent.subscription_details, and a
// line item's price from line.price to line.pricing.price_details.price.
// Read the current shape first, then fall back to the legacy one so older
// events (and endpoints pinned to an older API version) keep working.
export function invoiceSubscriptionDetails(invoice: Record<string, unknown>): {
  subscriptionId: string | null;
  metadata: Record<string, string>;
} {
  const parent  = invoice["parent"] as Record<string, unknown> | null | undefined;
  const current = parent?.["subscription_details"] as Record<string, unknown> | null | undefined;
  const legacy  = invoice["subscription_details"] as Record<string, unknown> | null | undefined;
  const rawSub  = current?.["subscription"] ?? invoice["subscription"] ?? null;
  const subscriptionId = typeof rawSub === "string"
    ? rawSub
    : ((rawSub as { id?: string } | null)?.id ?? null);
  const metadata = (current?.["metadata"] ?? legacy?.["metadata"] ?? {}) as Record<string, string>;
  return { subscriptionId, metadata };
}

export function invoiceLinePriceId(line: Record<string, unknown>): string | null {
  const priceDetails = (line["pricing"] as Record<string, unknown> | null | undefined)?.["price_details"] as Record<string, unknown> | undefined;
  const raw = priceDetails?.["price"] ?? line["price"] ?? null;
  if (typeof raw === "string") return raw;
  const id = (raw as { id?: string } | null)?.id;
  return id ? String(id) : null;
}

// ── Pending-signup activation barrier ─────────────────────────────────────
// For a new pre-registered signup, finalize-checkout creates the Stripe
// subscription BEFORE it commits the canonical UUID organization (FC-4).
// Stripe can deliver customer.subscription.* inside that window, while the
// customer still resolves to the pre-registration key (email, via
// org_settings). The subscription handler writes organizations.id (UUID), so
// instead of failing with 22P02 and depending on a Stripe retry, wait for the
// in-flight activation to commit and use the canonical organizations.id.
// Org and pending signup are read in ONE statement: FC-4 creates the org and
// consumes the signup in the same transaction, so the snapshot is consistent.
const PENDING_ACTIVATION_WAIT_MS = 5000;
const PENDING_ACTIVATION_POLL_MS = 250;

export async function awaitPendingSignupActivation(
  email: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<{ status: "activated"; orgId: string } | { status: "no_pending_signup" } | { status: "timeout" }> {
  const timeoutMs = opts.timeoutMs ?? PENDING_ACTIVATION_WAIT_MS;
  const pollMs    = opts.pollMs    ?? PENDING_ACTIVATION_POLL_MS;
  const { pool: pgPool } = await import("@workspace/db");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await pgPool.query<{ org_id: string | null; pending: boolean }>(
      `SELECT
         (SELECT id::text FROM organizations
           WHERE lower(owner_email) = lower($1) ORDER BY created_at DESC LIMIT 1) AS org_id,
         EXISTS (SELECT 1 FROM pending_signups
           WHERE lower(email) = lower($1) AND consumed_at IS NULL AND expires_at > NOW()) AS pending`,
      [email]
    );
    const row = r.rows[0];
    if (row?.org_id) return { status: "activated", orgId: row.org_id };
    if (!row?.pending) return { status: "no_pending_signup" };
    if (Date.now() >= deadline) return { status: "timeout" };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function handleStripeWebhook(req: Request, res: Response): Promise<void> {
  // #311 (isolation TEST/LIVE) : le mode est celui de la cle ACTIVE (getStripeKey() ne renvoie une
  // cle sk_test_ qu'en mode TEST et JAMAIS de cle LIVE en repli). SEUL le secret de signature de ce
  // mode est essaye, et l'evenement doit porter le livemode correspondant. Aucun traitement sans
  // signature (plus de « mode developpement » ouvert) : cle inconnue ou secret absent => 503, sans ecriture.
  const stripeKey = getStripeKey();
  const configuredMode = /^(sk|rk)_test_/.test(stripeKey) ? "TEST"
    : /^(sk|rk)_live_/.test(stripeKey) ? "LIVE"
    : "UNKNOWN";

  if (configuredMode === "UNKNOWN") {
    logger.error("[Webhook] Stripe key missing or of unknown mode — rejecting");
    res.status(503).json({ error: "Webhook verification unavailable" });
    return;
  }

  const webhookSecret = configuredMode === "TEST"
    ? process.env["STRIPE_TEST_WEBHOOK_SECRET"]
    : process.env["STRIPE_WEBHOOK_SECRET"] || process.env["STRIPE_WEBHOOK_SECRET_RENDER"];

  if (!webhookSecret) {
    logger.error({ mode: configuredMode }, "[Webhook] Mode-specific signing secret missing — rejecting");
    res.status(503).json({ error: "Webhook verification unavailable" });
    return;
  }

  const { default: Stripe } = await import("stripe");
  const stripe = new Stripe(stripeKey, { apiVersion: "2026-04-22.dahlia" });
  const sig = req.headers["stripe-signature"];
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!rawBody) { res.status(400).json({ error: "Raw body required" }); return; }
  if (typeof sig !== "string" || !sig) {
    res.status(400).json({ error: "Stripe signature required" });
    return;
  }

  let event: { type: string; livemode?: boolean; data: { object: Record<string, unknown> } };
  try {
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret) as unknown as typeof event;
  } catch {
    logger.warn({ mode: configuredMode }, "[Webhook] Signature verification failed");
    res.status(400).json({ error: "Webhook signature verification failed" });
    return;
  }

  // La signature prouve l'emetteur, pas le mode : l'evenement doit porter le livemode attendu.
  const expectedLivemode = configuredMode === "LIVE";
  if (typeof event.livemode !== "boolean" || event.livemode !== expectedLivemode) {
    const eventMode = typeof event.livemode === "boolean" ? (event.livemode ? "LIVE" : "TEST") : "MISSING";
    logger.warn({ mode: configuredMode, eventMode }, "[Webhook] Event mode mismatch — rejecting");
    res.status(400).json({ error: "Webhook event mode mismatch" });
    return;
  }

  logger.info({ type: event.type }, "[Webhook] Received Stripe event");
  // `created` (secondes unix) sert de filigrane d'ordonnancement ; absent des
  // payloads de test minimaux, auquel cas la garde laisse passer.
  const _evtCreatedRaw = (event as unknown as { created?: unknown }).created;
  const _evtCreatedUnix = typeof _evtCreatedRaw === "number" ? _evtCreatedRaw : null;
  const obj = event.data.object;

  // ── Resolve orgId from Stripe customer ID → org_settings lookup ───────────
  // P0-1: If orgId cannot be resolved, we log an error and skip all DB writes.
  // We never fall back to "default" for billing-sensitive operations.
  let orgId: string | null = null;
  let resolvedVia = "none";

  try {
    const { pool: pgPool } = await import("@workspace/db");

    // Try 1: customer field → organizations lookup (source de vérité, fallback org_settings)
    const stripeCustomerId = (obj["customer"] as string | undefined) ?? (obj["id"] as string | undefined);
    if (stripeCustomerId && stripeCustomerId.startsWith("cus_")) {
      const resolved = await findOrgByStripeCustomer(stripeCustomerId);
      if (resolved) {
        orgId = resolved;
        resolvedVia = "stripe_customer_id";
      }
    }

    // Try 2: metadata.orgId (set by FlowPoint checkout sessions)
    if (!orgId) {
      const meta = (obj["metadata"] as Record<string, string>) ?? {};
      const metaOrgId = meta["orgId"] ?? meta["org_id"] ?? "";
      if (metaOrgId && metaOrgId !== "default") {
        orgId = metaOrgId;
        resolvedVia = "metadata";
      }
    }

    // Try 3: subscription metadata (invoice snapshot, current or legacy shape)
    const { subscriptionId: _t3SubId, metadata: subMeta } = invoiceSubscriptionDetails(obj);
    if (!orgId && _t3SubId) {
      const subOrgId = subMeta["orgId"] ?? subMeta["org_id"] ?? "";
      if (subOrgId && subOrgId !== "default") {
        orgId = subOrgId;
        resolvedVia = "subscription_metadata";
      }
    }

    // Try 4: pre_register_token in metadata → lookup pending_signups (email = orgId for pre-reg users)
    if (!orgId) {
      const meta4 = (obj["metadata"] as Record<string, string>) ?? {};
      const preRegTok = meta4["pre_register_token"] ?? "";
      if (preRegTok) {
        try {
          const { pool: pgPool4 } = await import("@workspace/db");
          const c4 = await pgPool4.connect();
          try {
            const r4 = await c4.query(
              `SELECT email FROM pending_signups WHERE token = $1 LIMIT 1`,
              [preRegTok]
            );
            if (r4.rows[0]?.email) {
              orgId = r4.rows[0].email;
              resolvedVia = "pre_register_token";
            }
          } finally { c4.release(); }
        } catch { /* non-fatal */ }
      }
    }
  } catch (e) {
    logger.warn({ e }, "[Webhook] org lookup failed");
  }

  // ── Canonicalize: legacy email-shaped orgId → UUID organizations.id ──────
  // Metadata written at checkout time may carry the email as orgId while the
  // activation created a UUID org. Writing plan/status with the email key lands
  // in org_settings only, leaving canonical organizations.plan stale (dashboard
  // then shows the wrong plan). Resolve email → organizations.id here.
  const UUID_RE_WH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (orgId && !UUID_RE_WH.test(orgId)) {
    try {
      const { pool: pgPoolC } = await import("@workspace/db");
      const cc = await pgPoolC.connect();
      try {
        const rc = await cc.query(
          `SELECT id FROM organizations WHERE lower(owner_email) = lower($1) ORDER BY created_at DESC LIMIT 1`,
          [orgId]
        );
        if (rc.rows[0]?.id) {
          logger.info({ from: orgId.includes("@") ? "email" : "non-uuid", to: rc.rows[0].id, resolvedVia }, "[Webhook] orgId canonicalized to organizations.id");
          orgId = String(rc.rows[0].id);
          resolvedVia += "+owner_email_canonicalized";
        }
      } finally { cc.release(); }
    } catch (canonErr) {
      logger.warn({ canonErr }, "[Webhook] orgId canonicalization failed — using raw orgId");
    }
  }

  // ── Subscription event for a signup whose UUID org is still being activated ──
  // See awaitPendingSignupActivation. Resolve canonically BEFORE any UUID query,
  // idempotency claim or write; if activation does not commit in time, answer
  // 503 without touching the DB so the event is delivered again intact.
  if (orgId && !UUID_RE_WH.test(orgId) &&
      (event.type === "customer.subscription.created" || event.type === "customer.subscription.updated")) {
    const activation = await awaitPendingSignupActivation(orgId);
    if (activation.status === "activated") {
      logger.info({ from: orgId.includes("@") ? "email" : "non-uuid", to: activation.orgId, resolvedVia, type: event.type },
        "[Webhook] orgId canonicalized after pending signup activation committed");
      orgId = activation.orgId;
      resolvedVia += "+pending_signup_activation";
    } else if (activation.status === "timeout") {
      logger.error({ type: event.type, eventId: (event as unknown as { id?: string }).id, resolvedVia },
        "[Webhook] canonical organization still pending activation — returning 503, no DB writes performed");
      res.status(503).json({ received: false, error: "Organization activation pending" });
      return;
    }
  }

  if (!orgId) {
    logger.error(
      { type: event.type, obj: { id: obj["id"], customer: obj["customer"] } },
      "[Webhook] Could not resolve orgId — no DB writes performed, event treated as unresolved"
    );
  } else {
    logger.info({ orgId, resolvedVia, type: event.type }, "[Webhook] orgId resolved");
  }

  // ── Idempotency guard — claim-then-finalize, retry-safe ──────────────────
  // Root cause #3 fix: the previous implementation marked an event as processed
  // (INSERT ON CONFLICT DO NOTHING) BEFORE running its entitlement mutations. If a
  // mutation then failed, the row already existed and every Stripe retry was
  // suppressed as a "duplicate", permanently losing the entitlement.
  //
  // New protocol:
  //   1. Claim the event by upserting a row with metadata.status = "processing".
  //      - Fresh event  → status becomes "processing", we proceed.
  //      - Row exists & status = "processed" → a genuinely completed replay:
  //        respond idempotently (no re-mutation), skip the switch.
  //      - Row exists with failed/legacy state → re-claim and reprocess.
  //      - Row exists with a fresh processing lease → do not double-mutate.
  //   2. Run the handler. On success → mark status = "processed".
  //      On throw → mark status = "failed" and return 500 so Stripe retries.
  // Status is recorded WITHOUT any secrets (only status/type/timestamp).
  // Use resolved orgId when available; use '_system_' sentinel for unresolved events
  // (never 'default' — that would shadow real org data)
  const eventId = (event as unknown as { id?: string }).id;
  const idempotencyOrgId = orgId ?? "_system_";
  let idempotencyTracked = false;

  // `extra` sert a inscrire l'intention d'emission AI Lab dans la MEME ecriture que
  // la marque `processed`. Deux ecritures separees pouvaient etre dissociees par un
  // arret du processus : la marque partait, l'intention non, et le jalon devenait
  // perdu ET invisible. Ici, ou les deux existent, ou aucune — et si aucune, Stripe
  // reessaie l'evenement.
  const markEventStatus = async (
    status: "processed" | "failed", extra?: Record<string, unknown>,
  ): Promise<void> => {
    if (!eventId || !idempotencyTracked) return;
    try {
      const { pool: pgPool } = await import("@workspace/db");
      const c = await pgPool.connect();
      try {
        const _evObj = ((event as unknown as { data?: { object?: Record<string, unknown> } }).data?.object) ?? {};
        const _evType = String((event as unknown as { type?: string }).type ?? "");
        const _paid = _evType.startsWith("invoice.") ? Math.floor(Number(_evObj["amount_paid"] ?? 0)) : 0;
        const _montant = status === "processed" && Number.isFinite(_paid) && _paid > 0 ? _paid : 0;
        const _devise = typeof _evObj["currency"] === "string" ? String(_evObj["currency"]).toLowerCase() : "";
        const updated = await c.query(
          `UPDATE billing_events
           SET metadata = jsonb_set(
             COALESCE(metadata, '{}'::jsonb),
             '{status}', to_jsonb($2::text)
           ) || jsonb_build_object('processedAt', to_jsonb(NOW()::text))
             || $3::jsonb,
             amount   = CASE WHEN $4::int > 0 THEN $4::int ELSE amount END,
             currency = CASE WHEN $4::int > 0 AND $5::text <> '' THEN $5::text ELSE currency END
           WHERE stripe_event_id = $1`,
          [eventId, status, JSON.stringify(extra ?? {}), _montant, _devise]
        );
        if (!updated.rowCount) {
          logger.warn({ eventId, eventType: event.type, status }, "[Webhook] Event status was not persisted");
          return;
        }
        logger.info({ eventId, eventType: event.type, status }, "[Webhook] Event status persisted");
      } finally { c.release(); }
    } catch (e) {
      logger.warn({ e, eventId, status }, "[Webhook] Failed to record event status (non-fatal)");
    }
  };

  if (eventId) {
    try {
      const { pool: pgPool } = await import("@workspace/db");
      const idClient = await pgPool.connect();
      try {
        // Claim fresh events, failed attempts, and expired five-minute leases.
        // A live processing lease is deliberately NOT claimed by another
        // delivery: Stripe can send the same event concurrently.
        const claim = await idClient.query<{ status: string | null }>(
          `INSERT INTO billing_events (org_id, type, stripe_event_id, amount, currency, metadata)
           VALUES ($1, $2, $3, 0, 'eur',
             jsonb_build_object('status','processing', 'processingStartedAt', NOW()::text))
           ON CONFLICT (stripe_event_id) DO UPDATE
             SET metadata = COALESCE(billing_events.metadata, '{}'::jsonb)
               || jsonb_build_object('status','processing', 'processingStartedAt', NOW()::text)
             WHERE COALESCE(billing_events.metadata->>'status', '') IN ('', 'failed')
                OR (
                  COALESCE(billing_events.metadata->>'status', '') = 'processing'
                  AND CASE
                    WHEN billing_events.metadata->>'processingStartedAt'
                      ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                    THEN (billing_events.metadata->>'processingStartedAt')::timestamptz
                    ELSE 'epoch'::timestamptz
                  END < NOW() - INTERVAL '5 minutes'
                )
           RETURNING metadata->>'status' AS status`,
          [idempotencyOrgId, event.type, eventId]
        );
        if (claim.rowCount === 0) {
          // A completed event, or a concurrent delivery with a fresh lease.
          // Either way, never run entitlement mutations twice.
          logger.info({ eventId, type: event.type }, "[Webhook] Duplicate or concurrently-processing event — skipping");
          res.json({ received: true, duplicate: true });
          return;
        }
        idempotencyTracked = true;
      } finally {
        idClient.release();
      }
    } catch (e) {
      const pgCode = (e as { code?: string }).code;
      if (pgCode === "42P01") {
        // billing_events table doesn't exist yet (schema gap in production).
        // Fail-open: proceed without idempotency tracking rather than blocking
        // ALL webhooks. The table will be created by the next server restart
        // via init-data-tables self-heal. idempotencyTracked stays false so
        // markEventStatus() no-ops as well.
        logger.warn({ eventId }, "[Webhook] billing_events table missing — proceeding without idempotency (self-heal pending)");
      } else {
        // Without a durable claim, processing could race another webhook worker.
        // Return a retryable error instead of applying a paid entitlement twice.
        logger.error({ e, eventId }, "[Webhook] Idempotency claim failed — returning 500 for safe retry");
        res.status(500).json({ received: false, error: "Webhook idempotency unavailable" });
        return;
      }
    }
  }

  let standaloneAddonReconciled = false;
  let standaloneRefundReview = false;
  let standalonePrepaidReview = false;
  const markPrepaidReview = () => { standalonePrepaidReview = true; };
  try {
  // ── Credits IA : remboursement ──────────────────────────────────────────────
  // Point d'insertion volontairement SEPARE du ledger vendeur (case "charge.refunded"
  // ci-dessous, inchange) : retire les credits IA non consommes correspondant au
  // remboursement. No-op si le paiement n'est pas un achat de credits.
  if (event.type === "charge.refunded" || event.type === "refund.created" || event.type === "refund.updated") {
    // A refund after activation is not equivalent to a failed initial checkout.
    // Identify known standalone purchases from the durable server-owned claim.
    // Partial/late/mixed refunds require reconciliation; never cancel or debit
    // Stripe (or revoke unrelated paid rights) on the basis of the refund alone.
    const rawIntent = obj["payment_intent"];
    const refundIntent = typeof rawIntent === "string" ? rawIntent : (rawIntent as { id?: string } | null)?.id;
    if (refundIntent?.startsWith("pi_") && obj["status"] !== "failed" && obj["status"] !== "canceled") {
      const { pool: claimPool } = await import("@workspace/db");
      // PRIVILEGIE VOLONTAIRE: backend-only claims, before refund org resolution.
      const claimClient = await claimPool.connect();
      try {
        const claim = await claimClient.query(
          "SELECT 1 FROM checkout_subscription_claims WHERE intent_id = $1 AND plan = 'addon_only' LIMIT 1",
          [refundIntent],
        );
        standaloneRefundReview = (claim.rowCount ?? 0) > 0;
      } finally { claimClient.release(); }
      if (standaloneRefundReview) {
        logger.warn("[Webhook] Standalone add-on refund requires entitlement/renewal review");
      }
    }
    const { processAiCreditRefundEvent } = await import("../services/ai-credit-refunds.js");
    const { pool: pgPool } = await import("@workspace/db");
    try {
      await processAiCreditRefundEvent(
        { type: event.type, livemode: event.livemode === true, object: obj },
        {
          pool: pgPool as never,
          getStripe: () => createStripeClient(stripeKey),
          findOrgByCustomer: async (cus) => {
            const o = await findOrgByStripeCustomer(cus);
            return o && UUID_RE_WH.test(o) ? o : null;
          },
        },
      );
    } catch (refundErr) {
      // Degradation controlee : table ai_credit_refunds absente (migration de reconciliation pas encore
      // appliquee). Le reste de l'evenement (registre vendeur, statut) ne doit pas etre bloque ; le remboursement
      // de credits n'est PAS applique et reste rejouable (Stripe > Developpeurs > Evenements > Renvoyer) une fois
      // la table creee. Toute autre erreur reste fatale (500, Stripe relivre).
      if ((refundErr as { code?: string })?.code !== "42P01") throw refundErr;
      logger.error({ AI_CREDIT_REFUNDS_TABLE_MISSING: true, eventId, type: event.type },
        "[Webhook] table ai_credit_refunds ABSENTE — retrait des credits IA non applique (appliquer la migration de reconciliation puis rejouer l'evenement)");
    }
  }
  switch (event.type) {

    case "charge.refunded":
    case "refund.created": {
      // Refund delivery differs by Stripe API/version: charge.refunded carries
      // the charge and refund.created carries the refund. Resolve both through
      // the immutable payment event, then append exactly one refund fact.
      const chargeRefundRows = ((obj["refunds"] as Record<string, unknown> | undefined)?.["data"] as Array<Record<string, unknown>> | undefined) ?? [];
      const chargeObjectId = String(obj["id"] ?? "");
      const chargeId = event.type === "charge.refunded"
        ? (chargeObjectId || null)
        : (obj["charge"] ? String(obj["charge"]) : null);
      const refundRows = event.type === "charge.refunded" && chargeRefundRows.length > 0
        ? chargeRefundRows
        : [obj];
      const { findAttributedPayment, recordRefundAndCommissionReversal } =
        await import("../services/seller-financial-ledger.js");
      for (const refundRow of refundRows) {
        // When chargeRefundRows is empty (Stripe dahlia: refunds not expanded in webhook),
        // refundRow === obj (the charge). refundRow["id"] is then the charge ID, not the
        // refund ID. In that case derive the refund ID from the charge's latest refund.
        const rowId = String(refundRow["id"] ?? "");
        const refundId = rowId.startsWith("re_") ? rowId
          : (chargeId ? `re:${chargeId}:${Date.now()}` : rowId); // synthetic key for idempotency
        const paymentIntentId = refundRow["payment_intent"] ? String(refundRow["payment_intent"]) : (obj["payment_intent"] ? String(obj["payment_intent"]) : null);
        let invoiceId = refundRow["invoice"] ? String(refundRow["invoice"]) : (obj["invoice"] ? String(obj["invoice"]) : null);
        // Dahlia: chargeRefundRows is empty → refundRow === obj (the charge object).
        // obj["amount"] is the total charge amount, NOT the refund amount.
        // Always use obj["amount_refunded"] for partial refund accuracy in that case.
        const amount = Number(
          chargeRefundRows.length === 0 && event.type === "charge.refunded"
            ? obj["amount_refunded"]
            : (refundRow["amount"] ?? (event.type === "charge.refunded" ? obj["amount_refunded"] : 0))
        );
        if (!amount) continue;

        // Dahlia (2026-04-22): charge.invoice / charge.payment_intent absent from payload.
        // Fall back to org-scoped lookup. If we still don't have a real refund ID,
        // fetch it from Stripe (refunds.list is not affected by dahlia changes).
        let realRefundId = refundId;
        if (!realRefundId.startsWith("re_") && chargeId && stripeKey) {
          try {
            const { default: _StripeClient } = await import("stripe");
            const _sClient = new _StripeClient(stripeKey, { apiVersion: "2026-04-22.dahlia" });
            const _refunds = await _sClient.refunds.list({ charge: chargeId, limit: 1 });
            if (_refunds.data[0]) realRefundId = _refunds.data[0].id;
          } catch (e) {
            logger.warn({ chargeId, err: e }, "[Webhook/seller] Could not list refunds for refund ID resolution");
          }
        }

        const payment = await findAttributedPayment({ invoiceId, paymentIntentId, chargeId, orgId });
        if (!payment) {
          logger.info({ refundId: rowId, chargeId, paymentIntentId, invoiceId, orgId }, "[Webhook/seller] Refund is not an attributed plan payment");
          continue;
        }
        await recordRefundAndCommissionReversal({
          payment, refundId: realRefundId, refundAmountCents: amount, currency: payment.currency,
          paymentIntentId, chargeId, sourceEventType: event.type,
        });
      }
      break;
    }

    case "checkout.session.completed": {
      const meta = (obj["metadata"] as Record<string,string>) ?? {};
      // A setup-only TEST recovery session cannot activate or change billing.
      if (meta.source === "test_radar_recovery") break;
      const attribution = lireAttributionFunnel(meta);
      const completedAndPaid =
        (String(obj["status"] ?? "") === "complete" || String(obj["status"] ?? "") === "") &&
        ["paid", "no_payment_required"].includes(String(obj["payment_status"] ?? ""));
      if (attribution && completedAndPaid) {
        void enregistrerEtape({
          etape: "checkout_completed",
          visiteurId: attribution.visiteurId,
          source: attribution.source,
          campagne: attribution.campagne,
          plan: meta["selected_plan"] || meta["plan"] || null,
          orgId: orgId ?? null,
          cleIdempotence: `checkout_completed:${String(obj["id"] ?? "")}`,
        });
      }


      // ── One-time AI credit pack purchase ──────────────────────────────────
      // Public Checkout can combine credits with a plan or recurring add-ons.
      const rawAiCreditsField = meta["ai_credits"] ?? "";
      const packFromField = rawAiCreditsField
        .split(",")
        .map(k => k.trim())
        .find(k => k.startsWith("aiCreditsPack"));
      const aiCreditsOnlyCheckout =
        meta["type"] === "ai_credits" ||
        meta["flowpoint_checkout_type"] === "ai_credits_only";
      if (aiCreditsOnlyCheckout || packFromField) {
        // Verification serveur (voir services/ai-credit-verification.ts) : pack du
        // catalogue, credits et montant RECALCULES (jamais lus des metadata),
        // beneficiaire = proprietaire du customer, statut paye uniquement.
        const sessionId     = String(obj["id"] ?? "");
        const paymentIntent = String(obj["payment_intent"] ?? "");
        // Composition REELLE du panier : lignes Stripe (price id x quantite) rapprochees du
        // catalogue serveur (services/ai-credit-cart.ts). Jamais metadata.pack / credits.
        let verdict: CartVerdict;
        if (obj["payment_status"] !== "paid") {
          verdict = { ok: false, code: "not_paid", detail: `payment_status ${String(obj["payment_status"])}` };
        } else {
          try {
            const stripeCli = await createStripeClient(stripeKey);
            const lineItems = await fetchSessionLineItems(stripeCli, sessionId);
            verdict = resolveAiCreditsFromLineItems({
              paymentStatus: obj["payment_status"], livemode: event.livemode === true, lineItems,
              amountTotal: obj["amount_total"], currency: obj["currency"],
              creditsOnly: aiCreditsOnlyCheckout, metadata: meta,
            });
          } catch (lineErr) {
            // Stripe indisponible : composition non prouvee. Credits seuls => 500 (Stripe relivre) ;
            // panier combine => journalise (revue/rejeu manuel), l'abonnement n'est pas bloque.
            if (aiCreditsOnlyCheckout) throw lineErr;
            verdict = { ok: false, code: "line_items_unavailable", detail: "lignes Stripe illisibles" };
          }
        }
        let rejection: { code: string; detail: string } | null = verdict.ok ? null : verdict;
        let creditOrgId: string | null = null;
        if (!rejection) {
          rejection = await rejectIfObjectModeMismatch(obj, event.livemode);
        }
        if (!rejection) {
          const { pool: pgPool } = await import("@workspace/db");
          const ben = await verifyAiCreditBeneficiary(pgPool as never, {
            resolvedOrgId: orgId, resolvedVia,
            hasCustomer: typeof obj["customer"] === "string" && String(obj["customer"]).startsWith("cus_"),
            metadata: meta, requireMetadataOrg: aiCreditsOnlyCheckout,
          });
          if (ben.ok) creditOrgId = ben.orgId; else rejection = ben;
        }
        if (rejection?.code === "not_paid") {
          // Session non payee (ex. paiement differe) : rien a crediter, ce n'est pas une anomalie.
          logger.info({ sessionId }, "[Webhook] AI credits not credited — Checkout session is not paid");
          if (aiCreditsOnlyCheckout) break;
        } else if (rejection || !verdict.ok || !creditOrgId) {
          const code = rejection?.code ?? "rejected";
          logger.error({ AI_CREDITS_REJECTED: true, code, detail: rejection?.detail, eventId, sessionId, orgId, resolvedVia },
            "[Webhook] AI credits purchase REJECTED — credits NOT credited (needs review/replay)");
          if (aiCreditsOnlyCheckout) {
            // Rien n'est cree : l'evenement reste rejouable (Stripe reessaie, ou rejeu manuel).
            await markEventStatus("failed", { aiCreditsRejected: code });
            res.status(422).json({ received: false, error: "ai_credits_verification_failed", code });
            return;
          }
          // Session combinee : ne pas bloquer l'activation de l'abonnement ci-dessous.
        } else {
          if (verdict.metadataCreditsMismatch) {
            logger.warn({ eventId, sessionId, credits: verdict.credits }, "[Webhook] metadata.credits differs from catalogue — catalogue value used");
          }
          try {
            const { pool: pgPool } = await import("@workspace/db");
            // Deterministic id keyed on the Stripe session → idempotent on webhook replays
            const credited = await recordAiCreditPurchase(pgPool as never, {
              id: `acp_${sessionId}`, orgId: creditOrgId, pack: verdict.pack, credits: verdict.credits,
              amountCents: verdict.amountCents, sessionId, paymentIntent,
            });
            if (credited) {
              store.broadcast({ type: "ai:credits_added", pack: verdict.pack, credits: verdict.credits }, creditOrgId);
              logger.info({ pack: verdict.pack, credits: verdict.credits, orgId: creditOrgId }, "[Webhook] AI credits credited to org");
            } else {
              logger.info({ sessionId, paymentIntent }, "[Webhook] AI credits already credited for this purchase — skipped");
            }
          } catch (e) {
            logger.error({ e, orgId }, "[Webhook] Failed to credit AI credits to org");
            throw e;
          }
        }
        // Credit-only sessions have no subscription work below. Combined
        // sessions must continue so the subscription/add-on webhook logic runs.
        if (aiCreditsOnlyCheckout) break;
      }

      // ── Subscription checkout ──────────────────────────────────────────────
      // Hosted public Checkout writes `selected_plan`; `plan` is retained for
      // legacy sessions. Honor the current key first.
      const plan     = meta["selected_plan"] || meta["plan"] || "";
      const planNorm = plan.toLowerCase();
      // Add-on and credit purchases never touch the main plan subscription.
      const sessionMode = String(obj["mode"] ?? "");
      const isPlanCheckout = ["standard","pro","ultra"].includes(planNorm) &&
        !String(meta["addonKey"] ?? "").trim() &&
        meta["flowpoint_checkout_type"] !== "addon_only" &&
        (!sessionMode || sessionMode === "subscription");

      if (!orgId) {
        logger.error({ plan: planNorm, sessionId: obj["id"] }, "[Webhook] checkout.session.completed: orgId unresolved — subscription state NOT persisted");
        break;
      }

      const customerId = obj["customer"] ? String(obj["customer"]) : undefined;

      // ── Safety net: eagerly link stripe_customer_id so findOrgByStripeCustomer ──
      // works on subsequent webhook events even if this handler errors later.
      // Fire-and-forget; never blocks the main flow.
      if (customerId && orgId && UUID_RE_WH.test(orgId)) {
        persistOrgData(orgId, { stripeCustomerId: customerId }).catch(e =>
          logger.warn({ e, orgId, customerId }, "[Webhook] Safety stripe_customer_id link failed (non-blocking)")
        );
      }

      // ── ONE_CUSTOMER_INVARIANT: anchor Customer in pending_signups ────────────
      // checkout-session endpoint no longer pre-creates a Customer before payment.
      // For new signups, Stripe creates the Customer on first successful payment.
      // We anchor it here — the FIRST place we learn the Customer ID — so that
      // any subsequent checkout attempt for the same email reuses this Customer.
      const preRegTokenFromMeta = meta["pre_register_token"] ?? "";
      if (customerId && preRegTokenFromMeta) {
        (async () => {
          try {
            const { pool: _anchorPool } = await import("@workspace/db");
            await _anchorPool.query(
              `UPDATE pending_signups SET stripe_customer_id = $1
               WHERE token = $2 AND (stripe_customer_id IS NULL OR stripe_customer_id = '')`,
              [customerId, preRegTokenFromMeta]
            );
            logger.info(
              { customerId, preRegToken: preRegTokenFromMeta },
              "[Webhook] checkout.session.completed: Customer anchored in pending_signups"
            );
          } catch (_anchorErr) {
            logger.warn({ _anchorErr, customerId, preRegToken: preRegTokenFromMeta },
              "[Webhook] Failed to anchor Customer in pending_signups (non-blocking)");
          }
        })().catch(() => {});
      }

      // ── New signup flow: activate account + send magic link after Stripe validates ──
      const preRegToken  = preRegTokenFromMeta;
      const selectedPlan = meta["selected_plan"] || planNorm || "standard";
      let isTrial        = meta["trial_plan"] === "true";

      // ── P0 backstop: detect and auto-cancel duplicate subscriptions ──────────
      // Fires when finalize-checkout's guard missed a race (e.g., two checkout
      // sessions created before either subscription existed, both completing later).
      //
      // PLAN-TIER DECISION (fixes scenario L — reversed event order):
      //   • If the new sub is a HIGHER plan than all conflicts → the new checkout is
      //     the intentional one (user moved to a better plan); cancel the lower-plan
      //     conflicts and let activation run for the new sub.
      //   • Otherwise → cancel the new sub (conservative: first-to-activate wins).
      //
      // Upgrade/downgrade path (billing/upgrade) uses stripe.subscriptions.update()
      // and never triggers checkout.session.completed, so this backstop cannot
      // interfere with dashboard plan changes.
      const _rawNewSub = obj["subscription"];
      const _newSubId = typeof _rawNewSub === "string"
        ? _rawNewSub
        : (_rawNewSub && typeof _rawNewSub === "object" && typeof (_rawNewSub as { id?: unknown }).id === "string"
          ? String((_rawNewSub as { id: string }).id)
          : undefined);
      let _isDuplicateSub = false;
      if (isPlanCheckout && _newSubId && customerId && stripeKey) {
        try {
          const _bsStripe  = await createStripeClient(stripeKey);
          const _bsAllSubs = await _bsStripe.subscriptions.list({ customer: customerId, status: "all", limit: 10 });
          type _BsSub = { id: string; status: string; cancel_at_period_end: boolean; metadata?: Record<string, string> };
          const _bsConflicts = (_bsAllSubs.data as _BsSub[]).filter(
            (s) => s.id !== _newSubId && (s.status === "active" || s.status === "trialing") && !s.cancel_at_period_end
          );
          if (_bsConflicts.length > 0) {
            // Plan-tier map: higher number = higher plan
            const _BS_TIER: Record<string, number> = { standard: 1, pro: 2, ultra: 3 };
            const _bsNewTier       = _BS_TIER[planNorm] ?? 0;
            const _bsMaxConflTier  = Math.max(..._bsConflicts.map(s => _BS_TIER[(s.metadata?.["plan"] ?? "").toLowerCase()] ?? 0), 0);
            // If new sub is strictly higher plan → it is the legitimate one, cancel conflicts
            // Otherwise → new sub is duplicate, cancel it
            const _bsCancelNew    = _bsNewTier <= _bsMaxConflTier;
            const _bsSubsToCancel = _bsCancelNew ? [_newSubId] : _bsConflicts.map(s => s.id);
            logger.error(
              {
                newSubId:        _newSubId,
                newPlan:         planNorm,
                newTier:         _bsNewTier,
                conflictSubIds:  _bsConflicts.map(s => s.id),
                maxConflTier:    _bsMaxConflTier,
                decision:        _bsCancelNew ? "cancel_new_sub" : "cancel_conflicts",
                customerId,
                orgId,
              },
              "[Webhook][P0] DUPLICATE SUBSCRIPTION DETECTED"
            );
            // Helper: cancel a subscription and refund its first paid invoice
            const _bsCancelAndRefund = async (subId: string): Promise<void> => {
              await _bsStripe.subscriptions.cancel(subId, { prorate: false });
              type _BsInv = { id: string; amount_paid: number; payment_intent?: unknown; charge?: unknown };
              const _bsInvs = await _bsStripe.invoices.list({ subscription: subId, limit: 3 });
              for (const _bsInv of (_bsInvs.data as _BsInv[])) {
                if (_bsInv.amount_paid <= 0) continue;
                const _bsPiId = typeof _bsInv.payment_intent === "string" ? _bsInv.payment_intent : null;
                const _bsChId = !_bsPiId && typeof _bsInv.charge === "string" ? _bsInv.charge : null;
                if (_bsPiId) {
                  await _bsStripe.refunds.create({ payment_intent: _bsPiId });
                  logger.info({ subId, invoiceId: _bsInv.id, piId: _bsPiId, amount: _bsInv.amount_paid },
                    "[Webhook][P0] Refund issued (via payment_intent)");
                } else if (_bsChId) {
                  await _bsStripe.refunds.create({ charge: _bsChId });
                  logger.info({ subId, invoiceId: _bsInv.id, chargeId: _bsChId, amount: _bsInv.amount_paid },
                    "[Webhook][P0] Refund issued (via charge)");
                } else {
                  logger.error({ subId, invoiceId: _bsInv.id, amount: _bsInv.amount_paid },
                    "[Webhook][P0] Could not auto-refund — no payment_intent or charge on invoice");
                }
                break;
              }
            };
            for (const _subToCancel of _bsSubsToCancel) {
              await _bsCancelAndRefund(_subToCancel).catch(err =>
                logger.error({ err, _subToCancel }, "[Webhook][P0] cancel+refund threw")
              );
            }
            // If we canceled the new sub → it's a duplicate, skip activation.
            // If we canceled the conflicts → new sub is legitimate, let activation run.
            _isDuplicateSub = _bsCancelNew;
          }
        } catch (_bsErr) {
          logger.error({ _bsErr, customerId, _newSubId },
            "[Webhook][P0] Duplicate sub backstop guard threw — proceeding with activation anyway");
        }
      }

      if (!_isDuplicateSub && preRegToken && orgId) {
        if (!_newSubId || !stripeKey) {
          throw new Error("checkout.session.completed signup is missing a confirmed Stripe subscription");
        }
        const activationStripe = await createStripeClient(stripeKey);
        const activationSubscription = await activationStripe.subscriptions.retrieve(_newSubId);
        if (!["active", "trialing"].includes(activationSubscription.status)) {
          throw new Error(
            `checkout.session.completed signup subscription is not active: ${activationSubscription.status}`,
          );
        }
        isTrial = activationSubscription.status === "trialing";
        const activationTrialEndsAt =
          isTrial && typeof activationSubscription.trial_end === "number"
            ? new Date(activationSubscription.trial_end * 1000)
            : null;
        if (isTrial && !activationTrialEndsAt) {
          throw new Error("checkout.session.completed trial subscription returned no trial_end");
        }
        await activateNewSignup({
          preRegToken,
          orgId,
          customerId,
          subscriptionId: activationSubscription.id,
          selectedPlan,
          isTrial,
          trialEndsAt: activationTrialEndsAt,
        });
      }

      // P0-1: pass explicit orgId — never defaults to "default"
      // Bug-1 fix: persist plan immediately from session.metadata.plan when valid,
      // rather than waiting for the subscription.created/updated webhook.
      // ── P0-8: write all four coherent fields — customer, subscription, status, plan ──
      // stripeSubscriptionId MUST be persisted here (from session.subscription) so
      // organizations never holds an old canceled sub ID after a new checkout completes.
      // Without this, a delayed subscription.created webhook for an older sub could
      // overwrite the correct subscription ID before the new one arrives.
      const persistPayload: Parameters<typeof persistSubscriptionMeta>[0] = {
        orgId,
        stripeCustomerId: customerId,
        ...(isPlanCheckout ? { subscriptionStatus: "active" } : {}),
        ...(isPlanCheckout && _newSubId ? { stripeSubscriptionId: _newSubId } : {}),
      };
      if (isPlanCheckout) {
        persistPayload.plan = planNorm;
      }
      await persistSubscriptionMeta(persistPayload);

      if (isPlanCheckout) {
        store.broadcastPlanUpdate(planNorm, orgId);
        // Provision plan-bundled add-ons immediately at checkout so the subscriber
        // can access their features without waiting for the subscription.created event.
        const { provisionPlanAddons } = await import("../services/addons-service.js");
        provisionPlanAddons(planNorm, orgId).catch(err =>
          logger.warn({ err, planNorm, orgId }, "[Webhook] provisionPlanAddons failed on checkout.session.completed")
        );
      }

      // ── Root cause #2 fix: authoritative add-on activation on paid checkout ──
      // public-billing records the recurring add-ons the customer selected and is
      // billed for now in metadata.immediate_addons (comma-separated add-on keys;
      // AI-credit packs and plan-bundled add-ons are intentionally excluded there).
      // Previously these were only activated later by customer.subscription.created,
      // so a missed/late subscription event left a paid add-on inactive. Activate
      // them here — but only after Stripe confirms this is a *completed & paid*
      // Checkout (status=complete AND payment_status in paid/no_payment_required)
      // so we never grant entitlement for an unpaid session. Idempotent: activateAddon
      // upserts, and the reconcile path never revokes what a live subscription still has.
      {
        const sessionStatus  = String(obj["status"] ?? "");
        const paymentStatus  = String(obj["payment_status"] ?? "");
        const paidOrTrial    = paymentStatus === "paid" || paymentStatus === "no_payment_required";
        const completed      = sessionStatus === "" || sessionStatus === "complete"; // "" tolerates minimal test fixtures
        const immediateAddonKeys = (meta["immediate_addons"] ?? "")
          .split(",")
          .map(k => k.trim())
          .filter(Boolean)
          // Only recurring flag/qty add-ons that carry a Stripe price ID.
          .filter(k => (FLAG_ADDONS.has(k) || QTY_ADDONS.has(k)));

        if (immediateAddonKeys.length > 0 && completed && paidOrTrial) {
          const { activateAddon } = await import("../services/addons-service.js");
          for (const key of immediateAddonKeys) {
            const activated = await activateAddon(key, orgId);
            if (!activated) {
              throw new Error(`Failed to activate immediate add-on '${key}' for org '${orgId}'`);
            }
          }
          logger.info({ orgId, immediateAddonKeys, paymentStatus, sessionStatus },
            "[Webhook] Immediate recurring add-ons activated from completed paid checkout");
        } else if (immediateAddonKeys.length > 0) {
          logger.info({ orgId, immediateAddonKeys, paymentStatus, sessionStatus },
            "[Webhook] Immediate add-ons NOT activated — checkout not completed/paid");
        }
      }

      // ── Direct /billing/addon-checkout path ──────────────────────────────────
      // These sessions store addonKey + quantity in session-level metadata (not
      // in immediate_addons) and always use mode=subscription.  The
      // customer.subscription.created event also activates via
      // persistAddonsFromSubscription, but only if getAddonForPriceId() can map
      // the price ID.  Activate here too (idempotent upsert) so a missing
      // env-var price mapping never silently drops a paid add-on.
      {
        const directAddonKey  = String(meta["addonKey"]  ?? "").trim();
        const directAddonQty  = Math.max(1, parseInt(String(meta["quantity"] ?? "1"), 10));
        const sessionComplete = (String(obj["status"] ?? "") === "complete" || String(obj["status"] ?? "") === "");
        const paymentOk       = (String(obj["payment_status"] ?? "") === "paid" ||
                                 String(obj["payment_status"] ?? "") === "no_payment_required");
        if (directAddonKey && (FLAG_ADDONS.has(directAddonKey) || QTY_ADDONS.has(directAddonKey))
            && sessionComplete && paymentOk) {
          try {
            const { activateAddon } = await import("../services/addons-service.js");
            const activated = await activateAddon(directAddonKey, orgId, directAddonQty);
            if (!activated) {
              logger.warn({ directAddonKey, orgId, directAddonQty },
                "[Webhook] Direct addon-checkout activation returned false — addon may already be active or unknown");
            } else {
              logger.info({ directAddonKey, orgId, directAddonQty },
                "[Webhook] Direct addon-checkout: add-on activated from checkout.session.completed");
            }
          } catch (dErr) {
            logger.error({ dErr, directAddonKey, orgId },
              "[Webhook] Direct addon-checkout activation threw — add-on activation will be retried by subscription.created");
          }
        }
      }

      logger.info({ plan: planNorm, orgId }, "[Webhook] Checkout session completed");
      break;
    }

    // ── Intent reussi du parcours checkout-payment.html (onglet ferme ou non) ──
    // Arbitrage #390 x #410 : le SetupIntent (essai a 0 EUR) ne suffit JAMAIS a
    // activer un compte « seul » : la branche commune ci-dessous cree d'abord la
    // souscription Stripe REELLE (A-09, services/signup-subscription.ts, cle
    // d'idempotence partagee avec finalize-checkout), et l'organisation ne devient
    // `trialing` qu'avec elle — sinon `pending_billing`, non premium. C'est le
    // contrat de #410 (« souscription avant activation ») applique aussi a l'essai
    // dont l'onglet a ete ferme, que #410 laissait sans compte ni souscription.
    // Le PaymentIntent reussi (paiement prouve) ancre en plus le Customer apres
    // confirmation (#410, ensurePendingSignupStripeCustomer). Les erreurs sont
    // attendues (await) : evenement `failed` + 500, Stripe relivre.
    case "setup_intent.succeeded":
    case "payment_intent.succeeded": {
      const piMeta = (obj["metadata"] as Record<string, string>) ?? {};
      // Card consent is not a payment or entitlement. Only the authenticated
      // TEST recovery return can verify the original payment and renewal.
      if (piMeta.source === "test_radar_recovery") break;
      const intentAttribution = lireAttributionFunnel(piMeta);
      if (intentAttribution && event.type === "payment_intent.succeeded") {
        void enregistrerEtape({
          etape: "checkout_completed",
          visiteurId: intentAttribution.visiteurId,
          source: intentAttribution.source,
          campagne: intentAttribution.campagne,
          plan: piMeta["plan"] ?? piMeta["selected_plan"] ?? null,
          orgId: orgId ?? piMeta["orgId"] ?? null,
          cleIdempotence: `checkout_completed:${String(obj["id"] ?? "")}`,
        });
      }

      // ── In-app AI credit pack purchase (PaymentElement modal, no redirect) ──
      if (piMeta["type"] === "ai_credits") {
        const piId = String(obj["id"] ?? "");
        let rejection: { code: string; detail: string } | null = null;
        if (event.type !== "payment_intent.succeeded") {
          rejection = { code: "not_a_payment_intent", detail: `type ${event.type}` };
        }
        const verdict = resolveAiCreditPurchase({
          kind: "payment_intent",
          status: obj["status"],
          metadata: piMeta,
          paidAmountMinor: obj["amount_received"],
          currency: obj["currency"],
          checkAmount: true,
        });
        if (!rejection && !verdict.ok) rejection = verdict;
        if (!rejection) rejection = await rejectIfObjectModeMismatch(obj, event.livemode);
        let creditOrgId: string | null = null;
        if (!rejection) {
          const { pool: pgPool } = await import("@workspace/db");
          const ben = await verifyAiCreditBeneficiary(pgPool as never, {
            resolvedOrgId: orgId, resolvedVia,
            hasCustomer: typeof obj["customer"] === "string" && String(obj["customer"]).startsWith("cus_"),
            metadata: piMeta, requireMetadataOrg: true,
          });
          if (ben.ok) creditOrgId = ben.orgId; else rejection = ben;
        }
        if (rejection || !verdict.ok || !creditOrgId || !piId) {
          const code = rejection?.code ?? "rejected";
          logger.error({ AI_CREDITS_REJECTED: true, code, detail: rejection?.detail, eventId, piId, orgId, resolvedVia },
            "[Webhook] AI credits PaymentIntent REJECTED — credits NOT credited (needs review/replay)");
          await markEventStatus("failed", { aiCreditsRejected: code });
          res.status(422).json({ received: false, error: "ai_credits_verification_failed", code });
          return;
        }
        if (verdict.metadataCreditsMismatch) {
          logger.warn({ eventId, piId, credits: verdict.credits }, "[Webhook] metadata.credits differs from catalogue — catalogue value used");
        }
        try {
          const { pool: pgPool } = await import("@workspace/db");
          // Deterministic id keyed on the PaymentIntent → idempotent on retries
          const credited = await recordAiCreditPurchase(pgPool as never, {
            id: `acp_pi_${piId}`, orgId: creditOrgId, pack: verdict.pack, credits: verdict.credits,
            amountCents: verdict.amountCents, sessionId: "", paymentIntent: piId,
          });
          if (credited) {
            store.broadcast({ type: "ai:credits_added", pack: verdict.pack, credits: verdict.credits }, creditOrgId);
            logger.info({ pack: verdict.pack, credits: verdict.credits, orgId: creditOrgId }, "[Webhook] AI credits credited (payment_intent flow)");
          } else {
            logger.info({ piId }, "[Webhook] AI credits already credited for this purchase — skipped");
          }
        } catch (e) {
          // Relance : un echec DB ne doit pas marquer l'evenement traite (credits perdus).
          logger.error({ e, orgId: creditOrgId }, "[Webhook] Failed to credit AI credits (payment_intent flow)");
          throw e;
        }
        break;
      }

      // Standalone add-ons: exactly the same paid-intent path as finalize-checkout.
      // No direct grant from a SetupIntent or mutable browser basket.
      if (piMeta.source === "checkout_payment" && (piMeta.plan ?? "") === "" && !piMeta.pre_register_token) {
        if (event.type !== "payment_intent.succeeded") break;
        try {
          const selected = readIntentAddons(piMeta);
          if (!hasRecurringIntentAddons(selected)) break;
          if (!orgId) throw new AddonReconciliationError("addon_organization_missing");
          const args = { stripe: await createStripeClient(stripeKey), stripeKey, intentId: String(obj["id"] ?? ""), orgId };
          const verified = await verifyStandaloneAddonPayment(args);
          // Mixed carts credit the one-time packs with the same ledger key as
          // finalize, after verification of the full amount and beneficiary.
          if (verified.quote.lines.some(line => line.interval === "one_time" && !line.includedInPlan)) {
            const verdict = resolveAiCreditsFromPaymentIntentCart({
              status: verified.pi.status, metadata: verified.pi.metadata,
              amountReceived: verified.pi.amount_received, currency: verified.pi.currency,
            });
            if (!verdict.ok) throw new AddonReconciliationError("addon_mixed_credit_verification_failed");
            const { pool: pgPool } = await import("@workspace/db");
            const credited = await recordAiCreditPurchase(pgPool as never, {
              id: `acp_pi_${args.intentId}`, orgId, pack: verdict.pack, credits: verdict.credits,
              amountCents: verdict.amountCents, sessionId: "", paymentIntent: args.intentId,
            });
            if (credited) store.broadcast({ type: "ai:credits_added", pack: verdict.pack, credits: verdict.credits }, orgId);
          }
          await reconcileStandaloneAddonPayment(args, verified);
          standaloneAddonReconciled = true;
        } catch (err) {
          const code = err instanceof AddonReconciliationError ? err.code : "addon_provider_unavailable";
          logger.error({ code }, "[Webhook] addon reconciliation_required");
          await markEventStatus("failed", { reconciliation_required: true, code });
          res.status(503).json({ received: false, error: "addon_reconciliation_required", code });
          return;
        }
        break;
      }

      // A0 — Closed-tab addon recovery: activate recurring add-ons for authenticated
      // users who paid but never reached finalize-checkout (browser closed, 3DS in
      // another tab, connection lost). The PaymentIntent carries orgId + addons in
      // metadata so we can attribute and activate without a browser callback.
      const piAddonsRaw  = piMeta["addons"]  ?? "";
      const piMetaOrgId  = piMeta["orgId"]   ?? piMeta["org_id"] ?? orgId ?? null;
      const piPreRegToken = piMeta["pre_register_token"] ?? "";

      if (event.type === "payment_intent.succeeded" && piMeta["plan"] && !piPreRegToken && piMetaOrgId && piAddonsRaw && piAddonsRaw !== "{}" && piAddonsRaw !== "null") {
        try {
          const piAddons = JSON.parse(piAddonsRaw) as Record<string, unknown>;
          const addonEntries = Object.entries(piAddons).filter(([, v]) => v === true || (typeof v === "number" && v > 0));
          const AI_CR_KEYS = new Set(["aiCreditsPack50k", "aiCreditsPack200k", "aiCreditsPack500k"]);
          const recurringEntries = addonEntries.filter(([k]) => !AI_CR_KEYS.has(k));

          if (recurringEntries.length > 0) {
            const piId = String(obj["id"] ?? "");
            // Idempotency: use a DB flag keyed on the PI id to prevent double-activation
            const { pool: pgPool } = await import("@workspace/db");
            // Idempotency: check a dedicated table or a known webhook event key.
            // We use the activity_log pattern: if this PI id already appears as
            // a webhook-sourced activation, skip. Use pool query for raw SQL.
            const idempClient = await pgPool.connect();
            let alreadyActivated = false;
            try {
              // Use a simple approach: check if the PI id is stored in activity_log
              const idempCheck = await idempClient.query<{ count: string }>(
                `SELECT COUNT(*) as count FROM activity_log WHERE org_id = $1 AND metadata->>'pi_id' = $2 AND action_key = 'addon.webhook_activated' LIMIT 1`,
                [piMetaOrgId, piId]
              );
              alreadyActivated = parseInt(idempCheck.rows[0]?.count ?? "0", 10) > 0;
            } catch (_) { /* table may not exist — proceed without idempotency check */ }
            finally { idempClient.release(); }

            if (!alreadyActivated) {
              // ── Tenant binding verification ──────────────────────────────────────
              // The PI metadata.orgId must map to a canonical org in organizations.
              // Never upsert an org just to satisfy the FK — fail loudly so Stripe retries.
              const { pool: _pgPool_a0 } = await import("@workspace/db");
              const _a0c = await _pgPool_a0.connect();
              const _UUID_RE_A0 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
              let _canonicalOrgId: string | null = null;
              try {
                if (_UUID_RE_A0.test(piMetaOrgId)) {
                  const _r = await _a0c.query<{ id: string }>(
                    `SELECT id::text FROM organizations WHERE id = $1::uuid LIMIT 1`,
                    [piMetaOrgId]
                  );
                  _canonicalOrgId = _r.rows[0]?.id ?? null;
                } else {
                  const _r = await _a0c.query<{ id: string }>(
                    `SELECT id::text FROM organizations WHERE owner_email = $1 LIMIT 1`,
                    [piMetaOrgId]
                  );
                  _canonicalOrgId = _r.rows[0]?.id ?? null;
                }
              } finally { _a0c.release(); }

              const _evtId_a0 = (event as unknown as { id?: string }).id ?? "unknown";
              if (!_canonicalOrgId) {
                logger.error({
                  ADDON_ACTIVATION_FAILED: true,
                  eventId: _evtId_a0,
                  piId,
                  orgId: piMetaOrgId,
                  addonKeys: recurringEntries.map(([k]) => k),
                  reason: "org_not_in_organizations",
                }, "[Webhook] ADDON_ACTIVATION_FAILED — orgId not found in organizations; will retry");
                throw new Error(`ADDON_ACTIVATION_FAILED: org ${piMetaOrgId} not in organizations`);
              }

              const { activateAddon } = await import("../services/addons-service.js");
              const _failedKeys: string[] = [];
              for (const [key, val] of recurringEntries) {
                const qty = typeof val === "number" ? val : 1;
                try {
                  await activateAddon(key, _canonicalOrgId, qty);
                  logger.info({ key, qty, orgId: _canonicalOrgId, piId }, "[Webhook] Recurring add-on activated from PI metadata (closed-tab recovery)");
                } catch (activateErr) {
                  _failedKeys.push(key);
                  logger.error({
                    ADDON_ACTIVATION_FAILED: true,
                    eventId: _evtId_a0,
                    piId,
                    orgId: _canonicalOrgId,
                    addonKey: key,
                    qty,
                    err: activateErr instanceof Error ? activateErr.message : String(activateErr),
                  }, "[Webhook] ADDON_ACTIVATION_FAILED — DB error during activateAddon");
                }
              }
              if (_failedKeys.length > 0) {
                throw new Error(`ADDON_ACTIVATION_FAILED: [${_failedKeys.join(",")}] for org ${_canonicalOrgId}`);
              }
              store.broadcast({ type: "billing:addons_updated" }, _canonicalOrgId);
            } else {
              logger.info({ orgId: piMetaOrgId, piId }, "[Webhook] PI addon activation already done — skipping");
            }
          }
        } catch (piAddonErr) {
          const _isActivationFail = piAddonErr instanceof Error && piAddonErr.message.startsWith("ADDON_ACTIVATION_FAILED");
          if (_isActivationFail) {
            throw piAddonErr;
          }
          logger.error({ piAddonErr, orgId: piMetaOrgId }, "[Webhook] Failed to parse/activate add-ons from PI metadata");
        }
        // Fall through to handle pre_register_token if present (new signup may also buy addons)
      }

      if (!piPreRegToken) {
        // Not a new-signup intent and addons already handled above — nothing more to do
        logger.info({ type: event.type, orgId: piMetaOrgId }, "[Webhook] PI processed (no pre_register_token)");
        break;
      }

      // Derive orgId from pending_signups (email = orgId in FlowPoint)
      let piOrgId: string | null = orgId; // may already be set if customer was linked
      if (!piOrgId) {
        try {
          const { pool: pgPool } = await import("@workspace/db");
          const lookupClient = await pgPool.connect();
          try {
            const r = await lookupClient.query<{ email: string }>(
              `SELECT email FROM pending_signups WHERE token = $1 AND expires_at > NOW() LIMIT 1`,
              [piPreRegToken]
            );
            if (r.rows[0]?.email) piOrgId = r.rows[0].email;
          } finally { lookupClient.release(); }
        } catch (e) {
          logger.warn({ e, type: event.type }, "[Webhook] Failed to look up orgId from pending_signups");
        }
      }

      if (!piOrgId) {
        logger.error({ type: event.type, piPreRegToken }, "[Webhook] Could not resolve orgId for new-signup intent — activation skipped");
        break;
      }

      const piPlan    = piMeta["plan"] ?? "standard";
      // For setup_intent (0€ plan-only) always trial; for payment_intent also trial (add-ons don't count)
      const piSelectedPlan = piPlan || "standard";

      // Pass the actual Stripe customer ID so activateNewSignup can anchor it to
      // organizations.stripe_customer_id immediately. Previously this was undefined,
      // which left the column NULL and forced ESC to create a duplicate customer on
      // re-subscription (P0 pre-register customer reuse bug).
      let _piCustomerId = obj["customer"] ? String(obj["customer"]) : undefined;

      // ── A-09 — la souscription d'essai est creee ICI, sans navigateur ────────
      // Avant : seul finalize-checkout (onglet ouvert) creait l'abonnement Stripe,
      // alors que cette branche passait deja l'organisation en `trialing` +14 j.
      // Onglet ferme apres confirmSetup (3DS, mobile, coupure) = essai sans
      // abonnement, donc aucun prelevement a J+14. Desormais : meme creation que
      // finalize (services/signup-subscription.ts, cle d'idempotence partagee,
      // jamais de doublon), AVANT l'activation, et SANS `.catch` : toute erreur
      // Stripe/DB remonte au catch general -> evenement `failed` + HTTP 500 ->
      // Stripe renvoie l'evenement. L'organisation ne devient `trialing` qu'avec
      // une souscription connue.
      const { provisionSubscriptionFromIntent } = await import("../services/signup-subscription.js");
      const _piStripe = await createStripeClient(stripeKey);

      // #410 — un intent reussi (PaymentIntent paye OU SetupIntent de l'essai a
      // 0 EUR) DOIT porter un moyen de paiement (sinon erreur -> 500, relivraison),
      // et le Customer de l'inscription est resolu/cree APRES confirmation, sous
      // verrou de la ligne pending_signups (convergence webhook/finalize sur un
      // seul Customer, cle d'idempotence Stripe derivee du jeton). Depuis #410 le
      // checkout ne cree plus de Customer avant confirmation : sans cette etape,
      // un essai dont l'onglet est ferme n'aurait aucun Customer, donc aucune
      // souscription (A-09 incomplet).
      let _piResolvedCustomerId: string | null = null;
      {
        const paymentMethodId =
          typeof obj["payment_method"] === "string"
            ? obj["payment_method"]
            : ((obj["payment_method"] as { id?: string } | null)?.id ?? "");
        if (!paymentMethodId) {
          throw new Error(`${event.type === "setup_intent.succeeded" ? "SetupIntent" : "PaymentIntent"} ${String(obj["id"] ?? "")} succeeded without a payment method`);
        }
        const { ensurePendingSignupStripeCustomer } =
          await import("../services/pending-signup-stripe-customer.js");
        const rawPiCustomer = obj["customer"];
        const piCustomerId = typeof rawPiCustomer === "string"
          ? rawPiCustomer
          : ((rawPiCustomer as { id?: string } | null)?.id ?? null);
        const resolvedSignupCustomer = await ensurePendingSignupStripeCustomer(
          _piStripe as unknown as Stripe,
          piPreRegToken,
          paymentMethodId,
          piCustomerId,
          piMeta["seller_id"] ?? null,
        );
        _piResolvedCustomerId = resolvedSignupCustomer.customerId;
        _piCustomerId = resolvedSignupCustomer.customerId;
      }

      const _piProvision = await provisionSubscriptionFromIntent({
        stripe: _piStripe,
        intent: obj as unknown as Parameters<typeof provisionSubscriptionFromIntent>[0]["intent"],
        preRegisterToken: piPreRegToken,
        customerIdOverride: _piResolvedCustomerId,
        caller: "webhook",
      });
      let _piSubscription: import("../services/signup-subscription.js").ProvisionedSubscription | null = null;
      if (_piProvision.kind === "ready") {
        _piSubscription = _piProvision.subscription;
        // #410 — une souscription qui n'est ni active ni en essai (incomplete,
        // past_due...) n'active pas le compte : erreur, Stripe relivre.
        if (!["active", "trialing"].includes(_piSubscription.status)) {
          throw new Error(`New-signup subscription is not active: ${_piSubscription.status}`);
        }
        if (_piSubscription.status === "trialing" && !_piSubscription.trialEndUnix) {
          throw new Error("Stripe trialing subscription returned no trial_end");
        }
        _piCustomerId = _piProvision.customerId;
      } else {
        // Etat explicite NON premium : l'organisation est creee en pending_billing
        // et le client termine son abonnement depuis la page de facturation.
        if (_piProvision.customerId && !_piCustomerId) _piCustomerId = _piProvision.customerId;
        logger.error({
          SIGNUP_SUBSCRIPTION_UNRESOLVED: true,
          reason: _piProvision.reason,
          eventId, type: event.type, intentId: String(obj["id"] ?? ""),
        }, "[Webhook] A-09 — aucune souscription creee pour cet intent : organisation laissee en pending_billing (non premium)");
      }

      await activateNewSignup({
        preRegToken:  piPreRegToken,
        orgId:        piOrgId,
        customerId:   _piCustomerId,
        selectedPlan: piSelectedPlan,
        // Statut REEL de la souscription (#410) ; sans souscription : pending_billing.
        isTrial:      _piSubscription ? _piSubscription.status === "trialing" : true,
        subscription: _piSubscription,
        requireSubscription: true,
      });

      // Safety net: also persist stripe_customer_id to org_settings[email] so ESC
      // legacy fallback (Step 2) finds it even if finalize-checkout was never called
      // (e.g. user abandoned checkout after payment authorisation).
      if (_piCustomerId && piOrgId) {
        import("../services/org-data.js").then(({ persistOrgData: _piPod }) =>
          _piPod(piOrgId, { stripeCustomerId: _piCustomerId })
        ).catch(_piPodErr =>
          logger.warn({ _piPodErr, piOrgId }, "[Webhook] PI.succeeded: persistOrgData safety net failed (non-fatal)")
        );
      }

      logger.info({ type: event.type, orgId: piOrgId, customerId: _piCustomerId, plan: piSelectedPlan, subscriptionId: _piSubscription?.subscriptionId ?? null }, "[Webhook] New-signup activated from intent");
      break;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const newPlan = parsePlanFromSubscription(obj);
      const status = String(obj["status"] || "active");
      const subscriptionMeta = (obj["metadata"] as Record<string, string>) ?? {};
      if (isDedicatedAddonSubscription(obj)) {
        if (!orgId) throw new Error("Add-on subscription organization unresolved");
        await reconcileSubscriptionLifecycle({
          orgId, stripeKey, obj, deleted: false, created: event.type === "customer.subscription.created",
          onPrepaidReview: markPrepaidReview,
          previous: (event.data as { previous_attributes?: Record<string, unknown> }).previous_attributes,
        });
        logger.info("[Webhook] Dedicated add-on changed — main subscription untouched");
        break;
      }
      const subscriptionAttribution = lireAttributionFunnel(subscriptionMeta);
      {
        const previousStatus = (
          event as unknown as {
            data?: { previous_attributes?: Record<string, unknown> };
          }
        ).data?.previous_attributes?.["status"];
        const subId = String(obj["id"] ?? "");
        // Comptage transactionnel : avec ou sans consentement (voir enregistrerEtapeTransactionnelle).
        if (subId && status === "active" && previousStatus === "trialing") {
          void enregistrerEtapeTransactionnelle({
            etape: "trial_expired", livemode: event.livemode, attribution: subscriptionAttribution,
            plan: newPlan, orgId, cleIdempotence: `trial_expired:${subId}`,
          });
        }
        const step =
          status === "trialing" && event.type === "customer.subscription.created"
            ? "trial_activated"
            : status === "active" &&
                (event.type === "customer.subscription.created" ||
                  (typeof previousStatus === "string" && previousStatus !== "active"))
              ? "subscription_activated"
              : null;
        // L'abonnement des add-ons est un SECOND abonnement de la meme organisation
        // (signup-subscription.ts, source `checkout_payment_addons`) : ni essai ni abonnement
        // de plan. Le compter doublerait l'organisation dans l'entonnoir.
        const _estAbonnementAddons = subscriptionMeta["source"] === "checkout_payment_addons";
        if (step && subId && !_estAbonnementAddons) {
          void enregistrerEtapeTransactionnelle({
            etape: step, livemode: event.livemode, attribution: subscriptionAttribution,
            plan: newPlan, orgId, cleIdempotence: `${step}:${subId}`,
          });
        }
      }

      if (!orgId) {
        logger.error({ type: event.type, status, plan: newPlan }, "[Webhook] subscription event: orgId unresolved — state NOT persisted");
        break;
      }

      // ── Plan-sync diagnostic logging ──────────────────────────────────────
      const _eventId_ps = (event as unknown as { id?: string }).id ?? "unknown";
      const _subId_ps   = obj["id"]       ? String(obj["id"])       : "unknown";
      const _custId_ps  = obj["customer"] ? String(obj["customer"]) : "unknown";
      let _dbPlanBefore: string | null = null;
      try {
        const { pool: _pgPool_ps } = await import("@workspace/db");
        const _psc = await _pgPool_ps.connect();
        const _UUID_RE_PS = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        try {
          if (_UUID_RE_PS.test(orgId)) {
            const _pr = await _psc.query<{ plan: string }>(`SELECT plan FROM organizations WHERE id = $1`, [orgId]);
            _dbPlanBefore = _pr.rows[0]?.plan ?? null;
          } else {
            const _pr = await _psc.query<{ plan: string }>(`SELECT plan FROM org_settings WHERE org_id = $1`, [orgId]);
            _dbPlanBefore = _pr.rows[0]?.plan ?? null;
          }
        } finally { _psc.release(); }
      } catch { /* non-fatal */ }
      logger.info({ eventId: _eventId_ps, subscriptionId: _subId_ps, customerId: _custId_ps, oldPlan: _dbPlanBefore, newPlan, stripeStatus: status, orgId },
        "[Webhook][plan-sync] customer.subscription event received");

      // P0-1: explicit orgId
      // P0-3: no store.me mutation
      const subscriptionId = obj["id"] ? String(obj["id"]) : undefined;
      const updatePayload: Parameters<typeof persistSubscriptionMeta>[0] = {
        orgId,
        subscriptionStatus: status,
        ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
      };
      if (newPlan) updatePayload.plan = newPlan;

      // Fin de la periode deja payee : indispensable pour honorer l'acces
      // d'un abonnement annule ou suspendu jusqu'au terme paye. On reutilise
      // subPeriodEnd() (billing.ts), qui connait les deux emplacements de
      // current_period_end selon la version d'API Stripe.
      {
        const _periodEnd = subPeriodEnd(obj);
        if (_periodEnd !== null) {
          updatePayload.currentPeriodEnd = new Date(_periodEnd * 1000).toISOString();
        }
      }

      // Annulation programmee en fin de periode : portee par l'abonnement
      // Stripe. Elle n'etait pas persistee, donc invisible de FlowPoint —
      // impossible d'afficher « se termine le … » ni de distinguer un
      // abonnement actif qui se renouvelle d'un actif qui s'arrete.
      // Toujours ecrite, y compris false, pour qu'une annulation levee soit
      // reflatee immediatement.
      updatePayload.cancelAtPeriodEnd = obj["cancel_at_period_end"] === true;
      updatePayload.cancelAt = typeof obj["cancel_at"] === "number"
        ? new Date((obj["cancel_at"] as number) * 1000).toISOString()
        : null;

      // Set trial_consumed_at when a real Stripe trialing subscription is first created.
      // This distinguishes real Stripe trials from old fake DB trials set at signup.
      // Only set once (idempotent: skip if already consumed).
      if (status === "trialing" && event.type === "customer.subscription.created") {
        try {
          const existingSettings = await loadOrgSettings(orgId).catch(() => null);
          if (!existingSettings?.trialConsumedAt) {
            const now = new Date().toISOString();
            updatePayload.trialConsumedAt = now;
            updatePayload.trialStartedAt  = now;
            // Persist the Stripe trial_end date
            if (obj["trial_end"] && typeof obj["trial_end"] === "number") {
              updatePayload.trialEndsAt = new Date(obj["trial_end"] * 1000).toISOString();
            }
            logger.info({ orgId, subscriptionId }, "[Webhook] First real Stripe trial — trial_consumed_at set");
          }
        } catch (trialErr) {
          logger.warn({ trialErr, orgId }, "[Webhook] trial_consumed_at check failed (non-fatal)");
        }
      }

      // Garde d'ordonnancement : ne jamais ecraser un etat plus recent.
      if (!(await claimSubscriptionEventOrder(orgId, _evtCreatedUnix))) {
        logger.info({ orgId, type: event.type, eventId: (event as { id?: string }).id },
          "[Webhook] subscription event ignore (perime) — aucun ecrasement de plan/statut");
        break;
      }
      // L'abonnement dedie d'un add-on ne doit JAMAIS remplacer l'abonnement
      // principal de l'organisation (id, statut, fin de periode) : sinon la
      // desactivation retire l'element de l'add-on en le prenant pour celui du plan.
      if (isAddonMetadata(obj["metadata"])) {
        logger.info({ orgId, subscriptionId }, "[Webhook] abonnement d'add-on : etat de l'abonnement principal inchange");
      } else {
        await persistSubscriptionMeta(updatePayload);
      }

      // ── Verify DB plan after persist ─────────────────────────────────────
      if (newPlan) {
        let _dbPlanAfter: string | null = null;
        const _UUID_RE_PA = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        try {
          const { pool: _pgPool_pa } = await import("@workspace/db");
          const _pac = await _pgPool_pa.connect();
          try {
            if (_UUID_RE_PA.test(orgId)) {
              const _ar = await _pac.query<{ plan: string }>(`SELECT plan FROM organizations WHERE id = $1`, [orgId]);
              _dbPlanAfter = _ar.rows[0]?.plan ?? null;
            } else {
              const _ar = await _pac.query<{ plan: string }>(`SELECT plan FROM org_settings WHERE org_id = $1`, [orgId]);
              _dbPlanAfter = _ar.rows[0]?.plan ?? null;
            }
          } finally { _pac.release(); }
        } catch { /* non-fatal */ }
        logger.info({ eventId: _eventId_ps, subscriptionId: _subId_ps, customerId: _custId_ps, oldPlan: _dbPlanBefore, newPlan, stripeStatus: status, orgId, dbPlanAfter: _dbPlanAfter, synced: _dbPlanAfter === newPlan },
          "[Webhook][plan-sync] customer.subscription.updated DB state after persist");

        // ── OVER_LIMIT state: if Stripe forces a downgrade and usage exceeds new limits,
        //    set organizations.status='over_limit' so the UI can warn the user.
        //    Existing data is never deleted — only new creations are blocked by checkQuota.
        if (_dbPlanBefore && _dbPlanBefore !== newPlan && _UUID_RE_PA.test(orgId)) {
          try {
            const { checkQuota } = await import("../services/billing-service.js");
            const { PLAN_LIMITS } = await import("../lib/plans.js");
            const newLimits = PLAN_LIMITS[newPlan] ?? PLAN_LIMITS["standard"];
            const [_auQ, _moQ, _reQ, _seQ] = await Promise.all([
              checkQuota("audits",   orgId),
              checkQuota("monitors", orgId),
              checkQuota("reports",  orgId),
              checkQuota("seats",    orgId),
            ]);
            const _overLimit = (
              _auQ.used > newLimits.audits ||
              _moQ.used > newLimits.monitors ||
              _reQ.used > newLimits.reports ||
              _seQ.used > newLimits.teamMembers
            );
            if (_overLimit) {
              const { pool: _olPool } = await import("@workspace/db");
              await _olPool.query(
                `UPDATE organizations SET status='over_limit', updated_at=NOW() WHERE id=$1`,
                [orgId]
              );
              logger.warn({ orgId, oldPlan: _dbPlanBefore, newPlan, audits: _auQ.used, monitors: _moQ.used, reports: _reQ.used, seats: _seQ.used },
                "[Webhook][over-limit] org set to over_limit after forced downgrade");
            }
          } catch (_olErr) {
            logger.warn({ err: _olErr, orgId }, "[Webhook][over-limit] check failed — non-fatal");
          }
        }
      }

      // The Stripe subscription event is the single authoritative point for
      // the trial-start notice. The webhook event guard above makes this
      // idempotent across Stripe retries.
      if (status === "trialing" && event.type === "customer.subscription.created") {
        const { pool: pgPool } = await import("@workspace/db");
        await pgPool.query(
          `UPDATE organizations
           SET trial_started_email_eligible_at = COALESCE(trial_started_email_eligible_at, NOW())
           WHERE id = $1`,
          [orgId],
        );
        const recipient = await loadOrgEmail(orgId);
        if (recipient.email && updatePayload.trialStartedAt) {
          const trialEnd = updatePayload.trialEndsAt;
          if (trialEnd) {
            await sendTrialStartedOnce({
              orgId,
              email: recipient.email,
              name: recipient.firstName || recipient.email.split("@")[0] || "Utilisateur",
              plan: newPlan || recipient.plan,
              trialEndsAt: trialEnd,
            });
          } else {
            logger.warn({ orgId, subscriptionId }, "[Webhook] Trial-started email skipped — Stripe did not supply trial_end");
          }
        }
      }

      if (newPlan) {
        // Only broadcast when the plan actually changed — a subscription.updated fired for
        // unrelated reasons (e.g. payment method update after an add-on PI) must NOT produce
        // a spurious "Plan mis à jour" toast.
        const _planActuallyChanged = !_dbPlanBefore || _dbPlanBefore.toLowerCase() !== newPlan.toLowerCase();
        if (_planActuallyChanged) {
          logger.info({ newPlan, oldPlan: _dbPlanBefore, status, orgId }, "[Webhook] Subscription updated — plan changed, broadcasting");
          store.broadcastPlanUpdate(newPlan, orgId);
        } else {
          logger.info({ newPlan, oldPlan: _dbPlanBefore, status, orgId }, "[Webhook] Subscription updated — plan unchanged, skipping broadcast");
        }
      }

      // Persist activated add-ons to DB using the resolved orgId.
      // Only reconcile deactivations on subscription.updated — never on subscription.created,
      // because an add-on checkout creates a separate subscription whose item list only contains
      // the new add-on; running deactivation on that event would wrongly revoke addons on
      // the customer's base or other add-on subscriptions.
      {
        const subCustomerId = obj["customer"] ? String(obj["customer"]) : null;
        const isCreated = event.type === "customer.subscription.created";
        await persistAddonsFromSubscription(obj, orgId, subCustomerId, /* reconcileDeactivations */ !isCreated);
      }

      // Provision plan-bundled add-ons (whiteLabel for Pro, customDomain for Ultra, etc.)
      // These are never Stripe subscription items because they are included at no extra charge.
      // provisionPlanAddons is idempotent (ON CONFLICT DO NOTHING under the hood).
      if (newPlan && (status === "active" || status === "trialing")) {
        const { provisionPlanAddons } = await import("../services/addons-service.js");
        provisionPlanAddons(newPlan, orgId).catch(err =>
          logger.warn({ err, newPlan, orgId }, "[Webhook] provisionPlanAddons failed on subscription event")
        );
      }

      if (status === "past_due" || status === "unpaid" || status === "canceled") {
        store.broadcast({ type: "subscription_status", status }, orgId);
      }
      break;
    }

    case "customer.subscription.deleted": {
      if (isDedicatedAddonSubscription(obj)) {
        if (!orgId) throw new Error("Deleted add-on subscription organization unresolved");
        await reconcileSubscriptionLifecycle({ orgId, stripeKey, obj, deleted: true, onPrepaidReview: markPrepaidReview });
        store.broadcast({ type: "subscription_status", status: "addon_canceled" }, orgId);
        break;
      }
      const deletedMeta = (obj["metadata"] as Record<string, string>) ?? {};
      const deletedAttribution = lireAttributionFunnel(deletedMeta);
      const trialEnd = Number(obj["trial_end"] ?? 0);
      const eventCreated = Number((event as unknown as { created?: number }).created ?? 0);
      if (deletedAttribution && trialEnd > 0 && eventCreated >= trialEnd) {
        void enregistrerEtape({
          etape: "trial_expired",
          visiteurId: deletedAttribution.visiteurId,
          source: deletedAttribution.source,
          campagne: deletedAttribution.campagne,
          plan: parsePlanFromSubscription(obj),
          orgId: orgId ?? null,
          cleIdempotence: `trial_expired:${String(obj["id"] ?? "")}`,
        });
      }
      if (!orgId) {
        logger.error("[Webhook] customer.subscription.deleted: orgId unresolved — plan NOT reset");
        break;
      }

      // ── Root cause #4 fix: distinguish plan subscription from add-on-only sub ──
      // A FlowPoint customer can hold multiple subscriptions: one carrying the base
      // plan, plus separate add-on-only subscriptions. The previous handler blindly
      // reset the plan to Standard and deactivated ALL add-ons on ANY deletion, so
      // cancelling one add-on subscription wrongly downgraded the base plan and
      // revoked every unrelated live add-on.
      //
      // The deleted subscription is a PLAN subscription only if one of its items
      // resolves to a plan price ID. If it contains no plan item (add-on-only sub),
      // we do NOT touch the base plan and we only reconcile add-ons against the
      // customer's remaining live subscriptions (fail-open on Stripe errors).
      const deletedIsPlanSub = parsePlanFromSubscription(obj) !== null;

      if (deletedIsPlanSub) {
        logger.info({ orgId }, "[Webhook] Plan subscription deleted — downgrading to standard");

        // Garde d'ordonnancement : une suppression ancienne relivree ne doit pas
        // annuler un abonnement souscrit depuis.
        if (!(await claimSubscriptionEventOrder(orgId, _evtCreatedUnix))) {
          logger.info({ orgId, type: event.type },
            "[Webhook] subscription.deleted ignore (perime) — abonnement courant conserve");
          break;
        }
        // P0-4: persist plan='standard' and status='canceled'
        // La periode deja payee est conservee (et rafraichie si Stripe la
        // fournit) : l'acces reste du jusqu'a son terme. Elle n'est jamais
        // remise a NULL ici — ce serait retirer un acces deja paye.
        if (!(await reconcileSubscriptionLifecycle({
          orgId, stripeKey, obj, deleted: true, removedPlan: parsePlanFromSubscription(obj) ?? undefined,
          onPrepaidReview: markPrepaidReview,
        }))) break;
        const _delPeriodEnd = subPeriodEnd(obj);
        await persistSubscriptionMeta({
          orgId, subscriptionStatus: "canceled", plan: "standard",
          ...(_delPeriodEnd !== null ? { currentPeriodEnd: new Date(_delPeriodEnd * 1000).toISOString() } : {}),
          // L'annulation a eu lieu : il n'y a plus d'annulation PROGRAMMEE.
          cancelAtPeriodEnd: false, cancelAt: null,
        });

        store.broadcastPlanUpdate("standard", orgId);
        store.broadcast({ type: "subscription_status", status: "canceled" }, orgId);
        logger.info({ orgId }, "[Webhook] Plan reset to standard, affected add-ons reconciled");
      } else {
        logger.warn("[Webhook] Unclassified deleted subscription — no entitlement mutation");
      }
      break;
    }

    case "invoice.payment_succeeded": {
      logger.info({ orgId }, "[Webhook] Payment succeeded");

      if (!orgId) {
        logger.error("[Webhook] invoice.payment_succeeded: orgId unresolved — status NOT persisted, email NOT sent");
        break;
      }

      // P0-1 + P0-3: persist to DB, no store.me mutation
      // A €0 invoice (trial start, add-on trial month) does not mean the
      // subscription is active: Stripe keeps it `trialing` and the
      // customer.subscription.* events own that state. Only a real payment
      // (first charge after trial, renewal, past_due recovery) confirms `active`.
      const _invAmountPaid  = Number(obj["amount_paid"] || 0);
      // Une facture d'add-on payee ne confirme pas l'abonnement principal (il peut etre en essai).
      if (_invAmountPaid > 0 && !isAddonInvoice(obj)) {
        await persistSubscriptionMeta({ orgId, subscriptionStatus: "active" });
      } else {
        logger.info({ orgId, billingReason: obj["billing_reason"], amountPaid: _invAmountPaid, addonInvoice: _invAmountPaid > 0 },
          _invAmountPaid > 0
            ? "[Webhook] invoice.payment_succeeded: add-on invoice paid — plan subscription status left unchanged"
            : "[Webhook] invoice.payment_succeeded: €0 invoice — subscription status left to customer.subscription.* events");
      }
      store.broadcast({ type: "payment_succeeded" }, orgId);
      // Comptage transactionnel : un vrai paiement (montant > 0), une fois par facture.
      if (_invAmountPaid > 0 && typeof obj["id"] === "string") {
        void enregistrerEtapeTransactionnelle({
          etape: "payment_succeeded", livemode: event.livemode, orgId,
          cleIdempotence: `payment_succeeded:${obj["id"]}`,
        });
      }

      // Persist active add-ons from subscription (if subscription is in the event).
      // Invoice events are additive-only (no deactivation reconciliation here).
      if (obj["lines"]) {
        const invCustomerId = obj["customer"] ? String(obj["customer"]) : null;
        await persistAddonsFromSubscription(obj, orgId, invCustomerId, /* reconcileDeactivations */ false).catch(() => {});
      }

      // ── Seller financial ledger: every real plan payment ───────────────────
      // Revenue is recurring; acquisition commission is not.  The ledger uses
      // the Stripe invoice as its durable source key, independently of the
      // webhook delivery id, so retries and equivalent event replays are safe.
      const _invBillingReason = String(obj["billing_reason"] || "");
      if (_invAmountPaid > 0) {
        {
            // Add-on subscriptions and AI credit payments are not seller plan
            // revenue.  A plan subscription may still have add-on lines; only
            // dedicated addonSub invoices are excluded here.
            const { subscriptionId: _invSubId, metadata: _subMeta } = invoiceSubscriptionDetails(obj);
            const _sellerExcluded = _subMeta["addonSub"] === "true" || _subMeta["type"] === "ai_credits"
                || String((obj["metadata"] as Record<string, unknown> | undefined)?.["type"] ?? "") === "ai_credits";
            if (_sellerExcluded) {
              logger.info({ orgId }, "[Webhook/seller] Add-on/AI credit payment excluded from seller ledger");
            } else {

            const { pool: _commPool } = await import("@workspace/db");

            // `organizations.id` est de type UUID. Un identifiant encore sous sa
            // forme de pre-inscription (courriel) ne peut donc correspondre a
            // aucune ligne : la requete ci-dessous ne renvoie pas zero ligne,
            // elle leve 22P02 / string_to_uuid, et cette exception remonte
            // jusqu'au `catch` du gestionnaire, qui repond 500. Stripe reessaie,
            // la cause ne bouge pas, et l'echec se repete a chaque livraison.
            //
            // Constate en production sur le service de test Render le
            // 2026-10-15, toutes les heures : `invoice.payment_succeeded` pour
            // l'organisation de certification `cert-...@flowpoint.test`, qui n'a
            // jamais eu de ligne `organizations`. L'etat d'abonnement etait
            // pourtant deja persiste juste avant — seule l'attribution vendeur
            // faisait echouer la livraison entiere.
            //
            // Rien de commercial ne change : sans ligne `organizations`, il n'y
            // a pas de `seller_id`, donc aucune commission a enregistrer. Ce
            // qui change, c'est qu'on le constate au lieu de le faire lever.
            if (!UUID_RE_WH.test(String(orgId))) {
              logger.info({ type: event.type, shape: String(orgId).includes("@") ? "email" : "non-uuid" },
                "[Webhook/seller] Non-canonical orgId — no organizations row, seller ledger skipped");
            } else {

            // Load seller_id from organizations
            const _orgSellerR = await _commPool.query<{ seller_id: string | null; owner_email: string; plan: string }>(
              `SELECT seller_id, owner_email, plan FROM organizations WHERE id = $1 LIMIT 1`, [orgId]
            );
            const _orgRow     = _orgSellerR.rows[0];
            const _sellerUUID = _orgRow?.seller_id ?? null;
            if (!_sellerUUID) {
              logger.info({ orgId }, "[Webhook/seller] Payment has no seller attribution");
            } else {
            const _attrR = await _commPool.query<{ seller_attribution_method: "ref_link" | "manual" | null }>(
              `SELECT seller_attribution_method FROM organizations WHERE id = $1 LIMIT 1`, [orgId]
            );
            const _attributionMethod = _attrR.rows[0]?.seller_attribution_method === "manual" ? "manual" : "ref_link";

            const _invId       = obj["id"]           ? String(obj["id"])           : null;
            const _invCurrency = obj["currency"]      ? String(obj["currency"])     : "eur";
            // Stripe API 2026-04-22.dahlia removes invoice.charge and invoice.payment_intent;
            // they are now nested under invoice.payments[0].payment (type InvoicePayment).
            const _dahliaPayments = (obj["payments"] as { data?: Array<Record<string,unknown>> } | undefined)?.data ?? [];
            const _dahliaFirst    = (_dahliaPayments[0] as Record<string,unknown> | undefined) ?? {};
            const _dahliaPiObj    = (_dahliaFirst["payment"] as Record<string,unknown> | undefined) ?? {};
            const _piId     = obj["payment_intent"]
              ? String(obj["payment_intent"])
              : (_dahliaPiObj["id"]  ? String(_dahliaPiObj["id"])  : null);
            const _chargeId = obj["charge"]
              ? String(obj["charge"])
              : (_dahliaPiObj["charge"] ? String(_dahliaPiObj["charge"]) : null);
            const { recordPaymentReceived: _recordPayment, recordCommissionGenerated: _recordGenerated } =
              await import("../services/seller-financial-ledger.js");
            await _recordPayment({
              sellerId: _sellerUUID, orgId, sourceKey: `payment:${_invId ?? `${orgId}:${_piId ?? _invBillingReason}`}`,
              amountCents: _invAmountPaid, currency: _invCurrency,
              stripeInvoiceId: _invId, stripePaymentIntentId: _piId,
              stripeChargeId: _chargeId, stripeSubscriptionId: _invSubId,
              metadata: { billing_reason: _invBillingReason },
            });

            const { recordCommission: _rcInv } = await import("../services/seller-attribution.js");
            const _commissionInserted = await _rcInv({
              sellerId:             _sellerUUID,
              orgId:                orgId!,
              customerEmail:        _orgRow?.owner_email ?? "",
              stripeCustomerId:     obj["customer"]     ? String(obj["customer"])     : null,
              stripeSubscriptionId: _invSubId,
              stripeInvoiceId:      _invId,
              plan:                 _orgRow?.plan ?? "standard",
              eligibleAmountCents:  _invAmountPaid,
              currency:             _invCurrency,
              attributionMethod:    _attributionMethod,
            });
            if (_commissionInserted) {
              const _commRow = await _commPool.query<{ id: string; commission_amount_cents: number }>(
                `SELECT id, commission_amount_cents FROM seller_commissions WHERE org_id = $1 LIMIT 1`, [orgId]);
              if (_commRow.rows[0]) {
                await _recordGenerated({
                  sellerId: _sellerUUID, orgId, commissionId: _commRow.rows[0].id,
                  sourceKey: `commission-generated:${orgId}`,
                  amountCents: Number(_commRow.rows[0].commission_amount_cents),
                  currency: _invCurrency, stripeInvoiceId: _invId,
                  stripePaymentIntentId: _piId, stripeSubscriptionId: _invSubId,
                });
              }
            }
            logger.info({ orgId, sellerId: _sellerUUID, amountCents: _invAmountPaid, commissionInserted: _commissionInserted },
              "[Webhook/seller] Payment revenue recorded; acquisition commission is first-payment only");
            }
            }            // fin de la garde d'identifiant canonique
            }
        }
      }

      // ── Email routing based on billing_reason ─────────────────────────────
      // "subscription_create" → the activation magic link was already sent by
      //   checkout.session.completed / activateNewSignup. Do NOT send a second email.
      // "subscription_update" → plan change email (not "payment confirmed").
      // "subscription_cycle" → recurring renewal → send payment-confirmed.
      // Anything else (manual, add-on, one-off) → send add-on confirmation.
      const billingReason = String(obj["billing_reason"] || "");
      if (billingReason === "subscription_create") {
        logger.info({ orgId, billingReason }, "[Webhook] invoice.payment_succeeded: subscription_create — activation email already sent, skipping duplicate");
        break;
      }

      // P0-5: load email from DB — never from store.me
      const orgData = await loadOrgEmail(orgId);
      if (!orgData.email) {
        logger.warn({ orgId }, "[Webhook] invoice.payment_succeeded: no email found in org_settings — email NOT sent");
        break;
      }

      const amountCents = Number(obj["amount_paid"] || 0);
      const periodEnd = (() => {
        try {
          const l = obj["lines"] as Record<string, unknown>;
          const d = (l["data"] as Array<Record<string, unknown>>)?.[0];
          return d ? new Date(Number((d["period"] as Record<string, unknown>)?.["end"] ?? 0) * 1000).toISOString() : undefined;
        } catch { return undefined; }
      })();
      const recipientName = orgData.firstName || orgData.email.split("@")[0] || "Utilisateur";

      if (billingReason === "subscription_update") {
        // Plan changed → send plan-change specific email, not generic "payment confirmed".
        // If amount_paid = 0 the user is on a trial — adjust message accordingly.
        //
        // GUARD 1: dedicated add-on subscriptions (metadata.addonSub="true") also fire
        // subscription_update invoices — route them to the addon email, not plan-change.
        //
        // GUARD 2: subscriptionItems.create on the PLAN subscription (to add a paid
        // add-on pack such as monitorsPack10) also fires billing_reason="subscription_update"
        // on the plan sub — which does NOT have addonSub metadata.  We detect this by
        // checking whether any invoice line item's price ID matches a known plan-tier
        // price (Standard / Pro / Ultra).  If NONE match → add-on-only mutation →
        // send addon confirmation, never sendPlanChanged.
        const { metadata: _subMeta } = invoiceSubscriptionDetails(obj);
        const _isAddonSub = _subMeta["addonSub"] === "true";

        let _isAddonOnlyInvoice = false;
        if (!_isAddonSub) {
          try {
            const _lineData = ((obj["lines"] as Record<string, unknown>)?.["data"] as Array<Record<string, unknown>>) ?? [];
            // Use getPlanForPriceId() (already imported) so both live AND test-mode
            // plan price IDs are recognised — GUARD 2 previously used PLAN_PRICE_IDS
            // (live only) which caused test-mode plan changes to be misclassified as
            // addon-only and trigger the wrong email.
            const _hasPlanLine = _lineData.some(l => {
              const priceId = invoiceLinePriceId(l);
              return priceId && getPlanForPriceId(priceId) !== null;
            });
            // Add-on-only if there are lines but none is a plan price
            _isAddonOnlyInvoice = _lineData.length > 0 && !_hasPlanLine;
            if (_isAddonOnlyInvoice) {
              logger.info({ orgId, billingReason, lineCount: _lineData.length },
                "[Webhook] invoice.payment_succeeded: subscription_update — no plan price in lines, routing to sendPaymentSucceeded(isAddon)");
            }
          } catch (_planCheckErr) {
            // Fail-open: if we can't load plan prices, assume it IS a plan change
            // (safer than suppressing a real plan-upgrade email)
            logger.warn({ err: _planCheckErr }, "[Webhook] Failed to check plan prices — treating subscription_update as plan change");
          }
        }

        if (_isAddonSub || _isAddonOnlyInvoice) {
          // Add-on subscription update — treat as an add-on confirmation email.
          logger.info({ orgId, billingReason, _isAddonSub, _isAddonOnlyInvoice },
            "[Webhook] invoice.payment_succeeded: subscription_update on addon — routing to sendPaymentSucceeded(isAddon)");
          mailer.sendPaymentSucceeded({
            to:        orgData.email,
            name:      recipientName,
            plan:      orgData.plan,
            amountEur: amountCents > 0 ? Math.round(amountCents / 100) : undefined,
            periodEnd,
            isAddon:   true,
          }).catch(err => logger.warn({ err, orgId }, "[Webhook] sendPaymentSucceeded(addon) email failed"));
        } else {
          const isBillingTrial = amountCents === 0;
          logger.info({ orgId, billingReason, isBillingTrial },
            "[Webhook] invoice.payment_succeeded: subscription_update with plan price line — sending sendPlanChanged");
          mailer.sendPlanChanged({
            to:        orgData.email,
            name:      recipientName,
            plan:      orgData.plan,
            amountEur: amountCents > 0 ? Math.round(amountCents / 100) : undefined,
            periodEnd,
            isTrial:   isBillingTrial,
          }).catch(err => logger.warn({ err, orgId }, "[Webhook] sendPlanChanged email failed"));
        }
      } else {
        // subscription_cycle (renewal) or manual (add-on) → standard payment confirmed
        mailer.sendPaymentSucceeded({
          to:        orgData.email,
          name:      recipientName,
          plan:      orgData.plan,
          amountEur: amountCents > 0 ? Math.round(amountCents / 100) : undefined,
          periodEnd,
          isAddon:   billingReason !== "subscription_cycle",
        }).catch(err => logger.warn({ err, orgId }, "[Webhook] sendPaymentSucceeded email failed"));
      }
      break;
    }

    case "invoice.payment_failed": {
      const attemptCount = Number(obj["attempt_count"] || 1);
      logger.warn({ attemptCount, orgId }, "[Webhook] Payment failed");

      if (!orgId) {
        logger.error("[Webhook] invoice.payment_failed: orgId unresolved — status NOT persisted, email NOT sent");
        break;
      }

      // Comptage transactionnel : une ligne par tentative echouee de la facture.
      if (typeof obj["id"] === "string") {
        void enregistrerEtapeTransactionnelle({
          etape: "payment_failed", livemode: event.livemode, orgId,
          cleIdempotence: `payment_failed:${obj["id"]}:${attemptCount}`,
        });
      }

      // P0-1 + P0-3: persist to DB, no store.me mutation
      if (!isAddonInvoice(obj)) {
        await persistSubscriptionMeta({ orgId, subscriptionStatus: "past_due" });
      } else {
        logger.info("[Webhook] Add-on invoice failed — main subscription status unchanged");
      }
      store.broadcast({ type: "payment_failed", attemptCount }, orgId);

      // P0-5: load email from DB — never from store.me
      const orgDataFailed = await loadOrgEmail(orgId);
      if (orgDataFailed.email) {
        const nextAttempt = obj["next_payment_attempt"]
          ? new Date(Number(obj["next_payment_attempt"]) * 1000).toISOString()
          : undefined;
        mailer.sendPaymentFailed({
          to:          orgDataFailed.email,
          name:        orgDataFailed.firstName || orgDataFailed.email.split("@")[0] || "Utilisateur",
          plan:        orgDataFailed.plan,
          attemptCount,
          retryDate:   nextAttempt,
        }).catch(err => logger.warn({ err, orgId }, "[Webhook] sendPaymentFailed email failed"));
      } else {
        logger.warn({ orgId }, "[Webhook] invoice.payment_failed: no email found in org_settings — email NOT sent");
      }
      break;
    }

    case "customer.deleted": {
      // Customer hard-deleted in Stripe (e.g. via dashboard or API) — clear billing refs in DB.
      const deletedCustomerId = String(obj["id"] ?? "");
      if (deletedCustomerId) {
        try {
          const { pool: pgPool } = await import("@workspace/db");
          const dbCl = await pgPool.connect();
          try {
            // Jalon 7: clear billing refs in organizations (source of truth)
            const upd = await dbCl.query(
              `UPDATE organizations
               SET stripe_customer_id     = NULL,
                   stripe_subscription_id = NULL,
                   subscription_status    = 'none',
                   plan                   = 'standard',
                   updated_at             = NOW()
               WHERE stripe_customer_id = $1
               RETURNING id AS org_id`,
              [deletedCustomerId],
            );
            if (upd.rowCount && upd.rowCount > 0) {
              const affected = upd.rows[0]?.org_id;
              logger.info({ customerId: deletedCustomerId, affected }, "[Webhook] customer.deleted — billing refs cleared in organizations");
              store.broadcastPlanUpdate("standard", affected ?? orgId ?? "");
            } else {
              logger.warn({ customerId: deletedCustomerId }, "[Webhook] customer.deleted — no org matched this customer in organizations");
            }
          } finally { dbCl.release(); }
        } catch (err) {
          logger.error({ err, customerId: deletedCustomerId }, "[Webhook] customer.deleted — DB update failed");
        }
      }
      break;
    }

    case "customer.updated": {
      // P0-3: removed store.me.stripeCustomerId mutation
      // If we resolved an orgId, persist the customer ID update
      if (orgId && obj["id"]) {
        await persistSubscriptionMeta({ orgId, stripeCustomerId: String(obj["id"]) });
      }
      break;
    }

    default:
      logger.info({ type: event.type }, "[Webhook] Unhandled Stripe event type");
  }
  } catch (handlerErr) {
    // A mutation failed. Mark the event 'failed' so a Stripe retry can heal it
    // (the claim guard above will re-process a non-'processed' event), and return
    // 500 so Stripe schedules that retry. No secrets are logged.
    logger.error({ handlerErr, eventId, type: event.type }, "[Webhook] Handler failed — returning 500 for Stripe retry");
    await markEventStatus("failed", standaloneRefundReview ? { reconciliation_required: true, code: "addon_refund_review_required" } : standalonePrepaidReview ? { reconciliation_required: true, code: "addon_prepaid_cancellation_review_required" } : undefined);
    res.status(500).json({ received: false, error: "Webhook processing failed" });
    return;
  }

  // Handler completed successfully — record processed so future replays no-op.
  //
  // L'intention d'emission AI Lab voyage avec cette marque : l'etape et
  // l'horodatage sont connus sans appel ni requete, et les inscrire ici les rend
  // indissociables du `processed`. Un arret du processus juste apres ne peut plus
  // laisser un jalon perdu sans trace.
  // The TEST recovery's setup-only event is not a conversion. Keep its audit
  // entry, but never emit a commercial milestone for a card authorization.
  const _isRadarTestSetup = (obj["metadata"] as Record<string, string> | undefined)?.source === "test_radar_recovery";
  const _aiLabStages = _isRadarTestSetup ? [] : conversionStagesFor(event.type, obj as Record<string, unknown>);
  const _aiLabCreated = (event as unknown as { created?: number }).created;
  const _aiLabOccurredAt = typeof _aiLabCreated === "number" && Number.isFinite(_aiLabCreated)
    ? new Date(_aiLabCreated * 1000).toISOString() : null;
  // Les faits commerciaux du calendrier Croissance voyagent avec la meme marque,
  // pour la meme raison : l'ecriture est deja attendue, elle est atomique avec le
  // `processed`, et `billing_events.stripe_event_id` est unique — un webhook recu
  // dix fois ne peut donc pas doubler un chiffre. Aucune table nouvelle, aucune
  // requete supplementaire, et rien de la facturation n'est touche : on compte.
  const _growth = _isRadarTestSetup ? null : growthFactsFor({
    type: event.type,
    obj: obj as Record<string, unknown>,
    previousAttributes: (event as unknown as { data?: { previous_attributes?: Record<string, unknown> } })
      .data?.previous_attributes,
    createdUnix: typeof _aiLabCreated === "number" ? _aiLabCreated : NaN,
    isAddon: isAddonMetadata((obj as Record<string, unknown>)["metadata"]),
    isPlanSub: parsePlanFromSubscription(obj as Record<string, unknown>) !== null,
  });
  await markEventStatus("processed", {
    ...(standaloneAddonReconciled ? { reconciliation_required: false, code: null } : {}),
    ...(standaloneRefundReview ? { reconciliation_required: true, code: "addon_refund_review_required" } : {}),
    ...(standalonePrepaidReview ? { reconciliation_required: true, code: "addon_prepaid_cancellation_review_required" } : {}),
    ...(_aiLabStages.length > 0 && _aiLabOccurredAt
      ? { aiLabStages: _aiLabStages, aiLabOccurredAt: _aiLabOccurredAt, aiLabEmitted: false }
      : {}),
    ...(_growth ? { growthDay: _growth.day, growthFacts: _growth.facts } : {}),
  });

  // AI Lab — jalons `checkout`, `trial` et `paid`, en meilleur effort.
  //
  // Un seul point d'emission pour tous, et il est ici a dessein : on
  // n'annonce un jalon qu'apres un traitement reussi. Un doublon est deja sorti
  // plus haut, et un echec est parti en 500 — ni l'un ni l'autre n'arrive ici.
  //
  // `fp_lid` est RESOLU depuis `organizations`, ou Conversion B l'a copie a
  // l'activation. Il n'est pas copie dans Stripe : le webhook connait deja
  // `orgId`, la base est la source de verite, et dupliquer le jeton chez un
  // tiers creerait un second endroit a maintenir sans rien apporter.
  //
  // `occurred_at` vient de `event.created`, qui est stable par definition : un
  // rejeu Stripe porte le meme identifiant ET le meme horodatage, donc AI Lab
  // le reconnait comme doublon au lieu d'y voir une collision d'identifiant.
  void (async () => {
    try {
      const stages = _aiLabStages;
      const occurredAt = _aiLabOccurredAt;
      if (stages.length === 0 || !occurredAt || !orgId || !eventId) return;
      const { pool: _cePool } = await import("@workspace/db");
      const _ceClient = await _cePool.connect();
      let fpLid: string | null = null;
      try {
        const found = await _ceClient.query<{ fp_lid: string | null }>(
          `SELECT fp_lid FROM organizations WHERE id = $1`, [orgId]);
        fpLid = normalizeFpLid(found.rows[0]?.fp_lid);
      } finally {
        _ceClient.release();
      }
      if (!fpLid) return;

      // L'intention est deja inscrite : elle est partie avec la marque
      // `processed`, dans la MEME requete. Ici on n'ecrit plus que l'issue, dans
      // la colonne `metadata` que `billing_events` possede deja.
      //
      // Pourquoi la-bas et pas ici : `markEventStatus("processed")` precede
      // nécessairement cette emission — c'est ce qui garantit l'idempotence
      // Stripe, et l'inverser ferait rejouer des mutations d'habilitation. Une
      // intention ecrite ici, apres coup, pouvait donc etre perdue avec le
      // processus, et le jalon devenait alors INVISIBLE : Stripe ne reessaie pas
      // un evenement deja traite, et rien ne disait qu'il manquait. Fusionnee
      // dans l'ecriture attendue, elle ne peut plus etre dissociee de la marque :
      // ou les deux sont en base, ou aucune, et alors Stripe reessaie.
      //
      // `aiLabOccurredAt` est persiste avec l'intention, et non recalcule : un
      // rejeu doit presenter le MEME horodatage, sinon AI Lab y verrait une
      // collision d'identifiant au lieu d'un doublon. `billing_events.created_at`
      // ne peut pas servir a cela — c'est l'heure d'insertion en base, pas celle
      // de l'evenement Stripe.
      //
      // Aucune table nouvelle : un jalon perdu se lit desormais par une simple
      // requete sur les donnees persistees — les evenements porteurs de
      // `metadata->'aiLabStages'` dont `metadata->>'aiLabEmitted'` n'est pas
      // `true`.
      const noteEmission = async (fields: Record<string, unknown>): Promise<void> => {
        const c = await _cePool.connect();
        try {
          await c.query(
            `UPDATE billing_events
                SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb
              WHERE stripe_event_id = $1`,
            [eventId, JSON.stringify(fields)]);
        } finally {
          c.release();
        }
      };

      // Un meme evenement peut prouver DEUX etapes : la creation de l'abonnement
      // principal en essai prouve a la fois le checkout et l'essai. L'identifiant
      // porte donc l'etape — `event_id` est la cle primaire chez AI Lab, et deux
      // jalons distincts ne peuvent pas la partager. Il reste stable au rejeu,
      // puisque l'identifiant Stripe et l'etape le sont tous les deux.
      const outcomes: Record<string, string> = {};
      let allDelivered = true;
      for (const stage of stages) {
        const outcome = await queueConversionEvent({
          eventId: `stripe:${eventId}:${stage}`,
          stage,
          source: "stripe",
          fpLid,
          occurredAt,
        });
        outcomes[stage] = outcome;
        // `sent` et `duplicate` : le jalon est chez AI Lab. `queued` : il est
        // inscrit dans la file durable, qui le relivrera. Tout le reste reste
        // marque non emis, et le worker de la file le rattrape.
        if (outcome !== "sent" && outcome !== "duplicate" && outcome !== "queued") allDelivered = false;
      }
      await noteEmission(allDelivered
        ? { aiLabEmitted: true, aiLabOutcomes: outcomes }
        : { aiLabOutcomes: outcomes });
    } catch (err) {
      // Rien ne remonte : la mesure ne peut pas compromettre un encaissement.
      logger.warn({ err: (err as Error)?.name }, "[AI Lab] conversion emission skipped (non-fatal)");
    }
  })();

  res.json({ received: true });
}

// Canonical path + legacy path active in Stripe Dashboard
router.post("/webhooks/stripe", handleStripeWebhook);
router.post("/billing/webhook", handleStripeWebhook);

export default router;
