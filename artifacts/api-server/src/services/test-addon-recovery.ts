/**
 * Temporary certification recovery, exclusively on the attested Render FRA TEST
 * service. The original verified €12 payment pays the first month. A hosted
 * setup session only obtains consent for a new payment method; no second charge.
 * An old automatic checkout attempt must be quiescent before the one-shot repair.
 */
import type Stripe from "stripe";
import { pool } from "@workspace/db";
import { isRenderTestRuntime } from "../lib/render-test-config.js";
import { loadBillingContext } from "./billing-context.js";
import {
  AddonReconciliationError, addonQuoteFingerprint, readIntentAddons,
  verifyStandaloneAddonPayment, reconcileStandaloneAddonPayment,
} from "./standalone-addon-reconciliation.js";
import { claimSubscriptionCreation, settleSubscriptionClaim, subscriptionAttemptKey } from "./checkout-subscription-claim.js";
import type { StripeClient } from "./signup-subscription.js";

export const RECOVERY_BASE = "https://flowpoint-test-fra.onrender.com";
const KEY = "seoContentDecayRadar";
const SOURCE = "test_radar_recovery";
const AMOUNT = 1200;
// Automatic creation stops at 23h. Do not race a historical provider request,
// nor reuse its possibly expired idempotency key with a different card.
const QUIESCENT_SECONDS = 25 * 3600;
const MONTH_SECONDS = 30 * 86400;
const id = (v: string | { id: string } | null | undefined) => typeof v === "string" ? v : v?.id ?? null;

export function recoveryEnabled(e: NodeJS.ProcessEnv, stripeKey: string): boolean {
  return isRenderTestRuntime(e) && e.RENDER_SERVICE_NAME === "flowpoint-test-fra" &&
    e.RENDER_EXTERNAL_HOSTNAME === "flowpoint-test-fra.onrender.com" &&
    e.NODE_ENV === "test" && e.STRIPE_TEST_MODE === "true" &&
    e.RENDER_GIT_BRANCH?.startsWith("claude/candidate-beta2-consolidated") === true &&
    stripeKey.startsWith("sk_test_") && e.STRIPE_TEST_PUBLISHABLE_KEY?.startsWith("pk_test_") === true &&
    !["STRIPE_SECRET_KEY", "STRIPE_LIVE_API_KEY", "STRIPE_PUBLISHABLE_KEY", "PUBLIC_STRIPE_API_KEY",
      "STRIPE_TEST_KEY", "STRIPE_TEST_SECRET_KEY", "STRIPE_TEST_PUBLISHABLE_KEY"]
      .some(k => /^(sk|rk|pk)_live_/.test(e[k]?.trim() ?? ""));
}

function requireFact(ok: unknown, code: string, status = 409): asserts ok {
  if (!ok) throw new AddonReconciliationError(code, status);
}
type Args = { stripe: StripeClient; stripeKey: string; orgId: string };
type Verified = Awaited<ReturnType<typeof verifyStandaloneAddonPayment>>;
type Selection = { verified: Verified; priceId: string; prior?: Stripe.Subscription; eligibleAt: number };
function assertTest(args: Args) {
  requireFact(recoveryEnabled(process.env, args.stripeKey), "recovery_unavailable", 404);
}

/** No externally supplied intent ID. Find exactly one original eligible purchase
 * on the authenticated organization's canonical Stripe customer, or stop. */
