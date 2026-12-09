/**
 * validator.test.ts
 *
 * `validate(schema, cible)` est la porte d'entree des routes : ce qui passe est
 * ce que les handlers liront via `validated()`. Ces tests fixent le contrat du
 * middleware (next, absence de reponse, donnees attachees), la forme du 400
 * rendu (field pointe, message, code) et les bornes des schemas partages.
 * req, res et next sont simules : aucun serveur HTTP, valeurs fictives.
 */
import { describe, it, expect, vi } from "vitest";
import type { Request, Response, NextFunction } from "express";
import {
  validate, validated, paginationSchema, idParamSchema, orgIdSchema, urlSchema,
  createHeatmapSchema, analyzeReviewSchema, createGBPPostSchema, z,
} from "./validator.js";

type Cible = "body" | "query" | "params";
interface IssueRendue { field: string; message: string; code: string }
interface FauxRes {
  codeRendu: number | null;
  corps: unknown;
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
}

/** Joue le middleware sur une entree et rend ses trois sorties observables. */
function jouer(schema: z.ZodTypeAny, donnees: unknown, cible: Cible = "body") {
  const req: Record<string, unknown> = { url: "/chemin-factice" };
  req[cible] = donnees;
  const res: FauxRes = {
    codeRendu: null,
    corps: undefined,
    status: vi.fn((code: number) => { res.codeRendu = code; return res; }),
    json: vi.fn((corps: unknown) => { res.corps = corps; return res; }),
  };
  const next = vi.fn();
  validate(schema, cible)(req as unknown as Request, res as unknown as Response, next as NextFunction);
  const corps = res.corps as { details?: { issues?: IssueRendue[] } } | undefined;
  return { req: req as unknown as Request, res, next, issues: corps?.details?.issues ?? [] };
}

/** Vrai si le schema accepte l'entree. */
const accepte = (schema: z.ZodTypeAny, donnees: unknown): boolean => schema.safeParse(donnees).success;

describe("validate — entree valide", () => {
  it("appelle next une fois, ne repond pas, et expose les donnees analysees", () => {
    const { req, res, next } = jouer(paginationSchema, {});
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(validated(req)).toEqual({ page: 1, limit: 20 });
  });

  it("valide la cible 'query' et la rend via validated(req, 'query')", () => {
    const { req, res, next } = jouer(paginationSchema, { page: "3" }, "query");
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(validated(req, "query")).toEqual({ page: 3, limit: 20 });
    expect(validated(req, "body")).toBeUndefined();
  });

  it("valide la cible 'params' et la rend via validated(req, 'params')", () => {
    const { req, res, next } = jouer(idParamSchema, { id: "loc-factice-42" }, "params");
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.json).not.toHaveBeenCalled();
    expect(validated(req, "params")).toEqual({ id: "loc-factice-42" });
  });
});

describe("validate — entree invalide", () => {
  it("repond 400 avec l'enveloppe attendue, sans next ni donnee attachee", () => {
    const { req, res, next } = jouer(paginationSchema, { page: "0" });
    expect(next).not.toHaveBeenCalled();
    expect(res.codeRendu).toBe(400);
    expect(res.corps).toEqual({
      ok: false,
      error: "Validation error",
      code: "VALIDATION_ERROR",
      details: { issues: expect.any(Array) },
    });
    expect(validated(req)).toBeUndefined();
  });

  it("decrit chaque issue par field, message et code", () => {
    const { issues } = jouer(idParamSchema, { id: "" }, "params");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toEqual({ field: "id", message: expect.any(String), code: expect.any(String) });
  });

  it("joint le chemin par des points pour un champ imbrique", () => {
    const imbrique = z.object({
      entreprise: z.object({ adresse: z.object({ ville: z.string().min(1) }) }),
    });
    const { issues } = jouer(imbrique, { entreprise: { adresse: { ville: "" } } });
    expect(issues.map(i => i.field)).toEqual(["entreprise.adresse.ville"]);
  });
});

