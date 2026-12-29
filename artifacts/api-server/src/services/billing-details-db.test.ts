/**
 * Facturation collectee a l'etape de paiement — PostgreSQL reel, Stripe SIMULE (aucun appel reseau) :
 *   payload -> validation -> persistance (pending_signups, organizations) -> Customer Stripe (adresse, nom de
 *   facturation, Tax ID, langue) -> activation du compte ; jamais bloquant pour un essai.
 */
import { vi, describe, it, expect, afterAll, beforeAll } from "vitest";

vi.hoisted(() => {
  process.env["STRIPE_TEST_MODE"] = "true";
  process.env["STRIPE_TEST_KEY"] = "sk_test_billing_details";
  process.env["STRIPE_TEST_PRICE_ID_STANDARD"] = "price_test_standard_bd";
});
vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());

import request from "supertest";
import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { pool } from "@workspace/db";
import { setStripeForTesting } from "./stripe-factory.js";
import { ensurePendingSignupStripeCustomer } from "./pending-signup-stripe-customer.js";
import { applySignupBillingDetails, parseBillingDetails, saveBillingDetailsForSignup, loadBillingDetailsForSignup } from "./billing-details.js";

const RUN = randomUUID().slice(0, 8);
const tokens: string[] = [];
const orgIds: string[] = [];
const ADDR = { line1: "12 rue de la Paix", line2: "Bat. B", city: "Paris", postal_code: "75002", country: "FR" };

type Cust = { id: string; email: string; metadata: Record<string, string>; updates: Array<Record<string, unknown>>; taxIds: Array<{ type: string; value: string }> };
function fakeStripe() {
  const customers = new Map<string, Cust>();
  let n = 0;
  const log: string[] = [];
  const stripe = {
    log, customers: Object.assign(customers, {}),
    store: customers,
  };
  const api = {
    customers: {
      retrieve: async (id: string) => { const c = customers.get(id); if (!c) throw new Error("No such customer"); return c; },
      list: async ({ email }: { email: string }) => ({ data: [...customers.values()].filter((c) => c.email === email) }),
      create: async (p: { email: string; metadata: Record<string, string> }) => {
        const c: Cust = { id: `cus_bd_${RUN}_${++n}`, email: p.email, metadata: p.metadata, updates: [], taxIds: [] };
        customers.set(c.id, c); log.push("customers.create"); return c;
      },
      update: async (id: string, p: Record<string, unknown>) => { const c = customers.get(id)!; c.updates.push(p); log.push("customers.update"); return c; },
      listTaxIds: async (id: string) => ({ data: customers.get(id)!.taxIds }),
      createTaxId: async (id: string, p: { type: string; value: string }) => {
        if (p.value.endsWith("REJECT")) { const e = new Error("invalid tax id") as Error & { code: string }; e.code = "tax_id_invalid"; throw e; }
        customers.get(id)!.taxIds.push(p); log.push("customers.createTaxId"); return p;
      },
    },
    subscriptions: { list: async () => ({ data: [] }) },
    setupIntents: { create: async (p: Record<string, unknown>) => { log.push("setupIntents.create"); return { id: "seti_bd_1", client_secret: "seti_bd_1_secret", ...p }; } },
    paymentIntents: { create: async (p: Record<string, unknown>) => { log.push("paymentIntents.create"); return { id: "pi_bd_1", client_secret: "pi_bd_1_secret", ...p }; } },
    paymentMethods: { retrieve: async () => ({ customer: null }), attach: async () => ({}) },
  };
  return { api, stripe };
}

async function seedSignup(tag: string, language: string | null = "fr") {
  const token = `bd_${RUN}_${tag}`; tokens.push(token);
  await pool.query(
    `INSERT INTO pending_signups (token, email, first_name, last_name, company_name, language, expires_at)
     VALUES ($1,$2,'Lea','Martin','', $3, NOW() + INTERVAL '2 hours')`,
    [token, `bd-${RUN}-${tag}@example.test`, language]);
  return { token, email: `bd-${RUN}-${tag}@example.test` };
}
const row = async (token: string) => (await pool.query(`SELECT * FROM pending_signups WHERE token=$1`, [token])).rows[0];

