import { Router, type Request, type Response } from "express";
import { store } from "../services/store.js";
import { logger } from "../lib/logger.js";
import { sessionCookieSameSite } from "../lib/session-cookie.js";
import { ownerOnly, canAdmin, canWrite } from "../middlewares/requireRole.js";
import { PLAN_PRICE_IDS, PLAN_PRICE_IDS_TEST, ADDON_PRICE_IDS, ADDON_PRICE_IDS_TEST, getPlanPriceId, getAddonPriceId, priceModeFromStripeKey, isPriceNotConfiguredError, requireAddonPriceId, FLAG_ADDONS, QTY_ADDONS, PLAN_LIMITS, PLAN_INCLUDED_ADDONS, getIncludedAddonsForOrg, getPlanForPriceId } from "../lib/plans.js";
import { persistOrgData, loadOrgData, findOrgByStripeCustomer } from "../services/org-data.js";
import { loadBillingContext } from "../services/billing-context.js";
import { createStripeClient, getStripeCheckoutModeLog, getStripeKey, getPublishableKey } from "../services/stripe-factory.js";
import { ensureStripeCustomer } from "../services/ensure-stripe-customer.js";
import {
  classifyStripeRetrieveError, isWellFormedCheckoutSessionId, resolveVerifiedPlan, sessionBelongsToOrg,
} from "../services/billing-verify-guards.js";
import { createBillingQuote, quoteToStripeLineItems, type BillingQuote } from "../services/billing-quote.js";
import { ensureStripeScheduleTarget } from "../services/billing-schedule.js";
import {
  getUsageSummary, getMRRData, getSubscriptionAnalytics,
  startTrial, validateCoupon, getInvoices, trackBillingEvent,
} from "../services/billing-service.js";
import { mailer } from "../services/mailer.js";
import { createRateLimit } from "../middlewares/rateLimiter.js";
import { provisionPlanAddons } from "../services/addons-service.js";
import { getSession, invalidateAllSessions } from "../services/sessions.js";

import { requestExecutor } from "../lib/rls-misc-db.js";
/* PLAN_INCLUDED_ADDONS imported from plans.ts — do NOT duplicate here */

/** Dedicated billing rate limiters — do NOT share quota with reports/exports. */
const billingPortalRateLimit   = createRateLimit("billingPortalPerMinute");
const billingCheckoutRateLimit = createRateLimit("billingCheckoutPerMinute");
const billingDeleteRateLimit   = createRateLimit("billingDeletePerMinute");

// ── Stripe diagnostics gate ───────────────────────────────────────────────────
// Evaluated once at module load. Trim + lowercase so Render's " true" or "True"
// all resolve correctly. Never log the raw variable value.
const diagnosticsEnabled =
  String(process.env.BILLING_STRIPE_DIAGNOSTICS ?? "").trim().toLowerCase() === "true";

logger.info({
  event:           "billing_stripe_diagnostics_config",
  enabled:         diagnosticsEnabled,
  variablePresent: process.env.BILLING_STRIPE_DIAGNOSTICS != null,
}, "[Billing] diagnostics configuration");

const router = Router();

type AddonsMap = Record<string, boolean | number>;

// ── Input validation helpers ───────────────────────────────────────────────────
const ALLOWED_PLANS    = new Set<string>(["standard", "pro", "ultra"]);
const KNOWN_ADDON_KEYS = new Set<string>([...FLAG_ADDONS, ...QTY_ADDONS]);
const MAX_ADDON_QTY    = 500;
const AI_CREDIT_PACK_KEYS = new Set<string>(["aiCreditsPack50k", "aiCreditsPack200k", "aiCreditsPack500k"]);

/**
 * Read a subscription's current period end (epoch seconds), tolerant of the
 * Stripe API version 2026-04-22.dahlia change that moved `current_period_end`
 * off the subscription object and onto each subscription item.
 *
 * Order of resolution:
 *   1. sub.current_period_end            — older API versions
 *   2. sub.items.data[*].current_period_end (max) — 2026-04-22.dahlia+
 *   3. sub.trial_end                     — trialing subs whose period aligns to trial
 *
 * Returns null when none is available.
 */
export function subPeriodEnd(sub: unknown): number | null {
  if (!sub || typeof sub !== "object") return null;
  const s = sub as {
    current_period_end?: number | null;
    trial_end?: number | null;
    items?: { data?: Array<{ current_period_end?: number | null }> } | null;
  };
  if (typeof s.current_period_end === "number") return s.current_period_end;
  const items = s.items?.data ?? [];
  let maxItemEnd: number | null = null;
  for (const it of items) {
    if (typeof it.current_period_end === "number") {
      maxItemEnd = maxItemEnd === null ? it.current_period_end : Math.max(maxItemEnd, it.current_period_end);
    }
  }
  if (maxItemEnd !== null) return maxItemEnd;
  if (typeof s.trial_end === "number") return s.trial_end;
  return null;
}

/** Validates and normalises a plan string. Sends 400 + returns null on failure. */
function parsePlan(raw: unknown, res: Response): string | null {
  if (raw === undefined || raw === null || raw === "") {
    res.status(400).json({ error: "plan requis — valeurs acceptées : standard, pro, ultra" });
    return null;
  }
  if (typeof raw !== "string") {
    const typ = Array.isArray(raw) ? "array" : typeof raw;
    res.status(400).json({ error: `plan doit être une chaîne de caractères (reçu : ${typ})` });
    return null;
  }
  const p = raw.trim().toLowerCase();
  if (!ALLOWED_PLANS.has(p)) {
    res.status(400).json({ error: `Plan inconnu : "${raw}". Plans autorisés : standard, pro, ultra` });
    return null;
  }
  return p;
}

/** Like parsePlan but returns defaultPlan when the field is absent (undefined only — null still fails). */
function parsePlanWithDefault(raw: unknown, defaultPlan: string, res: Response): string | null {
  if (raw === undefined) return defaultPlan;
  return parsePlan(raw, res);
}

/** Validates the addons object. Sends 400 + returns null on failure. */
function parseAddons(raw: unknown, res: Response): AddonsMap | null {
  if (raw === undefined || raw === null) return {};
  if (Array.isArray(raw) || typeof raw !== "object") {
    res.status(400).json({ error: 'addons doit être un objet (ex: { "whiteLabel": true })' });
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const result: AddonsMap = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!KNOWN_ADDON_KEYS.has(key)) {
      res.status(400).json({ error: `Add-on inconnu : "${key}"` });
      return null;
    }
    if (typeof val === "boolean") { result[key] = val; continue; }
    if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val)) {
      const typ = Array.isArray(val) ? "array" : typeof val;
      res.status(400).json({ error: `Quantité invalide pour "${key}" : entier attendu (reçu : ${typ})` });
      return null;
    }
    if (val <= 0) { res.status(400).json({ error: `Quantité invalide pour "${key}" : doit être > 0` }); return null; }
    if (val > MAX_ADDON_QTY) { res.status(400).json({ error: `Quantité invalide pour "${key}" : maximum ${MAX_ADDON_QTY}` }); return null; }
    result[key] = val;
  }
  return result;
}


router.post("/billing/create-checkout-session", billingCheckoutRateLimit, ownerOnly, async (req: Request, res: Response) => {
  res.redirect(307, "/api/billing/checkout");
});

// ── POST /billing/checkout ───────────────────────────────────────────────────
router.post("/billing/checkout", billingCheckoutRateLimit, ownerOnly, async (req: Request, res: Response) => {
  const plan = parsePlan(req.body?.plan, res);
  if (plan === null) return;
  const addons = parseAddons(req.body?.addons, res);
  if (addons === null) return;
  const orgId = req.orgId ?? "default";

  // Load billing state from DB — never from the in-memory store singleton
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  // Guard: reject if a subscription is already active — direct to upgrade instead
  const currentStatus = billingCtx.subscriptionStatus;
  if (currentStatus === "active" || currentStatus === "trialing") {
    logger.warn({ currentStatus, plan, orgId }, "[Billing] checkout blocked — subscription already active");
    res.status(409).json({
      error: "subscription_already_active",
      message: "Vous avez déjà un abonnement actif. Utilisez la mise à niveau pour changer de plan.",
      redirectTo: "/api/billing/upgrade",
    });
    return;
  }

  const stripeKey = getStripeKey();
  const publicUrl = process.env["PUBLIC_URL"] || "http://localhost:3001";

  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      logger.error("[Billing] STRIPE_SECRET_KEY not set in production — checkout unavailable");
      res.status(503).json({ error: "Payment service not configured. Contact support." });
      return;
    }
    logger.warn("[Billing] STRIPE_SECRET_KEY not set — returning mock checkout URL (dev only)");
    res.json({ url: `https://checkout.stripe.com/c/pay/test_mock_${plan}_${Date.now()}`, plan, mock: true });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);

    const customerId = await ensureStripeCustomer(orgId, billingCtx, stripeKey);

    // Belt-and-suspenders Stripe-side check for stale DB subscription_status
    if (customerId) {
      const existingSubs = await stripe.subscriptions.list({ customer: customerId, status: "active", limit: 1 });
      if (existingSubs.data.length > 0) {
        logger.warn({ customerId, plan, orgId }, "[Billing] checkout blocked by Stripe — active subscription exists");
        res.status(409).json({
          error: "subscription_already_active",
          message: "Vous avez déjà un abonnement actif. Utilisez la mise à niveau pour changer de plan.",
          redirectTo: "/api/billing/upgrade",
        });
        return;
      }
      const trialingSubs = await stripe.subscriptions.list({ customer: customerId, status: "trialing", limit: 1 });
      if (trialingSubs.data.length > 0) {
        logger.warn({ customerId, plan, orgId }, "[Billing] checkout blocked by Stripe — trialing subscription exists");
        res.status(409).json({
          error: "subscription_already_active",
          message: "Vous êtes en période d'essai. Vous ne pouvez pas créer un second abonnement.",
          redirectTo: "/api/billing/upgrade",
        });
        return;
      }
    }

    // ── Trial eligibility — canonical org-level gate ──────────────────────────
    // The canonical source is billingCtx.trialConsumedAt (organizations table,
    // normalized from legacy org_settings by loadOrgData if needed).
    // A new Stripe Customer must NEVER reset the trial — only the org's own
    // trialConsumedAt determines eligibility.  hasStripeSubHistory is kept as a
    // secondary Stripe-side guard to block edge cases where trialConsumedAt
    // hasn't been normalized yet (e.g., first request after DB gap).
    let hasStripeSubHistory = false;
    if (customerId) {
      const allSubs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 1 });
      hasStripeSubHistory = allSubs.data.length > 0;
    }
    const grantTrial = !billingCtx.trialConsumedAt && !hasStripeSubHistory;

    /* Canonical quote — the single place line items, plan inclusions and trial
       length are derived. This route used to build its own Stripe items and
       hardcode a 14-day trial, which is exactly how the dashboard price and the
       charged price drifted apart. */
    let quote: BillingQuote;
    try {
      quote = createBillingQuote({
        plan,
        addons,
        trialEligible: grantTrial,
        mechanism: "checkout_session",
      });
    } catch (error) {
      if (isPriceNotConfiguredError(error)) {
        res.status(error.status).json({ error: "Le prix Stripe de ce mode n'est pas configure pour cette selection.", code: error.code, key: error.priceKey, mode: error.mode });
        return;
      }
      const code = error instanceof Error ? error.message : "INVALID_SELECTION";
      res.status(400).json({ error: "Sélection non facturable.", code });
      return;
    }

    const lineItems = quoteToStripeLineItems(quote);

    if (lineItems.length === 0) {
      if (process.env["NODE_ENV"] !== "production") {
        logger.warn(`[Billing] No price IDs configured for plan="${plan}" — returning mock checkout (dev only)`);
        res.json({ url: `https://checkout.stripe.com/c/pay/test_mock_${plan}_${Date.now()}`, plan, mock: true });
        return;
      }
      const errMsg = plan
        ? `No Stripe price configured for plan "${plan}". Set STRIPE_PRICE_${plan.toUpperCase()} env var.`
        : "No Stripe price configured for the selected add-ons. Contact support.";
      res.status(400).json({ error: errMsg });
      return;
    }

    // Always embed plan in subscription metadata so parsePlanFromSubscription
    // can identify the plan from customer.subscription.created/updated webhooks
    // without relying on price-ID mapping (which may not cover all test-mode IDs).
    const subscriptionData: Record<string, unknown> = {
      metadata: { plan: plan.toLowerCase(), orgId },
    };
    if (quote.trialEligible) {
      subscriptionData["trial_period_days"] = quote.trialDays;
      logger.info({ plan, orgId, trialDays: quote.trialDays }, "[Billing] Granting trial — confirmed first-time subscriber");
    } else {
      logger.info({ plan, trialConsumedAt: billingCtx.trialConsumedAt, hasStripeSubHistory, orgId }, "[Billing] Skipping trial — prior subscription history");
    }

    logger.info(getStripeCheckoutModeLog(stripeKey), "[BillingCertification] Checkout Session mode");
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: lineItems,
      subscription_data: subscriptionData,
      success_url: `${publicUrl}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${publicUrl}/cancel.html?next=${encodeURIComponent("/pricing.html")}`,
      metadata: { plan, addons: JSON.stringify(addons) },
    });

    res.json({ url: session.url, plan, quote });
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to create Stripe checkout session");
    res.status(500).json({ error: "Failed to create checkout session" });
  }
});