async function selectPayment(args: Args): Promise<Selection | null> {
  assertTest(args);
  const ctx = await loadBillingContext(args.orgId);
  if (!ctx.stripeCustomerId) return null;
  const now = Math.floor(Date.now()/1000);
  const found: Stripe.ApiList<Stripe.PaymentIntent> = await args.stripe.paymentIntents.list({
    customer: ctx.stripeCustomerId, created: { gte: now - MONTH_SECONDS }, limit: 100,
  });
  requireFact(!found.has_more, "recovery_payment_list_incomplete");
  const candidates = found.data.filter(pi => {
    const md = pi.metadata ?? {};
    if (pi.status !== "succeeded" || md.source !== "checkout_payment" ||
        md.flowpoint_cart !== "true" || (md.plan ?? "") !== "" || md.pre_register_token) return false;
    // Unreadable carts must not be silently treated as absence of another Radar purchase.
    return Boolean(readIntentAddons(md)[KEY]);
  });
  if (!candidates.length) return null;
  requireFact(candidates.length === 1, "recovery_multiple_payments");
  const candidate = candidates[0]!;
  const verified = await verifyStandaloneAddonPayment({ ...args, intentId: candidate.id });
  const lines = verified.quote.lines;
  requireFact(verified.pi.livemode === false && verified.pi.amount_received === AMOUNT &&
    Object.keys(verified.addons).length === 1 && verified.addons[KEY] === 1 &&
    lines.length === 1 && lines[0]?.key === KEY && lines[0].interval === "month" &&
    !lines[0].includedInPlan && lines[0].billedToday && lines[0].quantity === 1 &&
    lines[0].unitAmountMinor === AMOUNT && verified.renewal > now + 600,
    "recovery_not_exact_radar_payment");
  const priceId = lines[0].priceId;
  const subs: Stripe.ApiList<Stripe.Subscription> = await args.stripe.subscriptions.list({
    customer: verified.customerId, status: "all", limit: 100, expand: ["data.items.data.price"],
  });
  requireFact(!subs.has_more && subs.data.every(s => !s.items?.has_more), "recovery_subscription_list_incomplete");
  const related = subs.data.filter(s => s.metadata?.origin_intent === candidate.id);
  requireFact(related.length <= 1, "recovery_duplicate_renewal");
  const prior = related[0];
  const competing = subs.data.some(s => s.id !== prior?.id &&
    !["canceled", "incomplete_expired"].includes(s.status) &&
    s.items?.data.some(item => id(item.price) === priceId));
  requireFact(!competing, "recovery_other_radar_subscription");
  if (prior) {
    requireFact(prior.livemode === false && id(prior.customer) === verified.customerId &&
      prior.metadata?.addonSub === "true" && prior.metadata.orgId === args.orgId &&
      prior.metadata.org_id === args.orgId && prior.status === "trialing" &&
      prior.trial_end === verified.renewal && !prior.cancel_at_period_end &&
      (!prior.cancel_at || prior.cancel_at >= verified.renewal) &&
      prior.items.data.length === 1 && id(prior.items.data[0]?.price) === priceId &&
      (prior.items.data[0]?.quantity ?? 1) === 1, "recovery_existing_renewal_unconfirmed");
  }
  return { verified, priceId, prior, eligibleAt: verified.pi.created + QUIESCENT_SECONDS };
}

function nowSeconds() { return Math.floor(Date.now()/1000); }

/** Only redacted facts leave the server. No intent, customer, method, or org IDs. */
export async function inspectRadarRecovery(args: Args) {
  const selected = await selectPayment(args);
  if (!selected) return { status: "no_payment" as const };
  return {
    status: selected.prior ? "renewal_found" as const :
      selected.eligibleAt > nowSeconds() ? "wait" as const : "setup_required" as const,
    amountMinor: AMOUNT, renewalAt: selected.verified.renewal,
    eligibleAt: selected.eligibleAt,
  };
}

function setupMetadata(orgId: string, v: Verified): Record<string, string> {
  return { source: SOURCE, org_id: orgId, orgId, origin_intent: v.pi.id, quote_fingerprint: addonQuoteFingerprint(v.quote) };
}
function exactMetadata(actual: Stripe.Metadata | null | undefined, expected: Record<string, string>) {
  return !!actual && Object.entries(expected).every(([k,v]) => actual[k] === v);
}
function available(s: Selection | null): asserts s is Selection {
  requireFact(s, "recovery_payment_not_found", 404);
}
async function checkPrice(args: Args, selection: Selection) {
  const price: Stripe.Price = await args.stripe.prices.retrieve(selection.priceId);
  requireFact(price.id === selection.priceId && price.active && price.livemode === false &&
    price.currency === "eur" && price.unit_amount === AMOUNT &&
    price.recurring?.interval === "month" && price.recurring.interval_count === 1,
    "recovery_price_mismatch");
}

/** Provider setup only, not a payment session and no subscription creation. */
export async function startRadarRecovery(args: Args) {
  const selection = await selectPayment(args);
  available(selection);
  requireFact(!selection.prior, "recovery_renewal_already_exists");
  requireFact(nowSeconds() >= selection.eligibleAt, "recovery_wait_for_original_attempt");
  await checkPrice(args, selection);
  const md = setupMetadata(args.orgId, selection.verified);
  const session: Stripe.Checkout.Session = await args.stripe.checkout.sessions.create({
    mode: "setup", currency: "eur", customer: selection.verified.customerId, payment_method_types: ["card"],
    metadata: md, setup_intent_data: { metadata: md },
    success_url: RECOVERY_BASE + "/addon-recovery.html?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: RECOVERY_BASE + "/addon-recovery.html",
  });
  requireFact(session.id.startsWith("cs_test_") && session.livemode === false &&
    session.mode === "setup" && session.url?.startsWith("https://checkout.stripe.com/"),
    "recovery_setup_session_unconfirmed", 503);
  return { url: session.url };
}

/** The repair is one-shot. A provider failure or lost database acknowledgement
 * requires operator review rather than another creation with an expired key.
 * PRIVILEGIE VOLONTAIRE: the backend-only checkout claim table has no tenant
 * policies; all claims are derived from the verified original Stripe payment.
 */
