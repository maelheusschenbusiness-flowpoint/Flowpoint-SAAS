import { createHash } from "node:crypto";
import { requestExecutor } from "../lib/rls-misc-db.js";
import { applySignupBillingDetails, ensureCustomerTaxId, loadBillingDetailsForSignup, stripePreferredLocale, toStripeAddress, parseBillingDetails, saveBillingDetailsForSignup, saveBillingDetailsForOrg, syncBillingDetailsToStripeCustomer } from "../services/billing-details.js";
import { subPeriodEnd } from "./billing.js";
import { applySignupLanguage, defaultOrganizationName, normalizeSignupLanguage } from "../services/signup-language.js";
import { Router, type Request, type Response } from "express";
import { logger } from "../lib/logger.js";
import { FLAG_ADDONS, QTY_ADDONS, PLAN_INCLUDED_ADDONS, ADDON_DEFINITIONS, getAddonPriceId, getPlanPriceId, isPriceNotConfiguredError, type PriceNotConfiguredError } from "../lib/plans.js";
import { PLAN_CONFIG, ADDON_CATALOG } from "../services/billing-service.js";
import { publicCheckoutRateLimit } from "../middlewares/rateLimiter.js";
import { createIpRateLimit } from "../middlewares/rateLimiter.js";
import type Stripe from "stripe";
import { createStripeClient, getStripeCheckoutModeLog, getStripeKey, getPublishableKey } from "../services/stripe-factory.js";
import { createBillingQuote, quoteToStripeLineItems, type BillingQuote } from "../services/billing-quote.js";
import {
  ensureSignupSubscriptions,
  createSubscriptionForAttempt,
  buildLineItems,
  AI_CREDIT_PACKS,
  type AddonsMap,
} from "../services/signup-subscription.js";

import { isTrialEligibleForIdentity } from "../services/stripe-trial-history.js";

// Reexport : createSubscriptionForAttempt vivait ici (tests existants).
export { createSubscriptionForAttempt };
import { store } from "../services/store.js";
import { normalizeFpLid } from "../lib/fp-lid.js";
import { stableEventId } from "../lib/conversion-events.js";
import { queueConversionEvent } from "../lib/conversion-outbox.js";
import {
  ETAPES_PUBLIQUES, CATEGORIES_ECHEC,
  enregistrerEtape,
  lireAttributionFunnel,
  metadataAttributionFunnel,
  metadataDepuisAttribution,
  normaliserAttributionFunnel,
} from "../services/funnel-events.js";
import { lockSignupEmail, lockPendingSignup, resolveOwnerOrgId } from "../services/signup-activation-lock.js";

import { fetchBorne, DELAIS } from "../lib/fetch-borne.js";
const router = Router();
const publicFunnelEventRateLimit = createIpRateLimit("public_funnel_event", 60, 60_000);

/**
 * Les etapes navigateur qui deviennent un jalon Conversion B. `landing_vue` vient
 * du site vitrine ; les deux autres de la page d'inscription de l'application.
 */
const JALONS_NAVIGATEUR: Record<string, {
  stage: "visit" | "signup_page" | "signup_started";
  source: "marketing" | "saas";
  prefixe: string;
}> = {
  landing_vue:         { stage: "visit",          source: "marketing", prefixe: "marketing:visit" },
  signup_started:      { stage: "signup_page",    source: "saas",      prefixe: "saas:signup_page" },
  signup_form_engaged: { stage: "signup_started", source: "saas",      prefixe: "saas:signup_started" },
};

router.post("/public/funnel-event", publicFunnelEventRateLimit, async (req: Request, res: Response) => {
  const etape = typeof req.body?.etape === "string" ? req.body.etape.trim() : "";
  if (!ETAPES_PUBLIQUES.has(etape)) {
    res.status(400).json({ ok: false, error: "Unknown or server-only funnel event." });
    return;
  }
  const visiteurId = typeof req.body?.visiteurId === "string" ? req.body.visiteurId.trim() : "";
  if (!visiteurId) {
    res.status(400).json({ ok: false, error: "visiteurId is required." });
    return;
  }
  // Le consentement vit sur le domaine qui l'a recueilli. `app.flowpoint.pro`
  // le lit dans son cookie ; le site vitrine `flowpoint.pro` appelle en
  // cross-origin, sans cookie, et ne peut que le declarer. Un cookie present
  // l'emporte toujours, et seule la valeur `accepted` produit quelque chose.
  const cookieConsentement = req.cookies?.["fp_analytics_consent"];
  const attribution = normaliserAttributionFunnel(
    cookieConsentement ?? req.body?.consentement,
    visiteurId,
    req.body?.source,
    req.body,
  );
  if (!attribution) {
    res.status(204).end();
    return;
  }
  const maintenant = new Date();
  const day = maintenant.toISOString().slice(0, 10);
  const categorie = typeof req.body?.categorie === "string" ? req.body.categorie.trim() : "";
  if (etape === "signup_failed" && !CATEGORIES_ECHEC.has(categorie)) {
    res.status(400).json({ ok: false, error: "Unknown failure category." });
    return;
  }
  const insere = await enregistrerEtape({
    etape,
    visiteurId: attribution.visiteurId,
    source: attribution.source,
    campagne: attribution.campagne,
    plan: typeof req.body?.plan === "string" ? req.body.plan : null,
    cleIdempotence: etape === "signup_failed"
      ? `${etape}:${categorie}:${attribution.visiteurId}:${day}`
      : `${etape}:${attribution.visiteurId}:${day}`,
  });
  // Conversion B : le fp_lid opaque joint par le navigateur devient un jalon,
  // inscrit dans la file durable. Jamais pour un token mal forme, jamais pour
  // une autre etape, et sans bloquer la reponse.
  const fpLid = normalizeFpLid(req.body?.fp_lid);
  const jalon = JALONS_NAVIGATEUR[etape];
  if (insere && jalon && fpLid) {
    void queueConversionEvent({
      eventId: stableEventId(jalon.prefixe, `${fpLid}:${attribution.visiteurId}:${day}`),
      stage: jalon.stage,
      source: jalon.source,
      fpLid,
      occurredAt: maintenant.toISOString(),
    });
  }
  res.status(204).end();
});

/**
 * Stripe idempotency key for one checkout attempt.
 *
 * Without one, a double-clicked pay button or a retried request creates a second
 * PaymentIntent or Session: the prospect sees two pending charges and support has
 * to reconcile them.
 *
 * The key covers what the attempt *is* — who is buying, what is in the cart, for
 * how much — plus the window it happens in. The window is what keeps a technical
 * retry deduplicated without freezing a legitimate new attempt, and it is not
 * optional: a Checkout Session is single-use, so replaying one that has since
 * been completed or expired would hand the prospect a dead URL, and a second
 * genuine purchase of the same AI credit pack would silently replay the first
 * PaymentIntent and never charge. Both are legitimate attempts that a key
 * without time would have blocked for as long as Stripe retains it.
 *
 * So: same cart, same minute → one Stripe object. Same cart, later → a new
 * attempt, as the prospect intends. Different cart → a different key, always.
 */
const ATTEMPT_WINDOW_MS = 10 * 60_000;

export function checkoutIdempotencyKey(parts: {
  scope: string;
  actor: string;
  plan: string;
  addons: Record<string, unknown>;
  amountCents: number;
  now?: number;
}): string {
  const addonFingerprint = Object.keys(parts.addons)
    .sort()
    .map((key) => `${key}=${String((parts.addons as Record<string, unknown>)[key])}`)
    .join(",");
  const window = Math.floor((parts.now ?? Date.now()) / ATTEMPT_WINDOW_MS);
  const material = [
    parts.scope,
    parts.actor,
    parts.plan,
    addonFingerprint,
    String(parts.amountCents),
    String(window),
  ].join("|");
  return "fp_" + createHash("sha256").update(material).digest("hex").slice(0, 48);
}

/**
 * Turn a Stripe failure into something the page can act on — and nothing more.
 *
 * Every failure used to collapse into one 500: a prospect holding a declined card
 * was told to retry for ever, and we learnt nothing. The mapping gives the page a
 * code to branch on and the correct HTTP class.
 *
 * What reaches the browser is an allowlist, by construction. The message is one of
 * the literals below — never `err.message`, never a stack, never a Stripe payload,
 * never an identifier. The decline reason is read from a fixed set too: it comes
 * from the provider, and a value we have not vetted must not be reflected to a
 * client, so anything unrecognised degrades to plain `card_declined`. An unknown
 * error class gets the generic answer; its detail lives only in the server log.
 */
const CLIENT_SAFE_DECLINE_CODES = new Set([
  "insufficient_funds",
  "card_not_supported",
  "currency_not_supported",
  "expired_card",
  "incorrect_cvc",
  "incorrect_number",
  "invalid_account",
  "lost_card",
  "stolen_card",
  "do_not_honor",
  "generic_decline",
  "processing_error",
  "authentication_required",
  "transaction_not_allowed",
  "try_again_later",
  "withdrawal_count_limit_exceeded",
]);

export type StripeFailureView = {
  status: number;
  code: string;
  error: string;
  retryable: boolean;
};

const FAILURE_VIEWS: Record<string, StripeFailureView> = {
  StripeCardError: {
    status: 402,
    code: "card_declined",
    error: "Votre carte a été refusée. Vérifiez vos informations ou utilisez un autre moyen de paiement.",
    retryable: true,
  },
  StripeRateLimitError: {
    status: 503,
    code: "provider_rate_limited",
    error: "Service de paiement momentanément saturé. Réessayez dans quelques instants.",
    retryable: true,
  },
  StripeConnectionError: {
    status: 503,
    code: "provider_unavailable",
    error: "Service de paiement momentanément indisponible. Réessayez dans quelques instants.",
    retryable: true,
  },
  StripeAPIError: {
    status: 503,
    code: "provider_unavailable",
    error: "Service de paiement momentanément indisponible. Réessayez dans quelques instants.",
    retryable: true,
  },
  StripeIdempotencyError: {
    status: 409,
    code: "idempotency_conflict",
    error: "Cette tentative de paiement a changé en cours de route. Rechargez la page et recommencez.",
    retryable: false,
  },
  StripeInvalidRequestError: {
    status: 400,
    code: "invalid_request",
    error: "Cette demande de paiement est invalide. Rechargez la page et recommencez.",
    retryable: false,
  },
};

const GENERIC_FAILURE: StripeFailureView = {
  status: 500,
  code: "payment_setup_failed",
  error: "Erreur lors de la création du paiement.",
  retryable: true,
};

export function describeStripeFailure(err: unknown): StripeFailureView {
  const type = (err as { type?: string } | null)?.type ?? "";
  const view = FAILURE_VIEWS[type];
  if (!view) return { ...GENERIC_FAILURE };
  if (type !== "StripeCardError") return { ...view };

  const declineCode = (err as { decline_code?: unknown } | null)?.decline_code;
  const vetted = typeof declineCode === "string" && CLIENT_SAFE_DECLINE_CODES.has(declineCode)
    ? declineCode
    : "";
  return { ...view, code: vetted ? `card_declined:${vetted}` : view.code };
}

/**
 * The curated fields of a provider failure that may be written to our logs.
 *
 * The error object carries the request payload, and a card failure can carry the
 * payment method it was raised on. Logging the whole thing would put a customer
 * identifier and a card fingerprint into the log line for ever; these five
 * fields are enough to diagnose and carry no cardholder data.
 */
export function stripeFailureLogFields(err: unknown): Record<string, string> {
  const e = (err ?? {}) as Record<string, unknown>;
  const pick = (name: string): string => (typeof e[name] === "string" ? (e[name] as string) : "");
  return {
    stripeType: pick("type"),
    stripeCode: pick("code"),
    stripeDeclineCode: pick("decline_code"),
    stripeRequestId: pick("requestId"),
    stripeStatusCode: typeof e["statusCode"] === "number" ? String(e["statusCode"]) : "",
  };
}

/**
 * Public billing routes are mounted before the normal org-context middleware.
 * Resolve the caller here so an anonymous request cannot reach any quote or
 * Stripe operation. The Bearer token is authoritative for per-tab sessions;
 * the HttpOnly cookie remains the normal browser fallback.
 */
async function resolvePublicBillingOrgId(req: Request): Promise<string | undefined> {
  const current = (req as Request & { orgId?: string }).orgId;
  if (current && current !== "default") return current;

  const authHeader = req.headers["authorization"];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cookieToken = (req as any).cookies?.["fp_token"];
  const bearerToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const token = bearerToken || (typeof cookieToken === "string" ? cookieToken.trim() : "");
  if (!token) return undefined;

  try {
    const { getSession } = await import("../services/sessions.js");
    const session = await getSession(token);
    const orgId = session?.orgId && session.orgId !== "default" ? session.orgId : undefined;
    if (orgId) (req as Request & { orgId?: string }).orgId = orgId;
    return orgId;
  } catch (err) {
    logger.warn({ err }, "[PublicBilling] public session resolution failed");
    return undefined;
  }
}

async function isValidPreRegisterToken(token: string): Promise<boolean> {
  if (!token) return false;
  try {
    const { pool } = await import("@workspace/db");
    const result = await pool.query(
      `SELECT 1 FROM pending_signups
       WHERE token = $1 AND expires_at > NOW() AND consumed_at IS NULL
       LIMIT 1`,
      [token],
    );
    return result.rowCount === 1;
  } catch (err) {
    logger.warn({ err }, "[PublicBilling] pre-registration token validation failed");
    return false;
  }
}

// Delegue au selecteur unique (services/stripe-factory.ts). Ce helper local
// etait conscient du mode, contrairement aux trois autres routes — d'ou
// l'incoherence. Il ne verifiait pas non plus le prefixe de la cle rendue.
function getPublicStripeKey(stripeKey: string): string {
  return getPublishableKey(stripeKey);
}

/** Reponse d'un prix du mode (TEST/LIVE) non configure : 503 + code explicite, avant tout appel Stripe. */
function priceNotConfiguredBody(err: PriceNotConfiguredError) {
  return {
    error: "Le prix Stripe de ce mode n'est pas configure pour cette selection.",
    code: err.code,
    key: err.priceKey,
    mode: err.mode,
  };
}

// ── GET /api/billing/plans ────────────────────────────────────────────────────
// Public endpoint — returns the full plan catalog + add-on catalog.
// When an authenticated orgId is present on the request (set by auth middleware
// that runs before this route), we load the org-specific billing context from DB.
// Falls back to "standard" defaults for unauthenticated / public pricing page.
router.get("/billing/plans", async (req: Request, res: Response): Promise<void> => {
  const plans = Object.values(PLAN_CONFIG).map((p) => ({
    ...p,
    priceId: getPlanPriceId(p.id) ?? "",
  }));

  const orgId = (req as Request & { orgId?: string }).orgId;
  let current: string = "standard";
  let subscriptionStatus: string | null = null;
  let trialEndsAt: string | null = null;

  if (orgId && orgId !== "default") {
    try {
      const { loadBillingContext } = await import("../services/billing-context.js");
      const ctx = await loadBillingContext(orgId);
      current = (ctx.plan || "standard").toLowerCase();
      subscriptionStatus = ctx.subscriptionStatus ?? null;
      trialEndsAt = ctx.trialEndsAt ?? null;
    } catch (ctxErr) {
      logger.warn({ ctxErr, orgId }, "[PublicBilling] billing-context load failed — using defaults");
    }
  }

  res.json({
    plans,
    addons: ADDON_CATALOG,
    current,
    subscriptionStatus,
    trialEndsAt,
  });
});

/**
 * Server-authoritative quote. This validates all customer selections and
 * returns the exact price IDs and minor-unit totals later given to Stripe.
 */
router.post("/billing/quote", async (req: Request, res: Response): Promise<void> => {
  const plan = parsePlanOrEmptyPub(req.body?.plan, res);
  if (plan === null) return;
  const addons = parseAddonsPub(req.body?.addons, res);
  if (addons === null) return;
  /* A quote is only truthful for the path that will collect the money, so the
     caller declares it. Defaults to the Payment Element used by checkout. */
  const mechanism = req.body?.mechanism === "checkout_session" ? "checkout_session" as const : "payment_intent" as const;
  try {
    const trialEligible = await resolveTrialEligibility(req);
    const inclusionPlan = plan ? undefined : await resolveSubscriberPlan(req);
    const quote = createBillingQuote({ plan, addons, trialEligible, mechanism, inclusionPlan });
    if (!quote.lines.length) {
      res.status(400).json({ error: "Sélectionnez un plan ou un add-on facturable." });
      return;
    }
    res.json({ quote });
  } catch (error) {
    if (isPriceNotConfiguredError(error)) { res.status(503).json(priceNotConfiguredBody(error)); return; }
    const code = error instanceof Error ? error.message : "INVALID_SELECTION";
    res.status(400).json({ error: "Sélection non facturable.", code });
  }
});


// ── Input validation helpers (mirrors billing.ts) ─────────────────────────────
const ALLOWED_PLANS_PUB    = new Set<string>(["standard", "pro", "ultra"]);
const KNOWN_ADDON_KEYS_PUB = new Set<string>([...FLAG_ADDONS, ...QTY_ADDONS]);
const MAX_ADDON_QTY_PUB    = 500;

function parsePlanPub(raw: unknown, res: Response): string | null {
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
  if (!ALLOWED_PLANS_PUB.has(p)) {
    res.status(400).json({ error: `Plan inconnu : "${raw}". Plans autorisés : standard, pro, ultra` });
    return null;
  }
  return p;
}

function parseAddonsPub(raw: unknown, res: Response): AddonsMap | null {
  if (raw === undefined || raw === null) return {};
  if (Array.isArray(raw) || typeof raw !== "object") {
    res.status(400).json({ error: 'addons doit être un objet (ex: { "whiteLabel": true })' });
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const result: AddonsMap = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!KNOWN_ADDON_KEYS_PUB.has(key)) {
      res.status(400).json({ error: `Add-on inconnu : "${key}"` });
      return null;
    }
    if (typeof val === "boolean") {
      // Flag add-ons: boolean true/false is fine; clamp to canonical 1
      result[key] = val;
      continue;
    }
    if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val)) {
      const typ = Array.isArray(val) ? "array" : typeof val;
      res.status(400).json({ error: `Quantité invalide pour "${key}" : entier attendu (reçu : ${typ})` });
      return null;
    }
    if (val <= 0) { res.status(400).json({ error: `Quantité invalide pour "${key}" : doit être > 0` }); return null; }
    if (val > MAX_ADDON_QTY_PUB) { res.status(400).json({ error: `Quantité invalide pour "${key}" : maximum ${MAX_ADDON_QTY_PUB}` }); return null; }
    // A2 — quantity:false add-ons (flag add-ons submitted as numbers) must be capped at 1.
    // whiteLabel x500 → 1; negative/float/string already rejected above.
    if (ADDON_DEFINITIONS[key]?.quantity === false) {
      result[key] = 1;
      continue;
    }
    result[key] = val;
  }
  return result;
}