// ── GET /billing/verify ──────────────────────────────────────────────────────
router.get("/billing/verify", async (req: Request, res: Response) => {
  const sessionId = String(req.query["session_id"] || "");
  if (!sessionId) { res.status(400).json({ error: "session_id required" }); return; }
  if (!isWellFormedCheckoutSessionId(sessionId)) {
    res.status(400).json({ error: "session_id invalide", code: "INVALID_SESSION_ID" });
    return;
  }

  const stripeKey = getStripeKey();

  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      logger.error("[Billing] STRIPE_SECRET_KEY not set in production — verify unavailable");
      res.status(503).json({ error: "Payment service not configured. Contact support." });
      return;
    }
    logger.warn("[Billing] STRIPE_SECRET_KEY not set — mock verify (dev only)");
    res.json({ ok: true, mock: true });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);
    let session: Awaited<ReturnType<typeof stripe.checkout.sessions.retrieve>>;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["subscription"] });
    } catch (retrieveErr) {
      const failure = classifyStripeRetrieveError(retrieveErr);
      // Cause journalisee sans donnee personnelle : type + code Stripe, jamais le message ni le session_id.
      logger.warn({ stripeType: failure.stripeType, stripeCode: failure.stripeCode, httpStatus: failure.status, orgId: req.orgId ?? "default" },
        "[Billing] verify: Stripe checkout session retrieve failed");
      res.status(failure.status).json({ error: failure.error, code: failure.code });
      return;
    }

    // ── Propriete de la session : AVANT toute lecture d'etat, ecriture ou broadcast ──
    const orgIdVerify = req.orgId ?? "default";
    const billingCtx = await loadBillingContext(orgIdVerify, requestExecutor(req));
    if (!sessionBelongsToOrg(session as never, orgIdVerify, billingCtx.stripeCustomerId)) {
      logger.warn({ orgId: orgIdVerify, httpStatus: 403 },
        "[Billing] Checkout verification rejected — session does not belong to the authenticated organization");
      res.status(403).json({ error: "Cette session de paiement ne correspond pas à votre organisation.", code: "SESSION_NOT_OWNED" });
      return;
    }

    if (session.payment_status !== "paid" && session.status !== "complete") {
      res.status(402).json({ error: "Payment not completed", status: session.status });
      return;
    }

    // ── Detect checkout type from metadata ─────────────────────────────────────
    // Hosted add-on/credit checkouts must never fall through to the legacy
    // default-plan path below. Their entitlement is written by the webhook.
    const sessionMeta = (session.metadata ?? {}) as Record<string, string>;
    const checkoutType: string = sessionMeta["flowpoint_checkout_type"] ?? sessionMeta["type"] ?? "subscription";
    const sessionAddonKey = String(sessionMeta["addonKey"] ?? "").trim();
    const sessionPackKey = String(sessionMeta["pack"] ?? "").trim();
    const immediateAddonKeys = String(sessionMeta["immediate_addons"] ?? "")
      .split(",")
      .map(key => key.trim())
      .filter(Boolean);
    const aiCreditPacks = String(sessionMeta["ai_credits"] ?? "")
      .split(",")
      .map(key => key.trim())
      .filter(key => AI_CREDIT_PACK_KEYS.has(key));
    const isAiCreditsOnly =
      checkoutType === "ai_credits_only" ||
      checkoutType === "ai_credits" ||
      sessionMeta["type"] === "ai_credits" ||
      AI_CREDIT_PACK_KEYS.has(sessionAddonKey) ||
      AI_CREDIT_PACK_KEYS.has(sessionPackKey);
    const hasAiCreditPurchase = isAiCreditsOnly || aiCreditPacks.length > 0;
    const isAddonCheckout = !isAiCreditsOnly &&
      (checkoutType === "addon_only" || Boolean(sessionAddonKey));

    const requestedAddonKeys = Array.from(new Set([
      ...(sessionAddonKey && !isAiCreditsOnly ? [sessionAddonKey] : []),
      ...immediateAddonKeys,
    ]));
    if (requestedAddonKeys.some(key => !KNOWN_ADDON_KEYS.has(key))) {
      res.status(422).json({ error: "Add-on inconnu dans la session de paiement." });
      return;
    }

    // AI credit packs can be combined with a plan or add-ons in public Checkout.
    // Do not acknowledge any part of such a purchase until its session/org-scoped
    // purchase ledger row exists.
    let verifiedAiCredits = 0;
    if (hasAiCreditPurchase) {
      if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
        res.status(session.status === "complete" ? 202 : 402).json({
          ok: false,
          pending: session.status === "complete",
          status: session.status === "complete" ? "processing" : session.status,
          checkoutType,
        });
        return;
      }
      const { pool: verifyPool } = await import("@workspace/db");
      const purchase = await verifyPool.query<{ credits: number | string }>(
        `SELECT COALESCE(SUM(credits), 0)::text AS credits
           FROM ai_credit_purchases
          WHERE stripe_session_id = $1 AND org_id::text = $2
        `,
        [sessionId, orgIdVerify],
      );
      verifiedAiCredits = Number(purchase.rows[0]?.credits ?? 0);
      if (verifiedAiCredits <= 0) {
        res.status(202).json({ ok: false, pending: true, status: "processing", checkoutType });
        return;
      }
      logger.info({ checkoutType, credits: verifiedAiCredits, sessionId, orgId: orgIdVerify }, "[Billing] AI credits session verified from purchase ledger");
    }

    // Credit-only sessions have no subscription state to persist.
    if (isAiCreditsOnly) {
      res.json({ ok: true, checkoutType, credits: verifiedAiCredits });
      return;
    }

    // Direct add-on checkouts and hosted add-on-only carts are activated by
    // Stripe's webhook. Never infer a plan or show success while that write is
    // still pending.
    if (isAddonCheckout || immediateAddonKeys.length > 0) {
      const addonKeys = requestedAddonKeys;
      if (!addonKeys.length) {
        res.status(422).json({ error: "Add-ons inconnus dans la session de paiement." });
        return;
      }
      if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
        res.status(session.status === "complete" ? 202 : 402).json({
          ok: false,
          pending: session.status === "complete",
          status: session.status === "complete" ? "processing" : session.status,
          checkoutType: isAddonCheckout ? "addon_only" : checkoutType,
        });
        return;
      }
      const requestedQuantity = Math.max(1, parseInt(sessionMeta["quantity"] ?? "1", 10) || 1);
      const missingAddons = addonKeys.filter(key => {
        const value = billingCtx.addons[key];
        if (value !== true && !(typeof value === "number" && value > 0)) return true;
        return key === sessionAddonKey && QTY_ADDONS.has(key) &&
          typeof value === "number" && value < requestedQuantity;
      });
      if (missingAddons.length) {
        res.status(202).json({
          ok: false,
          pending: true,
          status: "processing",
          checkoutType: isAddonCheckout ? "addon_only" : checkoutType,
        });
        return;
      }
      if (isAddonCheckout) {
        res.json({
          ok: true,
          checkoutType: "addon_only",
          addonKeys,
          ...(verifiedAiCredits > 0 ? { credits: verifiedAiCredits } : {}),
        });
        return;
      }
    }

    const verifiedSub = typeof session.subscription === "object" && session.subscription
      ? session.subscription as { id?: string; status?: string; metadata?: Record<string, string> | null;
          items?: { data?: Array<{ price?: { id?: string } | null }> } }
      : null;
    const VALID_PLANS = ["standard", "pro", "ultra"];
    let planFromSub: string | null = null;
    for (const item of verifiedSub?.items?.data ?? []) {
      const found = item?.price?.id ? getPlanForPriceId(item.price.id, stripeKey) : null;
      if (found) { planFromSub = found; break; }
    }
    const metaPlan = String(sessionMeta["selected_plan"] || sessionMeta["plan"] || "").trim().toLowerCase();
    const planMeta = planFromSub ?? (VALID_PLANS.includes(metaPlan) ? metaPlan : "");
    if (!verifiedSub?.id || !VALID_PLANS.includes(planMeta) ||
        !["active", "trialing"].includes(String(verifiedSub.status ?? ""))) {
      logger.warn({ checkoutType, sessionId, orgId: orgIdVerify }, "[Billing] verify: no valid plan subscription in session — nothing persisted");
      res.status(422).json({ ok: false, error: "Aucun abonnement valide dans cette session de paiement.", code: "PLAN_UNRESOLVED", checkoutType });
      return;
    }
    const currentCtx = await loadBillingContext(orgIdVerify, requestExecutor(req));
    if (currentCtx.stripeSubscriptionId && currentCtx.stripeSubscriptionId !== verifiedSub.id &&
        ["active", "trialing", "past_due"].includes(String(currentCtx.subscriptionStatus ?? ""))) {
      logger.warn({ checkoutType, sessionId, orgId: orgIdVerify }, "[Billing] verify: session subscription is not the organization's current subscription — nothing persisted");
      res.status(409).json({ ok: false, error: "Cette session ne correspond pas à l'abonnement actuel.", code: "SUBSCRIPTION_MISMATCH", checkoutType });
      return;
    }
    store.broadcastPlanUpdate(planMeta, orgIdVerify);

    let addonsMeta: Record<string, boolean | number> = {};
    try { addonsMeta = JSON.parse(sessionMeta["addons"] || "{}"); } catch {}

    const activatedAddons: Record<string, unknown> = {};
    for (const key of FLAG_ADDONS) {
      if (addonsMeta[key] !== undefined) activatedAddons[key] = !!addonsMeta[key];
    }
    for (const key of QTY_ADDONS) {
      if (addonsMeta[key] !== undefined) activatedAddons[key] = Number(addonsMeta[key] || 0);
    }

    // Persist billing state to organizations (new source of truth) + mirror to org_settings
    const subscription = typeof session.subscription === "object" && session.subscription
      ? session.subscription as { id?: string; status?: string; trial_end?: number | null }
      : null;
    const trialEndsAt = subscription?.trial_end
      ? new Date(subscription.trial_end * 1000).toISOString()
      : billingCtx.trialEndsAt ?? undefined;
    await persistOrgData(orgIdVerify, {
      plan: planMeta,
      subscriptionStatus: subscription?.status ?? (trialEndsAt ? "trialing" : "active"),
      stripeCustomerId: session.customer ? String(session.customer) : (billingCtx.stripeCustomerId ?? undefined),
      stripeSubscriptionId: subscription?.id ?? billingCtx.stripeSubscriptionId ?? undefined,
      trialEndsAt,
    }).catch(err => logger.error({ err }, "[Billing] Failed to persist billing state after checkout verify"));
    logger.info({ plan: planMeta, sessionId, orgId: orgIdVerify }, "[Billing] Checkout verified — plan activated");

    res.json({
      ok: true,
      plan: planMeta,
      checkoutType,
      ...(verifiedAiCredits > 0 ? { credits: verifiedAiCredits } : {}),
    });
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to verify checkout session");
    res.status(500).json({ error: "Failed to verify checkout session" });
  }
});

// ── POST /billing/portal ─────────────────────────────────────────────────────
router.post("/billing/portal", billingPortalRateLimit, ownerOnly, async (req: Request, res: Response) => {
  const stripeKey = getStripeKey();
  const publicUrl = process.env["PUBLIC_URL"] || "http://localhost:3001";
  const returnUrl = process.env["STRIPE_RETURN_URL"] || `${publicUrl}/dashboard`;

  // ── Log 1/3 : request received (before any async work) ────────────────────
  if (diagnosticsEnabled) {
    logger.info({
      event:     "billing_portal_request_received",
      requestId: (req as unknown as Record<string, unknown>)["id"]
                   ?? (req.headers["x-request-id"] as string | undefined)
                   ?? `portal-${Date.now()}`,
      orgId:     req.orgId ?? "default",
    }, "[Billing] billing_portal_request_received");
  }

  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      logger.error("[Billing] STRIPE_SECRET_KEY not set in production — portal unavailable");
      res.status(503).json({ error: "Payment service not configured. Contact support." });
      return;
    }
    logger.warn("[Billing] STRIPE_SECRET_KEY not set — returning mock portal URL (dev only)");
    res.json({ url: `https://billing.stripe.com/p/session/test_mock_${Date.now()}` });
    return;
  }

  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
  // Snapshot the DB value BEFORE ensureStripeCustomer so we can tell whether
  // a new Customer was created during this call (customerCreated = true).
  const dbStripeCustomerId: string | null = billingCtx.stripeCustomerId ?? null;

  let customerId: string;
  try {
    customerId = await ensureStripeCustomer(orgId, billingCtx, stripeKey);
  } catch (ensureErr) {
    logger.error({ ensureErr, orgId }, "[Billing] portal: ensureStripeCustomer failed");
    res.status(503).json({ error: "stripe_unavailable", message: "Impossible de créer le portail — réessayez dans quelques secondes." });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);
    const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });

    if (diagnosticsEnabled) {
      // Never log: Stripe keys, full portal URL, session token, email, or secrets.
      logger.info({
        event:                    "billing_portal_customer_resolution",
        requestId:                (req.headers["x-request-id"] as string | undefined) ?? `portal-${Date.now()}`,
        userId:                   (req as unknown as Record<string, unknown>)["userId"] ?? orgId,
        orgId,
        dbStripeCustomerId,
        resolvedStripeCustomerId: customerId,
        customerCreated:          !dbStripeCustomerId || dbStripeCustomerId !== customerId,
        portalSessionId:          session.id,
        lockAcquired:             true,
        transactionCommitted:     true,
      }, "[Billing] billing_portal_customer_resolution");
    }

    res.json({ url: session.url });
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to create Stripe portal session");
    res.status(500).json({ error: "Failed to create billing portal session" });
  }
});

// ── GET /billing/usage ───────────────────────────────────────────────────────
router.get("/billing/usage", async (req: Request, res: Response) => {
  const orgId = req.orgId ?? "default";
  try {
    const usage = await getUsageSummary(orgId);
    res.json(usage);
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to get usage");
    res.status(500).json({ error: "Failed to retrieve usage data" });
  }
});

// ── GET /billing/analytics ───────────────────────────────────────────────────
router.get("/billing/analytics", async (req: Request, res: Response) => {
  const orgId = req.orgId ?? "default";
  try {
    const analytics = await getSubscriptionAnalytics(orgId);
    res.json(analytics);
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to get analytics");
    res.status(500).json({ error: "Failed to retrieve subscription analytics" });
  }
});

// ── GET /billing/mrr ─────────────────────────────────────────────────────────
router.get("/billing/mrr", async (req: Request, res: Response) => {
  const orgId = req.orgId ?? "default";
  try {
    const mrr = await getMRRData(orgId);
    res.json(mrr);
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to get MRR data");
    res.status(500).json({ error: "Failed to retrieve MRR data" });
  }
});

// ── GET /billing/invoices ────────────────────────────────────────────────────
router.get("/billing/invoices", async (req: Request, res: Response) => {
  const limit = Math.min(Number((req.query as Record<string, string>)["limit"] || 20), 100);
  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
  const stripeCustomerId = billingCtx.stripeCustomerId ?? undefined;
  try {
    const result = await getInvoices(limit, stripeCustomerId);
    res.json(result);
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to get invoices");
    res.status(500).json({ error: "Failed to retrieve invoices" });
  }
});

// ── GET /billing/payment-methods ─────────────────────────────────────────────
router.get("/billing/payment-methods", async (req: Request, res: Response) => {
  const orgId = req.orgId ?? "default";
  const stripeKey = getStripeKey();
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
  const stripeCustomerId = billingCtx.stripeCustomerId ?? undefined;

  if (!stripeKey || !stripeCustomerId) {
    res.json({ paymentMethods: [] });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);
    const [pmList, customer, subList] = await Promise.all([
      stripe.paymentMethods.list({ customer: stripeCustomerId, type: "card" }),
      stripe.customers.retrieve(stripeCustomerId),
      stripe.subscriptions.list({ customer: stripeCustomerId, limit: 1, status: "active" }),
    ]);

    const defaultPmId =
      !customer.deleted && customer.invoice_settings?.default_payment_method
        ? (typeof customer.invoice_settings.default_payment_method === "string"
            ? customer.invoice_settings.default_payment_method
            : (customer.invoice_settings.default_payment_method as { id: string }).id)
        : null;

    // Also capture the subscription's default_payment_method (set by Checkout sessions)
    const subDefaultPmId = subList.data[0]?.default_payment_method
      ? (typeof subList.data[0].default_payment_method === "string"
          ? subList.data[0].default_payment_method
          : (subList.data[0].default_payment_method as { id: string }).id)
      : null;

    type StripePmCard = { id: string; card?: { brand?: string; last4?: string; exp_month?: number; exp_year?: number } };
    const pmMap = new Map<string, StripePmCard>((pmList.data as StripePmCard[]).map((pm) => [pm.id, pm]));

    // If the subscription's PM is not in the customer's card list, fetch it explicitly
    if (subDefaultPmId && !pmMap.has(subDefaultPmId)) {
      try {
        const subPm = await stripe.paymentMethods.retrieve(subDefaultPmId) as StripePmCard;
        if (subPm?.card) pmMap.set(subPm.id, subPm);
      } catch { /* non-fatal */ }
    }

    const effectiveDefaultId = defaultPmId ?? subDefaultPmId;
    const paymentMethods = Array.from(pmMap.values()).map((pm) => ({
      id:       pm.id,
      brand:    pm.card?.brand ?? "card",
      last4:    pm.card?.last4 ?? "????",
      expMonth: pm.card?.exp_month ?? 0,
      expYear:  pm.card?.exp_year  ?? 0,
      isDefault: pm.id === effectiveDefaultId,
    }));

    res.json({ paymentMethods });
  } catch (err: unknown) {
    // ── resource_missing : customer deleted or never existed in Stripe ────────
    // Treat this as a desynchronised billing state, not a server failure.
    // Clear the stale ID from DB and return an empty list — do NOT create a new
    // customer here (that belongs to the billing checkout workflow only).
    const stripeCode = (err as { code?: string })?.code;
    if (stripeCode === "resource_missing") {
      logger.warn(
        { orgId, stripeCustomerId },
        "[Billing] payment-methods: Stripe customer not found (deleted or wrong env) — clearing stale ID from DB",
      );
      try {
        const { pool: cleanPool } = await import("@workspace/db");
        await Promise.all([
          cleanPool.query(
            `UPDATE organizations SET stripe_customer_id = NULL WHERE id = $1 AND stripe_customer_id = $2`,
            [orgId, stripeCustomerId],
          ),
          cleanPool.query(
            `UPDATE org_settings SET stripe_customer_id = '' WHERE org_id = $1 AND stripe_customer_id = $2`,
            [orgId, stripeCustomerId],
          ).catch(() => {}), // org_settings may not have this row — non-fatal
        ]);
      } catch (cleanErr: unknown) {
        logger.warn({ cleanErr, orgId }, "[Billing] payment-methods: failed to clear stale stripeCustomerId (non-fatal)");
      }
      res.json({ paymentMethods: [] });
      return;
    }
    // ── All other errors are genuine server failures ───────────────────────────
    logger.error({ err, orgId }, "[Billing] Failed to get payment methods");
    res.status(500).json({ error: "Failed to retrieve payment methods" });
  }
});

// ── POST /billing/trial ──────────────────────────────────────────────────────
router.post("/billing/trial", ownerOnly, async (req: Request, res: Response) => {
  const plan = parsePlanWithDefault(req.body?.plan, "pro", res);
  if (plan === null) return;
  const rawDays = req.body?.days;
  const days = (rawDays === undefined)
    ? 14
    : (typeof rawDays === "number" && Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 30)
      ? rawDays
      : null;
  if (days === null) { res.status(400).json({ error: "days doit être un entier entre 1 et 30" }); return; }
  const orgId = req.orgId ?? "default";

  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
  if (billingCtx.subscriptionStatus === "active" || billingCtx.subscriptionStatus === "trialing") {
    res.status(409).json({ error: "Vous avez déjà un abonnement actif ou en période d'essai" });
    return;
  }
  try {
    const result = await startTrial(plan, days, orgId);
    await trackBillingEvent("trial_started", { days, ...result }, orgId).catch(() => {});
    res.json(result);
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to start trial");
    res.status(500).json({ error: "Failed to start trial" });
  }
});

// ── POST /billing/coupon/validate ────────────────────────────────────────────
router.post("/billing/coupon/validate", canAdmin, async (req: Request, res: Response) => {
  const { code } = req.body as { code?: string };
  if (!code) { res.status(400).json({ error: "Coupon code requis" }); return; }
  try {
    const result = await validateCoupon(String(code).trim().toUpperCase());
    res.json(result);
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to validate coupon");
    res.status(500).json({ error: "Impossible de valider le coupon" });
  }
});

