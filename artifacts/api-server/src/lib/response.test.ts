/**
 * `response.ts` est le contrat HTTP des routes : `res` est ici un objet espionne
 * chainable (aucun serveur), donc on observe statut, en-tete et corps exacts. Deux
 * points comptent : un champ optionnel absent (`meta`, `details`, `requestId`,
 * `used`) n'apparait pas dans le corps, et `hasMore` ne tombe a faux qu'en fin de liste.
 */
import { describe, it, expect, vi } from "vitest";
import type { Response } from "express";
import {
  ok, created, paginated, noContent, badRequest, unauthorized, forbidden, notFound, conflict,
  tooManyRequests, quotaExceeded, planRequired, serverError, serviceUnavailable, parsePagination,
} from "./response.js";

/** Un `res` espionne : chaque methode rend `this`, donc `res.status(x).json(y)` passe. */
function fausseReponse() {
  const status = vi.fn().mockReturnThis(), json = vi.fn().mockReturnThis();
  const send = vi.fn().mockReturnThis(), setHeader = vi.fn().mockReturnThis();
  return { res: { status, json, send, setHeader } as unknown as Response, status, json, send, setHeader };
}
/** Le corps JSON effectivement envoye. */
const corpsEnvoye = (json: ReturnType<typeof fausseReponse>["json"]): Record<string, unknown> =>
  json.mock.calls[0]?.[0] as Record<string, unknown>;
const suite = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

