/**
 * Conversion B — les etapes navigateur qui deviennent un jalon AI Lab, et le
 * consentement declare par le site vitrine (porte depuis Test-Replit #218).
 */
import { vi, describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { pool } from "@workspace/db";
import { randomUUID } from "node:crypto";

const SECRET = "conversion-test-secret-at-least-32-characters";
const FP_LID = "TestLeadFp_0000000002B";
let app: express.Express;
let dbOk = false;
let envoyes: Record<string, unknown>[] = [];

beforeAll(async () => {
  try { await pool.query("SELECT 1"); dbOk = true; } catch { dbOk = false; }
  const { default: routeur } = await import("./public-billing.js");
  app = express();
  app.use(express.json(), cookieParser());
  app.use("/api", routeur);
});

beforeEach(() => {
  envoyes = [];
  process.env["AI_LAB_CONVERSION_URL"] = "https://ai-lab.internal/events/conversion";
  process.env["CONVERSION_EVENT_SECRET"] = SECRET;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    envoyes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ recorded: true, duplicate: false }), { status: 202 });
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  delete process.env["AI_LAB_CONVERSION_URL"];
  delete process.env["CONVERSION_EVENT_SECRET"];
  if (!dbOk) return;
  await pool.query(`DELETE FROM funnel_events WHERE visiteur_id LIKE 'fp-test-%'`).catch(() => undefined);
  await pool.query(`DELETE FROM conversion_event_outbox WHERE stage IN ('visit','pricing_view','cta_click','signup_page','signup_started')
    AND created_at > now() - interval '1 hour'`).catch(() => undefined);
});

/** Ce qu'un vrai navigateur envoie, et le signal humain du suivi vitrine. */
const NAVIGATEUR = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  "Accept-Language": "fr-BE,fr;q=0.9",
};
const HUMAIN = { interaction: true, dwellMs: 4200 };
const visiteur = () => `fp-test-${randomUUID().replaceAll("-", "")}`;
const attendreEnvoi = async () => {
  for (let i = 0; i < 50 && envoyes.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
};
async function compter(v: string): Promise<number> {
  const r = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM funnel_events WHERE visiteur_id = $1`, [v]);
  return r.rows[0]?.n ?? 0;
}

describe("Conversion B — jalons navigateur transmis a AI Lab", () => {
  for (const [etape, stage, source] of [
    ["landing_vue", "visit", "marketing"],
    ["tarifs_vus", "pricing_view", "marketing"],
    ["cta_clique", "cta_click", "marketing"],
    ["signup_started", "signup_page", "saas"],
    ["signup_form_engaged", "signup_started", "saas"],
  ] as const) it(`${etape} devient le jalon ${stage} prouve par ${source}`, async (ctx) => {
    if (!dbOk) return ctx.skip();
    const r = await request(app).post("/api/public/funnel-event")
      .set("Cookie", "fp_analytics_consent=accepted").set(NAVIGATEUR)
      .send({ etape, visiteurId: visiteur(), source: "smartlead", fp_lid: FP_LID, ...HUMAIN });
    expect(r.status).toBe(204);
    await attendreEnvoi();
    expect(envoyes).toHaveLength(1);
    expect(envoyes[0]).toMatchObject({ stage, source, fp_lid: FP_LID });
  });

  it("les autres etapes navigateur ne produisent aucun jalon", async (ctx) => {
    if (!dbOk) return ctx.skip();
    await request(app).post("/api/public/funnel-event")
      .set("Cookie", "fp_analytics_consent=accepted").set(NAVIGATEUR)
      .send({ etape: "signup_submitted", visiteurId: visiteur(), fp_lid: FP_LID, ...HUMAIN });
    await new Promise((r) => setTimeout(r, 50));
    expect(envoyes).toHaveLength(0);
  });

  it("le site vitrine, sans cookie, peut declarer un consentement accepte", async (ctx) => {
    if (!dbOk) return ctx.skip();
    const v = visiteur();
    await request(app).post("/api/public/funnel-event").set(NAVIGATEUR)
      .send({ etape: "landing_vue", visiteurId: v, consentement: "accepted", fp_lid: FP_LID, ...HUMAIN });
    expect(await compter(v)).toBe(1);
    await attendreEnvoi();
    expect(envoyes[0]).toMatchObject({ stage: "visit", source: "marketing" });
  });

  it("un consentement declare autrement qu'accepte ne produit rien", async (ctx) => {
    if (!dbOk) return ctx.skip();
    const v = visiteur();
    await request(app).post("/api/public/funnel-event")
      .send({ etape: "landing_vue", visiteurId: v, consentement: "refused", fp_lid: FP_LID });
    expect(await compter(v)).toBe(0);
    expect(envoyes).toHaveLength(0);
  });

  it("un refus porte par le cookie l'emporte sur le corps de la requete", async (ctx) => {
    if (!dbOk) return ctx.skip();
    const v = visiteur();
    await request(app).post("/api/public/funnel-event")
      .set("Cookie", "fp_analytics_consent=refused")
      .send({ etape: "landing_vue", visiteurId: v, consentement: "accepted", fp_lid: FP_LID });
    expect(await compter(v)).toBe(0);
    expect(envoyes).toHaveLength(0);
  });
});

describe("filtre robots : aucun jalon, etape interne conservee, motif compte", () => {
  for (const [nom, entetes, corps, motif] of [
    ["scanner Proofpoint", { ...NAVIGATEUR, "User-Agent": "Mozilla/5.0 (compatible; Proofpoint URL Defense)" }, HUMAIN, "email_scanner"],
    ["Microsoft Safe Links", { ...NAVIGATEUR, "User-Agent": "Mozilla/5.0 SafeLinks/1.0" }, HUMAIN, "email_scanner"],
    ["Chrome headless", { ...NAVIGATEUR, "User-Agent": "Mozilla/5.0 HeadlessChrome/126.0" }, HUMAIN, "headless"],
    ["sans Accept-Language", { "User-Agent": NAVIGATEUR["User-Agent"] }, HUMAIN, "no_accept_language"],
    ["chargement sans interaction", NAVIGATEUR, { dwellMs: 9000 }, "no_interaction"],
    ["interaction en moins de 2 s", NAVIGATEUR, { interaction: true, dwellMs: 600 }, "too_fast"],
  ] as const) it(`${nom} -> ${motif}`, async (ctx) => {
    if (!dbOk) return ctx.skip();
    const avant = await pool.query<{ n: number }>(`SELECT coalesce(sum(n),0)::int n FROM conversion_bot_filter_counts
      WHERE day = current_date AND stage = 'visit' AND reason = $1`, [motif]).catch(() => ({ rows: [{ n: 0 }] }));
    const v = visiteur();
    const r = await request(app).post("/api/public/funnel-event")
      .set("Cookie", "fp_analytics_consent=accepted").set(entetes as Record<string, string>)
      .send({ etape: "landing_vue", visiteurId: v, fp_lid: FP_LID, ...corps });
    expect(r.status).toBe(204);
    await new Promise((res) => setTimeout(res, 80));
    expect(envoyes).toHaveLength(0);
    expect(await compter(v)).toBe(1);
    const apres = await pool.query<{ n: number }>(`SELECT coalesce(sum(n),0)::int n FROM conversion_bot_filter_counts
      WHERE day = current_date AND stage = 'visit' AND reason = $1`, [motif]);
    expect(apres.rows[0]!.n).toBe(Number(avant.rows[0]?.n ?? 0) + 1);
  });
});
