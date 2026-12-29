import { describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@workspace/db", () => ({
  // Le service interroge `db.query` (defaut : pool ; sous requete : client lie a l'organisation).
  pool: {
    query: async (sql: string) => {
      if (/FROM roles/.test(sql)) return { rows: st.rows };
      if (/FROM team_members/.test(sql)) return { rows: [{ role_id: "role_admin", n: 2 }] };
      return { rows: [{ c: 0 }] };
    },
  },
}));
import { getRoles } from "./permissions-service.js";

describe("getRoles", () => {
  it("garde les roles systeme quand un role personnalise existe", async () => {
    st.rows = [{ id: "role_org_1", org_id: "o", name: "SEO Junior", description: null, is_system: false, permissions: {}, created_at: new Date() }];
    const roles = await getRoles("o");
    expect(roles.map(r => r.id)).toEqual(["role_admin", "role_member", "role_viewer", "role_org_1"]);
    expect(roles[3]!.isSystem).toBe(false);
    expect(roles[0]!.memberCount).toBe(2);
    expect(roles[1]!.memberCount).toBe(0);
  });
});