describe("ok / created / noContent", () => {
  it("ok repond 200 avec { ok: true, data }", () => {
    const { res, status, json } = fausseReponse();
    ok(res, { id: "org-factice" });
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ ok: true, data: { id: "org-factice" } });
  });
  it("ok n'ajoute `meta` que s'il est fourni", () => {
    const sans = fausseReponse();
    ok(sans.res, [1, 2, 3]);
    expect(corpsEnvoye(sans.json)).not.toHaveProperty("meta");
    const avec = fausseReponse();
    ok(avec.res, [1, 2, 3], { duree: 12 });
    expect(avec.json).toHaveBeenCalledWith({ ok: true, data: [1, 2, 3], meta: { duree: 12 } });
  });
  it("created repond 201 avec le meme corps que ok", () => {
    const { res, status, json } = fausseReponse();
    created(res, { id: "audit-factice" }, { source: "test" });
    expect(status).toHaveBeenCalledWith(201);
    expect(json).toHaveBeenCalledWith({ ok: true, data: { id: "audit-factice" }, meta: { source: "test" } });
  });
  it("noContent repond 204 sans corps JSON", () => {
    const { res, status, json, send } = fausseReponse();
    noContent(res);
    expect(status).toHaveBeenCalledWith(204);
    expect(send).toHaveBeenCalledWith();
    expect(json).not.toHaveBeenCalled();
  });
});
describe("paginated", () => {
  it("rend les donnees et la pagination demandee", () => {
    const { res, json } = fausseReponse();
    paginated(res, ["a", "b"], { page: 1, limit: 2, total: 7 });
    expect(json).toHaveBeenCalledWith({ ok: true, data: ["a", "b"], pagination: { page: 1, limit: 2, total: 7, hasMore: true } });
  });
  it("hasMore est vrai tant que des elements suivent, faux sur la derniere page", () => {
    const cas: Array<[string, number, number, number, number, boolean]> = [
      ["premiere page", 1, 10, 10, 25, true],
      ["page intermediaire", 2, 10, 10, 25, true],
      ["derniere page incomplete", 3, 10, 5, 25, false],
      ["derniere page pleine", 2, 10, 10, 20, false],
      ["aucun element", 1, 20, 0, 0, false],
    ];
    for (const [nom, page, limit, recus, total, attendu] of cas) {
      const { res, json } = fausseReponse();
      paginated(res, suite(recus), { page, limit, total });
      expect(corpsEnvoye(json).pagination, nom).toEqual({ page, limit, total, hasMore: attendu });
    }
  });
});
describe("erreurs 400 a 503", () => {
  it("badRequest repond 400 BAD_REQUEST, `details` seulement si fournis", () => {
    const sans = fausseReponse();
    badRequest(sans.res, "Champ `url` manquant");
    expect(sans.status).toHaveBeenCalledWith(400);
    expect(sans.json).toHaveBeenCalledWith({ ok: false, error: "Champ `url` manquant", code: "BAD_REQUEST" });
    const avec = fausseReponse();
    badRequest(avec.res, "Validation echouee", { url: "format invalide" });
    expect(avec.json).toHaveBeenCalledWith({ ok: false, error: "Validation echouee", code: "BAD_REQUEST", details: { url: "format invalide" } });
  });
  it("unauthorized repond 401 avec un message par defaut", () => {
    const defaut = fausseReponse();
    unauthorized(defaut.res);
    expect(defaut.status).toHaveBeenCalledWith(401);
    expect(defaut.json).toHaveBeenCalledWith({ ok: false, error: "Unauthorized", code: "UNAUTHORIZED" });
    const explicite = fausseReponse();
    unauthorized(explicite.res, "Jeton expire");
    expect(explicite.json).toHaveBeenCalledWith({ ok: false, error: "Jeton expire", code: "UNAUTHORIZED" });
  });
  it("forbidden repond 403 et n'expose `requiredPlan` que s'il est fourni", () => {
    const sans = fausseReponse();
    forbidden(sans.res, "Acces refuse");
    expect(sans.status).toHaveBeenCalledWith(403);
    expect(sans.json).toHaveBeenCalledWith({ ok: false, error: "Acces refuse", code: "FORBIDDEN" });
    const avec = fausseReponse();
    forbidden(avec.res, "Acces refuse", "pro");
    expect(avec.json).toHaveBeenCalledWith({ ok: false, error: "Acces refuse", code: "FORBIDDEN", details: { requiredPlan: "pro" } });
  });
  it("notFound repond 404 « <ressource> not found »", () => {
    const nomme = fausseReponse();
    notFound(nomme.res, "Audit");
    expect(nomme.status).toHaveBeenCalledWith(404);
    expect(nomme.json).toHaveBeenCalledWith({ ok: false, error: "Audit not found", code: "NOT_FOUND" });
    const defaut = fausseReponse();
    notFound(defaut.res);
    expect(corpsEnvoye(defaut.json)).toMatchObject({ error: "Resource not found" });
  });
  it("conflict repond 409 CONFLICT", () => {
    const { res, status, json } = fausseReponse();
    conflict(res, "Ce domaine est deja suivi");
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({ ok: false, error: "Ce domaine est deja suivi", code: "CONFLICT" });
  });
  it("serverError repond 500 INTERNAL_ERROR, requestId seulement s'il est fourni", () => {
    const defaut = fausseReponse();
    serverError(defaut.res);
    expect(defaut.status).toHaveBeenCalledWith(500);
    expect(defaut.json).toHaveBeenCalledWith({ ok: false, error: "Internal server error", code: "INTERNAL_ERROR" });
    const trace = fausseReponse();
    serverError(trace.res, "Echec du traitement", "req-factice-1");
    expect(trace.json).toHaveBeenCalledWith({ ok: false, error: "Echec du traitement", code: "INTERNAL_ERROR", requestId: "req-factice-1" });
  });
  it("serviceUnavailable repond 503 en nommant le service", () => {
    const { res, status, json } = fausseReponse();
    serviceUnavailable(res, "Service de test");
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({ ok: false, error: "Service de test is temporarily unavailable", code: "SERVICE_UNAVAILABLE" });
  });
});
describe("tooManyRequests", () => {
  it("pose Retry-After a 60 secondes par defaut et reprend le delai fourni", () => {
    const defaut = fausseReponse();
    tooManyRequests(defaut.res);
    expect(defaut.setHeader).toHaveBeenCalledWith("Retry-After", String(60));
    expect(defaut.status).toHaveBeenCalledWith(429);
    expect(defaut.json).toHaveBeenCalledWith({ ok: false, error: "Rate limit exceeded", code: "RATE_LIMIT_EXCEEDED", details: { retryAfterSeconds: 60 } });
    const explicite = fausseReponse();
    tooManyRequests(explicite.res, 120);
    expect(explicite.setHeader).toHaveBeenCalledWith("Retry-After", String(120));
    expect(corpsEnvoye(explicite.json).details).toEqual({ retryAfterSeconds: 120 });
  });
});
describe("quotaExceeded / planRequired", () => {
  it("repond 429 QUOTA_EXCEEDED avec le libelle francais de la ressource", () => {
    const { res, status, json } = fausseReponse();
    quotaExceeded(res, "keywords", 10, "starter");
    expect(status).toHaveBeenCalledWith(429);
    const corps = corpsEnvoye(json);
    expect(corps).toMatchObject({ ok: false, error: "Quota exceeded for keywords", code: "QUOTA_EXCEEDED", details: { resource: "keywords", limit: 10, plan: "starter" }, upgradeUrl: "/pricing.html" });
    expect(String(corps.message)).toContain("mots-clés suivis");
    expect(String(corps.message)).toContain("starter");
    expect(String(corps.message)).toContain("10");
  });
  it("n'expose `used` que s'il est fourni, et l'affiche dans le message", () => {
    const sans = fausseReponse();
    quotaExceeded(sans.res, "missions", 5, "starter");
    expect(corpsEnvoye(sans.json).details).toEqual({ resource: "missions", limit: 5, plan: "starter" });
    const avec = fausseReponse();
    quotaExceeded(avec.res, "missions", 5, "starter", 3);
    expect(corpsEnvoye(avec.json).details).toEqual({ resource: "missions", limit: 5, plan: "starter", used: 3 });
    expect(String(corpsEnvoye(avec.json).message)).toContain("3/5");
  });
  it("garde le nom brut d'une ressource sans libelle connu", () => {
    const { res, json } = fausseReponse();
    quotaExceeded(res, "ressourceInconnue", 3, "pro");
    expect(String(corpsEnvoye(json).message)).toContain("ressourceInconnue");
    expect(corpsEnvoye(json)).toMatchObject({ code: "QUOTA_EXCEEDED", details: { resource: "ressourceInconnue" } });
  });
  it("planRequired repond 403 PLAN_REQUIRED en nommant la fonctionnalite et le plan", () => {
    const { res, status, json } = fausseReponse();
    planRequired(res, "Heatmaps", "pro");
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ ok: false, error: "Heatmaps requires pro plan", code: "PLAN_REQUIRED", details: { feature: "Heatmaps", requiredPlan: "pro" } });
  });
});
describe("parsePagination", () => {
  it("lit page et limit, en deduit l'offset, et ramene la page a 1 au minimum", () => {
    expect(parsePagination({})).toEqual({ page: 1, limit: 20, offset: 0 });
    expect(parsePagination({ page: "3", limit: "10" })).toEqual({ page: 3, limit: 10, offset: 20 });
    expect(parsePagination({ page: 2, limit: 15 })).toEqual({ page: 2, limit: 15, offset: 15 });
    expect(parsePagination({ page: "0" })).toMatchObject({ page: 1, offset: 0 });
    expect(parsePagination({ page: "-4" })).toMatchObject({ page: 1, offset: 0 });
  });
  it("borne la limite entre 1 et 100", () => {
    expect(parsePagination({ limit: "500" })).toMatchObject({ limit: 100 });
    expect(parsePagination({ limit: "101" })).toMatchObject({ limit: 100 });
    expect(parsePagination({ limit: "100" })).toMatchObject({ limit: 100 });
    expect(parsePagination({ limit: "-5" })).toMatchObject({ limit: 1 });
    expect(parsePagination({ limit: "1" })).toMatchObject({ limit: 1 });
  });
  it("revient aux valeurs par defaut sur une saisie non numerique", () => {
    expect(parsePagination({ page: "abc", limit: "beaucoup" })).toEqual({ page: 1, limit: 20, offset: 0 });
    expect(parsePagination({ page: null, limit: undefined }, 50)).toEqual({ page: 1, limit: 50, offset: 0 });
  });
});