let app: Express;
beforeAll(async () => {
  process.env["API_SECRET_KEY"] = `test-service-${randomUUID()}`;
  ({ default: app } = await import("../app.js"));
});
afterAll(async () => {
  setStripeForTesting(null);
  await pool.query(`DELETE FROM user_sessions WHERE org_id::text = ANY($1)`, [orgIds]).catch(() => undefined);
  await pool.query(`DELETE FROM organizations WHERE id::text = ANY($1)`, [orgIds]).catch(() => undefined);
  await pool.query(`DELETE FROM pending_signups WHERE token = ANY($1)`, [tokens]).catch(() => undefined);
});

describe("POST /api/public/billing-details (nouveau compte, jeton de pre-inscription)", () => {
  it("adresse + societe + TVA valides : 200, persistance sur pending_signups (JSON + colonnes historiques), aucun appel Stripe sans Customer", async () => {
    const { api, stripe } = fakeStripe(); setStripeForTesting(api as never);
    const { token } = await seedSignup("ok");
    const r = await request(app).post("/api/public/billing-details").send({ preRegisterToken: token, companyName: "ACME SAS", billingAddress: ADDR, taxId: "fr 12 345 678 901" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, saved: true, taxId: "pending" });
    const p = await row(token);
    expect(p.billing_details).toMatchObject({ company: "ACME SAS", line1: "12 rue de la Paix", line2: "Bat. B", city: "Paris", postal_code: "75002", country: "FR", taxId: { type: "eu_vat", value: "FR12345678901" } });
    expect(p).toMatchObject({ company_name: "ACME SAS", address: "12 rue de la Paix, Bat. B", city: "Paris", postal_code: "75002", country: "FR", vat: "FR12345678901" });
    expect(stripe.log).toEqual([]);
  });
  it("sans informations de facturation : 200 saved=false (un essai n'est jamais bloque)", async () => {
    const { token } = await seedSignup("none");
    const r = await request(app).post("/api/public/billing-details").send({ preRegisterToken: token });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, saved: false });
    expect((await row(token)).billing_details).toBeNull();
  });
  it("TVA invalide : 400 INVALID_BILLING_DETAILS (champ taxId), RIEN n'est enregistre", async () => {
    const { token } = await seedSignup("badvat");
    const r = await request(app).post("/api/public/billing-details").send({ preRegisterToken: token, billingAddress: ADDR, taxId: "12345" });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "INVALID_BILLING_DETAILS", fields: ["taxId"] });
    expect(JSON.stringify(r.body)).not.toContain("12345");
    expect((await row(token)).billing_details).toBeNull();
  });
  it("adresse incomplete : 400 avec les champs manquants", async () => {
    const { token } = await seedSignup("partial");
    const r = await request(app).post("/api/public/billing-details").send({ preRegisterToken: token, billingAddress: { line1: "1 rue X", country: "FR" } });
    expect(r.status).toBe(400);
    expect(r.body.fields).toEqual(expect.arrayContaining(["city", "postal_code"]));
  });
  it("jeton inconnu ou expire et aucune session : 401 (rien d'ecrit)", async () => {
    const r = await request(app).post("/api/public/billing-details").send({ preRegisterToken: "inconnu", billingAddress: ADDR });
    expect(r.status).toBe(401);
    const { token } = await seedSignup("exp");
    await pool.query(`UPDATE pending_signups SET expires_at = NOW() - INTERVAL '1 minute' WHERE token=$1`, [token]);
    expect((await request(app).post("/api/public/billing-details").send({ preRegisterToken: token, billingAddress: ADDR })).status).toBe(401);
    expect((await row(token)).billing_details).toBeNull();
  });
});

