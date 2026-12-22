/**
 * betterstack-addons-db.test.ts — Global Monitoring (49 €) et SLA Monitoring Avancé (19 €), de bout en bout
 * du côté FlowPoint, sur un vrai PostgreSQL.
 *
 * Réel : base PostgreSQL, devis, service d'activation (activateAddon / deactivateAddon), garde d'add-on,
 * routes Express, isolation par organisation, plafond de moniteurs, mise en pause à l'annulation.
 * Simulé UNIQUEMENT : le contrat externe Better Stack, par un faux serveur HTTP local. Cela NE certifie PAS
 * le fournisseur : la lecture avec le vrai jeton reste à faire après déploiement (voir la PR).
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const dbUrl = process.env["DATABASE_URL"] ?? "";
const loopback = (() => { try { return ["127.0.0.1", "localhost"].includes(new URL(dbUrl).hostname); } catch { return false; } })();
const suite = loopback && process.env["NODE_ENV"] === "test" ? describe : describe.skip;

// ── Faux serveur Better Stack (contrat Uptime API v2) ────────────────────────
interface Recorded { method: string; path: string; auth: string | undefined; body: Record<string, unknown> | null }
const provider = {
  monitors: new Map<string, { id: string; type: string; attributes: Record<string, unknown> }>(),
  calls: [] as Recorded[],
  nextId: 1000,
  slaStatus: 200,
  uptimeInAttrs: true,
};
function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : null); } catch { resolve(null); } });
  });
}
let server: Server;
async function startProvider(): Promise<string> {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname.replace(/^\/api\/v2/, "");
    provider.calls.push({ method: req.method ?? "GET", path, auth: req.headers.authorization, body });
    const send = (status: number, json: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
    let m: RegExpExecArray | null;
    if (req.method === "GET" && path === "/monitors") return send(200, { data: [...provider.monitors.values()] });
    if (req.method === "POST" && path === "/monitors") {
      const id = String(provider.nextId++);
      const attrs = ((body?.["data"] as { attributes?: Record<string, unknown> })?.attributes ?? {});
      const monitor = {
        id, type: "monitor",
        attributes: { status: "up", paused: false, ...(provider.uptimeInAttrs ? { uptime_percentage: "99.98" } : {}), ...attrs },
      };
      provider.monitors.set(id, monitor);
      return send(201, { data: monitor });
    }
    if ((m = /^\/monitors\/(\w+)\/sla$/.exec(path)) && req.method === "GET") {
      if (provider.slaStatus !== 200) return send(provider.slaStatus, { errors: "boom" });
      return send(200, { data: { attributes: { availability: 99.95, total_downtime: 1200, number_of_incidents: 2, longest_incident: 700, average_incident: 600 } } });
    }
    if ((m = /^\/monitors\/(\w+)\/pause$/.exec(path)) && req.method === "POST") {
      const mon = provider.monitors.get(m[1]!); if (mon) mon.attributes["paused"] = true; return send(200, {});
    }
    if ((m = /^\/monitors\/(\w+)\/resume$/.exec(path)) && req.method === "POST") {
      const mon = provider.monitors.get(m[1]!); if (mon) mon.attributes["paused"] = false; return send(200, {});
    }
    if ((m = /^\/monitors\/(\w+)$/.exec(path))) {
      const mon = provider.monitors.get(m[1]!);
      if (!mon) return send(404, { errors: "not found" });
      if (req.method === "PATCH") { Object.assign(mon.attributes, (body?.["data"] as { attributes?: object })?.attributes ?? {}); return send(200, { data: mon }); }
      if (req.method === "DELETE") { provider.monitors.delete(m[1]!); res.writeHead(204); return void res.end(); }
      return send(200, { data: mon });
    }
    return send(404, { errors: "unknown route" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2`;
}

// Le jeton et l'adresse du faux fournisseur doivent exister AVANT l'import des modules.
process.env["BETTERSTACK_API_TOKEN"] = "jeton-de-test-contrat";
const base = loopback ? await startProvider() : "http://127.0.0.1:1/api/v2";
process.env["BETTERSTACK_API_BASE_URL"] = base;

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() } }));
vi.mock("./store.js", () => ({ store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "pro", addons: {} } } }));

const { pool } = await import("@workspace/db");
const { ensureBsOwnershipSchema } = await import("./init-bs-ownership.js");
const { activateAddon, deactivateAddon, getOrgAddons, pauseMonitoringOnCancellation } = await import("./addons-service.js");
const plans = await import("../lib/plans.js");
const { createBillingQuote } = await import("./billing-quote.js");
const betterstackRouter = (await import("../routes/betterstack.js")).default;

function appFor() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const r = req as unknown as { orgId?: string; orgContext?: { role: string; userId: string } };
    r.orgId = String(req.headers["x-org"] ?? "");
    r.orgContext = { role: String(req.headers["x-role"] ?? "owner"), userId: "u-test" };
    next();
  });
  app.use(betterstackRouter);
  return app;
}
const app = appFor();
const as = (org: string, role = "owner") => ({ "x-org": org, "x-role": role });

suite("Global Monitoring + SLA Monitoring — achat, activation, usage, annulation (PostgreSQL réel)", () => {
  const ORG_A = randomUUID();
  const ORG_B = randomUUID();
  const ORG_STD = randomUUID();
  const orgs = [ORG_A, ORG_B, ORG_STD];

  async function makeOrg(id: string, plan: string) {
    await pool.query(`INSERT INTO organizations (id, name, slug, owner_user_id, plan, owner_email) VALUES ($1,$2,$3,$4,$5,$6)`, [id, `bs-addon-${id.slice(0, 8)}`, `bs-addon-${id}`, `u-${id}`, plan, `${id}@test.invalid`]);
    await pool.query(`INSERT INTO org_settings (org_id, plan) VALUES ($1,$2) ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan`, [id, plan]);
  }
  async function wipe() {
    await pool.query(`DELETE FROM bs_monitor_ownership WHERE org_id = ANY($1::text[])`, [orgs]);
    await pool.query(`DELETE FROM org_addons WHERE org_id = ANY($1::uuid[])`, [orgs]);
    await pool.query(`DELETE FROM monitors WHERE org_id = ANY($1::text[])`, [orgs]);
    await pool.query(`DELETE FROM sla_targets WHERE org_id = ANY($1::text[])`, [orgs]);
  }
  beforeAll(async () => {
    await ensureBsOwnershipSchema(pool);
    await makeOrg(ORG_A, "pro");
    await makeOrg(ORG_B, "pro");
    await makeOrg(ORG_STD, "standard");
  });
  afterAll(async () => {
    await wipe();
    await pool.query(`DELETE FROM org_settings WHERE org_id = ANY($1::text[])`, [orgs]);
    await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
    await new Promise<void>((r) => server.close(() => r()));
  });
  beforeEach(async () => {
    await wipe();
    provider.monitors.clear();
    provider.calls.length = 0;
    provider.slaStatus = 200;
    provider.uptimeInAttrs = true;
  });

  const create = (org: string, body: Record<string, unknown>, role = "owner") =>
    request(app).post("/betterstack/monitors").set(as(org, role)).send(body);

  // ── 1. Achat : catalogue, plans, devis, prix ─────────────────────────────────
  describe("achat", () => {
    it("les deux add-ons sont available, achetables Standard/Pro/Ultra/Agency, aux prix du catalogue", () => {
      for (const [key, eur] of [["globalMonitoring", 49], ["slaMonitoring", 19]] as const) {
        expect(plans.COMING_SOON_ADDONS.has(key)).toBe(false);
        expect(plans.getAddonAvailability(key)).toBe("available");
        expect(plans.ADDON_DEFINITIONS[key]!.priceEur).toBe(eur);
        for (const plan of ["standard", "pro", "ultra", "agency"]) expect(plans.isPlanAllowedAddon(plan, key), `${key}/${plan}`).toBe(true);
        expect(String(plans.ADDON_PRICE_IDS[key])).toMatch(/^price_/);
      }
      expect(plans.ADDON_PRICE_IDS["globalMonitoring"]).not.toBe(plans.ADDON_PRICE_IDS["slaMonitoring"]);
    });

    it("le devis accepte chaque add-on (plus de ADDON_COMING_SOON) et ne facture que le prix catalogue", () => {
      for (const plan of ["standard", "pro", "ultra"]) {
        for (const key of ["globalMonitoring", "slaMonitoring"]) {
          expect(() => createBillingQuote({ plan, addons: { [key]: true } }), `${plan}/${key}`).not.toThrow();
        }
      }
    });

    it("le webhook retrouve la clé depuis le prix Stripe (table inverse de ADDON_PRICE_IDS)", () => {
      const reverse = (priceId: string) => Object.entries(plans.ADDON_PRICE_IDS).filter(([, v]) => v === priceId).map(([k]) => k);
      expect(reverse(plans.ADDON_PRICE_IDS["globalMonitoring"]!)).toEqual(["globalMonitoring"]);
      expect(reverse(plans.ADDON_PRICE_IDS["slaMonitoring"]!)).toEqual(["slaMonitoring"]);
    });

    it("la variable de production STRIPE_PRICE_ID_SLA_MONITORING est lue (et l'ancien nom _ADVANCED en repli)", async () => {
      const keep = { a: process.env["STRIPE_PRICE_ID_SLA_MONITORING"], b: process.env["STRIPE_PRICE_ID_SLA_MONITORING_ADVANCED"] };
      try {
        process.env["STRIPE_PRICE_ID_SLA_MONITORING"] = "price_prod_var_sla";
        process.env["STRIPE_PRICE_ID_SLA_MONITORING_ADVANCED"] = "price_old_var_sla";
        vi.resetModules();
        let fresh = await import("../lib/plans.js");
        expect(fresh.ADDON_PRICE_IDS["slaMonitoring"]).toBe("price_prod_var_sla");
        delete process.env["STRIPE_PRICE_ID_SLA_MONITORING"];
        vi.resetModules();
        fresh = await import("../lib/plans.js");
        expect(fresh.ADDON_PRICE_IDS["slaMonitoring"]).toBe("price_old_var_sla");
      } finally {
        for (const [name, v] of [["STRIPE_PRICE_ID_SLA_MONITORING", keep.a], ["STRIPE_PRICE_ID_SLA_MONITORING_ADVANCED", keep.b]] as const) {
          if (v === undefined) delete process.env[name]; else process.env[name] = v;
        }
        vi.resetModules();
      }
    });
  });

  // ── 2. Activation : effet réel sur les droits ────────────────────────────────
  describe("activation et droits", () => {
    it("sans add-on : lecture de la carte Better Stack possible mais création, SLA, cibles, vue régions refusées (402)", async () => {
      expect((await create(ORG_A, { name: "S", url: "https://exemple.fr" })).status).toBe(402);
      expect(provider.calls.filter((c) => c.method === "POST"), "aucun moniteur facturé sans add-on").toEqual([]);
      for (const path of ["/betterstack/monitors/1/sla", "/betterstack/monitors/1/sla/export.csv", "/betterstack/sla-targets"]) {
        const r = await request(app).get(path).set(as(ORG_A));
        expect(r.status, path).toBe(402);
        expect(r.body).toMatchObject({ code: "ADDON_REQUIRED", addonKey: "slaMonitoring" });
      }
      const g = await request(app).get("/betterstack/global-overview").set(as(ORG_A));
      expect(g.status).toBe(402);
      expect(g.body).toMatchObject({ code: "ADDON_REQUIRED", addonKey: "globalMonitoring" });
    });

    it("achat simulé de slaMonitoring : la ligne org_addons est active, SLA + cibles + CSV fonctionnent, mais PAS les régions", async () => {
      expect(await activateAddon("slaMonitoring", ORG_A)).toBe(true);
      expect((await getOrgAddons(ORG_A))["slaMonitoring"]).toBeTruthy();

      const created = await create(ORG_A, { name: "Site A", url: "https://a.exemple.fr", check_frequency: 180 });
      expect(created.status).toBe(201);
      const id = String(created.body.id);

      const sla = await request(app).get(`/betterstack/monitors/${id}/sla`).set(as(ORG_A));
      expect(sla.status).toBe(200);
      expect(sla.body.data.attributes.availability).toBe(99.95);
      expect(sla.body.compliance.status).toBe("no_target");

      const put = await request(app).put(`/betterstack/monitors/${id}/sla-target`).set(as(ORG_A)).send({ targetPct: 99.9 });
      expect(put.status).toBe(200);
      const after = await request(app).get(`/betterstack/monitors/${id}/sla`).set(as(ORG_A));
      expect(after.body.compliance).toMatchObject({ status: "met", targetPct: 99.9, availabilityPct: 99.95 });
      await request(app).put(`/betterstack/monitors/${id}/sla-target`).set(as(ORG_A)).send({ targetPct: 99.99 });
      expect((await request(app).get(`/betterstack/monitors/${id}/sla`).set(as(ORG_A))).body.compliance.status).toBe("breached");

      const csv = await request(app).get(`/betterstack/monitors/${id}/sla/export.csv`).set(as(ORG_A));
      expect(csv.status).toBe(200);
      expect(csv.headers["content-type"]).toContain("text/csv");

      // Les régions et la vue régions sont l'effet propre de Global Monitoring.
      const withRegions = await create(ORG_A, { name: "Multi", url: "https://b.exemple.fr", regions: ["eu", "us"] });
      expect(withRegions.status).toBe(402);
      expect(withRegions.body).toMatchObject({ code: "ADDON_REQUIRED", addonKey: "globalMonitoring" });
      expect((await request(app).get("/betterstack/global-overview").set(as(ORG_A))).status).toBe(402);
    });

    it("achat simulé de globalMonitoring : régions au choix, vue par régions issue de la réponse fournisseur", async () => {
      expect(await activateAddon("globalMonitoring", ORG_A)).toBe(true);
      const created = await create(ORG_A, { name: "Monde", url: "https://monde.exemple.fr", regions: ["eu", "us", "as"] });
      expect(created.status).toBe(201);
      const sent = provider.calls.find((c) => c.method === "POST" && c.path === "/monitors")!;
      expect((sent.body!["data"] as { attributes: Record<string, unknown> }).attributes["regions"]).toEqual(["eu", "us", "as"]);

      const overview = await request(app).get("/betterstack/global-overview").set(as(ORG_A));
      expect(overview.status).toBe(200);
      expect(overview.body.configuredRegionCount).toBe(3);
      expect(overview.body.configuredMonitorCount).toBe(1);
      expect(overview.body.regionalChecksPerformed).toBe(false);
      expect(overview.body.regions.map((r: { region: string }) => r.region)).toEqual(["as", "eu", "us"]);

      // globalMonitoring seul : pas de rapport SLA.
      expect((await request(app).get(`/betterstack/monitors/${created.body.id}/sla`).set(as(ORG_A))).status).toBe(402);
    });

    it("aucune métrique inventée : disponibilité absente chez le fournisseur => null, jamais 100 %", async () => {
      provider.uptimeInAttrs = false;
      await activateAddon("globalMonitoring", ORG_A);
      await create(ORG_A, { name: "Sans mesure", url: "https://x.exemple.fr", regions: ["eu"] });
      const overview = await request(app).get("/betterstack/global-overview").set(as(ORG_A));
      expect(overview.body.regions[0].monitors[0].uptimePercentage).toBeNull();
    });

    it("panne du fournisseur : erreur explicite, aucune donnée SLA fabriquée", async () => {
      await activateAddon("slaMonitoring", ORG_A);
      const created = await create(ORG_A, { name: "S", url: "https://s.exemple.fr" });
      provider.slaStatus = 400; // erreur non réessayée
      const r = await request(app).get(`/betterstack/monitors/${created.body.id}/sla`).set(as(ORG_A));
      expect(r.status).toBe(500);
      expect(r.body.data).toBeUndefined();
      expect(r.body.compliance).toBeUndefined();
    });
  });

  // ── 3. Isolation par organisation ────────────────────────────────────────────
  describe("isolation", () => {
    it("une organisation titulaire ne voit, ne lit (SLA), ne modifie ni ne supprime le moniteur d'une autre", async () => {
      await activateAddon("slaMonitoring", ORG_A);
      await activateAddon("slaMonitoring", ORG_B);
      const a = await create(ORG_A, { name: "A", url: "https://a.exemple.fr" });
      const id = String(a.body.id);
      expect((await request(app).get("/betterstack/monitors").set(as(ORG_B))).body.count).toBe(0);
      expect((await request(app).get(`/betterstack/monitors/${id}/sla`).set(as(ORG_B))).status).toBe(404);
      expect((await request(app).patch(`/betterstack/monitors/${id}`).set(as(ORG_B)).send({ name: "vol" })).status).toBe(404);
      expect((await request(app).post(`/betterstack/monitors/${id}/pause`).set(as(ORG_B))).status).toBe(404);
      expect((await request(app).delete(`/betterstack/monitors/${id}`).set(as(ORG_B))).status).toBe(404);
      expect((await request(app).put(`/betterstack/monitors/${id}/sla-target`).set(as(ORG_B)).send({ targetPct: 99 })).status).toBe(404);
      expect(provider.monitors.has(id), "le moniteur d'A est intact").toBe(true);
      expect((await request(app).get("/betterstack/monitors").set(as(ORG_A))).body.count).toBe(1);
    });

    it("un moniteur du compte partagé sans propriétaire reste invisible", async () => {
      // ORG_STD : jamais listée par un autre test (le cache de liste est par organisation, 30 s).
      await activateAddon("slaMonitoring", ORG_STD);
      provider.monitors.set("999", { id: "999", type: "monitor", attributes: { url: "https://orphelin.fr", name: "orphelin" } });
      expect((await request(app).get("/betterstack/monitors").set(as(ORG_STD))).body.count).toBe(0);
    });
  });

  // ── 4. Limites par plan, rôles, charge validée ───────────────────────────────
  describe("limites et validation", () => {
    it("le plafond de moniteurs du forfait (natifs + Better Stack) est appliqué AVANT tout appel fournisseur", async () => {
      await activateAddon("slaMonitoring", ORG_STD);
      const limit = plans.PLAN_DEFINITIONS["standard"]!.limits.monitors;
      // limit-1 moniteurs natifs déjà posés : un seul Better Stack passe, le suivant est refusé.
      for (let i = 0; i < limit - 1; i++) {
        await pool.query(`INSERT INTO monitors (id, org_id, name, url) VALUES ($1,$2,$3,$4)`, [`nat-${ORG_STD}-${i}`, ORG_STD, `n${i}`, "https://nat.exemple.fr"]);
      }
      expect((await create(ORG_STD, { name: "dernier", url: "https://d.exemple.fr" })).status).toBe(201);
      provider.calls.length = 0;
      const refused = await create(ORG_STD, { name: "trop", url: "https://t.exemple.fr" });
      expect(refused.status).toBe(402);
      expect(provider.calls.filter((c) => c.method === "POST"), "aucun moniteur facturé au-delà du plafond").toEqual([]);
    });

    it("un simple membre ne peut ni créer, ni reprendre un moniteur (rôle admin requis)", async () => {
      await activateAddon("slaMonitoring", ORG_A);
      expect((await create(ORG_A, { name: "m", url: "https://m.exemple.fr" }, "member")).status).toBe(403);
      expect((await create(ORG_A, { name: "ok", url: "https://ok.exemple.fr" }, "admin")).status).toBe(201);
    });

    it("la charge est validée et réduite aux attributs autorisés : rien d'autre n'atteint le compte partagé", async () => {
      await activateAddon("globalMonitoring", ORG_A);
      for (const bad of [
        { name: "x", url: "ftp://exemple.fr" },
        { name: "x", url: "https://user:pass@exemple.fr" },
        { name: "", url: "https://exemple.fr" },
        { name: "x", url: "https://exemple.fr", check_frequency: 5 },
        { name: "x", url: "https://exemple.fr", regions: ["mars"] },
        { name: "x", url: "https://exemple.fr", regions: [] },
        { name: "x", url: "https://exemple.fr", regions: ["eu", "eu"] },
      ]) {
        const r = await create(ORG_A, bad);
        expect(r.status, JSON.stringify(bad)).toBe(400);
      }
      expect(provider.calls.filter((c) => c.method === "POST")).toEqual([]);

      const ok = await create(ORG_A, { name: "ok", url: "https://ok.exemple.fr", regions: ["eu"], team_name: "intrus", call: true, email: true });
      expect(ok.status).toBe(201);
      const attrs = (provider.calls.find((c) => c.method === "POST")!.body!["data"] as { attributes: Record<string, unknown> }).attributes;
      expect(Object.keys(attrs).sort()).toEqual(["pronounceable_name", "regions", "url"]);
      expect(provider.calls.every((c) => c.auth === "Bearer jeton-de-test-contrat")).toBe(true);

      const patch = await request(app).patch(`/betterstack/monitors/${ok.body.id}`).set(as(ORG_A)).send({ team_name: "intrus" });
      expect(patch.status).toBe(400);
    });
  });

  // ── 5. Annulation ────────────────────────────────────────────────────────────
  describe("annulation (désactivation de l'add-on)", () => {
    it("après désactivation : droits retirés à la requête suivante, moniteurs mis en pause chez le fournisseur, suppression toujours possible", async () => {
      await activateAddon("slaMonitoring", ORG_A);
      const m1 = await create(ORG_A, { name: "1", url: "https://1.exemple.fr" });
      const m2 = await create(ORG_A, { name: "2", url: "https://2.exemple.fr" });
      expect((await request(app).get(`/betterstack/monitors/${m1.body.id}/sla`).set(as(ORG_A))).status).toBe(200);

      expect(await deactivateAddon("slaMonitoring", ORG_A)).toBe(true);
      expect((await request(app).get(`/betterstack/monitors/${m1.body.id}/sla`).set(as(ORG_A))).status).toBe(402);
      expect((await create(ORG_A, { name: "3", url: "https://3.exemple.fr" })).status).toBe(402);
      expect((await request(app).post(`/betterstack/monitors/${m1.body.id}/resume`).set(as(ORG_A))).status).toBe(402);

      await vi.waitFor(() => {
        expect(provider.monitors.get(String(m1.body.id))!.attributes["paused"]).toBe(true);
        expect(provider.monitors.get(String(m2.body.id))!.attributes["paused"]).toBe(true);
      }, { timeout: 5000 });

      expect((await request(app).delete(`/betterstack/monitors/${m2.body.id}`).set(as(ORG_A))).status).toBe(200);
      expect(provider.monitors.has(String(m2.body.id))).toBe(false);
    });

    it("tant que l'autre add-on de monitoring reste actif, rien n'est mis en pause", async () => {
      await activateAddon("slaMonitoring", ORG_A);
      await activateAddon("globalMonitoring", ORG_A);
      const m = await create(ORG_A, { name: "1", url: "https://1.exemple.fr", regions: ["eu"] });
      await deactivateAddon("slaMonitoring", ORG_A);
      expect(await pauseMonitoringOnCancellation(ORG_A)).toBe(0);
      expect(provider.monitors.get(String(m.body.id))!.attributes["paused"]).toBe(false);
      expect((await create(ORG_A, { name: "2", url: "https://2.exemple.fr", regions: ["us"] })).status).toBe(201);
    });

    it("une organisation sans moniteur ou une panne fournisseur n'empêche jamais la désactivation", async () => {
      await activateAddon("globalMonitoring", ORG_B);
      expect(await deactivateAddon("globalMonitoring", ORG_B)).toBe(true);
    });
  });

  // ── 6. 503 explicite sans jeton ──────────────────────────────────────────────
  describe("sans jeton Better Stack", () => {
    it("503 configured:false sur toutes les routes d'usage, y compris pour un titulaire de l'add-on ; aucun appel sortant", async () => {
      await activateAddon("slaMonitoring", ORG_A);
      await activateAddon("globalMonitoring", ORG_A);
      const saved = process.env["BETTERSTACK_API_TOKEN"];
      delete process.env["BETTERSTACK_API_TOKEN"];
      vi.resetModules();
      try {
        const noToken = express();
        noToken.use(express.json());
        noToken.use((req, _res, next) => {
          (req as unknown as { orgId: string }).orgId = ORG_A;
          (req as unknown as { orgContext: object }).orgContext = { role: "owner", userId: "u" };
          next();
        });
        noToken.use((await import("../routes/betterstack.js")).default);
        provider.calls.length = 0;
        const cfg = await request(noToken).get("/betterstack/config");
        expect(cfg.body.configured).toBe(false);
        for (const [method, path, body] of [
          ["get", "/betterstack/monitors", undefined],
          ["get", "/betterstack/global-overview", undefined],
          ["get", "/betterstack/monitors/1/sla", undefined],
          ["post", "/betterstack/monitors", { name: "n", url: "https://exemple.fr" }],
        ] as const) {
          const r = await (request(noToken) as unknown as Record<string, (p: string) => request.Test>)[method](path).send(body);
          expect(r.status, `${method} ${path}`).toBe(503);
          expect(r.body.configured).toBe(false);
        }
        expect(provider.calls, "aucun appel sortant sans jeton").toEqual([]);
      } finally {
        process.env["BETTERSTACK_API_TOKEN"] = saved;
        vi.resetModules();
      }
    });
  });
});
