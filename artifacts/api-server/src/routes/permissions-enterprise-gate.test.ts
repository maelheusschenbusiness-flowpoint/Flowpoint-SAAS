/**
 * Garde serveur Enterprise Permissions (inclus Pro/Ultra, non vendable) sur la gestion des roles
 * personnalises. Vraies routes + vrai requireAddon ; pool, service et requireAdmin remplaces.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "11111111-1111-4111-8111-111111111111";
const st = vi.hoisted(() => ({ plan: "standard", addonRows: [] as Array<{ active: boolean }> }));

vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@workspace/db", () => ({
  pool: {
    connect: async () => ({
      query: async (sql: string) => {
        if (/SELECT plan FROM organizations/.test(sql)) return { rows: [{ plan: st.plan }] };
        if (/FROM org_addons/.test(sql)) return { rows: st.addonRows };
        return { rows: [] };
      },
      release: () => {},
    }),
  },
  // Les operations du routeur s'executent SOUS RLS : le service recoit l'executeur lie a l'organisation.
  // planGate lit le plan / les add-ons via withOrgDb (RLS) : meme reponses que pool.connect ; le reste renvoie des lignes vides.
  withOrgDb: async (_orgId: string, cb: (c: { query: (sql: string) => Promise<{ rows: unknown[] }> }) => unknown) => cb({
    query: async (sql: string) => {
      if (/SELECT plan FROM organizations/.test(sql)) return { rows: [{ plan: st.plan }] };
      if (/FROM org_addons/.test(sql)) return { rows: st.addonRows };
      return { rows: [] };
    },
  }),
}));
vi.mock("../middlewares/requireAdmin.js", () => ({ requireAdmin: (_r: unknown, _s: unknown, n: () => void) => n() }));
const svc = vi.hoisted(() => ({
  getRoles: vi.fn(async () => [{ id: "r1" }]),
  createRole: vi.fn(async () => ({ id: "role_x" })),
  updateRole: vi.fn(async () => ({})),
  deleteRole: vi.fn(async () => undefined),
  assignRole: vi.fn(async () => undefined),
  getPermissionLogs: vi.fn(async () => []),
  getAccessAudits: vi.fn(async () => []),
  logAccess: vi.fn(async () => undefined),
  getPermissionsStats: vi.fn(async () => ({})),
}));
vi.mock("../services/permissions-service.js", () => ({ ...svc, ALL_RESOURCES: [], ALL_ACTIONS: [] }));

import permissionsRouter from "./permissions.js";

const app = express();
app.use(express.json());
app.use((req, _res, next) => { (req as unknown as { orgId: string }).orgId = ORG; next(); });
app.use(permissionsRouter);

beforeEach(() => { st.plan = "standard"; st.addonRows = []; vi.clearAllMocks(); });

const gated = [
  () => request(app).post("/roles/create").send({ name: "Editeur" }),
  () => request(app).patch("/roles/update/r1").send({ name: "X" }),
  () => request(app).delete("/roles/delete/r1"),
];

describe("Enterprise Permissions - garde serveur roles personnalises", () => {
  it("Pro (inclus) : passe", async () => {
    st.plan = "pro";
    const r = await gated[0]!();
    expect(r.status).toBe(201);
    expect(svc.createRole).toHaveBeenCalled();
  });
  it("Ultra (inclus) : passe sur create/update/delete", async () => {
    st.plan = "ultra";
    expect((await gated[0]!()).status).toBe(201);
    expect((await gated[1]!()).status).toBe(200);
    expect((await gated[2]!()).status).toBe(200);
  });
  it("Standard sans droit : 402 ADDON_REQUIRED, aucun effet", async () => {
    for (const call of gated) {
      const r = await call();
      expect(r.status).toBe(402);
      expect(r.body).toMatchObject({ code: "ADDON_REQUIRED", addonKey: "enterprisePermissions" });
    }
    expect(svc.createRole).not.toHaveBeenCalled();
    expect(svc.updateRole).not.toHaveBeenCalled();
    expect(svc.deleteRole).not.toHaveBeenCalled();
  });
  it("Standard avec org_addons actif (droit explicite/legacy) : passe", async () => {
    st.addonRows = [{ active: true }];
    expect((await gated[0]!()).status).toBe(201);
  });
  it("Standard avec org_addons inactif : 402", async () => {
    st.addonRows = [{ active: false }];
    expect((await gated[0]!()).status).toBe(402);
  });
  it("gestion de base non gatee sur Standard : liste roles, attribution, logs, retrait", async () => {
    expect((await request(app).get("/permissions/roles")).status).toBe(200);
    expect((await request(app).get("/permissions")).status).toBe(200);
    expect((await request(app).patch("/team/permissions").send({ userId: "u", roleId: "r" })).status).toBe(200);
    expect((await request(app).get("/access/logs")).status).toBe(200);
    expect((await request(app).post("/team/remove").send({ userId: "u" })).status).toBe(200);
  });
});