describe("POST /api/public/payment-intent : payload billingAddress", () => {
  it("billingAddress invalide : 400 INVALID_BILLING_DETAILS avant tout appel Stripe", async () => {
    const { api, stripe } = fakeStripe(); setStripeForTesting(api as never);
    const { token } = await seedSignup("pi-bad");
    const r = await request(app).post("/api/public/payment-intent").send({ plan: "standard", addons: {}, preRegisterToken: token, billingAddress: { line1: "x", country: "France" } });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "INVALID_BILLING_DETAILS" });
    expect(stripe.log).toEqual([]);
    expect((await row(token)).billing_details).toBeNull();
  });
  it("billingAddress valide : persistee sur la pre-inscription ; l'intent est cree sans Customer (essai : SetupIntent)", async () => {
    const { api, stripe } = fakeStripe(); setStripeForTesting(api as never);
    const { token } = await seedSignup("pi-ok");
    const r = await request(app).post("/api/public/payment-intent").send({ plan: "standard", addons: {}, preRegisterToken: token, billingAddress: ADDR, companyName: "ACME SAS", taxId: "FR12345678901" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await row(token)).billing_details).toMatchObject({ company: "ACME SAS", country: "FR", taxId: { type: "eu_vat", value: "FR12345678901" } });
    expect(stripe.log).not.toContain("customers.create");
  });
  it("sans billingAddress (adresse saisie plus tard par l'Address Element) : l'intent est cree normalement", async () => {
    const { api } = fakeStripe(); setStripeForTesting(api as never);
    const { token } = await seedSignup("pi-none");
    const r = await request(app).post("/api/public/payment-intent").send({ plan: "standard", addons: {}, preRegisterToken: token });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await row(token)).billing_details).toBeNull();
  });
});

describe("Customer Stripe (simule) cree apres confirmation du paiement", () => {
  it("adresse, nom de facturation (societe), Tax ID eu_vat et langue de facturation ; rejeu sans doublon de Tax ID", async () => {
    const { api, stripe } = fakeStripe();
    const { token } = await seedSignup("cus", "pt-br");
    await request(app).post("/api/public/billing-details").send({ preRegisterToken: token, companyName: "ACME SAS", billingAddress: ADDR, taxId: "FR12345678901" });
    const { customerId } = await ensurePendingSignupStripeCustomer(api as never, token, null);
    const cust = stripe.store.get(customerId)!;
    const upd = cust.updates.at(-1)!;
    expect(upd).toMatchObject({
      name: "ACME SAS", description: "ACME SAS", preferred_locales: ["pt-BR"],
      address: { line1: "12 rue de la Paix", line2: "Bat. B", city: "Paris", postal_code: "75002", country: "FR" },
    });
    expect(cust.taxIds).toEqual([{ type: "eu_vat", value: "FR12345678901" }]);
    // rejeu (webhook + finalize) : le Tax ID n'est pas recree
    await ensurePendingSignupStripeCustomer(api as never, token, null);
    expect(cust.taxIds).toHaveLength(1);
    expect(stripe.log.filter((l) => l === "customers.create")).toHaveLength(1);
  });
  it("sans saisie de facturation : comportement historique (nom de la personne), aucun Tax ID", async () => {
    const { api, stripe } = fakeStripe();
    const { token } = await seedSignup("legacy", "en");
    const { customerId } = await ensurePendingSignupStripeCustomer(api as never, token, null);
    const cust = stripe.store.get(customerId)!;
    expect(cust.updates.at(-1)).toMatchObject({ name: "Lea Martin", preferred_locales: ["en"] });
    expect(cust.updates.at(-1)).not.toHaveProperty("address");
    expect(cust.taxIds).toEqual([]);
  });
  it("Tax ID refuse par Stripe : le Customer est quand meme cree et mis a jour (jamais bloquant)", async () => {
    const { api, stripe } = fakeStripe();
    const { token } = await seedSignup("reject");
    // valeur valide pour notre format mais refusee par Stripe (simulation)
    await saveBillingDetailsForSignup(token, { company: "", line1: "1 rue X", line2: "", city: "Paris", state: "", postal_code: "75001", country: "FR", taxId: { type: "eu_vat", value: "FR00000000REJECT" } });
    const { customerId } = await ensurePendingSignupStripeCustomer(api as never, token, null);
    const cust = stripe.store.get(customerId)!;
    expect(cust.updates.at(-1)).toMatchObject({ address: { line1: "1 rue X", country: "FR" } });
    expect(cust.taxIds).toEqual([]);
  });
});

