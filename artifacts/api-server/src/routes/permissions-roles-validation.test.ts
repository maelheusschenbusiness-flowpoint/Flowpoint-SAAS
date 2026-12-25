/** Routes roles personnalises : validation 400 (ressource/action/couleur), persistance transmise au service. */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ plan: "pro" }));
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@workspace/db", () => ({
  pool: { connect: async () => ({ query: async (sql: string) => (/SELECT plan FROM organizations/.test(sql) ? { rows: [{ plan: st.plan }] } : { rows: [] }), release: () => {} }) },
  // Les operations du routeur s'executent SOUS RLS : le service recoit l'executeur lie a l'organisation.
  // planGate lit le plan via withOrgDb (RLS) : meme reponse que pool.connect ; le reste renvoie des lignes vides.
  withOrgDb: async (_orgId: string, cb: (c: { query: (sql: string) => Promise<{ rows: unknown[] }> }) => unknown) => cb({
    query: async (sql: string) => (/SELECT plan FROM organizations/.test(sql) ? { rows: [{ plan: st.plan }] } : { rows: [] }),
  }),
}));
vi.mock("../middlewares/requireAdmin.js", () => ({ requireAdmin: (_r: unknown, _s: unknown, n: () => void) => n() }));
const svc = vi.hoisted(() => ({
  getRoles: vi.fn(async () => []), createRole: vi.fn(async (_o: string, _p: string, d: Record<string, unknown>) => ({ id: "role_x", ...d })),
  updateRole: vi.fn(async () => ({ id: "r1" })), deleteRole: vi.fn(), assignRole: vi.fn(), getPermissionLogs: vi.fn(async () => []),
  getAccessAudits: vi.fn(async () => []), logAccess: vi.fn(async () => undefined), getPermissionsStats: vi.fn(async () => ({})),
}));
vi.mock("../services/permissions-service.js", () => ({ ...svc, ALL_RESOURCES: [], ALL_ACTIONS: [] }));
import permissionsRouter from "./permissions.js";

const app = express();
app.use(express.json());
app.use((req, _res, next) => { (req as unknown as { orgId: string }).orgId = "11111111-1111-4111-8111-111111111111"; next(); });
app.use(permissionsRouter);
beforeEach(() => { st.plan = "pro"; vi.clearAllMocks(); });

describe("POST /roles/create", () => {
  it("transmet permissions normalisees et couleur au service", async () => {
    const r = await request(app).post("/roles/create").send({ name: " SEO Junior ", color: "#AABBCC", permissions: { audits: ["view", "view", "create"] } });
    expect(r.status).toBe(201);
    expect(svc.createRole).toHaveBeenCalledWith(expect.any(String), "Pro", expect.objectContaining({ name: "SEO Junior", color: "#aabbcc", permissions: { audits: ["view", "create"] } }), expect.anything());
  });
  it.each([
    [{ name: "A", permissions: { nope: ["view"] } }],
    [{ name: "A", permissions: { audits: ["fly"] } }],
    [{ name: "A", color: "rouge" }],
    [{ name: "A", color: "#12345" }],
    [{ name: "   " }],
  ])("400 sans ecriture : %j", async (body) => {
    const r = await request(app).post("/roles/create").send(body);
    expect(r.status).toBe(400);
    expect(svc.createRole).not.toHaveBeenCalled();
  });
  it("Standard : toujours 402 (garde intacte), meme avec corps invalide", async () => {
    st.plan = "standard";
    const r = await request(app).post("/roles/create").send({ name: "A", color: "zzz" });
    expect(r.status).toBe(402);
    expect(svc.createRole).not.toHaveBeenCalled();
  });
});

describe("PATCH /roles/update/:id", () => {
  it("met a jour permissions + couleur et renvoie le role", async () => {
    const r = await request(app).patch("/roles/update/r1").send({ color: "#112233", permissions: { reports: ["view"] } });
    expect(r.status).toBe(200);
    expect(r.body.role).toEqual({ id: "r1" });
    expect(svc.updateRole).toHaveBeenCalledWith(expect.any(String), "r1", { color: "#112233", permissions: { reports: ["view"] } }, expect.anything());
  });
  it("400 sur ressource inconnue ou couleur invalide, sans ecriture", async () => {
    expect((await request(app).patch("/roles/update/r1").send({ permissions: { x: ["view"] } })).status).toBe(400);
    expect((await request(app).patch("/roles/update/r1").send({ color: "bad" })).status).toBe(400);
    expect(svc.updateRole).not.toHaveBeenCalled();
  });
  it("Standard : 402", async () => {
    st.plan = "standard";
    expect((await request(app).patch("/roles/update/r1").send({ name: "X" })).status).toBe(402);
  });
});
