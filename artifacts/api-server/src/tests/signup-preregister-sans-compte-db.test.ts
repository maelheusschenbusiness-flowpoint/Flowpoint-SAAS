/**
 * Lot 4b — pré-inscription = UNE LIGNE `pending_signups`, rien d'autre (PostgreSQL réel, Stripe simulé).
 *
 * Aucun appel Stripe réel : un faux client Stripe en mémoire trace chaque appel.
 *
 *  A. pré-inscription : ligne pending seulement — ni utilisateur, ni organisation, ni coquille org_settings,
 *     ni appel Stripe (Customer) ;
 *  B. parcours complet : pré-inscription → Customer créé/réutilisé au checkout → activation (utilisateur +
 *     organisation) ; le jeton est consommé ;
 *  C. activation idempotente : rejeu, double clic simultané (webhook + finalize) → un seul utilisateur,
 *     une seule organisation ;
 *  D. abandon : aucune donnée utilisateur persistante ; purge des pending expirés ; reliquats historiques
 *     purgés sans jamais toucher un compte actif, un propriétaire ni une inscription en cours ;
 *  E. double clic / retry de pré-inscription : un seul jeton, Customer ancré conservé ;
 *  F. e-mail déjà inscrit (utilisateur actif, propriétaire d'organisation, membre) → 409, rien d'écrit ;
 *  G. expiration : ligne expirée non purgée → ressuscitée avec le MÊME jeton, expiration jamais raccourcie ;
 *  H. reprise Google : le callback réutilise le jeton existant (Customer conservé), n'écrit aucun utilisateur ;
 *  I. ancien contrat : un compte `pending` historique reprend sans 409 et est activé normalement.
 * Ignoré sans DATABASE_URL.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { randomBytes, randomUUID } from "node:crypto";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const HAS_DB = !!process.env["DATABASE_URL"];
const RUN = Date.now().toString(36);
let ipSeq = 0;
const nextIp = () => `10.46.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
const mail = (tag: string) => `lot4b-${tag}-${RUN}-${Math.random().toString(36).slice(2, 6)}@exemple-test.fr`;

/** Faux Stripe en mémoire : trace chaque appel, converge via la clé d'idempotence. */
function makeFakeStripe() {
  const customers = new Map<string, { id: string; email: string; metadata: Record<string, string>; deleted?: boolean }>();
  const byKey = new Map<string, string>();
  const calls: string[] = [];
  let seq = 0;
  const stripe = {
    calls,
    customers: {
      retrieve: async (id: string) => { calls.push("customers.retrieve"); const c = customers.get(id); if (!c) throw new Error("No such customer"); return c; },
      list: async ({ email }: { email: string }) => { calls.push("customers.list"); return { data: [...customers.values()].filter((c) => c.email === email) }; },
      create: async (p: { email: string; metadata: Record<string, string> }, o?: { idempotencyKey?: string }) => {
        calls.push("customers.create");
        const k = o?.idempotencyKey;
        if (k && byKey.has(k)) return customers.get(byKey.get(k)!)!;
        const c = { id: `cus_fake_${++seq}`, email: p.email, metadata: p.metadata };
        customers.set(c.id, c); if (k) byKey.set(k, c.id);
        return c;
      },
      update: async () => { calls.push("customers.update"); return {}; },
      del: async () => { calls.push("customers.del"); return {}; },
    },
    subscriptions: { list: async () => { calls.push("subscriptions.list"); return { data: [] }; } },
    paymentMethods: { retrieve: async () => ({ customer: null }), attach: async () => ({}) },
  };
  return stripe;
}

