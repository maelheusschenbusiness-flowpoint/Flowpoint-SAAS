/**
 * Non-regression du controle d'acces payant (PAID_ACCESS_MODE=enforce) — application COMPLETE (orgContext →
 * requirePaidAccess → requireAuth → routes reelles) sur PostgreSQL reel, avec organisations et sessions de TEST.
 *
 * Garanties verrouillees :
 *  1. un compte ACTIF n'est JAMAIS bloque (toutes methodes, routes representatives) ;
 *  2. un compte past_due DANS la grace garde l'acces complet ;
 *  3. past_due HORS grace / annule apres la periode : LECTURE SEULE — les lectures et exports passent, les ecritures
 *     sont refusees en 402 SUBSCRIPTION_READ_ONLY, AUCUNE donnee n'est perdue, facturation / reactivation / compte
 *     restent possibles ;
 *  4. essai expire (pending_billing) : fonctionnalites payantes bloquees (402 SUBSCRIPTION_REQUIRED), mais /me,
 *     facturation, plans et export restent joignables ;
 *  5. add-ons : les droits achetes restent honores quand l'acces est complet ; la lecture seule ne les supprime pas ;
 *  6. webhooks Stripe : jamais bloques (ni 402 ni 503), quel que soit l'etat de l'organisation du porteur de session ;
 *  7. isolation : bloquer l'organisation A ne bloque pas l'organisation B.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

process.env["PAID_ACCESS_MODE"] = "enforce";
process.env["PAID_ACCESS_CACHE_TTL_MS"] = "0";
// Les webhooks exigent desormais une signature valide (lot 3b : plus de mode ouvert, secret absent => 503).
// Le test mesure l'ACCES (jamais 402/503 d'acces payant) : l'evenement est donc signe avec un secret de test.
const WEBHOOK_SECRET_TEST = "whsec_test_paid_access_regression";
process.env["STRIPE_TEST_KEY"] = process.env["STRIPE_TEST_KEY"] || "sk_test_paid_access_regression";
process.env["STRIPE_TEST_WEBHOOK_SECRET"] = WEBHOOK_SECRET_TEST;

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());

import request from "supertest";
import { randomUUID } from "node:crypto";
import express, { type Express } from "express";
import { pool } from "@workspace/db";
import Stripe from "stripe";

let app: Express;
let dbOk = false;

const inDays  = (n: number) => new Date(Date.now() + n * 86400_000).toISOString();
const agoDays = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

interface Org { id: string; token: string }
const orgs: Org[] = [];

async function creerOrg(etat: {
  status: string; plan?: string; subId?: string | null; periodEnd?: string | null; pastDueSince?: string | null;
  trialEndsAt?: string | null; cancelAtPeriodEnd?: boolean; qa?: boolean;
}): Promise<Org> {
  const { createSession } = await import("../services/sessions.js");
  const id = randomUUID();
  await pool.query(
    `INSERT INTO organizations (id, name, plan, subscription_status, owner_email, stripe_customer_id, stripe_subscription_id,
                                current_period_end, past_due_since, trial_ends_at, trial_consumed_at, cancel_at_period_end, is_internal_qa)
     VALUES ($1,'Test acces payant',$2,$3,$4,$5,$6,$7,$8,$9,NOW() - INTERVAL '40 days',$10,$11)`,
    [id, etat.plan ?? "pro", etat.status, `paid-${id.slice(0, 8)}@test.invalid`, `cus_t_${id.slice(0, 8)}`,
     etat.subId === undefined ? `sub_t_${id.slice(0, 8)}` : etat.subId,
     etat.periodEnd ?? null, etat.pastDueSince ?? null, etat.trialEndsAt ?? null, etat.cancelAtPeriodEnd === true, etat.qa === true]);
  const token = await createSession({ userId: randomUUID(), userUuid: randomUUID(), orgId: id, email: `owner-${id.slice(0, 8)}@test.invalid`, role: "owner" });
  const o = { id, token };
  orgs.push(o);
  return o;
}

beforeAll(async () => {
  try { await pool.query("SELECT 1"); dbOk = true; } catch { dbOk = false; return; }
  process.env["API_SECRET_KEY"] = `test-service-${randomUUID()}`;
  ({ default: app } = await import("../app.js"));
});

afterAll(async () => {
  if (!dbOk) return;
  const ids = orgs.map((o) => o.id);
  for (const t of ["monitors", "org_addons", "user_prefs", "audits"]) await pool.query(`DELETE FROM ${t} WHERE org_id::text = ANY($1)`, [ids]).catch(() => undefined);
  await pool.query(`DELETE FROM user_sessions WHERE org_id::text = ANY($1)`, [ids]).catch(() => undefined);
  await pool.query(`DELETE FROM organizations WHERE id::text = ANY($1)`, [ids]).catch(() => undefined);
});

const bloque = (r: { status: number; body: { code?: string } }) =>
  (r.status === 402 && ["SUBSCRIPTION_REQUIRED", "SUBSCRIPTION_READ_ONLY"].includes(r.body?.code ?? "")) ||
  (r.status === 503 && r.body?.code === "BILLING_STATE_UNAVAILABLE");

/** Routes representatives de l'application reelle : lectures et ecritures, donnees, IA, equipe, parametres. */
const ROUTES: Array<[string, string, Record<string, unknown>?]> = [
  ["get", "/api/me"], ["get", "/api/overview"], ["get", "/api/audits"], ["get", "/api/monitors"], ["get", "/api/reports"],
  ["get", "/api/keywords"], ["get", "/api/competitors"], ["get", "/api/team"], ["get", "/api/addons"], ["get", "/api/ai-credits"],
  ["get", "/api/settings/data-export"], ["get", "/api/billing/subscription"], ["get", "/api/plans/catalog"],
  ["post", "/api/audits", { url: "https://example.com" }], ["post", "/api/monitors", { name: "m", url: "https://example.com" }],
  ["post", "/api/keywords", { keyword: "test" }], ["post", "/api/ai/chat", { message: "bonjour" }],
  ["patch", "/api/me/settings", { timezone: "Europe/Paris" }], ["patch", "/api/preferences", {}], ["post", "/api/team/invite", { email: "x@test.invalid", role: "member" }],
  ["delete", "/api/monitors/00000000-0000-4000-8000-000000000000"],
];

