/**
 * Standalone PaymentElement add-on purchases. Both the authenticated return and
 * the signed webhook call this service. The browser never supplies the basket.
 * Stripe handles renewal only; the verified PaymentIntent paid the first month.
 */
import type Stripe from "stripe";
import { createHash } from "node:crypto";
import { ADDON_DEFINITIONS, getAddonPriceId } from "../lib/plans.js";
import { createBillingQuote, type BillingQuote } from "./billing-quote.js";
import { loadBillingContext } from "./billing-context.js";
import { createSubscriptionForAttempt, type AddonsMap, type StripeClient } from "./signup-subscription.js";
import { activateAddon } from "./addons-service.js";
import { logger } from "../lib/logger.js";

const MONTH_SECONDS = 30 * 86400;
// Stripe may prune idempotency keys after 24 hours. Never blindly create an
// old subscription if a local claim was lost; send it for manual reconciliation.
const SAFE_CREATE_SECONDS = 23 * 3600;

export class AddonReconciliationError extends Error {
  constructor(readonly code: string, readonly status: number = 422) {
    super(code);
    this.name = "AddonReconciliationError";
  }
}

function requireFact(ok: unknown, code: string, status = 422): asserts ok {
  if (!ok) throw new AddonReconciliationError(code, status);
}

function id(value: string | { id: string } | null | undefined): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

export function readIntentAddons(metadata: Record<string, string>): AddonsMap {
  let parsed: unknown;
  try { parsed = JSON.parse(metadata.addons ?? "{}"); }
  catch { throw new AddonReconciliationError("addon_cart_unreadable"); }
  requireFact(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed), "addon_cart_unreadable");
  const addons: AddonsMap = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value === false) continue;
    const def = ADDON_DEFINITIONS[key];
    requireFact(Object.prototype.hasOwnProperty.call(ADDON_DEFINITIONS, key) && def, "addon_unknown_line");
    const quantity = value === true ? 1 : value;
    requireFact(typeof quantity === "number" && Number.isInteger(quantity) && quantity > 0 && quantity <= 500, "addon_invalid_quantity");
    requireFact(def.quantity !== false || quantity === 1, "addon_invalid_quantity");
    addons[key] = quantity;
  }
  return addons;
}

export function hasRecurringIntentAddons(addons: AddonsMap): boolean {
  return Object.keys(addons).some(key => !!addons[key] && !ADDON_DEFINITIONS[key]?.oneTime);
}

/** Fingerprint the price IDs, quantities and paid/free split from the server quote. */
export function addonQuoteFingerprint(quote: BillingQuote): string {
  const lines = quote.lines.map(line => [line.key, line.priceId, line.quantity, line.amountMinor, line.interval,
    line.includedInPlan, line.billedToday]).sort((a,b) => String(a[0]).localeCompare(String(b[0])));
  return createHash("sha256").update(JSON.stringify(lines)).digest("hex");
}

/** No provider mutation until all money, mode, organization and cart facts agree. */
export async function verifyStandaloneAddonPayment(args: {
  stripe: StripeClient; stripeKey: string; intentId: string; orgId: string;
}): Promise<{ pi: Stripe.PaymentIntent; quote: BillingQuote; addons: AddonsMap; customerId: string; paymentMethodId: string; renewal: number }> {
  const { stripe, stripeKey, intentId, orgId } = args;
  const pi: Stripe.PaymentIntent = await stripe.paymentIntents.retrieve(intentId, { expand: ["latest_charge"] });
  const md = pi.metadata ?? {};
  requireFact(pi.id === intentId && pi.status === "succeeded", "addon_payment_not_succeeded");
  requireFact(md.source === "checkout_payment" && md.flowpoint_cart === "true" && (md.plan ?? "") === "" && !md.pre_register_token,
    "addon_not_standalone_checkout");
  const expectedLive = /^(sk|rk)_live_/.test(stripeKey);
  requireFact((expectedLive || /^(sk|rk)_test_/.test(stripeKey)) && pi.livemode === expectedLive, "addon_mode_mismatch");
  requireFact((md.orgId || md.org_id) === orgId && (!md.orgId || md.orgId === orgId) && (!md.org_id || md.org_id === orgId),
    "addon_organization_mismatch", 409);
  const ctx = await loadBillingContext(orgId);
  const customerId = id(pi.customer);
  const paymentMethodId = id(pi.payment_method);
  requireFact(customerId && customerId === ctx.stripeCustomerId, "billing_customer_mismatch", 409);
  requireFact(paymentMethodId, "addon_payment_method_missing");
  const charge = pi.latest_charge;
  requireFact(charge && typeof charge !== "string" && charge.paid && !charge.refunded &&
    charge.amount_refunded === 0 && !charge.disputed && charge.currency === "eur" && charge.amount === pi.amount_received,
    "addon_charge_unverified_or_refunded");

  const addons = readIntentAddons(md);
  // New intents retain the inclusion plan in server metadata. Legacy intents
  // are only replayable if the current catalogue reproduces the exact charge.
  let quote: BillingQuote;
  try {
    quote = createBillingQuote({ plan: "", addons, inclusionPlan: md.addon_quote_plan || ctx.plan, mechanism: "payment_intent" });
  } catch { throw new AddonReconciliationError("addon_quote_unavailable"); }
  requireFact(!md.addon_quote_fingerprint || md.addon_quote_fingerprint === addonQuoteFingerprint(quote), "addon_quote_changed");
  requireFact(pi.currency === "eur" && pi.amount_received > 0 &&
    pi.amount_received === pi.amount && pi.amount_received === quote.paymentIntentAmountMinor &&
    (!md.addon_quote_total || md.addon_quote_total === String(pi.amount_received)), "addon_amount_mismatch");
  const renewal = pi.created + MONTH_SECONDS;
  requireFact(Number.isSafeInteger(pi.created) && pi.created > 0 && pi.created <= Math.floor(Date.now()/1000) + 60,
    "addon_invalid_payment_anchor");
  return { pi, quote, addons, customerId, paymentMethodId, renewal };
}

