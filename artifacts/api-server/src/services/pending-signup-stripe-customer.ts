import { createHash } from "node:crypto";
import type Stripe from "stripe";
import { ensureCustomerTaxId, parseBillingDetails, stripePreferredLocale, toStripeAddress, type BillingDetails } from "./billing-details.js";

type PendingSignup = {
  email: string;
  first_name: string | null;
  last_name: string | null;
  company_name: string | null;
  country: string | null;
  address: string | null;
  city: string | null;
  postal_code: string | null;
  stripe_customer_id: string | null;
  /** Saisie validee de l'etape de paiement (migration 036) : prioritaire sur les colonnes historiques. */
  billing_details?: Record<string, unknown> | null;
  language?: string | null;
};

function stableKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Resolve a signup's Stripe Customer only after Stripe has confirmed a
 * PaymentIntent or SetupIntent. The pending row lock and Stripe idempotency key
 * make webhook/finalize races converge on one Customer.
 */
export async function ensurePendingSignupStripeCustomer(
  stripe: Stripe,
  preRegisterToken: string,
  paymentMethodId: string | null,
  customerIdHint: string | null = null,
  sellerCode: string | null = null,
): Promise<{ customerId: string; hasSubscriptionHistory: boolean }> {
  if (!preRegisterToken) throw new Error("pending_signup_token_required");

  const { pool } = await import("@workspace/db");

  // Aucune connexion ni verrou de ligne n'est conserve pendant les appels Stripe
  // (jusqu'a ~10 appels reseau) : lecture breve -> Stripe sans connexion ->
  // ancrage par un UPDATE conditionnel d'une seule instruction. La convergence
  // vers un seul Customer repose sur (1) la cle d'idempotence Stripe
  // deterministe, (2) la selection deterministe d'un Customer existant et
  // (3) la condition de l'UPDATE : si un autre processus a ancre un Customer
  // DIFFERENT entre-temps, on relit et on reprend avec celui-ci.
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const reader = await pool.connect();
    let signup: PendingSignup | undefined;
    try {
      try {
        const result = await reader.query<PendingSignup>(
          `SELECT email, first_name, last_name, company_name, country, address,
                  city, postal_code, stripe_customer_id, billing_details, language
             FROM pending_signups
            WHERE token = $1
            LIMIT 1`,
          [preRegisterToken],
        );
        signup = result.rows[0];
      } catch (e) {
        // Colonnes billing_details / language absentes (migrations 035-036 non appliquees) : lecture historique.
        if ((e as { code?: string })?.code !== "42703") throw e;
        const result = await reader.query<PendingSignup>(
          `SELECT email, first_name, last_name, company_name, country, address,
                  city, postal_code, stripe_customer_id
             FROM pending_signups
            WHERE token = $1
            LIMIT 1`,
          [preRegisterToken],
        );
        signup = result.rows[0];
      }
    } finally {
      reader.release();
    }
    if (!signup) throw new Error("pending_signup_not_found");

    const originalCustomerId = signup.stripe_customer_id?.trim() || null;
    let customerId = originalCustomerId;
    if (customerId && customerIdHint && customerId !== customerIdHint) {
      throw new Error("pending_signup_customer_mismatch");
    }
    if (customerId) {
      const anchored = await stripe.customers.retrieve(customerId);
      if ((anchored as Stripe.DeletedCustomer).deleted) customerId = null;
    }

    if (!customerId && customerIdHint) {
      const hinted = await stripe.customers.retrieve(customerIdHint);
      const hintedCustomer = hinted as unknown as Stripe.Customer | Stripe.DeletedCustomer;
      if (!hintedCustomer.deleted) {
        const metadata = hintedCustomer.metadata;
        const emailMatches = (hintedCustomer as Stripe.Customer).email?.toLowerCase() === signup.email.toLowerCase();
        const belongsToSignup =
          metadata["pre_register_token"] === preRegisterToken ||
          (emailMatches &&
            (metadata["orgId"] === signup.email || metadata["org_id"] === signup.email));
        if (!belongsToSignup) throw new Error("pending_signup_customer_hint_unverified");
        customerId = customerIdHint;
      }
    }

    if (!customerId) {
      // Reuse an existing Customer with the exact signup email where possible.
      // This search is deliberately after confirmed payment/setup, never during
      // pre-registration or intent creation.
      const matches = await stripe.customers.list({ email: signup.email, limit: 10 });
      const liveMatches = matches.data;
      const tokenMatch = liveMatches.find(
        (candidate) => candidate.metadata["pre_register_token"] === preRegisterToken,
      );
      const customer = tokenMatch ?? liveMatches[0];

      if (customer) {
        customerId = customer.id;
      } else {
        const generation = originalCustomerId
          ? `_recovery_${stableKey(originalCustomerId).slice(0, 12)}`
          : "";
        const created = await stripe.customers.create(
          {
            email: signup.email,
            metadata: {
              source: "checkout_payment",
              orgId: signup.email,
              org_id: signup.email,
              pre_register_token: preRegisterToken,
              environment: process.env["NODE_ENV"] === "production" ? "production" : "development",
            },
          },
          {
            idempotencyKey: `fp_signup_customer_${stableKey(preRegisterToken).slice(0, 40)}${generation}`,
          },
        );
        customerId = created.id;
      }
    }

    const displayName =
      `${signup.first_name ?? ""} ${signup.last_name ?? ""}`.trim() ||
      signup.company_name ||
      signup.email;
    // Informations de facturation saisies au paiement : nom de facturation (societe), adresse complete, Tax ID.
    let billing: BillingDetails | null = null;
    if (signup.billing_details && typeof signup.billing_details === "object") {
      const parsed = parseBillingDetails({
        billingAddress: signup.billing_details, companyName: signup.billing_details["company"], taxId: signup.billing_details["taxId"],
      });
      if (parsed.ok) billing = parsed.value;
    }
    const billingAddress = billing ? toStripeAddress(billing) : undefined;
    const customerUpdate: Parameters<typeof stripe.customers.update>[1] = {
      name: billing?.company || displayName,
      preferred_locales: [stripePreferredLocale(signup.language)],
      ...(signup.company_name || billing?.company ? { description: billing?.company || signup.company_name || undefined } : {}),
      ...(billingAddress
        ? { address: billingAddress }
        : signup.address || signup.city || signup.country
        ? {
            address: {
              line1: signup.address ?? "",
              city: signup.city ?? "",
              postal_code: signup.postal_code ?? "",
              country: signup.country ?? "",
            },
          }
        : {}),
    };
    if (paymentMethodId) {
      const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
      const attachedCustomer =
        typeof paymentMethod.customer === "string"
          ? paymentMethod.customer
          : paymentMethod.customer?.id ?? null;
      if (attachedCustomer && attachedCustomer !== customerId) {
        throw new Error("payment_method_customer_mismatch");
      }
      if (!attachedCustomer) {
        await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
      }
      customerUpdate.invoice_settings = { default_payment_method: paymentMethodId };
    }
    if (sellerCode) {
      customerUpdate.metadata = { seller_id: sellerCode, seller_attribution: "ref_link" };
    }
    if (Object.keys(customerUpdate).length > 0) {
      await stripe.customers.update(customerId, customerUpdate);
    }
    // Tax ID (numero de TVA) : ajoute une seule fois, jamais bloquant.
    if (billing?.taxId) await ensureCustomerTaxId(stripe, customerId, billing.taxId);

    // Ancrage conditionnel : reussit si la ligne est vide, deja sur ce Customer,
    // ou encore sur la valeur lue au depart. Sinon, un autre processus a ancre
    // un autre Customer pendant nos appels Stripe -> on reprend avec le sien.
    const writer = await pool.connect();
    let anchoredRows = 0;
    try {
      const upd = await writer.query(
        `UPDATE pending_signups
            SET stripe_customer_id = $1
          WHERE token = $2
            AND (NULLIF(TRIM(stripe_customer_id), '') IS NULL
                 OR stripe_customer_id = $1
                 OR stripe_customer_id IS NOT DISTINCT FROM $3::text)`,
        [customerId, preRegisterToken, originalCustomerId],
      );
      anchoredRows = upd.rowCount ?? 0;
    } finally {
      writer.release();
    }
    if (!anchoredRows) {
      if (attempt === MAX_ATTEMPTS) throw new Error("pending_signup_anchor_conflict");
      continue;
    }

    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 1,
    });
    return {
      customerId,
      hasSubscriptionHistory: subscriptions.data.length > 0,
    };
  }
  throw new Error("pending_signup_anchor_conflict");
}
