import { describe, it, expect } from "vitest";
import { keywordLimitFor } from "./keyword-limit.js";

describe("plafond de mots-cles affiche = plafond applique", () => {
  it("plan seul : standard 50, pro 500, ultra 5000", () => {
    expect(keywordLimitFor("standard", {})).toBe(50);
    expect(keywordLimitFor("pro", {})).toBe(500);
    expect(keywordLimitFor("ultra", {})).toBe(5000);
  });
  it("Keyword Domination : 10 000 quel que soit le plan", () => {
    for (const p of ["pro", "ultra"]) expect(keywordLimitFor(p, { keywordDomination: true })).toBe(10000);
  });
  it("jamais de repli a 500 pour un plan inconnu : plafond le plus restrictif", () => {
    expect(keywordLimitFor("inconnu", {})).toBe(50);
  });
});
