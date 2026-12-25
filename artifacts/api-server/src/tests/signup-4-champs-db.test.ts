/**
 * Lot 4 — inscription à quatre champs, langue durable, e-mails localisés (PostgreSQL réel).
 *
 * Couvre, sur le vrai serveur d'authentification et le vrai schéma :
 *  A. pre-register à 4 champs (prénom, nom, e-mail, langue) : 200 + ligne pending_signups, champs
 *     historiques vides, langue normalisée (liste fermée, sinon « en ») ;
 *  B. ancien contrat (10 champs, sans langue) : toujours accepté, valeurs conservées, erreurs en français ;
 *  C. refus conservés : e-mail invalide, prénom/nom manquants, e-mail jetable, doublon (compte actif → 409),
 *     honeypot (succès muet, rien d'écrit) ;
 *  D. langue persistée à l'activation (webhook Stripe) dans user_prefs + organizations ;
 *  E. continuité jusqu'aux e-mails : e-mail d'activation rendu dans la langue d'inscription ;
 *  F. limitation de débit conservée (429 au-delà de 10 requêtes / 15 min par IP).
 * Ignoré sans DATABASE_URL.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { defaultOrganizationName } from "../services/signup-language.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const HAS_DB = !!process.env["DATABASE_URL"];
const RUN = Date.now().toString(36);
const MAIL_DIR = mkdtempSync(join(tmpdir(), "lot4-mail-"));
let ipSeq = 0;
const nextIp = () => `10.44.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
const mail = (tag: string) => `lot4-${tag}-${RUN}-${Math.random().toString(36).slice(2, 6)}@exemple-test.fr`;

describe.skipIf(!HAS_DB)("lot 4 — inscription 4 champs (PostgreSQL réel)", async () => {
  const { pool } = await import("@workspace/db");
  const { default: authRouter } = await import("../routes/auth.js");
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api", authRouter);
  const emails: string[] = [];
  const post = (body: Record<string, unknown>, ip = nextIp()) =>
    request(app).post("/api/auth/pre-register").set("x-forwarded-for", ip).send(body);
  const row = async (email: string) =>
    (await pool.query(`SELECT * FROM pending_signups WHERE lower(email)=lower($1) AND consumed_at IS NULL`, [email])).rows[0];

  beforeAll(async () => {
    await pool.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS language TEXT`);
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM pending_signups WHERE lower(email) = ANY($1)`, [emails.map(e => e.toLowerCase())]);
    await pool.query(`DELETE FROM users WHERE lower(email) = ANY($1)`, [emails.map(e => e.toLowerCase())]);
    rmSync(MAIL_DIR, { recursive: true, force: true });
  });

  describe("A — quatre champs", () => {
    it("prénom + nom + e-mail + langue suffisent ; champs historiques vides", async () => {
      const email = mail("a1"); emails.push(email);
      const r = await post({ _hp: "", firstName: "Léa", lastName: "Martin", email, language: "de" });
      expect(r.status).toBe(200);
      expect(r.body.ok).toBe(true);
      expect(typeof r.body.preRegisterToken).toBe("string");
      const p = await row(email);
      expect(p.first_name).toBe("Léa");
      expect(p.last_name).toBe("Martin");
      expect(p.company_name).toBe("");
      expect([p.country, p.address, p.city, p.postal_code]).toEqual([null, null, null, null]);
      expect(p.language).toBe("de");
      const u = await pool.query(`SELECT status FROM users WHERE lower(email)=lower($1)`, [email]);
      // Pré-inscription = ligne pending_signups uniquement : AUCUN utilisateur avant paiement / essai.
      expect(u.rows).toHaveLength(0);
    });
    it.each([["fr-FR", "fr"], ["pt-BR", "pt-br"], ["xx", "en"], ["", "en"], [undefined, "en"], ["<script>", "en"]])(
      "langue %s → %s (liste fermée)", async (raw, want) => {
        const email = mail("a2"); emails.push(email);
        const r = await post({ firstName: "A", lastName: "B", email, language: raw });
        expect(r.status).toBe(200);
        expect((await row(email)).language).toBe(want);
      });
  });

  describe("B — ancien contrat conservé", () => {
    it("10 champs sans langue : accepté, valeurs conservées, langue « en »", async () => {
      const email = mail("b1"); emails.push(email);
      const r = await post({
        firstName: "Jean", lastName: "Dupont", email, companyName: "Dupont SARL", country: "FR",
        address: "1 rue de la Paix", city: "Paris", postalCode: "75002", phone: "+33100000000", vat: "FR12345678901",
      });
      expect(r.status).toBe(200);
      const p = await row(email);
      expect([p.company_name, p.country, p.address, p.city, p.postal_code, p.phone, p.vat])
        .toEqual(["Dupont SARL", "FR", "1 rue de la Paix", "Paris", "75002", "+33100000000", "FR12345678901"]);
      expect(p.language).toBe("en");
    });
    it("l'ancien client reçoit toujours des erreurs en français", async () => {
      const r = await post({ firstName: "", lastName: "X", email: mail("b2") });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Le prénom est requis.");
      expect(r.body.errorLanguage).toBeUndefined();
    });
    it("le nouveau formulaire reçoit des erreurs en anglais ; en français il reste en français", async () => {
      const en = await post({ firstName: "", lastName: "X", email: mail("b3"), language: "en" });
      expect(en.body.error).toBe("First name is required.");
      expect(en.body.errorLanguage).toBe("en");
      const fr = await post({ firstName: "", lastName: "X", email: mail("b4"), language: "fr" });
      expect(fr.body.error).toBe("Le prénom est requis.");
    });
  });

  describe("C — refus et gardes conservés", () => {
    it("e-mail invalide / manquant → 400", async () => {
      expect((await post({ firstName: "A", lastName: "B", email: "pas-un-email", language: "en" })).status).toBe(400);
      expect((await post({ firstName: "A", lastName: "B", language: "en" })).status).toBe(400);
    });
    it("nom manquant → 400", async () => {
      const r = await post({ firstName: "A", lastName: " ", email: mail("c1"), language: "en" });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Last name is required.");
    });
    it("e-mail jetable → 400, rien d'écrit", async () => {
      const email = `lot4-${RUN}@mailinator.com`;
      const r = await post({ firstName: "A", lastName: "B", email, language: "en" });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Temporary email addresses are not accepted.");
      expect(await row(email)).toBeUndefined();
    });
    it("doublon : compte actif → 409 + redirection login ; inscription en cours → reprise (même jeton)", async () => {
      const active = mail("c2"); emails.push(active);
      await pool.query(`INSERT INTO users (id, email, status) VALUES ($1,$2,'active')`, [randomUUID(), active]);
      const r = await post({ firstName: "A", lastName: "B", email: active, language: "en" });
      expect(r.status).toBe(409);
      expect(r.body.redirectTo).toBe("/login.html");
      const pend = mail("c3"); emails.push(pend);
      const first = await post({ firstName: "A", lastName: "B", email: pend, language: "en" });
      expect(first.status).toBe(200);
      const again = await post({ firstName: "A2", lastName: "B2", email: pend, language: "es" });
      expect(again.status).toBe(200);
      expect(again.body.preRegisterToken).toBe(first.body.preRegisterToken);
      const rows = await pool.query(`SELECT first_name, language FROM pending_signups WHERE lower(email)=lower($1) AND consumed_at IS NULL`, [pend]);
      expect(rows.rows).toEqual([{ first_name: "A2", language: "es" }]);
    });
    it("honeypot : succès muet, rien d'écrit", async () => {
      const email = mail("c4"); emails.push(email);
      const r = await post({ _hp: "bot", firstName: "A", lastName: "B", email, language: "en" });
      expect(r.status).toBe(200);
      expect(String(r.body.preRegisterToken)).toMatch(/^hp_/);
      expect(await row(email)).toBeUndefined();
    });
  });

  const seen = new Map<string, string>();
  describe("D/E — langue persistée à l'activation et e-mails localisés", () => {
    it.each([["de", /Verifiz|Anmeld|Willkommen|Konto|Dein|Ihr/i], ["fr", /Bienvenue|Ton |Votre|compte|connexion/i], ["es", /Bienvenid|Tu |cuenta|acceso/i], ["en", /Welcome|Your|account|sign/i]])(
      "inscription en %s → user_prefs + organizations + e-mail d'activation dans la langue", async (lang, rx) => {
        const email = mail(`d-${lang}`); emails.push(email);
        const r = await post({ firstName: "Eva", lastName: "Test", email, language: lang });
        expect(r.status).toBe(200);
        const token = r.body.preRegisterToken as string;
        process.env["TEST_MAIL_DIR"] = MAIL_DIR; process.env["ENABLE_TEST_MAILER"] = "true";
        const { activateNewSignup } = await import("../routes/stripe-webhook.js");
        await activateNewSignup({ preRegToken: token, orgId: email, selectedPlan: "standard", isTrial: false, subscriptionId: `sub_fake_${lang}` });
        const org = (await pool.query(`SELECT id::text AS id, name, language FROM organizations WHERE lower(owner_email)=lower($1)`, [email])).rows[0];
        expect(org).toBeTruthy();
        expect(org.language).toBe(lang);
        // Sans société : libellé neutre localisé, JAMAIS l'e-mail personnel (nom public / invitations / portails).
        expect(org.name).toBe(defaultOrganizationName(lang));
        expect(org.name).not.toContain("@");
        const slug = (await pool.query(`SELECT slug FROM organizations WHERE id::text=$1`, [org.id])).rows[0].slug;
        expect(slug).toMatch(/^org-[0-9a-f]{8}$/);
        const os = (await pool.query(`SELECT org_name, language FROM org_settings WHERE org_id IN ($1,$2)`, [email, org.id])).rows;
        expect(os.length).toBeGreaterThan(0);
        for (const r of os) { expect(r.language).toBe(lang); expect(r.org_name).toBe(defaultOrganizationName(lang)); }
        const pref = await pool.query(`SELECT settings->>'language' AS l FROM user_prefs WHERE org_id=$1`, [org.id]);
        expect(pref.rows[0]?.l).toBe(lang);
        const consumed = await pool.query(`SELECT consumed_at FROM pending_signups WHERE token=$1`, [token]);
        expect(consumed.rows[0].consumed_at).not.toBeNull();
        const files = readdirSync(MAIL_DIR).filter(f => f.includes("activation_magic_link"));
        const subjects = files.map(f => JSON.parse(readFileSync(join(MAIL_DIR, f), "utf8"))).filter(m => m.to === email).map(m => m.subject as string);
        expect(subjects.length).toBeGreaterThan(0);
        expect(subjects[0]).toMatch(rx);
        seen.set(lang, subjects[0]!);
        await pool.query(`DELETE FROM org_settings WHERE org_id IN ($1,$2)`, [email, org.id]);
        await pool.query(`DELETE FROM user_prefs WHERE org_id=$1`, [org.id]);
        await pool.query(`DELETE FROM organization_members WHERE organization_id::text=$1`, [org.id]);
        await pool.query(`DELETE FROM organizations WHERE id::text=$1`, [org.id]);
      });
  });

  it("les e-mails d'activation des quatre langues sont tous distincts", () => {
    expect(seen.size).toBe(4);
    expect(new Set(seen.values()).size).toBe(4);
  });

  describe("G — langue : comptes historiques inchangés, nouveaux comptes en anglais, choix préservé", () => {
    it("nouveau compte sans choix (ancien contrat) → anglais stocké partout ; choix explicite préservé", async () => {
      const email = mail("g1"); emails.push(email);
      const r = await post({ firstName: "Old", lastName: "Client", email, companyName: "Société Ancienne SARL", country: "FR", address: "1 rue X", city: "Paris", postalCode: "75001" });
      const { activateNewSignup } = await import("../routes/stripe-webhook.js");
      await activateNewSignup({ preRegToken: r.body.preRegisterToken, orgId: email, selectedPlan: "standard", isTrial: false, subscriptionId: "sub_fake_g1" });
      const org = (await pool.query(`SELECT id::text AS id, name, language FROM organizations WHERE lower(owner_email)=lower($1)`, [email])).rows[0];
      expect(org.language).toBe("en");
      expect(org.name).toBe("Société Ancienne SARL"); // société fournie : conservée
      const os = await pool.query(`SELECT language, org_name FROM org_settings WHERE org_id=$1`, [org.id]);
      expect(os.rows[0]?.language ?? "en").toBe("en");
      // Un choix explicite postérieur n'est jamais écrasé par la langue d'inscription.
      await pool.query(`UPDATE user_prefs SET settings = settings || '{"language":"it"}'::jsonb WHERE org_id=$1`, [org.id]);
      const { getRecipientLanguage } = await import("../services/signup-language.js");
      expect(await getRecipientLanguage({ orgId: org.id })).toBe("it");
      await pool.query(`DELETE FROM org_settings WHERE org_id IN ($1,$2)`, [email, org.id]);
      await pool.query(`DELETE FROM user_prefs WHERE org_id=$1`, [org.id]);
      await pool.query(`DELETE FROM organization_members WHERE organization_id::text=$1`, [org.id]);
      await pool.query(`DELETE FROM organizations WHERE id::text=$1`, [org.id]);
    });
    it("compte historique sans langue stockée : français pour l'interface (org_settings) et pour les e-mails", async () => {
      const { resolveEmailLocale } = await import("../services/email-localization.js");
      const { getRecipientLanguage } = await import("../services/signup-language.js");
      const userId = randomUUID(); const orgId = randomUUID(); const email = mail("g2"); emails.push(email);
      await pool.query(`INSERT INTO users (id, email, status) VALUES ($1,$2,'active')`, [userId, email]);
      await pool.query(`INSERT INTO organizations (id,name,slug,owner_user_id,status,plan,owner_email) VALUES ($1,'Historique',$2,$3,'active','standard',$4)`, [orgId, `h-${orgId}`, userId, email]);
      await pool.query(`INSERT INTO organization_members (organization_id,user_id,role,status) VALUES ($1,$2,'owner','active')`, [orgId, userId]);
      expect(await getRecipientLanguage({ orgId })).toBe("fr");
      const loc = await resolveEmailLocale(email, { lookupByEmail: true });
      expect(loc.language).toBe("fr");
      // Destinataire inconnu : anglais.
      expect((await resolveEmailLocale(mail("inconnu"), { lookupByEmail: true })).language).toBe("en");
      await pool.query(`DELETE FROM organization_members WHERE organization_id=$1`, [orgId]);
      await pool.query(`DELETE FROM organizations WHERE id=$1`, [orgId]);
    });
    it("connexion d'un compte historique sans langue : e-mail du lien magique en français", async () => {
      const userId = randomUUID(); const orgId = randomUUID(); const email = mail("g3"); emails.push(email);
      await pool.query(`INSERT INTO users (id, email, status) VALUES ($1,$2,'active')`, [userId, email]);
      await pool.query(`INSERT INTO organizations (id,name,slug,owner_user_id,status,plan,owner_email) VALUES ($1,'Historique',$2,$3,'active','standard',$4)`, [orgId, `h-${orgId}`, userId, email]);
      await pool.query(`INSERT INTO organization_members (organization_id,user_id,role,status) VALUES ($1,$2,'owner','active')`, [orgId, userId]);
      process.env["TEST_MAIL_DIR"] = MAIL_DIR; process.env["ENABLE_TEST_MAILER"] = "true";
      const before = new Set(readdirSync(MAIL_DIR));
      const { mailer } = await import("../services/mailer.js");
      const frRef = await mailer.sendLoginLink({ to: "ref-fr@x.test", magicLinkUrl: "https://x/y", expiresMinutes: 15, language: "fr", lookupByEmail: false });
      await new Promise((r) => setTimeout(r, 3));
      const res = await mailer.sendLoginLink({ to: email, magicLinkUrl: "https://x/y", expiresMinutes: 15, lookupByEmail: true });
      expect(frRef.ok && res.ok).toBe(true);
      const mails = readdirSync(MAIL_DIR).filter(f => !before.has(f) && f.includes("login_link")).map(f => JSON.parse(readFileSync(join(MAIL_DIR, f), "utf8")));
      const ref = mails.find(m => m.to === "ref-fr@x.test")!.subject; const got = mails.find(m => m.to === email)!.subject;
      expect(got).toBe(ref);
      await pool.query(`DELETE FROM organization_members WHERE organization_id=$1`, [orgId]);
      await pool.query(`DELETE FROM organizations WHERE id=$1`, [orgId]);
    });
  });

  describe("F — limitation de débit", () => {
    it("la 11e requête d'une même IP en 15 minutes reçoit 429", async () => {
      const ip = "10.99.99.99";
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) statuses.push((await post({ _hp: "x" }, ip)).status);
      expect(statuses.slice(0, 10).every(s => s === 200)).toBe(true);
      expect(statuses[10]).toBe(429);
    });
  });
});