// ── POST /billing/cancel ─────────────────────────────────────────────────────
router.post("/billing/cancel", ownerOnly, async (req: Request, res: Response) => {
  const { atPeriodEnd = true } = req.body as { atPeriodEnd?: boolean };
  const stripeKey = getStripeKey();
  const orgId = req.orgId ?? "default";

  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  if (!stripeKey || !billingCtx.stripeCustomerId) {
    await persistOrgData(orgId, { subscriptionStatus: "canceled" }).catch(() => {});
    logger.warn({ orgId }, "[Billing] cancel: no Stripe key or customerId — marking canceled in DB");
    res.json({ ok: true, cancelAtPeriodEnd: atPeriodEnd, mock: true });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);
    // List ALL subscriptions (active, trialing, past_due, unpaid, incomplete)
    // using auto-pagination so we never miss a live sub hidden behind page 2+.
    const TERMINAL = new Set(["canceled", "incomplete_expired"]);
    const allSubsArr = await stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "all" }).autoPagingToArray({ limit: 200 });
    type StripeSub = { id: string; status: string; current_period_end: number; trial_end?: number | null };
    const liveSubs = (allSubsArr as StripeSub[]).filter((s: StripeSub) => !TERMINAL.has(s.status));
    // Prefer active > trialing > any other live status
    const sub = liveSubs.find((s: StripeSub) => s.status === "active")
      ?? liveSubs.find((s: StripeSub) => s.status === "trialing")
      ?? liveSubs[0];
    if (!sub) {
      // Self-heal: DB says active/trialing but Stripe has no non-canceled subscription.
      // Correct the DB rather than returning a confusing 404 to the user.
      await persistOrgData(orgId, { subscriptionStatus: "canceled" }).catch(() => {});
      logger.warn({ orgId }, "[Billing] cancel: no live Stripe subscription found — self-healing DB status to canceled");
      res.json({ ok: true, selfHealed: true, message: "Abonnement déjà résilié — statut mis à jour." });
      return;
    }

    const email = billingCtx.email ?? req.orgContext?.email;

    if (atPeriodEnd) {
      await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
      const _cancelAt = subPeriodEnd(sub);
      if (email) {
        mailer.sendSubscriptionCanceled({
          to: email, name: email.split("@")[0], plan: billingCtx.plan,
          cancelDate: _cancelAt ? new Date(_cancelAt * 1000).toLocaleDateString("fr-FR") : null,
        }).catch(() => {});
      }
      res.json({ ok: true, cancelAtPeriodEnd: true, cancelAt: _cancelAt });
    } else {
      await stripe.subscriptions.cancel(sub.id);
      await persistOrgData(orgId, { subscriptionStatus: "canceled" }).catch(() => {});
      if (email) {
        mailer.sendSubscriptionCanceled({
          to: email, name: email.split("@")[0], plan: billingCtx.plan, cancelDate: null,
        }).catch(() => {});
      }
      res.json({ ok: true, cancelAtPeriodEnd: false });
    }
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to cancel subscription");
    res.status(500).json({ error: "Failed to cancel subscription" });
  }
});

// ── POST /billing/reactivate ──────────────────────────────────────────────────
// Removes cancel_at_period_end flag — restores automatic renewal.
router.post("/billing/reactivate", ownerOnly, async (req: Request, res: Response) => {
  const stripeKey = getStripeKey();
  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  if (!stripeKey || !billingCtx.stripeCustomerId) {
    await persistOrgData(orgId, { subscriptionStatus: "active" }).catch(() => {});
    logger.warn({ orgId }, "[Billing] reactivate: no Stripe key — marking active in DB (mock)");
    res.json({ ok: true, reactivated: true, mock: true });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);
    // Look for active OR trialing subscription with cancel_at_period_end=true
    const [activeSubs, trialSubs] = await Promise.all([
      stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "active",   limit: 5 }),
      stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "trialing", limit: 5 }),
    ]);
    const allSubs = [...activeSubs.data, ...trialSubs.data];
    const sub = allSubs.find((s) => s.cancel_at_period_end);

    if (!sub) {
      res.status(404).json({ error: "Aucun abonnement en cours d'annulation trouvé." });
      return;
    }

    await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false });
    const newStatus = sub.status === "trialing" ? "trialing" : "active";
    await persistOrgData(orgId, { subscriptionStatus: newStatus }).catch(() => {});

    const email = billingCtx.email ?? req.orgContext?.email;
    if (email) {
      mailer.sendSubscriptionReactivated({
        to: email, name: email.split("@")[0], plan: billingCtx.plan,
      }).catch(() => {});
    }

    store.broadcastPlanUpdate(billingCtx.plan, orgId);
    logger.info({ orgId, subId: sub.id, newStatus }, "[Billing] Subscription reactivated");
    res.json({ ok: true, reactivated: true, status: newStatus });
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to reactivate subscription");
    res.status(500).json({ error: "Failed to reactivate subscription" });
  }
});

// ── POST /billing/cancel-trial ────────────────────────────────────────────────
// Cancels an active trial immediately or at period end.
router.post("/billing/cancel-trial", ownerOnly, async (req: Request, res: Response) => {
  const { atPeriodEnd = false } = req.body as { atPeriodEnd?: boolean };
  const stripeKey = getStripeKey();
  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  if (!stripeKey || !billingCtx.stripeCustomerId) {
    await persistOrgData(orgId, { subscriptionStatus: "canceled" }).catch(() => {});
    logger.warn({ orgId }, "[Billing] cancel-trial: no Stripe key — marking canceled in DB (mock)");
    res.json({ ok: true, mock: true });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);
    // List ALL subscriptions using auto-pagination to detect every possible transition
    const CANCEL_TERMINAL = new Set(["canceled", "incomplete_expired"]);
    const allCancelSubsArr = await stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "all" }).autoPagingToArray({ limit: 200 });
    type CancelSub = { id: string; status: string; trial_end?: number | null; current_period_end: number };
    const liveCancelSubs = (allCancelSubsArr as CancelSub[]).filter((s: CancelSub) => !CANCEL_TERMINAL.has(s.status));
    const trialSub  = liveCancelSubs.find((s: CancelSub) => s.status === "trialing");
    const activeSub = liveCancelSubs.find((s: CancelSub) => s.status === "active" || s.status === "past_due");

    if (!trialSub) {
      if (activeSub) {
        // Trial already transitioned to paid subscription — correct the DB and
        // tell the frontend to use the regular cancel flow instead.
        // Return 200 (not 409) so apiFetch/apiAction can read the response body.
        await persistOrgData(orgId, { subscriptionStatus: "active" }).catch(() => {});
        logger.info({ orgId, subId: activeSub.id }, "[Billing] cancel-trial: trial transitioned to active — DB corrected");
        res.json({
          ok: false,
          transitioned: true,
          error: "Votre essai est déjà converti en abonnement actif. Utilisez « Annuler l'abonnement » à la place.",
        });
        return;
      }
      // No live subscription at all — self-heal
      await persistOrgData(orgId, { subscriptionStatus: "canceled" }).catch(() => {});
      logger.warn({ orgId }, "[Billing] cancel-trial: no trialing Stripe subscription found — self-healing DB status to canceled");
      res.json({ ok: true, selfHealed: true, message: "Essai déjà terminé — statut mis à jour." });
      return;
    }
    const sub = trialSub;

    const email = billingCtx.email ?? req.orgContext?.email;

    if (atPeriodEnd) {
      await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
      if (email) {
        mailer.sendTrialCanceled({
          to: email, name: email.split("@")[0], plan: billingCtx.plan,
          cancelDate: new Date(sub.trial_end! * 1000).toLocaleDateString("fr-FR"),
        }).catch(() => {});
      }
      res.json({ ok: true, cancelAtPeriodEnd: true, cancelAt: sub.trial_end });
    } else {
      await stripe.subscriptions.cancel(sub.id);
      await persistOrgData(orgId, { subscriptionStatus: "canceled" }).catch(() => {});
      if (email) {
        mailer.sendTrialCanceled({
          to: email, name: email.split("@")[0], plan: billingCtx.plan, cancelDate: null,
        }).catch(() => {});
      }
      // Revoke ALL active sessions for this user so that any open browser/device
      // immediately receives 401 on the next request (not just a billing gate).
      // This is FATAL — if revocation fails we return 500 rather than ok:true,
      // because a stale session on device B could still read data via non-gated
      // GET endpoints (audits, monitors, missions) even though hasPremiumAccess=false.
      // The Stripe cancel is idempotent: a frontend retry will self-heal (subscription
      // already gone → DB status corrected) and attempt revocation again.
      // Stripe customer and all workspace data are deliberately preserved for reactivation.
      const _aCookieToken  = (req as any).cookies?.fp_token ?? "";
      const _aAuthHeader   = req.headers["authorization"] ?? "";
      const _aBearerToken  = typeof _aAuthHeader === "string" && _aAuthHeader.startsWith("Bearer ")
        ? _aAuthHeader.slice(7).trim() : "";
      const _aPrimaryToken = _aBearerToken || _aCookieToken;
      if (_aPrimaryToken) {
        const _aSess = await getSession(_aPrimaryToken);
        if (_aSess?.userId) {
          await invalidateAllSessions(_aSess.userId);
          logger.info({ orgId, subId: sub.id, userIdPrefix: _aSess.userId.slice(0, 8) },
            "[Billing] cancel-trial: all sessions revoked");
        }
        // If session is already invalid (e.g. duplicate request), continue — idempotent
      }
      const _isProd = process.env["NODE_ENV"] === "production" || !!process.env["RENDER"];
      res.clearCookie("fp_token", { httpOnly: true, secure: _isProd, sameSite: sessionCookieSameSite(), path: "/" });
      logger.info({ orgId, subId: sub.id }, "[Billing] Trial cancelled immediately — session revoked");
      res.json({ ok: true, cancelAtPeriodEnd: false });
    }
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to cancel trial");
    res.status(500).json({ error: "Failed to cancel trial" });
  }
});

// ── Server-side reactivation helper ──────────────────────────────────────────
// Tries to create a Stripe subscription directly, without a Checkout Session,
// when the customer already has a reusable default payment method.
//
// Returns a typed result so callers can distinguish "no payment method" from a
// payment failure. A reusable PM must never be silently converted into an
// automatic Checkout redirect.
//
// Uses `payment_behavior: "error_if_incomplete"` so Stripe never creates a
// dangling incomplete subscription — on any payment failure the call throws and
// we fall through to Checkout cleanly.
//
// PM resolution order (three layers):
//   1. customer.invoice_settings.default_payment_method  (set by Checkout sessions)
//   2. last canceled subscription's default_payment_method  (set on the sub itself)
//   3. first card/sepa_debit payment method attached to the customer
//
// Case A (cancel_at_period_end=true): caller routes to the active-sub upgrade
//   path — this function is only called when the subscription is truly canceled.
// Case B: PM found  → server-side subscriptions.create(), no Checkout.
// Case C: no PM → Checkout may be offered explicitly.
// Case D: Stripe throws 3DS/action_required → stay on dashboard and surface the
//   payment failure; never auto-redirect.
type ServerSideReactivationResult =
  | {
      ok: true;
      id: string;
      status: string;
      originalTrialEnd: number | null;
      trialEnd: number | null;
      currentPeriodEnd: number | null;
    }
  | {
      ok: false;
      reason:
        | "no_payment_method"
        | "payment_failed"
        | "customer_missing"
        | "history_lookup_failed"
        | "payment_method_lookup_failed"
        | "short_trial_payment_method_required";
      originalTrialEnd: number | null;
      currentPeriodEnd: number | null;
      code?: string;
    };

async function attemptServerSideReactivation(
  stripe: Awaited<ReturnType<typeof createStripeClient>>,
  customerId: string,
  priceId:    string,
  orgId:      string,
  targetPlan: string,
  historicalSubscriptionId?: string | null,
  persistedTrialEndsAt?: string | null,
): Promise<ServerSideReactivationResult> {
  const persistedTrialEndMs = persistedTrialEndsAt ? Date.parse(persistedTrialEndsAt) : Number.NaN;
  const persistedTrialEnd =
    Number.isFinite(persistedTrialEndMs) && persistedTrialEndMs > Date.now()
      ? Math.floor(persistedTrialEndMs / 1000)
      : null;
  let originalTrialEnd: number | null = persistedTrialEnd;
  let historicalPeriodEnd: number | null = null;
  try {
    // ── Layer 1: customer.invoice_settings.default_payment_method ──────────
    const customer = await stripe.customers.retrieve(customerId, {
      expand: ["invoice_settings.default_payment_method"],
    }) as {
      deleted?: boolean;
      invoice_settings?: { default_payment_method?: { id: string } | string | null };
    };

    if (customer.deleted) {
      return { ok: false, reason: "customer_missing", originalTrialEnd, currentPeriodEnd: historicalPeriodEnd };
    }

    let pmId: string | undefined;
    type HistoricalSubscription = {
      id?: string;
      status?: string;
      customer?: { id?: string } | string | null;
      trial_end?: number | null;
      default_payment_method?: { id?: string } | string | null;
      items?: { data?: Array<{ current_period_end?: number | null }> };
    };
    let canceledSubs: HistoricalSubscription[] = [];
    let anchoredHistoricalSub: HistoricalSubscription | null = null;
    let historyResolved = false;

    const rawPm = customer.invoice_settings?.default_payment_method;
    pmId = typeof rawPm === "string" ? rawPm : (rawPm as { id?: string } | null)?.id;

    // Prefer the exact historical subscription persisted for this organization.
    // This prevents another, more recently canceled subscription from hiding
    // the original future trial deadline.
    if (historicalSubscriptionId) {
      try {
        const anchored = await stripe.subscriptions.retrieve(historicalSubscriptionId);
        const anchoredCustomer =
          typeof anchored.customer === "string"
            ? anchored.customer
            : (anchored.customer as { id?: string } | null)?.id;
        if (anchored.status === "canceled" && anchoredCustomer === customerId) {
          anchoredHistoricalSub = anchored as HistoricalSubscription;
          historyResolved = true;
          const nowEpoch = Math.floor(Date.now() / 1000);
          originalTrialEnd =
            anchored.trial_end && anchored.trial_end > nowEpoch
              ? anchored.trial_end
              : null;
          historicalPeriodEnd =
            (anchored.items?.data?.[0] as { current_period_end?: number | null } | undefined)?.current_period_end
            ?? null;
          if (!pmId) {
            const anchoredPm = anchored.default_payment_method;
            pmId = typeof anchoredPm === "string"
              ? anchoredPm
              : (anchoredPm as { id?: string } | null)?.id;
          }
        }
      } catch {
        // Fall back to deterministic canceled-history scanning below.
      }
    }

    // Load canceled history even when layer 1 already found a PM.
    try {
      const canceled = await stripe.subscriptions.list({
        customer: customerId,
        status:   "canceled",
        limit:    10,
      });
      canceledSubs = canceled.data as typeof canceledSubs;
      historyResolved = true;
      const nowEpoch = Math.floor(Date.now() / 1000);
      const historical =
        anchoredHistoricalSub
        ?? canceledSubs.find((sub) => Boolean(sub.trial_end && sub.trial_end > nowEpoch))
        ?? canceledSubs[0];
      if (historical?.trial_end && historical.trial_end > nowEpoch) {
        originalTrialEnd = historical.trial_end;
      }
      historicalPeriodEnd = historical?.items?.data?.[0]?.current_period_end ?? null;
    } catch {
      // A verified anchor or persisted future trial remains usable. Otherwise
      // fail closed: unknown history must never become an immediate charge.
    }

    if (!historyResolved && !persistedTrialEnd) {
      logger.warn({ customerId, orgId }, "[Billing] attemptServerSideReactivation: subscription history unavailable");
      return {
        ok: false,
        reason: "history_lookup_failed",
        originalTrialEnd,
        currentPeriodEnd: historicalPeriodEnd,
      };
    }

    // ── Layer 2: last canceled subscription's default_payment_method ────────
    if (!pmId) {
      for (const cs of canceledSubs) {
          const subPmRaw = cs.default_payment_method;
          const subPmId  = typeof subPmRaw === "string" ? subPmRaw : (subPmRaw as { id?: string } | null)?.id;
          if (subPmId) { pmId = subPmId; break; }
      }
    }

    // ── Layer 3: first card/sepa attached to the customer ───────────────────
    if (!pmId) {
      let pmLookupFailed = false;
      try {
        const [cardsResult, sepasResult] = await Promise.allSettled([
          stripe.paymentMethods.list({ customer: customerId, type: "card",      limit: 1 }),
          stripe.paymentMethods.list({ customer: customerId, type: "sepa_debit", limit: 1 }),
        ]);
        const cards = cardsResult.status === "fulfilled" ? cardsResult.value.data : [];
        const sepas = sepasResult.status === "fulfilled" ? sepasResult.value.data : [];
        pmLookupFailed = cardsResult.status === "rejected" || sepasResult.status === "rejected";
        pmId = cards[0]?.id ?? sepas[0]?.id;
      } catch {
        pmLookupFailed = true;
      }
      if (!pmId && pmLookupFailed) {
        logger.warn({ customerId, orgId }, "[Billing] attemptServerSideReactivation: payment method lookup unavailable");
        return {
          ok: false,
          reason: "payment_method_lookup_failed",
          originalTrialEnd,
          currentPeriodEnd: historicalPeriodEnd,
        };
      }
    }

    if (!pmId) {
      const minCheckoutTrialEnd = Math.floor(Date.now() / 1000) + (48 * 60 * 60);
      if (originalTrialEnd && originalTrialEnd < minCheckoutTrialEnd) {
        logger.info({ customerId, orgId }, "[Billing] attemptServerSideReactivation: short remaining trial requires an attached PM");
        return {
          ok: false,
          reason: "short_trial_payment_method_required",
          originalTrialEnd,
          currentPeriodEnd: historicalPeriodEnd,
        };
      }
      logger.info({ customerId, orgId }, "[Billing] attemptServerSideReactivation: no reusable PM found — Checkout required");
      return { ok: false, reason: "no_payment_method", originalTrialEnd, currentPeriodEnd: historicalPeriodEnd };
    }

    logger.info({ customerId, orgId, pmId, targetPlan }, "[Billing] attemptServerSideReactivation: PM found — creating subscription server-side");

    const newSub = await stripe.subscriptions.create({
      customer:               customerId,
      items:                  [{ price: priceId, quantity: 1 }],
      default_payment_method: pmId,
      payment_behavior:       "error_if_incomplete" as const,
      off_session:            true,
      ...(originalTrialEnd ? { trial_end: originalTrialEnd } : {}),
      metadata: { plan: targetPlan, orgId, reactivation: "true" },
    });
    const trialEnd = newSub.trial_end ?? null;
    const currentPeriodEnd =
      (newSub.items?.data?.[0] as { current_period_end?: number | null } | undefined)?.current_period_end
      ?? trialEnd;
    return {
      ok: true,
      id: newSub.id,
      status: newSub.status,
      originalTrialEnd,
      trialEnd,
      currentPeriodEnd,
    };
  } catch (err) {
    const se = err as { type?: string; code?: string };
    const isPaymentFailure =
      se.type === "card_error" ||
      ["card_declined", "authentication_required", "insufficient_funds",
       "expired_card", "incorrect_cvc", "payment_intent_authentication_failure",
       "payment_method_customer_subscription_declined"].includes(se.code ?? "");
    if (isPaymentFailure) {
      logger.info({ customerId, orgId, code: se.code }, "[Billing] attemptServerSideReactivation: reusable PM failed — staying on dashboard");
      return {
        ok: false,
        reason: "payment_failed",
        originalTrialEnd,
        currentPeriodEnd: historicalPeriodEnd,
        code: se.code,
      };
    }
    throw err; // Genuine Stripe error — let the outer catch send a 500
  }
}

