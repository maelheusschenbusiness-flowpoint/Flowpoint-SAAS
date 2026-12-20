/**
 * Bout en bout AI Executive Reporting (aiExecutiveReport) + Agency Reporting Packs (agencyPacks)
 * sur un VRAI PostgreSQL local : garde d'add-on, rôles, quotas de rapports et de crédits IA,
 * persistance, PDF, isolation par organisation, portail, planification et envoi d'e-mail réels.
 *
 * Seules les frontières externes sont remplacées par un double HTTP local : l'API Anthropic
 * (ANTHROPIC_BASE_URL) et l'API Resend (RESEND_BASE_URL). Tout le reste est le code de production.
 * Ignoré hors base locale (127.0.0.1 / localhost) : ne touche jamais une base distante.
 */
import http from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const dbUrl = process.env["DATABASE_URL"] ?? "";
const localDb = (() => { try { const h = new URL(dbUrl).hostname; return h === "127.0.0.1" || h === "localhost"; } catch { return false; } })();
const suite = localDb ? describe : describe.skip;

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../services/usage-events.js", () => ({ recordUsageEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../services/ga4-service.js", () => ({ getGA4Overview: vi.fn().mockResolvedValue({ rows: [], totals: [] }) }));
vi.mock("../services/gsc-service.js", () => ({ getTopPages: vi.fn().mockResolvedValue([]) }));

type Captured = { path: string; body: any };
const aiCalls: Captured[] = [];
const mailCalls: Captured[] = [];
let aiMode: "ok" | "invalid" = "ok";
let mailMode: "ok" | "fail" = "ok";
let double: http.Server;

function startDouble(): Promise<number> {
  double = http.createServer((req, res) => {
    let raw = "";
    req.on("data", c => (raw += c));
    req.on("end", () => {
      let body: any = {};
      try { body = JSON.parse(raw || "{}"); } catch { /* corps non JSON */ }
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/v1/messages")) {
        aiCalls.push({ path: req.url, body });
        const text = aiMode === "invalid"
          ? "pas du json"
          : JSON.stringify({ headline: "Synthèse du portefeuille", summary: "Les audits mesurés montrent un site à surveiller.", priorities: ["Corriger les balises manquantes", "Surveiller la disponibilité"] });
        res.end(JSON.stringify({ id: "msg_double", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 321, output_tokens: 87 } }));
        return;
      }
      if (req.url?.startsWith("/emails")) {
        mailCalls.push({ path: req.url, body });
        if (mailMode === "fail") { res.statusCode = 422; res.end(JSON.stringify({ name: "validation_error", message: "domain not verified", statusCode: 422 })); return; }
        res.end(JSON.stringify({ id: `mail_${mailCalls.length}` }));
        return;
      }
      res.statusCode = 404; res.end("{}");
    });
  });
  return new Promise(resolve => double.listen(0, "127.0.0.1", () => resolve((double.address() as AddressInfo).port)));
}

