import { describe, expect, it } from "vitest";
import { FP_LID_RE, normalizeFpLid } from "./fp-lid.js";

/** Identifiants factices de 22 caracteres `[A-Za-z0-9_-]`, aucun format reel. */
const LID_FACTICE = "lid-factice-0000000001";
const LID_ALPHABET = "lid_factice_AZaz09-_xy";

describe("normalizeFpLid", () => {
  it.each([LID_FACTICE, LID_ALPHABET, "A".repeat(22), "-".repeat(22), "_".repeat(22)])(
    "renvoie %s a l'identique",
    value => {
      expect(value).toHaveLength(22);
      expect(normalizeFpLid(value)).toBe(value);
    },
  );

  it.each([
    ["21 caracteres", "lid-factice-000000000"],
    ["23 caracteres", "lid-factice-00000000012"],
    ["chaine vide", ""],
    ["une seule lettre", "a"],
  ])("renvoie null pour une longueur invalide : %s", (_cas, value) => {
    expect(normalizeFpLid(value)).toBeNull();
  });

  it.each([
    ["signe egal", "lid-factice-000000000="],
    ["plus", "lid-factice-000000000+"],
    ["barre oblique", "lid-factice-000000000/"],
    ["espace", "lid-factice-000000000 "],
    ["espace interne", "lid factice-0000000001"],
    ["accent", "lid-factice-000000000é"],
    ["point", "lid-factice-000000000."],
  ])("renvoie null pour un caractere hors alphabet : %s", (_cas, value) => {
    expect(normalizeFpLid(value)).toBeNull();
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["nombre", 1234567890123456],
    ["objet", { fpLid: LID_FACTICE }],
    ["tableau", [LID_FACTICE]],
    ["booleen", true],
  ])("renvoie null pour une valeur non chaine : %s", (_cas, value) => {
    expect(normalizeFpLid(value)).toBeNull();
  });
});

describe("FP_LID_RE", () => {
  it("accepte un identifiant de 22 caracteres de l'alphabet autorise", () => {
    expect(FP_LID_RE.test(LID_ALPHABET)).toBe(true);
  });

  it.each([
    ["prefixe", `x${LID_FACTICE}`],
    ["suffixe", `${LID_FACTICE}x`],
    ["entoure", `avant-${LID_FACTICE}-apres`],
    ["saut de ligne avant", `\n${LID_FACTICE}`],
    ["saut de ligne apres", `${LID_FACTICE}\n`],
  ])("est ancree : refuse un identifiant valide avec %s", (_cas, value) => {
    expect(FP_LID_RE.test(value)).toBe(false);
    expect(normalizeFpLid(value)).toBeNull();
  });
});