describe("schemas partages", () => {
  it("paginationSchema : defauts page 1 / limit 20, et coercion des chaines", () => {
    expect(paginationSchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(paginationSchema.parse({ page: "3", limit: "75" })).toEqual({ page: 3, limit: 75 });
    expect(paginationSchema.parse({ limit: "1" })).toEqual({ page: 1, limit: 1 });
    expect(paginationSchema.parse({ limit: "100" })).toEqual({ page: 1, limit: 100 });
  });

  it("paginationSchema : refuse page 0, page negative, limit 0 et limit 101", () => {
    const refusees = [
      { page: 0 }, { page: "0" }, { page: -1 }, { page: "-5" },
      { limit: 0 }, { limit: "0" }, { limit: 101 }, { limit: "101" },
    ];
    for (const entree of refusees) {
      expect(accepte(paginationSchema, entree)).toBe(false);
    }
  });

  it("idParamSchema : refuse un id vide ou de plus de 200 caracteres", () => {
    expect(accepte(idParamSchema, { id: "a".repeat(200) })).toBe(true);
    expect(accepte(idParamSchema, { id: "" })).toBe(false);
    expect(accepte(idParamSchema, { id: "a".repeat(201) })).toBe(false);
  });

  it("orgIdSchema : applique 'default' en l'absence d'orgId", () => {
    expect(orgIdSchema.parse({})).toEqual({ orgId: "default" });
    expect(orgIdSchema.parse({ orgId: "org-factice" })).toEqual({ orgId: "org-factice" });
  });

  it("urlSchema : refuse une chaine qui n'est pas une URL", () => {
    expect(accepte(urlSchema, { url: "https://exemple-factice.test/page" })).toBe(true);
    expect(accepte(urlSchema, { url: "pas-une-url" })).toBe(false);
    expect(accepte(urlSchema, { url: "" })).toBe(false);
  });
});

describe("schemas de domaine", () => {
  const heatmap = { name: "Grille factice", keyword: "cafe factice", centerLat: 48.85, centerLng: 2.35 };
  const avis = { reviewText: "Avis fictif pour les tests." };
  const post = { locationId: "loc-factice-1", postType: "standard", content: "Publication fictive." };

  it("createHeatmapSchema : radiusKm 5 et gridSize 7 par defaut", () => {
    expect(createHeatmapSchema.parse(heatmap)).toEqual({ ...heatmap, radiusKm: 5, gridSize: 7 });
  });

  it("createHeatmapSchema : bornes de latitude et de longitude", () => {
    for (const bord of [{ centerLat: -90 }, { centerLat: 90 }, { centerLng: -180 }, { centerLng: 180 }]) {
      expect(accepte(createHeatmapSchema, { ...heatmap, ...bord })).toBe(true);
    }
    for (const hors of [{ centerLat: -90.1 }, { centerLat: 90.1 }, { centerLng: -180.1 }, { centerLng: 180.1 }]) {
      expect(accepte(createHeatmapSchema, { ...heatmap, ...hors })).toBe(false);
    }
  });

  it("createHeatmapSchema : gridSize limite a 5, 7 ou 9", () => {
    for (const gridSize of [5, 7, 9]) {
      expect(accepte(createHeatmapSchema, { ...heatmap, gridSize })).toBe(true);
    }
    for (const gridSize of [3, 6, 8, 11]) {
      expect(accepte(createHeatmapSchema, { ...heatmap, gridSize })).toBe(false);
    }
  });

  it("analyzeReviewSchema : language 'fr' par defaut, rating entier de 1 a 5", () => {
    expect(analyzeReviewSchema.parse(avis).language).toBe("fr");
    expect(accepte(analyzeReviewSchema, { ...avis, rating: 1 })).toBe(true);
    expect(accepte(analyzeReviewSchema, { ...avis, rating: 5 })).toBe(true);
    for (const rating of [0, 6, 3.5]) {
      expect(accepte(analyzeReviewSchema, { ...avis, rating })).toBe(false);
    }
  });

  it("analyzeReviewSchema : reviewText limite a 5000 caracteres", () => {
    expect(accepte(analyzeReviewSchema, { reviewText: "x".repeat(5000) })).toBe(true);
    expect(accepte(analyzeReviewSchema, { reviewText: "x".repeat(5001) })).toBe(false);
    expect(accepte(analyzeReviewSchema, { reviewText: "" })).toBe(false);
  });

  it("createGBPPostSchema : postType limite a son enumeration", () => {
    for (const postType of ["standard", "offer", "event", "update"]) {
      expect(accepte(createGBPPostSchema, { ...post, postType })).toBe(true);
    }
    expect(accepte(createGBPPostSchema, { ...post, postType: "promo" })).toBe(false);
    expect(accepte(createGBPPostSchema, { locationId: "loc-factice-1", content: "Texte." })).toBe(false);
  });

  it("createGBPPostSchema : ctaType limite a son enumeration", () => {
    for (const ctaType of ["BOOK", "ORDER", "SHOP", "LEARN_MORE", "SIGN_UP", "CALL", "none"]) {
      expect(accepte(createGBPPostSchema, { ...post, ctaType })).toBe(true);
    }
    for (const ctaType of ["RESERVER", "book"]) {
      expect(accepte(createGBPPostSchema, { ...post, ctaType })).toBe(false);
    }
  });

  it("createGBPPostSchema : content limite a 1500 caracteres", () => {
    expect(accepte(createGBPPostSchema, { ...post, content: "x".repeat(1500) })).toBe(true);
    expect(accepte(createGBPPostSchema, { ...post, content: "x".repeat(1501) })).toBe(false);
    expect(accepte(createGBPPostSchema, { ...post, content: "" })).toBe(false);
  });
});