describe("1. compte ACTIF : jamais bloque", () => {
  it("aucune route representative ne repond 402 SUBSCRIPTION_* ni 503 BILLING_STATE_UNAVAILABLE", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "active", subId: "sub_active_1", periodEnd: inDays(20) });
    for (const [m, p, body] of ROUTES) {
      const r = await (request(app) as any)[m](p).set(bearer(o.token)).send(body ?? {});
      expect(bloque(r), `${m.toUpperCase()} ${p} → ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`).toBe(false);
    }
    const me = await request(app).get("/api/me").set(bearer(o.token));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ accessMode: "full", readOnly: false, paidAccessMode: "enforce", hasPremiumAccess: true, mustCompleteBilling: false });
  });
  it("actif avec annulation programmee et periode future : acces complet", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "active", subId: "sub_c", periodEnd: inDays(5), cancelAtPeriodEnd: true });
    const r = await request(app).post("/api/monitors").set(bearer(o.token)).send({ name: "m", url: "https://example.com" });
    expect(bloque(r)).toBe(false);
    const me = await request(app).get("/api/me").set(bearer(o.token));
    expect(me.body).toMatchObject({ accessMode: "full", cancelAtPeriodEnd: true, accessReason: "active_cancel_scheduled" });
  });
});

describe("1b. organisation QA interne (is_internal_qa) : jamais bloquee", () => {
  it("statut none, sans abonnement, plan ultra : toutes les routes representatives restent ouvertes ; sans le drapeau elle est bloquee", async () => {
    if (!dbOk) return;
    const qa = await creerOrg({ status: "none", plan: "ultra", subId: null, qa: true });
    for (const [m, p, body] of ROUTES) {
      const r = await (request(app) as any)[m](p).set(bearer(qa.token)).send(body ?? {});
      expect(bloque(r), `QA ${m.toUpperCase()} ${p} → ${r.status}`).toBe(false);
    }
    const sans = await creerOrg({ status: "none", plan: "ultra", subId: null });
    expect((await request(app).get("/api/overview").set(bearer(sans.token))).status).toBe(402);
  });
});