suite("Reporting add-ons : bout en bout sur PostgreSQL local", () => {
  const orgA = randomUUID();       // Pro, deux add-ons actifs
  const orgB = randomUUID();       // Pro, add-ons actifs (autre organisation)
  const orgNo = randomUUID();      // Pro, aucun add-on acheté
  const orgStd = randomUUID();     // Standard, add-on actif (quota rapports Standard)
  let pool: any; let reportsRouter: any; let shareRouter: any; let resetProviders: () => void;

  async function scoped(orgId: string, sql: string, values: unknown[] = []) {
    const c = await pool.connect();
    try { await c.query("BEGIN"); await c.query("SELECT set_config('app.current_org_id', $1, true)", [orgId]); const r = await c.query(sql, values); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  }
  const appFor = (orgId: string, role = "owner") => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { orgId, userId: "owner-" + orgId.slice(0, 4), orgContext: { userId: "owner-" + orgId.slice(0, 4), email: "owner@example.test", role }, orgDb: (sql: string, v?: unknown[]) => scoped(orgId, sql, v) });
      next();
    });
    app.use("/api", reportsRouter);
    app.use("/api", shareRouter);
    return app;
  };
  const addAudit = (orgId: string, url: string, status = "completed", score = 80) =>
    scoped(orgId, "INSERT INTO audits (id,url,status,score,date,org_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [`au_${randomUUID()}`, url, status, score, "2026-12-01", orgId]).then(r => r.rows[0].id as string);

  beforeAll(async () => {
    const port = await startDouble();
    process.env["NODE_ENV"] = "test";
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${port}`;
    process.env["RESEND_BASE_URL"] = `http://127.0.0.1:${port}`;
    pool = (await import("@workspace/db")).pool;
    await (await import("../services/init-data-tables.js")).initDataTables();
    await (await import("../services/init-monitors.js")).initMonitorsTables();
    // Comme en production : le rôle applicatif (SET ROLE app_user, utilisé par le moteur IA) doit pouvoir lire/écrire.
    await pool.query("GRANT USAGE ON SCHEMA public TO app_user; GRANT ALL ON ALL TABLES IN SCHEMA public TO app_user; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO app_user").catch(() => {});
    reportsRouter = (await import("./reports.js")).default;
    shareRouter = (await import("./share.js")).default;
    resetProviders = (await import("../services/ai-provider.js")).resetProviders;
    for (const [id, plan] of [[orgA, "pro"], [orgB, "pro"], [orgNo, "pro"], [orgStd, "standard"]] as const) {
      await pool.query("INSERT INTO organizations (id,name,slug,plan,status) VALUES ($1,$2,$3,$4,'active') ON CONFLICT (id) DO NOTHING", [id, `Org ${id.slice(0, 4)}`, `org-${id.slice(0, 8)}`, plan]);
    }
    for (const id of [orgA, orgB, orgStd]) {
      for (const key of ["aiExecutiveReport", "agencyPacks"]) {
        await pool.query("INSERT INTO org_addons (id,org_id,addon_key,active,quantity,activated_at) VALUES ($1,$2,$3,true,1,NOW())", [`oa_${randomUUID()}`, id, key]);
      }
    }
  }, 120000);

  beforeEach(() => {
    aiCalls.length = 0; mailCalls.length = 0; aiMode = "ok"; mailMode = "ok";
    process.env["ANTHROPIC_API_KEY"] = "test-anthropic-key";
    process.env["RESEND_API_KEY"] = "re_test_key";
    process.env["PUBLIC_URL"] = "https://app.example.test";
    process.env["AGENCY_REPORT_SCHEDULER_ENABLED"] = "true";
    delete process.env["OPENAI_API_KEY"]; delete process.env["GEMINI_API_KEY"];
    delete process.env["AI_INTEGRATIONS_OPENAI_API_KEY"]; delete process.env["AI_INTEGRATIONS_OPENAI_BASE_URL"];
    delete process.env["SMTP_HOST"]; delete process.env["SMTP_PASS"];
    resetProviders();
  });

  afterAll(async () => {
    for (const id of [orgA, orgB, orgNo, orgStd]) {
      for (const t of ["reports", "audits", "org_addons", "agency_report_schedules", "agency_report_schedule_runs", "agency_customer_portals"]) {
        await scoped(id, `DELETE FROM ${t} WHERE org_id=$1`, [id]).catch(() => {});
      }
      await pool.query("DELETE FROM organizations WHERE id=$1", [id]).catch(() => {});
    }
    await pool.end().catch(() => {});
    await new Promise(r => double.close(() => r(null)));
  });

  // ── AI Executive Reporting ───────────────────────────────────────────────────
  describe("aiExecutiveReport", () => {
    it("402 ADDON_REQUIRED sans add-on acheté (garde réelle)", async () => {
      const res = await request(appFor(orgNo)).post("/api/reports/ai-executive-summary").send({});
      expect(res.status).toBe(402);
      expect(res.body.code).toBe("ADDON_REQUIRED");
    });

    it("403 pour un lecteur (rôle réel)", async () => {
      const res = await request(appFor(orgA, "viewer")).post("/api/reports/ai-executive-summary").send({});
      expect(res.status).toBe(403);
    });

    it("422 NO_REAL_DATA sans audit ni monitor : aucun appel IA, aucun rapport", async () => {
      const res = await request(appFor(orgA)).post("/api/reports/ai-executive-summary").send({});
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("NO_REAL_DATA");
      expect(aiCalls).toHaveLength(0);
      expect((await scoped(orgA, "SELECT 1 FROM reports WHERE org_id=$1", [orgA])).rows).toHaveLength(0);
    });

    it("503 AI_NOT_CONFIGURED sans aucune clé IA : rien de persisté", async () => {
      await addAudit(orgA, "https://client-a.example");
      delete process.env["ANTHROPIC_API_KEY"]; resetProviders();
      const res = await request(appFor(orgA)).post("/api/reports/ai-executive-summary").send({ subject: "Acquisition" });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("AI_NOT_CONFIGURED");
      expect(aiCalls).toHaveLength(0);
      expect((await scoped(orgA, "SELECT 1 FROM reports WHERE org_id=$1 AND template_key='executive'", [orgA])).rows).toHaveLength(0);
    });

    it("502 AI_EXECUTIVE_FAILED si le fournisseur renvoie un JSON invalide : rien de persisté", async () => {
      aiMode = "invalid";
      const res = await request(appFor(orgA)).post("/api/reports/ai-executive-summary").send({});
      expect(res.status).toBe(502);
      expect(res.body.code).toBe("AI_EXECUTIVE_FAILED");
      expect((await scoped(orgA, "SELECT 1 FROM reports WHERE org_id=$1 AND template_key='executive'", [orgA])).rows).toHaveLength(0);
    });

    let reportId = "";
    it("201 : rapport IA généré depuis les données réelles, persisté, crédits IA consommés", async () => {
      const res = await request(appFor(orgA)).post("/api/reports/ai-executive-summary").send({ subject: "Acquisition organique" });
      expect(res.status).toBe(201);
      expect(res.body.ok).toBe(true);
      expect(res.body.summary.headline).toBe("Synthèse du portefeuille");
      reportId = res.body.reportId;
      // Le prompt envoyé au fournisseur ne contient que des faits de CETTE organisation.
      const prompt = JSON.stringify(aiCalls[0]?.body);
      expect(prompt).toContain("client-a.example");
      const row = (await scoped(orgA, "SELECT name, template_key, generation_metadata_json FROM reports WHERE id=$1 AND org_id=$2", [reportId, orgA])).rows[0];
      expect(row.template_key).toBe("executive");
      expect(JSON.parse(row.generation_metadata_json).source).toBe("ai_executive");
      // Crédits IA : écriture différée par le moteur IA existant.
      let used = 0;
      for (let i = 0; i < 40 && !used; i++) {
        const u = await pool.query("SELECT COALESCE(SUM(tokens_in),0)::int AS t FROM ai_usage_logs WHERE org_id=$1", [orgA]).catch(() => ({ rows: [{ t: 0 }] }));
        used = u.rows[0].t;
        if (!used) await new Promise(r => setTimeout(r, 100));
      }
      expect(used).toBeGreaterThan(0);
    });

    it("le rapport est dans la liste de l'organisation, absent chez une autre, et le PDF se télécharge", async () => {
      const list = await request(appFor(orgA)).get("/api/reports");
      expect(list.body.map((r: { id: string }) => r.id)).toContain(reportId);
      const other = await request(appFor(orgB)).get("/api/reports");
      expect(other.body.map((r: { id: string }) => r.id)).not.toContain(reportId);
      const pdf = await request(appFor(orgA)).get(`/api/reports/${reportId}/download`).buffer(true).parse((res, cb) => { const ch: Buffer[] = []; res.on("data", d => ch.push(d)); res.on("end", () => cb(null, Buffer.concat(ch))); });
      expect(pdf.status).toBe(200);
      expect(String(pdf.headers["content-type"])).toContain("pdf");
      expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
      expect((await request(appFor(orgB)).get(`/api/reports/${reportId}/download`)).status).toBe(404);
    });

    it("e-mail réel (Resend) : 200, message envoyé au bon destinataire avec le contenu de la synthèse", async () => {
      const res = await request(appFor(orgA)).post(`/api/reports/ai-executive-summary/${reportId}/email`).send({ to: "dirigeant@example.test" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, sent: true, to: "dirigeant@example.test" });
      expect(mailCalls).toHaveLength(1);
      expect(mailCalls[0].body.to).toBe("dirigeant@example.test");
      expect(mailCalls[0].body.html).toContain("Synthèse du portefeuille");
      expect(mailCalls[0].body.html).toContain("Corriger les balises manquantes");
    });

    it("e-mail : 400 destinataire invalide ; 404 autre organisation ; 409 rapport non IA", async () => {
      expect((await request(appFor(orgA)).post(`/api/reports/ai-executive-summary/${reportId}/email`).send({ to: "nope" })).status).toBe(400);
      expect((await request(appFor(orgB)).post(`/api/reports/ai-executive-summary/${reportId}/email`).send({ to: "x@example.test" })).status).toBe(404);
      const id = `r_${randomUUID()}`;
      await scoped(orgA, "INSERT INTO reports (id,org_id,name,type,template_key,date,pages,shared,audit_id,white_label,pdf_ready,meeting_notes_json,date_start,date_end) VALUES ($1,$2,'Manuel','PDF','seo',$3,0,false,'',false,true,'[]','','')", [id, orgA, new Date().toISOString()]);
      const res = await request(appFor(orgA)).post(`/api/reports/ai-executive-summary/${id}/email`).send({ to: "x@example.test" });
      expect(res.status).toBe(409);
      expect(mailCalls).toHaveLength(0);
    });

    it("e-mail : 503 EMAIL_NOT_CONFIGURED sans transport (ni Resend ni SMTP), 502 si Resend refuse", async () => {
      delete process.env["RESEND_API_KEY"];
      const none = await request(appFor(orgA)).post(`/api/reports/ai-executive-summary/${reportId}/email`).send({ to: "dirigeant@example.test" });
      expect(none.status).toBe(503);
      expect(none.body.code).toBe("EMAIL_NOT_CONFIGURED");
      process.env["RESEND_API_KEY"] = "re_test_key"; mailMode = "fail";
      const refused = await request(appFor(orgA)).post(`/api/reports/ai-executive-summary/${reportId}/email`).send({ to: "dirigeant@example.test" });
      expect(refused.status).toBe(502);
      expect(refused.body.code).toBe("EMAIL_DELIVERY_FAILED");
    });

    it("quota de crédits IA épuisé : 402, aucun appel fournisseur, rien de persisté", async () => {
      await addAudit(orgStd, "https://std.example");
      const now = new Date();
      const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
      await pool.query(
        `INSERT INTO ai_monthly_usage (id, org_id, month, credits_used, cost_eur, request_count, tokens_used, reset_at, updated_at)
         VALUES ($1,$2,$3,99999999,0,0,0,NOW() + INTERVAL '10 days',NOW())
         ON CONFLICT (org_id, month) DO UPDATE SET credits_used = 99999999`,
        [`amu_${orgStd}_${month}`, orgStd, month],
      );
      const res = await request(appFor(orgStd)).post("/api/reports/ai-executive-summary").send({});
      expect(res.status, JSON.stringify(res.body)).toBe(402);
      expect(res.body.code).toBe("QUOTA_EXCEEDED");
      expect(aiCalls).toHaveLength(0);
      expect((await scoped(orgStd, "SELECT 1 FROM reports WHERE org_id=$1", [orgStd])).rows).toHaveLength(0);
    });
  });

  // ── Agency Reporting Packs ───────────────────────────────────────────────────
  describe("agencyPacks", () => {
    let a1 = ""; let a2 = ""; let scheduleId = "";
    beforeAll(async () => {
      a1 = await addAudit(orgB, "https://site-1.example", "completed", 71);
      a2 = await addAudit(orgB, "https://site-2.example", "completed", 88);
    });

    it("402 ADDON_REQUIRED sans add-on (garde réelle) sur packs, planification et portail", async () => {
      const app = appFor(orgNo);
      expect((await request(app).get("/api/reports/agency-packs")).status).toBe(402);
      expect((await request(app).post("/api/reports/agency-packs/generate").send({ clientName: "Client", auditId: "x" })).status).toBe(402);
      expect((await request(app).post("/api/reports/agency-packs/schedules/x/send-now")).status).toBe(402);
    });

    it("liste les audits de l'organisation uniquement et crée un pack de 3 rapports + PDF", async () => {
      const list = await request(appFor(orgB)).get("/api/reports/agency-packs");
      expect(list.status).toBe(200);
      expect(list.body.audits.map((a: { url: string }) => a.url).sort()).toEqual(["https://site-1.example", "https://site-2.example"]);
      const gen = await request(appFor(orgB)).post("/api/reports/agency-packs/generate").send({ clientName: "Client Pack", auditId: a1 });
      expect(gen.status).toBe(201);
      expect(gen.body.verifiedCount).toBe(3);
      const pdf = await request(appFor(orgB)).get(`/api/reports/${gen.body.reports[0].id}/download`).buffer(true).parse((res, cb) => { const ch: Buffer[] = []; res.on("data", d => ch.push(d)); res.on("end", () => cb(null, Buffer.concat(ch))); });
      expect(pdf.status).toBe(200);
      expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
      // Isolation : une autre organisation ne peut pas utiliser cet audit.
      const cross = await request(appFor(orgA)).post("/api/reports/agency-packs/generate").send({ clientName: "Intrus", auditId: a1 });
      expect(cross.status).toBe(404);
    });

    it("consolidation multi-sites + portail client public lisible puis révocable", async () => {
      const consolidated = await request(appFor(orgB)).post("/api/reports/agency-packs/consolidate").send({ clientName: "Client Multi", auditIds: [a1, a2] });
      expect(consolidated.status).toBe(201);
      const portal = await request(appFor(orgB)).post("/api/reports/agency-packs/portals").send({ clientName: "Client Multi", reportIds: [consolidated.body.id] });
      expect(portal.status).toBe(201);
      const path = new URL(portal.body.url).pathname;
      const page = await request(appFor(orgA)).get(path);       // lien public : aucune session requise
      expect(page.status).toBe(200);
      expect(page.text).toContain("site-1.example");
      expect(page.text).toContain("site-2.example");
      const foreign = await request(appFor(orgA)).delete(`/api/reports/agency-packs/portals/${portal.body.id}`);
      expect(foreign.status).toBe(404);                         // une autre organisation ne peut pas révoquer
      expect((await request(appFor(orgB)).delete(`/api/reports/agency-packs/portals/${portal.body.id}`)).status).toBe(200);
      expect((await request(appFor(orgA)).get(path)).status).toBe(404);
    });

    it("planification : création validée, puis « Envoyer maintenant » envoie un vrai e-mail avec le lien du portail", async () => {
      const bad = await request(appFor(orgB)).post("/api/reports/agency-packs/schedules").send({ clientName: "Client Sched", recipientEmail: "pas-un-mail", cron: "0 9 * * 1", auditIds: [a1, a2] });
      expect(bad.status).toBe(400);
      const created = await request(appFor(orgB)).post("/api/reports/agency-packs/schedules").send({ clientName: "Client Sched", recipientEmail: "client@example.test", cron: "0 9 * * 1", timezone: "Europe/Paris", auditIds: [a1, a2] });
      expect(created.status).toBe(201);
      scheduleId = created.body.id;
      const sent = await request(appFor(orgB)).post(`/api/reports/agency-packs/schedules/${scheduleId}/send-now`);
      expect(sent.status).toBe(200);
      expect(sent.body).toMatchObject({ ok: true, delivered: true });
      expect(mailCalls).toHaveLength(1);
      expect(mailCalls[0].body.to).toBe("client@example.test");
      const link = /https:\/\/app\.example\.test\/api\/agency-portal\/[A-Za-z0-9_-]+/.exec(mailCalls[0].body.html)?.[0];
      expect(link).toBeTruthy();
      const page = await request(appFor(orgA)).get(new URL(link!).pathname);
      expect(page.status).toBe(200);
      const status = (await scoped(orgB, "SELECT last_status FROM agency_report_schedules WHERE id=$1 AND org_id=$2", [scheduleId, orgB])).rows[0];
      expect(status.last_status).toBe("delivered");
    });

    it("envoi impossible sans transport e-mail : 503 EMAIL_NOT_CONFIGURED, échec tracé dans la planification", async () => {
      delete process.env["RESEND_API_KEY"];
      const res = await request(appFor(orgB)).post(`/api/reports/agency-packs/schedules/${scheduleId}/send-now`);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ ok: false, delivered: false, code: "EMAIL_NOT_CONFIGURED" });
      const row = (await scoped(orgB, "SELECT last_status, last_error FROM agency_report_schedules WHERE id=$1 AND org_id=$2", [scheduleId, orgB])).rows[0];
      expect(row.last_status).toBe("failed");
      expect(row.last_error).toContain("NO_EMAIL_TRANSPORT");
    });

    it("« Envoyer maintenant » : planification d'une autre organisation = 404 ; add-on résilié = 402", async () => {
      expect((await request(appFor(orgA)).post(`/api/reports/agency-packs/schedules/${scheduleId}/send-now`)).status).toBe(404);
      await pool.query("UPDATE org_addons SET active=false WHERE org_id=$1 AND addon_key='agencyPacks'", [orgB]);
      try {
        expect((await request(appFor(orgB)).post(`/api/reports/agency-packs/schedules/${scheduleId}/send-now`)).status).toBe(402);
      } finally {
        await pool.query("UPDATE org_addons SET active=true WHERE org_id=$1 AND addon_key='agencyPacks'", [orgB]);
      }
    });
  });
});
