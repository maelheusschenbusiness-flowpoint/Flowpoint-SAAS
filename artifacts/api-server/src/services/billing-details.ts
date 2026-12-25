/**
 * billing-details — informations de facturation collectees A L'ETAPE DE PAIEMENT (jamais a l'inscription).
 *
 * Contrat (docs/portage-lot4/CONTRAT-DONNEES-FACTURATION.md) :
 *   societe (facultative), adresse de facturation (ligne 1, ligne 2 facultative, ville, region facultative, code
 *   postal, pays ISO-2) et numero de TVA / Tax ID facultatif. Le serveur VALIDE tout (jamais de confiance au navigateur),
 *   PERSISTE en base (pending_signups.billing_details puis organizations.billing_details, plus les colonnes historiques
 *   company_name / address / city / postal_code / country / vat) et PROPAGE au Customer Stripe (adresse, nom de
 *   facturation, Tax ID) — ce qu'exigent la facture francaise / europeenne et Stripe Tax.
 *
 * Aucun champ n'est bloquant pour un essai : l'absence de `billingAddress` est acceptee ; une saisie PRESENTE mais
 * invalide est refusee (400 INVALID_BILLING_DETAILS) avec la liste des champs fautifs, sans echo des valeurs.
 */
import type Stripe from "stripe";
import { pool, type Queryable } from "@workspace/db";
import { logger } from "../lib/logger.js";

export interface BillingTaxId { type: string; value: string }
export interface BillingDetails {
  company: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  postal_code: string;
  country: string;
  taxId: BillingTaxId | null;
}
export type BillingDetailsParse =
  | { ok: true; value: BillingDetails | null }
  | { ok: false; fields: string[] };

const EU_VAT_PREFIXES = [
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "EL", "ES", "FI", "FR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT",
  "NL", "PL", "PT", "RO", "SE", "SI", "SK", "XI",
] as const;
const EU_COUNTRY_TO_VAT_PREFIX: Record<string, string> = {
  AT: "AT", BE: "BE", BG: "BG", CY: "CY", CZ: "CZ", DE: "DE", DK: "DK", EE: "EE", GR: "EL", ES: "ES", FI: "FI", FR: "FR",
  HR: "HR", HU: "HU", IE: "IE", IT: "IT", LT: "LT", LU: "LU", LV: "LV", MT: "MT", NL: "NL", PL: "PL", PT: "PT", RO: "RO",
  SE: "SE", SI: "SI", SK: "SK",
};
/** Types de Tax ID acceptes explicitement hors UE (liste fermee : aucun type libre transmis a Stripe). */
const NON_EU_TAX_TYPES: Record<string, RegExp> = {
  gb_vat: /^GB[0-9]{9}([0-9]{3})?$|^GBGD[0-9]{3}$|^GBHA[0-9]{3}$/,
  ch_vat: /^CHE[0-9]{9}(MWST|TVA|IVA)?$/,
  no_vat: /^[0-9]{9}MVA$/,
};
const EU_VAT_RE = new RegExp(`^(${EU_VAT_PREFIXES.join("|")})[0-9A-Z+*]{2,12}$`);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;
const clean = (v: unknown, max: number): string | null => {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string") return null;
  const t = v.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? null : t;
};

/** Type de Tax ID attendu pour un pays de facturation (null : pas de Tax ID automatique pour ce pays). */
export function taxIdTypeForCountry(country: string): string | null {
  if (EU_COUNTRY_TO_VAT_PREFIX[country]) return "eu_vat";
  if (country === "GB") return "gb_vat";
  if (country === "CH") return "ch_vat";
  if (country === "NO") return "no_vat";
  return null;
}

export function normalizeTaxIdValue(raw: string): string {
  return raw.toUpperCase().replace(/[\s.\-/]/g, "");
}

/**
 * Valide et normalise la saisie de l'etape de paiement. `input` = { billingAddress?, companyName?, taxId?, vat? }
 * (ou directement l'objet adresse). Retourne `value: null` quand rien n'est fourni.
 */
