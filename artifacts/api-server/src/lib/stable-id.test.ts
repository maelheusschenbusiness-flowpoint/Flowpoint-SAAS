import { describe, expect, it } from "vitest";
import { stableId } from "./stable-id.js";

const HEX_40 = /^[0-9a-f]{40}$/;

describe("stableId", () => {
  it("produit `<prefixe>_` suivi de 40 caracteres hexadecimaux minuscules", () => {
    const id = stableId("gp", "org-factice", "mot-cle-factice");
    expect(id.startsWith("gp_")).toBe(true);
    expect(id.slice("gp_".length)).toMatch(HEX_40);
  });

  it("est deterministe : memes entrees, meme identifiant", () => {
    const a = stableId("alerte", "org-factice", 7, "boulangerie-factice");
    const b = stableId("alerte", "org-factice", 7, "boulangerie-factice");
    expect(a).toBe(b);
  });

  it("garde une longueur fixe quelle que soit la longueur des parties", () => {
    const court = stableId("gp", "a");
    const long = stableId("gp", "valeur-factice-".repeat(500));
    expect(court).toHaveLength("gp_".length + 40);
    expect(long).toHaveLength(court.length);
    expect(long.slice("gp_".length)).toMatch(HEX_40);
  });

  it("donne des identifiants differents pour des parties differentes", () => {
    const a = stableId("gp", "org-factice", "mot-cle-factice");
    const b = stableId("gp", "org-factice", "autre-mot-cle-factice");
    expect(a).not.toBe(b);
  });

  it("distingue les decoupages ambigus des parties a la serialisation", () => {
    expect(stableId("gp", "a|b", "c")).not.toBe(stableId("gp", "a", "b|c"));
  });

  it("distingue une partie nombre de la meme valeur en chaine", () => {
    expect(stableId("gp", 42)).not.toBe(stableId("gp", "42"));
  });

  it("ne tronque pas les longues valeurs : deux valeurs ne differant qu'a la fin restent distinctes", () => {
    const base = "chemin-factice/".repeat(40);
    const a = stableId("gp", "org-factice", `${base}premiere-fin-factice`);
    const b = stableId("gp", "org-factice", `${base}deuxieme-fin-factice`);
    expect(a).not.toBe(b);
  });
});