// ── POST /billing/upgrade ─────────────────────────────────────────────────────
// Handles: upgrade (immediate + prorations), downgrade (scheduled to the end
// of the current trial or paid period via a Stripe subscription schedule).
// Also reconciles add-ons that become included in the new plan.
router.post("/billing/upgrade", billingCheckoutRateLimit, ownerOnly, async (req: Request, res: Response) => {
  const plan = parsePlan(req.body?.plan, res);
  if (plan === null) return;

  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
  // Resolve the persistent UUID anchor before evaluating subscription state.
  const { pool: billingPool } = await import("@workspace/db");
  const anchor = await billingPool.query(
    `SELECT stripe_customer_id FROM organizations WHERE id::text = $1 LIMIT 1`, [orgId]);
  const anchoredCustomer = anchor.rows[0]?.stripe_customer_id;
  if (anchoredCustomer) billingCtx.stripeCustomerId = anchoredCustomer;


  if (["canceled", "ended", "expired"].includes(billingCtx.subscriptionStatus ?? "") && !billingCtx.stripeCustomerId) {
    res.status(409).json({ error: "billing_customer_missing",
      message: "Le compte de facturation doit être restauré. Contactez le support." });
    return;
  }

  // Same-plan requests cannot be rejected yet: an active/trialing Stripe
  // subscription may have cancel_at_period_end=true. In that state choosing the
  // current plan is a valid dashboard reactivation and must clear cancellation.
  const currentPlan   = billingCtx.plan.toLowerCase();
  const targetPlan    = plan.toLowerCase();

  const stripeKey = getStripeKey();
  const publicUrl = process.env["PUBLIC_URL"] || "http://localhost:3001";

  if (!stripeKey) {
    logger.warn("[Billing] upgrade: no Stripe key — returning mock checkout");
    res.json({ url: `https://checkout.stripe.com/c/pay/test_mock_upgrade_${plan}_${Date.now()}`, plan, mock: true });
    return;
  }

  // ── Plan hierarchy: standard < pro < ultra ───────────────────────────────────
  const PLAN_LEVELS: Record<string, number> = { standard: 0, pro: 1, ultra: 2 };
  const currentLevel = PLAN_LEVELS[currentPlan] ?? 0;
  const targetLevel  = PLAN_LEVELS[targetPlan]  ?? 0;
  const isUpgrade    = targetLevel > currentLevel;
  const isDowngrade  = targetLevel < currentLevel;

  // ── Reverse map: Stripe price ID → addon key (for reconciliation) ────────────
  const addonPriceToKey: Record<string, string> = {};
  // Table du mode de la cle uniquement : un id TEST n'est jamais reconnu en LIVE, ni l'inverse.
  const _isTestPrices = priceModeFromStripeKey(stripeKey) === "test";
  for (const [key, pid] of Object.entries(_isTestPrices ? ADDON_PRICE_IDS_TEST : ADDON_PRICE_IDS)) {
    if (pid) addonPriceToKey[pid] = key;
  }
  const targetIncluded = PLAN_INCLUDED_ADDONS[targetPlan] ?? new Set<string>();
  const planPriceIdSet  = new Set(Object.values(_isTestPrices ? PLAN_PRICE_IDS_TEST : PLAN_PRICE_IDS).filter(Boolean));

  type SubItem = { id: string; price: { id: string }; quantity?: number; current_period_end?: number | null };

  try {
    const stripe = await createStripeClient(stripeKey);

    // ── Canceled-subscription routing: determine exact Stripe state ─────────────
    //
    // DB subscriptionStatus === "canceled" has four real sub-states that require
    // different actions:
    //
    //  A) cancel_at_period_end = true — Stripe status is still "active"; the sub
    //     is live until the period ends. Normal sub.items upgrade/downgrade applies.
    //
    //  B) Trialing subscription — same as A; Stripe shows "trialing".
    //
    //  C) Completely terminated — no active/trialing sub in Stripe. The billing
    //     cycle is over. Every selected plan requires a new subscription.
    //
    //  D) Orphaned customer — customer ID in DB no longer exists in Stripe. Clean
    //     it up and send user to fresh checkout.
    //
    // We always query Stripe when a customer ID is stored; the DB value alone is
    // not authoritative enough to decide between these states.
    //
    if (billingCtx.subscriptionStatus === "canceled" && billingCtx.stripeCustomerId) {
      type OpenSession = { id: string; metadata?: Record<string, string>; url?: string | null };

      // Query live Stripe state: subscriptions + open checkout sessions in parallel.
      let canceledBlockSub: { id: string; status: string } | undefined;
      let openSessions:     OpenSession[] = [];

      try {
        const [activeSubs, trialingSubs, openSess] = await Promise.all([
          stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "active",   limit: 1 }),
          stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "trialing", limit: 1 }),
          stripe.checkout.sessions.list({ customer: billingCtx.stripeCustomerId, status: "open", limit: 5 }),
        ]);
        canceledBlockSub = activeSubs.data[0] ?? trialingSubs.data[0];
        openSessions     = (openSess.data ?? []) as OpenSession[];
      } catch (listErr: unknown) {
        const stripeCode = (listErr as { code?: string })?.code;
        if (stripeCode !== "resource_missing") throw listErr;

        // A missing persisted Customer is an integrity error, never a signup retry.
        res.status(409).json({ error: "billing_customer_missing",
          message: "Le compte de facturation doit être restauré. Contactez le support." });
        return;
      }

      if (canceledBlockSub) {
        // State A/B: live subscription exists (e.g. cancel_at_period_end = true).
        // Fall through to the stripeCustomerId block below — it will pick up this
        // sub from a fresh Stripe call and apply the correct upgrade/downgrade logic.
        // (One extra subscriptions.list call is an acceptable cost for correctness.)
        logger.info(
          { subId: canceledBlockSub.id, subStatus: canceledBlockSub.status, orgId },
          "[Billing] canceled-check: live sub found (cancel_at_period_end?) — routing through normal upgrade path",
        );
        // No return — fall through
      } else {
        // State C: subscription truly ended. Try server-side reactivation first
        // (customer has a reusable PM → no Checkout required). Fall through to
        // Checkout only when Checkout is genuinely necessary.
        const priceId = getPlanPriceId(targetPlan, stripeKey);
        if (!priceId) {
          res.status(400).json({ error: `Unknown plan: ${plan}` });
          return;
        }

        // ── CAS 2: try server-side subscription create if PM available ──────
        const serverReact = await attemptServerSideReactivation(
          stripe, billingCtx.stripeCustomerId!, priceId, orgId, targetPlan,
          billingCtx.stripeSubscriptionId, billingCtx.trialEndsAt,
        );
        if (serverReact.ok) {
          const trialEndsAt = serverReact.trialEnd
            ? new Date(serverReact.trialEnd * 1000).toISOString()
            : null;
          try {
            await persistOrgData(orgId, {
              plan: targetPlan,
              subscriptionStatus: serverReact.status,
              stripeSubscriptionId: serverReact.id,
              trialEndsAt,
              trialConsumedAt: new Date().toISOString(),
            });
          } catch (persistErr) {
            logger.error({ persistErr, orgId, targetPlan }, "[Billing] server-side reactivation: persistOrgData failed (non-fatal)");
          }
          try { store.broadcastPlanUpdate(targetPlan, orgId); } catch (_) { /* non-fatal */ }
          logger.info({ subId: serverReact.id, orgId, targetPlan }, "[Billing] server-side reactivation (canceled state) succeeded");
          res.json({
            ok: true,
            reactivated: true,
            upgraded: true,
            plan: targetPlan,
            subscriptionStatus: serverReact.status,
            trialEndsAt,
            currentPeriodEnd: serverReact.currentPeriodEnd
              ? new Date(serverReact.currentPeriodEnd * 1000).toISOString()
              : null,
            customerReused: true,
          });
          return;
        }

        if (serverReact.reason === "payment_failed") {
          res.status(409).json({
            ok: false,
            reactivation: true,
            requiresPaymentAction: true,
            error: "payment_method_reactivation_failed",
            code: serverReact.code,
            customerReused: true,
            targetPlan,
          });
          return;
        }
        if (serverReact.reason === "customer_missing") {
          res.status(409).json({ ok: false, error: "billing_customer_missing" });
          return;
        }
        if (serverReact.reason === "history_lookup_failed" ||
            serverReact.reason === "payment_method_lookup_failed") {
          res.status(503).json({
            ok: false,
            reactivation: true,
            retryable: true,
            error: serverReact.reason,
          });
          return;
        }
        if (serverReact.reason === "short_trial_payment_method_required") {
          res.status(409).json({
            ok: false,
            reactivation: true,
            requiresPaymentAction: true,
            error: "payment_method_required_before_reactivation",
          });
          return;
        }

        // ── No PM → Checkout is the only remaining path (CAS 4) ────────────
        const existingSession = openSessions.find(
          (s) =>
            s.metadata?.["reactivation"] === "true" &&
            s.metadata?.["targetPlan"]   === targetPlan &&
            (!serverReact.originalTrialEnd ||
              s.metadata?.["originalTrialEnd"] === String(serverReact.originalTrialEnd)) &&
            s.url,
        );
        if (existingSession) {
          logger.info({ sessionId: existingSession.id, orgId, targetPlan }, "[Billing] reactivation: returning existing open session (idempotent)");
          res.json({ reactivation: true, checkoutUrl: existingSession.url, customerReused: true, targetPlan, idempotent: true });
          return;
        }

        const idempotencyBucket = Math.floor(Date.now() / (30 * 60 * 1000));
        const idempotencyKey    = `fp-reactivation-${orgId}-${targetPlan}-${idempotencyBucket}`;
        const session = await stripe.checkout.sessions.create(
          {
            customer:    billingCtx.stripeCustomerId,
            mode:        "subscription",
            line_items:  [{ price: priceId, quantity: 1 }],
            success_url: `${publicUrl}/checkout-return.html?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url:  `${publicUrl}/dashboard.html#billing/plans`,
            metadata: {
              plan:         targetPlan,
              targetPlan,
              orgId,
              reactivation: "true",
              userId:       String(req.userId ?? ""),
              ...(serverReact.originalTrialEnd
                ? { originalTrialEnd: String(serverReact.originalTrialEnd) }
                : {}),
            },
            subscription_data: {
              metadata: { plan: targetPlan, orgId, reactivation: "true" },
              ...(serverReact.originalTrialEnd ? { trial_end: serverReact.originalTrialEnd } : {}),
            },
          },
          { idempotencyKey },
        );
        logger.info({ sessionId: session.id, orgId, targetPlan, customerId: billingCtx.stripeCustomerId }, "[Billing] reactivation checkout session created");
        res.json({ reactivation: true, checkoutUrl: session.url, customerReused: true, targetPlan });
        return;
      }
    }

    // ── Try to update existing subscription first (active OR trialing) ──────────
    if (billingCtx.stripeCustomerId) {
      const [activeSubs, trialingSubs] = await Promise.all([
        stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "active",   limit: 1 }),
        stripe.subscriptions.list({ customer: billingCtx.stripeCustomerId, status: "trialing", limit: 1 }),
      ]);
      const sub = activeSubs.data[0] ?? trialingSubs.data[0];

      if (sub) {
        const isTrialing = sub.status === "trialing";
        const isRenewalCanceled = sub.cancel_at_period_end === true;
        if (targetPlan === currentPlan && !isRenewalCanceled) {
          logger.warn({ currentPlan, targetPlan, orgId }, "[Billing] upgrade blocked — plan already active");
          res.status(409).json({
            error: "plan_already_active",
            message: `Le plan ${plan} est déjà votre plan actuel.`,
          });
          return;
        }
        const priceId    = getPlanPriceId(targetPlan, stripeKey);
        if (!priceId) { res.status(400).json({ error: `Unknown plan: ${plan}` }); return; }

        const planItems = sub.items.data.filter((item: SubItem) => planPriceIdSet.has(item.price.id));
        const planItem = planItems[0];
        const duplicatePlanItems = planItems.slice(1);

        // Add-on items now included in the new plan (to be removed from billing)
        const removedIncludedItems = sub.items.data
          .filter((item: SubItem) => !planPriceIdSet.has(item.price.id))
          .filter((item: SubItem) => {
            const addonKey = addonPriceToKey[item.price.id];
            return addonKey && targetIncluded.has(addonKey);
          });
        const removedAddonKeys = removedIncludedItems
          .map((i: SubItem) => addonPriceToKey[i.price.id])
          .filter(Boolean);

        // Add-on items to keep (not a plan item, not included in new plan)
        const keptAddonItems = sub.items.data
          .filter((item: SubItem) => !planPriceIdSet.has(item.price.id))
          .filter((item: SubItem) => {
            const addonKey = addonPriceToKey[item.price.id];
            return !addonKey || !targetIncluded.has(addonKey);
          });

        if (isDowngrade) {
          // ── Downgrade → schedule change at trial/period end ──────────────────
          // Phase 1: keep the current plan and the current trial/paid period
          // unchanged. Phase 2: switch to the lower plan at that exact date.
          //
          // This deliberately includes trialing subscriptions: changing the
          // item now would downgrade the user's access immediately. A schedule
          // preserves the remaining trial days and changes the price only when
          // the trial ends (or at the next paid renewal).
          const currentPriceId = planItem?.price?.id ?? getPlanPriceId(currentPlan, stripeKey);

          const currentAddonPrices = sub.items.data
            .filter((item: SubItem) => !planPriceIdSet.has(item.price.id))
            .map((item: SubItem) => ({ price: item.price.id, quantity: item.quantity ?? 1 }));

          const nextAddonPrices = currentAddonPrices.filter((it: { price: string }) => {
            const addonKey = addonPriceToKey[it.price];
            return !addonKey || !targetIncluded.has(addonKey);
          });

          // Compute effective date early.
          // API version 2026-04-22.dahlia moved current_period_end onto the
          // subscription ITEMS; subPeriodEnd() resolves it from item/trial_end.
          const _periodEndTs = subPeriodEnd(sub) ?? (isTrialing ? sub.trial_end ?? undefined : undefined);
          const effectiveDate = _periodEndTs
            ? new Date(_periodEndTs * 1000).toLocaleDateString("fr-FR", { day: "2-digit", month: "long", year: "numeric" })
            : "la prochaine échéance";

          // A plan selection is also an explicit renewal decision. A scheduled
          // downgrade does not automatically undo cancel_at_period_end, so clear
          // it before returning success (including idempotent/race paths).
          const clearPendingCancellation = async (): Promise<void> => {
            if (!isRenewalCanceled) return;
            await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false });
            logger.info(
              { subId: sub.id, orgId, targetPlan },
              "[Billing] cleared pending cancellation for scheduled plan change",
            );
          };

          // A downgrade schedule cannot be created without a concrete period end
          // (Stripe rejects phase 0 with no end_date). If we cannot determine one,
          // fail with a clear, actionable message instead of a generic 500.
          if (!_periodEndTs) {
            logger.error({ subId: sub.id, orgId, targetPlan }, "[Billing] downgrade: could not resolve subscription period end");
            res.status(422).json({
              error: "Impossible de déterminer la date de fin de période de votre abonnement. Réessayez dans quelques minutes ou contactez le support.",
              code: "downgrade_period_unresolved",
            });
            return;
          }

          if (!currentPriceId) {
            logger.error({ subId: sub.id, orgId, currentPlan }, "[Billing] downgrade: current Stripe price is unresolved");
            res.status(422).json({
              error: "Impossible d’identifier le tarif actuel de votre abonnement. Contactez le support.",
              code: "downgrade_current_price_unresolved",
            });
            return;
          }

          const desiredFutureItems = [{ price: priceId, quantity: 1 }, ...nextAddonPrices];
          const ensureScheduleTarget = async (
            scheduleId: string,
            knownSchedule?: unknown,
          ): Promise<boolean> => {
            const result = await ensureStripeScheduleTarget({
              stripe,
              scheduleId,
              knownSchedule,
              subscriptionStart: (sub as unknown as { start_date?: number }).start_date,
              periodEnd: _periodEndTs,
              currentItems: [
                { price: currentPriceId, quantity: 1 },
                ...currentAddonPrices,
              ],
              futureItems: desiredFutureItems,
              targetPlan,
              trialEnd: isTrialing ? sub.trial_end : undefined,
            });
            return result.alreadyTarget;
          };

          // ── Idempotency: verify an attached schedule before returning ────────
          if (sub.schedule) {
            const existingScheduleId = typeof sub.schedule === "string" ? sub.schedule : (sub.schedule as { id: string }).id;
            const alreadyTargetsSelection = await ensureScheduleTarget(existingScheduleId);
            await clearPendingCancellation();
            await persistOrgData(orgId, { pendingPlan: plan, pendingPlanDate: effectiveDate }).catch(() => {});
            logger.info(
              { scheduleId: existingScheduleId, orgId, targetPlan, alreadyTargetsSelection },
              alreadyTargetsSelection
                ? "[Billing] downgrade schedule already targets selection — idempotent return"
                : "[Billing] existing downgrade schedule updated to new selection",
            );
            res.json({
              ok:                   true,
              plan,
              downgrade:            true,
              effective:            "period_end",
              effectiveReason:       isTrialing ? "trial_end" : "period_end",
              effectiveDate,
              trialDowngrade:        isTrialing,
              removedIncludedAddons: removedAddonKeys,
              ...(alreadyTargetsSelection ? { idempotent: true } : { rescheduled: true }),
              ...(isRenewalCanceled ? { reactivated: true } : {}),
            });
            return;
          }

          try {
            const schedule = await stripe.subscriptionSchedules.create({ from_subscription: sub.id });
            await ensureScheduleTarget(schedule.id, schedule);
          } catch (schedErr: unknown) {
            // Stripe can reject the create() when a schedule is already attached
            // to this subscription (race condition or duplicate request).
            // Detect that specific case and return the idempotent success response
            // instead of propagating a misleading 500.
            const isAlreadyAttached = ((): boolean => {
              if (!schedErr || typeof schedErr !== "object") return false;
              const e = schedErr as Record<string, unknown>;
              const code    = String(e["code"]    ?? "");
              const message = String(e["message"] ?? "").toLowerCase();
              return (
                code === "resource_already_exists" ||
                message.includes("schedule") ||
                message.includes("already attached") ||
                message.includes("already has a schedule")
              );
            })();

            if (!isAlreadyAttached) throw schedErr; // genuine Stripe error → bubble up to outer catch → 500

            // Re-read the subscription to confirm the schedule is now present
            const freshSub = await stripe.subscriptions.retrieve(sub.id, { expand: ["schedule"] });
            if (!freshSub.schedule) throw schedErr; // schedule still absent → treat as genuine error

            const attachedId = typeof freshSub.schedule === "string"
              ? freshSub.schedule
              : (freshSub.schedule as { id: string }).id;
            const alreadyTargetsSelection = await ensureScheduleTarget(attachedId);
            await clearPendingCancellation();
            await persistOrgData(orgId, { pendingPlan: plan, pendingPlanDate: effectiveDate }).catch(() => {});
            logger.warn(
              { scheduleId: attachedId, subId: sub.id, orgId, targetPlan, alreadyTargetsSelection },
              alreadyTargetsSelection
                ? "[Billing] schedule already attached (race) — idempotent downgrade return"
                : "[Billing] schedule race resolved by updating target selection",
            );
            res.json({
              ok:                   true,
              plan,
              downgrade:            true,
              effective:            "period_end",
              effectiveReason:       isTrialing ? "trial_end" : "period_end",
              effectiveDate,
              trialDowngrade:        isTrialing,
              removedIncludedAddons: removedAddonKeys,
              ...(alreadyTargetsSelection ? { idempotent: true } : { rescheduled: true }),
              ...(isRenewalCanceled ? { reactivated: true } : {}),
            });
            return;
          }

          await clearPendingCancellation();
          // Do NOT change organizations.plan now — the subscription is still
          // on the current (higher) plan until the scheduled effective date.
          // Only store the pending change so the dashboard can show it.
          await persistOrgData(orgId, { pendingPlan: plan, pendingPlanDate: effectiveDate }).catch(() => {});
          logger.info(
            { plan, subId: sub.id, orgId, effectiveDate, removedAddonKeys },
            "[Billing] downgrade scheduled for period end",
          );
          res.json({
            ok:                   true,
            plan,
            downgrade:            true,
            effective:            "period_end",
            effectiveReason:       isTrialing ? "trial_end" : "period_end",
            effectiveDate,
            trialDowngrade:        isTrialing,
            removedIncludedAddons: removedAddonKeys,
            ...(isRenewalCanceled ? { reactivated: true } : {}),
          });
          return;
        }

        // ── Upgrade → immediate update ──────────────────────────────────────
        // Downgrades never reach this branch. During a trial, pin trial_end so
        // the remaining trial duration is not changed by the plan update.
        //
        // If a downgrade schedule is attached (user scheduled a downgrade then
        // changed their mind and upgrades), release it first — otherwise Stripe
        // rejects the items update or the schedule later overrides the upgrade.
        if (sub.schedule) {
          const attachedScheduleId = typeof sub.schedule === "string" ? sub.schedule : (sub.schedule as { id: string }).id;
          try {
            await stripe.subscriptionSchedules.release(attachedScheduleId);
            logger.info({ scheduleId: attachedScheduleId, orgId }, "[Billing] released downgrade schedule before upgrade");
            await persistOrgData(orgId, { pendingPlan: "", pendingPlanDate: "" }).catch(() => {});
          } catch (relErr: unknown) {
            const msg = relErr instanceof Error ? relErr.message : String(relErr);
            logger.warn({ scheduleId: attachedScheduleId, orgId, err: msg }, "[Billing] failed to release schedule before upgrade — continuing");
          }
        }
        const prorationBehavior = isUpgrade && !isTrialing ? "create_prorations" : "none";
        await stripe.subscriptions.update(sub.id, {
          items: [
            { id: planItem?.id, price: priceId, quantity: 1 },
            ...duplicatePlanItems.map((item: SubItem) => ({ id: item.id, deleted: true as const })),
            ...keptAddonItems.map((item: SubItem) => ({ id: item.id })),
          ],
          proration_behavior: prorationBehavior,
          metadata: { plan },
          // Selecting any plan from the dashboard is an explicit decision to
          // continue billing. Clear a pending period-end cancellation in the
          // same atomic Stripe update, including same-plan reactivation.
          ...(isRenewalCanceled ? { cancel_at_period_end: false } : {}),
          // Explicitly pin the trial end date so Stripe never re-anchors it on plan change.
          // Without this, some Stripe price trial settings can silently extend the period.
          ...(isTrialing && sub.trial_end ? { trial_end: sub.trial_end } : {}),
        });
        // Mark trialConsumedAt so canStartTrial stays false even if the
        // subscription ID is later cleared.
        try {
          await persistOrgData(orgId, {
            plan,
            subscriptionStatus: sub.status,
            stripeSubscriptionId: sub.id,
            trialEndsAt: isTrialing && sub.trial_end
              ? new Date(sub.trial_end * 1000).toISOString()
              : billingCtx.trialEndsAt ?? undefined,
            trialConsumedAt: new Date().toISOString(),
          });
        } catch (persistErr) {
          // Non-fatal for Stripe-backed subs: Stripe is source of truth;
          // the webhook will reconcile. Log and continue.
          logger.error({ persistErr, orgId, plan }, "[Billing] persistOrgData failed after Stripe sub update (non-fatal)");
        }

        // ── Plan write verification + repair ─────────────────────────────────
        // persistOrgData errors are caught non-fatally above, leaving the DB
        // stale.  Verify the plan landed and force a direct UPDATE if it didn't.
        // This is the authoritative write for in-session plan changes — the
        // webhook reconciles asynchronously but the user sees the result NOW.
        const _UUID_RE_BILLING = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        try {
          const { pool: _pgPool } = await import("@workspace/db");
          const _vc = await _pgPool.connect();
          try {
            if (_UUID_RE_BILLING.test(orgId)) {
              // UUID org: verify organizations.plan
              const _vr = await _vc.query<{ plan: string }>(
                `SELECT plan FROM organizations WHERE id = $1`, [orgId]
              );
              const _stored = (_vr.rows[0]?.plan || "").toLowerCase();
              if (_stored !== plan) {
                logger.error({ stored: _stored, expected: plan, orgId },
                  "[Billing][plan-sync] organizations.plan mismatch — forcing UPDATE");
                const _ur = await _vc.query(
                  `UPDATE organizations SET plan = $1, updated_at = NOW() WHERE id = $2`,
                  [plan, orgId]
                );
                logger.info({ rowCount: _ur.rowCount, plan, orgId },
                  "[Billing][plan-sync] organizations.plan force-updated");
              } else {
                logger.info({ plan: _stored, orgId }, "[Billing][plan-sync] organizations.plan verified ✓");
              }
            } else {
              // Email/legacy org: verify org_settings.plan
              const _vr2 = await _vc.query<{ plan: string }>(
                `SELECT plan FROM org_settings WHERE org_id = $1`, [orgId]
              );
              const _stored2 = (_vr2.rows[0]?.plan || "").toLowerCase();
              if (_stored2 !== plan) {
                logger.error({ stored: _stored2, expected: plan, orgId },
                  "[Billing][plan-sync] org_settings.plan mismatch — forcing UPSERT");
                await _vc.query(
                  `INSERT INTO org_settings (org_id, plan, updated_at)
                   VALUES ($1, $2, NOW())
                   ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, updated_at = NOW()`,
                  [orgId, plan]
                );
                logger.info({ plan, orgId }, "[Billing][plan-sync] org_settings.plan force-upserted");
              } else {
                logger.info({ plan: _stored2, orgId }, "[Billing][plan-sync] org_settings.plan verified ✓");
              }
            }
          } finally { _vc.release(); }
        } catch (_verifyErr) {
          logger.error({ err: _verifyErr, orgId, plan }, "[Billing][plan-sync] Verification query failed (non-fatal)");
        }

        // Broadcast SSE so any open dashboard tab can react immediately.
        // Fire-and-forget — never block the HTTP response on this.
        try { store.broadcastPlanUpdate(plan, orgId); } catch (_bcastErr) { /* non-fatal */ }

        logger.info(
          { plan, subId: sub.id, subStatus: sub.status, isTrialing, isUpgrade, isDowngrade, prorationBehavior, removedAddonKeys, orgId },
          "[Billing] plan change applied immediately",
        );
        // Return the semantically correct key: downgrade vs upgraded
        res.json({
          ok:                    true,
          plan,
          ...(isRenewalCanceled ? { reactivated: true } : {}),
          ...(isDowngrade
            ? { downgrade: true, effective: "now" }
            : { upgraded:  true, effective: "now" }
          ),
          removedIncludedAddons: removedAddonKeys,
        });
        return;
      }

      // stripeCustomerId exists but no active/trialing Stripe sub found.
      // CAS 2: try server-side reactivation if customer has a reusable PM.
      {
        const _reactPriceId = getPlanPriceId(targetPlan, stripeKey);
        if (!_reactPriceId) {
          res.status(400).json({ error: `Unknown plan: ${plan}` });
          return;
        }

        // ── Try server-side subscription create (no Checkout) ───────────────
        const _serverReact2 = await attemptServerSideReactivation(
          stripe, billingCtx.stripeCustomerId!, _reactPriceId, orgId, targetPlan,
          billingCtx.stripeSubscriptionId, billingCtx.trialEndsAt,
        );
        if (_serverReact2.ok) {
          const trialEndsAt = _serverReact2.trialEnd
            ? new Date(_serverReact2.trialEnd * 1000).toISOString()
            : null;
          try {
            await persistOrgData(orgId, {
              plan: targetPlan,
              subscriptionStatus: _serverReact2.status,
              stripeSubscriptionId: _serverReact2.id,
              trialEndsAt,
              trialConsumedAt: new Date().toISOString(),
            });
          } catch (persistErr) {
            logger.error({ persistErr, orgId, targetPlan }, "[Billing] server-side reactivation (no-active-sub): persistOrgData failed (non-fatal)");
          }
          try { store.broadcastPlanUpdate(targetPlan, orgId); } catch (_) { /* non-fatal */ }
          logger.info({ subId: _serverReact2.id, orgId, targetPlan }, "[Billing] server-side reactivation (no-active-sub) succeeded");
          res.json({
            ok: true,
            reactivated: true,
            upgraded: true,
            plan: targetPlan,
            subscriptionStatus: _serverReact2.status,
            trialEndsAt,
            currentPeriodEnd: _serverReact2.currentPeriodEnd
              ? new Date(_serverReact2.currentPeriodEnd * 1000).toISOString()
              : null,
            customerReused: true,
          });
          return;
        }

        if (_serverReact2.reason === "payment_failed") {
          res.status(409).json({
            ok: false,
            reactivation: true,
            requiresPaymentAction: true,
            error: "payment_method_reactivation_failed",
            code: _serverReact2.code,
            customerReused: true,
            targetPlan,
          });
          return;
        }
        if (_serverReact2.reason === "customer_missing") {
          res.status(409).json({ ok: false, error: "billing_customer_missing" });
          return;
        }
        if (_serverReact2.reason === "history_lookup_failed" ||
            _serverReact2.reason === "payment_method_lookup_failed") {
          res.status(503).json({
            ok: false,
            reactivation: true,
            retryable: true,
            error: _serverReact2.reason,
          });
          return;
        }
        if (_serverReact2.reason === "short_trial_payment_method_required") {
          res.status(409).json({
            ok: false,
            reactivation: true,
            requiresPaymentAction: true,
            error: "payment_method_required_before_reactivation",
          });
          return;
        }

        // ── No PM → Checkout is the only remaining path (CAS 4) ────────────
        const _reactBucket = Math.floor(Date.now() / (30 * 60 * 1000));
        const _reactKey    = `fp-reactivation-${orgId}-${targetPlan}-${_reactBucket}`;
        const _openSess = await stripe.checkout.sessions.list({
          customer: billingCtx.stripeCustomerId!,
          status:   "open",
          limit:    5,
        });
        const _existSess = (_openSess.data ?? []).find(
          (s: { metadata?: Record<string, string> | null; url?: string | null; id?: string }) =>
            s.metadata?.["reactivation"] === "true" &&
            s.metadata?.["targetPlan"] === targetPlan &&
            (!_serverReact2.originalTrialEnd ||
              s.metadata?.["originalTrialEnd"] === String(_serverReact2.originalTrialEnd)) &&
            s.url,
        );
        if (_existSess) {
          logger.info({ sessionId: _existSess.id, orgId, targetPlan }, "[Billing] reactivation (no-active-sub): returning existing open session");
          res.json({ reactivation: true, checkoutUrl: _existSess.url, customerReused: true, targetPlan, idempotent: true });
          return;
        }
        const _newSess = await stripe.checkout.sessions.create(
          {
            customer:    billingCtx.stripeCustomerId!,
            mode:        "subscription",
            line_items:  [{ price: _reactPriceId, quantity: 1 }],
            success_url: `${publicUrl}/checkout-return.html?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url:  `${publicUrl}/dashboard.html#billing/plans`,
            metadata: {
              plan:         targetPlan,
              targetPlan,
              orgId,
              reactivation: "true",
              userId:       String(req.userId ?? ""),
              ...(_serverReact2.originalTrialEnd
                ? { originalTrialEnd: String(_serverReact2.originalTrialEnd) }
                : {}),
            },
            subscription_data: {
              metadata: { plan: targetPlan, orgId, reactivation: "true" },
              ...(_serverReact2.originalTrialEnd ? { trial_end: _serverReact2.originalTrialEnd } : {}),
            },
          },
          { idempotencyKey: _reactKey },
        );
        logger.info({ sessionId: _newSess.id, orgId, targetPlan, customerId: billingCtx.stripeCustomerId }, "[Billing] reactivation checkout (no-active-sub): session created");
        res.json({ reactivation: true, checkoutUrl: _newSess.url, customerReused: true, targetPlan });
        return;
      }
    }

    // No existing Stripe subscription (any plan direction) — create an authenticated Checkout Session.
    // NEVER change the plan in DB before payment confirmation.
    // NEVER redirect to the public signup flow.
    // The webhook is the only source of truth for plan activation.
    {
      const _nsPriceId = getPlanPriceId(targetPlan, stripeKey);
      if (!_nsPriceId) {
        res.status(400).json({ error: `Plan inconnu : ${plan}` });
        return;
      }
      // First Checkout: do not pre-create a Stripe Customer. In subscription
      // mode Stripe creates it only when Checkout completes; the webhook then
      // anchors session.customer to the organization.
      const _nsBucket = Math.floor(Date.now() / (30 * 60 * 1000));
      const _nsKey    = `fp-nosub-checkout-${orgId}-${targetPlan}-${_nsBucket}`;
      const _nsSess = await stripe.checkout.sessions.create(
        {
          mode:       "subscription",
          line_items: [{ price: _nsPriceId, quantity: 1 }],
          ...(billingCtx.email ? { customer_email: billingCtx.email } : {}),
          success_url: `${publicUrl}/checkout-return.html?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url:  `${publicUrl}/dashboard.html#billing/plans`,
          metadata: {
            plan:         targetPlan,
            targetPlan,
            orgId,
            reactivation: "true",
            userId:       String(req.userId ?? ""),
          },
          subscription_data: { metadata: { plan: targetPlan, orgId, reactivation: "true" } },
        },
        { idempotencyKey: _nsKey },
      );
      logger.info(
        { sessionId: _nsSess.id, orgId, targetPlan, customerReused: false },
        "[Billing] no-sub checkout session created",
      );
      res.json({ reactivation: true, checkoutUrl: _nsSess.url, customerReused: false, targetPlan });
      return;
    }
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to upgrade");
    // Surface a specific, actionable message rather than a generic 500.
    // The frontend shows res.error verbatim; keep it user-readable (French).
    const _e = err as { code?: string; type?: string; message?: string } | undefined;
    const _code = _e?.code ?? _e?.type ?? "";
    let _msg = "Le changement de plan a échoué. Réessayez dans quelques instants.";
    if (_code === "card_declined")            _msg = "Votre carte a été refusée. Vérifiez votre moyen de paiement puis réessayez.";
    else if (_code === "resource_missing")    _msg = "Abonnement introuvable côté Stripe. Rechargez la page ou contactez le support.";
    else if (_code === "rate_limit")          _msg = "Trop de requêtes — patientez quelques secondes puis réessayez.";
    else if (typeof _e?.message === "string" && /invalid|phase|schedule/i.test(_e.message))
      _msg = "La planification du changement de plan a échoué. Réessayez ou contactez le support.";
    logger.error({ err, code: _code, orgId, targetPlan }, "[Billing] Failed to upgrade");
    res.status(500).json({ error: _msg, code: _code || undefined });
  }
});

