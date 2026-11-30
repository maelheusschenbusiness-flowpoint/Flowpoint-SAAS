/**
 * Keyword Domination, organisations Ultra anterieures au 25/11/2026 (droit acquis, aucune ligne org_addons) :
 * le serveur l'annonce « inclus » (GET /api/addons -> definitions.keywordDomination.includedInPlan) et le
 * tableau de bord (les DEUX copies de dashboard.js) affiche « Inclus ✓ », jamais « Désactiver ».
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const FILES: Record<string, string> = {
  "src/frontend/dashboard.js": readFileSync(resolve(process.cwd(), "../../src/frontend/dashboard.js"), "utf8"),
  "artifacts/flowpoint-export/dashboard.js": readFileSync(resolve(process.cwd(), "../flowpoint-export/dashboard.js"), "utf8"),
};

/** Extrait la vraie fonction isIncluded du source et l'execute avec un `window` simule. */
function loadIsIncluded(src: string, planLevel: number, win: unknown) {
  const start = src.indexOf("const isIncluded = a => {");
  expect(start, "isIncluded introuvable").toBeGreaterThan(-1);
  const end = src.indexOf("\n    };", start) + "\n    };".length;
  const body = src.slice(start, end).replace("const isIncluded =", "return");
  return new Function("planLevel", "window", body)(planLevel, win) as (a: Record<string, unknown>) => boolean;
}

describe.each(Object.entries(FILES))("%s : inclusion annoncee par le serveur", (_name, src) => {
  const kd = { key: "keywordDomination", includedFrom: null };
  const win = (included?: boolean) => ({ FP_DATA: { addons: { definitions: { keywordDomination: { includedInPlan: included } } } } });

  it("droit acquis annonce par le serveur -> inclus (Inclus ✓, pas de bouton Désactiver)", () => {
    expect(loadIsIncluded(src, 2, win(true))(kd)).toBe(true);
  });
  it("sans annonce serveur ou includedInPlan:false -> non inclus (achat separe inchange)", () => {
    expect(loadIsIncluded(src, 2, win(false))(kd)).toBe(false);
    expect(loadIsIncluded(src, 2, win(undefined))(kd)).toBe(false);
    expect(loadIsIncluded(src, 2, {})(kd)).toBe(false);
    expect(loadIsIncluded(src, 2, { FP_DATA: {} })(kd)).toBe(false);
  });
  it("inclusions de plan historiques inchangees", () => {
    expect(loadIsIncluded(src, 1, {})({ key: "x", includedFrom: "pro" })).toBe(true);
    expect(loadIsIncluded(src, 0, {})({ key: "x", includedFrom: "pro" })).toBe(false);
    expect(loadIsIncluded(src, 2, {})({ key: "x", includedFrom: "ultra" })).toBe(true);
  });
  it("le panneau de detail utilise la meme decision (isInc inclut isIncluded)", () => {
    expect(src).toContain("const isInc = incFn(a) || inc;");
  });
});

describe("serveur : GET /addons annonce l'inclusion acquise par organisation", () => {
  const state = vi.hoisted(() => ({ createdAt: "2026-01-01T00:00:00.000Z" as string | null }));
  vi.mock("../services/org-data.js", () => ({
    loadOrgData: vi.fn(async () => ({ plan: "ultra", addons: {}, createdAt: state.createdAt })),
  }));
  vi.mock("../services/addons-service.js", async () => {
    const actual = await vi.importActual<typeof import("../lib/plans.js")>("../lib/plans.js");
    return {
      activateAddon: vi.fn(), deactivateAddon: vi.fn(), addExtraAICredits: vi.fn(),
      getOrgAddons: vi.fn(async () => ({})), // aucune ligne org_addons
      getQuotaLimits: vi.fn(() => ({ audits: 0, monitors: 0, reports: 0, exports: 0, seats: 0, retention: 30 })),
      ADDON_DEFINITIONS: Object.fromEntries(Object.entries(actual.ADDON_DEFINITIONS).map(([k, d]) => [k, { name: d.name }])),
    };
  });
  vi.mock("../services/store.js", () => ({ store: { logActivity: vi.fn(), broadcast: vi.fn() } }));
  vi.mock("../middlewares/requireRole.js", () => ({
    ownerOnly: (_q: unknown, _s: unknown, next: () => void) => next(),
  }));
  vi.mock("../services/addon-stripe-sync.js", () => ({ syncAddonWithStripe: vi.fn() }));

  async function get() {
    const { default: router } = await import("../routes/addons.js");
    const app = express();
    app.use((req, _res, next) => { (req as unknown as { orgId: string }).orgId = "org-gf"; next(); });
    app.use(router);
    return (await request(app).get("/addons")).body;
  }

  it("Ultra cree avant 2026-11-25 : includedInPlan:true sans ligne org_addons", async () => {
    state.createdAt = "2026-01-01T00:00:00.000Z";
    const body = await get();
    expect(body.definitions.keywordDomination.includedInPlan).toBe(true);
  });
  it("Ultra cree apres 2026-11-25 : includedInPlan:false (suit la matrice)", async () => {
    state.createdAt = "2026-11-26T00:00:00.000Z";
    const body = await get();
    expect(body.definitions.keywordDomination.includedInPlan).toBe(false);
  });
});