/** Like parsePlanPub but allows "" for addon/AI-credits-only flows. null/array/number still fail. */
function parsePlanOrEmptyPub(raw: unknown, res: Response): string | null {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") {
    const typ = Array.isArray(raw) ? "array" : typeof raw;
    res.status(400).json({ error: `plan doit être une chaîne de caractères (reçu : ${typ})` });
    return null;
  }
  const p = raw.trim().toLowerCase();
  if (p !== "" && !ALLOWED_PLANS_PUB.has(p)) {
    res.status(400).json({ error: `Plan inconnu : "${raw}". Plans autorisés : standard, pro, ultra` });
    return null;
  }
  return p;
}

/**
 * Server-authoritative trial eligibility.
 *
 * An authenticated org is checked against its billing context; a brand-new
 * signup has no subscription history and is therefore eligible. The lookup
 * fails closed (no trial) so the "due today" amount can never understate what
 * Stripe is about to take.
 */
async function resolveTrialEligibility(req: Request): Promise<boolean> {
  const preRegisterToken =
    typeof req.body?.preRegisterToken === "string" ? req.body.preRegisterToken.trim() : "";
  const customerIds = new Set<string>();
  let email = "";

  try {
    const { pool } = await import("@workspace/db");
    let signupIdentityResolved = false;

    // A valid signup token outranks a stale browser session. The token's email
    // is checked against all existing account and Stripe history before a trial
    // can be quoted or added to a hosted Checkout Session.
    if (preRegisterToken) {
      const signup = await pool.query<{ email: string; stripe_customer_id: string | null }>(
        `SELECT email, stripe_customer_id
         FROM pending_signups
         WHERE token = $1 AND expires_at > NOW() AND consumed_at IS NULL
         LIMIT 1`,
        [preRegisterToken],
      );
      const row = signup.rows[0];
      if (row?.email) {
        signupIdentityResolved = true;
        email = row.email;
        if (row.stripe_customer_id) customerIds.add(row.stripe_customer_id);
      }
    }

    // Invalid/expired signup tokens follow the existing identity rule: use a
    // valid session if present. Resolve the session explicitly because this
    // router runs before the normal org-context middleware.
    if (!signupIdentityResolved) {
      const authOrgId = await resolvePublicBillingOrgId(req);
      if (!authOrgId || authOrgId === "default") return false;
      const { loadBillingContext } = await import("../services/billing-context.js");
      const ctx = await loadBillingContext(authOrgId);
      if (!ctx.canStartTrial || !ctx.email) return false;
      email = ctx.email;
      if (ctx.stripeCustomerId) customerIds.add(ctx.stripeCustomerId);
    }

    return await isTrialEligibleForIdentity(pool, { email, customerIds: [...customerIds] });
  } catch (err) {
    logger.warn({ reason: "trial_history_unavailable" },
      "[PublicBilling] trial eligibility could not verify account history — no trial");
    return false;
  }
}

/**
 * Add-on-only carts (empty plan) from an authenticated subscriber: resolve the
 * plan they already pay for so the quote honours plan-bundled inclusions.
 * Server-side only — the browser never declares its own plan. Returns
 * undefined for anonymous requests or lookup failures (quote then treats
 * every add-on as payable, which can only over-charge an anonymous cart that
 * should not exist in the first place — never under-charge).
 */
async function resolveSubscriberPlan(req: Request): Promise<string | undefined> {
  const authOrgId = (req as Request & { orgId?: string }).orgId;
  if (!authOrgId || authOrgId === "default") return undefined;
  try {
    const { loadBillingContext } = await import("../services/billing-context.js");
    const ctx = await loadBillingContext(authOrgId);
    const p = (ctx.plan || "").toLowerCase();
    return ALLOWED_PLANS_PUB.has(p) ? p : undefined;
  } catch (err) {
    logger.warn({ err, orgId: authOrgId }, "[PublicBilling] subscriber plan lookup failed — quoting without inclusions");
    return undefined;
  }
}



router.post("/public/checkout-session", publicCheckoutRateLimit, async (req: Request, res: Response) => {
  // Validate types before any business logic — prevents .toLowerCase() crashes on null/array/number
  const plan = parsePlanOrEmptyPub(req.body?.plan, res);
  if (plan === null) return;
  const addons = parseAddonsPub(req.body?.addons, res);
  if (addons === null) return;
  const preRegisterToken = typeof req.body?.preRegisterToken === "string" ? req.body.preRegisterToken.trim() : "";
  const authOrgId = await resolvePublicBillingOrgId(req);
  if (!authOrgId && !preRegisterToken) {
    res.status(401).json({ error: "Authentification requise avant de continuer.", code: "UNAUTHENTICATED" });
    return;
  }
  if (!authOrgId && !(await isValidPreRegisterToken(preRegisterToken))) {
    res.status(401).json({ error: "Session d'inscription invalide ou expirée.", code: "INVALID_PRE_REGISTER_TOKEN" });
    return;
  }
  let quote: BillingQuote;
  try {
    const trialEligible = await resolveTrialEligibility(req);
    const inclusionPlan = plan ? undefined : await resolveSubscriberPlan(req);
    quote = createBillingQuote({ plan, addons, trialEligible, mechanism: "checkout_session", inclusionPlan });
  } catch (error) {
    if (isPriceNotConfiguredError(error)) { res.status(503).json(priceNotConfiguredBody(error)); return; }
    const code = error instanceof Error ? error.message : "INVALID_SELECTION";
    res.status(400).json({ error: "Sélection non facturable.", code });
    return;
  }
  const source           = typeof req.body?.source === "string" ? req.body.source : "checkout_html";
  const embedded         = req.body?.embedded === true;
  // preRegisterToken: optional — two documented modes:
  //   A (token present)  → New signup: creates Stripe Customer from pending_signups record.
  //   B (token absent)   → Authenticated or anonymous session: no customer pre-linked.
  const stripeKey = getStripeKey();
  const publicUrl = process.env["PUBLIC_URL"] || "https://app.flowpoint.pro";
  const publishableKey = getPublicStripeKey(stripeKey);

  /* No key in dev → mock */
  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      res.status(503).json({ error: "Payment service not configured." });
      return;
    }
    res.json({ url: `https://checkout.stripe.com/c/pay/test_mock_${plan}_${Date.now()}`, mock: true, quote });
    return;
  }

  /* Require plan unless it's a pure addon/credits purchase */
  const planKey     = plan.toLowerCase();
  const hasPlan     = !!getPlanPriceId(planKey, stripeKey);
  const addonKeys   = Object.keys(addons).filter(k => addons[k]);
  const hasOnlyAICr = addonKeys.length > 0 && addonKeys.every(k => AI_CREDIT_PACKS.has(k));

  if (!hasPlan && !hasOnlyAICr && addonKeys.length === 0) {
    res.status(400).json({ error: "Sélectionnez un plan avant de continuer." });
    return;
  }

  /* Diagnostic log */
  const keyMode = stripeKey.startsWith("sk_live_") ? "live" : stripeKey.startsWith("sk_test_") ? "test" : "unknown";
  logger.info({ plan, addonCount: addonKeys.length, source, keyMode, hasPreRegisterToken: !!preRegisterToken },
    "[PublicBilling] checkout-session requested");

  try {
    const stripe = await createStripeClient(stripeKey);

    /* ── New signup flow: load pending_signups + create/find Stripe Customer ── */
    let stripeCustomerId: string | undefined;
    let signupOrgId: string | undefined; // = email, used as orgId in FlowPoint
    // Hoisted so seller-attribution block below can reference it outside the token guard.
    let signupRow: {
      email: string; first_name: string; last_name: string; company_name: string;
      country: string | null; address: string | null; city: string | null;
      postal_code: string | null; phone: string | null; vat: string | null;
      stripe_customer_id: string | null;
    } | null = null;

    if (preRegisterToken) {
      const { pool: pgPool } = await import("@workspace/db");
      // Aucune connexion n'est conservee pendant les appels Stripe : cette section ne
      // cree plus de Customer (voir ONE_CUSTOMER_INVARIANT plus bas) et n'ecrit rien
      // sur pending_signups. L'ancien BEGIN + SELECT ... FOR UPDATE retenait une
      // connexion (plus une 2e pour la lecture « sibling ») pendant les retrieve
      // Stripe, sans rien proteger : lecture breve, puis reseau sans connexion.
      {
        const dbClient = await pgPool.connect();
        try {
          const r = await dbClient.query(
            `SELECT email, first_name, last_name, company_name, country, address, city, postal_code, phone, vat, stripe_customer_id
             FROM pending_signups WHERE token = $1 AND expires_at > NOW() AND consumed_at IS NULL LIMIT 1`,
            [preRegisterToken]
          );
          if (r.rows.length > 0) signupRow = r.rows[0];
        } finally {
          dbClient.release();
        }
        if (!signupRow) {
          res.status(400).json({ error: "Session d'inscription expirée ou invalide. Veuillez recommencer." });
          return;
        }
      }

      signupOrgId = signupRow.email; // orgId = email in FlowPoint

      // ── ONE_CUSTOMER_INVARIANT (checkout-session, new signup) ──────────────
      // A Stripe Customer MUST NOT be created by simply opening a Checkout page.
      // Customer creation is deferred to Stripe during successful payment.
      // After checkout.session.completed the webhook anchors session.customer as
      // the canonical Customer and persists stripe_customer_id for the first time.
      //
      // We ONLY reuse a Customer that was previously anchored by a SUCCESSFUL
      // payment (payment-intent.succeeded or checkout.session.completed).
      // That Customer lives in pending_signups.stripe_customer_id.
      //
      // We do NOT call customers.create() here for new signups without an
      // existing canonical Customer, and we do NOT perform a customers.list()
      // email search (would pick up Customers from abandoned sessions).

      // ── Reuse: canonical Customer from a previous SUCCESSFUL checkout ──────
      if (signupRow.stripe_customer_id) {
        try {
          const existing = await stripe.customers.retrieve(signupRow.stripe_customer_id);
          if (!(existing as { deleted?: boolean }).deleted) {
            stripeCustomerId = signupRow.stripe_customer_id;
            logger.info(
              { customerId: stripeCustomerId, email: signupRow.email },
              "[PublicBilling] checkout-session: reusing canonical Stripe Customer from pending_signups (previous successful payment)"
            );
          }
        } catch { /* deleted or unreachable — fall through: no canonical customer */ }
      }

      // ── Reuse: canonical Customer from a sibling token (same email, already paid) ──
      // Only looks at consumed tokens — a consumed pending_signup means the payment
      // succeeded and the Customer was anchored by the webhook.
      if (!stripeCustomerId) {
        const { pool: _csCrossPool } = await import("@workspace/db");
        const _csCrossC = await _csCrossPool.connect();
        let _csCrossId: string | null = null;
        try {
          const _csCrossR = await _csCrossC.query<{ stripe_customer_id: string }>(
            `SELECT stripe_customer_id FROM pending_signups
             WHERE lower(email) = lower($1)
               AND stripe_customer_id IS NOT NULL
               AND consumed_at IS NOT NULL
               AND token != $2
             ORDER BY consumed_at DESC LIMIT 1`,
            [signupRow.email, preRegisterToken]
          );
          _csCrossId = _csCrossR.rows[0]?.stripe_customer_id ?? null;
        } finally { _csCrossC.release(); }
        // Connexion rendue AVANT l'appel Stripe.
        if (_csCrossId) {
          try {
            const _csCrossEc = await stripe.customers.retrieve(_csCrossId);
            if (!(_csCrossEc as { deleted?: boolean }).deleted) {
              stripeCustomerId = _csCrossId;
              logger.info(
                { customerId: stripeCustomerId, email: signupRow.email },
                "[PublicBilling] checkout-session: reusing canonical Customer from consumed sibling token"
              );
            }
          } catch { /* deleted — no canonical customer */ }
        }
      }

      // No canonical Customer found: Stripe will create it on successful payment
      // (checkout.session.completed persists session.customer — never before).
      if (!stripeCustomerId) {
        logger.info(
          { email: signupRow.email, preRegisterToken },
          "[PublicBilling] checkout-session: no canonical Customer — Stripe will create one on successful payment"
        );
      }
    }

    // For authenticated users (cookie/Bearer session, no preRegisterToken):
    // The /public/ router has no requireAuth middleware, so req.orgId is never set here.
    // We resolve the session manually from the Bearer token or fp_token cookie.
    //
    // ── ARCHITECTURAL INVARIANT ──────────────────────────────────────────────────
    // Before stripe.checkout.sessions.create() is called for any authenticated user:
    //   org UUID ↔ canonical Stripe customer cus_...
    // must already be resolved, created if absent, and persisted in DB.
    // The webhook must never be the first writer of this binding.
    //
    // Implementation: ensureStripeCustomer (v4, two-layer deduplication):
    //   Layer 1 — _inflight Map: concurrent requests in the same process share one Promise
    //   Layer 2 — pg_advisory_xact_lock: cross-process/cross-instance DB-level serialisation
    //   Steps: DB read → Stripe retrieve → metadata search (orphan recovery) → create →
    //          persist with strict confirmation (throws on failure) → organisations mirror
    //
    // If ensureStripeCustomer throws (Stripe or DB unreachable): abort with 503.
    // Do NOT create a Checkout Session without a confirmed org↔customer binding —
    // this would produce an orphan Stripe customer with no DB link.
    if (!preRegisterToken) {
      try {
        const _authHeader  = req.headers["authorization"];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const _cookieToken = (req as any).cookies?.["fp_token"];
        let _sessionToken: string | undefined;
        if (typeof _authHeader === "string" && _authHeader.startsWith("Bearer ")) {
          _sessionToken = _authHeader.slice(7).trim();
        } else if (typeof _cookieToken === "string" && _cookieToken.trim()) {
          _sessionToken = _cookieToken.trim();
        }
        if (_sessionToken) {
          const { getSession } = await import("../services/sessions.js");
          const _sess = await getSession(_sessionToken);
          if (_sess?.orgId && _sess.orgId !== "default") {
            signupOrgId = _sess.orgId; // included in session metadata.orgId below
            try {
              // Load billing context for the hint (avoids a duplicate DB read inside ESC).
              const { loadBillingContext: _csLbc } = await import("../services/billing-context.js");
              const _authCtx = await _csLbc(_sess.orgId);

              // ── Pre-register bridge (email → UUID transition) ─────────────────────
              // When a new org is activated from a pre-register flow, the pre-register
              // Customer (keyed by email) may not yet be persisted to the org's DB row.
              // If we call ensureStripeCustomer without this bridge, it finds no customer
              // and creates a second one — violating the ONE_CUSTOMER_INVARIANT.
              // Fix: before ESC, look up pending_signups for this email and reuse any
              // Customer already anchored to that signup, normalising its metadata to UUID.
              if (!_authCtx.stripeCustomerId && _authCtx.email) {
                try {
                  const { pool: _csBridgePool } = await import("@workspace/db");
                  const _csBridgeC = await _csBridgePool.connect();
                  let _csBridgeCid: string | null = null;
                  try {
                    // P0-A ONE_CUSTOMER_INVARIANT: recover a Customer created during an
                    // abandoned pre-register checkout.  Filters relaxed intentionally:
                    //   • consumed_at IS NULL removed — a consumed signup may still carry a
                    //     valid Customer that was never mirrored to organizations.
                    //   • expires_at > NOW() removed — the Customer is Stripe-side permanent
                    //     even when the pending_signup row has expired.
                    //   • 90-day window keeps the lookup deterministic and bounded.
                    // Safety: we validate in Stripe (below) and check cross-org anchor before use.
                    const _csBridgeRows = await _csBridgeC.query<{ stripe_customer_id: string }>(
                      `SELECT stripe_customer_id FROM pending_signups
                       WHERE lower(email) = lower($1)
                         AND stripe_customer_id IS NOT NULL
                         AND created_at > NOW() - INTERVAL '90 days'
                       ORDER BY created_at DESC LIMIT 5`,
                      [_authCtx.email]
                    );
                    // Pick the first candidate not already anchored to a different org
                    for (const _psRow of _csBridgeRows.rows) {
                      const _psCid = _psRow.stripe_customer_id;
                      // Verify not claimed by a different UUID org
                      const { pool: _csAnchorPool } = await import("@workspace/db");
                      const _csAnchorC = await _csAnchorPool.connect();
                      let _isConflict = false;
                      try {
                        const _csConflict = await _csAnchorC.query(
                          `SELECT 1 FROM organizations
                           WHERE stripe_customer_id = $1 AND id != $2::uuid LIMIT 1`,
                          [_psCid, _sess.orgId]
                        );
                        _isConflict = _csConflict.rows.length > 0;
                      } finally { _csAnchorC.release(); }
                      if (_isConflict) {
                        logger.warn({ customerId: _psCid, orgId: _sess.orgId },
                          "[PublicBilling] checkout-session: pending_signup Customer anchored to another org — skipping");
                        continue;
                      }
                      _csBridgeCid = _psCid;
                      break;
                    }
                  } finally { _csBridgeC.release(); }

                  if (_csBridgeCid) {
                    const _csBridgeEc = await stripe.customers.retrieve(_csBridgeCid);
                    if (!(_csBridgeEc as { deleted?: boolean }).deleted) {
                      // Normalise metadata from email-keyed orgId to UUID orgId
                      await stripe.customers.update(_csBridgeCid, {
                        metadata: {
                          flowpointOrgId: _sess.orgId,
                          orgId:          _sess.orgId,
                          org_id:         _sess.orgId,
                        },
                      }).catch(() => {});
                      stripeCustomerId = _csBridgeCid;
                      // Persist immediately so ESC and future calls find it in DB
                      const { persistOrgData: _csBridgePod } = await import("../services/org-data.js");
                      await _csBridgePod(_sess.orgId, { stripeCustomerId: _csBridgeCid });
                      logger.info(
                        { customerId: _csBridgeCid, orgId: _sess.orgId, email: _authCtx.email },
                        "[PublicBilling] checkout-session: pre-register Customer reused for UUID org — metadata normalised to UUID (email→UUID bridge)"
                      );
                    }
                  }
                } catch (_csBridgeErr) {
                  logger.warn({ _csBridgeErr, orgId: _sess.orgId },
                    "[PublicBilling] checkout-session: pre-register bridge lookup failed (non-fatal — falling through to ensureStripeCustomer)");
                }
              }

              // ensureStripeCustomer guarantees exactly one canonical customer per org.
              // Only called when the bridge above did not resolve a pre-register customer.
              if (!stripeCustomerId) {
                const { ensureStripeCustomer: _escFn } = await import("../services/ensure-stripe-customer.js");
                const _escHint = {
                  stripeCustomerId: _authCtx.stripeCustomerId,
                  email:            _authCtx.email,
                  firstName:        _authCtx.firstName,
                  orgName:          _authCtx.orgName,
                };
                const _resolvedCustomerId = await _escFn(_sess.orgId, _escHint, stripeKey);
                stripeCustomerId = _resolvedCustomerId;

                // ESC writes to org_settings (primary) + fire-and-forget organisations mirror.
                // We await persistOrgData explicitly so organisations.stripe_customer_id is
                // committed before sessions.create — makes loadBillingContext deterministic
                // on the next request, regardless of the fire-and-forget timing in ESC.
                if (!_authCtx.stripeCustomerId || _authCtx.stripeCustomerId !== _resolvedCustomerId) {
                  const { persistOrgData: _escPod } = await import("../services/org-data.js");
                  await _escPod(_sess.orgId, { stripeCustomerId: _resolvedCustomerId });
                }
              }

              logger.info(
                { customerId: stripeCustomerId, orgId: _sess.orgId, wasNew: !_authCtx.stripeCustomerId },
                "[PublicBilling] checkout-session: Stripe Customer guaranteed and persisted before checkout"
              );
            } catch (_escErr) {
              // Hard failure: do NOT proceed to sessions.create without a confirmed binding.
              logger.error({ _escErr, orgId: _sess.orgId },
                "[PublicBilling] checkout-session: ensureStripeCustomer failed — aborting to prevent orphan customer");
              res.status(503).json({
                error: "Impossible d'initialiser votre compte de paiement. Réessayez dans quelques instants.",
                code: "STRIPE_CUSTOMER_INIT_FAILED",
              });
              return;
            }
          }
        }
      } catch (_optAuthErr) {
        logger.warn({ _optAuthErr },
          "[PublicBilling] checkout-session: session resolution failed (non-fatal for anonymous flow)");
      }
    }

    const { subscriptionItems, oneTimeItems, checkoutType } = buildLineItems(planKey, addons);

    const selectedAddonNames = addonKeys.join(",");
    const included        = PLAN_INCLUDED_ADDONS[planKey] ?? new Set();
    const immediateAddons = addonKeys.filter(k => !AI_CREDIT_PACKS.has(k) && !included.has(k));
    const includedAddons  = addonKeys.filter(k => included.has(k));
    const aiCredits       = addonKeys.filter(k => AI_CREDIT_PACKS.has(k));

    const finalCheckoutType = (checkoutType === "subscription" && immediateAddons.length > 0)
      ? "subscription_with_immediate_addons"
      : checkoutType;

    const metadata: Record<string, string> = {
      flowpoint_checkout_type: finalCheckoutType,
      selected_plan:           planKey || "",
      selected_addons:         selectedAddonNames,
      immediate_addons:        immediateAddons.join(","),
      included_addons:         includedAddons.join(","),
      ai_credits:              aiCredits.join(","),
      trial_plan:              hasPlan ? "true" : "false",
      addons_billed_now:       immediateAddons.length > 0 ? "true" : "false",
      source,
      flowpoint_cart:          "true",
      // New signup fields — enable webhook + checkout-complete to create the account
      ...(signupOrgId       ? { orgId: signupOrgId }                     : {}),
      ...(preRegisterToken  ? { pre_register_token: preRegisterToken }    : {}),
      ...metadataAttributionFunnel(
        req.cookies?.["fp_analytics_consent"],
        req.body?.visiteurId,
        req.body?.source,
        req.body,
      ),
    };

    // Seller attribution (beta): read seller_id from pending_signup — never from frontend.
    // Additive only — does NOT modify pricing, trial, customer, or line_items.
    let _csSellerCode: string | null = null;
    if (signupRow) {
      try {
        const { resolveSellerIdFromToken: _rsit } = await import("../services/seller-attribution.js");
        const _sid = await _rsit(preRegisterToken!);
        if (_sid) {
          const { pool: _csSelPool } = await import("@workspace/db");
          const _sr = await _csSelPool.query<{ seller_code: string }>(
            `SELECT seller_code FROM sellers WHERE id = $1 AND status = 'active' LIMIT 1`, [_sid]
          );
          _csSellerCode = _sr.rows[0]?.seller_code ?? null;
          if (_csSellerCode) {
            metadata["seller_id"]           = _csSellerCode;
            metadata["seller_attribution"]  = "ref_link";
          }
        }
      } catch (_sce) {
        logger.warn({ _sce }, "[PublicBilling] checkout-session seller lookup failed (non-fatal)");
      }
    }

    /* ── Helper: build embedded vs redirect params, optionally pre-attach customer ── */
    const returnKind = finalCheckoutType === "ai_credits_only"
      ? "ai_credits"
      : finalCheckoutType === "addon_only"
        ? "addon"
        : "";
    const returnKindQuery = returnKind ? `&kind=${returnKind}` : "";
    const returnUrl  = `${publicUrl}/checkout-return.html?session_id={CHECKOUT_SESSION_ID}${returnKindQuery}`;
    const successUrl = returnUrl;
    const cancelUrl  = returnKind
      ? `${publicUrl}/checkout-return.html?cancelled=1&kind=${returnKind}`
      : `${publicUrl}/cancel.html`;

    const customerParam = stripeCustomerId ? {
      customer: stripeCustomerId,
      // Automatically save any billing address / name the user provides during checkout
      // back to the Stripe Customer object (only active when a customer is pre-attached)
      customer_update: { address: "auto" as const, name: "auto" as const },
    } : signupRow?.email ? {
      // New signup without canonical Customer: pass the email so Stripe pre-fills
      // the Checkout form and can find or create exactly one Customer on payment.
      // We do NOT pass `customer` — Stripe creates the Customer only if payment succeeds.
      customer_email: signupRow.email,
    } : {};

    function urlOrEmbedded(params: Record<string, unknown>) {
      if (embedded) {
        return { ...params, ...customerParam, ui_mode: "embedded_page", return_url: returnUrl };
      }
      return { ...params, ...customerParam, success_url: successUrl, cancel_url: cancelUrl };
    }

    function respond(session: { id: string; url: string | null; client_secret: string | null }) {
      logger.info({ checkoutType, sessionId: session.id, embedded }, "[PublicBilling] Session created");
      const attribution = lireAttributionFunnel(metadata);
      if (attribution) {
        void enregistrerEtape({
          etape: "checkout_started",
          visiteurId: attribution.visiteurId,
          source: attribution.source,
          campagne: attribution.campagne,
          plan: metadata["selected_plan"],
          orgId: signupOrgId ?? authOrgId,
          cleIdempotence: `checkout_started:${session.id}`,
        });
      }
      if (embedded) {
        res.json({ clientSecret: session.client_secret, publishableKey, quote, sessionId: session.id });
      } else {
        res.json({ url: session.url, quote, sessionId: session.id });
      }
    }

    /* ── Case 1: subscription (plan ± recurring add-ons, optional AI credit packs) ── */
    if (checkoutType === "subscription") {
      if (subscriptionItems.length === 0) {
        res.status(400).json({ error: "Plan invalide ou introuvable." });
        return;
      }

      // Stripe checkout sessions support mixed line_items in mode:"subscription":
      // recurring prices → subscription items, one-time prices → first invoice only.
      // Do NOT use add_invoice_items (rejected by 2026-04-22.dahlia) nor
      // invoiceItems.create() (pending items persist if checkout is abandoned).
      // Built from the quote, so Stripe is never asked to charge something the
      // customer was not shown (and never for a bundled add-on).
      const allLineItems = quoteToStripeLineItems(quote);

      const sessionParams = urlOrEmbedded({
        mode: "subscription",
        currency: "eur",
        line_items: allLineItems,
        subscription_data: {
          /* Only grant the trial the server actually quoted. Hardcoding 14 here
             gave an ineligible customer a free period the quote had already
             charged them for — Stripe's invoice and our displayed total then
             disagreed on day zero. */
          ...(quote.trialEligible ? { trial_period_days: quote.trialDays } : {}),
          metadata,
        },
        metadata,
      }) as Parameters<typeof stripe.checkout.sessions.create>[0];

      logger.info(getStripeCheckoutModeLog(stripeKey), "[BillingCertification] Checkout Session mode");
      const session = await stripe.checkout.sessions.create(sessionParams, {
        idempotencyKey: checkoutIdempotencyKey({
          scope: "checkout_session",
          actor: preRegisterToken || authOrgId || "anonymous",
          plan,
          addons: addons as Record<string, unknown>,
          amountCents: quote.amountDueTodayMinor,
        }),
      });
      respond(session as { id: string; url: string | null; client_secret: string | null });
      return;
    }

    /* ── Case 2: AI credits only → one-time payment ── */
    if (checkoutType === "ai_credits_only") {
      if (oneTimeItems.length === 0) {
        res.status(400).json({ error: "Aucun pack IA sélectionné." });
        return;
      }
      const sessionParams = urlOrEmbedded({
        mode: "payment",
        line_items: quoteToStripeLineItems(quote),
        metadata,
      }) as Parameters<typeof stripe.checkout.sessions.create>[0];

      logger.info(getStripeCheckoutModeLog(stripeKey), "[BillingCertification] Checkout Session mode");
      const session = await stripe.checkout.sessions.create(sessionParams, {
        idempotencyKey: checkoutIdempotencyKey({
          scope: "checkout_session",
          actor: preRegisterToken || authOrgId || "anonymous",
          plan,
          addons: addons as Record<string, unknown>,
          amountCents: quote.amountDueTodayMinor,
        }),
      });
      respond(session as { id: string; url: string | null; client_secret: string | null });
      return;
    }

    /* ── Case 3: addon_only (client with active plan) ── */
    if (checkoutType === "addon_only") {
      const allItems = quoteToStripeLineItems(quote);
      if (allItems.length === 0) {
        res.status(400).json({ error: "Aucun add-on valide sélectionné." });
        return;
      }
      const sessionParams = urlOrEmbedded({
        mode: "subscription",
        line_items: allItems,
        metadata,
      }) as Parameters<typeof stripe.checkout.sessions.create>[0];

      logger.info(getStripeCheckoutModeLog(stripeKey), "[BillingCertification] Checkout Session mode");
      const session = await stripe.checkout.sessions.create(sessionParams, {
        idempotencyKey: checkoutIdempotencyKey({
          scope: "checkout_session",
          actor: preRegisterToken || authOrgId || "anonymous",
          plan,
          addons: addons as Record<string, unknown>,
          amountCents: quote.amountDueTodayMinor,
        }),
      });
      respond(session as { id: string; url: string | null; client_secret: string | null });
      return;
    }

    res.status(400).json({ error: "Sélection invalide." });
  } catch (err) {
    logger.error({ err }, "[PublicBilling] Failed to create checkout session");
    res.status(500).json({ error: "Erreur lors de la création de la session. Réessayez." });
  }
});