// ── GET /billing/subscription ────────────────────────────────────────────────
router.get("/billing/subscription", async (req: Request, res: Response) => {
  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  const plan                  = billingCtx.plan;
  const trialEndsAt           = billingCtx.trialEndsAt ?? null;
  const stripeCustomerId      = billingCtx.stripeCustomerId ?? null;
  const stripeSubscriptionId  = billingCtx.stripeSubscriptionId ?? null;
  const stripeKey             = getStripeKey();

  // billingCtx.subscriptionStatus is already normalised by the state machine:
  // it NEVER returns "active" when stripeSubscriptionId is null.
  const normalisedStatus = billingCtx.subscriptionStatus ?? "none";

  // ── No Stripe key or no customer → return DB state (already normalised) ───
  if (!stripeKey || !stripeCustomerId) {
    const planIncludedNoStripe = getIncludedAddonsForOrg(plan, billingCtx.createdAt);
    const addonsNoStripe: Record<string, { active: boolean | number; includedInPlan: boolean }> = {};
    for (const [key, val] of Object.entries(billingCtx.addons)) {
      addonsNoStripe[key] = { active: val as boolean | number, includedInPlan: planIncludedNoStripe.has(key) };
    }
    for (const key of planIncludedNoStripe) {
      if (!(key in addonsNoStripe)) {
        addonsNoStripe[key] = { active: true, includedInPlan: true };
      }
    }
    // nextBillingDate: trialEndsAt when trialing (no Stripe key available)
    const nextBillingDateNoStripe =
      normalisedStatus === "trialing" ? trialEndsAt : null;
    res.json({
      plan,
      status:            normalisedStatus,
      subscriptionStatus: normalisedStatus,
      trialEndsAt,
      nextBillingDate:   nextBillingDateNoStripe,
      canStartTrial:     billingCtx.canStartTrial,
      hasPremiumAccess:  billingCtx.hasPremiumAccess,
      mustCompleteBilling: billingCtx.mustCompleteBilling,
      addons:            addonsNoStripe,
      addonsFlat:        billingCtx.addons,
      subscriptionId:    stripeSubscriptionId,
      stripeCustomerId,
      pendingPlan:       billingCtx.pendingPlan     ?? null,
      pendingPlanDate:   billingCtx.pendingPlanDate ?? null,
      mock:              !stripeKey,
    });
    return;
  }

  // ── Reconcile with Stripe (live subscription data) ─────────────────────────
  try {
    const stripe = await createStripeClient(stripeKey);

    // Prefer the tracked subscription ID for a precise lookup; fall back to
    // listing all active subscriptions for this customer.
    let sub: Awaited<ReturnType<typeof stripe.subscriptions.list>>["data"][0] | undefined;

    // Track post-reconciliation state when the tracked sub is gone from Stripe
    let reconciledDbStatus: string | null = null;

    if (stripeSubscriptionId) {
      try {
        const fetched = await stripe.subscriptions.retrieve(stripeSubscriptionId);
        if (fetched && fetched.id) sub = fetched;
      } catch (fetchErr: unknown) {
        const code = (fetchErr as { code?: string })?.code;
        if (code !== "resource_missing") throw fetchErr;
        // Tracked subscription ID is gone from Stripe.
        // Before clearing, check whether the customer has a replacement live subscription.
        logger.warn({ orgId, stripeSubscriptionId }, "[Billing] resource_missing: tracked Stripe subscription gone — checking for replacement");
        const RM_TERMINAL = new Set(["canceled", "incomplete_expired"]);
        let replacementSub: typeof sub | undefined;
        if (stripeCustomerId) {
          // Use auto-pagination to find any live subscription across all pages
          const replacementArr = await stripe.subscriptions.list({ customer: stripeCustomerId, status: "all" }).autoPagingToArray({ limit: 200 });
          replacementSub = (replacementArr as Array<{ id: string; status: string }>).find((s: { id: string; status: string }) => !RM_TERMINAL.has(s.status)) as typeof sub | undefined;
        }
        if (replacementSub) {
          // Customer has a live replacement subscription — adopt it instead of clearing
          sub = replacementSub;
          logger.info({ orgId, newSubId: replacementSub.id, newStatus: replacementSub.status },
            "[Billing] resource_missing: found replacement subscription — adopting");
          try {
            const { pool: pgPool } = await import("@workspace/db");
            const _client = await pgPool.connect();
            try {
              await _client.query(
                `UPDATE organizations
                 SET    stripe_subscription_id = $1,
                        subscription_status    = $2,
                        updated_at             = NOW()
                 WHERE  id = $3`,
                [replacementSub.id, replacementSub.status, orgId]
              );
            } finally { _client.release(); }
          } catch (adoptErr) {
            logger.warn({ adoptErr, orgId }, "[Billing] resource_missing: failed to persist adopted subscription (non-fatal)");
          }
        } else {
          // Truly no active subscription — clear the stale reference
          const newStatus = stripeCustomerId ? "canceled" : "pending_billing";
          try {
            const { pool: pgPool } = await import("@workspace/db");
            const _client = await pgPool.connect();
            try {
              // Jalon 7: write to organizations (source of truth)
              await _client.query(
                `UPDATE organizations
                 SET    stripe_subscription_id = NULL,
                        subscription_status    = $1,
                        updated_at             = NOW()
                 WHERE  id = $2`,
                [newStatus, orgId]
              );
              logger.info({ orgId, newStatus }, "[Billing] resource_missing: DB reconciled — subscription ID cleared (organizations)");
            } finally { _client.release(); }
          } catch (cleanupErr) {
            logger.warn({ cleanupErr, orgId }, "[Billing] resource_missing: DB cleanup failed (non-fatal)");
          }
          // Track the reconciled status so we return it in the response below
          // (normalisedStatus still holds the stale pre-cleanup value)
          reconciledDbStatus = newStatus;
          // sub remains undefined — effectiveSubId will be null below
        }
      }
    } else {
      const subs = await stripe.subscriptions.list({ customer: stripeCustomerId, status: "all", limit: 1 });
      sub = subs.data[0];
    }

    // The Stripe status is authoritative when a subscription is found.
    // When sub is missing (resource_missing path), use the reconciled DB status.
    // Re-apply the state machine to avoid impossible combos from Stripe.
    const stripeStatus = sub?.status ?? null;
    // After resource_missing, effectiveSubId must be null — never re-use the stale ID
    const effectiveSubId = sub?.id ?? null;
    const { normalizeSubscriptionStatus } = await import("../lib/subscription-state.js");
    const reconciledTrialEndsAt = sub?.trial_end
      ? new Date(sub.trial_end * 1000).toISOString()
      : trialEndsAt;
    // rawStatus priority: live Stripe > reconciled DB (post-cleanup) > stale DB
    const rawStatusForNorm = stripeStatus ?? reconciledDbStatus ?? normalisedStatus;
    const reconciled = normalizeSubscriptionStatus({
      rawStatus:            rawStatusForNorm,
      stripeSubscriptionId: effectiveSubId ?? null,
      stripeCustomerId,
      trialEndsAt:          reconciledTrialEndsAt,
      trialConsumedAt:      billingCtx.trialConsumedAt,
    });

    // Real next-invoice amount: sum of the live subscription items (plan + add-ons).
    // Never fabricated — null when there is no live subscription.
    const nextAmount = sub
      ? (sub.items?.data ?? []).reduce((t: number, it: { price?: { unit_amount?: number | null } | null; quantity?: number }) => t + ((it.price?.unit_amount ?? 0) * (it.quantity ?? 1)), 0) / 100
      : null;

    // Bug-5 fix: compute nextBillingDate = trial end if trialing, else current_period_end
    const nextBillingDateSub = (() => {
      if (sub?.status === "trialing" && sub.trial_end) {
        return new Date(sub.trial_end * 1000).toISOString();
      }
      const ts = subPeriodEnd(sub);
      return ts ? new Date(ts * 1000).toISOString() : null;
    })();

    // Build addons with includedInPlan flags for dashboard
    const planIncludedSub = getIncludedAddonsForOrg(plan, billingCtx.createdAt);
    const addonsWithFlagsSub: Record<string, { active: boolean | number; includedInPlan: boolean }> = {};
    for (const [key, val] of Object.entries(billingCtx.addons)) {
      addonsWithFlagsSub[key] = { active: val as boolean | number, includedInPlan: planIncludedSub.has(key) };
    }
    for (const key of planIncludedSub) {
      if (!(key in addonsWithFlagsSub)) {
        addonsWithFlagsSub[key] = { active: true, includedInPlan: true };
      }
    }

    res.json({
      plan,
      status:              reconciled,
      subscriptionStatus:  reconciled,
      trialEndsAt:         reconciledTrialEndsAt,
      nextBillingDate:     nextBillingDateSub,
      nextAmount,
      // dahlia moved current_period_end onto items — subPeriodEnd resolves it,
      // with trial_end as the final fallback for trialing subscriptions.
      currentPeriodEnd:    (() => {
        const ts = subPeriodEnd(sub);
        return ts ? new Date(ts * 1000).toISOString() : null;
      })(),
      cancelAtPeriodEnd:   sub?.cancel_at_period_end ?? false,
      subscriptionId:      effectiveSubId ?? null,
      addons:              addonsWithFlagsSub,
      addonsFlat:          billingCtx.addons,
      stripeCustomerId,
      pendingPlan:         billingCtx.pendingPlan     ?? null,
      pendingPlanDate:     billingCtx.pendingPlanDate ?? null,
      canStartTrial:       billingCtx.canStartTrial,
      hasPremiumAccess:    billingCtx.hasPremiumAccess,
      mustCompleteBilling: billingCtx.mustCompleteBilling,
    });
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to get subscription from Stripe — returning normalised DB state");
    // Fallback: DB state is already normalised — safe to return
    res.json({
      plan,
      status:              normalisedStatus,
      subscriptionStatus:  normalisedStatus,
      trialEndsAt,
      addons:              billingCtx.addons,
      subscriptionId:      stripeSubscriptionId,
      stripeCustomerId,
      canStartTrial:       billingCtx.canStartTrial,
      hasPremiumAccess:    billingCtx.hasPremiumAccess,
      mustCompleteBilling: billingCtx.mustCompleteBilling,
    });
  }
});