describe("2. past_due DANS la grace : acces complet conserve", () => {
  for (const jours of [0, 1, 2]) {
    it(`past_due depuis ${jours} jour(s) : aucune ecriture refusee`, async () => {
      if (!dbOk) return;
      const o = await creerOrg({ status: "past_due", subId: "sub_pd", pastDueSince: agoDays(jours), periodEnd: inDays(25) });
      for (const [m, p, body] of ROUTES) {
        const r = await (request(app) as any)[m](p).set(bearer(o.token)).send(body ?? {});
        expect(bloque(r), `${m.toUpperCase()} ${p} → ${r.status}`).toBe(false);
      }
      const me = await request(app).get("/api/me").set(bearer(o.token));
      expect(me.body).toMatchObject({ accessMode: "full", accessReason: "past_due_grace", readOnly: false });
      expect(me.body.graceEndsAt).toBeTruthy();
    });
  }
});

describe("3. HORS grace / annule apres la periode : lecture seule, aucune perte de donnees", () => {
  const cas: Array<[string, Parameters<typeof creerOrg>[0]]> = [
    ["past_due depuis 4 jours", { status: "past_due", subId: "sub_pd", pastDueSince: agoDays(4), periodEnd: inDays(25) }],
    ["past_due depuis 40 jours", { status: "past_due", subId: "sub_pd", pastDueSince: agoDays(40), periodEnd: agoDays(10) }],
    ["canceled, periode echue", { status: "canceled", subId: "sub_cx", periodEnd: agoDays(2) }],
    ["unpaid", { status: "unpaid", subId: "sub_up" }],
    ["active + annulation programmee, periode echue (webhook manquant)", { status: "active", subId: "sub_a", periodEnd: agoDays(1), cancelAtPeriodEnd: true }],
  ];
  for (const [label, etat] of cas) {
    it(`${label} : lectures et exports passent, ecritures 402 READ_ONLY`, async () => {
      if (!dbOk) return;
      const o = await creerOrg(etat);
      for (const [m, p, body] of ROUTES) {
        const r = await (request(app) as any)[m](p).set(bearer(o.token)).send(body ?? {});
        if (m === "get") {
          expect(bloque(r), `GET ${p} doit rester ouvert → ${r.status}`).toBe(false);
          if (p === "/api/overview") expect(r.headers["x-fp-access-mode"]).toBe("read_only");
        } else if (p.startsWith("/api/me/") || p === "/api/preferences" || p === "/api/team/invite" || p.startsWith("/api/team")) {
          // /me/settings est une ecriture metier (refusee) ; /preferences = compte (permise) ; /team/invite : ecriture metier
          if (p === "/api/preferences") expect(bloque(r), `${m} ${p}`).toBe(false);
          else { expect(r.status, `${m} ${p}`).toBe(402); expect(r.body.code).toBe("SUBSCRIPTION_READ_ONLY"); }
        } else {
          expect(r.status, `${m.toUpperCase()} ${p}`).toBe(402);
          expect(r.body.code).toBe("SUBSCRIPTION_READ_ONLY");
          expect(r.body.recovery.reactivate).toBe("/api/billing/reactivate");
        }
      }
      const me = await request(app).get("/api/me").set(bearer(o.token));
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ accessMode: "read_only", readOnly: true, hasPremiumAccess: false, mustCompleteBilling: true });
    });
  }

  it("AUCUNE donnee perdue : lignes conservees, suppression refusee, export complet", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "past_due", subId: "sub_pd", pastDueSince: agoDays(10), periodEnd: inDays(20) });
    const mon = await pool.query<{ id: string }>(
      `INSERT INTO monitors (id, org_id, name, url) VALUES (gen_random_uuid()::text,$1,'Moniteur conserve','https://example.com') RETURNING id`, [o.id]);
    const id = mon.rows[0]!.id;
    const del = await request(app).delete(`/api/monitors/${id}`).set(bearer(o.token));
    expect(del.status).toBe(402);
    const patch = await request(app).patch(`/api/monitors/${id}`).set(bearer(o.token)).send({ name: "modifie" });
    expect(patch.status).toBe(402);
    const row = await pool.query(`SELECT name FROM monitors WHERE id=$1`, [id]);
    expect(row.rows[0]?.name).toBe("Moniteur conserve");
    const exp = await request(app).get("/api/settings/data-export").set(bearer(o.token));
    // Jamais refuse par le controle d'acces. (Sur une base issue du seul `pnpm run migrate`, certaines colonnes creees par
    // init-*.ts au demarrage manquent et l'export peut repondre 500 : defaut de schema de test, sans rapport avec l'acces.)
    expect(bloque(exp), JSON.stringify(exp.body)).toBe(false);
    if (exp.status === 200) expect(JSON.stringify(exp.body)).toContain("Moniteur conserve");
    // l'etat d'abonnement n'a pas ete modifie par les refus
    const st = await pool.query(`SELECT subscription_status, stripe_subscription_id FROM organizations WHERE id=$1`, [o.id]);
    expect(st.rows[0]).toMatchObject({ subscription_status: "past_due", stripe_subscription_id: "sub_pd" });
  });

  it("paiement et regularisation toujours possibles : /billing/*, /plans, /auth, /me, /public ne sont jamais refuses", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "past_due", subId: "sub_pd", pastDueSince: agoDays(10), periodEnd: inDays(20) });
    const chemins: Array<[string, string]> = [
      ["get", "/api/billing/subscription"], ["post", "/api/billing/portal"], ["post", "/api/billing/reactivate"],
      ["post", "/api/billing/checkout-ai-credits"], ["get", "/api/plans/catalog"], ["post", "/api/auth/logout"],
      ["patch", "/api/me"], ["post", "/api/onboarding/complete"], ["delete", "/api/billing/account"],
    ];
    for (const [m, p] of chemins) {
      const r = await (request(app) as any)[m](p).set(bearer(o.token)).send({});
      expect(bloque(r), `${m.toUpperCase()} ${p} → ${r.status}`).toBe(false);
    }
  }, 30000);
});

