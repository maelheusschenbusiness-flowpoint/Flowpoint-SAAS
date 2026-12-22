import { describe, expect, it } from "vitest";
import { isValidOrgId, isUUIDFormat } from "./validate-org-id.js";

describe("isValidOrgId", () => {
  it.each([
    "user@example.test",
    "org-factice",
    "d'autres caracteres !",
    " bordure ",
  ])("accepte la chaine non vide %j", (orgId) => {
    expect(isValidOrgId(orgId)).toBe(true);
  });

  it("refuse la chaine vide", () => {
    expect(isValidOrgId("")).toBe(false);
  });

  it.each(["   ", "\t", "\n"])("refuse la chaine d'espaces %j", (orgId) => {
    expect(isValidOrgId(orgId)).toBe(false);
  });

  it("refuse la sentinelle reservee 'default'", () => {
    expect(isValidOrgId("default")).toBe(false);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["un nombre", 42],
    ["un booleen", true],
    ["un objet", { orgId: "org-factice" }],
    ["un tableau", ["org-factice"]],
  ])("refuse %s (valeur non chaine)", (_label, value) => {
    expect(isValidOrgId(value)).toBe(false);
  });
});

describe("isUUIDFormat", () => {
  it.each([
    "123e4567-e89b-12d3-a456-426614174000",
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ])("accepte l'UUID 8-4-4-4-12 %s", (value) => {
    expect(isUUIDFormat(value)).toBe(true);
  });

  it("ignore la casse", () => {
    const minuscules = "123e4567-e89b-12d3-a456-426614174abc";
    expect(isUUIDFormat(minuscules)).toBe(true);
    expect(isUUIDFormat(minuscules.toUpperCase())).toBe(true);
  });

  it("refuse une chaine trop courte", () => {
    expect(isUUIDFormat("123e4567-e89b-12d3-a456-42661417400")).toBe(false);
    expect(isUUIDFormat("123e4567-e89b-12d3-a456")).toBe(false);
  });

  it("refuse une chaine trop longue", () => {
    expect(isUUIDFormat("123e4567-e89b-12d3-a456-4266141740000")).toBe(false);
    expect(isUUIDFormat("123e4567-e89b-12d3-a456-426614174000-extra")).toBe(false);
  });

  it("refuse un UUID sans tirets", () => {
    expect(isUUIDFormat("123e4567e89b12d3a456426614174000")).toBe(false);
  });

  it.each([
    "123e4567-e89b-12d3-a456-42661417400g",
    "123e4567-e89b-12d3-a456-42661417400z",
    "123e4567-e89b-12d3-a45 -426614174000",
  ])("refuse un caractere hors hexadecimal dans %s", (value) => {
    expect(isUUIDFormat(value)).toBe(false);
  });

  it("refuse la chaine vide", () => {
    expect(isUUIDFormat("")).toBe(false);
  });
});
