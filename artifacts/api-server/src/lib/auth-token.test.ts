/**
 * auth-token.test.ts
 *
 * Deux gardes d'authentification sans filet jusqu'ici.
 *
 * `keysEqual` compare un secret fourni au secret attendu : elle doit repondre
 * oui aux seules chaines identiques, et non — sans exception — des qu'une des
 * deux valeurs n'est pas une chaine (parametre absent, JSON mal forme, objet
 * remonte du corps de requete). Un `false` par defaut est la seule reponse sure.
 *
 * `isSseQueryTokenRequest` decide quand un jeton pose en query string est
 * tolere : uniquement le cas EventSource, c'est-a-dire un GET qui annonce
 * `Accept: text/event-stream`. Toute autre combinaison doit etre refusee.
 *
 * Les requetes fictives sont construites par assemblage d'objets (`query`,
 * `headers`), jamais par une chaine de requete.
 */
import { describe, it, expect } from "vitest";
import type { Request } from "express";
import { keysEqual, isSseQueryTokenRequest } from "./auth-token.js";

/** La part de la requete que lit `isSseQueryTokenRequest`. */
type RequeteJeton = Pick<Request, "method" | "query" | "headers">;

/** Requete fictive : GET + query vide + aucun en-tete, sauf indication. */
const requete = (parties: Partial<RequeteJeton> = {}): RequeteJeton => ({
  method: "GET",
  query: {},
  headers: {},
  ...parties,
});

const JETON_TEST = "jeton-de-test";
const PARAM_JETON = "token";
const SSE = "text/event-stream";

describe("keysEqual", () => {
  it("accepte deux chaines identiques", () => {
    expect(keysEqual(JETON_TEST, JETON_TEST)).toBe(true);
    expect(keysEqual("cle-factice", "cle-factice")).toBe(true);
  });

  it("refuse deux chaines differentes", () => {
    expect(keysEqual(JETON_TEST, "cle-factice")).toBe(false);
    expect(keysEqual("jeton-de-test", "JETON-DE-TEST")).toBe(false);
  });

  it("refuse des chaines de longueurs differentes", () => {
    expect(keysEqual("cle-factice", "cle-factice-plus-longue")).toBe(false);
    expect(keysEqual("cle-factice-plus-longue", "cle-factice")).toBe(false);
    expect(keysEqual("cle-factice", "")).toBe(false);
  });

  it("refuse deux chaines qui ne different que par le dernier caractere", () => {
    expect(keysEqual("cle-factice-a", "cle-factice-b")).toBe(false);
    expect(keysEqual("jeton-de-test1", "jeton-de-test2")).toBe(false);
  });

  it("refuse des que le secret fourni n'est pas une chaine", () => {
    expect(keysEqual(undefined, JETON_TEST)).toBe(false);
    expect(keysEqual(null, JETON_TEST)).toBe(false);
    expect(keysEqual(42, JETON_TEST)).toBe(false);
    expect(keysEqual({ valeur: JETON_TEST }, JETON_TEST)).toBe(false);
  });

  it("refuse des que le secret attendu n'est pas une chaine", () => {
    expect(keysEqual(JETON_TEST, undefined)).toBe(false);
    expect(keysEqual(JETON_TEST, null)).toBe(false);
    expect(keysEqual(JETON_TEST, 42)).toBe(false);
    expect(keysEqual(JETON_TEST, { valeur: JETON_TEST })).toBe(false);
  });

  it("refuse quand aucune des deux valeurs n'est une chaine", () => {
    expect(keysEqual(undefined, undefined)).toBe(false);
    expect(keysEqual(null, null)).toBe(false);
  });
});

describe("isSseQueryTokenRequest", () => {
  it("accepte un GET avec jeton en query et Accept text/event-stream", () => {
    expect(isSseQueryTokenRequest(requete({
      query: { [PARAM_JETON]: JETON_TEST },
      headers: { accept: SSE },
    }))).toBe(true);
  });

  it("accepte un Accept qui liste text/event-stream parmi d'autres types", () => {
    expect(isSseQueryTokenRequest(requete({
      query: { [PARAM_JETON]: JETON_TEST },
      headers: { accept: `${SSE}, application/json` },
    }))).toBe(true);
  });

  it("refuse une methode autre que GET", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      expect(isSseQueryTokenRequest(requete({
        method,
        query: { [PARAM_JETON]: JETON_TEST },
        headers: { accept: SSE },
      }))).toBe(false);
    }
  });

  it("refuse un jeton absent de la query", () => {
    expect(isSseQueryTokenRequest(requete({
      query: {},
      headers: { accept: SSE },
    }))).toBe(false);
    expect(isSseQueryTokenRequest(requete({
      query: { autre: JETON_TEST },
      headers: { accept: SSE },
    }))).toBe(false);
  });

  it("refuse un jeton qui n'est pas une chaine", () => {
    expect(isSseQueryTokenRequest(requete({
      query: { [PARAM_JETON]: [JETON_TEST, "cle-factice"] },
      headers: { accept: SSE },
    }))).toBe(false);
    expect(isSseQueryTokenRequest(requete({
      query: { [PARAM_JETON]: { valeur: JETON_TEST } },
      headers: { accept: SSE },
    }))).toBe(false);
    expect(isSseQueryTokenRequest(requete({
      query: { [PARAM_JETON]: undefined },
      headers: { accept: SSE },
    }))).toBe(false);
  });

  it("refuse une requete sans en-tete Accept", () => {
    expect(isSseQueryTokenRequest(requete({
      query: { [PARAM_JETON]: JETON_TEST },
      headers: {},
    }))).toBe(false);
    expect(isSseQueryTokenRequest(requete({
      query: { [PARAM_JETON]: JETON_TEST },
      headers: { accept: undefined },
    }))).toBe(false);
  });

  it("refuse un en-tete Accept qui ne demande pas de flux SSE", () => {
    for (const accept of ["application/json", "*/*", "text/html", "text/plain"]) {
      expect(isSseQueryTokenRequest(requete({
        query: { [PARAM_JETON]: JETON_TEST },
        headers: { accept },
      }))).toBe(false);
    }
  });
});
