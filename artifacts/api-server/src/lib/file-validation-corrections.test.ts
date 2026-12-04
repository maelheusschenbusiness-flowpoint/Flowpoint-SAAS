/**
 * file-validation-corrections.test.ts
 *
 * Quatre defauts du nettoyage des noms televerses et du controle MIME, tels
 * qu'ils se voyaient depuis le pipeline des pieces jointes IA
 * (services/ai-attachments.ts) :
 *
 *  1. un nom venu d'un client Windows gardait son dossier colle au nom, parce
 *     que `path.basename` ne coupe pas sur « \ » sous Linux ;
 *  2. la troncature a 200 caracteres coupait l'extension, qui sert justement
 *     ensuite au controle MIME/extension ;
 *  3. « . » et « .. » ressortaient en « . », au lieu du repli « file » ;
 *  4. un type MIME en majuscules etait refuse, alors qu'un type MIME est
 *     insensible a la casse (RFC 2045, section 5.1).
 */
import { describe, it, expect } from "vitest";
import {
  sanitizeFilename,
  extractExtension,
  buildExtToMimes,
  validateMimeExtConsistency,
} from "./file-validation.js";

/** Un sous-ensemble fictif de l'allowlist IA, suffisant pour ces tests. */
const ALLOWED_MIME: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg":      "jpg",
  "text/csv":        "csv",
  "application/csv": "csv",
};

const EXT_TO_MIMES = buildExtToMimes(ALLOWED_MIME);

describe("sanitizeFilename — chemins Windows", () => {
  it("ne garde que le dernier segment sur « \\ »", () => {
    expect(sanitizeFilename("dossier\\rapport.txt")).toBe("rapport.txt");
  });

  it("ecarte la remontee de repertoire ecrite a la Windows", () => {
    expect(sanitizeFilename("..\\..\\rapport.txt")).toBe("rapport.txt");
  });

  it("ecarte la lettre de lecteur et les dossiers intermediaires", () => {
    expect(sanitizeFilename("C:\\Users\\x\\a.pdf")).toBe("a.pdf");
  });

  it("coupe toujours sur « / »", () => {
    expect(sanitizeFilename("dossier/rapport.txt")).toBe("rapport.txt");
    expect(sanitizeFilename("../../rapport.txt")).toBe("rapport.txt");
  });
});

describe("sanitizeFilename — troncature", () => {
  it("garde l'extension quand le radical depasse la limite", () => {
    const nom = `${"a".repeat(246)}.pdf`;
    expect(sanitizeFilename(nom)).toBe(`${"a".repeat(196)}.pdf`);
  });

  it("garde l'extension quand le depassement est d'un seul caractere", () => {
    const nom = `${"c".repeat(197)}.pdf`;
    expect(sanitizeFilename(nom)).toBe(`${"c".repeat(196)}.pdf`);
  });

  it("rend un nom d'au plus 200 caracteres", () => {
    const nom = sanitizeFilename(`${"a".repeat(246)}.pdf`);
    expect(nom.length).toBe(200);
  });

  it("laisse intact un nom deja a la limite", () => {
    const nom = `${"b".repeat(196)}.pdf`;
    expect(sanitizeFilename(nom)).toBe(nom);
  });

  it("laisse l'extension exploitable par le controle MIME apres troncature", () => {
    const nom = sanitizeFilename(`${"a".repeat(246)}.pdf`);
    expect(extractExtension(nom)).toBe("pdf");
  });
});

describe("sanitizeFilename — noms sans contenu utilisable", () => {
  it("replie « . » sur « file »", () => {
    expect(sanitizeFilename(".")).toBe("file");
  });

  it("replie « .. » sur « file »", () => {
    expect(sanitizeFilename("..")).toBe("file");
  });

  it("replie une entree vide sur « file »", () => {
    expect(sanitizeFilename("")).toBe("file");
  });

  it("laisse un nom simple inchange", () => {
    expect(sanitizeFilename("rapport.pdf")).toBe("rapport.pdf");
    expect(sanitizeFilename("mon rapport-2.csv")).toBe("mon rapport-2.csv");
  });
});

describe("validateMimeExtConsistency — casse du type MIME", () => {
  it("accepte un type en majuscules et rend la forme en minuscules", () => {
    expect(
      validateMimeExtConsistency("IMAGE/JPEG", "photo.jpg", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBe("image/jpeg");
  });

  it("accepte une casse mixte", () => {
    expect(
      validateMimeExtConsistency("Application/PDF", "note.pdf", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBe("application/pdf");
  });

  it("laisse un type deja en minuscules inchange", () => {
    expect(
      validateMimeExtConsistency("image/jpeg", "photo.jpg", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBe("image/jpeg");
  });

  it("refuse encore un type hors allowlist, quelle que soit la casse", () => {
    expect(
      validateMimeExtConsistency("APPLICATION/ZIP", "archive.zip", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBeNull();
    expect(
      validateMimeExtConsistency("IMAGE/GIF", "anim.gif", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBeNull();
  });

  it("refuse encore un type qui ne correspond pas a l'extension", () => {
    expect(
      validateMimeExtConsistency("IMAGE/JPEG", "note.pdf", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBeNull();
  });

  it("deduit toujours le type depuis l'extension quand aucun type n'est fourni", () => {
    expect(
      validateMimeExtConsistency(undefined, "photo.jpg", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBe("image/jpeg");
    expect(
      validateMimeExtConsistency(undefined, "archive.zip", ALLOWED_MIME, EXT_TO_MIMES),
    ).toBeNull();
  });
});