// ── POST /billing/checkout/annual ────────────────────────────────────────────
router.post("/billing/checkout/annual", ownerOnly, async (req: Request, res: Response) => {
  const plan = parsePlan(req.body?.plan, res);
  if (plan === null) return;
  const addons = parseAddons(req.body?.addons, res);
  if (addons === null) return;
  const coupon = typeof req.body?.coupon === "string" ? req.body.coupon.trim() || undefined : undefined;
  const orgId = req.orgId ?? "default";

  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  // Guard: reject if a subscription is already active
  const currentStatusAnnual = billingCtx.subscriptionStatus;
  if (currentStatusAnnual === "active" || currentStatusAnnual === "trialing") {
    logger.warn({ currentStatus: currentStatusAnnual, plan, orgId }, "[Billing] annual-checkout blocked — subscription already active");
    res.status(409).json({
      error: "subscription_already_active",
      message: "Vous avez déjà un abonnement actif. Utilisez la mise à niveau pour changer de plan.",
      redirectTo: "/api/billing/upgrade",
    });
    return;
  }

  const stripeKey = getStripeKey();
  const publicUrl = process.env["PUBLIC_URL"] || "http://localhost:3001";

  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      logger.error("[Billing] STRIPE_SECRET_KEY not set in production — annual checkout unavailable");
      res.status(503).json({ error: "Payment service not configured. Contact support." });
      return;
    }
    res.json({ url: `https://checkout.stripe.com/c/pay/test_annual_${plan}_${Date.now()}`, plan, annual: true, mock: true });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);

    const annualPriceEnvKey = `STRIPE_PRICE_${plan.toUpperCase()}_ANNUAL`;
    // TEST : variable annuelle TEST puis prix de plan TEST ; jamais la variable ou l'id LIVE.
    const annualPriceId = priceModeFromStripeKey(stripeKey) === "test"
      ? (process.env[`STRIPE_TEST_PRICE_${plan.toUpperCase()}_ANNUAL`] || getPlanPriceId(plan, stripeKey))
      : (process.env[annualPriceEnvKey] || getPlanPriceId(plan, stripeKey));

    if (!annualPriceId) {
      res.status(400).json({ error: `No annual price configured for plan: ${plan}` });
      return;
    }

    const customerId = await ensureStripeCustomer(orgId, billingCtx, stripeKey);

    // Stripe-side guard
    if (customerId) {
      const existingActiveSubs = await stripe.subscriptions.list({ customer: customerId, status: "active", limit: 1 });
      if (existingActiveSubs.data.length > 0) {
        logger.warn({ customerId, plan, orgId }, "[Billing] annual-checkout blocked by Stripe — active subscription exists");
        res.status(409).json({
          error: "subscription_already_active",
          message: "Vous avez déjà un abonnement actif. Utilisez la mise à niveau pour changer de plan.",
          redirectTo: "/api/billing/upgrade",
        });
        return;
      }
      const existingTrialSubs = await stripe.subscriptions.list({ customer: customerId, status: "trialing", limit: 1 });
      if (existingTrialSubs.data.length > 0) {
        logger.warn({ customerId, plan, orgId }, "[Billing] annual-checkout blocked by Stripe — trialing subscription exists");
        res.status(409).json({
          error: "subscription_already_active",
          message: "Vous êtes en période d'essai. Vous ne pouvez pas créer un second abonnement.",
          redirectTo: "/api/billing/upgrade",
        });
        return;
      }
    }

    const sessionParams: Record<string, unknown> = {
      mode: "subscription",
      customer: customerId,
      line_items: [{ price: annualPriceId, quantity: 1 }],
      success_url: `${publicUrl}/success.html?session_id={CHECKOUT_SESSION_ID}&annual=1`,
      cancel_url: `${publicUrl}/cancel.html`,
      metadata: { plan, addons: JSON.stringify(addons), billing: "annual" },
      subscription_data: { metadata: { plan, billing: "annual" } },
    };
    if (coupon) sessionParams["discounts"] = [{ coupon }];

    const session = await stripe.checkout.sessions.create(sessionParams);
    res.json({ url: session.url, plan, annual: true });
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to create annual checkout");
    res.status(500).json({ error: "Failed to create annual checkout session" });
  }
});

// ── GET /billing/usage-details ───────────────────────────────────────────────
router.get("/billing/usage-details", async (req: Request, res: Response): Promise<void> => {
  const orgId = req.orgContext?.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
  const baseLimits = PLAN_LIMITS[billingCtx.plan.toLowerCase()] ?? PLAN_LIMITS["standard"];
  // Expand limits with active add-ons (org_addons is the source of truth)
  const limits = { ...baseLimits };
  try {
    const { getOrgAddons, getQuotaLimits } = await import("../services/addons-service.js");
    const orgAddons = await getOrgAddons(orgId);
    const q = getQuotaLimits(billingCtx.plan, orgAddons);
    limits.monitors    = q.monitors;
    limits.audits      = q.audits;
    limits.reports     = q.reports;
    limits.exports     = q.exports;
    limits.teamMembers = q.seats;
  } catch { /* fall back to base plan limits */ }

  let reportsUsed: number | null = null;
  let teamMembersUsed: number | null = null;
  let monitorsActive: number | null = null;
  let auditsUsed: number | null = null;

  try {
    const r = await req.orgDb(
      `SELECT COUNT(*) FROM reports WHERE org_id = $1 AND created_at > date_trunc('month', now())`,
      [orgId]
    );
    reportsUsed = Number(r.rows[0]?.count ?? 0);
  } catch { /* reports table may not exist yet */ }

  try {
    // Count active members only (mirrors /team getSeatUsage: 1 owner + active members)
    const r = await req.orgDb(
      `SELECT COUNT(*) FROM team_members WHERE org_id = $1 AND status = 'active'`,
      [orgId]
    );
    teamMembersUsed = 1 + Number(r.rows[0]?.count ?? 0); // 1 = owner always counts
  } catch { /* team_members table may not exist yet */ }

  try {
    const r = await req.orgDb(`SELECT COUNT(*) FROM monitors WHERE org_id = $1`, [orgId]);
    monitorsActive = Number(r.rows[0]?.count ?? 0);
  } catch { /* monitors table may not exist yet */ }

  try {
    const r = await req.orgDb(
      `SELECT COUNT(*) FROM audits WHERE org_id = $1 AND created_at > date_trunc('month', now())`,
      [orgId]
    );
    auditsUsed = Number(r.rows[0]?.count ?? 0);
  } catch { /* audits table may not exist yet */ }

  // ── Cumulative monthly usage events (append-only — deletion never decrements) ──
  const { getMonthlyUsageCounts } = await import("../services/usage-events.js");
  const events = await getMonthlyUsageCounts(orgId);
  const cumulative = (live: number | null, kind: string): number | null => {
    const ev = events[kind] ?? 0;
    if (live == null) return ev > 0 ? ev : null;
    return Math.max(live, ev);
  };

  const planKey = billingCtx.plan.toLowerCase();
  const includedAddonsCount = (PLAN_INCLUDED_ADDONS[planKey] ?? PLAN_INCLUDED_ADDONS["standard"])?.size ?? 1;

  res.json({
    reportsUsed:      cumulative(reportsUsed, "report_created"),
    reportsLimit:     limits.reports,
    teamMembersUsed,
    teamMembersLimit: limits.teamMembers,
    monitorsUsed:     cumulative(monitorsActive, "monitor_created"),
    monitorsActive,
    monitorsLimit:    limits.monitors,
    auditsUsed:       cumulative(auditsUsed, "audit_created"),
    auditsLimit:      limits.audits,
    pdfExportsUsed:   events["pdf_export"] ?? 0,
    exportsUsed:      (events["export"] ?? 0) + (events["pdf_export"] ?? 0) + (events["health_export"] ?? 0),
    exportsLimit:     limits.exports,
    includedAddonsCount,
    emailsSent:    null,
    apiCalls:      null,
    storageUsed:   null,
    bandwidthUsed: null,
  });
});

