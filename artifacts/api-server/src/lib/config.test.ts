/**
 * config.test.ts — formules (plans) de config.ts.
 *
 * Couvre les fonctions de formule (PLAN_TIERS, normalizePlan, planIndex,
 * planAtLeast) et la coherence des tables indexees par formule : chacune doit
 * definir une entree pour les quatre formules de PLAN_TIERS, avec le meme jeu
 * de champs, et la retention ne doit jamais baisser quand la formule monte.
 */
import { describe, it, expect } from "vitest";
import {
  PLAN_TIERS,
  normalizePlan,
  planIndex,
  planAtLeast,
  CORE_QUOTAS,
  AI_LIMITS,
  RATE_LIMITS,
  FEATURE_FLAGS,
  DATA_RETENTION_DAYS,
  type PlanTier,
} from "./config.js";

describe("PLAN_TIERS", () => {
  it("liste les quatre formules dans l'ordre croissant", () => {
    expect(PLAN_TIERS).toEqual(["standard", "pro", "ultra", "agency"]);
  });

  it("ne contient aucun doublon", () => {
    expect(new Set(PLAN_TIERS).size).toBe(PLAN_TIERS.length);
  });

  it("est ordonnee de la plus faible a la plus forte selon planIndex", () => {
    const indexes = PLAN_TIERS.map(planIndex);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
  });
});

describe("normalizePlan", () => {
  it("rend chaque formule connue ecrite en minuscules", () => {
    for (const tier of PLAN_TIERS) expect(normalizePlan(tier), tier).toBe(tier);
  });

  it("est insensible a la casse", () => {
    expect(normalizePlan("PRO")).toBe("pro");
    expect(normalizePlan("Agency")).toBe("agency");
    expect(normalizePlan("ULTRA")).toBe("ultra");
    expect(normalizePlan("Standard")).toBe("standard");
    expect(normalizePlan("uLtRa")).toBe("ultra");
  });

  it("rabat toute valeur inconnue ou vide sur standard", () => {
    for (const valeur of ["", "formule-inconnue", "free", "enterprise", "pro-plus", "0"]) {
      expect(normalizePlan(valeur), valeur).toBe("standard");
    }
  });

  it("rend toujours une formule presente dans PLAN_TIERS", () => {
    for (const valeur of ["PRO", "Agency", "", "formule-inconnue"]) {
      expect(PLAN_TIERS, valeur).toContain(normalizePlan(valeur));
    }
  });
});

describe("planIndex", () => {
  it("classe standard < pro < ultra < agency", () => {
    expect(planIndex("standard")).toBe(0);
    expect(planIndex("pro")).toBe(1);
    expect(planIndex("ultra")).toBe(2);
    expect(planIndex("agency")).toBe(3);
  });
});

describe("planAtLeast", () => {
  it("vrai des que la formule courante vaut au moins la formule requise", () => {
    for (const courante of PLAN_TIERS) {
      for (const requise of PLAN_TIERS) {
        expect(planAtLeast(courante, requise), `${courante} >= ${requise}`).toBe(
          planIndex(courante) >= planIndex(requise),
        );
      }
    }
  });

  it("agency couvre toutes les formules", () => {
    for (const requise of PLAN_TIERS) expect(planAtLeast("agency", requise), requise).toBe(true);
  });

  it("standard ne couvre que standard", () => {
    expect(planAtLeast("standard", "standard")).toBe(true);
    expect(planAtLeast("standard", "pro")).toBe(false);
    expect(planAtLeast("standard", "ultra")).toBe(false);
    expect(planAtLeast("standard", "agency")).toBe(false);
  });

  it("applique la normalisation a la formule courante (casse)", () => {
    expect(planAtLeast("ULTRA", "pro")).toBe(true);
    expect(planAtLeast("Agency", "ultra")).toBe(true);
    expect(planAtLeast("Pro", "ultra")).toBe(false);
  });

  it("traite une formule inconnue ou vide comme standard", () => {
    for (const valeur of ["", "formule-inconnue", "enterprise"]) {
      expect(planAtLeast(valeur, "standard"), valeur).toBe(true);
      expect(planAtLeast(valeur, "pro"), valeur).toBe(false);
      expect(planAtLeast(valeur, "agency"), valeur).toBe(false);
    }
  });
});

describe("tables indexees par formule", () => {
  const tables: Array<[string, Record<PlanTier, unknown>]> = [
    ["CORE_QUOTAS", CORE_QUOTAS],
    ["AI_LIMITS", AI_LIMITS],
    ["RATE_LIMITS", RATE_LIMITS],
    ["FEATURE_FLAGS", FEATURE_FLAGS],
    ["DATA_RETENTION_DAYS", DATA_RETENTION_DAYS],
  ];

  for (const [nom, table] of tables) {
    it(`${nom} definit une entree pour chacune des formules de PLAN_TIERS, et aucune autre`, () => {
      for (const tier of PLAN_TIERS) {
        expect(table[tier], `${nom}.${tier}`).toBeDefined();
      }
      expect(Object.keys(table).sort()).toEqual([...PLAN_TIERS].sort());
    });
  }

  for (const [nom, table] of tables.filter(([n]) => n !== "DATA_RETENTION_DAYS")) {
    it(`${nom} expose le meme jeu de champs pour toutes les formules`, () => {
      const reference = Object.keys(table["standard"] as object).sort();
      expect(reference.length).toBeGreaterThan(0);
      for (const tier of PLAN_TIERS) {
        expect(Object.keys(table[tier] as object).sort(), `${nom}.${tier}`).toEqual(reference);
      }
    });
  }
});

describe("DATA_RETENTION_DAYS", () => {
  it("est une duree positive pour chaque formule", () => {
    for (const tier of PLAN_TIERS) {
      const jours = DATA_RETENTION_DAYS[tier];
      expect(Number.isFinite(jours), tier).toBe(true);
      expect(jours, tier).toBeGreaterThan(0);
    }
  });

  it("ne diminue jamais quand la formule monte", () => {
    const parOrdre = [...PLAN_TIERS].sort((a, b) => planIndex(a) - planIndex(b));
    for (let i = 1; i < parOrdre.length; i++) {
      const precedente = parOrdre[i - 1]!;
      const courante = parOrdre[i]!;
      expect(
        DATA_RETENTION_DAYS[courante],
        `${courante} >= ${precedente}`,
      ).toBeGreaterThanOrEqual(DATA_RETENTION_DAYS[precedente]);
    }
  });
});