describe("4. essai expire / abonnement jamais finalise : paiement bloque, regularisation ouverte", () => {
  it("pending_billing : fonctionnalites payantes 402 SUBSCRIPTION_REQUIRED ; /me, facturation, plans, export ouverts", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "pending_billing", subId: null, trialEndsAt: agoDays(3) });
    for (const p of ["/api/overview", "/api/audits", "/api/monitors", "/api/reports"]) {
      const r = await request(app).get(p).set(bearer(o.token));
      expect(r.status, p).toBe(402);
      expect(r.body.code).toBe("SUBSCRIPTION_REQUIRED");
    }
    const w = await request(app).post("/api/audits").set(bearer(o.token)).send({ url: "https://example.com" });
    expect(w.status).toBe(402);
    for (const p of ["/api/me", "/api/billing/subscription", "/api/plans/catalog", "/api/settings/data-export", "/api/addons"]) {
      const r = await request(app).get(p).set(bearer(o.token));
      expect(bloque(r), `${p} → ${r.status}`).toBe(false);
    }
    const me = await request(app).get("/api/me").set(bearer(o.token));
    expect(me.body).toMatchObject({ accessMode: "blocked", mustCompleteBilling: true });
  });
  it("essai Stripe expire sans souscription (trialing sans subId, trial echu) : bloque", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "trialing", subId: null, trialEndsAt: agoDays(1) });
    const r = await request(app).get("/api/overview").set(bearer(o.token));
    expect(r.status).toBe(402);
    expect(r.body.code).toBe("SUBSCRIPTION_REQUIRED");
  });
  it("essai valide : acces complet", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "trialing", subId: "sub_trial", trialEndsAt: inDays(10) });
    const r = await request(app).post("/api/monitors").set(bearer(o.token)).send({ name: "m", url: "https://example.com" });
    expect(bloque(r)).toBe(false);
  });
});

