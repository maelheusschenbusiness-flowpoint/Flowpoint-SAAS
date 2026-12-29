/**
 * Informations de facturation a l'etape de paiement : validation serveur (sans base ni Stripe).
 */
import { describe, it, expect } from "vitest";
import { parseBillingDetails, taxIdTypeForCountry, normalizeTaxIdValue, toStripeAddress, stripePreferredLocale } from "./billing-details.js";

const ADDR = { line1: "12 rue de la Paix", city: "Paris", postal_code: "75002", country: "fr" };
const ok = (r: ReturnType<typeof parseBillingDetails>) => { if (!r.ok) throw new Error("attendu ok : " + r.fields.join(",")); return r.value; };

describe("parseBillingDetails : payload", () => {
  it("aucune information : acceptee (jamais bloquant pour un essai)", () => {
    expect(parseBillingDetails({})).toEqual({ ok: true, value: null });
    expect(parseBillingDetails(undefined)).toEqual({ ok: true, value: null });
    expect(parseBillingDetails({ billingAddress: null })).toEqual({ ok: true, value: null });
    expect(parseBillingDetails({ plan: "pro", addons: {} })).toEqual({ ok: true, value: null });
  });
  it("adresse complete : normalisee (pays en majuscules, espaces compactes, champs optionnels vides)", () => {
    const v = ok(parseBillingDetails({ billingAddress: { ...ADDR, line1: "  12   rue de la Paix ", line2: "Bât. B", state: "IDF" }, companyName: "  ACME  SAS " }));
    expect(v).toEqual({ company: "ACME SAS", line1: "12 rue de la Paix", line2: "Bât. B", city: "Paris", state: "IDF", postal_code: "75002", country: "FR", taxId: null });
    expect(toStripeAddress(v!)).toEqual({ line1: "12 rue de la Paix", line2: "Bât. B", city: "Paris", state: "IDF", postal_code: "75002", country: "FR" });
  });
  it("societe facultative : adresse seule valide", () => {
    expect(ok(parseBillingDetails({ billingAddress: ADDR }))!.company).toBe("");
  });
  it("adresse PRESENTE mais incomplete : refusee avec la liste des champs (sans echo des valeurs)", () => {
    const r = parseBillingDetails({ billingAddress: { line1: "12 rue de la Paix", country: "FR" } });
    expect(r).toEqual({ ok: false, fields: expect.arrayContaining(["city", "postal_code"]) });
    expect(JSON.stringify(r)).not.toContain("12 rue");
  });
  it("pays invalide, code postal invalide, types errones, chaines trop longues : refuses", () => {
    expect(parseBillingDetails({ billingAddress: { ...ADDR, country: "FRA" } })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: { ...ADDR, country: "1A" } })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: { ...ADDR, postal_code: "<script>" } })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: { ...ADDR, line1: 42 } })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: { ...ADDR, line1: "x".repeat(201) } })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: { ...ADDR, city: "x".repeat(101) } })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: ADDR, companyName: "x".repeat(151) })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: "Paris" })).toMatchObject({ ok: false, fields: ["billingAddress"] });
    expect(parseBillingDetails({ billingAddress: ["a"] })).toMatchObject({ ok: false });
  });
  it("caracteres de controle neutralises", () => {
    expect(ok(parseBillingDetails({ billingAddress: { ...ADDR, line1: "12\u0000 rue\n de\tla Paix" } }))!.line1).toBe("12 rue de la Paix");
  });
});

describe("parseBillingDetails : numero de TVA / Tax ID", () => {
  it("TVA UE : type deduit du pays, valeur normalisee (espaces, points, tirets)", () => {
    expect(ok(parseBillingDetails({ billingAddress: ADDR, taxId: " fr 12.345.678-901 " }))!.taxId).toEqual({ type: "eu_vat", value: "FR12345678901" });
    expect(ok(parseBillingDetails({ billingAddress: ADDR, taxId: { value: "FR12345678901" } }))!.taxId).toEqual({ type: "eu_vat", value: "FR12345678901" });
    expect(ok(parseBillingDetails({ billingAddress: { ...ADDR, country: "DE", postal_code: "10115" }, taxId: "DE123456789" }))!.taxId?.type).toBe("eu_vat");
    expect(ok(parseBillingDetails({ billingAddress: { ...ADDR, country: "GR", postal_code: "10431" }, taxId: "EL123456789" }))!.taxId?.type).toBe("eu_vat");
  });
  it("Royaume-Uni, Suisse, Norvege : types dedies", () => {
    expect(ok(parseBillingDetails({ billingAddress: { ...ADDR, country: "GB", postal_code: "SW1A 1AA" }, taxId: "GB123456789" }))!.taxId).toEqual({ type: "gb_vat", value: "GB123456789" });
    expect(ok(parseBillingDetails({ billingAddress: { ...ADDR, country: "CH", postal_code: "8001" }, taxId: "CHE-123.456.789 MWST" }))!.taxId?.type).toBe("ch_vat");
    expect(ok(parseBillingDetails({ billingAddress: { ...ADDR, country: "NO", postal_code: "0150" }, taxId: "123456789MVA" }))!.taxId?.type).toBe("no_vat");
  });
  it("formats invalides refuses : prefixe absent, pays inconnu de l'UE, valeur trop courte, caracteres interdits", () => {
    for (const bad of ["12345678901", "XX12345678901", "FR1", "FR!!!!!!!!!!", "FR" + "1".repeat(30)]) {
      expect(parseBillingDetails({ billingAddress: ADDR, taxId: bad }), bad).toMatchObject({ ok: false, fields: ["taxId"] });
    }
    expect(parseBillingDetails({ billingAddress: { ...ADDR, country: "US", postal_code: "10001" }, taxId: "123456789" })).toMatchObject({ ok: false, fields: ["taxId"] }); // pays sans type pris en charge
    expect(parseBillingDetails({ billingAddress: ADDR, taxId: 12345 })).toMatchObject({ ok: false, fields: ["taxId"] });
  });
  it("type libre refuse (liste fermee) ; type explicite connu accepte", () => {
    expect(parseBillingDetails({ billingAddress: ADDR, taxId: { type: "us_ein", value: "123456789" } })).toMatchObject({ ok: false });
    expect(parseBillingDetails({ billingAddress: ADDR, taxId: { type: "<img>", value: "FR12345678901" } })).toMatchObject({ ok: false });
    expect(ok(parseBillingDetails({ billingAddress: ADDR, taxId: { type: "eu_vat", value: "FR12345678901" } }))!.taxId?.type).toBe("eu_vat");
  });
  it("utilitaires", () => {
    expect(taxIdTypeForCountry("FR")).toBe("eu_vat"); expect(taxIdTypeForCountry("GR")).toBe("eu_vat");
    expect(taxIdTypeForCountry("GB")).toBe("gb_vat"); expect(taxIdTypeForCountry("US")).toBeNull();
    expect(normalizeTaxIdValue(" fr-12 345.678/901 ")).toBe("FR12345678901");
    expect(stripePreferredLocale("pt-br")).toBe("pt-BR"); expect(stripePreferredLocale("fr")).toBe("fr");
    expect(stripePreferredLocale("en")).toBe("en"); expect(stripePreferredLocale(null)).toBe("fr"); expect(stripePreferredLocale("xx-yy")).toBe("fr");
  });
});