export function parseBillingDetails(input: unknown): BillingDetailsParse {
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const addrRaw = body["billingAddress"];
  const taxRaw = body["taxId"] ?? body["vat"];
  const companyRaw = body["companyName"] ?? body["company"];
  const hasAddr = addrRaw !== undefined && addrRaw !== null;
  const hasTax = taxRaw !== undefined && taxRaw !== null && taxRaw !== "";
  const hasCompany = companyRaw !== undefined && companyRaw !== null && companyRaw !== "";
  if (!hasAddr && !hasTax && !hasCompany) return { ok: true, value: null };

  const fields: string[] = [];
  if (hasAddr && (typeof addrRaw !== "object" || Array.isArray(addrRaw))) return { ok: false, fields: ["billingAddress"] };
  const a = (hasAddr ? addrRaw : {}) as Record<string, unknown>;
  const line1 = clean(a["line1"], 200), line2 = clean(a["line2"], 200), city = clean(a["city"], 100);
  const state = clean(a["state"], 100), postal = clean(a["postal_code"] ?? a["postalCode"], 20);
  const countryRaw = clean(a["country"], 2);
  const company = clean(companyRaw ?? a["company"] ?? a["organization"], 150);
  for (const [name, v] of [["line1", line1], ["line2", line2], ["city", city], ["state", state], ["postal_code", postal], ["country", countryRaw], ["companyName", company]] as const) {
    if (v === null) fields.push(name);
  }
  const country = (countryRaw ?? "").toUpperCase();
  if (country && !/^[A-Z]{2}$/.test(country)) fields.push("country");
  if (postal && !/^[A-Za-z0-9][A-Za-z0-9 \-]{0,19}$/.test(postal)) fields.push("postal_code");

  // Une adresse PRESENTE doit etre complete (les 4 champs requis par la facture / Stripe Tax).
  const addressProvided = hasAddr && [line1, line2, city, state, postal, country].some((x) => x);
  if (addressProvided) {
    if (!line1) fields.push("line1");
    if (!city) fields.push("city");
    if (!postal) fields.push("postal_code");
    if (!country) fields.push("country");
  }

  let taxId: BillingTaxId | null = null;
  if (hasTax) {
    const taxObj = (typeof taxRaw === "object" && taxRaw !== null ? taxRaw : { value: taxRaw }) as Record<string, unknown>;
    const rawValue = typeof taxObj["value"] === "string" ? taxObj["value"] : null;
    if (rawValue === null) fields.push("taxId");
    else {
      const value = normalizeTaxIdValue(rawValue);
      if (value.length < 4 || value.length > 20 || !/^[A-Z0-9+*]+$/.test(value)) fields.push("taxId");
      else {
        const explicit = typeof taxObj["type"] === "string" ? taxObj["type"] : null;
        const type = explicit ?? taxIdTypeForCountry(country);
        if (!type) fields.push("taxId");                              // pays sans type de Tax ID pris en charge
        else if (type === "eu_vat") { if (!EU_VAT_RE.test(value)) fields.push("taxId"); else taxId = { type, value }; }
        else if (NON_EU_TAX_TYPES[type]) { if (!NON_EU_TAX_TYPES[type]!.test(value)) fields.push("taxId"); else taxId = { type, value }; }
        else fields.push("taxId");                                      // type libre refuse
      }
    }
  }
  if (fields.length) return { ok: false, fields: [...new Set(fields)] };
  return { ok: true, value: { company: company ?? "", line1: line1 ?? "", line2: line2 ?? "", city: city ?? "", state: state ?? "", postal_code: postal ?? "", country, taxId } };
}

/** Adresse au format Stripe (champs vides omis). */
export function toStripeAddress(d: BillingDetails): Stripe.AddressParam | undefined {
  if (!d.line1 && !d.country) return undefined;
  return {
    line1: d.line1, ...(d.line2 ? { line2: d.line2 } : {}), city: d.city,
    ...(d.state ? { state: d.state } : {}), postal_code: d.postal_code, country: d.country,
  };
}