// ── GET /billing/preflight-downgrade ─────────────────────────────────────────
// Returns whether a downgrade to the target plan is safe given current usage.
// If any resource exceeds the target plan's limit, the downgrade is blocked.
// Query: ?plan=standard|pro|ultra
// Response: { allowed: boolean, conflicts: [{ resource, used, limit }], plan }
router.get("/billing/preflight-downgrade", ownerOnly, async (req: Request, res: Response): Promise<void> => {
  const orgId  = req.orgContext?.orgId ?? req.orgId;
  const target = String(req.query["plan"] ?? "").toLowerCase();
  const VALID  = ["standard", "pro", "ultra"] as const;
  if (!VALID.includes(target as any)) {
    res.status(400).json({ error: "plan must be one of: standard, pro, ultra" }); return;
  }
  if (!orgId) { res.status(401).json({ error: "orgId required" }); return; }

  try {
    const { PLAN_LIMITS } = await import("../lib/plans.js");
    const targetLimits = PLAN_LIMITS[target] ?? PLAN_LIMITS["standard"];

    // Fetch live usage for every resource that has a hard limit
    const { checkQuota } = await import("../services/billing-service.js");
    const [audits, monitors, reports, seats] = await Promise.all([
      checkQuota("audits",   orgId),
      checkQuota("monitors", orgId),
      checkQuota("reports",  orgId),
      checkQuota("seats",    orgId),
    ]);

    const conflicts: { resource: string; used: number; targetLimit: number }[] = [];
    const check = (resource: string, used: number, tLimit: number) => {
      if (used > tLimit) conflicts.push({ resource, used, targetLimit: tLimit });
    };

    check("audits",   audits.used,   targetLimits.audits);
    check("monitors", monitors.used, targetLimits.monitors);
    check("reports",  reports.used,  targetLimits.reports);
    check("seats",    seats.used,    targetLimits.teamMembers);

    const allowed = conflicts.length === 0;
    res.json({
      allowed,
      plan: target,
      conflicts,
      usage: {
        audits:   { used: audits.used,   limit: targetLimits.audits },
        monitors: { used: monitors.used, limit: targetLimits.monitors },
        reports:  { used: reports.used,  limit: targetLimits.reports },
        seats:    { used: seats.used,    limit: targetLimits.teamMembers },
      },
      message: allowed
        ? `Downgrade vers ${target} possible — aucun dépassement.`
        : `Downgrade vers ${target} bloqué — ${conflicts.map(c => `${c.resource}: ${c.used}/${c.targetLimit}`).join(", ")}. Réduisez votre usage avant de downgrader.`,
    });
  } catch (err) {
    logger.error({ err, orgId }, "[billing] preflight-downgrade failed");
    res.status(500).json({ error: "Impossible de vérifier le downgrade. Réessayez." });
  }
});

// ── POST /billing/usage-events ────────────────────────────────────────────────
// Client-side exports (CSV, Health-Score PDF generated in-browser) report their
// consumption here so the cumulative counters include them.
router.post("/billing/usage-events", canWrite, async (req: Request, res: Response): Promise<void> => {
  const orgId = req.orgContext?.orgId ?? req.orgId ?? "default";
  const kind = String((req.body as { kind?: string })?.kind ?? "");
  const CLIENT_KINDS = new Set(["export", "health_export", "pdf_export"]);
  if (!CLIENT_KINDS.has(kind)) {
    res.status(400).json({ error: "kind invalide (export | health_export | pdf_export)" });
    return;
  }
  const { recordUsageEvent } = await import("../services/usage-events.js");
  await recordUsageEvent(orgId, kind);
  res.json({ ok: true, kind });
});

// ── POST /billing/checkout-ai-credits ─────────────────────────────────────────
router.post("/billing/checkout-ai-credits", billingCheckoutRateLimit, ownerOnly, async (req: Request, res: Response) => {
  const { pack = "" } = req.body as { pack?: string };

  const AI_PACK_MAP: Record<string, { addonKey: string; credits: number; envVar: string; amountEurCents: number }> = {
    "ai_credits_50k":  { addonKey: "aiCreditsPack50k",  credits: 50000,  envVar: "STRIPE_PRICE_AI_50K",  amountEurCents: 400  },
    "ai_credits_200k": { addonKey: "aiCreditsPack200k", credits: 200000, envVar: "STRIPE_PRICE_AI_200K", amountEurCents: 900  },
    "ai_credits_500k": { addonKey: "aiCreditsPack500k", credits: 500000, envVar: "STRIPE_PRICE_AI_500K", amountEurCents: 1900 },
  };

  const packInfo = AI_PACK_MAP[pack.toLowerCase()];
  if (!packInfo) {
    res.status(400).json({ error: `Pack IA inconnu : ${pack}. Valeurs valides : ai_credits_50k, ai_credits_200k, ai_credits_500k` });
    return;
  }

  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  const stripeKey = getStripeKey();
  const publicUrl = process.env["PUBLIC_URL"] || "http://localhost:3001";

  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      logger.error("[Billing] STRIPE_SECRET_KEY not set in production — AI credits checkout unavailable");
      res.status(503).json({ error: "Payment service not configured. Contact support." });
      return;
    }
    logger.warn("[Billing] STRIPE_SECRET_KEY not set — returning mock AI credits checkout (dev only)");
    res.json({ url: `https://checkout.stripe.com/c/pay/test_ai_${pack}_${Date.now()}`, pack, credits: packInfo.credits, mock: true });
    return;
  }

  // TEST : prix TEST du pack uniquement (503 ADDON_TEST_PRICE_NOT_CONFIGURED sinon, aucun appel Stripe).
  let priceId: string | undefined;
  if (priceModeFromStripeKey(stripeKey) === "test") {
    try { priceId = requireAddonPriceId(packInfo.addonKey, stripeKey); }
    catch (e) {
      if (isPriceNotConfiguredError(e)) {
        res.status(e.status).json({ error: "Le prix Stripe TEST de ce pack n'est pas configure.", code: e.code, key: e.priceKey });
        return;
      }
      throw e;
    }
  } else {
    priceId = process.env[packInfo.envVar] || getAddonPriceId(packInfo.addonKey, stripeKey);
  }
  if (!priceId) {
    if (process.env["NODE_ENV"] !== "production") {
      logger.warn(`[Billing] No Stripe price for ${pack} — mock checkout (dev only)`);
      res.json({ url: `https://checkout.stripe.com/c/pay/test_ai_${pack}_${Date.now()}`, pack, credits: packInfo.credits, mock: true });
      return;
    }
    res.status(400).json({ error: `Prix Stripe non configuré pour ${pack}. Définissez ${packInfo.envVar}.` });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);

    const customerId = await ensureStripeCustomer(orgId, billingCtx, stripeKey);

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      // The return page restores the existing browser session before verification.
      success_url: `${publicUrl}/checkout-return.html?session_id={CHECKOUT_SESSION_ID}&kind=ai_credits`,
      cancel_url:  `${publicUrl}/checkout-return.html?cancelled=1&kind=ai_credits`,
      metadata: {
        type:           "ai_credits",
        pack,
        credits:        String(packInfo.credits),
        amountEurCents: String(packInfo.amountEurCents),
        orgId,          // explicit orgId so webhook never relies solely on customer-metadata lookup
      },
    });

    logger.info({ pack, credits: packInfo.credits, orgId }, "[Billing] AI credits checkout session created");
    res.json({ url: session.url, pack, credits: packInfo.credits });
  } catch (err) {
    logger.error({ err }, "[Billing] Failed to create AI credits checkout session");
    const msg = (err as { message?: string })?.message ?? "";
    res.status(500).json({
      error: "Erreur lors de la création du paiement",
      detail: msg.slice(0, 300) || undefined,
    });
  }
});

// ── POST /billing/ai-credits-intent ──────────────────────────────────────────
// In-app AI credit pack purchase: creates a PaymentIntent consumed by a
// PaymentElement modal inside the dashboard — no redirect to checkout.stripe.com.
// The webhook credits the org on payment_intent.succeeded (metadata.type=ai_credits).
router.post("/billing/ai-credits-intent", billingCheckoutRateLimit, ownerOnly, async (req: Request, res: Response) => {
  const { pack = "" } = req.body as { pack?: string };

  const AI_PACK_MAP: Record<string, { addonKey: string; credits: number; amountEurCents: number }> = {
    "ai_credits_50k":  { addonKey: "aiCreditsPack50k",  credits: 50000,  amountEurCents: 400  },
    "ai_credits_200k": { addonKey: "aiCreditsPack200k", credits: 200000, amountEurCents: 900  },
    "ai_credits_500k": { addonKey: "aiCreditsPack500k", credits: 500000, amountEurCents: 1900 },
  };
  const packInfo = AI_PACK_MAP[pack.toLowerCase()];
  if (!packInfo) {
    res.status(400).json({ error: `Pack IA inconnu : ${pack}. Valeurs valides : ai_credits_50k, ai_credits_200k, ai_credits_500k` });
    return;
  }

  const orgId = req.orgId ?? "default";
  const stripeKey = getStripeKey();
  // Selecteur unique, aligne sur le mode de stripeKey : une cle du mauvais
  // mode est ignoree (rend ""), ce qui declenche le 503 explicite ci-dessous
  // plutot qu'un echec silencieux dans Stripe.js.
  const publishableKey = getPublishableKey(stripeKey);

  if (!stripeKey || !publishableKey) {
    logger.error({ orgId, pack }, "[Billing] Stripe keys missing — AI credits in-app payment unavailable");
    res.status(503).json({ error: "Paiement indisponible : configuration Stripe manquante. Contactez le support." });
    return;
  }

  try {
    const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
    const stripe = await createStripeClient(stripeKey);
    const customerId = await ensureStripeCustomer(orgId, billingCtx, stripeKey);

    const intent = await stripe.paymentIntents.create({
      amount:   packInfo.amountEurCents,
      currency: "eur",
      customer: customerId,
      automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      description: `FlowPoint AI Credits — ${packInfo.credits.toLocaleString("fr-FR")} crédits`,
      metadata: {
        type:           "ai_credits",
        pack,
        credits:        String(packInfo.credits),
        amountEurCents: String(packInfo.amountEurCents),
        orgId,
      },
    });

    logger.info({ pack, credits: packInfo.credits, orgId }, "[Billing] AI credits PaymentIntent created (in-app)");
    res.json({
      clientSecret:  intent.client_secret,
      publishableKey,
      pack,
      credits:   packInfo.credits,
      amountEur: packInfo.amountEurCents / 100,
    });
  } catch (err) {
    logger.error({ err, orgId, pack }, "[Billing] Failed to create AI credits PaymentIntent");
    const msg = (err as { message?: string })?.message ?? "";
    res.status(500).json({ error: "Erreur lors de la création du paiement", detail: msg.slice(0, 300) || undefined });
  }
});

// ── GET /billing/config ──────────────────────────────────────────────────────
router.get("/billing/config", (_req: Request, res: Response) => {
  res.json({ publishableKey: getPublishableKey() });
});

// ── GET /billing/events (SSE) ─────────────────────────────────────────────────
router.get("/billing/events", async (req: Request, res: Response) => {
  const orgId = req.orgId ?? "default";

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  // Load current plan from DB for the initial "connected" event
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
  res.write(`data: ${JSON.stringify({ type: "connected", plan: billingCtx.plan })}\n\n`);

  const send = (data: string) => res.write(data);
  store.addSseClient(orgId, send);

  const keepAlive = setInterval(() => { res.write(": ping\n\n"); }, 25_000);

  req.on("close", () => {
    clearInterval(keepAlive);
    store.removeSseClient(orgId, send);
  });
});

// ── POST /billing/addon-checkout ───────────────────────────────────────────────
router.post("/billing/addon-checkout", billingCheckoutRateLimit, ownerOnly, async (req: Request, res: Response): Promise<void> => {
  const { addonKey = "", addonName = "" } = req.body as { addonKey?: string; addonName?: string; price?: string; quantity?: unknown };
  if (!addonKey) { res.status(400).json({ error: "addonKey required" }); return; }
  // Quantity is honoured only for quantity add-ons (QTY_ADDONS); flag add-ons are always 1.
  const { QTY_ADDONS: _QTY } = await import("../lib/plans.js");
  const _rawQty = (req.body as { quantity?: unknown }).quantity;
  const checkoutQty = _QTY.has(addonKey)
    ? Math.min(20, Math.max(1, Math.floor(Number(_rawQty ?? 1)) || 1))
    : 1;

  const orgId = req.orgId ?? "default";
  const billingCtx = await loadBillingContext(orgId, requestExecutor(req));

  const stripeKeyForAddonCheck = getStripeKey();
  const addonPriceId = getAddonPriceId(addonKey, stripeKeyForAddonCheck);

  if (stripeKeyForAddonCheck && billingCtx.stripeCustomerId) {
    try {
      const stripeForAddonCheck = await createStripeClient(stripeKeyForAddonCheck);
      const activeSubs = await stripeForAddonCheck.subscriptions.list({
        customer: billingCtx.stripeCustomerId,
        status: "active",
        limit: 10,
      });
      const trialSubs = await stripeForAddonCheck.subscriptions.list({
        customer: billingCtx.stripeCustomerId,
        status: "trialing",
        limit: 10,
      });
      const allSubs = [...activeSubs.data, ...trialSubs.data];
      if (addonPriceId && allSubs.some((sub: { items: { data: { price: { id: string } }[] } }) =>
        sub.items.data.some((item: { price: { id: string } }) => item.price.id === addonPriceId)
      )) {
        logger.warn({ addonKey, orgId }, "[Billing] addon-checkout blocked — addon already active in Stripe");
        res.status(409).json({ error: "addon_already_active", message: `L'add-on "${addonName || addonKey}" est déjà actif sur votre abonnement.` });
        return;
      }
    } catch (stripeCheckErr) {
      logger.warn({ stripeCheckErr, addonKey, orgId }, "[Billing] Stripe addon active-check failed — falling back to DB state");
      const existingVal = billingCtx.addons[addonKey];
      if (existingVal === true || (typeof existingVal === "number" && existingVal > 0)) {
        logger.warn({ addonKey, orgId }, "[Billing] addon-checkout blocked by DB state fallback");
        res.status(409).json({ error: "addon_already_active", message: `L'add-on "${addonName || addonKey}" est déjà actif sur votre abonnement.` });
        return;
      }
    }
  } else {
    // No Stripe credentials or no customer — check DB state
    const existingVal = billingCtx.addons[addonKey];
    if (existingVal === true || (typeof existingVal === "number" && existingVal > 0)) {
      logger.warn({ addonKey, orgId }, "[Billing] addon-checkout blocked — addon already active (DB state, no Stripe key)");
      res.status(409).json({ error: "addon_already_active", message: `L'add-on "${addonName || addonKey}" est déjà actif sur votre abonnement.` });
      return;
    }
  }

  const stripeKey = getStripeKey();
  const publicUrl = process.env["PUBLIC_URL"] || "http://localhost:3001";

  const priceId = getAddonPriceId(addonKey, stripeKey);
  if (!priceId && priceModeFromStripeKey(stripeKey) === "test") {
    // Mode TEST : jamais de repli sur un id LIVE ; refus explicite avant tout appel Stripe.
    try { requireAddonPriceId(addonKey, stripeKey); }
    catch (e) {
      if (isPriceNotConfiguredError(e)) {
        res.status(e.status).json({ error: "Le prix Stripe TEST de cet add-on n'est pas configure.", code: e.code, key: e.priceKey });
        return;
      }
      throw e;
    }
  }
  if (!priceId) {
    res.status(422).json({ error: `Aucun prix Stripe configuré pour l'add-on "${addonName || addonKey}". Contactez le support.` });
    return;
  }

  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      logger.error("[Billing] STRIPE_SECRET_KEY not set — addon checkout unavailable");
      res.status(503).json({ error: "Payment service not configured. Contact support." });
      return;
    }
    logger.warn("[Billing] STRIPE_SECRET_KEY not set — returning mock addon checkout (dev only)");
    res.json({ url: `https://checkout.stripe.com/c/pay/test_addon_${addonKey}_${Date.now()}`, mock: true });
    return;
  }

  try {
    const stripe = await createStripeClient(stripeKey);

    // Bug-2 fix: pass existing customer so Stripe doesn't create an orphan customer
    // that the webhook can't map back to this org.
    let addonCustomerId: string | undefined;
    if (billingCtx.stripeCustomerId) {
      addonCustomerId = billingCtx.stripeCustomerId;
    } else {
      // Ensure a customer exists so all future webhooks can resolve orgId.
      // If ensureStripeCustomer throws, abort rather than proceeding without a
      // customer — a customerless session creates an orphan Stripe customer that
      // the webhook can't map back to this org, causing "add-on non activé".
      addonCustomerId = await ensureStripeCustomer(orgId, billingCtx, stripeKey).catch((custErr) => {
        logger.error({ custErr, orgId }, "[Billing] addon-checkout: ensureStripeCustomer failed — aborting checkout to prevent orphan customer");
        return null;
      }) ?? undefined;
      if (!addonCustomerId) {
        res.status(503).json({ error: "Impossible de créer le profil de facturation. Réessayez dans quelques instants." });
        return;
      }
    }

    const isAiCreditPack = AI_CREDIT_PACK_KEYS.has(addonKey);
    const aiCreditDetails: Record<string, { credits: number; amountEurCents: number }> = {
      aiCreditsPack50k: { credits: 50000, amountEurCents: 400 },
      aiCreditsPack200k: { credits: 200000, amountEurCents: 900 },
      aiCreditsPack500k: { credits: 500000, amountEurCents: 1900 },
    };
    const aiCreditPurchase = aiCreditDetails[addonKey];
    const checkoutKind = isAiCreditPack ? "ai_credits" : "addon";
    const session = await stripe.checkout.sessions.create({
      mode: isAiCreditPack ? "payment" : "subscription",
      ...(addonCustomerId ? { customer: addonCustomerId } : {}),
      line_items: [{ price: priceId, quantity: checkoutQty }],
      success_url: `${publicUrl}/checkout-return.html?session_id={CHECKOUT_SESSION_ID}&kind=${checkoutKind}`,
      cancel_url:  `${publicUrl}/checkout-return.html?cancelled=1&kind=${checkoutKind}`,
      metadata: isAiCreditPack
        ? {
            type: "ai_credits",
            pack: addonKey,
            credits: String(aiCreditPurchase?.credits ?? 0),
            amountEurCents: String(aiCreditPurchase?.amountEurCents ?? 0),
            orgId,
          }
        : {
            flowpoint_checkout_type: "addon_only",
            addonKey,
            addonName,
            orgId,
            quantity: String(checkoutQty),
          },
    });

    const sessionId: string = typeof session.id === "string" ? session.id : String(session.id ?? "");
    store.logActivity({
      type: "billing",
      label: `Add-on checkout initié : ${addonName || addonKey}`,
      targetId: sessionId,
      targetType: "billing",
      metadata: { addonKey },
      orgId,
      userId: (req as any).orgContext?.userId || (req as any).orgContext?.email || null,
      userName: (req as any).orgContext?.name || (req as any).orgContext?.email || null,
    }).catch(() => {});

    res.json({ url: session.url });
  } catch (err) {
    logger.error({ err, addonKey, orgId }, "[Billing] addon-checkout failed");
    res.status(500).json({ error: "Erreur lors de la création du paiement" });
  }
});


