import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Request } from "express";
import {
  normalizeLanguageCode,
  resolveLanguageFromSources,
  resolveOrgLanguage,
  resolveRequestLanguage,
  type LanguageLoaders,
} from "./request-language.js";

const loaders = (user: unknown, org: unknown): LanguageLoaders => ({
  loadUserLanguage: async () => user,
  loadOrgLanguage: async () => org,
});
const fakeReq = (extra: Record<string, unknown> = {}) =>
  ({ orgId: "11111111-1111-1111-1111-111111111111", headers: { "accept-language": "de-DE,de;q=0.9" }, ...extra }) as unknown as Request;

describe("resolveLanguageFromSources", () => {
  it("explicit > user > org > en", () => {
    expect(resolveLanguageFromSources({ explicit: "es", userLanguage: "de", orgLanguage: "it" })).toBe("es");
    expect(resolveLanguageFromSources({ userLanguage: "de", orgLanguage: "it" })).toBe("de");
    expect(resolveLanguageFromSources({ orgLanguage: "it" })).toBe("it");
    expect(resolveLanguageFromSources({})).toBe("fr"); // compte existant sans langue stockée : historique
  });
  it("keeps the stored French of existing accounts and an explicit user choice", () => {
    expect(resolveLanguageFromSources({ orgLanguage: "fr" })).toBe("fr");
    expect(resolveLanguageFromSources({ orgLanguage: "fr-FR" })).toBe("fr");
    expect(resolveLanguageFromSources({ userLanguage: "en", orgLanguage: "fr" })).toBe("en");
    expect(resolveLanguageFromSources({ userLanguage: "fr", orgLanguage: "fr" })).toBe("fr");
  });
  it("normalizes and rejects invalid values", () => {
    expect(normalizeLanguageCode("pt-BR")).toBe("pt");
    expect(normalizeLanguageCode("de,en;q=0.5")).toBeNull();
    expect(resolveLanguageFromSources({ explicit: "<script>", userLanguage: "nl" })).toBe("nl");
  });
});

describe("resolveRequestLanguage", () => {
  it("never uses Accept-Language, country or email", async () => {
    const req = fakeReq({ country: "DE", email: "x@example.de", userEmail: "x@example.de" });
    // Compte existant sans langue stockée : français historique (jamais déduit du pays ni de l'e-mail).
    expect(await resolveRequestLanguage(req, { loaders: loaders(null, null) })).toBe("fr");
  });
  it("explicit value wins without DB access", async () => {
    const throwing: LanguageLoaders = { loadUserLanguage: async () => { throw new Error("no"); }, loadOrgLanguage: async () => { throw new Error("no"); } };
    expect(await resolveRequestLanguage(fakeReq(), { explicit: "it", loaders: throwing })).toBe("it");
  });
  it("uses user then org preferences", async () => {
    expect(await resolveRequestLanguage(fakeReq(), { loaders: loaders("es", "de") })).toBe("es");
    expect(await resolveRequestLanguage(fakeReq(), { loaders: loaders(null, "de") })).toBe("de");
  });
  it("is fail-safe on DB error → historical fr for an existing account, en without account (never throws)", async () => {
    const throwing: LanguageLoaders = { loadUserLanguage: () => { throw new Error("db down"); }, loadOrgLanguage: async () => { throw new Error("db down"); } };
    // Lecture impossible pour un compte existant : comportement historique (français), sans exception.
    expect(await resolveRequestLanguage(fakeReq(), { loaders: throwing })).toBe("fr");
    expect(await resolveOrgLanguage("x", throwing)).toBe("fr");
    expect(await resolveOrgLanguage(null, throwing)).toBe("en");
  });
  it("caches per request", async () => {
    let calls = 0;
    const l: LanguageLoaders = { loadUserLanguage: async () => { calls++; return "nl"; }, loadOrgLanguage: async () => null };
    const req = fakeReq();
    await resolveRequestLanguage(req, { loaders: l });
    await resolveRequestLanguage(req, { loaders: l });
    expect(calls).toBe(1);
  });
  it("anonymous / default org → en", async () => {
    expect(await resolveRequestLanguage(fakeReq({ orgId: undefined }), { loaders: loaders("de", "de") })).toBe("en");
  });
});