describe("5. add-ons et quotas : droits honores en acces complet, intacts en lecture seule", () => {
  async function appAddon() {
    const { requireAddon } = await import("./planGate.js");
    const { orgContext } = await import("./orgContext.js");
    const { requirePaidAccess } = await import("./requirePaidAccess.js");
    const a = express();
    a.use(express.json());
    a.use(orgContext);
    a.use("/api", requirePaidAccess);
    a.use("/api/whitelabel-test", requireAddon("seoChangeImpact", "SEO Change Impact"));
    a.all("/api/whitelabel-test/*splat", (_q, r) => { r.json({ ok: true }); });
    return a;
  }
  it("add-on achete sur un plan standard : GET/POST passent en acces complet ; sans add-on : 403 inchange", async () => {
    if (!dbOk) return;
    const a = await appAddon();
    const avec = await creerOrg({ status: "active", plan: "standard", subId: "sub_ad", periodEnd: inDays(10) });
    await pool.query(`INSERT INTO org_addons (id, org_id, addon_key, active) VALUES (gen_random_uuid()::text,$1,'seoChangeImpact',true)`, [avec.id]);
    const sans = await creerOrg({ status: "active", plan: "standard", subId: "sub_ad2", periodEnd: inDays(10) });
    expect((await request(a).get("/api/whitelabel-test/x").set(bearer(avec.token))).status).toBe(200);
    expect((await request(a).post("/api/whitelabel-test/x").set(bearer(avec.token)).send({})).status).toBe(200);
    const refus = await request(a).get("/api/whitelabel-test/x").set(bearer(sans.token));
    expect([402, 403]).toContain(refus.status);
    expect(refus.body.code).not.toBe("SUBSCRIPTION_READ_ONLY");
  });
  it("lecture seule : l'add-on n'est PAS supprime (ligne conservee), lecture ok, ecriture 402", async () => {
    if (!dbOk) return;
    const a = await appAddon();
    const o = await creerOrg({ status: "past_due", plan: "standard", subId: "sub_ad3", pastDueSince: agoDays(9), periodEnd: inDays(10) });
    await pool.query(`INSERT INTO org_addons (id, org_id, addon_key, active) VALUES (gen_random_uuid()::text,$1,'seoChangeImpact',true)`, [o.id]);
    expect((await request(a).get("/api/whitelabel-test/x").set(bearer(o.token))).status).toBe(200);
    const w = await request(a).post("/api/whitelabel-test/x").set(bearer(o.token)).send({});
    expect(w.status).toBe(402);
    expect(w.body.code).toBe("SUBSCRIPTION_READ_ONLY");
    const row = await pool.query(`SELECT active FROM org_addons WHERE org_id=$1 AND addon_key='seoChangeImpact'`, [o.id]);
    expect(row.rows[0]?.active).toBe(true);
  });
  it("l'achat de credits IA / d'add-ons reste joignable pour un compte bloque (regularisation), pas la consommation", async () => {
    if (!dbOk) return;
    const o = await creerOrg({ status: "pending_billing", subId: null });
    const usage = await request(app).get("/api/ai-credits/usage").set(bearer(o.token));
    expect(bloque(usage)).toBe(false);
    const consume = await request(app).post("/api/ai-credits/consume").set(bearer(o.token)).send({ feature: "audit_analysis" });
    expect(consume.status).toBe(402);
    expect(consume.body.code).toBe("SUBSCRIPTION_REQUIRED");
  });
});

