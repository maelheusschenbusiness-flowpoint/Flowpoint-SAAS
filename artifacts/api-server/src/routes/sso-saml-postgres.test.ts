import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { Client } from "pg";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { SignedXml } from "xml-crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), seatLimit: 10, addon: true }));
vi.mock("@workspace/db", () => ({ pool: mocks }));
// Collaborateurs de facturation : le droit d'usage et les sieges sont fournis par ces deux lectures.
vi.mock("../services/billing-context.js", () => ({
  loadBillingContext: async () => ({ addons: { ssoEnterprise: mocks.addon } }),
}));
vi.mock("../services/seat-entitlement.js", () => ({
  resolveSeatEntitlement: async () => ({ limit: mocks.seatLimit, plan: "ultra" }),
}));
vi.mock("../middlewares/planGate.js", () => ({
  requireAddon: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../middlewares/rateLimiter.js", () => ({
  authRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import router, { publicSsoRouter } from "./sso.js";
import { verifySamlDomain, upsertSamlProvider, normalizeEmailDomain } from "../services/saml-sso.js";

// SQL, signatures XML, sessions : reels. L'IdP est un IdP de test local (cle + certificat generes ici).
describe.skipIf(!process.env.DATABASE_URL)("SAML SP — flux complet sur PostgreSQL + IdP local", () => {
  const schema = `qa_saml_${randomUUID().replaceAll("-", "")}`;
  const ORG = randomUUID();
  const OTHER_ORG = randomUUID();
  const BASE = "https://app.flowpoint.test";
  const IDP_ENTITY = "https://idp.acme.test/metadata";
  const IDP_SSO = "https://idp.acme.test/sso";
  const DOMAIN = "acme.test";
  let client: Client;
  let connected = false;
  let tmp: string;
  let idpKey: string, idpCertPem: string, rogueKey: string;
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.use(publicSsoRouter);
  app.use((req, _res, next) => {
    Object.assign(req, { orgId: ORG, orgContext: { role: "owner" } });
    next();
  });
  app.use(router);

  const q = (sql: string, params?: unknown[]) => client.query(sql, params);

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || process.env.NODE_ENV !== "test") {
      throw new Error("Refusing SAML integration tests outside a loopback test database");
    }
    process.env["PUBLIC_BASE_URL"] = BASE;
    tmp = mkdtempSync(join(tmpdir(), "saml-idp-"));
    const gen = (name: string) => {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(tmp, `${name}.key`),
        "-out", join(tmp, `${name}.crt`), "-days", "30", "-subj", `/CN=${name}.idp.test`], { stdio: "ignore" });
    };
    gen("idp"); gen("rogue");
    idpKey = readFileSync(join(tmp, "idp.key"), "utf8");
    idpCertPem = readFileSync(join(tmp, "idp.crt"), "utf8");
    rogueKey = readFileSync(join(tmp, "rogue.key"), "utf8");

    client = new Client({ connectionString: url.href });
    await client.connect();
    connected = true;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`
      CREATE TABLE organizations (id uuid PRIMARY KEY, status text DEFAULT 'active');
      CREATE TABLE users (id uuid PRIMARY KEY, email text UNIQUE NOT NULL, auth_provider text, email_verified boolean DEFAULT false,
        status text DEFAULT 'pending', last_login_at timestamptz);
      CREATE TABLE organization_members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id text NOT NULL,
        user_id uuid NOT NULL, role text NOT NULL DEFAULT 'member', status text NOT NULL DEFAULT 'active',
        UNIQUE (organization_id, user_id));
      CREATE TABLE team_members (id text PRIMARY KEY, org_id text, name text, email text, role text, joined text,
        status text, user_id text, accepted_at timestamptz, email_status text);
      CREATE TABLE team_invitations (id text, org_id text, status text, expires_at timestamptz);
      CREATE TABLE login_audits (id text PRIMARY KEY, org_id text, email text, method text, success boolean, ip text,
        user_agent text, failure_reason text, created_at timestamptz DEFAULT now());
      CREATE TABLE user_sessions (token text PRIMARY KEY, user_id text, org_id text, email text, role text,
        expires_at timestamptz, created_at timestamptz, user_id_v2 uuid, ip_address text, user_agent text);
      CREATE TABLE sso_providers (id text PRIMARY KEY, org_id text NOT NULL, provider_type text, type text NOT NULL DEFAULT 'saml',
        name text, client_id text, issuer text, enabled boolean NOT NULL DEFAULT true, default_role text NOT NULL DEFAULT 'member',
        created_at timestamptz NOT NULL DEFAULT now(), idp_entity_id text, idp_sso_url text, idp_cert text, email_domain text,
        domain_token text, domain_verified_at timestamptz, auto_provision boolean NOT NULL DEFAULT false);
      CREATE UNIQUE INDEX sso_providers_saml_org_uidx ON sso_providers(org_id) WHERE type = 'saml';
      CREATE UNIQUE INDEX sso_providers_verified_domain_uidx ON sso_providers(lower(email_domain)) WHERE domain_verified_at IS NOT NULL;
      CREATE TABLE sso_saml_cache (key text PRIMARY KEY, value text NOT NULL, expires_at timestamptz NOT NULL);
    `);
    mocks.query.mockImplementation((sql: string, params?: unknown[]) => client.query(sql, params));
    mocks.connect.mockResolvedValue({ query: mocks.query, release: vi.fn() });
  });

  afterAll(async () => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    if (connected) {
      try { await client.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await client.end(); }
    }
  });

  beforeEach(async () => {
    mocks.seatLimit = 10; mocks.addon = true;
    await q(`TRUNCATE organizations, users, organization_members, team_members, team_invitations, login_audits,
             user_sessions, sso_providers, sso_saml_cache`);
    await q(`INSERT INTO organizations VALUES ($1,'active'),($2,'active')`, [ORG, OTHER_ORG]);
    const owner = randomUUID();
    await q(`INSERT INTO users (id,email,status,email_verified) VALUES ($1,'owner@acme.test','active',true)`, [owner]);
    await q(`INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')`, [ORG, owner]);
  });

  // ── Helpers : configuration + IdP de test ────────────────────────────────
  async function configure(over: Record<string, unknown> = {}, verify = true) {
    const res = await request(app).put("/sso/saml").send({
      name: "Acme IdP", idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, idpCert: idpCertPem,
      domain: DOMAIN, autoProvision: true, defaultRole: "member", ...over,
    });
    expect(res.status).toBe(200);
    if (verify) {
      const token = (await q(`SELECT domain_token FROM sso_providers WHERE org_id=$1`, [ORG])).rows[0].domain_token;
      const r = await verifySamlDomain(ORG, async (host) => {
        expect(host).toBe(`_flowpoint-sso.${over["domain"] ?? DOMAIN}`);
        return [[token]];
      });
      expect(r.verified).toBe(true);
    }
    return res.body;
  }

  async function init(path = `/sso/saml/${ORG}/init`) {
    const res = await request(app).get(path);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers["location"]!);
    expect(`${loc.origin}${loc.pathname}`).toBe(IDP_SSO);
    const xml = inflateRawSync(Buffer.from(loc.searchParams.get("SAMLRequest")!, "base64")).toString();
    const id = /ID="([^"]+)"/.exec(xml)![1]!;
    const relay = loc.searchParams.get("RelayState")!;
    const cookie = (res.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("fp_saml_nonce="))!.split(";")[0]!;
    return { id, relay, cookie, xml };
  }

  function idpResponse(o: {
    requestId: string; email: string; key?: string; notOnOrAfter?: Date; audience?: string;
    tamperEmailTo?: string; issuer?: string; unsigned?: boolean;
  }): string {
    const now = new Date();
    const exp = (o.notOnOrAfter ?? new Date(now.getTime() + 5 * 60_000)).toISOString();
    const acs = `${BASE}/api/sso/saml/${ORG}/acs`;
    const aud = o.audience ?? `${BASE}/api/sso/saml/${ORG}`;
    const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${randomUUID()}" Version="2.0" IssueInstant="${now.toISOString()}">` +
      `<saml:Issuer>${o.issuer ?? IDP_ENTITY}</saml:Issuer>` +
      `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.email}</saml:NameID>` +
      `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${exp}" Recipient="${acs}" InResponseTo="${o.requestId}"/></saml:SubjectConfirmation></saml:Subject>` +
      `<saml:Conditions NotBefore="${new Date(now.getTime() - 60_000).toISOString()}" NotOnOrAfter="${exp}"><saml:AudienceRestriction><saml:Audience>${aud}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
      `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
      `</saml:Assertion>`;
    let signed = assertion;
    if (!o.unsigned) {
      const sig = new SignedXml({
        privateKey: o.key ?? idpKey,
        signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
        canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
      });
      sig.addReference({
        xpath: "//*[local-name(.)='Assertion']",
        digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
        transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
      });
      sig.computeSignature(assertion, { location: { reference: "//*[local-name(.)='Issuer']", action: "after" } });
      signed = sig.getSignedXml();
    }
    if (o.tamperEmailTo) signed = signed.replace(`>${o.email}<`, `>${o.tamperEmailTo}<`);
    const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${acs}" InResponseTo="${o.requestId}">` +
      `<saml:Issuer>${o.issuer ?? IDP_ENTITY}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signed}</samlp:Response>`;
    return Buffer.from(response).toString("base64");
  }

  const acs = (s: { relay: string; cookie: string }, samlResponse: string, relay?: string, cookie?: string) =>
    request(app).post(`/sso/saml/${ORG}/acs`).set("Cookie", cookie ?? s.cookie).type("form")
      .send({ SAMLResponse: samlResponse, RelayState: relay ?? s.relay });

  const failedWith = (res: request.Response, code: string) => {
    expect(res.status).toBe(303);
    expect(res.headers["location"]).toContain(`error=sso_${code}`);
    expect(JSON.stringify(res.headers["set-cookie"] ?? [])).not.toContain("fp_token=");
  };

  // ── Parcours nominal ─────────────────────────────────────────────────────
  it("configuration -> verification DNS -> login SP-initiated -> session + membre cree", async () => {
    const cfg = await configure({}, false);
    expect(cfg.provider.ready).toBe(false);
    expect(cfg.provider.domainVerification.host).toBe(`_flowpoint-sso.${DOMAIN}`);
    // Avant verification du domaine, le login est refuse (SSO indisponible).
    const early = await request(app).get(`/sso/saml/${ORG}/init`);
    expect(early.status).toBe(303);
    expect(early.headers["location"]).toContain("error=sso_unavailable");

    // Preuve DNS fausse -> reste non verifie
    const bad = await verifySamlDomain(ORG, async () => [["autre-valeur"]]);
    expect(bad.verified).toBe(false);
    const token = cfg.provider.domainVerification.value;
    const ok = await verifySamlDomain(ORG, async () => [[token.slice(0, 5), token.slice(5)]]);
    expect(ok.verified).toBe(true);

    const meta = await request(app).get(`/sso/saml/${ORG}/metadata`);
    expect(meta.status).toBe(200);
    expect(meta.text).toContain(`${BASE}/api/sso/saml/${ORG}/acs`);
    expect(meta.text).toContain(`entityID="${BASE}/api/sso/saml/${ORG}"`);

    const s = await init();
    expect(s.relay).toHaveLength(48);
    const res = await acs(s, idpResponse({ requestId: s.id, email: "Alice@Acme.test" }));
    expect(res.status).toBe(303);
    expect(res.headers["location"]).toBe(`${BASE}/dashboard.html?provider=saml`);
    const set = (res.headers["set-cookie"] as unknown as string[]).join(";");
    const token2 = /fp_token=([^;]+)/.exec(set)![1]!;

    const user = (await q(`SELECT id, auth_provider, status, email_verified FROM users WHERE email='alice@acme.test'`)).rows[0];
    expect(user).toMatchObject({ auth_provider: "saml", status: "active", email_verified: true });
    expect((await q(`SELECT role, status FROM organization_members WHERE organization_id=$1 AND user_id=$2`, [ORG, user.id])).rows[0])
      .toMatchObject({ role: "member", status: "active" });
    expect((await q(`SELECT count(*)::int n FROM team_members WHERE org_id=$1 AND email='alice@acme.test'`, [ORG])).rows[0].n).toBe(1);
    const sess = (await q(`SELECT org_id, email, role, user_id_v2::text AS uid FROM user_sessions WHERE token=$1`, [decodeURIComponent(token2)])).rows[0];
    expect(sess).toMatchObject({ org_id: ORG, email: "alice@acme.test", role: "member", uid: user.id });
    expect((await q(`SELECT success FROM login_audits WHERE method='saml' AND email='alice@acme.test'`)).rows[0].success).toBe(true);

    // 2e connexion : meme compte, pas de doublon
    const s2 = await init();
    const res2 = await acs(s2, idpResponse({ requestId: s2.id, email: "alice@acme.test" }));
    expect(res2.status).toBe(303);
    expect(res2.headers["location"]).toBe(`${BASE}/dashboard.html?provider=saml`);
    expect((await q(`SELECT count(*)::int n FROM users WHERE email='alice@acme.test'`)).rows[0].n).toBe(1);
  });

  it("login par domaine e-mail (/sso/saml/start) redirige vers l'IdP", async () => {
    await configure();
    const s = await init(`/sso/saml/start?email=bob@acme.test`);
    expect(s.id).toMatch(/^_/);
    const none = await request(app).get(`/sso/saml/start?email=bob@inconnu.test`);
    expect(none.headers["location"]).toContain("error=sso_unavailable");
  });

  // ── Securite ─────────────────────────────────────────────────────────────
  it("rejette une assertion alteree apres signature", async () => {
    await configure(); const s = await init();
    const res = await acs(s, idpResponse({ requestId: s.id, email: "alice@acme.test", tamperEmailTo: "ceo@acme.test" }));
    failedWith(res, "invalid_response");
    expect((await q(`SELECT count(*)::int n FROM users WHERE email IN ('ceo@acme.test','alice@acme.test')`)).rows[0].n).toBe(0);
  });

  it("rejette une assertion signee par une autre cle que le certificat configure", async () => {
    await configure(); const s = await init();
    failedWith(await acs(s, idpResponse({ requestId: s.id, email: "alice@acme.test", key: rogueKey })), "invalid_response");
  });

  it("rejette une assertion non signee", async () => {
    await configure(); const s = await init();
    failedWith(await acs(s, idpResponse({ requestId: s.id, email: "alice@acme.test", unsigned: true })), "invalid_response");
  });

  it("rejette le rejeu d'une reponse deja consommee", async () => {
    await configure(); const s = await init();
    const body = idpResponse({ requestId: s.id, email: "alice@acme.test" });
    expect((await acs(s, body)).headers["location"]).toBe(`${BASE}/dashboard.html?provider=saml`);
    failedWith(await acs(s, body), "invalid_response");
  });

  it("rejette une reponse non sollicitee (IdP-initiated / InResponseTo inconnu)", async () => {
    await configure(); const s = await init();
    failedWith(await acs(s, idpResponse({ requestId: "_inconnu", email: "alice@acme.test" })), "invalid_response");
  });

  it("rejette une assertion expiree et une mauvaise audience", async () => {
    await configure();
    const s1 = await init();
    failedWith(await acs(s1, idpResponse({ requestId: s1.id, email: "alice@acme.test", notOnOrAfter: new Date(Date.now() - 10 * 60_000) })), "invalid_response");
    const s2 = await init();
    failedWith(await acs(s2, idpResponse({ requestId: s2.id, email: "alice@acme.test", audience: "https://autre-sp.test" })), "invalid_response");
  });

  it("login CSRF : refuse sans cookie nonce lie au navigateur ou avec RelayState different", async () => {
    await configure(); const s = await init();
    const resp = idpResponse({ requestId: s.id, email: "alice@acme.test" });
    const noCookie = await request(app).post(`/sso/saml/${ORG}/acs`).type("form").send({ SAMLResponse: resp, RelayState: s.relay });
    failedWith(noCookie, "relay_mismatch");
    failedWith(await acs(s, resp, "x".repeat(48)), "relay_mismatch");
    // La requete n'a pas ete consommee : le bon navigateur peut encore finir la connexion.
    expect((await acs(s, resp)).headers["location"]).toBe(`${BASE}/dashboard.html?provider=saml`);
  });

  it("refuse un e-mail hors du domaine verifie, meme avec une signature valide", async () => {
    await configure(); const s = await init();
    failedWith(await acs(s, idpResponse({ requestId: s.id, email: "mallory@evil.test" })), "domain_mismatch");
    const s2 = await init();
    failedWith(await acs(s2, idpResponse({ requestId: s2.id, email: "mallory@sub.acme.test" })), "domain_mismatch");
  });

  it("n'attache jamais un compte existant d'une autre organisation / sans appartenance", async () => {
    await configure();
    const stranger = randomUUID();
    await q(`INSERT INTO users (id,email,status,email_verified) VALUES ($1,'dave@acme.test','active',true)`, [stranger]);
    await q(`INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'owner')`, [OTHER_ORG, stranger]);
    const s = await init();
    failedWith(await acs(s, idpResponse({ requestId: s.id, email: "dave@acme.test" })), "not_a_member");
    expect((await q(`SELECT count(*)::int n FROM organization_members WHERE user_id=$1 AND organization_id=$2`, [stranger, ORG])).rows[0].n).toBe(0);
  });

  it("connecte un membre existant avec son role reel, refuse un compte suspendu", async () => {
    await configure({ autoProvision: false });
    const eve = randomUUID(), sus = randomUUID();
    await q(`INSERT INTO users (id,email,status,email_verified) VALUES ($1,'eve@acme.test','active',true),($2,'sus@acme.test','suspended',true)`, [eve, sus]);
    await q(`INSERT INTO organization_members (organization_id,user_id,role) VALUES ($1,$2,'admin'),($1,$3,'member')`, [ORG, eve, sus]);
    const s = await init();
    const res = await acs(s, idpResponse({ requestId: s.id, email: "eve@acme.test" }));
    expect(res.headers["location"]).toBe(`${BASE}/dashboard.html?provider=saml`);
    expect((await q(`SELECT role FROM user_sessions WHERE email='eve@acme.test'`)).rows[0].role).toBe("admin");
    const s2 = await init();
    failedWith(await acs(s2, idpResponse({ requestId: s2.id, email: "sus@acme.test" })), "account_inactive");
  });

  it("sans auto-provisioning, un inconnu est refuse ; avec, le role est borne a member/viewer", async () => {
    await configure({ autoProvision: false });
    const s = await init();
    failedWith(await acs(s, idpResponse({ requestId: s.id, email: "new@acme.test" })), "not_provisioned");
    expect((await q(`SELECT count(*)::int n FROM users WHERE email='new@acme.test'`)).rows[0].n).toBe(0);

    const bad = await request(app).put("/sso/saml").send({ name: "x", idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, idpCert: idpCertPem, domain: DOMAIN, defaultRole: "owner" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("INVALID_ROLE");
    await configure({ autoProvision: true, defaultRole: "viewer" });
    const s2 = await init();
    expect((await acs(s2, idpResponse({ requestId: s2.id, email: "new@acme.test" }))).headers["location"]).toBe(`${BASE}/dashboard.html?provider=saml`);
    expect((await q(`SELECT role FROM organization_members m JOIN users u ON u.id=m.user_id WHERE u.email='new@acme.test'`)).rows[0].role).toBe("viewer");
  });

  it("respecte la limite de sieges", async () => {
    await configure(); mocks.seatLimit = 1; // le proprietaire occupe deja le seul siege
    const s = await init();
    failedWith(await acs(s, idpResponse({ requestId: s.id, email: "late@acme.test" })), "seats_full");
    expect((await q(`SELECT count(*)::int n FROM users WHERE email='late@acme.test'`)).rows[0].n).toBe(0);
  });

  it("l'add-on desactive ou le fournisseur desactive coupe le login", async () => {
    await configure(); const s = await init();
    const resp = idpResponse({ requestId: s.id, email: "alice@acme.test" });
    mocks.addon = false;
    failedWith(await acs(s, resp), "unavailable");
    mocks.addon = true;
    expect((await request(app).post("/sso/saml/disable")).status).toBe(200);
    failedWith(await acs(s, resp), "unavailable");
    expect((await request(app).get(`/sso/saml/${ORG}/init`)).headers["location"]).toContain("error=sso_unavailable");
  });

  it("un domaine verifie ne peut pas etre reclame par une autre organisation", async () => {
    await configure();
    await q(`INSERT INTO sso_providers (id, org_id, type, email_domain, domain_token, domain_verified_at)
             VALUES ('x', $1, 'saml', 'ACME.test', 't', now())`, [OTHER_ORG]).then(
      () => { throw new Error("unique index attendu"); }, (e) => expect(e.code).toBe("23505"));
  });

  it("valide la configuration : https obligatoire, certificat PEM valide, domaine propre", async () => {
    const base = { name: "x", idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, idpCert: idpCertPem, domain: DOMAIN };
    for (const [over, code] of [
      [{ ssoUrl: "http://idp.acme.test/sso" }, "INVALID_URL"],
      [{ idpCert: "pas un certificat" }, "INVALID_CERT"],
      [{ domain: "https://acme.test" }, "INVALID_DOMAIN"],
      [{ domain: "a@b.test" }, "INVALID_DOMAIN"],
      [{ idpEntityId: "" }, "INVALID_IDP"],
    ] as const) {
      const res = await request(app).put("/sso/saml").send({ ...base, ...over });
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.body.code).toBe(code);
    }
    expect(normalizeEmailDomain("@Acme.TEST")).toBe("acme.test");
    expect((await q(`SELECT count(*)::int n FROM sso_providers`)).rows[0].n).toBe(0);
  });

  it("changer de domaine invalide la verification ; DNS en echec n'est jamais 'verifie'", async () => {
    await configure();
    await configure({ domain: "autre.test" }, false);
    const row = (await q(`SELECT domain_verified_at FROM sso_providers WHERE org_id=$1`, [ORG])).rows[0];
    expect(row.domain_verified_at).toBeNull();
    const r = await verifySamlDomain(ORG, async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); });
    expect(r).toMatchObject({ verified: false, dnsCode: "ENOTFOUND" });
    await upsertSamlProvider(ORG, { idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, idpCert: idpCertPem, domain: "autre.test" });
  });
});