/** Locale de facturation Stripe depuis la langue du compte (« pt-br » -> « pt-BR ») ; `fallback` si inconnue. */
export function stripePreferredLocale(language: unknown, fallback = "fr"): string {
  const l = typeof language === "string" ? language.trim().toLowerCase() : "";
  if (l === "pt-br") return "pt-BR";
  return /^[a-z]{2}$/.test(l) ? l : fallback;
}

const isMissingColumn = (e: unknown) => (e as { code?: string })?.code === "42703";

/**
 * Enregistre les informations sur la ligne de pre-inscription (jeton valide, non consomme). Met aussi a jour les
 * colonnes historiques lues par la creation du Customer / de l'organisation. Sans effet si le jeton est inconnu.
 */
export async function saveBillingDetailsForSignup(token: string, d: BillingDetails, db: Queryable = pool): Promise<{ saved: boolean; stripeCustomerId: string | null }> {
  const params = [token, JSON.stringify({ ...d, updatedAt: new Date().toISOString() }), d.company, d.line1 + (d.line2 ? `, ${d.line2}` : ""), d.city, d.postal_code, d.country, d.taxId?.value ?? ""];
  const legacy = `company_name = CASE WHEN $3 <> '' THEN $3 ELSE company_name END,
          address      = CASE WHEN $4 <> '' THEN $4 ELSE address END,
          city         = CASE WHEN $5 <> '' THEN $5 ELSE city END,
          postal_code  = CASE WHEN $6 <> '' THEN $6 ELSE postal_code END,
          country      = CASE WHEN $7 <> '' THEN $7 ELSE country END,
          vat          = CASE WHEN $8 <> '' THEN $8 ELSE vat END`;
  const where = `WHERE token = $1 AND consumed_at IS NULL AND expires_at > NOW() RETURNING stripe_customer_id`;
  try {
    const r = await db.query(`UPDATE pending_signups SET billing_details = $2::jsonb, ${legacy} ${where}`, params);
    return { saved: (r.rowCount ?? 0) > 0, stripeCustomerId: (r.rows[0] as { stripe_customer_id?: string | null } | undefined)?.stripe_customer_id ?? null };
  } catch (e) {
    if (!isMissingColumn(e)) throw e;
    // Migration 036 pas encore appliquee : colonnes historiques seulement (aucune perte de la saisie essentielle).
    logger.warn("[BillingDetails] pending_signups.billing_details absente (migration 036 non appliquee) — colonnes historiques seulement");
    const r = await db.query(`UPDATE pending_signups SET ${legacy.replace(/\$([3-8])/g, (_m, n) => `$${Number(n) - 1}`)} ${where}`,
      [params[0], ...params.slice(2)]);
    return { saved: (r.rowCount ?? 0) > 0, stripeCustomerId: (r.rows[0] as { stripe_customer_id?: string | null } | undefined)?.stripe_customer_id ?? null };
  }
}

/** Copie persistante sur l'organisation (compte deja cree). */
export async function saveBillingDetailsForOrg(orgId: string, d: BillingDetails, db: Queryable = pool): Promise<boolean> {
  const json = JSON.stringify({ ...d, updatedAt: new Date().toISOString() });
  try {
    const r = await db.query(
      `UPDATE organizations
          SET billing_details = $2::jsonb,
              vat = CASE WHEN $3 <> '' THEN $3 ELSE vat END,
              postal_code = CASE WHEN $4 <> '' THEN $4 ELSE postal_code END,
              updated_at = NOW()
        WHERE id::text = $1`,
      [orgId, json, d.taxId?.value ?? "", d.postal_code]);
    return (r.rowCount ?? 0) > 0;
  } catch (e) {
    if (!isMissingColumn(e)) throw e;
    logger.warn("[BillingDetails] organizations.billing_details absente (migration 036 non appliquee) — copie non enregistree");
    return false;
  }
}