export async function completeRadarRecovery(args: Args, sessionId?: string) {
  let selected = await selectPayment(args);
  available(selected);
  if (selected.prior) {
    await reconcileStandaloneAddonPayment({ ...args, intentId: selected.verified.pi.id }, selected.verified);
    return { status: "verified" as const, amountMinor: AMOUNT, renewalAt: selected.verified.renewal };
  }
  requireFact(nowSeconds() >= selected.eligibleAt, "recovery_wait_for_original_attempt");
  requireFact(typeof sessionId === "string" && /^cs_test_[a-zA-Z0-9_]{8,250}$/.test(sessionId), "recovery_setup_required");
  const session: Stripe.Checkout.Session = await args.stripe.checkout.sessions.retrieve(sessionId);
  const md = setupMetadata(args.orgId, selected.verified);
  requireFact(session.id === sessionId && session.livemode === false && session.mode === "setup" &&
    session.status === "complete" && id(session.customer) === selected.verified.customerId &&
    exactMetadata(session.metadata, md) && session.created >= selected.eligibleAt &&
    nowSeconds() - session.created < 24*3600, "recovery_setup_session_unverified");
  const setupId = id(session.setup_intent);
  requireFact(setupId, "recovery_setup_intent_missing");
  const setup: Stripe.SetupIntent = await args.stripe.setupIntents.retrieve(setupId);
  const methodId = id(setup.payment_method);
  requireFact(setup.id === setupId && setup.livemode === false && setup.status === "succeeded" &&
    setup.usage === "off_session" && id(setup.customer) === selected.verified.customerId &&
    exactMetadata(setup.metadata, md) && methodId, "recovery_setup_intent_unverified");
  const method: Stripe.PaymentMethod = await args.stripe.paymentMethods.retrieve(methodId);
  requireFact(method.id === methodId && method.livemode === false && method.type === "card" &&
    id(method.customer) === selected.verified.customerId, "recovery_payment_method_unverified");
  await checkPrice(args, selected);

  const intentId = selected.verified.pi.id;
  const attemptKey = subscriptionAttemptKey({ scope: SOURCE, intentId, plan: "addon_only", priceId: selected.priceId + ":1" });
  // An old claim with a recorded subscription that cannot be found, or a
  // currently held lease, needs human reconciliation. Do not mask DB failures.
  const conflicting = await pool.query(
    "SELECT 1 FROM checkout_subscription_claims WHERE intent_id = $1 AND (subscription_id IS NOT NULL OR claim_expires_at > NOW()) LIMIT 1",
    [intentId],
  );
  requireFact(conflicting.rows.length === 0, "recovery_claim_needs_review");
  const claim = await claimSubscriptionCreation(pool, { attemptKey, intentId, plan: "addon_only",
    priceId: selected.priceId + ":1", orgRef: args.orgId });
  // No fallback, takeover, lease release, or re-creation for this repair.
  requireFact(claim.role === "owner", "recovery_claim_needs_review");
  // Repeat provider facts after claiming, immediately before the only mutation.
  selected = await selectPayment(args);
  available(selected);
  requireFact(selected.verified.pi.id === intentId && exactMetadata(md, setupMetadata(args.orgId, selected.verified)),
    "recovery_payment_changed");
  if (selected.prior) {
    const winner = await settleSubscriptionClaim(pool, attemptKey, selected.prior.id);
    requireFact(winner === selected.prior.id, "recovery_claim_needs_review");
  } else {
    await checkPrice(args, selected);
    requireFact(selected.verified.renewal > nowSeconds() + 600, "recovery_prepaid_period_expired");
    const sub: Stripe.Subscription = await args.stripe.subscriptions.create({
      customer: selected.verified.customerId, items: [{ price: selected.priceId, quantity: 1 }],
      trial_end: selected.verified.renewal, default_payment_method: methodId,
      trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
      metadata: { addonSub: "true", addons: JSON.stringify({ [KEY]: 1 }),
        source: "checkout_payment_addons", origin_intent: intentId, flowpoint_cart: "true",
        org_id: args.orgId, orgId: args.orgId, recovery: SOURCE },
    }, { idempotencyKey: attemptKey });
    // Record the Stripe object even if the following verification fails. Never
    // settle a successful claim without the exact provider ID.
    requireFact(typeof sub.id === "string" && sub.id.startsWith("sub_"), "recovery_subscription_unconfirmed");
    const winner = await settleSubscriptionClaim(pool, attemptKey, sub.id);
    requireFact(winner === sub.id, "recovery_claim_needs_review");
  }
  const confirmed = await selectPayment(args);
  available(confirmed);
  requireFact(confirmed.verified.pi.id === intentId && confirmed.prior, "recovery_subscription_unconfirmed");
  await reconcileStandaloneAddonPayment({ ...args, intentId }, confirmed.verified);
  return { status: "verified" as const, amountMinor: AMOUNT, renewalAt: confirmed.verified.renewal };
}
