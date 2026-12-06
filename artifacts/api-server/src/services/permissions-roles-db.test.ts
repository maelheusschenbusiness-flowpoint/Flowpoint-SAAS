/** Roles personnalises sur PostgreSQL reel : persistance, relecture, modification, isolation par organisation. */
import { vi, describe, it, expect, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { pool } from "@workspace/db";
import { createRole, updateRole, getRoles, deleteRole } from "./permissions-service.js";

const A = `test-roles-a-${Date.now()}`;
const B = `test-roles-b-${Date.now()}`;

afterAll(async () => {
  await pool.query(`DELETE FROM roles WHERE org_id = ANY($1::text[])`, [[A, B]]);
});

describe("roles personnalises - PostgreSQL reel", () => {
  it("cree puis relit permissions et couleur", async () => {
    const r = await createRole(A, "Pro", { name: "SEO Junior", description: "d", color: "#AA00BB", permissions: { audits: ["view", "create"], reports: ["view"] } });
    expect(r.color).toBe("#aa00bb");
    expect(r.permissions).toEqual({ audits: ["view", "create"], reports: ["view"] });
    const listed = (await getRoles(A)).find(x => x.id === r.id)!;
    expect(listed.color).toBe("#aa00bb");
    expect(listed.permissions).toEqual({ audits: ["view", "create"], reports: ["view"] });
    expect(listed.isSystem).toBe(false);
  });
  it("modifie permissions, couleur, nom", async () => {
    const r = await createRole(A, "Pro", { name: "R2", permissions: { audits: ["view"] } });
    const u = await updateRole(A, r.id, { name: "R2b", color: "#010203", permissions: { keywords: ["view", "export"] } });
    expect(u.name).toBe("R2b");
    expect(u.color).toBe("#010203");
    expect(u.permissions).toEqual({ keywords: ["view", "export"] });
  });
  it("rejette sans rien ecrire : ressource inconnue, couleur invalide", async () => {
    const before = (await pool.query(`SELECT count(*)::int n FROM roles WHERE org_id=$1`, [A])).rows[0].n;
    await expect(createRole(A, "Pro", { name: "X", permissions: { nope: ["view"] } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(createRole(A, "Pro", { name: "X", color: "red" })).rejects.toMatchObject({ statusCode: 400 });
    expect((await pool.query(`SELECT count(*)::int n FROM roles WHERE org_id=$1`, [A])).rows[0].n).toBe(before);
  });
  it("donnees existantes ('[]', sans couleur) relues sans erreur", async () => {
    await pool.query(`INSERT INTO roles (id, org_id, name, is_system, permissions) VALUES ($1,$2,'Legacy',false,'[]')`, [`role_legacy_${A}`, A]);
    const l = (await getRoles(A)).find(x => x.name === "Legacy")!;
    expect(l.permissions).toEqual({});
    expect(l.color).toBeNull();
  });
  it("isolation : autre organisation ne peut ni modifier ni supprimer ni lire", async () => {
    const r = await createRole(A, "Pro", { name: "Prive", permissions: { audits: ["view"] } });
    await expect(updateRole(B, r.id, { name: "Pirate" })).rejects.toMatchObject({ statusCode: 404 });
    await expect(deleteRole(B, r.id)).rejects.toMatchObject({ statusCode: 404 });
    expect((await getRoles(B)).some(x => x.id === r.id)).toBe(false);
    expect((await pool.query(`SELECT name FROM roles WHERE id=$1`, [r.id])).rows[0].name).toBe("Prive");
  });
  it("update d'un role systeme (id non persiste) -> 404", async () => {
    await expect(updateRole(A, "role_admin", { name: "X" })).rejects.toMatchObject({ statusCode: 404 });
  });
});
