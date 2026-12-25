/**
 * Pilotage de l'activation de la RLS : interrupteur d'urgence et deploiement progressif (canari).
 * Test sur base reelle : le role effectif a l'interieur de withOrgDb prouve le comportement.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());

import { pool, withOrgDb, shouldSwitchRole, getRlsMode } from "@workspace/db";

const ORG_A = "0d5c0000-0000-4000-8000-0000000000b1";
const ORG_B = "0d5c0000-0000-4000-8000-0000000000b2";

afterEach(() => { vi.unstubAllEnvs(); });

describe("shouldSwitchRole (fonction pure)", () => {
  it("par defaut : toutes les organisations", () => {
    expect(shouldSwitchRole(ORG_A, {})).toBe(true);
    expect(shouldSwitchRole(ORG_A, { RLS_ENFORCE_ORGS: "*" })).toBe(true);
  });
  it("interrupteur d'urgence : jamais, meme avec une liste ou '*'", () => {
    expect(shouldSwitchRole(ORG_A, { RLS_ROLE_SWITCH: "off" })).toBe(false);
    expect(shouldSwitchRole(ORG_A, { RLS_ROLE_SWITCH: " OFF ", RLS_ENFORCE_ORGS: "*" })).toBe(false);
  });
  it("canari : seules les organisations listees (insensible a la casse et aux espaces)", () => {
    const env = { RLS_ENFORCE_ORGS: ` ${ORG_A.toUpperCase()} , autre ` };
    expect(shouldSwitchRole(ORG_A, env)).toBe(true);
    expect(shouldSwitchRole(ORG_B, env)).toBe(false);
  });
  it("getRlsMode ne divulgue que des comptages", () => {
    const m = getRlsMode({ RLS_ENFORCE_ORGS: `${ORG_A},${ORG_B}`, RLS_ROLE_SWITCH: "" });
    expect(m.canaryOrgCount).toBe(2);
    expect(m.killSwitch).toBe(false);
    expect(JSON.stringify(m)).not.toContain(ORG_A);
  });
});

describe("effet reel dans withOrgDb", () => {
  let roleUsable = false;
  async function currentRole(org: string): Promise<string> {
    return withOrgDb(org, async (c) => (await c.query<{ r: string }>("SELECT current_user AS r")).rows[0]!.r);
  }
  it("role utilisable ? (sinon tests ignores, comme les autres tests de role)", async (ctx) => {
    const c = await pool.connect();
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; }
    catch { roleUsable = false; } finally { c.release(); }
    if (!roleUsable) return ctx.skip();
    expect(await currentRole(ORG_A)).toBe("app_user");
  });
  it("interrupteur d'urgence : connexion privilegiee, GUC pose, aucune erreur", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    vi.stubEnv("RLS_ROLE_SWITCH", "off");
    expect(await currentRole(ORG_A)).not.toBe("app_user");
    const guc = await withOrgDb(ORG_A, async (c) => (await c.query<{ g: string }>("SELECT current_setting('app.current_org_id') AS g")).rows[0]!.g);
    expect(guc).toBe(ORG_A);
  });
  it("canari : A sous app_user, B (hors liste) privilegie ; et pas de fuite de role entre deux appels sur le meme pool", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    vi.stubEnv("RLS_ENFORCE_ORGS", ORG_A);
    for (let i = 0; i < 3; i++) {
      expect(await currentRole(ORG_A)).toBe("app_user");
      expect(await currentRole(ORG_B)).not.toBe("app_user");
    }
  });
});
