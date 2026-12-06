import { describe, expect, it } from "vitest";
import { ALL_RESOURCES, ALL_ACTIONS, validateRolePermissions, validateRoleColor, readStoredPermissions } from "./role-permissions.js";
import * as svc from "./permissions-service.js";

describe("vocabulaire partage", () => {
  it("permissions-service reexporte le meme vocabulaire que les roles systeme", () => {
    expect(svc.ALL_RESOURCES).toBe(ALL_RESOURCES);
    expect(svc.ALL_ACTIONS).toBe(ALL_ACTIONS);
  });
});

describe("validateRolePermissions", () => {
  it("accepte une matrice, dedoublonne, ordonne et omet les ressources vides", () => {
    expect(validateRolePermissions({ audits: ["update", "view", "view"], reports: [], monitors: ["view"] }))
      .toEqual({ audits: ["view", "update"], monitors: ["view"] });
  });
  it("accepte la forme legacy ressource:action", () => {
    expect(validateRolePermissions(["audits:view", "audits:create"])).toEqual({ audits: ["view", "create"] });
  });
  it("undefined/null -> vide", () => {
    expect(validateRolePermissions(undefined)).toEqual({});
    expect(validateRolePermissions(null)).toEqual({});
  });
  it.each([
    [{ nope: ["view"] }], [{ audits: ["fly"] }], [{ audits: "view" }], [["audits"]], [["audits:view:x"]], ["audits"], [42],
  ])("rejette %j avec statusCode 400", (bad) => {
    try { validateRolePermissions(bad); throw new Error("no throw"); }
    catch (e) { expect((e as { statusCode?: number }).statusCode).toBe(400); }
  });
});

describe("validateRoleColor", () => {
  it("accepte #RRGGBB et normalise en minuscules", () => { expect(validateRoleColor("#AABBCC")).toBe("#aabbcc"); });
  it("vide -> undefined", () => { expect(validateRoleColor(undefined)).toBeUndefined(); expect(validateRoleColor("")).toBeUndefined(); });
  it.each(["red", "#fff", "#12345g", "#1234567", 5, "javascript:1"])("rejette %j", (c) => {
    try { validateRoleColor(c); throw new Error("no throw"); }
    catch (e) { expect((e as { statusCode?: number }).statusCode).toBe(400); }
  });
});

describe("readStoredPermissions", () => {
  it("lit tolerant : ancien '[]', objet valide, donnees corrompues", () => {
    expect(readStoredPermissions([])).toEqual({});
    expect(readStoredPermissions({ audits: ["view"] })).toEqual({ audits: ["view"] });
    expect(readStoredPermissions({ zzz: ["view"] })).toEqual({});
  });
});