// ── DELETE /billing/account ───────────────────────────────────────────────────
// Thin wrapper. The entire deletion pipeline lives in services/account-deletion.ts:
// Stripe cleanup → single DB transaction (dynamic org- AND user-scoped table
// discovery, FK-safe ordering, refuses to commit if any row survives) → storage.
router.delete("/billing/account", billingDeleteRateLimit, ownerOnly, async (req: Request, res: Response) => {
  const orgId = req.orgId ?? "default";

  try {
    const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
    const email      = billingCtx.email ?? "";
    const name       = billingCtx.firstName ?? email.split("@")[0] ?? "utilisateur";
    const { deleteAccount } = await import("../services/account-deletion.js");
    const report = await deleteAccount({
      orgId,
      userId:           req.userUuid ?? null,
      email:            email || null,
      stripeCustomerId: billingCtx.stripeCustomerId ?? null,
    });

    // Confirmation email — only after the transaction has committed.
    if (email) {
      mailer.sendAccountDeleted({ to: email, name }).catch((mailErr: unknown) => {
        logger.warn({ mailErr, orgId }, "[Billing/DeleteAccount] Confirmation email failed (non-fatal)");
      });
    }

    logger.info(
      { orgId, rowsDeleted: report.totals.rowsDeleted, tables: report.totals.tablesWithData },
      "[Billing/DeleteAccount] Account deleted",
    );

    // Clear the session cookie so the browser cannot replay it.
    res.clearCookie("fp_token", { path: "/", httpOnly: true, sameSite: "lax", secure: true });

    res.json({
      ok: true,
      deleted: {
        rows:            report.totals.rowsDeleted,
        tablesWithData:  report.totals.tablesWithData,
        tablesScanned:   report.totals.tablesScanned,
        usersDeleted:    report.users.fullyDeleted.length,
        stripeCustomer:  report.stripe.customerDeleted,
        subscriptionsCanceled: report.stripe.subscriptionsCanceled,
      },
    });

  } catch (err) {
    logger.error({ err, orgId }, "[Billing/DeleteAccount] Failed");
    const msg = err instanceof Error ? err.message : "";
    const isStripeErr = msg.includes("Stripe") || msg.includes("stripe");

    // If Stripe succeeded but DB failed, the subscription is already canceled in Stripe.
    // Update the DB subscription status to "canceled" so the UI at least reflects reality,
    // then return a partial-success response so the frontend can redirect.
    if (!isStripeErr) {
      try {
        await persistOrgData(orgId, { subscriptionStatus: "canceled" });
        logger.info({ orgId }, "[Billing/DeleteAccount] Subscription status force-set to canceled after partial failure");
      } catch (persistErr) {
        logger.warn({ persistErr, orgId }, "[Billing/DeleteAccount] Could not persist canceled status (non-fatal)");
      }
      // Clear session so the client must re-authenticate
      res.clearCookie("fp_token", { path: "/", httpOnly: true, sameSite: "lax", secure: true });
      return res.status(500).json({
        error: "Certaines données n'ont pas pu être supprimées. Votre abonnement Stripe a bien été résilié. Contactez le support pour compléter la suppression.",
        stripeCleared: true,
      });
    }

    res.status(500).json({
      error: isStripeErr
        ? "Échec de la résiliation Stripe. Aucune donnée n'a été supprimée. Réessayez ou contactez le support."
        : "Erreur lors de la suppression du compte. Aucune donnée n'a été supprimée.",
    });
  }
});

// ── /billing/reconcile-subscription ─────────────────────────────────────────
// Authenticated POST: reads the org's LIVE Stripe subscription and reconciles
// org_addons without requiring a new purchase.
// This fixes the case where the webhook fired but orgId could not be resolved
// (stripe_customer_id not yet in organizations table), leaving org_addons stale
// while Stripe correctly charges for the add-on.
//
// Returns the table filled in below so the caller can audit the result.
router.post("/billing/reconcile-subscription", ownerOnly, async (req: Request, res: Response): Promise<void> => {
  const orgId = req.orgId;
  if (!orgId || orgId === "default") {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    const billingCtx = await loadBillingContext(orgId, requestExecutor(req));
    const stripeCustomerId = billingCtx.stripeCustomerId ?? null;
    if (!stripeCustomerId) {
      res.status(400).json({ error: "No Stripe customer ID on record for this organisation. Cannot reconcile." });
      return;
    }

    const stripeKey = getStripeKey();
    if (!stripeKey) {
      res.status(503).json({ error: "Stripe not configured" });
      return;
    }
    const stripe = await createStripeClient(stripeKey);
    if (!stripe) {
      res.status(503).json({ error: "Stripe client unavailable" });
      return;
    }

    // Self-heal: ensure stripe_customer_id is stored in organizations
    const { pool: pgPool } = await import("@workspace/db");
    const healClient = await pgPool.connect();
    try {
      await healClient.query(
        `UPDATE organizations SET stripe_customer_id = $1 WHERE id = $2 AND stripe_customer_id IS NULL`,
        [stripeCustomerId, orgId],
      );
    } finally { healClient.release(); }

    // ── PHASE 1 : fetch all non-canceled subscriptions for this customer ────────
    // Source of truth = CURRENT Stripe SubscriptionItems only.
    // Payment history is never consulted.
    const subs = await stripe.subscriptions.list({
      customer: stripeCustomerId,
      status: "all",
      limit: 10,
      expand: ["data.items.data.price"],
    });

    const _plansModule = await import("../lib/plans.js");
    const getAddonForPriceId = (id: string) => (_plansModule.getAddonForPriceId as (id: string, key?: string) => string | null)(id, stripeKey);
    const FA = _plansModule.FLAG_ADDONS as unknown as Set<string>;
    const QA = _plansModule.QTY_ADDONS as unknown as Set<string>;
    const { activateAddon, deactivateAddon, getOrgAddons } = await import("../services/addons-service.js");

    const diagItems: Array<{
      subscriptionId: string; status: string;
      itemId: string; priceId: string; priceAmount: number | null;
      quantity: number; metadata: Record<string, string>;
      addonKey: string | null; action: string;
    }> = [];

    // addonKey → quantity as seen in ALL live (non-canceled) Stripe subscriptions.
    // QTY addons: sum quantities across subs. FLAG addons: presence = true.
    const stripeAddonMap = new Map<string, number>(); // key → qty (1 for flag addons)

    for (const sub of subs.data) {
      if (sub.status === "canceled") continue;
      for (const item of sub.items.data) {
        const priceId = item.price?.id ?? "";
        let addonKey = getAddonForPriceId(priceId);
        if (!addonKey && (item.metadata as Record<string, string>)?.["addonKey"]) {
          const metaKey = (item.metadata as Record<string, string>)["addonKey"];
          if (FA.has(metaKey) || QA.has(metaKey)) addonKey = metaKey;
        }
        const qty = Number(item.quantity ?? 1);

        if (addonKey) {
          // Sum quantities across multiple subscriptions (rare but possible)
          stripeAddonMap.set(addonKey, (stripeAddonMap.get(addonKey) ?? 0) + qty);
        }

        diagItems.push({
          subscriptionId: sub.id,
          status: sub.status,
          itemId: item.id,
          priceId,
          priceAmount: item.price?.unit_amount ?? null,
          quantity: qty,
          metadata: (item.metadata as Record<string, string>) ?? {},
          addonKey,
          action: "pending",   // filled in below
        });
      }
    }

    // ── PHASE 2 : activate/update addons present in Stripe ───────────────────
    // Use direct SQL (not activateAddon/Drizzle) so schema drift or ORM issues
    // cannot silently swallow writes. activateAddon has an internal try/catch
    // that returns false without throwing — the reconcile endpoint needs a
    // reliable write that surfaces errors.
    const activatedKeys = new Set<string>();
    const phase2Client = await pgPool.connect();
    try {
      for (const [addonKey, qty] of stripeAddonMap.entries()) {
        try {
          // Step 1: UPDATE existing row (idempotent)
          const upd = await phase2Client.query(
            `UPDATE org_addons SET active = true, quantity = $3
             WHERE org_id = $1 AND addon_key = $2`,
            [orgId, addonKey, qty],
          );
          // Step 2: INSERT if no row existed — id is gen_random_uuid() to handle
          // both TEXT and UUID id column types in prod (never pass a custom string id)
          if ((upd.rowCount ?? 0) === 0) {
            await phase2Client.query(
              `INSERT INTO org_addons (id, org_id, addon_key, active, quantity, activated_at)
               VALUES (gen_random_uuid(), $1, $2, true, $3, NOW())
               ON CONFLICT DO NOTHING`,
              [orgId, addonKey, qty],
            );
          }
          activatedKeys.add(addonKey);
          // Back-fill action in diagItems
          for (const d of diagItems) { if (d.addonKey === addonKey) d.action = "activated"; }
        } catch (e) {
          const msg = `error: ${e instanceof Error ? e.message : String(e)}`;
          for (const d of diagItems) { if (d.addonKey === addonKey) d.action = msg; }
        }
      }
    } finally { phase2Client.release(); }
    // Mark skipped (plan items or unrecognised)
    for (const d of diagItems) {
      if (d.action === "pending") {
        d.action = d.addonKey === null ? "unrecognised_price_id" : "skipped";
      }
    }

    // ── PHASE 3 : deactivate STALE PAID addons (in DB but absent from Stripe) ─
    //
    // Stripe is the source of truth for paid Stripe-managed addons.
    // Three categories are exempt from deactivation:
    //
    //   A) PLAN_INCLUDED_ADDONS[currentPlan] — entitlement comes from the plan,
    //      never from a SubscriptionItem. Examples on Ultra: backlinkIntelligence,
    //      behavioralAI, aiForecasting. Beta status is irrelevant here — what
    //      matters is whether the plan includes the addon, not its maturity level.
    //
    //   B) No live Stripe price ID (ADDON_PRICE_IDS[key] empty/missing) — the
    //      addon is not Stripe-managed; there can be no SubscriptionItem to match.
    //
    //   C) Explicit manual grant — org_addons.metadata->>'source' IN
    //      ('admin','legacy','grant','ops'). Entitlement deliberately outside Stripe.
    //
    // Everything else: if active=true in DB and absent from the union of current
    // non-canceled Stripe SubscriptionItems → deactivate (stale paid entitlement).
    //
    // NOTE: beta/coming_soon status is NOT a guard. aiGbpPosting is beta but
    // purchasable; if it disappears from Stripe it must lose its entitlement.
    // COMING_SOON rows in org_addons are unusual but treated by the same rule.
    //
    // Idempotency: deactivateAddon sets active=false without touching quantity.
    // A re-purchase via activateAddon(key, orgId, 1) correctly restores qty=1.

    const phase3Ctx = await loadBillingContext(orgId, requestExecutor(req));
    const billingPlan = phase3Ctx.plan?.toLowerCase() ?? "";
    // Guard A: plan-included addons for this org's current plan (+ droits historiques préservés)
    const planIncluded: ReadonlySet<string> = getIncludedAddonsForOrg(billingPlan, phase3Ctx.createdAt);
    // Guard B: live price IDs (Stripe-managed check)

    // Query org_addons with metadata (getOrgAddons() strips it)
    const phase3Client = await pgPool.connect();
    let rawOrgAddons: Array<{ addon_key: string; active: boolean; quantity: number | null; metadata: Record<string, string> | null }> = [];
    try {
      const rr = await phase3Client.query(
        `SELECT addon_key, active, quantity, metadata FROM org_addons WHERE org_id = $1`,
        [orgId],
      );
      rawOrgAddons = rr.rows as typeof rawOrgAddons;
    } finally { phase3Client.release(); }

    const deactivatedKeys: string[] = [];
    for (const row of rawOrgAddons) {
      const dbKey = row.addon_key;

      // Must be currently active
      if (!row.active) continue;
      // Present in Stripe → Phase 2 already set it correctly
      if (stripeAddonMap.has(dbKey)) continue;

      // Guard A — plan-included: entitlement comes from plan, not Stripe
      if (planIncluded.has(dbKey)) {
        diagItems.push({ subscriptionId: "DB_ONLY", status: "exempt_plan_included",
          itemId: "", priceId: "", priceAmount: null, quantity: row.quantity ?? 1,
          metadata: {}, addonKey: dbKey, action: "kept_plan_included" });
        continue;
      }

      // Guard B — no Stripe price ID: not a billable Stripe-managed addon
      if (!getAddonPriceId(dbKey, stripeKey)) { // prix du mode de la cle uniquement
        diagItems.push({ subscriptionId: "DB_ONLY", status: "exempt_no_price_id",
          itemId: "", priceId: "", priceAmount: null, quantity: row.quantity ?? 1,
          metadata: {}, addonKey: dbKey, action: "kept_no_price_id" });
        continue;
      }

      // Guard C — explicit manual/admin grant
      const src = (row.metadata as Record<string, string> | null)?.["source"] ?? "";
      if (["admin", "legacy", "grant", "ops"].includes(src)) {
        diagItems.push({ subscriptionId: "DB_ONLY", status: "exempt_manual_grant",
          itemId: "", priceId: "", priceAmount: null, quantity: row.quantity ?? 1,
          metadata: { source: src }, addonKey: dbKey, action: "kept_manual_grant" });
        continue;
      }

      // All guards passed → stale paid addon absent from Stripe → deactivate
      try {
        const wasActive = await deactivateAddon(dbKey, orgId);
        if (wasActive) {
          deactivatedKeys.push(dbKey);
          diagItems.push({ subscriptionId: "DB_ONLY", status: "absent_from_stripe",
            itemId: "", priceId: "", priceAmount: null, quantity: 0,
            metadata: {}, addonKey: dbKey, action: "deactivated_stale" });
        }
      } catch { /* non-fatal */ }
    }

    // ── PHASE 4 : read final org_addons state ────────────────────────────────
    const dbClient = await pgPool.connect();
    let addonRows: Array<{ addon_key: string; active: boolean; quantity: number | null }> = [];
    try {
      const r = await dbClient.query(
        `SELECT addon_key, active, quantity
         FROM org_addons WHERE org_id = $1 ORDER BY addon_key`,
        [orgId],
      );
      addonRows = r.rows as typeof addonRows;
    } finally { dbClient.release(); }

    logger.info({
      orgId, stripeCustomerId,
      activatedKeys: Array.from(activatedKeys),
      deactivatedKeys,
    }, "[Billing/ReconcileSubscription] Manual reconciliation completed");

    res.json({
      ok: true,
      orgId,
      stripeCustomerId,
      subscriptionsChecked: subs.data.filter((s: { status: string }) => s.status !== "canceled").length,
      activatedKeys: Array.from(activatedKeys),
      deactivatedKeys,
      subscriptionItems: diagItems,
      org_addons: addonRows,
    });
  } catch (err) {
    logger.error({ err, orgId }, "[Billing/ReconcileSubscription] Failed");
    res.status(500).json({ error: "Reconciliation failed", detail: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
