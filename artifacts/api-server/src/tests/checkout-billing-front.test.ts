/**
 * Facturation au paiement (front statique) : l'Address Element de Stripe (billing) et le champ de TVA sont sur
 * checkout-payment.html ; le formulaire d'inscription reste a quatre champs (prenom, nom, e-mail, langue) + honeypot.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const FRONT = join(dirname(fileURLToPath(import.meta.url)), "../../../flowpoint-export");
const pay = readFileSync(join(FRONT, "checkout-payment.html"), "utf8");
const signin = readFileSync(join(FRONT, "signin.html"), "utf8");

describe("checkout-payment.html : collecte de facturation a l'etape de paiement", () => {
  it("monte l'Address Element en mode billing et un champ de TVA (affiche selon le pays) et une raison sociale facultative", () => {
    expect(pay).toMatch(/elements\.create\('address',\s*\{\s*mode: 'billing'/);
    expect(pay).toContain('id="fp-address-element"');
    expect(pay).toContain('id="fp-vat"');
    expect(pay).toContain('id="fp-company"');
    expect(pay).toMatch(/VAT_COUNTRIES = \[[^\]]*'FR'[^\]]*\]/);
  });
  it("l'adresse complete est exigee avant la confirmation, envoyee au serveur, puis transmise a Stripe comme billing_details", () => {
    expect(pay).toContain("await addressElement.getValue()");
    expect(pay).toMatch(/!addr\.complete/);
    expect(pay).toContain("/api/public/billing-details");
    expect(pay).toMatch(/payment_method_data:\s*\{\s*billing_details: billingDetailsForStripe/);
    // le Payment Element ne redemande pas nom / adresse
    expect(pay).toMatch(/fields:\s*\{\s*billingDetails:\s*\{\s*name: 'never',\s*address: 'never'\s*\}\s*\}/);
  });
  it("la sauvegarde ne bloque jamais le paiement (seule une saisie invalide, 400, arrete)", () => {
    expect(pay).toMatch(/r\.status === 400/);
    expect(pay).toMatch(/return null; \/\* 2xx, 410, 5xx : le paiement n'est jamais bloque/);
  });
  it("le payload d'intent n'envoie plus billingAddress: null", () => {
    expect(pay).not.toMatch(/billingAddress:\s*null/);
  });
  it("les scripts en ligne restent syntaxiquement valides", () => {
    const scripts = [...pay.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts.length).toBeGreaterThan(0);
    for (const code of scripts) expect(() => new vm.Script(code)).not.toThrow();
  });
});

describe("signin.html : le formulaire d'inscription reste a quatre champs", () => {
  it("aucun champ de facturation (societe, adresse, ville, code postal, pays, TVA, telephone)", () => {
    for (const forbidden of ["vat", "tva", "address", "company", "postal", "city", "phone", "tax"]) {
      expect(signin, forbidden).not.toMatch(new RegExp(`<input[^>]+(name|id)=["'][^"']*${forbidden}`, "i"));
    }
  });
});