describe("persistance sur l'organisation", () => {
  it("activation : la saisie de la pre-inscription est copiee sur organizations (billing_details, vat, postal_code)", async () => {
    const { token } = await seedSignup("org");
    await request(app).post("/api/public/billing-details").send({ preRegisterToken: token, companyName: "ACME SAS", billingAddress: ADDR, taxId: "FR12345678901" });
    const orgId = randomUUID(); orgIds.push(orgId);
    await pool.query(`INSERT INTO organizations (id, name, slug, status, plan, owner_email) VALUES ($1,'Org bd',$2,'active','standard',$3)`, [orgId, `bd-${RUN}-org`, `bd-${RUN}-org@example.test`]);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await applySignupBillingDetails(c, { orgId, token });
      await c.query("COMMIT");
    } finally { c.release(); }
    const o = (await pool.query(`SELECT billing_details, vat, postal_code FROM organizations WHERE id=$1`, [orgId])).rows[0];
    expect(o.billing_details).toMatchObject({ company: "ACME SAS", country: "FR", taxId: { type: "eu_vat", value: "FR12345678901" } });
    expect(o).toMatchObject({ vat: "FR12345678901", postal_code: "75002" });
  });
  it("applySignupBillingDetails ne fait jamais echouer l'activation (jeton absent / inconnu)", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await applySignupBillingDetails(c, { orgId: randomUUID(), token: null });
      await applySignupBillingDetails(c, { orgId: randomUUID(), token: "inconnu" });
      await c.query("COMMIT");
    } finally { c.release(); }
  });
  it("compte existant (session) : persiste sur organizations et met a jour le Customer Stripe (adresse + Tax ID)", async () => {
    const { api, stripe } = fakeStripe(); setStripeForTesting(api as never);
    const orgId = randomUUID(); orgIds.push(orgId);
    stripe.store.set(`cus_exist_${RUN}`, { id: `cus_exist_${RUN}`, email: "x@example.test", metadata: {}, updates: [], taxIds: [] });
    await pool.query(`INSERT INTO organizations (id, name, slug, status, plan, owner_email, stripe_customer_id) VALUES ($1,'Org existante',$2,'active','pro',$3,$4)`,
      [orgId, `bd-${RUN}-ex`, `bd-${RUN}-ex@example.test`, `cus_exist_${RUN}`]);
    const { createSession } = await import("./sessions.js");
    const bearer = await createSession({ userId: randomUUID(), userUuid: randomUUID(), orgId, email: `bd-${RUN}-ex@example.test`, role: "owner" });
    const r = await request(app).post("/api/public/billing-details").set("Authorization", `Bearer ${bearer}`)
      .send({ billingAddress: { ...ADDR, country: "DE", postal_code: "10115", city: "Berlin" }, taxId: "DE123456789", companyName: "Beispiel GmbH" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, saved: true, taxId: "added" });
    const o = (await pool.query(`SELECT billing_details FROM organizations WHERE id=$1`, [orgId])).rows[0];
    expect(o.billing_details).toMatchObject({ company: "Beispiel GmbH", city: "Berlin", country: "DE", taxId: { type: "eu_vat", value: "DE123456789" } });
    const cust = stripe.store.get(`cus_exist_${RUN}`)!;
    expect(cust.updates.at(-1)).toMatchObject({ name: "Beispiel GmbH", address: { country: "DE", city: "Berlin" } });
    expect(cust.taxIds).toEqual([{ type: "eu_vat", value: "DE123456789" }]);
  });
  it("round-trip : loadBillingDetailsForSignup relit une saisie valide", async () => {
    const { token } = await seedSignup("rt");
    const parsed = parseBillingDetails({ billingAddress: ADDR, companyName: "ACME", taxId: "FR12345678901" });
    if (!parsed.ok || !parsed.value) throw new Error("parse");
    await saveBillingDetailsForSignup(token, parsed.value);
    expect(await loadBillingDetailsForSignup(token)).toEqual(parsed.value);
  });
});
