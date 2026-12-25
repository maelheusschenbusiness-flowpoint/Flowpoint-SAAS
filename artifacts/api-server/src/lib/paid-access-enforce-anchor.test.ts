/**
 * Avant enforce : (1) le defaut est TOUJOURS `report` ; (2) `enforce` est REFUSE sans ancre stable valide ;
 * (3) l'ancre est fixe (ne bouge pas au redemarrage) ; (4) la grace « annule sans date » est une variable, 14 j « a confirmer ».
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("./logger.js", () => ({ logger: log }));

const mod = await import("./access-config.js");
const { DEFAULT_CANCELED_UNKNOWN_END_GRACE_DAYS } = await import("./subscription-state.js");
const env = (o: Record<string, string>) => o as NodeJS.ProcessEnv;
const PROD = { NODE_ENV: "production" };

beforeEach(() => { vi.clearAllMocks(); mod._resetAccessConfigLogs(); });

describe("PAID_ACCESS_MODE : le defaut est `report`", () => {
  it("DEFAUT = report, aucune activation d'enforce par defaut (aucune variable, vide, blanche, production)", () => {
    expect(mod.DEFAULT_PAID_ACCESS_MODE).toBe("report");
    for (const e of <Record<string, string>[]>[{}, { PAID_ACCESS_MODE: "" }, { PAID_ACCESS_MODE: "  " }, { ...PROD }, { ...PROD, PAID_ACCESS_MODE: "" }, { NODE_ENV: "test" }]) {
      expect(mod.getPaidAccessMode(env(e))).toBe("report");
    }
    expect(mod.getPaidAccessMode(env({ PAID_ACCESS_MODE: "valeur-inconnue" }))).toBe("report");
  });
  it("le process de test n'a pas de PAID_ACCESS_MODE=enforce implicite : variable absente de l'environnement par defaut", () => {
    // process.env du runner : si la variable est absente, le mode lu est `report`.
    const saved = process.env["PAID_ACCESS_MODE"];
    delete process.env["PAID_ACCESS_MODE"];
    try { expect(mod.getPaidAccessMode()).toBe("report"); } finally { if (saved !== undefined) process.env["PAID_ACCESS_MODE"] = saved; }
  });
});

describe("enforce exige une ancre stable", () => {
  it("production + enforce SANS ancre : refuse (report) et journalise l'erreur", () => {
    expect(mod.getPaidAccessMode(env({ ...PROD, PAID_ACCESS_MODE: "enforce" }))).toBe("report");
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.error.mock.calls[0])).toContain("PAST_DUE_RULE_ACTIVATED_AT");
    // dedoublonne : une seule erreur meme si appele a chaque requete
    mod.getPaidAccessMode(env({ ...PROD, PAID_ACCESS_MODE: "enforce" }));
    expect(log.error).toHaveBeenCalledTimes(1);
  });
  it("ancre invalide ou vide : refuse", () => {
    for (const a of ["", "   ", "pas-une-date", "2026-13-45"]) {
      mod._resetAccessConfigLogs();
      expect(mod.getPaidAccessMode(env({ ...PROD, PAID_ACCESS_MODE: "enforce", PAST_DUE_RULE_ACTIVATED_AT: a })), a).toBe("report");
    }
    expect(mod.hasStableAccessAnchor(env({ PAST_DUE_RULE_ACTIVATED_AT: "2026-13-45" }))).toBe(false);
  });
  it("ancre ISO valide : enforce accepte (decision explicite du proprietaire)", () => {
    expect(mod.getPaidAccessMode(env({ ...PROD, PAID_ACCESS_MODE: "enforce", PAST_DUE_RULE_ACTIVATED_AT: "2027-01-15T00:00:00Z" }))).toBe("enforce");
    expect(log.error).not.toHaveBeenCalled();
  });
  it("off et report ne demandent aucune ancre", () => {
    expect(mod.getPaidAccessMode(env({ ...PROD, PAID_ACCESS_MODE: "off" }))).toBe("off");
    expect(mod.getPaidAccessMode(env({ ...PROD, PAID_ACCESS_MODE: "report" }))).toBe("report");
  });
  it("l'ancre ne depend pas du redemarrage : meme valeur apres rechargement du module", async () => {
    const e = env({ PAST_DUE_RULE_ACTIVATED_AT: "2027-01-15T00:00:00Z" });
    const a = mod.getAccessConfig(e).legacyPastDueAnchor.toISOString();
    vi.resetModules();
    const fresh = await import("./access-config.js");
    expect(fresh.getAccessConfig(e).legacyPastDueAnchor.toISOString()).toBe(a);
    expect(a).toBe("2027-01-15T00:00:00.000Z");
  });
});

describe("grace « annule sans date de fin » : politique produit A CONFIRMER, exposee par variable", () => {
  it("defaut 14 jours (valeur provisoire documentee), modifiable par CANCELED_UNKNOWN_END_GRACE_DAYS, invalide => 14", () => {
    expect(DEFAULT_CANCELED_UNKNOWN_END_GRACE_DAYS).toBe(14);
    expect(mod.getAccessConfig(env({})).canceledUnknownEndGraceDays).toBe(14);
    expect(mod.getAccessConfig(env({ CANCELED_UNKNOWN_END_GRACE_DAYS: "30" })).canceledUnknownEndGraceDays).toBe(30);
    expect(mod.getAccessConfig(env({ CANCELED_UNKNOWN_END_GRACE_DAYS: "0" })).canceledUnknownEndGraceDays).toBe(0);
    for (const bad of ["abc", "-3", "61", "1.5", ""]) expect(mod.getAccessConfig(env({ CANCELED_UNKNOWN_END_GRACE_DAYS: bad })).canceledUnknownEndGraceDays).toBe(14);
  });
});