/** Ajoute le Tax ID au Customer s'il n'y est pas deja ; un refus de Stripe n'echoue jamais le paiement. */
export async function ensureCustomerTaxId(
  stripe: Stripe, customerId: string, taxId: BillingTaxId | null,
): Promise<"none" | "added" | "exists" | "rejected"> {
  if (!taxId) return "none";
  try {
    const existing = await stripe.customers.listTaxIds(customerId, { limit: 20 });
    if (existing.data.some((t) => t.type === taxId.type && String(t.value).replace(/\s/g, "").toUpperCase() === taxId.value)) return "exists";
    await stripe.customers.createTaxId(customerId, { type: taxId.type as Stripe.CustomerCreateTaxIdParams["type"], value: taxId.value });
    return "added";
  } catch (err) {
    logger.warn({ customerId, taxIdType: taxId.type, code: (err as { code?: string })?.code }, "[BillingDetails] Tax ID refuse par Stripe — non bloquant");
    return "rejected";
  }
}

/**
 * Propage au Customer Stripe : adresse de facturation, nom de facturation (societe si fournie), Tax ID.
 * Le Tax ID est ajoute une seule fois (liste prealable) ; un Tax ID refuse par Stripe n'echoue jamais le paiement
 * (journalise, `taxIdStatus: "rejected"`).
 */
export async function syncBillingDetailsToStripeCustomer(
  stripe: Stripe, customerId: string, d: BillingDetails,
): Promise<{ addressSynced: boolean; taxIdStatus: "none" | "added" | "exists" | "rejected" }> {
  const address = toStripeAddress(d);
  const update: Stripe.CustomerUpdateParams = {
    ...(address ? { address } : {}),
    ...(d.company ? { name: d.company, description: d.company } : {}),
    metadata: { billing_details_collected: "true", ...(d.company ? { billing_company: d.company } : {}) },
  };
  await stripe.customers.update(customerId, update);
  const taxIdStatus = await ensureCustomerTaxId(stripe, customerId, d.taxId);
  return { addressSynced: Boolean(address), taxIdStatus };
}

/** Relit la saisie conservee sur la pre-inscription (null si absente / colonne absente). */
export async function loadBillingDetailsForSignup(token: string, db: Queryable = pool): Promise<BillingDetails | null> {
  try {
    const r = await db.query(`SELECT billing_details FROM pending_signups WHERE token = $1 LIMIT 1`, [token]);
    const raw = (r.rows[0] as { billing_details?: unknown } | undefined)?.billing_details;
    if (!raw || typeof raw !== "object") return null;
    const parsed = parseBillingDetails({ billingAddress: raw, companyName: (raw as Record<string, unknown>)["company"], taxId: (raw as Record<string, unknown>)["taxId"] });
    return parsed.ok ? parsed.value : null;
  } catch (e) {
    if (isMissingColumn(e)) return null;
    throw e;
  }
}

type TxClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * A appeler dans la transaction d'activation (apres l'upsert de l'organisation) : copie la saisie de facturation de la
 * pre-inscription vers l'organisation. N'echoue jamais l'activation (SAVEPOINT) ; no-op sans saisie ou sans colonne.
 */
// PRIVILEGIE VOLONTAIRE (classe B) : transaction d'activation (webhook signe / finalize-checkout), avant tout contexte
// d'organisation utilisateur ; ecrit la seule organisation en cours de creation, bornee par orgId.
export async function applySignupBillingDetails(client: TxClient, opts: { orgId: string; token: string | null | undefined }): Promise<void> {
  if (!opts.token) return;
  await client.query("SAVEPOINT fp_signup_billing");
  try {
    await client.query(
      `UPDATE organizations o
          SET billing_details = ps.billing_details,
              vat = COALESCE(NULLIF(ps.billing_details #>> '{taxId,value}', ''), o.vat),
              postal_code = COALESCE(NULLIF(ps.billing_details ->> 'postal_code', ''), o.postal_code)
         FROM pending_signups ps
        WHERE ps.token = $2 AND o.id::text = $1 AND ps.billing_details IS NOT NULL`,
      [opts.orgId, opts.token],
    );
    await client.query("RELEASE SAVEPOINT fp_signup_billing");
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT fp_signup_billing").catch(() => {});
  }
}