/* ── POST /public/billing-details ───────────────────────────────────────────
   Informations de facturation saisies a l'ETAPE DE PAIEMENT (Address Element de Stripe + numero de TVA), envoyees avant
   la confirmation du paiement : jamais dans le formulaire d'inscription a quatre champs.
   Body : { preRegisterToken? , billingAddress: { line1, line2?, city, state?, postal_code, country }, companyName?, taxId? }
   - validation stricte cote serveur (400 INVALID_BILLING_DETAILS + liste des champs, sans echo des valeurs) ;
   - nouveau compte (jeton de pre-inscription valide) : persiste sur pending_signups ; le Customer Stripe (cree apres
     confirmation du paiement) en recevra adresse, nom de facturation et Tax ID ; Customer deja ancre : mis a jour ;
   - compte existant (session) : persiste sur organizations et met a jour le Customer Stripe.
   Jamais bloquant pour l'essai : le paiement reste possible sans ces informations.
   ───────────────────────────────────────────────────────────────────────── */
router.post("/public/billing-details", publicCheckoutRateLimit, async (req: Request, res: Response) => {
  const parsed = parseBillingDetails(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: "Invalid billing details.", code: "INVALID_BILLING_DETAILS", fields: parsed.fields });
    return;
  }
  const details = parsed.value;
  if (!details) { res.json({ ok: true, saved: false }); return; }
  const token = typeof req.body?.preRegisterToken === "string" ? req.body.preRegisterToken.trim() : "";
  try {
    let customerId: string | null = null;
    if (token && await isValidPreRegisterToken(token)) {
      const r = await saveBillingDetailsForSignup(token, details);
      if (!r.saved) { res.status(410).json({ error: "This signup has expired. Please fill in the form again." }); return; }
      customerId = r.stripeCustomerId;
    } else {
      const orgId = await resolvePublicBillingOrgId(req);
      if (!orgId || orgId === "default") { res.status(401).json({ error: "Authentication required.", code: "UNAUTHENTICATED" }); return; }
      await saveBillingDetailsForOrg(orgId, details);
      const { loadBillingContext } = await import("../services/billing-context.js");
      customerId = (await loadBillingContext(orgId, requestExecutor(req as Request & { orgId?: string }))).stripeCustomerId ?? null;
    }
    let taxId: string = details.taxId ? "pending" : "none";
    const stripeKey = getStripeKey();
    if (customerId && stripeKey) {
      try {
        const stripe = await createStripeClient(stripeKey);
        taxId = (await syncBillingDetailsToStripeCustomer(stripe, customerId, details)).taxIdStatus;
      } catch (syncErr) { logger.warn({ syncErr }, "[PublicBilling] billing-details: Stripe Customer sync failed (non-fatal)"); }
    }
    res.json({ ok: true, saved: true, taxId });
  } catch (err) {
    logger.error({ err }, "[PublicBilling] billing-details failed");
    res.status(503).json({ error: "Billing details are temporarily unavailable. Please try again." });
  }
});

/* ─── POST /api/public/payment-intent ────────────────────────────────────
   Creates a PaymentIntent (immediate add-on charge) or a SetupIntent
   (plan-only trial — no charge today, card saved for subscription).
 ───────────────────────────────────────────────────────────────────────── */
