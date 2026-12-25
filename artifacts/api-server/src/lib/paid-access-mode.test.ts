/**
 * PAID_ACCESS_MODE (off | report | enforce) : analyse stricte, defaut « report », jamais enforce par accident.
 * Cache de verdict : TTL borne, desactivable, invalide a l'ecriture.
 */
import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("./logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parsePaidAccessMode, getPaidAccessMode, getPaidAccessCacheTtlMs, DEFAULT_PAID_ACCESS_MODE } from "./access-config.js";
import { getPaidAccessCached, setPaidAccessCached, invalidatePaidAccessCache } from "./paid-access-cache.js";
import { logger } from "./logger.js";

describe("PAID_ACCESS_MODE — analyse", () => {
  it("le defaut est report (jamais enforce sans action explicite)", () => {
    expect(DEFAULT_PAID_ACCESS_MODE).toBe("report");
    expect(parsePaidAccessMode(undefined)).toEqual({ mode: "report", valid: true });
    expect(parsePaidAccessMode("")).toEqual({ mode: "report", valid: true });
    expect(parsePaidAccessMode("   ")).toEqual({ mode: "report", valid: true });
  });
  it.each(["off", "report", "enforce"])("valeur %s reconnue", (v) => {
    expect(parsePaidAccessMode(v)).toEqual({ mode: v, valid: true });
    expect(parsePaidAccessMode(v.toUpperCase())).toEqual({ mode: v, valid: true });
    expect(parsePaidAccessMode(`  ${v} `)).toEqual({ mode: v, valid: true });
  });
  it.each(["true", "1", "on", "enforced", "yes", "block", "strict"])("valeur inconnue %s → report (invalide)", (v) => {
    expect(parsePaidAccessMode(v)).toEqual({ mode: "report", valid: false });
  });
  it("getPaidAccessMode lit l'environnement a chaque appel et journalise une valeur invalide une seule fois", () => {
    // enforce hors NODE_ENV=test exige une ancre stable (voir paid-access-enforce-anchor.test.ts).
    expect(getPaidAccessMode({ PAID_ACCESS_MODE: "enforce", NODE_ENV: "test" } as NodeJS.ProcessEnv)).toBe("enforce");
    expect(getPaidAccessMode({ PAID_ACCESS_MODE: "enforce", PAST_DUE_RULE_ACTIVATED_AT: "2027-01-15T00:00:00Z" } as NodeJS.ProcessEnv)).toBe("enforce");
    expect(getPaidAccessMode({ PAID_ACCESS_MODE: "off" } as NodeJS.ProcessEnv)).toBe("off");
    (logger.warn as ReturnType<typeof vi.fn>).mockClear();
    expect(getPaidAccessMode({ PAID_ACCESS_MODE: "enforcee" } as NodeJS.ProcessEnv)).toBe("report");
    expect(getPaidAccessMode({ PAID_ACCESS_MODE: "enforcee" } as NodeJS.ProcessEnv)).toBe("report");
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });
});

describe("PAID_ACCESS_CACHE_TTL_MS", () => {
  it("defaut 5000 ; 0 desactive ; invalide ou > 60000 → defaut", () => {
    const g = (v?: string) => getPaidAccessCacheTtlMs({ PAID_ACCESS_CACHE_TTL_MS: v } as NodeJS.ProcessEnv);
    expect(g(undefined)).toBe(5000);
    expect(g("")).toBe(5000);
    expect(g("0")).toBe(0);
    expect(g("1500")).toBe(1500);
    expect(g("-1")).toBe(5000);
    expect(g("abc")).toBe(5000);
    expect(g("60001")).toBe(5000);
    expect(g("60000")).toBe(60000);
  });
});

describe("cache de verdict par organisation", () => {
  beforeEach(() => { delete process.env["PAID_ACCESS_CACHE_TTL_MS"]; invalidatePaidAccessCache(); });
  it("sert la valeur dans le TTL, l'expire ensuite, et l'invalide a la demande", () => {
    const t0 = 1_000_000;
    setPaidAccessCached("org-1", { v: 1 }, t0);
    expect(getPaidAccessCached("org-1", t0 + 4999)).toEqual({ v: 1 });
    expect(getPaidAccessCached("org-1", t0 + 5000)).toBeUndefined();
    setPaidAccessCached("org-1", { v: 2 }, t0);
    invalidatePaidAccessCache("org-1");
    expect(getPaidAccessCached("org-1", t0 + 1)).toBeUndefined();
  });
  it("une organisation n'invalide pas les autres ; invalidate() sans argument vide tout", () => {
    setPaidAccessCached("a", 1); setPaidAccessCached("b", 2);
    invalidatePaidAccessCache("a");
    expect(getPaidAccessCached("b")).toBe(2);
    invalidatePaidAccessCache();
    expect(getPaidAccessCached("b")).toBeUndefined();
  });
  it("TTL 0 : rien n'est jamais mis en cache", () => {
    process.env["PAID_ACCESS_CACHE_TTL_MS"] = "0";
    setPaidAccessCached("z", 1);
    expect(getPaidAccessCached("z")).toBeUndefined();
    delete process.env["PAID_ACCESS_CACHE_TTL_MS"];
  });
});
