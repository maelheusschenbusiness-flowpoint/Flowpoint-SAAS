import { describe, it, expect, vi, afterEach } from "vitest";

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const k of ["HUBSPOT_CLIENT_ID", "HUBSPOT_CLIENT_SECRET", "CRM_TOKEN_ENCRYPTION_KEY"]) vi.stubEnv(k, env[k] ?? "");
  return import("./plans.js");
}
const FULL = { HUBSPOT_CLIENT_ID: "id", HUBSPOT_CLIENT_SECRET: "secret", CRM_TOKEN_ENCRYPTION_KEY: "cd".repeat(32) };

describe("crmIntegration n'est vendable que si HubSpot est configure", () => {
  it("configuration complete : en vente", async () => {
    const p = await load(FULL);
    expect(p.COMING_SOON_ADDONS.has("crmIntegration")).toBe(false);
    expect(p.getAddonAvailability("crmIntegration")).toBe("available");
  });
  it.each([
    ["sans client id", { ...FULL, HUBSPOT_CLIENT_ID: "" }],
    ["sans secret", { ...FULL, HUBSPOT_CLIENT_SECRET: "" }],
    ["sans cle de chiffrement", { ...FULL, CRM_TOKEN_ENCRYPTION_KEY: "" }],
    ["cle de chiffrement invalide (pas 64 hex)", { ...FULL, CRM_TOKEN_ENCRYPTION_KEY: "trop-court" }],
  ])("%s : « bientot disponible », jamais achetable", async (_n, env) => {
    const p = await load(env);
    expect(p.COMING_SOON_ADDONS.has("crmIntegration")).toBe(true);
    expect(p.getAddonAvailability("crmIntegration")).toBe("coming_soon");
  });
});