describe.skipIf(!HAS_DB)("lot 4b — pré-inscription sans compte (PostgreSQL réel, Stripe simulé)", async () => {
  const { pool } = await import("@workspace/db");
  const { default: authRouter } = await import("../routes/auth.js");
  const { activateNewSignup } = await import("../routes/stripe-webhook.js");
  const { ensurePendingSignupStripeCustomer } = await import("../services/pending-signup-stripe-customer.js");
  const { purgeAbandonedSignups } = await import("../services/signup-cleanup.js");
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api", authRouter);
  const emails: string[] = [];
  const post = (body: Record<string, unknown>, ip = nextIp()) =>
    request(app).post("/api/auth/pre-register").set("x-forwarded-for", ip).send(body);
  const form = (email: string, extra: Record<string, unknown> = {}) => ({ firstName: "Léa", lastName: "Martin", email, language: "fr", ...extra });
  const count = async (sql: string, v: unknown[]) => (await pool.query(sql, v)).rows[0].n as number;
  const nUsers = (e: string) => count(`SELECT count(*)::int n FROM users WHERE lower(email)=lower($1)`, [e]);
  const nOrgs = (e: string) => count(`SELECT count(*)::int n FROM organizations WHERE lower(owner_email)=lower($1)`, [e]);
  const nShells = (e: string) => count(`SELECT count(*)::int n FROM org_settings WHERE lower(org_id)=lower($1)`, [e]);
  const nPending = (e: string) => count(`SELECT count(*)::int n FROM pending_signups WHERE lower(email)=lower($1) AND consumed_at IS NULL`, [e]);
  const pendingRow = async (e: string) =>
    (await pool.query(`SELECT * FROM pending_signups WHERE lower(email)=lower($1) AND consumed_at IS NULL`, [e])).rows[0];
  const activate = (token: string, email: string, customerId: string) =>
    activateNewSignup({
      preRegToken: token, orgId: email, customerId, subscriptionId: `sub_fake_${token.slice(0, 8)}`,
      selectedPlan: "standard", isTrial: true, trialEndsAt: new Date(Date.now() + 14 * 86400_000),
    });

  beforeAll(async () => {
    // Les tables users / organization_members sont créées par le démarrage (idempotent), pas par `migrate`.
    const { initPhase1Users } = await import("../services/init-phase1-users.js");
    await initPhase1Users();
    // Prérequis posés au démarrage en production (non créés par `migrate`) : posés ici de façon idempotente.
    await pool.query(`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ`);
    await pool.query(`CREATE TABLE IF NOT EXISTS checkout_post_tokens (
      token_hash TEXT PRIMARY KEY, stripe_session_id TEXT UNIQUE NOT NULL, stripe_event_id TEXT, org_id TEXT NOT NULL,
      email TEXT NOT NULL, pre_register_token TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '15 minutes')`);
    await pool.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS language TEXT`);
  });
  afterAll(async () => {
    const low = emails.map((e) => e.toLowerCase());
    const orgs = (await pool.query(`SELECT id::text id FROM organizations WHERE lower(owner_email) = ANY($1)`, [low])).rows.map((r) => r.id as string);
    await pool.query(`DELETE FROM user_prefs WHERE org_id = ANY($1)`, [orgs]).catch(() => {});
    await pool.query(`DELETE FROM org_settings WHERE lower(org_id) = ANY($1) OR org_id = ANY($2)`, [low, orgs]).catch(() => {});
    await pool.query(`DELETE FROM organization_members WHERE organization_id::text = ANY($1)`, [orgs]).catch(() => {});
    await pool.query(`DELETE FROM organizations WHERE id::text = ANY($1)`, [orgs]).catch(() => {});
    await pool.query(`DELETE FROM pending_signups WHERE lower(email) = ANY($1)`, [low]);
    await pool.query(`DELETE FROM users WHERE lower(email) = ANY($1)`, [low]);
  });

  describe("A — la pré-inscription ne crée aucun compte", () => {
    it("ligne pending seulement : zéro utilisateur, organisation, coquille org_settings, appel Stripe", async () => {
      const email = mail("a1"); emails.push(email);
      const r = await post(form(email));
      expect(r.status).toBe(200);
      expect(await nPending(email)).toBe(1);
      expect([await nUsers(email), await nOrgs(email), await nShells(email)]).toEqual([0, 0, 0]);
      const p = await pendingRow(email);
      expect(p.token).toBe(r.body.preRegisterToken);
      expect(p.stripe_customer_id).toBeNull();
      expect(p.language).toBe("fr");
      expect(new Date(p.expires_at).getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe("B/C — parcours complet jusqu'à l'activation, idempotente", () => {
    it("pré-inscription → Customer au checkout (réutilisé) → activation : utilisateur + organisation, jeton consommé", async () => {
      const email = mail("b1"); emails.push(email);
      const token = (await post(form(email, { language: "de" }))).body.preRegisterToken as string;
      const stripe = makeFakeStripe();
      const c1 = await ensurePendingSignupStripeCustomer(stripe as never, token, null);
      const c2 = await ensurePendingSignupStripeCustomer(stripe as never, token, null);
      expect(c2.customerId).toBe(c1.customerId);
      expect(stripe.calls.filter((c) => c === "customers.create")).toHaveLength(1);
      expect((await pendingRow(email)).stripe_customer_id).toBe(c1.customerId);
      expect([await nUsers(email), await nOrgs(email)]).toEqual([0, 0]); // le Customer n'est pas un compte
      await activate(token, email, c1.customerId);
      expect([await nUsers(email), await nOrgs(email)]).toEqual([1, 1]);
      const u = (await pool.query(`SELECT status, email_verified FROM users WHERE lower(email)=lower($1)`, [email])).rows[0];
      expect(u).toEqual({ status: "active", email_verified: true });
      const o = (await pool.query(`SELECT stripe_customer_id, language, subscription_status FROM organizations WHERE lower(owner_email)=lower($1)`, [email])).rows[0];
      expect(o).toMatchObject({ stripe_customer_id: c1.customerId, language: "de", subscription_status: "trialing" });
      expect(await nPending(email)).toBe(0);
      expect(stripe.calls).not.toContain("customers.del");
    });
    it("rejeu de l'activation (webhook rejoué) : toujours un seul utilisateur et une seule organisation", async () => {
      const email = mail("c1"); emails.push(email);
      const token = (await post(form(email))).body.preRegisterToken as string;
      await activate(token, email, "cus_replay");
      await activate(token, email, "cus_replay").catch(() => {});
      await activate(token, email, "cus_replay").catch(() => {});
      expect([await nUsers(email), await nOrgs(email)]).toEqual([1, 1]);
    });
    it("double clic : deux activations simultanées (webhook + finalize) → une seule organisation", async () => {
      const email = mail("c2"); emails.push(email);
      const token = (await post(form(email))).body.preRegisterToken as string;
      await Promise.allSettled([activate(token, email, "cus_dbl"), activate(token, email, "cus_dbl"), activate(token, email, "cus_dbl")]);
      expect([await nUsers(email), await nOrgs(email)]).toEqual([1, 1]);
    });
  });

  describe("D — abandon de panier", () => {
    it("abandon : aucune donnée utilisateur ; la purge supprime le pending expiré, sans appel Stripe", async () => {
      const email = mail("d1"); emails.push(email);
      const token = (await post(form(email))).body.preRegisterToken as string;
      const stripe = makeFakeStripe();
      await ensurePendingSignupStripeCustomer(stripe as never, token, null);
      expect([await nUsers(email), await nOrgs(email), await nShells(email)]).toEqual([0, 0, 0]);
      await pool.query(`UPDATE pending_signups SET expires_at = NOW() - INTERVAL '2 hours' WHERE token=$1`, [token]);
      const res = await purgeAbandonedSignups(pool);
      expect(res.pendingSignups).toBeGreaterThanOrEqual(1);
      expect(await nPending(email)).toBe(0);
      expect([await nUsers(email), await nOrgs(email), await nShells(email)]).toEqual([0, 0, 0]);
      expect(stripe.calls).not.toContain("customers.del"); // jamais de suppression automatique de Customer
    });
    it("une ligne expirée depuis moins d'une heure n'est pas purgée (webhook tardif)", async () => {
      const email = mail("d2"); emails.push(email);
      const token = (await post(form(email))).body.preRegisterToken as string;
      await pool.query(`UPDATE pending_signups SET expires_at = NOW() - INTERVAL '10 minutes' WHERE token=$1`, [token]);
      await purgeAbandonedSignups(pool);
      expect(await nPending(email)).toBe(1);
    });
    it("reliquats historiques : purgés si anciens ET isolés ; compte actif, propriétaire et inscription en cours épargnés", async () => {
      const old = "NOW() - INTERVAL '10 days'";
      const mk = async (tag: string, status: string) => {
        const e = mail(tag); emails.push(e); const id = randomUUID();
        await pool.query(`INSERT INTO users (id,email,status,created_at) VALUES ($1,$2,$3,${old})`, [id, e, status]);
        return { e, id };
      };
      const orphan = await mk("d3-orphan", "pending");
      const active = await mk("d3-active", "active");
      const resuming = await mk("d3-resuming", "pending");
      const owner = await mk("d3-owner", "pending");
      const recent = await mk("d3-recent", "pending");
      await pool.query(`UPDATE users SET created_at = NOW() WHERE id=$1`, [recent.id]);
      await pool.query(`INSERT INTO pending_signups (token,email,first_name,last_name,company_name) VALUES ($1,$2,'A','B','')`, [randomUUID(), resuming.e]);
      await pool.query(`INSERT INTO organizations (id,name,slug,owner_user_id,status,plan,owner_email) VALUES ($1,'O',$2,$3,'active','standard',$4)`, [randomUUID(), `o-${randomUUID()}`, owner.id, owner.e]);
      // coquille org_settings Google historique
      const shell = mail("d3-shell"); emails.push(shell);
      await pool.query(`INSERT INTO org_settings (org_id,email,subscription_status,created_at) VALUES ($1,$1,'pending_billing',${old})`, [shell]);
      const res = await purgeAbandonedSignups(pool);
      expect(res.legacyPendingUsers).toBeGreaterThanOrEqual(1);
      expect(await nUsers(orphan.e)).toBe(0);
      expect(await nShells(shell)).toBe(0);
      for (const kept of [active, resuming, owner, recent]) expect(await nUsers(kept.e)).toBe(1);
    });
  });

  describe("E — double clic / retry de pré-inscription", () => {
    it("deux envois simultanés : une seule ligne ; le retry rend le même jeton et conserve le Customer ancré", async () => {
      const email = mail("e1"); emails.push(email);
      const rs = await Promise.all([post(form(email)), post(form(email))]);
      expect(rs.map((r) => r.status).sort()).toSatisfy((s: number[]) => s[0] === 200 && (s[1] === 200 || s[1] === 409));
      expect(await nPending(email)).toBe(1);
      const token = (await pendingRow(email)).token as string;
      const stripe = makeFakeStripe();
      const { customerId } = await ensurePendingSignupStripeCustomer(stripe as never, token, null);
      const retry = await post(form(email, { firstName: "Léa2", language: "es" }));
      expect(retry.status).toBe(200);
      expect(retry.body.preRegisterToken).toBe(token);
      const p = await pendingRow(email);
      expect([p.stripe_customer_id, p.first_name, p.language]).toEqual([customerId, "Léa2", "es"]);
      expect(await nPending(email)).toBe(1);
    });
  });

  describe("F — e-mail déjà inscrit", () => {
    it("utilisateur actif, propriétaire d'organisation, membre actif → 409 + /login.html, rien d'écrit", async () => {
      const active = mail("f1"); emails.push(active);
      await pool.query(`INSERT INTO users (id,email,status) VALUES ($1,$2,'active')`, [randomUUID(), active]);
      const owner = mail("f2"); emails.push(owner);
      await pool.query(`INSERT INTO organizations (id,name,slug,status,plan,owner_email) VALUES ($1,'O',$2,'active','standard',$3)`, [randomUUID(), `o-${randomUUID()}`, owner]);
      const member = mail("f3"); emails.push(member);
      const uid = randomUUID(), oid = randomUUID();
      await pool.query(`INSERT INTO users (id,email,status) VALUES ($1,$2,'active')`, [uid, member]);
      await pool.query(`INSERT INTO organizations (id,name,slug,status,plan,owner_email) VALUES ($1,'M',$2,'active','standard',$3)`, [oid, `m-${oid}`, `x-${member}`]);
      emails.push(`x-${member}`);
      await pool.query(`INSERT INTO organization_members (organization_id,user_id,role,status) VALUES ($1,$2,'member','active')`, [oid, uid]);
      for (const e of [active, owner, member]) {
        const r = await post(form(e));
        expect(r.status).toBe(409);
        expect(r.body.redirectTo).toBe("/login.html");
        expect(await nPending(e)).toBe(0);
      }
    });
    it("e-mail jetable → 400 ; honeypot → succès muet ; rien d'écrit", async () => {
      const dis = `lot4b-${RUN}@mailinator.com`;
      expect((await post(form(dis))).status).toBe(400);
      expect(await nPending(dis)).toBe(0);
      const hp = mail("f4"); emails.push(hp);
      const r = await post(form(hp, { _hp: "bot" }));
      expect(r.status).toBe(200);
      expect(await nPending(hp)).toBe(0);
      expect(await nUsers(hp)).toBe(0);
    });
  });

  describe("G — expiration", () => {
    it("ligne expirée non purgée : ressuscitée avec le même jeton ; une expiration prolongée n'est jamais raccourcie", async () => {
      const email = mail("g1"); emails.push(email);
      const token = (await post(form(email))).body.preRegisterToken as string;
      await pool.query(`UPDATE pending_signups SET expires_at = NOW() - INTERVAL '30 minutes' WHERE token=$1`, [token]);
      const again = await post(form(email));
      expect(again.body.preRegisterToken).toBe(token);
      expect(new Date((await pendingRow(email)).expires_at).getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
      await pool.query(`UPDATE pending_signups SET expires_at = NOW() + INTERVAL '1 day' WHERE token=$1`, [token]);
      await post(form(email));
      expect(new Date((await pendingRow(email)).expires_at).getTime()).toBeGreaterThan(Date.now() + 20 * 3600_000);
    });
  });

  describe("H — reprise Google", () => {
    const callback = async (email: string, extra = "") => {
      vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
        json: async () => String(url).includes("token")
          ? { access_token: "tok" }
          : { sub: "g-" + email, email, email_verified: true, given_name: "Gaël", family_name: "Google" },
      })));
      // Depuis #643 le callback exige un `state` lie a un cookie httpOnly (CSRF/rejeu) : on joue le depart du flux.
      const state = randomBytes(16).toString("base64url");
      const record = { state, nonce: randomBytes(16).toString("base64url"), exp: Date.now() + 60_000, plan: null, redirect_to: null, seller_code: null, fp_lid: null };
      const cookie = `fp_oauth_google=${Buffer.from(JSON.stringify(record)).toString("base64url")}`;
      try {
        return await request(app).get(`/api/auth/google/callback?code=abc&state=${state}${extra}`)
          .set("Cookie", cookie).set("x-forwarded-for", nextIp());
      } finally { vi.unstubAllGlobals(); }
    };
    const tokenOf = (loc: string) => new URL(loc, "https://x.test").searchParams.get("pre_reg_token");
    it("nouvelle adresse : ligne pending créée, aucun utilisateur ni organisation", async () => {
      const email = mail("h1"); emails.push(email);
      const r = await callback(email);
      expect(r.status).toBe(302);
      expect(r.headers["location"]).toContain("google_signup=1");
      const token = tokenOf(r.headers["location"]!);
      expect(token).toBeTruthy();
      expect((await pendingRow(email)).token).toBe(token);
      expect([await nUsers(email), await nOrgs(email)]).toEqual([0, 0]);
    });
    it("reprise : le jeton existant et son Customer ancré sont conservés (pas d'orphelinage d'un paiement en vol)", async () => {
      const email = mail("h2"); emails.push(email);
      const token = (await post(form(email))).body.preRegisterToken as string;
      const stripe = makeFakeStripe();
      const { customerId } = await ensurePendingSignupStripeCustomer(stripe as never, token, null);
      const r = await callback(email);
      expect(tokenOf(r.headers["location"]!)).toBe(token);
      expect(await nPending(email)).toBe(1);
      expect((await pendingRow(email)).stripe_customer_id).toBe(customerId);
      expect((await pool.query(`SELECT count(*)::int n FROM pending_signups WHERE token=$1 AND consumed_at IS NOT NULL`, [token])).rows[0].n).toBe(0);
      expect(await nUsers(email)).toBe(0);
    });
    it("deux callbacks simultanés : une seule ligne active", async () => {
      const email = mail("h3"); emails.push(email);
      const rs = await Promise.all([callback(email), callback(email)]);
      expect(rs.every((r) => r.status === 302)).toBe(true);
      expect(await nPending(email)).toBe(1);
    });
  });

  describe("I — compte `pending` historique (avant ce lot)", () => {
    it("reprend sans 409 (même jeton ensuite), puis est activé : un seul utilisateur, passé en actif", async () => {
      const email = mail("i1"); emails.push(email);
      await pool.query(`INSERT INTO users (id,email,first_name,last_name,status) VALUES ($1,$2,'Old','Pending','pending')`, [randomUUID(), email]);
      const r = await post(form(email));
      expect(r.status).toBe(200);
      await activate(r.body.preRegisterToken, email, "cus_legacy");
      expect(await nUsers(email)).toBe(1);
      expect((await pool.query(`SELECT status FROM users WHERE lower(email)=lower($1)`, [email])).rows[0].status).toBe("active");
      expect(await nOrgs(email)).toBe(1);
    });
  });
});
