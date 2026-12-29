/** Lot 3b : secret Behavioral sans repli en dur (echec ferme) et fermeture de /admin/test-session en production. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminTestSessionAllowed, resolveSessionSigningSecret } from "./security-config.js";

describe("resolveSessionSigningSecret : echec ferme", () => {
  it("JWT_SECRET puis SESSION_SECRET ; valeur blanche = absente", () => {
    expect(resolveSessionSigningSecret({ JWT_SECRET: "a".repeat(40), SESSION_SECRET: "b" })).toBe("a".repeat(40));
    expect(resolveSessionSigningSecret({ JWT_SECRET: "  ", SESSION_SECRET: "s".repeat(40) })).toBe("s".repeat(40));
  });
  it("absent : leve en production, en developpement et sans NODE_ENV (jamais de secret public)", () => {
    for (const NODE_ENV of ["production", "development", undefined, "staging"]) {
      expect(() => resolveSessionSigningSecret({ NODE_ENV })).toThrow();
    }
  });
  it("NODE_ENV=test : repli de test, different de l'ancien secret public", () => {
    const s = resolveSessionSigningSecret({ NODE_ENV: "test" });
    expect(s).not.toBe("dev-secret-change-me-in-prod-min32chars");
  });
});

describe("adminTestSessionAllowed", () => {
  it("fermee sans variable explicite, meme hors production ; ouverte seulement en environnement isole avec la variable", () => {
    expect(adminTestSessionAllowed({ NODE_ENV: "test" })).toBe(false);
    expect(adminTestSessionAllowed({})).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "test", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(true);
    expect(adminTestSessionAllowed({ ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(true);
  });
  it("production / hebergement : aucune variable ne la reactive (definitif) — voir security-test-session.test.ts", () => {
    expect(adminTestSessionAllowed({ NODE_ENV: "production" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "development", RENDER: "true" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "production", ADMIN_TEST_SESSION_ENABLED: "1" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "production", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(false);
  });
});

describe("behavioral-session-auth sans secret", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it("production sans JWT_SECRET/SESSION_SECRET : emission refusee, verification => null", async () => {
    vi.resetModules();
    vi.doMock("@workspace/db", () => ({ pool: { query: vi.fn() } }));
    vi.doMock("./logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("JWT_SECRET", "");
    vi.stubEnv("SESSION_SECRET", "");
    const m = await import("../services/behavioral-session-auth.js");
    expect(() => m.issueSessionToken("https://s.test", "https://s.test", "org")).toThrow();
    expect(m.verifySessionToken("abc.def", "https://s.test", "https://s.test")).toBeNull();
  });
});
