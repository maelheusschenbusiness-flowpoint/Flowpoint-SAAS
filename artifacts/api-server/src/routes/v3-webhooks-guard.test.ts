/**
 * Lot V3 : webhook sortant generique = Webhooks Avances (inclus Pro/Ultra), garde SSRF des URL,
 * roles systeme conserves et honnetete des panneaux monitoring/agences/permissions (deux dashboard.js).
 */
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { webhookUrlError } from "../lib/webhook-url.js";

const mocks = vi.hoisted(() => ({
  gateCalls: [] as string[], allowed: false,
  create: vi.fn(async () => ({ id: "intg_test" })),
}));
vi.mock("../middlewares/planGate.js", () => ({
  resolvePlanFromDB: vi.fn(async () => "pro"),
  requireAddon: (key: string) => (_req: unknown, res: any, next: () => void) => {
    mocks.gateCalls.push(key);
    if (!mocks.allowed) { res.status(402).json({ error: "addon_required", addonKey: key }); return; }
    next();
  },
}));
vi.mock("../services/integrations-service.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createIntegration: mocks.create,
}));
vi.mock("@workspace/db", () => ({ pool: { query: vi.fn(), connect: vi.fn() } }));

import router from "./integrations.js";

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { orgId: "org-a", orgContext: { orgId: "org-a", plan: "pro" }, orgDb: vi.fn().mockResolvedValue({ rows: [] }) });
    next();
  });
  app.use("/api", router);
  return app;
}

describe("webhookUrlError", () => {
  it.each([
    "http://example.com/h", "https://localhost/h", "https://127.0.0.1/h", "https://10.0.0.5/h", "https://192.168.1.2/h",
    "https://172.20.0.1/h", "https://169.254.169.254/latest", "https://[::1]/h", "https://[fd00::1]/h", "https://svc.internal/h",
    "https://user:pw@example.com/h", "ftp://example.com/h", "not a url", "", "https://intranet/h",
  ])("refuse %s (https uniquement)", (u) => { expect(webhookUrlError(u, { httpsOnly: true })).not.toBeNull(); });
  it("accepte une URL https publique", () => { expect(webhookUrlError("https://hooks.example.com/abc", { httpsOnly: true })).toBeNull(); });
  it("http public tolere hors webhooks avances, jamais le prive", () => {
    expect(webhookUrlError("http://example.com/h")).toBeNull();
    expect(webhookUrlError("http://127.0.0.1/h")).not.toBeNull();
  });
});

describe("POST /integrations/connections : webhook sortant generique", () => {
  beforeEach(() => { mocks.gateCalls = []; mocks.allowed = false; mocks.create.mockClear(); });
  for (const platform of ["custom", "webhook", " Custom "]) {
    it(`refuse ${JSON.stringify(platform)} sans advancedWebhooks (402)`, async () => {
      const res = await request(makeApp()).post("/api/integrations/connections").send({ name: "x", platform, endpointUrl: "https://example.com/h" });
      expect(res.status).toBe(402);
      expect(mocks.gateCalls).toEqual(["advancedWebhooks"]);
      expect(mocks.create).not.toHaveBeenCalled();
    });
  }
  it("avec le droit : accepte https public, refuse prive/http (400)", async () => {
    mocks.allowed = true;
    const ok = await request(makeApp()).post("/api/integrations/connections").send({ name: "x", platform: "custom", endpointUrl: "https://example.com/h" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    for (const endpointUrl of ["https://127.0.0.1/h", "http://example.com/h", "https://10.1.1.1/h"]) {
      const bad = await request(makeApp()).post("/api/integrations/connections").send({ name: "x", platform: "custom", endpointUrl });
      expect(bad.status).toBe(400);
    }
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
  it("POST /integrations/webhooks refuse une URL privee avant tout enregistrement", async () => {
    mocks.allowed = true;
    const res = await request(makeApp()).post("/api/integrations/webhooks").send({ url: "https://169.254.169.254/x" });
    expect(res.status).toBe(400);
  });
});

describe("panneaux dashboard (deux copies)", () => {
  const copies = {
    export: readFileSync(resolve(__dirname, "../../../flowpoint-export/dashboard.js"), "utf8"),
    src: readFileSync(resolve(__dirname, "../../../../src/frontend/dashboard.js"), "utf8"),
  };
  for (const [name, code] of Object.entries(copies)) {
    describe(name, () => {
      it("n'invente plus de canal Slack/Discord configure", () => {
        expect(code).not.toContain("#flowpoint-alerts");
        expect(code).not.toContain("Webhook configuré");
        expect(code).not.toContain("Bot FlowPoint connecté");
      });
      it("plus de texte brut de concatenation dans Permissions", () => {
        expect(code).not.toContain('" + fpT("Permissions avancées — Pro requis") + "');
        expect(code).not.toContain("isUltra?'Ultra actif':'Ultra requis'");
      });
      it("Enterprise Permissions suit l'entitlement, pas le forfait Ultra", () => {
        // Test-Replit : le droit est calcule cote serveur (moteur enterprise-permissions) et lu via permData.
        expect(code).toContain("const isUltra = permData.enterprisePermissionsActive === true;");
      });
      it("webhooks sortants : verrou « Inclus à partir de Pro » sans bouton d'activation", () => {
        expect(code).toContain("data-fp-included-from-pro");
        expect(code).toContain("STATE.me?.addons?.advancedWebhooks ? `<button");
      });
      it("page statut : aucun état inventé, jamais l'URL du dashboard", () => {
        expect(code).not.toContain("statusPageUrl)||window.location.href");
        expect(code).toContain("Page statut non configurée");
      });
      it("journal d'accès réel (plus de constats statiques)", () => {
        expect(code).not.toContain("2 membres sans authentification MFA");
        expect(code).toContain("/api/access/logs?limit=50");
      });
    });
  }
  it("les deux copies portent le meme correctif Global Monitoring", () => {
    for (const code of Object.values(copies)) expect(code).toContain("window._fpGlobalAutoAt");
  });
});