export async function reconcileStandaloneAddonPayment(args: {
  stripe: StripeClient; stripeKey: string; intentId: string; orgId: string;
}, verified: Awaited<ReturnType<typeof verifyStandaloneAddonPayment>>): Promise<string[]> {
  const { stripe, stripeKey, intentId, orgId } = args;
  const { pi, quote, addons, customerId, paymentMethodId, renewal } = verified;
  const lines = quote.lines.filter(line => line.kind === "addon" && line.interval === "month" && !line.includedInPlan && line.billedToday);
  if (!lines.length) return [];
  const now = Math.floor(Date.now()/1000);
  requireFact(renewal > now + 60, "addon_prepaid_period_expired");
  const items = lines.map(line => ({ price: line.priceId, quantity: line.quantity }));
  const list = async (): Promise<Stripe.Subscription[]> => {
    const result = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100, expand: ["data.items.data.price"] });
    // Do not infer absence on a truncated list. Refuse rather than duplicate.
    requireFact(!result.has_more, "addon_subscription_list_incomplete", 503);
    return result.data;
  };
  let subscriptions = await list();
  const prior = subscriptions.filter(sub => sub.metadata?.origin_intent === intentId);
  requireFact(prior.length <= 1, "addon_duplicate_subscription", 409);
  let sub = prior[0];
  if (!sub) {
    requireFact(now - pi.created < SAFE_CREATE_SECONDS, "addon_old_payment_manual_reconciliation", 409);
    for (const line of lines) {
      const price: Stripe.Price = await stripe.prices.retrieve(line.priceId);
      requireFact(price.id === line.priceId && price.active && price.livemode === pi.livemode &&
        price.currency === "eur" && price.unit_amount === line.unitAmountMinor &&
        price.recurring?.interval === "month" && price.recurring.interval_count === 1,
        "addon_renewal_price_mismatch");
    }
    const pm: Stripe.PaymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
    const pmCustomer = id(pm.customer);
    requireFact(!pmCustomer || pmCustomer === customerId, "billing_customer_mismatch", 409);
    if (!pmCustomer) await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
    sub = await createSubscriptionForAttempt({
      stripe, intentId, scope: "addon_only", plan: "addon_only",
      priceId: items.map(i => `${i.price}:${i.quantity}`).sort().join("+"),
      orgRef: orgId,
      params: {
        customer: customerId, items, trial_end: renewal, default_payment_method: paymentMethodId,
        metadata: {
          addonSub: "true", addons: JSON.stringify(Object.fromEntries(lines.map(line => [line.key, addons[line.key]]))),
          source: "checkout_payment_addons", origin_intent: intentId, flowpoint_cart: "true",
          org_id: orgId, orgId,
        },
      },
    });
  }
  requireFact(sub.metadata?.origin_intent === intentId && sub.metadata?.addonSub === "true" &&
    (sub.metadata.orgId ?? sub.metadata.org_id) === orgId &&
    id(sub.customer) === customerId && sub.status === "trialing" && sub.trial_end === renewal,
    "addon_subscription_unconfirmed", 409);
  const subItems = sub.items?.data ?? [];
  requireFact(items.length === subItems.length && items.every(line => subItems.some(item => id(item.price) === line.price &&
    (item.quantity ?? 1) === line.quantity)), "addon_subscription_items_mismatch", 409);
  // Re-read after the claim, preserving any independently purchased quantities.
  subscriptions = await list();
  if (!subscriptions.some(s => s.id === sub.id)) subscriptions.push(sub);
  for (const line of lines) {
    const priceId = getAddonPriceId(line.key, stripeKey);
    const quantity = subscriptions.filter(s => ["active", "trialing", "past_due"].includes(s.status))
      .flatMap(s => s.items?.data ?? []).filter(item => id(item.price) === priceId)
      .reduce((n, item) => n + (item.quantity ?? 1), 0);
    requireFact(quantity >= line.quantity, "addon_subscription_quantity_unconfirmed", 409);
    requireFact(await activateAddon(line.key, orgId, quantity), "addon_entitlement_write_failed", 503);
  }
  logger.info({ count: lines.length }, "[AddonReconciliation] payment and renewal verified");
  return lines.map(line => line.key);
}
