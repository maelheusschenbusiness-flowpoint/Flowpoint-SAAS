/**
 * Lot RLS « Google / GSC / GA4 / Local Maps / SEO local / keyword-engine » — isolation sur base REELLE.
 *
 * Les requetes migrees s'executent sous le role restreint `app_user` (`SET LOCAL ROLE` dans `withOrgDb`).
 * Chaque test montre : A voit / ecrit ses lignes ; B ne voit, ne modifie, ne supprime pas celles de A ;
 * un contexte absent / 'default' / vide ne donne acces a rien ; et la RLS agit REELLEMENT (couple
 * « filtre org_id = A » + « contexte = B » → 0 ligne, ecriture d'une ligne A depuis le contexte B refusee).
 *
 * Google, DataForSEO et l'IA sont simules : aucun appel reseau, aucune depense. Les tests exigent un role
 * `app_user` utilisable (SET ROLE) : ils sont ignores sinon (convention des autres tests de role).
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";

process.env["GOOGLE_CLIENT_ID"] = "test-client-id";
process.env["GOOGLE_CLIENT_SECRET"] = "test-client-secret";
process.env["GOOGLE_REDIRECT_URI"] = "https://example.test/api/google/callback";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("../services/store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "standard" } },
}));
vi.mock("../middlewares/requireRole.js", () => ({
  canWrite: (_q: unknown, _s: unknown, next: () => void) => next(),
}));
vi.mock("../middlewares/planGate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../middlewares/planGate.js")>()),
  requireAddon: () => (_q: unknown, _s: unknown, next: () => void) => next(),
  requireQuota: () => (_q: unknown, _s: unknown, next: () => void) => next(),
}));
const dfs = vi.hoisted(() => ({
  results: [{ placeId: "p1", name: "Rival SARL", address: "1 rue X", category: "Dentiste", rating: 4.5, reviews: 120, rank: 1, photoUrl: null }],
}));
vi.mock("../services/dataforseo-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/dataforseo-service.js")>()),
  isDataForSEOConfigured: vi.fn(async () => true),
  checkAndIncrementQuota: vi.fn(async () => true),
  getQuotaUsage: vi.fn(() => ({ used: 0, limit: 2, remaining: 2 })),
  getGoogleMapsResults: vi.fn(async () => ({ results: dfs.results })),
}));
vi.mock("../services/ai-prefs.js", () => ({
  loadOrgAIPrefs: vi.fn(async () => ({})),
  resolveAIModel: vi.fn(() => ({ provider: "test", model: "test", maxTokens: 100 })),
}));
vi.mock("../services/ai-provider.js", () => ({
  aiChat: vi.fn(async () => ({
    text: JSON.stringify({ clusters: [{ name: "Dentiste", intent: "commercial", description: "d", keywords: ["dentiste paris", "implant dentaire"] }] }),
  })),
}));

import { pool, withOrgDb } from "@workspace/db";
import googleRouter, { googlePublicRouter } from "./google.js";
import ga4Router from "./ga4.js";
import gscRouter from "./gsc.js";
import locationRouter from "./location.js";
import localMapsRouter from "./local-maps.js";
import seoRouter from "./seo.js";
import { orgScopedDb } from "../lib/org-scoped-queryable.js";
import { saveTokens, getValidToken, hasGoogleConnection, getGBPStatus, syncAll, encryptToken } from "../services/google-service.js";
import { getGSCStatus, listGSCSites, getActiveSite, setActiveSite, syncGSCData } from "../services/gsc-service.js";
import { getStoredProperty, setStoredProperty, getGA4ConnectionStatus } from "../services/ga4-service.js";
import { createHeatmap, getHeatmaps, getHeatmapDetail, getMapsDashboard } from "../services/local-maps-service.js";
import { trackKeyword, getKeywordStats, generateOpportunities, generateClusters } from "../services/keyword-engine.js";
import { ensureCompetitorMapResultsTenantPolicies } from "../services/init-competitor-map-results-rls-policy.js";

const A = "glot-rls-org-a";
const B = "glot-rls-org-b";
const ORGS = [A, B];
const dbA = orgScopedDb(A);
const dbB = orgScopedDb(B);

let roleUsable = false;

function app(org: string | undefined, ...routers: express.Router[]) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as any).orgId = org;
    (req as any).orgContext = { orgId: org, role: "admin", userId: "u1" };
    next();
  });
  for (const r of routers) a.use(r);
  return a;
}
const appFor = (org: string) => app(org, googleRouter, ga4Router, gscRouter, locationRouter, localMapsRouter, seoRouter);

const tables = [
  "google_tokens", "google_accounts", "google_locations", "google_reviews", "google_product_connections",
  "google_oauth_states", "connectors", "ga4_properties", "gsc_sites", "gsc_keyword_data", "gsc_page_data",
  "gsc_sync_logs", "local_heatmaps", "competitor_map_results", "competitors", "local_seo_ranking_history",
  "tracked_keywords", "keyword_history", "keyword_clusters", "keyword_opportunities", "org_settings",
];
async function cleanup() {
  for (const t of tables) await pool.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [ORGS]).catch(() => {});
}
const count = async (t: string, org: string, where = "") =>
  Number((await pool.query(`SELECT COUNT(*)::int AS n FROM ${t} WHERE org_id=$1 ${where}`, [org])).rows[0].n);
const tok = (exp = Date.now() + 3_600_000) => ({ accessToken: "acc", refreshToken: "ref", expiresAt: exp, scope: "s" });

beforeAll(async () => {
  try {
    await withOrgDb(A, async (c) => {
      const r = await c.query("SELECT current_user AS u");
      roleUsable = r.rows[0].u === "app_user";
    });
  } catch { roleUsable = false; }
  if (!roleUsable) return;
  await cleanup();
  // Donnees privilegiees d'amorcage : A et B ont chacune leur ligne.
  for (const org of ORGS) {
    await pool.query(
      `INSERT INTO google_locations (id, org_id, location_id, name, raw_data) VALUES ($1,$2,$3,$4,$5)`,
      [`loc_${org}`, org, `l-${org}`, `Fiche ${org}`, JSON.stringify({ name: `locations/${org}` })]);
    await pool.query(
      `INSERT INTO google_reviews (id, org_id, location_id, review_id, reviewer_name, rating, comment, create_time)
       VALUES ($1,$2,$3,$4,'Alice',5,'top',now()::text)`, [`rv_${org}`, org, `loc_${org}`, `rid_${org}`]);
    await pool.query(
      `INSERT INTO gsc_sites (id, org_id, site_url, permission_level, is_active) VALUES ($1,$2,$3,'siteOwner',true)`,
      [`gsc_${org}`, org, `sc-domain:${org}.test`]);
    await pool.query(
      `INSERT INTO ga4_properties (id, org_id, property_id, property_name, is_active) VALUES ($1,$2,$3,'Prop',true)`,
      [`ga4_${org}`, org, `prop-${org}`]);
  }
});
afterAll(async () => { if (roleUsable) await cleanup(); });

describe("lot Google — preuve que la RLS agit reellement", () => {
  it("les requetes migrees s'executent sous app_user (sinon tests ignores)", async () => {
    if (!roleUsable) return;
    const u = await dbA.query("SELECT current_user AS u, current_setting('app.current_org_id', true) AS org");
    expect(u.rows[0]).toEqual({ u: "app_user", org: A });
  });

  it("filtre org_id = A mais contexte = B → 0 ligne ; ecriture d'une ligne A depuis le contexte B → refusee", async () => {
    if (!roleUsable) return;
    expect((await dbB.query(`SELECT 1 FROM google_locations WHERE org_id=$1`, [A])).rows).toHaveLength(0);
    expect((await dbA.query(`SELECT 1 FROM google_locations WHERE org_id=$1`, [A])).rows).toHaveLength(1);
    await expect(dbB.query(
      `INSERT INTO google_locations (id, org_id, name) VALUES ('hostile', $1, 'x')`, [A])).rejects.toMatchObject({ code: "42501" });
    expect((await dbB.query(`UPDATE google_locations SET name='pwn' WHERE org_id=$1`, [A])).rowCount).toBe(0);
    expect((await dbB.query(`DELETE FROM google_reviews WHERE org_id=$1`, [A])).rowCount).toBe(0);
    expect(await count("google_reviews", A)).toBe(1);
  });

  it("sans contexte exploitable ('' / 'default' / orgId inconnu) : aucune donnee tenant", async () => {
    if (!roleUsable) return;
    for (const ctx of ["", "default", "autre-org"]) {
      const db = orgScopedDb(ctx);
      for (const t of ["google_locations", "google_reviews", "gsc_sites", "ga4_properties", "local_heatmaps"]) {
        expect((await db.query(`SELECT 1 FROM ${t}`)).rows, `${t} sous '${ctx}'`).toHaveLength(0);
      }
    }
  });
});

describe("google-service sous RLS", () => {
  it("saveTokens / getValidToken / hasGoogleConnection / getGBPStatus : A oui, B non", async () => {
    if (!roleUsable) return;
    await saveTokens(A, { ...tok(), email: "a@x.test" }, dbA);
    expect(await count("google_tokens", A)).toBe(1);
    expect(await count("google_tokens", B)).toBe(0);
    expect(await getValidToken(A, dbA)).toBe("acc");
    await expect(getValidToken(B, dbB)).rejects.toThrow(/not connected/i);
    // A interroge avec le contexte de B : la RLS masque la ligne meme si le filtre explicite vise A.
    await expect(getValidToken(A, dbB)).rejects.toThrow(/not connected/i);
    expect(await hasGoogleConnection(A, dbA)).toBe(true);
    expect(await hasGoogleConnection(A, dbB)).toBe(false);
    const st = await getGBPStatus(A, dbA);
    expect(st).toMatchObject({ connected: true, locationsCount: 1 });
    expect(await getGBPStatus(A, dbB)).toMatchObject({ connected: false, locationsCount: 0 });
    // ecriture de jetons de A depuis le contexte de B : refusee par la RLS
    await expect(saveTokens(A, tok(), dbB)).rejects.toMatchObject({ code: "42501" });
  });

  it("syncAll (jetons + reponses Google simules) n'ecrit que dans l'organisation du contexte", async () => {
    if (!roleUsable) return;
    const f = vi.fn(async (url: string) => {
      if (url.includes("accounts/") && url.includes("/locations")) {
        return new Response(JSON.stringify({ locations: [{ name: "locations/777", title: "Sync SARL" }] }), { status: 200 });
      }
      if (url.includes("mybusinessaccountmanagement")) {
        return new Response(JSON.stringify({ accounts: [{ name: "accounts/1" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    vi.stubGlobal("fetch", f as unknown as typeof fetch);
    try {
      const r = await syncAll(A, dbA);
      expect(r.accounts).toBe(1);
      expect(r.locations).toBe(1);
      expect(r.errors).toEqual([]);
      expect(await count("google_locations", A, "AND location_id='777'")).toBe(1);
      expect(await count("google_locations", B, "AND location_id='777'")).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("routes/google.ts", () => {
  it("lecture : A voit ses fiches et avis, B voit les siens, jamais ceux de l'autre", async () => {
    if (!roleUsable) return;
    const a = await request(appFor(A)).get("/google/locations").expect(200);
    const b = await request(appFor(B)).get("/google/locations").expect(200);
    expect(JSON.stringify(a.body)).toContain(`Fiche ${A}`);
    expect(JSON.stringify(a.body)).not.toContain(`Fiche ${B}`);
    expect(JSON.stringify(b.body)).toContain(`Fiche ${B}`);
    expect(JSON.stringify(b.body)).not.toContain(`Fiche ${A}`);
    const ra = await request(appFor(A)).get("/google/reviews").expect(200);
    expect(ra.body.reviews.map((r: any) => r.id)).toEqual([`rv_${A}`]);
    const rl = await request(appFor(B)).get(`/google/reviews/loc_${A}`).expect(200);
    expect(rl.body.reviews).toEqual([]);
  });

  it("DELETE d'un avis de A par B : 404 et ligne intacte ; par A : supprime", async () => {
    if (!roleUsable) return;
    await request(appFor(B)).delete(`/google/reviews/rv_${A}`).expect(404);
    expect(await count("google_reviews", A, `AND id='rv_${A}'`)).toBe(1);
    await pool.query(`INSERT INTO google_reviews (id, org_id, review_id, reviewer_name, rating) VALUES ('rv_tmp', $1, 'rid_tmp', 'Z', 1)`, [A]);
    await request(appFor(A)).delete(`/google/reviews/rv_tmp`).expect(200);
    expect(await count("google_reviews", A, `AND id='rv_tmp'`)).toBe(0);
  });

  it("POST /google/reviews : ecrit sous l'organisation de l'appelant ; refuse 'default' et l'absence de contexte", async () => {
    if (!roleUsable) return;
    const r = await request(appFor(B)).post("/google/reviews").send({ author_name: "Bob", rating: 4, text: "ok" }).expect(200);
    expect(await count("google_reviews", B, `AND review_id='${r.body.reviewId}'`)).toBe(1);
    expect(await count("google_reviews", A, `AND review_id='${r.body.reviewId}'`)).toBe(0);
    await request(app("default", googleRouter)).post("/google/reviews").send({ author_name: "x", rating: 1 }).expect(401);
    await request(app(undefined, googleRouter)).post("/google/reviews").send({ author_name: "x", rating: 1 }).expect(401);
  });

  it("OAuth : l'etat (resolution privilegiee) rattache le callback a A, puis les jetons sont ecrits sous RLS dans A uniquement", async () => {
    if (!roleUsable) return;
    const start = await request(appFor(A)).get("/google/connect").expect(200);
    const state = start.body.state as string;
    // l'etat est enregistre sous RLS (organisation A) : invisible depuis le contexte de B
    expect((await dbB.query(`SELECT 1 FROM google_oauth_states WHERE state=$1`, [state])).rows).toHaveLength(0);
    expect((await dbA.query(`SELECT 1 FROM google_oauth_states WHERE state=$1`, [state])).rows).toHaveLength(1);

    const f = vi.fn(async (url: string) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "new-acc", refresh_token: "new-ref", expires_in: 3600, scope: "a b" }), { status: 200 });
      }
      if (url.includes("userinfo")) return new Response(JSON.stringify({ sub: "g1", email: "oauth@a.test", name: "A" }), { status: 200 });
      return new Response("{}", { status: 503 });
    });
    vi.stubGlobal("fetch", f as unknown as typeof fetch);
    try {
      // le callback est PUBLIC : aucune session, aucun contexte d'organisation
      const noCtx = app(undefined, googlePublicRouter);
      const cb = await request(noCtx).get("/google/callback").query({ code: "c", state });
      expect(cb.status).toBe(302);
      expect(cb.headers["location"]).toContain("google_connected=1");
      const acc = await pool.query(`SELECT org_id, email FROM google_accounts WHERE org_id = ANY($1)`, [ORGS]);
      expect(acc.rows).toEqual([{ org_id: A, email: "oauth@a.test" }]);
      expect(await count("google_tokens", B)).toBe(0);
      expect(await getValidToken(A, dbA)).toBe("new-acc");
      // etat a usage unique
      const again = await request(noCtx).get("/google/callback").query({ code: "c", state });
      expect(again.status).toBe(400);
      // etat forge / inconnu : refuse, aucune ecriture
      const forged = await request(noCtx).get("/google/callback").query({ code: "c", state: "forge-" + state });
      expect(forged.status).toBe(400);
    } finally { vi.unstubAllGlobals(); }
  });

  it("POST /google/disconnect par B n'efface rien chez A ; par A efface les jetons de A seulement", async () => {
    if (!roleUsable) return;
    await saveTokens(B, tok(), dbB);
    await request(appFor(B)).post("/google/disconnect").expect(200);
    expect(await count("google_tokens", B)).toBe(0);
    expect(await count("google_tokens", A)).toBe(1);
    expect(await count("gsc_sites", A, "AND is_active=true")).toBe(1);
    await request(appFor(A)).post("/google/disconnect").expect(200);
    expect(await count("google_tokens", A)).toBe(0);
    expect(await count("google_accounts", A)).toBe(0);
    expect(await count("gsc_sites", A, "AND is_active=true")).toBe(0);
    expect(await count("ga4_properties", B, "AND is_active=true")).toBe(0); // B s'est deconnectee aussi
    // reactive pour la suite (drapeaux « produit deconnecte » compris)
    await pool.query(`DELETE FROM google_product_connections WHERE org_id = ANY($1)`, [ORGS]);
    await pool.query(`UPDATE gsc_sites SET is_active=true WHERE org_id = ANY($1)`, [ORGS]);
    await pool.query(`UPDATE ga4_properties SET is_active=true WHERE org_id = ANY($1)`, [ORGS]);
  });
});

describe("routes + services GSC", () => {
  it("getGSCStatus / listGSCSites / getActiveSite / setActiveSite : isolation", async () => {
    if (!roleUsable) return;
    expect((await getGSCStatus(A, dbA)).activeSite).toBe(`sc-domain:${A}.test`);
    expect(await getGSCStatus(A, dbB)).toMatchObject({ connected: false, sitesCount: 0 });
    expect(await listGSCSites(A, dbB)).toEqual([]);
    expect(await getActiveSite(A, dbB)).toBeNull();
    await setActiveSite(B, "sc-domain:b2.test", undefined, dbB);
    expect(await count("gsc_sites", B, "AND is_active=true")).toBe(1);
    expect(await count("gsc_sites", A, "AND is_active=true")).toBe(1);
    await expect(setActiveSite(A, "sc-domain:evil.test", undefined, dbB)).rejects.toMatchObject({ code: "42501" });
  });

  it("syncGSCData (Google simule) n'ecrit que dans l'organisation du contexte", async () => {
    if (!roleUsable) return;
    await saveTokens(A, tok(), dbA);
    const f = vi.fn(async () => new Response(JSON.stringify({ rows: [{ keys: ["q-sync", "2026-01-01"], clicks: 2, impressions: 20, ctr: 0.1, position: 4 }] }), { status: 200 }));
    vi.stubGlobal("fetch", f as unknown as typeof fetch);
    try {
      expect(await syncGSCData(A, dbA)).toBe(1);
      expect(await count("gsc_keyword_data", A, "AND keyword='q-sync'")).toBe(1);
      expect(await count("gsc_keyword_data", B, "AND keyword='q-sync'")).toBe(0);
      expect(await count("gsc_sync_logs", A)).toBe(1);
      expect(await count("gsc_sync_logs", B)).toBe(0);
      expect(await syncGSCData(A, dbB)).toBe(0); // contexte B : aucun site visible pour A
    } finally { vi.unstubAllGlobals(); }
  });

  it("routes : /gsc/sites et /gsc/status par organisation ; disconnect de B n'affecte pas A", async () => {
    if (!roleUsable) return;
    const a = await request(appFor(A)).get("/gsc/sites").expect(200);
    expect(JSON.stringify(a.body)).toContain(`${A}.test`);
    expect(JSON.stringify(a.body)).not.toContain(`${B}.test`);
    await request(appFor(B)).post("/gsc/disconnect").expect(200);
    expect(await count("gsc_sites", A, "AND is_active=true")).toBe(1);
    expect(await count("gsc_sites", B, "AND is_active=true")).toBe(0);
    const stA = await request(appFor(A)).get("/gsc/status").expect(200);
    expect(stA.body.activeSite).toBe(`sc-domain:${A}.test`);
    const stB = await request(appFor(B)).get("/gsc/status").expect(200);
    expect(stB.body.activeSite).toBeNull();
  });
});

describe("routes + services GA4", () => {
  it("getStoredProperty / setStoredProperty / getGA4ConnectionStatus : isolation", async () => {
    if (!roleUsable) return;
    expect((await getStoredProperty(A, dbA))?.propertyId).toBe(`prop-${A}`);
    expect(await getStoredProperty(A, dbB)).toBeNull();
    await setStoredProperty(B, "prop-b-new", "B new", dbB);
    expect((await getStoredProperty(B, dbB))?.propertyId).toBe("prop-b-new");
    expect((await getStoredProperty(A, dbA))?.propertyId).toBe(`prop-${A}`);
    await expect(setStoredProperty(A, "hijack", "x", dbB)).rejects.toMatchObject({ code: "42501" });
    expect((await getGA4ConnectionStatus(A, dbB)).connected).toBe(false);
  });

  it("routes : /ga4/status, POST /ga4/property, POST /ga4/disconnect", async () => {
    if (!roleUsable) return;
    const sa = await request(appFor(A)).get("/ga4/status").expect(200);
    expect(sa.body).toMatchObject({ connected: true, propertyId: `prop-${A}` });
    await request(appFor(B)).post("/ga4/disconnect").expect(200);
    expect(await count("ga4_properties", B, "AND is_active=true")).toBe(0);
    expect(await count("ga4_properties", A, "AND is_active=true")).toBe(1);
    const sb = await request(appFor(B)).get("/ga4/status").expect(200);
    expect(sb.body.connected).toBe(false);
    await request(appFor(B)).post("/ga4/property").send({ propertyId: "999", propertyName: "B2" }).expect(200);
    expect(await count("ga4_properties", B, "AND property_id='999'")).toBe(1);
    expect(await count("ga4_properties", A, "AND property_id='999'")).toBe(0);
  });
});

describe("routes/location.ts — sync-gbp", () => {
  it("la presence de jetons est lue sous RLS : B (sans jeton) → 404 non connecte ; A → poursuit", async () => {
    if (!roleUsable) return;
    await saveTokens(A, tok(), dbA);
    const f = vi.fn(async () => new Response(JSON.stringify({ accounts: [] }), { status: 200 }));
    vi.stubGlobal("fetch", f as unknown as typeof fetch);
    try {
      const b = await request(appFor(B)).post("/org/location/sync-gbp");
      expect(b.status).toBe(404);
      expect(b.body.error).toMatch(/non connecté/);
      const a = await request(appFor(A)).post("/org/location/sync-gbp");
      expect(a.status).toBe(404);
      expect(a.body.error).toMatch(/Aucun établissement/);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("local-maps (routes + service)", () => {
  it("createHeatmap / getHeatmaps / getHeatmapDetail / getMapsDashboard : isolation", async () => {
    if (!roleUsable) return;
    const hm = await createHeatmap(A, { name: "HM", keyword: "dentiste", businessName: "Cab A", centerLat: 48.8, centerLng: 2.3 }, dbA);
    expect(hm.id).toMatch(/^hm_/);
    expect((await getHeatmaps(A, dbA)).map(h => h.id)).toEqual([hm.id]);
    expect(await getHeatmaps(A, dbB)).toEqual([]);
    expect(await getHeatmapDetail(A, hm.id, dbB)).toBeNull();
    expect((await getHeatmapDetail(A, hm.id, dbA))?.id).toBe(hm.id);
    await expect(createHeatmap(A, { name: "x", keyword: "k", businessName: "b", centerLat: 1, centerLng: 1 }, dbB)).rejects.toMatchObject({ code: "42501" });
    expect((await getMapsDashboard(B, dbB)).heatmaps).toEqual([]);
  });

  it("routes : DELETE cross-organisation sans effet ; concurrents decouverts / listes / ajoutes par organisation", async () => {
    if (!roleUsable) return;
    const hmA = (await pool.query(`SELECT id FROM local_heatmaps WHERE org_id=$1`, [A])).rows[0].id;
    await request(appFor(B)).delete(`/local-maps/heatmaps/${hmA}`).expect(200);
    expect(await count("local_heatmaps", A)).toBe(1);
    const detailB = await request(appFor(B)).get(`/local-maps/heatmaps/${hmA}`).expect(200);
    expect(detailB.body).toBeNull();

    const disc = await request(appFor(A)).post("/local-maps/competitors/discover").send({ keyword: "dentiste", location: "Paris" }).expect(200);
    expect(disc.body.count).toBe(1);
    expect(await count("competitor_map_results", A)).toBe(1);
    expect(await count("competitor_map_results", B)).toBe(0);
    const listB = await request(appFor(B)).get("/local-maps/competitors").expect(200);
    expect(listB.body.count).toBe(0);
    const compId = disc.body.competitors[0].id;
    await request(appFor(B)).post(`/local-maps/competitors/${compId}/add`).expect(404);
    expect(await count("competitors", B)).toBe(0);
    await request(appFor(A)).post(`/local-maps/competitors/${compId}/add`).expect(201);
    expect(await count("competitors", A)).toBe(1);
    await request(appFor(A)).delete(`/local-maps/heatmaps/${hmA}`).expect(200);
    expect(await count("local_heatmaps", A)).toBe(0);
  });
});

describe("routes/seo.ts — classements locaux", () => {
  it("reservation (transaction + verrou consultatif) sous RLS, quota par organisation, historique isole", async () => {
    if (!roleUsable) return;
    const r1 = await request(appFor(A)).post("/local-seo/rankings").send({ keyword: "dentiste", location: "Paris" });
    expect(r1.status).toBe(200);
    expect(r1.body.usage).toMatchObject({ used: 1, limit: 2 });
    expect(await count("local_seo_ranking_history", A)).toBe(1);
    // B a son propre quota : la reservation de A ne compte pas
    const rb = await request(appFor(B)).post("/local-seo/rankings").send({ keyword: "dentiste", location: "Paris" });
    expect(rb.body.usage).toMatchObject({ used: 1, limit: 2 });
    // 2 requetes concurrentes de A : une seule passe la limite 2 (verrou de transaction)
    const [x, y] = await Promise.all([
      request(appFor(A)).post("/local-seo/rankings").send({ keyword: "k1", location: "Lyon" }),
      request(appFor(A)).post("/local-seo/rankings").send({ keyword: "k2", location: "Lyon" }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 429]);
    expect(await count("local_seo_ranking_history", A)).toBe(2);

    const hA = await request(appFor(A)).get("/local-seo/rankings/history").expect(200);
    const hB = await request(appFor(B)).get("/local-seo/rankings/history").expect(200);
    expect(hA.body.history.length).toBe(2);
    expect(hB.body.history.length).toBe(1);
    const idA = hA.body.history[0].id;
    expect(hB.body.history.map((h: any) => h.id)).not.toContain(idA);
    await request(appFor(B)).delete(`/local-seo/rankings/history/${idA}`).expect(404);
    expect(await count("local_seo_ranking_history", A, `AND id='${idA}'`)).toBe(1);
    await request(appFor(A)).delete(`/local-seo/rankings/history/${idA}`).expect(200);
    expect(await count("local_seo_ranking_history", A, `AND id='${idA}'`)).toBe(0);
  });
});

describe("keyword-engine sous RLS", () => {
  it("trackKeyword / getKeywordStats / generateOpportunities / generateClusters : A oui, B non", async () => {
    if (!roleUsable) return;
    await trackKeyword(A, "dentiste paris", { location: "Paris" }, dbA);
    await trackKeyword(A, "implant dentaire", { location: "Paris" }, dbA);
    await pool.query(`UPDATE tracked_keywords SET current_position=8, search_volume=900, difficulty=40 WHERE org_id=$1`, [A]);
    expect((await getKeywordStats(A, dbA)).total).toBe(2);
    expect((await getKeywordStats(A, dbB)).total).toBe(0);
    await expect(trackKeyword(A, "pirate", {}, dbB)).rejects.toMatchObject({ code: "42501" });

    expect((await generateOpportunities(A, dbA)).length).toBe(2);
    expect(await count("keyword_opportunities", A)).toBe(2);
    expect(await generateOpportunities(A, dbB)).toEqual([]);
    expect(await count("keyword_opportunities", B)).toBe(0);

    // clustering : transaction d'ecriture via withOrgDb (db non privilegie)
    const clusters = await generateClusters(A, dbA);
    expect(clusters).toHaveLength(1);
    expect(await count("keyword_clusters", A)).toBe(1);
    expect(await count("tracked_keywords", A, "AND cluster_id IS NOT NULL")).toBe(2);
    expect(await count("keyword_clusters", B)).toBe(0);
    // contexte B : aucun mot-cle visible → pas assez de lignes, rien n'est ecrit ni efface chez A
    expect(await generateClusters(A, dbB)).toEqual([]);
    expect(await count("keyword_clusters", A)).toBe(1);
  });

  it("chemin worker (db = pool par defaut) inchange : getKeywordStats privilegie", async () => {
    if (!roleUsable) return;
    expect((await getKeywordStats(A)).total).toBe(2);
  });
});

describe("competitor_map_results — politiques tenant pour app_user", () => {
  it("sans politique : 0 ligne / ecriture refusee ; apres ensure : isole ; idempotent (transaction annulee)", async () => {
    if (!roleUsable) return;
    await pool.query(
      `INSERT INTO competitor_map_results (id, org_id, keyword, location, place_id, name) VALUES ('cmr_a', $1, 'k', 'l', 'p', 'N')`, [A]);
    const nA = await count("competitor_map_results", A); // avant le verrou exclusif du DDL ci-dessous
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const pols = await c.query(`SELECT policyname FROM pg_policies WHERE tablename='competitor_map_results'`);
      for (const p of pols.rows) await c.query(`DROP POLICY "${p.policyname}" ON public.competitor_map_results`);
      const asApp = async (org: string, sql: string) => {
        await c.query("SAVEPOINT s");
        try {
          await c.query(`SET LOCAL app.current_org_id = '${org}'`);
          await c.query("SET LOCAL ROLE app_user");
          return await c.query(sql);
        } finally { await c.query("ROLLBACK TO SAVEPOINT s"); }
      };
      expect((await asApp(A, `SELECT 1 FROM competitor_map_results`)).rows).toHaveLength(0); // etat de production avant correctif
      expect(await ensureCompetitorMapResultsTenantPolicies(c)).toBe("created");
      expect(await ensureCompetitorMapResultsTenantPolicies(c)).toBe("exists");
      expect((await asApp(A, `SELECT 1 FROM competitor_map_results`)).rows).toHaveLength(nA);
      expect((await asApp(B, `SELECT 1 FROM competitor_map_results`)).rows).toHaveLength(0);
      expect((await asApp("", `SELECT 1 FROM competitor_map_results`)).rows).toHaveLength(0);
      expect((await asApp(B, `UPDATE competitor_map_results SET name='x'`)).rowCount).toBe(0);
      expect((await asApp(B, `DELETE FROM competitor_map_results`)).rowCount).toBe(0);
      await expect(asApp(B, `INSERT INTO competitor_map_results (id, org_id, keyword, location, place_id, name) VALUES ('h', '${A}', 'k', 'l', 'p2', 'N')`))
        .rejects.toMatchObject({ code: "42501" });
      const roles = await c.query(`SELECT DISTINCT roles::text AS r FROM pg_policies WHERE tablename='competitor_map_results'`);
      expect(roles.rows).toEqual([{ r: "{app_user}" }]);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });
});

describe("compatibilite worker : defaut `pool` conserve", () => {
  it("les services partages gardent `db: Queryable = pool` (aucun contexte requis)", async () => {
    if (!roleUsable) return;
    await pool.query(
      `INSERT INTO google_tokens (org_id, account_id, access_token, expires_at) VALUES ($1,'primary',$2, now() + interval '1 hour')
       ON CONFLICT (org_id, account_id) DO UPDATE SET access_token=$2`, [B, encryptToken("worker-tok")]);
    expect(await getValidToken(B)).toBe("worker-tok");
    expect(await hasGoogleConnection(B)).toBe(true);
  });
});