router.post("/public/payment-intent", publicCheckoutRateLimit, async (req: Request, res: Response) => {
  const plan = parsePlanOrEmptyPub(req.body?.plan, res);
  if (plan === null) return;
  const addons = parseAddonsPub(req.body?.addons, res);
  if (addons === null) return;
  const preRegisterToken   = typeof req.body?.preRegisterToken === "string" ? req.body.preRegisterToken.trim() : "";
  // A valid pre-registration token is the explicit identity for a new seller
  // signup. This must win over an unrelated old browser session; otherwise the
  // PaymentIntent is created for the old account and finalize-checkout sees a
  // Customer mismatch. An expired/invalid token falls back to the session.
  const _hasValidPreRegisterToken = preRegisterToken
    ? await isValidPreRegisterToken(preRegisterToken)
    : false;
  let _piReqOrgId = _hasValidPreRegisterToken
    ? undefined
    : await resolvePublicBillingOrgId(req);
  // orgContext has already set req.orgId from any fp_token cookie in this browser.
  // With a valid signup token that stale session must not come back later in this
  // request (quote trial eligibility, Customer resolution, intent metadata).
  if (_hasValidPreRegisterToken) (req as Request & { orgId?: string }).orgId = undefined;

  // Hard gate before quote calculation, Stripe client creation, or any
  // customer/payment-intent lookup. A pre-registration token is the narrowly
  // scoped credential used by the existing new-account continuation.
  if (!_piReqOrgId && !preRegisterToken) {
    res.status(401).json({ error: "Authentification requise avant de continuer.", code: "UNAUTHENTICATED" });
    return;
  }
  if (!_piReqOrgId && !(await isValidPreRegisterToken(preRegisterToken))) {
    res.status(401).json({ error: "Session d'inscription invalide ou expirée.", code: "INVALID_PRE_REGISTER_TOKEN" });
    return;
  }

  // A1 — Auth guard for addon-only carts (no new signup):
  // If there's no plan and no preRegisterToken, the buyer must be an authenticated
  // existing user. Without an orgId we cannot attribute the payment in the webhook.
  // orgContext middleware populates req.orgId from Bearer/cookie globally,
  // but as a safety net we also perform the same manual resolution that
  // checkout-session does, so pricing.html fetches without explicit credentials
  // never produce a false 401.
  _piReqOrgId = _piReqOrgId || (req as Request & { orgId?: string }).orgId;
  if (!preRegisterToken && (!_piReqOrgId || _piReqOrgId === "default")) {
    // Manual session resolution — mirrors checkout-session logic at lines 415-449.
    try {
      const _authHeader  = req.headers["authorization"];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const _cookieToken = (req as any).cookies?.["fp_token"];
      let _piSessionToken: string | undefined;
      if (typeof _authHeader === "string" && _authHeader.startsWith("Bearer ")) {
        _piSessionToken = _authHeader.slice(7).trim();
      } else if (typeof _cookieToken === "string" && _cookieToken.trim()) {
        _piSessionToken = _cookieToken.trim();
      }
      if (_piSessionToken) {
        const { getSession } = await import("../services/sessions.js");
        const _piSess = await getSession(_piSessionToken);
        if (_piSess?.orgId && _piSess.orgId !== "default") {
          _piReqOrgId = _piSess.orgId;
          logger.info({ orgId: _piReqOrgId }, "[PublicBilling] payment-intent: orgId resolved via manual session lookup");
        }
      }
    } catch (_piAuthErr) {
      logger.warn({ _piAuthErr }, "[PublicBilling] payment-intent: optional session resolution failed (non-fatal)");
    }
  }
  // publicBillingRouter is registered before orgContext middleware, so an
  // authenticated dashboard request can arrive here with req.orgId="default".
  // Preserve the session-derived org for every downstream billing decision,
  // especially the canonical Stripe Customer resolution below.
  if (_piReqOrgId && _piReqOrgId !== "default") {
    (req as Request & { orgId?: string }).orgId = _piReqOrgId;
  }
  if (!plan && !preRegisterToken && (!_piReqOrgId || _piReqOrgId === "default")) {
    const addonKeys = Object.keys(addons as Record<string, unknown>);
    if (addonKeys.length > 0) {
      logger.warn({ addonKeys }, "[PublicBilling] payment-intent: addon-only cart rejected — unauthenticated (no orgId)");
      res.status(401).json({ error: "Authentification requise pour acheter des add-ons.", code: "UNAUTHENTICATED" });
      return;
    }
  }
  let quote: BillingQuote;
  try {
    const trialEligible = await resolveTrialEligibility(req);
    const inclusionPlan = plan ? undefined : await resolveSubscriberPlan(req);
    quote = createBillingQuote({ plan, addons, trialEligible, mechanism: "payment_intent", inclusionPlan });
  } catch (error) {
    if (isPriceNotConfiguredError(error)) { res.status(503).json(priceNotConfiguredBody(error)); return; }
    const code = error instanceof Error ? error.message : "INVALID_SELECTION";
    res.status(400).json({ error: "Sélection non facturable.", code });
    return;
  }
  /* Trial length comes from the server-validated quote — never from the browser,
     so the "due today" figure shown to the customer always matches the charge. */
  const trialDaysRemaining = quote.trialDays;
  /* Informations de facturation collectees a l'etape de paiement (Address Element + TVA) : validees cote serveur.
     Facultatives (jamais bloquantes pour un essai) ; une saisie presente mais invalide est refusee. */
  const _billingParsed = parseBillingDetails(req.body);
  if (!_billingParsed.ok) {
    res.status(400).json({ error: "Invalid billing details.", code: "INVALID_BILLING_DETAILS", fields: _billingParsed.fields });
    return;
  }
  const billingDetails = _billingParsed.value;
  if (billingDetails && preRegisterToken && !_piReqOrgId) {
    try { await saveBillingDetailsForSignup(preRegisterToken, billingDetails); }
    catch (_bdErr) { logger.warn({ _bdErr }, "[PublicBilling] payment-intent: billing details not persisted (non-fatal)"); }
  }
  const stripeKey      = getStripeKey();
  const publishableKey = getPublicStripeKey(stripeKey);

  if (!stripeKey) {
    if (process.env["NODE_ENV"] === "production") {
      res.status(503).json({ error: "Payment service not configured." });
      return;
    }
    res.json({ clientSecret: "seti_test_mock_secret", publishableKey: "pk_test_mock", mode: "setup", immediateAmount: 0, defaultValues: null, quote });
    return;
  }

  const planKey  = plan.toLowerCase();
  const hasPlan  = !!getPlanPriceId(planKey, stripeKey);
  /* NOT amountDueTodayMinor: the plan is due today when there is no trial, but
     it is invoiced by its own subscription at creation. Collecting it here too
     would debit the first month twice. Zero falls through to a SetupIntent. */
  const immediateAmountCents = quote.paymentIntentAmountMinor;
  // A standalone monthly add-on renews just like a plan. The first charge must
  // also prepare the payment method for off-session renewals. Included lines and
  // one-time credit packs do not require saving a payment method.
  const hasPaidRecurringAddon = quote.lines.some(line =>
    line.kind === "addon" && line.interval === "month" && !line.includedInPlan && line.billedToday);

  // Derive orgId (= email) from pending_signups so the webhook can activate the account
  let piOrgId: string | undefined;
  if (preRegisterToken && !_piReqOrgId) {
    try {
      const { pool: pgPool } = await import("@workspace/db");
      const lookupClient = await pgPool.connect();
      try {
        const r = await lookupClient.query<{ email: string }>(
          `SELECT email FROM pending_signups WHERE token = $1 AND expires_at > NOW() AND consumed_at IS NULL LIMIT 1`,
          [preRegisterToken]
        );
        if (r.rows[0]?.email) piOrgId = r.rows[0].email;
      } finally { lookupClient.release(); }
    } catch (e) {
      logger.warn({ e }, "[PublicBilling] Could not resolve orgId for payment-intent metadata");
    }
  }

  const metadata: Record<string, string> = {
    source:              "checkout_payment",
    plan:                planKey,
    addons:              JSON.stringify(addons),
    flowpoint_cart:      "true",
    ...(preRegisterToken && !_piReqOrgId ? { pre_register_token: preRegisterToken } : {}),
    ...(_piReqOrgId       ? { orgId: _piReqOrgId, org_id: _piReqOrgId } : {}),
    ...(!_piReqOrgId && piOrgId ? { orgId: piOrgId, org_id: piOrgId } : {}),
    ...(trialDaysRemaining ? { trial_days_remaining:  String(trialDaysRemaining)  } : {}),
    ...metadataAttributionFunnel(
      req.cookies?.["fp_analytics_consent"],
      req.body?.visiteurId,
      req.body?.source,
      req.body,
    ),
  };

  // Seller attribution (beta): read seller_id from pending_signup — additive metadata only.
  // MUST NOT influence amount, customer resolution, trial, or line_items.
  let _paymentIntentSellerCode: string | null = null;
  if (preRegisterToken) {
    try {
      const { resolveSellerIdFromToken: _rsit2 } = await import("../services/seller-attribution.js");
      const _sid2 = await _rsit2(preRegisterToken);
      if (_sid2) {
        const _piPool = await import("@workspace/db");
        const _sc2 = await _piPool.pool.query<{ seller_code: string }>(
          `SELECT seller_code FROM sellers WHERE id = $1 AND status = 'active' LIMIT 1`, [_sid2]
        );
        _paymentIntentSellerCode = _sc2.rows[0]?.seller_code ?? null;
        if (_paymentIntentSellerCode) {
          metadata["seller_id"]          = _paymentIntentSellerCode;
          metadata["seller_attribution"] = "ref_link";
        }
      }
    } catch (_pe) {
      logger.warn({ _pe }, "[PublicBilling] payment-intent seller lookup failed (non-fatal)");
    }
  }

  // ── Closed-tab recovery: tag AI-credits-only PaymentIntents ───────────────
  // If the user closes the browser before checkout-return.html calls
  // /api/public/finalize-checkout, the payment_intent.succeeded webhook is the
  // only remaining actor. Tagging the PI with type=ai_credits + pack + credits
  // lets the webhook credit the org exactly once even without a browser callback.
  const _piAddonKeys = Object.keys(addons as Record<string, unknown>);
  const _piAIKeys = _piAddonKeys.filter(k => AI_CREDIT_PACKS.has(k));
  if (_piAIKeys.length > 0 && _piAIKeys.length === _piAddonKeys.length && !preRegisterToken) {
    const _CREDITS_PER_PACK: Record<string, number> = { aiCreditsPack50k: 50000, aiCreditsPack200k: 200000, aiCreditsPack500k: 500000 };
    const _totalPICredits = _piAIKeys.reduce((s, k) => s + (_CREDITS_PER_PACK[k] ?? 0), 0);
    metadata["type"]           = "ai_credits";
    metadata["pack"]           = _piAIKeys.join(",");
    metadata["credits"]        = String(_totalPICredits);
    metadata["amountEurCents"] = String(immediateAmountCents);
    // orgId added after customer resolution below — fall-through intentional
  }

  try {
    const stripe = await createStripeClient(stripeKey);

    // ── Pre-registration: read identity and reuse only an already-anchored Customer ──
    // A fresh signup must not create, attach, or resolve a Stripe Customer for
    // payment before the card is confirmed. Trial-history checks may perform a
    // read-only email lookup, but never bind that Customer to the intent.
    // Customer resolution happens after confirmation in finalize-checkout or
    // the successful-payment webhook; both converge through the pending row.
    let preRegCustomerId: string | undefined;
    /* defaultValues sent back to the frontend to pre-fill the Stripe Address Element */
    let _piDefaultValues: { name: string; email: string; country: string } | null = null;
    if (preRegisterToken && !_piReqOrgId) {
      try {
        const { pool: _piPool } = await import("@workspace/db");
        const _piR = await _piPool.query(
          `SELECT email, first_name, last_name, company_name,
                  address, city, postal_code, country, stripe_customer_id
             FROM pending_signups
            WHERE token = $1 AND consumed_at IS NULL AND expires_at > NOW()
            LIMIT 1`,
          [preRegisterToken],
        );
        const _piRow = _piR.rows[0] as {
          email: string;
          first_name: string;
          last_name: string;
          company_name: string;
          country: string | null;
          stripe_customer_id: string | null;
        } | undefined;
        if (!_piRow) {
          res.status(410).json({ error: "This signup has expired. Please fill in the form again." });
          return;
        }

        metadata["orgId"] = _piRow.email;
        metadata["org_id"] = _piRow.email;
        _piDefaultValues = {
          name: `${_piRow.first_name} ${_piRow.last_name}`.trim() || _piRow.company_name || _piRow.email,
          email: _piRow.email,
          country: _piRow.country || "FR",
        };

        // A Customer from a previously confirmed attempt may be reused, but a
        // fresh attempt never creates one here.
        if (_piRow.stripe_customer_id) {
          const anchored = await stripe.customers.retrieve(_piRow.stripe_customer_id);
          if (!(anchored as { deleted?: boolean }).deleted) {
            preRegCustomerId = _piRow.stripe_customer_id;
          }
        }
      } catch (_piLookupErr) {
        logger.error({ _piLookupErr }, "[PublicBilling] payment-intent: pending signup lookup failed");
        if (res.headersSent) return;
        res.status(503).json({ error: "Signup is temporarily unavailable. Please try again." });
        return;
      }
    }

    // For authenticated users (cookie session, no preRegisterToken): resolve the Stripe
    // Customer from the org's billing context. Uses ensureStripeCustomer to recover from
    // deleted-customer scenarios (e.g. after an ops purge that removed the Stripe customer
    // but left the DB record intact). This prevents "No such customer" 500 errors during
    // checkout when the stored stripe_customer_id no longer exists in Stripe.
    if (!preRegCustomerId && (!preRegisterToken || _piReqOrgId)) {
      const _authOrgId = _piReqOrgId;
      if (_authOrgId && _authOrgId !== "default") {
        try {
          const { loadBillingContext } = await import("../services/billing-context.js");
          const _authCtx = await loadBillingContext(_authOrgId);
          if (_authCtx.stripeCustomerId || _authCtx.email) {
            // Use ensureStripeCustomer instead of raw stripeCustomerId so that a deleted
            // Stripe customer is automatically recreated rather than causing a 500.
            const { ensureStripeCustomer: _ensureForPI } = await import("../services/ensure-stripe-customer.js");
            const _ensuredId = await _ensureForPI(_authOrgId, _authCtx, stripeKey);
            if (_ensuredId) {
              preRegCustomerId = _ensuredId;
              if (billingDetails) {
                // Compte existant : copie persistante + Customer Stripe (adresse, nom de facturation, Tax ID).
                try {
                  await saveBillingDetailsForOrg(_authOrgId, billingDetails);
                  const _sync = await syncBillingDetailsToStripeCustomer(stripe, _ensuredId, billingDetails);
                  logger.info({ orgId: _authOrgId, ..._sync }, "[PublicBilling] payment-intent: billing details persisted + Stripe Customer updated");
                } catch (_bdErr) { logger.warn({ _bdErr }, "[PublicBilling] payment-intent: billing details sync failed (non-fatal)"); }
              }
              logger.info({ customerId: preRegCustomerId, orgId: _authOrgId, hadOldId: _authCtx.stripeCustomerId },
                "[PublicBilling] payment-intent: ensured Stripe Customer for authenticated org");
            }
          }
        } catch (_authCtxErr) {
          logger.warn({ _authCtxErr }, "[PublicBilling] payment-intent: billing-context/ensureStripeCustomer failed for authenticated org (non-fatal)");
        }
      }
    }

    // A0 — Closed-tab webhook recovery: inject orgId for ALL authenticated purchases.
    // Previously only injected for AI-credit carts; now covers recurring add-ons too.
    // The webhook reads metadata.orgId to activate add-ons even if the browser
    // closes before finalize-checkout is called.
    if (!metadata["orgId"]) {
      const _piMetaOrgId = (req as Request & { orgId?: string }).orgId;
      if (_piMetaOrgId && _piMetaOrgId !== "default") {
        metadata["orgId"]   = _piMetaOrgId;
        metadata["org_id"]  = _piMetaOrgId;
      }
    }

    if (immediateAmountCents > 0) {
      // Do not collect a standalone recurring add-on payment if its authenticated
      // subscriber could not be tied to a canonical Stripe Customer. Otherwise
      // the charge may succeed but provisioning the renewal can fail.
      if (!hasPlan && hasPaidRecurringAddon && !preRegCustomerId) {
        logger.warn({ orgId: _piReqOrgId }, "[PublicBilling] recurring add-on payment blocked — customer unavailable");
        res.status(503).json({
          error: "Le compte de facturation est momentanément indisponible. Aucun paiement n'a été lancé.",
          code: "BILLING_CUSTOMER_UNAVAILABLE",
          retryable: true,
        });
        return;
      }
      /* PaymentIntent — immediate charge for add-ons / credits */
      const pi = await stripe.paymentIntents.create({
        amount:   immediateAmountCents,
        currency: "eur",
        /* Save the PM for all recurring renewals, including standalone add-ons. */
        ...(hasPlan || hasPaidRecurringAddon ? { setup_future_usage: "off_session" } : {}),
        ...(preRegCustomerId ? { customer: preRegCustomerId } : {}),
        /* allow_redirects:'never' keeps only non-redirect methods (card, SEPA);
           removes Stripe Link and redirect-based wallets from the Payment Element */
        automatic_payment_methods: { enabled: true, allow_redirects: "never" },
        metadata,
      }, {
        idempotencyKey: checkoutIdempotencyKey({
          scope: "payment_intent",
          actor: preRegisterToken || _piReqOrgId || preRegCustomerId || "anonymous",
          plan: planKey,
          addons: addons as Record<string, unknown>,
          amountCents: immediateAmountCents,
        }),
      });
      if (preRegisterToken && !_piReqOrgId) {
        const { pool: _expiryPool } = await import("@workspace/db");
        await _expiryPool.query(
          `UPDATE pending_signups
              SET expires_at = GREATEST(expires_at, NOW() + INTERVAL '7 days')
            WHERE token = $1 AND consumed_at IS NULL`,
          [preRegisterToken],
        );
      }
      const attribution = lireAttributionFunnel(metadata);
      if (attribution) {
        void enregistrerEtape({
          etape: "checkout_started",
          visiteurId: attribution.visiteurId,
          source: attribution.source,
          campagne: attribution.campagne,
          plan: planKey,
          orgId: _piReqOrgId ?? piOrgId,
          cleIdempotence: `checkout_started:${pi.id}`,
        });
      }
      logger.info({ plan: planKey, addonCount: quote.lines.filter(l => l.kind === "addon").length, immediateAmountCents }, "[PublicBilling] PaymentIntent created");
      res.json({ clientSecret: pi.client_secret, publishableKey, mode: "payment", immediateAmount: immediateAmountCents, defaultValues: _piDefaultValues, quote, paymentIntentId: pi.id });
      return;
    }

    if (hasPlan) {
      /* SetupIntent — collect card for trial subscription, 0€ today */
      const si = await stripe.setupIntents.create({
        ...(preRegCustomerId ? { customer: preRegCustomerId } : {}),
        /* CARTE UNIQUEMENT : l'essai de 14 jours est annonce « carte bancaire obligatoire » (FAQ, page tarifs, devis).
           `automatic_payment_methods` proposait en plus tout ce qui est active sur le compte (BLIK, Revolut Pay, SEPA,
           Link...) : observe sur flowpoint-test, le Payment Element ouvrait sur BLIK avec « Card » relegue dans une
           liste deroulante, et la case Link imposait un telephone — friction de conversion et moyen de paiement non carte
           pour un essai facture automatiquement a J+14. */
        payment_method_types: ["card"],
        usage: "off_session",
        metadata,
      }, {
        idempotencyKey: checkoutIdempotencyKey({
          scope: "setup_intent",
          actor: preRegisterToken || _piReqOrgId || preRegCustomerId || "anonymous",
          plan: planKey,
          addons: addons as Record<string, unknown>,
          amountCents: 0,
        }),
      });
      if (preRegisterToken && !_piReqOrgId) {
        const { pool: _expiryPool } = await import("@workspace/db");
        await _expiryPool.query(
          `UPDATE pending_signups
              SET expires_at = GREATEST(expires_at, NOW() + INTERVAL '7 days')
            WHERE token = $1 AND consumed_at IS NULL`,
          [preRegisterToken],
        );
      }
      const attribution = lireAttributionFunnel(metadata);
      if (attribution) {
        void enregistrerEtape({
          etape: "checkout_started",
          visiteurId: attribution.visiteurId,
          source: attribution.source,
          campagne: attribution.campagne,
          plan: planKey,
          orgId: _piReqOrgId ?? piOrgId,
          cleIdempotence: `checkout_started:${si.id}`,
        });
      }
      logger.info({ plan: planKey, hasCustomer: !!preRegCustomerId }, "[PublicBilling] SetupIntent created");
      res.json({ clientSecret: si.client_secret, publishableKey, mode: "setup", immediateAmount: 0, defaultValues: _piDefaultValues, quote, setupIntentId: si.id });
      return;
    }

    res.status(400).json({ error: "Panier invalide." });
  } catch (err) {
    const failure = describeStripeFailure(err);
    logger.error(
      { ...stripeFailureLogFields(err), code: failure.code },
      "[PublicBilling] payment-intent failed",
    );
    res.status(failure.status).json({ error: failure.error, code: failure.code, retryable: failure.retryable });
  }
});

/* ─── POST /api/public/finalize-checkout ─────────────────────────────────
   Called by checkout-return.html after Stripe redirects back.
   Verifies the PaymentIntent / SetupIntent, creates a Stripe Customer,
   attaches the payment method, and creates the subscription with 14-day
   trial. Add-ons were already charged via the PaymentIntent.
 ───────────────────────────────────────────────────────────────────────── */
