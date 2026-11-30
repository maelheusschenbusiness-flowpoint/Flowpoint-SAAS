/**
 * AI GBP Posting (aiGbpPosting, add-on vendu Pro ET Ultra) : garde de plan/add-on REELLE (planGate non mocke).
 *   - Pro + add-on actif   -> 200 sur toutes les routes ;
 *   - Pro sans add-on      -> 402 ADDON_REQUIRED ;
 *   - Standard             -> 403 PLAN_REQUIRED (meme avec une ligne org_addons) ;
 *   - Ultra                -> inchange (acces par le plan ; generation IA = add-on requis) ;
 *   - planificateur        -> ne publie que pour les organisations autorisees.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const st = vi.hoisted(() => ({ plan: "pro", addonActive: false }));
vi.mock("@workspace/db", () => ({
  pool: {
    query: vi.fn(async () => ({ rows: [] })),
    connect: async () => ({
      query: async (sql: string) => {
        if (/FROM organizations/.test(sql)) return { rows: [{ plan: st.plan, created_at: new Date().toISOString() }] };
        if (/FROM org_addons/.test(sql)) return { rows: st.addonActive ? [{ active: true }] : [] };
        return { rows: [] };
      },
      release: () => {},
    }),
  },
}));
vi.mock("../services/gbp-posting-service.js", () => ({
  createPost: vi.fn(async () => ({ id: "p1" })),
  generateAiPost: vi.fn(async () => ({ content: "x", callToAction: "LEARN_MORE", type: "standard" })),
  publishPost: vi.fn(async () => ({ ok: true, publishedAt: new Date().toISOString() })),
  getPostsDashboard: vi.fn(async () => ({ posts: [], stats: {} })),
  deletePost: vi.fn(async () => true),
  getScheduledPosts: vi.fn(async () => []),
}));

import router from "./gbp-posts.js";
import { clearAddonEntitlementCache } from "../middlewares/planGate.js";

const ORG = "11111111-1111-4111-8111-111111111111";
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  Object.assign(req, {
    orgId: ORG,
    orgContext: { orgId: ORG, role: "owner", userId: "u1" },
    orgDb: async () => ({ rows: [{ id: "p1", status: "draft", scheduled_at: null }] }),
  });
  next();
});
app.use(router);

const ROUTES: Array<[string, string, string, number]> = [
  ["get", "/gbp-posts", "list", 200],
  ["get", "/gbp-posts/list", "list2", 200],
  ["get", "/gbp-posts/scheduled", "scheduled", 200],
  ["post", "/gbp-posts", "create", 201],
  ["post", "/gbp-posts/ai-generate", "generate", 200],
  ["post", "/gbp-posts/p1/publish", "publish", 200],
  ["patch", "/gbp-posts/p1", "patch", 200],
  ["delete", "/gbp-posts/p1", "delete", 200],
  ["get", "/gbp-posts/queue", "queue", 501],
  ["get", "/gbp-posts/media", "media", 501],
];
const BODY: Record<string, object> = {
  create: { content: "Hello" }, generate: { locationId: "loc-1" }, patch: { content: "Updated" },
};
const call = (m: string, path: string, name: string) =>
  (request(app) as any)[m](path).send(BODY[name] ?? {});

beforeEach(() => { st.plan = "pro"; st.addonActive = false; clearAddonEntitlementCache(); });

describe("aiGbpPosting : definition Pro + Ultra conservee, vente temporairement fermee (COMING_SOON)", () => {
  it("catalogue : prix et definition conservees ; non achetable tant que COMING_SOON ; gardes de route par requireAddon", async () => {
    const p = await import("../lib/plans.js");
    expect(p.ADDON_DEFINITIONS["aiGbpPosting"]).toBeDefined();
    expect(p.COMING_SOON_ADDONS.has("aiGbpPosting")).toBe(true);
    expect(p.isPlanAllowedAddon("standard", "aiGbpPosting")).toBe(false);
  });
});

describe("Pro + add-on actif : 200 partout", () => {
  it.each(ROUTES)("%s %s (%s) -> %i", async (m, path, name, status) => {
    st.plan = "pro"; st.addonActive = true;
    const r = await call(m, path, name);
    expect(r.status).toBe(status);
  });
});

describe("Pro sans add-on : 402 ADDON_REQUIRED partout", () => {
  it.each(ROUTES)("%s %s (%s)", async (m, path, name) => {
    st.plan = "pro"; st.addonActive = false;
    const r = await call(m, path, name);
    expect(r.status).toBe(402);
    expect(r.body.code).toBe("ADDON_REQUIRED");
    expect(r.body.addonKey).toBe("aiGbpPosting");
  });
});

describe("Standard : 403 PLAN_REQUIRED (garde de plan), meme avec une ligne add-on", () => {
  it.each(ROUTES)("%s %s (%s)", async (m, path, name) => {
    st.plan = "standard"; st.addonActive = true;
    const r = await call(m, path, name);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("PLAN_REQUIRED");
  });
});

describe("Ultra : comportement inchange", () => {
  it("routes de lecture/brouillon : acces par le plan, sans add-on", async () => {
    st.plan = "ultra"; st.addonActive = false;
    expect((await call("get", "/gbp-posts", "list")).status).toBe(200);
    expect((await call("post", "/gbp-posts", "create")).status).toBe(201);
    expect((await call("post", "/gbp-posts/p1/publish", "publish")).status).toBe(200);
  });
  it("generation IA : add-on requis (402), 200 avec add-on", async () => {
    st.plan = "ultra"; st.addonActive = false;
    const denied = await call("post", "/gbp-posts/ai-generate", "generate");
    expect(denied.status).toBe(402);
    expect(denied.body.code).toBe("ADDON_REQUIRED");
    clearAddonEntitlementCache();
    st.addonActive = true;
    expect((await call("post", "/gbp-posts/ai-generate", "generate")).status).toBe(200);
  });
});

describe("planificateur : droit verifie par organisation", () => {
  it("resolveGbpPostingEntitlement : standard denied, pro sans add-on denied, pro avec add-on granted, ultra granted", async () => {
    const { resolveGbpPostingEntitlement } = await import("../middlewares/planGate.js");
    st.plan = "standard"; st.addonActive = true; clearAddonEntitlementCache();
    expect(await resolveGbpPostingEntitlement(ORG)).toBe("denied");
    st.plan = "pro"; st.addonActive = false; clearAddonEntitlementCache();
    expect(await resolveGbpPostingEntitlement(ORG)).toBe("denied");
    st.addonActive = true; clearAddonEntitlementCache();
    expect(await resolveGbpPostingEntitlement(ORG)).toBe("granted");
    st.plan = "ultra"; st.addonActive = false; clearAddonEntitlementCache();
    expect(await resolveGbpPostingEntitlement(ORG)).toBe("granted");
  });
});