describe("6. webhooks Stripe : jamais bloques", () => {
  for (const [label, etat] of [
    ["lecture seule", { status: "past_due", subId: "sub_w", pastDueSince: agoDays(9), periodEnd: inDays(5) }],
    ["bloque", { status: "pending_billing", subId: null }],
    ["actif", { status: "active", subId: "sub_w2", periodEnd: inDays(5) }],
  ] as const) {
    it(`organisation ${label} (meme avec un jeton de session) : POST /webhooks/stripe et /billing/webhook ne renvoient ni 402 ni 503`, async () => {
      if (!dbOk) return;
      const o = await creerOrg(etat);
      for (const p of ["/api/webhooks/stripe", "/api/billing/webhook"]) {
        // Evenement inoffensif (type inconnu) : seul l'acces est mesure, jamais une transition d'abonnement.
        const evt = JSON.stringify({ id: `evt_noop_${randomUUID()}`, object: "event", type: "test.noop", livemode: false, data: { object: {} } });
        const signature = Stripe.webhooks.generateTestHeaderString({ payload: evt, secret: WEBHOOK_SECRET_TEST });
        const sansSession = await request(app).post(p).set("Content-Type", "application/json").set("stripe-signature", signature).send(evt);
        const avecSession = await request(app).post(p).set(bearer(o.token)).set("Content-Type", "application/json").set("stripe-signature", signature).send(evt);
        for (const r of [sansSession, avecSession]) {
          expect(r.status, `${p} ${label} ${JSON.stringify(r.body)}`).not.toBe(402);
          expect(r.status, `${p} ${label}`).not.toBe(503);
          expect(r.body?.code).not.toBe("SUBSCRIPTION_READ_ONLY");
          expect(r.body?.code).not.toBe("SUBSCRIPTION_REQUIRED");
        }
        // meme reponse avec ou sans session : le webhook ignore l'organisation du porteur
        expect(avecSession.status).toBe(sansSession.status);
      }
    });
  }
});

describe("7. isolation entre organisations", () => {
  it("l'etat de A (lecture seule) ne s'applique pas a B (active) et inversement", async () => {
    if (!dbOk) return;
    const a = await creerOrg({ status: "canceled", subId: "sub_a", periodEnd: agoDays(5) });
    const b = await creerOrg({ status: "active", subId: "sub_b", periodEnd: inDays(20) });
    const wa = await request(app).post("/api/monitors").set(bearer(a.token)).send({ name: "m", url: "https://example.com" });
    const wb = await request(app).post("/api/monitors").set(bearer(b.token)).send({ name: "m", url: "https://example.com" });
    expect(wa.status).toBe(402);
    expect(bloque(wb)).toBe(false);
  });
  it("une ecriture d'etat (reactivation) leve la lecture seule des la requete suivante (cache invalide)", async () => {
    if (!dbOk) return;
    process.env["PAID_ACCESS_CACHE_TTL_MS"] = "30000";
    try {
      const o = await creerOrg({ status: "past_due", subId: "sub_r", pastDueSince: agoDays(9), periodEnd: inDays(5) });
      const w1 = await request(app).post("/api/monitors").set(bearer(o.token)).send({ name: "m", url: "https://example.com" });
      expect(w1.status).toBe(402);
      const { persistOrgData } = await import("../services/org-data.js");
      await persistOrgData(o.id, { subscriptionStatus: "active" });
      const w2 = await request(app).post("/api/monitors").set(bearer(o.token)).send({ name: "m", url: "https://example.com" });
      expect(bloque(w2)).toBe(false);
      const row = await pool.query(`SELECT past_due_since FROM organizations WHERE id=$1`, [o.id]);
      expect(row.rows[0].past_due_since).toBeNull(); // le retour actif remet l'horodatage a zero
    } finally { process.env["PAID_ACCESS_CACHE_TTL_MS"] = "0"; }
  });
});