router.post("/public/finalize-checkout", publicCheckoutRateLimit, async (req: Request, res: Response) => {
  // ── P1-6: Payload validation (400 not 500 on bad input) ──────────────────
  const body = req.body as Record<string, unknown>;

  const intentId = body?.intentId;
  if (!intentId || typeof intentId !== "string" || !intentId.trim()) {
    res.status(400).json({ error: "intentId requis (pi_… ou seti_…)" });
    return;
  }
  const intentType = body?.intentType;
  if (!intentType || typeof intentType !== "string" ||
      !["payment", "setup", "checkout_session"].includes(intentType)) {
    res.status(400).json({ error: 'intentType doit être "payment", "setup" ou "checkout_session"' });
    return;
  }
  const _rawPlan = body?.plan;
  if (_rawPlan !== undefined && _rawPlan !== null && _rawPlan !== "" && typeof _rawPlan !== "string") {
    const typ = Array.isArray(_rawPlan) ? "array" : typeof _rawPlan;
    res.status(400).json({ error: `plan doit être une chaîne de caractères (reçu : ${typ})` });
    return;
  }
  const plan  = typeof _rawPlan === "string" ? _rawPlan.trim().toLowerCase() : "";
  const addons = parseAddonsPub(body?.addons ?? {}, res);
  if (addons === null) return; // parseAddonsPub already sent 400

  const _fcPreRegRaw = body?.preRegisterToken;
  let preRegisterToken = typeof _fcPreRegRaw === "string" ? _fcPreRegRaw.trim() : "";
  const stripeKey = getStripeKey();

  if (!stripeKey) {
    res.status(503).json({ error: "Payment service not configured." });
    return;
  }

  // ── Authentication gate ───────────────────────────────────────────────────
  // Two accepted paths:
  //   A) fp_token session cookie  → existing user (upgrade / add-on flow)
  //   B) preRegisterToken in body → new signup who just paid via checkout-payment.html;
  //      validated against pending_signups (must exist and not yet expired).
  //      The account may already be activated by the webhook — that's fine (idempotent).
  // Accept both fp_token cookie AND Authorization: Bearer header (existing users
  // arriving from checkout-return.html send Bearer from localStorage, not a cookie).
  const _fckToken = (req.cookies as Record<string, string>)?.["fp_token"]
    ?? (() => {
      const ah = req.headers["authorization"];
      if (typeof ah === "string" && ah.startsWith("Bearer ")) return ah.slice(7).trim();
      return "";
    })();
  const _preRegToken = typeof (req.body as Record<string, unknown>)?.preRegisterToken === "string"
    ? ((req.body as Record<string, unknown>).preRegisterToken as string).trim()
    : "";
  let _authenticatedOrgId: string | null = null;
  let _preRegisterTokenIsValid = false;
  // Une recherche d'authentification qui ECHOUE (pool sature, base indisponible) n'est pas un
  // visiteur non authentifie : repondre un 401 d'authentification ferait croire a une session perdue
  // et envoyer vers /login. On repond 503 retryable (cause du 401 intermittent de la concurrence A-09).
  let _fcAuthLookupFailed = false;

  // A valid signup token is authoritative over a stale cookie/session. It is
  // scoped to one pending signup and is the only credential that can activate
  // that signup after payment.
  if (preRegisterToken) {
    try {
      const { pool: _preRegPool } = await import("@workspace/db");
      const _preRegC = await _preRegPool.connect();
      try {
        const _preRegR = await _preRegC.query<{ email: string }>(
          `SELECT email FROM pending_signups WHERE token = $1 AND expires_at > NOW() LIMIT 1`,
          [preRegisterToken],
        );
        _preRegisterTokenIsValid = !!_preRegR.rows[0]?.email;
      } finally { _preRegC.release(); }
    } catch (preRegValidationErr) {
      _fcAuthLookupFailed = true;
      logger.warn({ preRegValidationErr }, "[PublicBilling/finalize-checkout] pre-register token validation failed");
    }
  }

  if (_fckToken && !_preRegisterTokenIsValid) {
    try {
      const { pool: _sp } = await import("@workspace/db");
      const _sc = await _sp.connect();
      try {
        const _sr = await _sc.query<{ org_id: string }>(
          `SELECT org_id FROM user_sessions WHERE token = $1 AND expires_at > NOW() LIMIT 1`,
          [_fckToken]
        );
        if (_sr.rows[0]?.org_id && _sr.rows[0].org_id !== "default") {
          _authenticatedOrgId = _sr.rows[0].org_id;
        }
      } finally { _sc.release(); }
    } catch (sessionErr) {
      _fcAuthLookupFailed = true;
      logger.warn({ sessionErr }, "[PublicBilling/finalize-checkout] Session lookup failed (non-fatal)");
    }
  }

  // Path B: new signup — validate preRegisterToken against pending_signups.
  // Accept both unconsumed AND already-consumed tokens: the webhook may have activated
  // the account before finalize-checkout is called — this path must be idempotent.
  if (!_authenticatedOrgId && preRegisterToken) {
    try {
      const { pool: _fcBypassPool } = await import("@workspace/db");
      const _fcBypassC = await _fcBypassPool.connect();
      try {
        const _fcBypassR = await _fcBypassC.query<{ email: string }>(
          `SELECT email FROM pending_signups WHERE token = $1 AND expires_at > NOW() LIMIT 1`,
          [preRegisterToken]
        );
        if (_fcBypassR.rows[0]?.email) {
          _authenticatedOrgId = _fcBypassR.rows[0].email;
          logger.info({ orgId: _authenticatedOrgId }, "[PublicBilling/finalize-checkout] Authenticated via preRegisterToken (new signup)");
        }
      } finally { _fcBypassC.release(); }
    } catch (_fcBypassErr) {
      _fcAuthLookupFailed = true;
      logger.warn({ _fcBypassErr }, "[PublicBilling/finalize-checkout] preRegisterToken lookup failed (non-fatal)");
    }
  }

  // Path C: recover pre_register_token from Stripe intent metadata.
  // Handles the case where sessionStorage was cleared during the Stripe redirect
  // (full-page navigation to stripe.com, then back) and localStorage TTL expired.
  // The token was embedded in the intent's metadata when /public/payment-intent
  // created it, so we can always recover it as long as the PI/SI exists in Stripe.
  // Intentionally non-fatal: any Stripe or DB error leaves _authenticatedOrgId null
  // and the outer 401 gate fires normally.
  if (!_authenticatedOrgId && intentId && (intentType === "payment" || intentType === "setup")) {
    try {
      const { getStripeKey: _gskC, createStripeClient: _cscC } = await import("../services/stripe-factory.js");
      const _recKey = _gskC();
      if (_recKey) {
        const _recStripe = await _cscC(_recKey);
        const _recRaw = intentType === "payment"
          ? await _recStripe.paymentIntents.retrieve(String(intentId))
          : await _recStripe.setupIntents.retrieve(String(intentId));
        const _recMeta = (_recRaw.metadata ?? {}) as Record<string, string>;
        const _recPrt  = _recMeta["pre_register_token"] ?? "";
        if (_recPrt) {
          const { pool: _recPool } = await import("@workspace/db");
          const _recC = await _recPool.connect();
          try {
            const _recR = await _recC.query<{ email: string }>(
              `SELECT email FROM pending_signups WHERE token = $1 AND expires_at > NOW() LIMIT 1`,
              [_recPrt]
            );
            if (_recR.rows[0]?.email) {
              _authenticatedOrgId = _recR.rows[0].email;
              preRegisterToken    = _recPrt; // restore so activateNewSignup can use it
              logger.info({ orgId: _authenticatedOrgId },
                "[PublicBilling/finalize-checkout] Path C: authenticated via PI/SI metadata pre_register_token");
            }
          } finally { _recC.release(); }
        }
      }
    } catch (_pathCErr) {
      _fcAuthLookupFailed = true;
      logger.warn({ _pathCErr },
        "[PublicBilling/finalize-checkout] Path C: PI/SI metadata recovery failed (non-fatal)");
    }
  }

  // If a browser carries both an existing authenticated session and an old
  // signup token, the session's UUID organization is authoritative. Do not
  // let that stale token trigger a second-account activation or make the
  // finalize path compare the session org with a pending-signup Customer.
  const _fcHasUuidSession = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(_authenticatedOrgId || "");
  if (_fcHasUuidSession && preRegisterToken) {
    logger.info({ orgId: _authenticatedOrgId }, "[PublicBilling/finalize-checkout] ignoring stale pre-register token for authenticated UUID session");
    preRegisterToken = "";
  }

  if (!_authenticatedOrgId && _fcAuthLookupFailed) {
    res.status(503).json({
      error:     "auth_lookup_unavailable",
      message:   "Verification momentanement indisponible. Reessayez dans un instant.",
      retryable: true,
    });
    return;
  }

  if (!_authenticatedOrgId) {
    res.status(401).json({
      error:      "auth_required",
      message:    "Veuillez vous connecter ou créer un compte avant de finaliser votre abonnement.",
      redirectTo: "/login.html",
    });
    return;
  }

  // ── Body validation (after auth so unauthenticated callers don't learn schema) ──
  if (!intentId || !intentType) {
    res.status(400).json({ error: "Intent ID manquant." });
    return;
  }

  // Derive trial eligibility from the authenticated org — never trust the client
  const { loadBillingContext: _lbc } = await import("../services/billing-context.js").catch(() => ({ loadBillingContext: null }));
  const _billingCtxForCheckout = _lbc ? await _lbc(_authenticatedOrgId).catch(() => null) : null;
  const _checkoutCanStartTrial = _billingCtxForCheckout?.canStartTrial ?? false;
  // Expose to the rest of the handler via locals (the handler reads from intent metadata + body)
  (req as unknown as Record<string, unknown>)["_authenticatedOrgId"]    = _authenticatedOrgId;
  (req as unknown as Record<string, unknown>)["_checkoutCanStartTrial"] = _checkoutCanStartTrial;

  try {
    const stripe = await createStripeClient(stripeKey);

    /* ── 0. checkout_session: Stripe-hosted subscription checkout (reactivation flow) ──
         Early return — no PaymentIntent/SetupIntent involved, webhook is activation source. */
    if (intentType === "checkout_session") {
      try {
        const _csSession = await stripe.checkout.sessions.retrieve(intentId);

        if (_csSession.mode !== "subscription") {
          res.status(400).json({ error: "Session de paiement non valide (mode attendu : subscription)." });
          return;
        }

        // Verify the session belongs to the authenticated org
        const _csMeta = (_csSession.metadata as Record<string, string> | null) ?? {};
        const _csSessionOrgId = _csMeta["orgId"] ?? "";
        if (_csSessionOrgId && _authenticatedOrgId && _csSessionOrgId !== _authenticatedOrgId) {
          logger.warn({ csOrgId: _csSessionOrgId, authOrgId: _authenticatedOrgId },
            "[PublicBilling/finalize-checkout] checkout_session orgId mismatch");
          res.status(403).json({ error: "Cette session ne vous appartient pas." });
          return;
        }

        // Verify payment status
        const _csIsPaid = _csSession.payment_status === "paid" ||
                          _csSession.payment_status === "no_payment_required";
        if (!_csIsPaid) {
          res.status(402).json({
            error: "Paiement non finalisé. Réessayez dans quelques instants.",
            awaitingWebhook: false,
          });
          return;
        }

        // Do NOT activate locally — the Stripe webhook is the sole activation gate.
        const _csPlan = (_csMeta["plan"] ?? "").toLowerCase();
        logger.info({ sessionId: intentId, orgId: _authenticatedOrgId, plan: _csPlan },
          "[PublicBilling] checkout_session verified — awaiting webhook for activation");

        res.json({ success: true, awaitingWebhook: true, plan: _csPlan });
        return;
      } catch (_csErr) {
        const _csMsg = _csErr instanceof Error ? _csErr.message : String(_csErr);
        const _csInvalid = _csMsg.includes("No such") || _csMsg.includes("resource_missing") ||
                           _csMsg.includes("invalid_request");
        if (_csInvalid) {
          res.status(400).json({ error: "Session de paiement introuvable ou expirée." });
          return;
        }
        throw _csErr; // let the outer catch handle unexpected errors
      }
    }

    /* ── 1. Verify intent & get payment method ── */
    let paymentMethodId: string | null = null;
    let intentMeta: Record<string, string> = {};
    let intentCustomerId: string | null = null;
    // Horodatage de la tentative, pris sur l'intent et non sur l'horloge locale :
    // deux appels concurrents doivent construire le MEME corps de requete, sinon
    // Stripe refuse de rejouer la reponse memorisee et le doublon revient.
    let intentCreatedUnix: number | null = null;
    // Faits du PaymentIntent lus chez Stripe (source de verite des credits, pas le corps de la requete).
    let intentFacts: { status: string; amountReceived: number | null; currency: string; livemode: boolean | null } | null = null;

    if (intentType === "payment") {
      const pi = await stripe.paymentIntents.retrieve(intentId);
      intentFacts = {
        status: String(pi.status), amountReceived: typeof pi.amount_received === "number" ? pi.amount_received : null,
        currency: String(pi.currency ?? ""), livemode: typeof pi.livemode === "boolean" ? pi.livemode : null,
      };
      // #410 — seul un PaymentIntent REUSSI passe ; `processing` => 400 (le
      // webhook payment_intent.succeeded prendra le relais une fois le paiement prouve).
      if (pi.status !== "succeeded") {
        res.status(400).json({ error: "Paiement non confirmé (statut: " + pi.status + ")." });
        return;
      }
      paymentMethodId = (typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id) ?? null;
      intentMeta = (pi.metadata || {}) as Record<string, string>;
      intentCreatedUnix = typeof pi.created === "number" ? pi.created : null;
      const _rawPiCust = pi.customer;
      intentCustomerId = _rawPiCust ? (typeof _rawPiCust === "string" ? _rawPiCust : (_rawPiCust as { id: string }).id) : null;
    } else {
      const si = await stripe.setupIntents.retrieve(intentId);
      if (si.status !== "succeeded") {
        res.status(400).json({ error: "Configuration non confirmée (statut: " + si.status + ")." });
        return;
      }
      paymentMethodId = (typeof si.payment_method === "string" ? si.payment_method : si.payment_method?.id) ?? null;
      intentMeta = (si.metadata || {}) as Record<string, string>;
      intentCreatedUnix = typeof si.created === "number" ? si.created : null;
      const _rawSiCust = si.customer;
      intentCustomerId = _rawSiCust ? (typeof _rawSiCust === "string" ? _rawSiCust : (_rawSiCust as { id: string }).id) : null;
    }

    if (!paymentMethodId) {
      res.status(400).json({ error: "Moyen de paiement introuvable." });
      return;
    }

    /* Resolve plan/addons (prefer request body, fallback to intent metadata) */
    const planKey  = (plan || intentMeta["plan"] || "").toLowerCase();
    const _fcSellerCode = intentMeta["seller_id"] || null;
    const addonsResolved: AddonsMap = Object.keys(addons as AddonsMap).length
      ? (addons as AddonsMap)
      : (() => { try { return JSON.parse(intentMeta["addons"] || "{}"); } catch { return {}; } })();

    // Read trial_days_remaining from intent metadata (set by checkout-payment.html via /api/public/payment-intent).
    // Clamped 0–90. Defaults to 14 when the field is absent (legacy intents before this field existed).
    const _rawIntentTrialDays = intentMeta["trial_days_remaining"];
    const intentTrialDays: number = _rawIntentTrialDays !== undefined && Number.isFinite(Number(_rawIntentTrialDays))
      ? Math.max(0, Math.min(90, Math.round(Number(_rawIntentTrialDays))))
      : 14;

    if (!getPlanPriceId(planKey, stripeKey)) {
      /* ── Add-on-only / AI-credits-only cart (no plan change) ────────────────
         The dashboard sends subscribed users here with plan:"" — their existing
         subscription is untouched. The PaymentIntent already charged month 1
         (or the one-time packs). What remains server-side:
           • AI credit packs  → credit them (idempotent on the intent id).
           • Recurring add-ons → create the recurring subscription starting at
             month 2 (trial_end +30d — month 1 was just paid) and activate
             org_addons. Returning success without this would take the money
             and grant nothing.                                                */
      const _aoKeys = Object.keys(addonsResolved).filter(k => addonsResolved[k]);
      const _aoCreditPacks = _aoKeys.filter(k => AI_CREDIT_PACKS.has(k));
       const _aoRecurringCandidates = _aoKeys.filter(k => !AI_CREDIT_PACKS.has(k) && getAddonPriceId(k, stripeKey));
       let _aoRecurring: string[] = [];

      if (_aoKeys.length === 0) {
        logger.info({ planKey }, "[PublicBilling] finalize: empty cart, nothing to provision");
        res.json({ success: true, message: "Rien à activer." });
        return;
      }

      /* AI credit packs — MEME source de verite que le webhook (cle acp_pi_<id>, verrou par
         PaymentIntent) : composition lue dans metadata.addons du PaymentIntent ecrit par le
         serveur (quantites incluses), JAMAIS dans le corps de la requete ; montant recu recoupe
         avec le catalogue ; aucun credit tant que le paiement n'est pas "succeeded" (le webhook
         payment_intent.succeeded inscrira alors l'achat). Webhook et finalize ne peuvent donc ni
         doubler ni diverger : une seule inscription, meme valeur. */
      let _aoTotalCredits = 0;
      // Porte d'entree : packs vus dans le corps OU dans le panier ecrit par le serveur sur le
      // PaymentIntent (un corps tronque ne doit pas faire perdre des credits payes).
      const _aoMetaCreditPacks = (() => {
        try { return Object.entries(JSON.parse(intentMeta["addons"] || "{}") as Record<string, unknown>)
          .filter(([k, v]) => AI_CREDIT_PACKS.has(k) && v); } catch { return []; }
      })();
      if (_aoCreditPacks.length > 0 || _aoMetaCreditPacks.length > 0) {
        try {
          const { resolveAiCreditPurchase, verifyAiCreditBeneficiary, recordAiCreditPurchase } = await import("../services/ai-credit-verification.js");
          const { resolveAiCreditsFromPaymentIntentCart } = await import("../services/ai-credit-cart.js");
          const { findOrgByStripeCustomer } = await import("../services/org-data.js");
          const { pool: _aoPool } = await import("@workspace/db");
          const creditsOnlyCart = intentMeta["type"] === "ai_credits";
          const verdict = !intentFacts
            ? { ok: false as const, code: "not_a_payment_intent", detail: "intent type" }
            : creditsOnlyCart
              ? resolveAiCreditPurchase({ kind: "payment_intent", status: intentFacts.status, metadata: intentMeta,
                  paidAmountMinor: intentFacts.amountReceived, currency: intentFacts.currency, checkAmount: true })
              : resolveAiCreditsFromPaymentIntentCart({ status: intentFacts.status, metadata: intentMeta,
                  amountReceived: intentFacts.amountReceived, currency: intentFacts.currency });
          if (!verdict.ok && verdict.code === "not_paid") {
            logger.info({ intentId, status: intentFacts?.status }, "[PublicBilling] finalize: payment not succeeded yet — AI credits left to the payment_intent.succeeded webhook");
          } else if (!verdict.ok) {
            logger.error({ AI_CREDITS_REJECTED: true, code: verdict.code, detail: verdict.detail, intentId, orgId: _authenticatedOrgId },
              "[PublicBilling] finalize: AI credits REJECTED — credits NOT credited (needs review)");
            res.status(422).json({ error: "Paiement reçu mais crédits non appliqués. Contactez le support.", code: "ai_credits_verification_failed" });
            return;
          } else {
            const linkedOrg = intentCustomerId ? await findOrgByStripeCustomer(intentCustomerId) : null;
            const ben = await verifyAiCreditBeneficiary(_aoPool as never, {
              resolvedOrgId: linkedOrg ?? _authenticatedOrgId ?? null,
              resolvedVia: linkedOrg ? "stripe_customer_id" : "authenticated_session",
              hasCustomer: !!intentCustomerId, metadata: intentMeta, requireMetadataOrg: false,
            });
            if (!ben.ok) {
              logger.error({ AI_CREDITS_REJECTED: true, code: ben.code, intentId }, "[PublicBilling] finalize: AI credits beneficiary REJECTED");
              res.status(422).json({ error: "Paiement reçu mais crédits non appliqués. Contactez le support.", code: "ai_credits_verification_failed" });
              return;
            }
            const credited = await recordAiCreditPurchase(_aoPool as never, {
              id: `acp_pi_${intentId}`, orgId: ben.orgId, pack: verdict.pack, credits: verdict.credits,
              amountCents: verdict.amountCents, sessionId: "", paymentIntent: intentId,
            });
            _aoTotalCredits = verdict.credits;
            logger.info({ orgId: ben.orgId, packs: verdict.pack, credits: verdict.credits, credited }, "[PublicBilling] finalize: AI credits (addon-only cart, server-verified)");
            if (credited) {
              // Broadcast so any open dashboard tab refreshes the credits counter immediately.
              try { store.broadcast({ type: "ai:credits_added", pack: verdict.pack, credits: verdict.credits }, ben.orgId); } catch (_) { /* non-blocking */ }
            }
          }
        } catch (aoCreditErr) {
          logger.error({ aoCreditErr, orgId: _authenticatedOrgId }, "[PublicBilling] finalize: AI credit insert failed");
          res.status(500).json({ error: "Paiement reçu mais crédits non appliqués. Contactez le support." });
          return;
        }
      }

      /* Recurring add-ons — add to existing plan subscription, or create new as fallback.
         Month 1 was already charged via the PaymentIntent. */
      if (_aoRecurringCandidates.length > 0) {
        try {
          /* Ensure _authenticatedOrgId is a UUID — legacy email-keyed sessions must be
             resolved to their canonical organizations.id before DB writes that have a UUID FK. */
          const _aoOrigOrgId = _authenticatedOrgId; // snapshot BEFORE resolve (for diagnostics)
          try {
            const { resolveCanonicalOrgUuid: _aoResolve } = await import("../services/ai-engine.js");
            const _resolved = await _aoResolve(_authenticatedOrgId!);
            if (_resolved) _authenticatedOrgId = _resolved;
          } catch (_resolveErr) { /* non-fatal: proceed with original orgId */ }
          // Diagnostic log — no behavior change; helps trace UUID vs email orgId mismatch
          const _uuidFmt = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          logger.info({
            FINALIZE_ADDON_CONTEXT:       true,
            authenticatedOrgId_original:  _aoOrigOrgId        ? String(_aoOrigOrgId).slice(0, 8)        + "…" : null,
            resolvedOrgId:                _authenticatedOrgId ? String(_authenticatedOrgId).slice(0, 8) + "…" : null,
            resolutionSucceeded:          _authenticatedOrgId !== _aoOrigOrgId,
            isUuidOriginal:               _uuidFmt.test(_aoOrigOrgId        ?? ""),
            isUuidResolved:               _uuidFmt.test(_authenticatedOrgId ?? ""),
            addonKeys:                    _aoRecurring,
            paymentIntentId:              intentId ? String(intentId).slice(0, 20) + "…" : null,
          }, "[PublicBilling] finalize: FINALIZE_ADDON_CONTEXT");

          /* Resolve the subscriber's Stripe customer (recovers deleted customers). */
          const { loadBillingContext: _aoLbc } = await import("../services/billing-context.js");
          const _aoCtx = await _aoLbc(_authenticatedOrgId);
          const _aoPlanIncluded = PLAN_INCLUDED_ADDONS[String(_aoCtx.plan ?? "").toLowerCase()] ?? new Set<string>();
          _aoRecurring = _aoRecurringCandidates.filter(k => !_aoPlanIncluded.has(k));
          if (_aoRecurring.length === 0) {
            logger.info({ orgId: _authenticatedOrgId, addonKeys: _aoRecurringCandidates },
              "[PublicBilling] finalize: selected add-ons already included in the subscriber plan");
          }
          if (_aoRecurring.length > 0) {
            const { ensureStripeCustomer: _aoEnsure } = await import("../services/ensure-stripe-customer.js");
            // A paid intent must belong to this subscriber, not a different
            // Stripe customer supplied via an intent id. Resolve the canonical
            // anchor first; do not silently adopt the intent's Customer.
            const _aoCustomerId = _aoCtx.stripeCustomerId || await _aoEnsure(_authenticatedOrgId, _aoCtx, stripeKey);
            if (!_aoCustomerId) throw new Error("no_stripe_customer");
            if (intentCustomerId && intentCustomerId !== _aoCustomerId) {
              logger.warn({ orgId: _authenticatedOrgId }, "[PublicBilling] recurring add-on intent customer mismatch");
              res.status(409).json({ error: "billing_customer_mismatch" });
              return;
            }

            // Stripe automatically attaches cards on successful PaymentIntents
            // with a Customer + setup_future_usage. Legacy intents may still
            // need attachment. Never swallow a failed attachment or substitute
            // a different card: a previously used single-use method may require
            // fresh consent through a SetupIntent, not another charge.
            const _aoPm = await stripe.paymentMethods.retrieve(paymentMethodId!);
            const _aoPmCustomer = typeof _aoPm.customer === "string" ? _aoPm.customer : _aoPm.customer?.id;
            if (_aoPmCustomer && _aoPmCustomer !== _aoCustomerId) {
              logger.warn({ orgId: _authenticatedOrgId }, "[PublicBilling] recurring add-on payment method customer mismatch");
              res.status(409).json({ error: "billing_customer_mismatch" });
              return;
            }
            if (!_aoPmCustomer) await stripe.paymentMethods.attach(paymentMethodId!, { customer: _aoCustomerId });

            const _aoItems = _aoRecurring.map(k => ({
              price: getAddonPriceId(k, stripeKey)!,
              quantity: typeof addonsResolved[k] === "number" ? (addonsResolved[k] as number) : 1,
            }));
            const _aoNow = Math.floor(Date.now() / 1000);
            // Use the same renewal anchor for every replay of the paid intent.
            // Retrying must not extend the prepaid period or change Stripe's
            // idempotent subscription-create payload.
            const _aoRenewal = (intentCreatedUnix ?? _aoNow) + 30 * 24 * 60 * 60;
            const _aoSub = await createSubscriptionForAttempt({
              stripe,
              intentId,
              scope: "addon_only",
              plan: "addon_only",
              priceId: _aoItems.map(i => `${i.price}:${i.quantity}`).sort().join("+"),
              orgRef: _authenticatedOrgId,
              params: {
                customer: _aoCustomerId,
                items: _aoItems,
                trial_end: _aoRenewal,
                default_payment_method: paymentMethodId!,
                metadata: {
                  addonSub: "true",
                  addons: JSON.stringify(Object.fromEntries(_aoRecurring.map(k => [k, addonsResolved[k]]))),
                  source: "checkout_payment_addons",
                  origin_intent: intentId,
                  flowpoint_cart: "true",
                  org_id: _authenticatedOrgId,
                  orgId: _authenticatedOrgId,
                },
              },
            });
            if (!["active", "trialing", "past_due"].includes(_aoSub.status)) {
              throw new Error(`addon_subscription_not_live:${_aoSub.status}`);
            }
            const _aoSubId = _aoSub.id;

            /* Entitlement quantities are the sum of the same item across all
               live subscriptions, including legacy plan-subscription items.
               This preserves independent renewal dates per checkout and avoids
               migrating historical add-on lines onto the plan subscription. */
            const _aoAllSubs = await stripe.subscriptions.list({
              customer: _aoCustomerId,
              status: "all",
              limit: 100,
              expand: ["data.items.data.price"],
            });
            const _aoLiveSubs = [..._aoAllSubs.data] as Stripe.Subscription[];
            if (!_aoLiveSubs.some(s => s.id === _aoSubId)) {
              _aoLiveSubs.push(_aoSub as Stripe.Subscription);
            }
            const _aoLive = _aoLiveSubs.filter(s =>
              s.status === "active" || s.status === "trialing" || s.status === "past_due"
            );
            const { activateAddon: _aoActivate } = await import("../services/addons-service.js");
            for (const k of _aoRecurring) {
              const expectedPriceId = getAddonPriceId(k, stripeKey);
              let totalQuantity = 0;
              for (const sub of _aoLive) {
                for (const item of sub.items?.data ?? []) {
                  const rawPrice = item.price as unknown;
                  const itemPriceId = typeof rawPrice === "string"
                    ? rawPrice
                    : (rawPrice as { id?: string } | null)?.id ?? "";
                  const metadataKey = (item as Stripe.SubscriptionItem & { metadata?: Record<string, string> }).metadata?.["addonKey"];
                  if (itemPriceId !== expectedPriceId && metadataKey !== k) continue;
                  totalQuantity += Math.max(1, Math.floor(Number(item.quantity) || 1));
                }
              }
              const quantity = totalQuantity || (typeof addonsResolved[k] === "number" ? (addonsResolved[k] as number) : 1);
              await _aoActivate(k, _authenticatedOrgId, quantity);
              try { store.broadcast({ type: "fp:addon:activated", addonKey: k }, _authenticatedOrgId); } catch (_) { /* non-blocking */ }
            }
            logger.info({ orgId: _authenticatedOrgId, addons: _aoRecurring, subscriptionId: _aoSubId },
              "[PublicBilling] finalize: dedicated add-on subscription provisioned");
          }
        } catch (aoErr) {
          // Never log a complete Stripe error object (headers, payment method,
          // customer details). Keep provider codes and the request correlation.
          logger.error({ ...stripeFailureLogFields(aoErr), orgId: _authenticatedOrgId, addons: _aoRecurringCandidates },
            "[PublicBilling] finalize: paid add-on could not be provisioned — entitlement withheld for safe retry");
          res.status(500).json({
            error: "Paiement reçu, mais l'abonnement de l'add-on n'a pas pu être confirmé. Réessayez ou contactez le support.",
            addonProvisioningFailed: true,
            retryable: true,
          });
          return;
        }
      }

      res.json({
        success: true,
        checkoutType: _aoRecurring.length > 0 ? "addon_only" : _aoCreditPacks.length > 0 ? "ai_credits_only" : "addon_only",
        message:      _aoRecurring.length > 0 ? "Add-on activé." : _aoCreditPacks.length > 0 ? "Crédits activés." : "Add-on déjà inclus.",
        // Include purchased amounts for the confirmation UI in checkout-return.html
        ..._aoTotalCredits > 0 ? { credits: _aoTotalCredits } : {},
        ..._aoRecurring.length > 0 ? { addons: _aoRecurring } : {},
      });
      return;
    }

    /* ── 2. Resolve or create Stripe customer ─────────────────────────────────
       Priority: (a) customer already attached to the intent (set by payment-intent
       endpoint when pre_register_token present — enforces 1 email = 1 customer)
       > (b) email search on payment method billing details
       > (c) pending_signups.stripe_customer_id via pre_register_token
       > (d) last resort: create new.
    ──────────────────────────────────────────────────────────────────────────── */
    let customerId: string | null = intentCustomerId;
    let customerSource: string | null = intentCustomerId ? "payment_or_setup_intent.customer" : null;
    let hasSubscriptionHistory    = false;
    const _fcPreRegisterToken = preRegisterToken || intentMeta["pre_register_token"] || "";
    const _fcUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const _fcIsPreRegisterSignup = Boolean(
      _fcPreRegisterToken && !_fcUuidPattern.test(_authenticatedOrgId || ""),
    );

    if (customerId) {
      try {
        const _fcEc = await stripe.customers.retrieve(customerId);
        if ((_fcEc as { deleted?: boolean }).deleted) {
          customerId = null;
        } else {
          const _fcPrevSubs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 1 });
          hasSubscriptionHistory = _fcPrevSubs.data.length > 0;
          logger.info({ customerId, hasSubscriptionHistory }, "[PublicBilling] finalize: using customer from intent");
        }
      } catch { customerId = null; }
    }

    if (!customerId && !_fcIsPreRegisterSignup) {
      // (b) email from payment method billing details
      const _fcPm    = await stripe.paymentMethods.retrieve(paymentMethodId!);
      const _fcEmail = _fcPm.billing_details?.email ?? null;
      if (_fcEmail) {
        const _fcExisting = await stripe.customers.list({ email: _fcEmail, limit: 5 });
        for (const _fcEc2 of _fcExisting.data) {
          if ((_fcEc2 as { deleted?: boolean }).deleted) continue;
          const _fcSubs = await stripe.subscriptions.list({ customer: _fcEc2.id, status: "all", limit: 1 });
          if (_fcSubs.data.length > 0) {
            customerId = _fcEc2.id; hasSubscriptionHistory = true;
            customerSource = "stripe_customer_email_search_with_subscription_history";
            logger.info({ customerId, email: _fcEmail }, "[PublicBilling] finalize: reusing Stripe customer (has history)");
            break;
          }
          if (!customerId) {
            customerId = _fcEc2.id;
            customerSource = "stripe_customer_email_search";
          }
        }
      }
    }

    if (_fcIsPreRegisterSignup) {
      const { ensurePendingSignupStripeCustomer } =
        await import("../services/pending-signup-stripe-customer.js");
      const resolvedSignupCustomer = await ensurePendingSignupStripeCustomer(
        stripe,
        _fcPreRegisterToken,
        paymentMethodId,
        intentCustomerId,
        _fcSellerCode,
      );
      customerId = resolvedSignupCustomer.customerId;
      customerSource = "pending_signup_after_confirmed_intent";
      hasSubscriptionHistory = resolvedSignupCustomer.hasSubscriptionHistory;
      logger.info(
        { customerId, hasSubscriptionHistory },
        "[PublicBilling] finalize: signup Customer resolved after confirmed intent",
      );
    }

    // Existing UUID organizations must recover their persistent Customer, never
    // enter the new-signup fallback below when a lookup was incomplete.
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(_authenticatedOrgId || "")) {
      const { pool: anchorPool } = await import("@workspace/db");
      const anchor = await anchorPool.query(
        `SELECT stripe_customer_id, subscription_status FROM organizations WHERE id::text = $1 LIMIT 1`, [_authenticatedOrgId]);
      const persistentCustomer = anchor.rows[0]?.stripe_customer_id;
      const endedAccount = ["canceled", "ended", "expired"].includes(anchor.rows[0]?.subscription_status);
      if ((!persistentCustomer && endedAccount) || (persistentCustomer && customerId && customerId !== persistentCustomer)) {
        logger.warn({
          event: "billing_customer_mismatch",
          orgId: _authenticatedOrgId,
          canonicalCustomerId: persistentCustomer ?? null,
          resolvedCustomerId: customerId,
          resolvedCustomerSource: customerSource,
          intentCustomerId,
          pendingSignupCustomerId: customerSource === "pending_signups.stripe_customer_id" ? customerId : null,
        }, "[PublicBilling/finalize-checkout] canonical Stripe Customer mismatch");
        res.status(409).json({ error: "billing_customer_mismatch",
          message: "Le compte de facturation nécessite une vérification. Contactez le support." });
        return;
      }
      if (persistentCustomer) customerId = persistentCustomer;
    }

    if (!customerId) {
      // (d) last resort: create new customer
      const _fcPm2   = paymentMethodId ? await stripe.paymentMethods.retrieve(paymentMethodId).catch(() => null) : null;
      const _fcEmail2 = _fcPm2?.billing_details?.email ?? null;
      const _fcOrgForMeta = intentMeta["orgId"] || intentMeta["org_id"] || _authenticatedOrgId;
      const _fcNewC = await stripe.customers.create({
        ...(_fcEmail2 ? { email: _fcEmail2 } : {}),
        payment_method: paymentMethodId!,
        invoice_settings: { default_payment_method: paymentMethodId! },
        metadata: {
          source: "checkout_payment", plan: planKey,
          ...(_fcOrgForMeta ? { orgId: _fcOrgForMeta, org_id: _fcOrgForMeta } : {}),
          ...(_fcSellerCode ? { seller_id: _fcSellerCode, seller_attribution: "ref_link" } : {}),
        },
      });
      customerId = _fcNewC.id;
      logger.warn({ customerId }, "[PublicBilling] finalize: new Stripe customer created (last resort — check for duplicates)");
    }

    // Attach payment method to resolved customer — idempotent guard to avoid 400
    // "PaymentMethod already attached" when finalize-checkout is called twice.
    const _pmInfo = await stripe.paymentMethods.retrieve(paymentMethodId!).catch(() => null);
    const _pmAlreadyOnCustomer = _pmInfo?.customer && _pmInfo.customer === customerId!;
    if (!_pmAlreadyOnCustomer) {
      await stripe.paymentMethods.attach(paymentMethodId!, { customer: customerId! }).catch((pmErr: { message?: string }) => {
        const msg = String(pmErr?.message ?? pmErr ?? "");
        if (msg.includes("already been attached") || msg.includes("already attached")) {
          logger.info({ paymentMethodId, customerId }, "[PublicBilling] finalize: PM already attached — skipping (idempotent)");
        } else {
          logger.error({ pmErr, paymentMethodId, customerId }, "[PublicBilling] finalize: PM attach failed");
        }
      });
    } else {
      logger.info({ paymentMethodId, customerId }, "[PublicBilling] finalize: PM already on customer — skipping attach (idempotent)");
    }

    // Keep the canonical billing record in sync before creating the subscription.
    // A trial checkout may create the Stripe customer before the activation
    // webhook creates the UUID organization; persistOrgData mirrors safely for
    // pre-registration IDs and writes organizations for authenticated accounts.
    const _UUID_RE_FC = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    try {
      const { persistOrgData: persistCheckoutCustomer } = await import("../services/org-data.js");
      await persistCheckoutCustomer(_authenticatedOrgId, { stripeCustomerId: customerId! });
      logger.info({ orgId: _authenticatedOrgId, customerId }, "[PublicBilling] finalize: Stripe customer linked to organization");
    } catch (customerPersistErr) {
      // Do not abandon a successful Stripe confirmation; the later subscription
      // persistence/webhook remains a recovery path, but make the gap visible.
      logger.error({ customerPersistErr, orgId: _authenticatedOrgId, customerId },
        "[PublicBilling] finalize: could not link Stripe customer to organization");
    }

    // P0 UUID anchor: when _authenticatedOrgId is email-keyed (pre-register flow),
    // the persist above writes to org_settings[email] only. Also anchor the customer ID
    // to the UUID org so ESC finds it on re-subscription without creating a duplicate.
    let _fcResolvedUuidEarly: string | null = null;
    if (!_UUID_RE_FC.test(_authenticatedOrgId) && customerId) {
      try {
        const { pool: _fcUuidEarlyPool } = await import("@workspace/db");
        const _fcUuidEarlyC = await _fcUuidEarlyPool.connect();
        try {
          const _fcUuidEarlyR = await _fcUuidEarlyC.query<{ id: string }>(
            `SELECT id::text FROM organizations WHERE lower(owner_email) = lower($1) LIMIT 1`,
            [_authenticatedOrgId]
          );
          _fcResolvedUuidEarly = _fcUuidEarlyR.rows[0]?.id ?? null;
        } finally { _fcUuidEarlyC.release(); }

        if (_fcResolvedUuidEarly) {
          const { persistOrgData: _fcPodUuidEarly } = await import("../services/org-data.js");
          await _fcPodUuidEarly(_fcResolvedUuidEarly, { stripeCustomerId: customerId! });
          logger.info({ orgId: _fcResolvedUuidEarly, customerId }, "[PublicBilling] finalize: Stripe customer anchored to UUID org (pre-register path)");
        }
      } catch (_fcUuidEarlyErr) {
        logger.warn({ _fcUuidEarlyErr, orgId: _authenticatedOrgId }, "[PublicBilling] finalize: UUID org early anchor failed (non-fatal)");
      }
    }

    /* ── Enrich Customer: merge Stripe Address Element data + pending_signups ──
       Source priority:
         • name/email   → pending_signups (signup data) > pm.billing_details
         • address      → pm.billing_details (Stripe Address Element) > pending_signups
       This guarantees 1 Customer with complete identity, billing address and locale.
    ─────────────────────────────────────────────────────────────────────────── */
    try {
      /* 1. Retrieve PM billing_details — populated by Stripe Address Element on confirm */
      const _fcPmFull = await stripe.paymentMethods.retrieve(paymentMethodId!).catch(() => null);
      const _fcPmBd   = (_fcPmFull?.billing_details ?? null) as {
        name?:    string | null;
        email?:   string | null;
        address?: { line1?: string | null; line2?: string | null; city?: string | null; postal_code?: string | null; country?: string | null; state?: string | null } | null;
      } | null;
      const _fcPmAddr = _fcPmBd?.address;

      /* 2. Load signup row (name/email/company fallback) */
      const _fcPrt2 = preRegisterToken || intentMeta["pre_register_token"] || "";
      let _fcSignupName = "";
      let _fcSignupEmail = "";
      let _fcSignupCompany = "";
      let _fcLanguage: string | null = null;
      /* Informations de facturation saisies au paiement (adresse, societe, Tax ID) : prioritaires. */
      const _fcBilling = _fcPrt2 ? await loadBillingDetailsForSignup(_fcPrt2).catch(() => null) : null;
      if (_fcPrt2) {
        const { pool: _fcEnrichPool } = await import("@workspace/db");
        const _fcEnrichC = await _fcEnrichPool.connect();
        try {
          const _fcER = await _fcEnrichC.query(
            `SELECT email, first_name, last_name, company_name, language
             FROM pending_signups WHERE token = $1 LIMIT 1`,
            [_fcPrt2]
          );
          const _fcRow = _fcER.rows[0];
          if (_fcRow) {
            _fcLanguage      = _fcRow.language ?? null;
            _fcSignupName    = `${_fcRow.first_name ?? ""} ${_fcRow.last_name ?? ""}`.trim() || _fcRow.company_name || "";
            _fcSignupEmail   = _fcRow.email || "";
            _fcSignupCompany = _fcRow.company_name || "";
          }
        } finally { _fcEnrichC.release(); }
      }

      /* 3. Merge: prefer signup for name/email, PM billing_details for address */
      const _fcFinalName    = _fcBilling?.company || _fcSignupName    || _fcPmBd?.name  || "";
      const _fcFinalEmail   = _fcSignupEmail   || _fcPmBd?.email || "";
      const _fcHasPmAddr    = !!(_fcPmAddr?.line1 && _fcPmAddr?.country);

      const _fcBillingAddr = _fcBilling ? toStripeAddress(_fcBilling) : undefined;
      const _fcUpdate: Parameters<typeof stripe.customers.update>[1] = {
        invoice_settings: { default_payment_method: paymentMethodId! },
        preferred_locales: [stripePreferredLocale(_fcLanguage)],
        ...(_fcFinalName    ? { name:        _fcFinalName    } : {}),
        ...(_fcFinalEmail   ? { email:       _fcFinalEmail   } : {}),
        ...(_fcSignupCompany ? { description: _fcSignupCompany } : {}),
        ...(_fcSellerCode ? {
          metadata: { seller_id: _fcSellerCode, seller_attribution: "ref_link" },
        } : {}),
        ...(_fcBillingAddr ? { address: _fcBillingAddr } : _fcHasPmAddr  ? {
          address: {
            line1:       _fcPmAddr!.line1  ?? "",
            line2:       _fcPmAddr!.line2  ?? undefined,
            city:        _fcPmAddr!.city   ?? "",
            postal_code: _fcPmAddr!.postal_code ?? "",
            country:     _fcPmAddr!.country ?? "",
          }
        } : {}),
      };

      await stripe.customers.update(customerId!, _fcUpdate);
      if (_fcBilling?.taxId) await ensureCustomerTaxId(stripe, customerId!, _fcBilling.taxId);
      logger.info({ customerId, hasPmAddr: _fcHasPmAddr, hasName: !!_fcFinalName },
        "[PublicBilling] finalize: customer enriched (Address Element + signup data)");

    } catch (_fcEnrichErr) {
      logger.warn({ _fcEnrichErr }, "[PublicBilling] finalize: customer enrichment non-fatal — invoice_settings only");
      await stripe.customers.update(customerId!, {
        invoice_settings: { default_payment_method: paymentMethodId! },
        preferred_locales: ["fr"],
      }).catch(() => {});
    }

    /* ── 3a/3b. Plan + add-on subscriptions — code partage avec le webhook ─────
       A-09 : le webhook setup_intent/payment_intent.succeeded cree ces memes
       abonnements (services/signup-subscription.ts) avec la meme cle
       d'idempotence ; finalize ne cree donc jamais un doublon et reprend
       l'abonnement deja cree quand le webhook est passe avant lui. */
    const planPriceId = getPlanPriceId(planKey, stripeKey);
    if (!planPriceId) {
      res.status(400).json({ error: "Plan introuvable dans Stripe." });
      return;
    }

    // #410 — l'eligibilite a l'essai est REVALIDEE au moment de finaliser (le
    // devis ou l'intent peuvent etre perimes ; l'e-mail peut porter un historique
    // chez un autre client Stripe). Un historique verifie OU une eligibilite
    // refusee => pas d'essai, facturation immediate. Jamais de jeton d'inscription
    // ranime par une session UUID perimee.
    const _trialTokenForFinalize = _UUID_RE_FC.test(_authenticatedOrgId)
      ? ""
      : preRegisterToken || intentMeta["pre_register_token"] || "";
    const _trialEligibilityReq = {
      body: { ...(body ?? {}), preRegisterToken: _trialTokenForFinalize },
      orgId: _authenticatedOrgId,
    } as unknown as Request & { orgId?: string };
    const _trialEligibleAtFinalize = await resolveTrialEligibility(_trialEligibilityReq);

    const _fcSubs = await ensureSignupSubscriptions({
      stripe,
      intentId,
      planKey,
      addons:                 addonsResolved,
      intentMeta,
      intentCreatedUnix,
      customerId:             customerId!,
      paymentMethodId:        paymentMethodId!,
      hasSubscriptionHistory: hasSubscriptionHistory || !_trialEligibleAtFinalize,
      orgRef:                 _authenticatedOrgId,
      preRegisterToken,
      sellerCode:             _fcSellerCode,
      caller:                 "finalize",
    });
    if (_fcSubs.kind === "conflict") {
      res.status(409).json({
        error:   "account_already_subscribed",
        message: "Ce compte possède déjà un abonnement actif. Connectez-vous pour gérer votre plan.",
      });
      return;
    }
    const planSubscription = _fcSubs.planSubscription;
    const addonSubscriptionId = _fcSubs.addonSubscriptionId;
    // L'abonnement peut avoir ete cree par le webhook : l'etat persiste est celui
    // de l'abonnement REEL (statut, fin d'essai), pas celui qu'une relecture de
    // l'historique du client (qui voit deja l'abonnement du webhook) laisserait deviner.
    const _fcSubTrialEnd = typeof (planSubscription as { trial_end?: number | null }).trial_end === "number"
      ? (planSubscription as { trial_end?: number | null }).trial_end as number : null;
    const grantTrial = planSubscription.status === "trialing" || (_fcSubs.grantTrial && !planSubscription.status);
    const trialEndUnix: number | undefined = _fcSubTrialEnd ?? _fcSubs.trialEndUnix;

    logger.info(
      { plan: planKey, planSubscriptionId: planSubscription.id, addonSubscriptionId, customerId },
      "[PublicBilling] finalize: subscriptions created"
    );
    // ── Persist subscription to DB immediately (don't wait for webhook delay) ──
    try {
      const { persistOrgData: _fcPod } = await import("../services/org-data.js");
      const _fcPeriodEnd = subPeriodEnd(planSubscription);
      await _fcPod(_authenticatedOrgId, {
        subscriptionStatus:   grantTrial ? "trialing" : "active",
        stripeCustomerId:     customerId!,
        stripeSubscriptionId: planSubscription.id,
        plan:                 planKey,
        // Periode deja payee : indispensable au controle d'acces (periode de
        // grace) et absente de cette ecriture jusqu'ici.
        ...(_fcPeriodEnd !== null ? { currentPeriodEnd: new Date(_fcPeriodEnd * 1000).toISOString() } : {}),
        ...(trialEndUnix !== undefined ? { trialEndsAt: new Date(trialEndUnix * 1000).toISOString() } : {}),
        // Mark trial consumed so canStartTrial stays definitively false even if
        // stripeSubscriptionId is later cleared (e.g. resource_missing reconciliation).
        trialConsumedAt: new Date().toISOString(),
      });
      logger.info({ orgId: _authenticatedOrgId, planKey }, "[PublicBilling] finalize: subscription persisted to DB");
    } catch (_fcPodErr) {
      logger.warn({ _fcPodErr }, "[PublicBilling] finalize: persistOrgData non-fatal (webhook will sync)");
    }

    // P0 UUID anchor (full billing state): for pre-register flow (_authenticatedOrgId = email)
    // all persists above went to org_settings[email]. Look up the UUID org (created by
    // activateNewSignup from the PI.succeeded webhook) and anchor the full billing state so
    // subsequent ESC calls find the canonical customer without creating a duplicate.
    if (!_UUID_RE_FC.test(_authenticatedOrgId) && customerId) {
      try {
        const _fcAnchorUuid = _fcResolvedUuidEarly ?? await (async () => {
          const { pool: _fcUuidFinalPool } = await import("@workspace/db");
          const _fcUuidFinalC = await _fcUuidFinalPool.connect();
          try {
            const _r = await _fcUuidFinalC.query<{ id: string }>(
              `SELECT id::text FROM organizations WHERE lower(owner_email) = lower($1) LIMIT 1`,
              [_authenticatedOrgId]
            );
            return _r.rows[0]?.id ?? null;
          } finally { _fcUuidFinalC.release(); }
        })();

        if (_fcAnchorUuid) {
          const { persistOrgData: _fcPodFull } = await import("../services/org-data.js");
          const _fcAnchorPeriodEnd = subPeriodEnd(planSubscription);
          await _fcPodFull(_fcAnchorUuid, {
            stripeCustomerId:     customerId!,
            stripeSubscriptionId: planSubscription.id,
            subscriptionStatus:   grantTrial ? "trialing" : "active",
            plan:                 planKey,
            trialConsumedAt:      new Date().toISOString(),
            ...(_fcAnchorPeriodEnd !== null ? { currentPeriodEnd: new Date(_fcAnchorPeriodEnd * 1000).toISOString() } : {}),
            ...(trialEndUnix !== undefined ? { trialEndsAt: new Date(trialEndUnix * 1000).toISOString() } : {}),
          });
          logger.info({ orgId: _fcAnchorUuid, customerId, planKey }, "[PublicBilling] finalize: full billing state anchored to UUID org");
        } else {
          // Cas normal du parcours d'inscription : l'activation (declenchee par
          // le webhook de l'intent) n'a pas encore cree l'organisation. L'etat
          // vient d'etre persiste sur org_settings[e-mail] ; activateNewSignup
          // le reprend sur la ligne canonique. Journalise pour que la fenetre
          // soit visible au lieu d'etre muette.
          logger.info({ orgId: _authenticatedOrgId, subscriptionId: planSubscription.id },
            "[PublicBilling] finalize: organisation canonique pas encore creee — l'activation reprendra l'etat de facturation");
        }
      } catch (_fcAnchorErr) {
        logger.warn({ _fcAnchorErr, orgId: _authenticatedOrgId }, "[PublicBilling] finalize: UUID org full anchor failed (non-fatal)");
      }
    }

    // Normalize Stripe customer metadata to canonical orgId (UUID when known, email otherwise).
    // This ensures ESC Step 3 (stripe.customers.search by metadata.orgId) finds the customer
    // on re-subscription when the org UUID is already in place.
    try {
      const _metaNormOrgId = _UUID_RE_FC.test(_authenticatedOrgId)
        ? _authenticatedOrgId
        : (_fcResolvedUuidEarly ?? _authenticatedOrgId);
      await stripe.customers.update(customerId!, {
        metadata: {
          orgId: _metaNormOrgId,
          org_id: _metaNormOrgId,
          flowpointOrgId: _metaNormOrgId,
          ...(_fcSellerCode ? { seller_id: _fcSellerCode, seller_attribution: "ref_link" } : {}),
        },
      });
      logger.info({ customerId, orgId: _metaNormOrgId }, "[PublicBilling] finalize: Stripe customer metadata normalized");
    } catch (_metaNormErr) {
      logger.warn({ _metaNormErr, customerId }, "[PublicBilling] finalize: metadata normalization non-fatal");
    }

    // ── Pre-registration: activate new user account and deliver magic link ────
    // A successful finalization must never claim that a login email was sent
    // before the account, token and delivery have all completed successfully.
    // Never activate a pending signup from an existing UUID session. This
    // also protects retries of PaymentIntents created before the producer-side
    // Customer anchor fix.
    const _fcActToken = _fcHasUuidSession ? "" : (preRegisterToken || intentMeta["pre_register_token"] || "");
    logger.info({
      step: "FC-0",
      intentId: (intentId as string)?.slice(0, 20),
      intentType,
      planKey,
      hasPreRegToken: !!_fcActToken,
      hasSessionCookie: !!_fckToken,
      authenticatedOrgId: _authenticatedOrgId?.slice(0, 30),
    }, "[FC] finalize-checkout reached activation gate");

    if (_fcActToken) {
      let _fcActivationCommitted = false;
      try {
          const { pool: _fcActPool } = await import("@workspace/db");
          const { randomBytes: _fcRb } = await import("crypto");

          // ── Step 1: Look up pending_signup ──────────────────────────────
          logger.info({ step: "FC-1" }, "[FC] step-1: querying pending_signups");
          const _fcActC0 = await _fcActPool.connect();
          let _fcSignup: Record<string, string | null> | null = null;
          // _fcPendingRow is saved outside the try so FC-1-skip can read the email
          let _fcPendingRow: Record<string, string | null> | null = null;
          try {
            const _fcActR0 = await _fcActC0.query(
              `SELECT email, first_name, last_name, company_name, country, address, city,
                      postal_code, phone, vat, seller_id, fp_lid, consumed_at, expires_at, language
               FROM pending_signups
               WHERE token = $1 AND expires_at > NOW() LIMIT 1`,
              [_fcActToken]
            );
            _fcPendingRow = _fcActR0.rows[0] ?? null;
            logger.info({
              step: "FC-1-result",
              found:    !!_fcPendingRow,
              consumed: _fcPendingRow ? !!_fcPendingRow["consumed_at"] : null,
              email:    _fcPendingRow?.["email"],
              expires:  _fcPendingRow?.["expires_at"],
            }, "[FC] step-1: pending_signup lookup result");
            _fcSignup = (_fcPendingRow && !_fcPendingRow["consumed_at"]) ? _fcPendingRow : null;
          } finally { _fcActC0.release(); }

          if (!_fcSignup) {
            // Token already consumed (webhook already activated the account) or not found.
            // The webhook should have sent the magic link email, but if it failed we must
            // re-send now so the user isn't left with a blank inbox after seeing "check your email".
            logger.info({ step: "FC-1-skip" }, "[FC] step-1: token consumed/missing — attempting email re-send");
            const _skipEmail = _fcPendingRow?.["email"] ?? null;
            if (_skipEmail) {
              // ── FC-1-skip resend: find existing valid token or mint a fresh one ──
              const _reSendC = await _fcActPool.connect();
              let _reSendOk = false;
              let _reSendEmailId: string | undefined;
              try {
                const _existTok = await _reSendC.query<{ token: string }>(
                  `SELECT token FROM magic_link_tokens
                   WHERE email = $1 AND used = FALSE AND expires_at > NOW()
                   ORDER BY expires_at DESC LIMIT 1`,
                  [_skipEmail]
                );
                let _reToken = _existTok.rows[0]?.token ?? null;
                if (!_reToken) {
                  // No valid token left — mint a fresh one
                  _reToken = _fcRb(32).toString("hex");
                  await _reSendC.query(
                    `INSERT INTO magic_link_tokens (token, email, expires_at, used)
                     VALUES ($1, $2, NOW() + INTERVAL '24 hours', FALSE)
                     ON CONFLICT (token) DO NOTHING`,
                    [_reToken, _skipEmail]
                  );
                  logger.info({ step: "FC-1-skip-new-token" }, "[FC] FC-1-skip: created fresh magic link token");
                } else {
                  logger.info({ step: "FC-1-skip-reuse-token" }, "[FC] FC-1-skip: reusing existing valid token");
                }
                const _rePubUrl = process.env["PUBLIC_URL"] || "https://app.flowpoint.pro";
                const _reMagicUrl = `${_rePubUrl}/login-verify.html?token=${_reToken}`;
                const { mailer: _reMailer } = await import("../services/mailer.js").catch(() => ({ mailer: null }));
                if (_reMailer) {
                  const _reResult = await _reMailer.sendActivationMagicLink({
                    to:           _skipEmail,
                    name:         _fcPendingRow?.["first_name"] || _skipEmail.split("@")[0],
                    plan:         planKey,
                    magicLinkUrl: _reMagicUrl,
                    isTrial:      grantTrial,
                  }).catch((e: unknown) => ({ ok: false as const, error: String(e) }));
                  _reSendOk      = !!_reResult?.ok;
                  _reSendEmailId = (_reResult as { id?: string })?.id;
                  logger.info({ step: "FC-1-skip-mail", ok: _reSendOk, emailId: _reSendEmailId, error: (_reResult as { error?: string })?.error }, "[FC] FC-1-skip: re-send result");
                } else {
                  logger.warn({ step: "FC-1-skip-no-mailer" }, "[FC] FC-1-skip: mailer unavailable");
                }
              } catch (_reSendErr) {
                logger.error({ step: "FC-1-skip-resend-err", err: (_reSendErr as Error).message }, "[FC] FC-1-skip: re-send threw");
              } finally { _reSendC.release(); }

              res.json({
                success: true,
                subscriptionId: planSubscription?.id,
                addonSubscriptionId,
                activationEmailSent: _reSendOk,
                ...(_reSendOk ? {} : { emailFailed: true }),
              });
              return;
            }
            // No email found in pending_signup row — token was never in DB (invalid)
            res.json({
              success: true,
              subscriptionId: planSubscription?.id,
              addonSubscriptionId,
              activationEmailSent: false,
              emailFailed: true,
            });
            return;
          }

          const _fcAEmail = _fcSignup["email"] ?? _authenticatedOrgId;
          const { randomUUID: _fcRandUUID } = await import("crypto");
          // `let` : l'identifiant definitif est resolu DANS la transaction, sous verrou (A-06).
          let _fcAOrgId: string = _fcRandUUID();
          logger.info({ step: "FC-2", email: _fcAEmail, newOrgId: _fcAOrgId, planKey, grantTrial, customerId }, "[FC] step-2: identifiers resolved");

          // ── Step 3: Self-heal DDL (auto-commit, outside transaction) ────
          logger.info({ step: "FC-3" }, "[FC] step-3: running DDL self-heals on isolated connection");
          {
            const _fcSelfHealC = await _fcActPool.connect();
            try {
              const _shRun = async (sql: string, label: string) => {
                try {
                  await _fcSelfHealC.query(sql);
                  logger.info({ step: "FC-3", label, ok: true }, "[FC] self-heal ok");
                } catch (e) {
                  logger.warn({ step: "FC-3", label, err: (e as Error).message, code: (e as Record<string,unknown>)["code"] }, "[FC] self-heal warn (non-fatal)");
                }
              };
              await _shRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name     TEXT`, "users.first_name");
              await _shRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name      TEXT`, "users.last_name");
              await _shRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS status         TEXT NOT NULL DEFAULT 'pending'`, "users.status");
              await _shRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE`, "users.email_verified");
              await _shRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at     TIMESTAMPTZ DEFAULT NOW()`, "users.updated_at");
              await _shRun(`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`, "orgs.updated_at");
              // CRITICAL: ON CONFLICT (email) requires a UNIQUE index.
              // CREATE TABLE IF NOT EXISTS is a no-op on existing tables, so the inline
              // CONSTRAINT is never retroactively applied to pre-existing tables.
              await _shRun(`CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email)`, "users_email_unique");
            } finally { _fcSelfHealC.release(); }
          }

          // ── Step 4: Activation transaction ──────────────────────────────
          logger.info({ step: "FC-4", email: _fcAEmail, orgId: _fcAOrgId, planKey, customerId }, "[FC] step-4: BEGIN activation transaction");
          const _fcActTxC = await _fcActPool.connect();
          try {
            await _fcActTxC.query("BEGIN");

            // A-06 — serialiser avec le webhook (activateNewSignup) et les autres
            // appels finalize pour ce meme e-mail, relire le jeton sous verrou, puis
            // REUTILISER l'organisation deja creee par l'autre chemin au lieu d'en
            // generer une seconde (un randomUUID systematique donnait deux orgs).
            await lockSignupEmail(_fcActTxC, String(_fcAEmail));
            const _fcLocked = await lockPendingSignup(_fcActTxC, _fcActToken);
            const _fcResolved = await resolveOwnerOrgId(_fcActTxC, String(_fcAEmail), _fcAOrgId);
            if (_fcResolved.reused) {
              logger.info({ step: "FC-4-reuse", orgId: _fcResolved.orgId, alreadyConsumed: _fcLocked.consumed },
                "[FC] organisation existante reutilisee pour ce proprietaire (activation concurrente / deja faite)");
              _fcAOrgId = _fcResolved.orgId;
            }

            // 4a — upsert user
            logger.info({ step: "FC-4a", email: _fcAEmail }, "[FC] step-4a: INSERT INTO users");
            const _fcNewUserId = _fcRandUUID();
            const _fcUsr = await _fcActTxC.query<{ id: string }>(
              `INSERT INTO users (id, email, first_name, last_name, auth_provider, email_verified, status)
               VALUES ($4,$1,$2,$3,'magic_link',TRUE,'active')
               ON CONFLICT (email) DO UPDATE
                 SET status='active', email_verified=TRUE,
                     first_name=COALESCE(EXCLUDED.first_name,users.first_name), updated_at=NOW()
               RETURNING id`,
              [_fcAEmail, _fcSignup["first_name"] ?? "", _fcSignup["last_name"] ?? "", _fcNewUserId]
            );
            const _fcUserId = _fcUsr.rows[0]?.id;
            logger.info({ step: "FC-4a-ok", userId: _fcUserId }, "[FC] step-4a: user upserted");
            if (!_fcUserId) throw new Error("upsert user returned no id for " + _fcAEmail);

            // 4b — upsert organization
            logger.info({ step: "FC-4b", orgId: _fcAOrgId }, "[FC] step-4b: INSERT INTO organizations");
            // Seller attribution was already validated and stored on pending_signups.
            // Carry it into the canonical organization here as well as in the webhook
            // path, because finalize-checkout can activate the account before the
            // payment webhook is delivered.
            const _fcSellerId = _fcSignup["seller_id"] ?? null;
            // Conversion B: the lead id is copied in the same transaction that consumes
            // the pending signup, so it survives the pending row's cleanup. First wins.
            const _fcFpLid = normalizeFpLid(_fcSignup["fp_lid"]);
            await _fcActTxC.query(
              `INSERT INTO organizations
                 (id,name,slug,owner_user_id,status,plan,subscription_status,owner_email,stripe_customer_id,
                  stripe_subscription_id,trial_consumed_at,trial_ends_at,seller_id,fp_lid)
               VALUES($1,$2,$3,$4,'active',$5,$6,$7,$8,$9,$10,$11,$12,$13)
               ON CONFLICT (id) DO UPDATE
                 SET status='active', plan=EXCLUDED.plan, subscription_status=EXCLUDED.subscription_status,
                     stripe_customer_id=COALESCE(EXCLUDED.stripe_customer_id,organizations.stripe_customer_id),
                      seller_id=COALESCE(organizations.seller_id,EXCLUDED.seller_id),
                     fp_lid=COALESCE(organizations.fp_lid,EXCLUDED.fp_lid),
                     stripe_subscription_id=COALESCE(EXCLUDED.stripe_subscription_id,organizations.stripe_subscription_id),
                     trial_consumed_at=COALESCE(organizations.trial_consumed_at,EXCLUDED.trial_consumed_at),
                     updated_at=NOW()`,
              [
                // Formulaire à quatre champs : sans société, nom neutre localisé et slug opaque
                // (jamais l'e-mail personnel dans un nom ou une URL publics).
                _fcAOrgId, String(_fcSignup["company_name"] ?? "").trim() || defaultOrganizationName(_fcSignup["language"]),
                String(_fcSignup["company_name"] ?? "").trim()
                  ? _fcAOrgId.replace(/[^a-z0-9]/gi,"-").toLowerCase().slice(0,60)
                  : `org-${String(_fcAOrgId).slice(0, 8)}`,
                _fcUserId, planKey, grantTrial ? "trialing" : "active",
                _fcAEmail, customerId ?? null,
                // L'abonnement existe deja (cree plus haut) : il est inscrit dans la
                // MEME transaction que l'organisation, sans dependre de l'ancrage
                // non fatal ci-dessous (qui echouait sous pool sature, banc A-09 x12).
                planSubscription?.id ?? null,
                grantTrial ? new Date().toISOString() : null,
                trialEndUnix !== undefined ? new Date(trialEndUnix * 1000).toISOString() : null,
                 _fcSellerId,
                _fcFpLid,
              ]
            );
            logger.info({ step: "FC-4b-ok" }, "[FC] step-4b: organization upserted");

            // 4c — upsert membership
            logger.info({ step: "FC-4c" }, "[FC] step-4c: INSERT INTO organization_members");
            await _fcActTxC.query(
              `INSERT INTO organization_members (organization_id,user_id,role,status)
               VALUES($1,$2,'owner','active')
               ON CONFLICT(organization_id,user_id) DO UPDATE SET status='active',role='owner',updated_at=NOW()`,
              [_fcAOrgId, _fcUserId]
            );
            // Langue d'inscription -> user_prefs / organizations, sans écraser un choix existant.
            await applySignupLanguage(_fcActTxC, { orgId: _fcAOrgId, language: _fcSignup["language"] });
            await applySignupBillingDetails(_fcActTxC, { orgId: _fcAOrgId, token: preRegisterToken || intentMeta["pre_register_token"] || null });
            logger.info({ step: "FC-4c-ok" }, "[FC] step-4c: organization_members upserted");

            // 4d — consume pending_signup token
            logger.info({ step: "FC-4d" }, "[FC] step-4d: UPDATE pending_signups SET consumed_at");
            await _fcActTxC.query(
              `UPDATE pending_signups SET consumed_at=NOW() WHERE token=$1 AND consumed_at IS NULL`,
              [_fcActToken]
            );
            logger.info({ step: "FC-4d-ok" }, "[FC] step-4d: pending_signup consumed");

            // 4e — commit
            logger.info({ step: "FC-4e" }, "[FC] step-4e: COMMIT");
            await _fcActTxC.query("COMMIT");
            _fcActivationCommitted = true;
            logger.info({ step: "FC-4-COMMITTED", orgId: _fcAOrgId, userId: _fcUserId, plan: planKey }, "[FC] TRANSACTION COMMITTED — user + org activated");

            // ── Ancrage canonique de l'abonnement ────────────────────────────
            // L'organisation vient d'etre creee ICI, c'est-a-dire APRES que
            // l'abonnement Stripe a ete cree et persiste plus haut. L'ancrage
            // tente plus tot ne trouvait donc aucune organisation (mesure : 0
            // ancrage reussi) et `organizations` restait sans
            // stripe_subscription_id ni current_period_end : l'etat n'existait
            // que sur org_settings[e-mail], la ligne legacy. Un paiement
            // reussi laissait ainsi l'organisation sans abonnement canonique,
            // et les droits ne tenaient qu'a la completion de lecture.
            //
            // On ancre maintenant, une fois l'organisation committee. Aucune
            // creation : l'organisation et l'utilisateur existent deja.
            if (planSubscription?.id) {
              try {
                const _fcAnchorPeriod = subPeriodEnd(planSubscription);
                const { persistOrgData: _fcPodAnchor } = await import("../services/org-data.js");
                // Ancrage rejoue (3 essais, 300/600 ms) : sous forte charge, le pool de
                // connexions peut expirer (« timeout exceeded when trying to connect »)
                // et l'ancrage, non fatal, laissait l'organisation sans abonnement
                // canonique alors que le webhook, voyant le jeton consomme, ne la
                // repare pas (course reproduite par trial-subscription-webhook-db).
                const _fcAnchorFields = {
                  plan:                 planKey,
                  subscriptionStatus:   grantTrial ? "trialing" : "active",
                  stripeSubscriptionId: planSubscription.id,
                  ...(customerId ? { stripeCustomerId: customerId } : {}),
                  ...(trialEndUnix !== undefined ? { trialEndsAt: new Date(trialEndUnix * 1000).toISOString() } : {}),
                  trialConsumedAt:      new Date().toISOString(),
                  ...(_fcAnchorPeriod !== null ? { currentPeriodEnd: new Date(_fcAnchorPeriod * 1000).toISOString() } : {}),
                };
                for (let _fcTry = 1; ; _fcTry++) {
                  try {
                    await _fcPodAnchor(_fcAOrgId, _fcAnchorFields);
                    break;
                  } catch (_fcRetryErr) {
                    if (_fcTry >= 3) throw _fcRetryErr;
                    await new Promise((r) => setTimeout(r, 300 * _fcTry));
                  }
                }
                logger.info({ step: "FC-4f-ok", orgId: _fcAOrgId, subscriptionId: planSubscription.id },
                  "[FC] abonnement ancre sur la ligne canonique organizations");
              } catch (_fcAnchorErr) {
                // ERROR et non warn : sans cet ancrage, l'organisation reste
                // sans abonnement canonique, ce qui est le defaut a empecher.
                logger.error({ _fcAnchorErr, orgId: _fcAOrgId },
                  "[FC] ancrage canonique de l'abonnement IMPOSSIBLE — organisation sans abonnement canonique");
              }
            }

            // ── Step 4f: Propagate signup contact/address into org_settings ──
            // (non-fatal — profile data only, never billing data). Without this,
            // accounts activated via finalize-checkout (webhook lost/slow) never
            // see their signup address in Workspace/Settings/Localisation.
            try {
              const { upsertOrgSettings: _fcUpsertOs, loadOrgSettings: _fcLoadOs } = await import("../services/org-settings.js");
              const _fcOsExisting = await _fcLoadOs(_fcAOrgId).catch(() => null);
              const _fcHasAddr = !!(_fcSignup["address"] || _fcSignup["city"] || _fcSignup["country"] || _fcSignup["phone"]);
              if (!_fcOsExisting) {
                await _fcUpsertOs(_fcAOrgId, {
                  email:              _fcAEmail,
                  orgName:            String(_fcSignup["company_name"] ?? "").trim() || defaultOrganizationName(_fcSignup["language"]),
                  language:           normalizeSignupLanguage(_fcSignup["language"]),
                  firstName:          _fcSignup["first_name"]   ?? "",
                  lastName:           _fcSignup["last_name"]    ?? "",
                  country:            _fcSignup["country"]      ?? null,
                  city:               _fcSignup["city"]         ?? null,
                  address:            _fcSignup["address"]      ?? null,
                  postalCode:         _fcSignup["postal_code"]  ?? null,
                  phone:              _fcSignup["phone"]        ?? null,
                  vat:                _fcSignup["vat"]          ?? null,
                  locationConfigured: !!(_fcSignup["city"] || _fcSignup["address"]),
                  locationSource:     "manual",
                });
                logger.info({ step: "FC-4f", orgId: _fcAOrgId }, "[FC] step-4f: org_settings profile row created from signup data");
              } else if (_fcHasAddr && !_fcOsExisting.address && !_fcOsExisting.city) {
                // Existing profile row without any address — fill the missing
                // contact fields from the signup form (never overwrite values).
                await _fcUpsertOs(_fcAOrgId, {
                  country:            _fcOsExisting.country    ?? _fcSignup["country"]     ?? null,
                  city:               _fcSignup["city"]        ?? null,
                  address:            _fcSignup["address"]     ?? null,
                  postalCode:         _fcOsExisting.postalCode ?? _fcSignup["postal_code"] ?? null,
                  phone:              _fcOsExisting.phone      ?? _fcSignup["phone"]       ?? null,
                  locationConfigured: !!(_fcSignup["city"] || _fcSignup["address"]),
                  locationSource:     "manual",
                });
                logger.info({ step: "FC-4f", orgId: _fcAOrgId }, "[FC] step-4f: org_settings address self-healed from signup data");
              }
            } catch (_fcOsErr) {
              logger.warn({ step: "FC-4f", err: (_fcOsErr as Error).message }, "[FC] step-4f: org_settings propagation failed (non-fatal)");
            }

          } catch (_fcActErr) {
            await _fcActTxC.query("ROLLBACK").catch(() => {});
            // Log the full PostgreSQL error so we can identify the exact failing statement
            const _pge = _fcActErr as Record<string, unknown>;
            logger.error({
              step:       "FC-4-FAIL",
              message:    _pge?.["message"],
              code:       _pge?.["code"],
              detail:     _pge?.["detail"],
              hint:       _pge?.["hint"],
              constraint: _pge?.["constraint"],
              table:      _pge?.["table"],
              column:     _pge?.["column"],
              schema:     _pge?.["schema"],
              where:      _pge?.["where"],
              routine:    _pge?.["routine"],
              position:   _pge?.["position"],
            }, "[FC] TRANSACTION ROLLED BACK — full PG error above");
            throw _fcActErr;
          } finally { _fcActTxC.release(); }

          // ── ML-1: Generate magic link token ─────────────────────────────
          logger.info({ step: "ML-1", email: _fcAEmail }, "[ML] step-1: generating magic link token (randomBytes 32)");
          const _fcMagicToken = _fcRb(32).toString("hex");

          // ── ML-2: Insert token into DB ────────────────────────────────────
          logger.info({ step: "ML-2", email: _fcAEmail }, "[ML] step-2: inserting magic_link_token into DB");
          const _fcTokC = await _fcActPool.connect();
          let _mlTokInserted = false;
          try {
            const _mlTokR = await _fcTokC.query<{ token: string }>(
              `INSERT INTO magic_link_tokens(token,email,expires_at,used)
               VALUES($1,$2,NOW()+INTERVAL '24 hours',FALSE) ON CONFLICT(token) DO NOTHING RETURNING token`,
              [_fcMagicToken, _fcAEmail]
            );
            _mlTokInserted = (_mlTokR.rowCount ?? 0) > 0;
            logger.info({ step: "ML-2-ok", inserted: _mlTokInserted }, "[ML] step-2: magic_link_token DB result");
          } finally { _fcTokC.release(); }

          // ── ML-5: Compose magic link URL (logged before ML-3 for clarity) ─
          const _fcPubUrl = process.env["PUBLIC_URL"] || "https://app.flowpoint.pro";
          const _fcMagicLinkUrl = `${_fcPubUrl}/login-verify.html?token=${_fcMagicToken}`;
          logger.info({ step: "ML-5", urlDomain: _fcPubUrl, path: "/login-verify.html" }, "[ML] step-5: magic link URL composed");

          // ── ML-2.5: Resend suppression-list pre-check ─────────────────────
          // A hard bounce auto-adds the address to Resend's suppression list.
          // Any subsequent send attempt is silently dropped by Resend — the SDK
          // returns ok:true with an emailId but the email is never delivered.
          // Check BEFORE calling the mailer so we can return emailFailed:true
          // immediately (and show the "connect directly" UI) instead of falsely
          // claiming the link was sent.
          const _resendKeyChk = process.env["RESEND_API_KEY"];
          if (_resendKeyChk) {
            try {
              const _supResp = await fetchBorne(
                `https://api.resend.com/suppressions/${encodeURIComponent(_fcAEmail)}`,
                { headers: { Authorization: `Bearer ${_resendKeyChk}` } }
              , DELAIS.courriel);
              if (_supResp.ok) {
                const _supData = await _supResp.json() as { email?: string; origin?: string };
                if (_supData?.email) {
                  // Address is suppressed — sending would be silently ignored
                  logger.warn({
                    step: "ML-2.5-SUPPRESSED",
                    email: _fcAEmail,
                    origin: _supData.origin,
                  }, "[ML] step-2.5: email suppressed — delivery impossible, returning emailFailed");
                  res.json({
                    success: true,
                    subscriptionId: planSubscription?.id,
                    addonSubscriptionId,
                    activationEmailSent: false,
                    emailFailed: true,
                    emailFailReason: "suppressed",
                  });
                  return;
                }
                // 200 with email field present → suppressed; 404 → not suppressed (good)
                logger.info({ step: "ML-2.5-OK", email: _fcAEmail }, "[ML] step-2.5: address not suppressed");
              }
              // Non-200 response or network error → proceed anyway (suppress check is best-effort)
            } catch (_supErr) {
              logger.warn({
                step: "ML-2.5-ERR",
                err: (_supErr as Error).message,
              }, "[ML] step-2.5: suppression check failed (non-fatal, proceeding with send)");
            }
          }

          // ── ML-3 / ML-4 ──────────────────────────────────────────────────
          // Always send the activation magic link immediately — for both trial
          // and non-trial signups.  The trial template (isTrial=true) already
          // carries the right subject / eyebrow badge ("Essai gratuit 14 jours").
          // Delegating to a Stripe webhook (sendTrialStartedOnce) was unreliable:
          // any webhook delay or failure left the user with a "Vérifiez vos emails"
          // message and an empty inbox.

          // ── ML-3: Call mailer — log transport type before the call ────────
          const _mlTransport = process.env["RESEND_API_KEY"]
            ? "resend-sdk"
            : (process.env["SMTP_HOST"] ? `smtp:${process.env["SMTP_HOST"]}` : "none");
          logger.info({ step: "ML-3", email: _fcAEmail, transport: _mlTransport, isTrial: grantTrial }, "[ML] step-3: calling sendActivationMagicLink");
          const { mailer: _fcMailer } = await import("../services/mailer.js").catch(() => ({ mailer: null }));
          if (!_fcMailer) {
            throw new Error("Activation email service unavailable");
          }
          const _fcMailResult = await _fcMailer.sendActivationMagicLink({
              to:           _fcAEmail,
              name:         _fcSignup["first_name"] || _fcAEmail.split("@")[0],
              plan:         planKey,
              magicLinkUrl: _fcMagicLinkUrl,
              isTrial:      grantTrial,
          });

          // ── ML-4: Mailer response — log everything ────────────────────────
          logger.info({
            step:      "ML-4",
            ok:        _fcMailResult?.ok,
            emailId:   _fcMailResult?.id,
            error:     _fcMailResult?.error,
            transport: _mlTransport,
            to:        _fcAEmail,
          }, "[ML] step-4: sendActivationMagicLink response");

          if (!_fcMailResult?.ok) {
            logger.warn({ step: "ML-4-FAIL", email: _fcAEmail, error: _fcMailResult?.error, transport: _mlTransport }, "[ML] step-4: FAIL — activation email not delivered");
            res.json({
              success: true,
              subscriptionId: planSubscription.id,
              addonSubscriptionId,
              activationEmailSent: false,
              emailFailed: true,
            });
            return;
          }
          logger.info({ step: "ML-4-OK", emailId: _fcMailResult?.id, to: _fcAEmail }, "[ML] step-4: OK — activation email accepted by transport");

      } catch (_fcActTopErr) {
        logger.error({ step: "FC-TOP-FAIL", err: (_fcActTopErr as Error)?.message }, "[FC] top-level activation catch");
        if (_fcActivationCommitted) {
          res.json({
            success: true,
            subscriptionId: planSubscription.id ?? undefined,
            addonSubscriptionId,
            activationEmailSent: false,
            emailFailed: true,
          });
        } else {
          res.status(502).json({
            error: "Votre paiement est confirmé, mais l'activation du compte a échoué. Contactez le support.",
            code: "activation_failed",
          });
        }
        return;
      }
    }
    res.json({ success: true, subscriptionId: planSubscription.id, addonSubscriptionId, activationEmailSent: true });
  } catch (err) {
    logger.error({ err }, "[PublicBilling] finalize-checkout failed");
    res.status(500).json({ error: "Erreur lors de la finalisation." });
  }
});

export default router;
