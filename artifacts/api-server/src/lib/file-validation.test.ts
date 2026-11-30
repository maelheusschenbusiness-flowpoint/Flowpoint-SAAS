/**
 * Defauts fonctionnels constates (non couverts par une assertion)
 *
 * Cas demandes par la revue humaine de la PR #565 sur ./file-validation.ts.
 * Le comportement actuel y est incorrect : aucune assertion de ce fichier ne le
 * fige comme attendu. Pour ces entrees, seules les proprietes de surete qui
 * resteront vraies apres correction sont asserties. Corrections a faire dans une
 * PR separee.
 *
 * 1. Chemins Windows : le dossier reste colle au nom de fichier
 *    (path.basename() est resolu en POSIX sous Linux : "\" n'y est pas un
 *    separateur, il est seulement supprime ensuite).
 *    "dossier\rapport.txt" actuel "dossierrapport.txt" attendu "rapport.txt"
 *    "..\..\rapport.txt"   actuel ".rapport.txt"       attendu "rapport.txt"
 *    "C:\Users\x\a.pdf"    actuel "C_Usersxa.pdf"      attendu "a.pdf"
 *    Correction : isoler le dernier segment sur les deux separateurs avant le
 *    filtrage (raw.split(/[/\\]+/).pop() ou path.win32.basename).
 *
 * 2. Troncature a 200 caracteres : l'extension est perdue ou tronquee
 *    "a".repeat(246)+".pdf" actuel "a".repeat(200)       attendu "a".repeat(196)+".pdf"
 *    "c".repeat(197)+".pdf" actuel "c".repeat(197)+".pd" attendu "c".repeat(196)+".pdf"
 *    Correction : tronquer le radical puis reconcatener l'extension, total <= 200.
 *
 * 3. "." et ".." ne retombent pas sur le repli "file"
 *    ".." actuel "." attendu "file"  |  "." actuel "." attendu "file"
 *    Un nom reduit a "." ne designe pas un fichier ecrivable.
 *    Correction : traiter "." et ".." comme vides apres reduction des points.
 *
 * 4. Types MIME en majuscules refuses, alors que les types MIME sont insensibles
 *    a la casse (RFC 2045 section 5.1) : la recherche garde la casse fournie.
 *    ("IMAGE/JPEG", "photo.jpg")        actuel null attendu "image/jpeg"
 *    ("Application/PDF", "rapport.pdf") actuel null attendu "application/pdf"
 *    Correction : normaliser suppliedMime en minuscules avant les recherches dans
 *    allowedMime et allowedMimesForExt.
 */

import { describe, expect, it } from "vitest";
import {
  buildExtToMimes,
  extractExtension,
  sanitizeFilename,
  validateMimeExtConsistency,
} from "./file-validation.js";

const ALLOWED_MIME_FIXTURE: Record<string, string> = {
  "image/jpeg":       "jpg",
  "image/pjpeg":      "jpg",
  "image/png":        "png",
  "application/x-pdf": "pdf",
};

const EXT_TO_MIMES_FIXTURE = buildExtToMimes(ALLOWED_MIME_FIXTURE);

// Allowlist fictive portant les types MIME canoniques, pour les cas de casse.
const ALLOWED_MIME_CASE_FIXTURE: Record<string, string> = {
  "image/jpeg":      "jpg",
  "application/pdf": "pdf",
};

const EXT_TO_MIMES_CASE_FIXTURE = buildExtToMimes(ALLOWED_MIME_CASE_FIXTURE);

// Proprietes vraies aujourd'hui et toujours vraies apres correction des defauts.
function expectSafeName(result: string): void {
  expect(result.length).toBeGreaterThan(0);
  expect(result.length).toBeLessThanOrEqual(200);
  expect(result).toMatch(/^[a-zA-Z0-9 ._-]+$/);
  expect(result).not.toContain("/");
  expect(result).not.toContain("\\");
  expect(result).not.toContain("..");
}

describe("sanitizeFilename", () => {
  it("retire les segments de chemin ../ et ne garde que le nom de base", () => {
    expect(sanitizeFilename("../../dossier/rapport.txt")).toBe("rapport.txt");
    expect(sanitizeFilename("/tmp/sous/dossier/rapport.txt")).toBe("rapport.txt");
  });

  it("remplace les caracteres interdits par _", () => {
    expect(sanitizeFilename("fich*ier?no:1.txt")).toBe("fich_ier_no_1.txt");
    expect(sanitizeFilename("rapport (final) #2.txt")).toBe("rapport _final_ _2.txt");
  });

  it("conserve lettres, chiffres, espace, point, underscore et tiret", () => {
    expect(sanitizeFilename("Mon rapport-2 _v1.txt")).toBe("Mon rapport-2 _v1.txt");
  });

  it("reduit toute suite de points en un seul point", () => {
    expect(sanitizeFilename("rapport...txt")).toBe("rapport.txt");
    expect(sanitizeFilename("rapport..final....txt")).toBe("rapport.final.txt");
  });

  it("se replie sur \"file\" pour une entree vide", () => {
    expect(sanitizeFilename("")).toBe("file");
    expect(sanitizeFilename("/")).toBe("file");
  });
});

describe("sanitizeFilename : chemins Windows", () => {
  it("ne laisse ni antislash ni traversee pour un chemin Windows relatif", () => {
    const result = sanitizeFilename("dossier\\rapport.txt"); // Defaut 1
    expectSafeName(result);
    expect(extractExtension(result)).toBe("txt");
  });

  it("ne laisse ni antislash ni traversee pour un chemin Windows remontant", () => {
    const result = sanitizeFilename("..\\..\\rapport.txt"); // Defaut 1
    expectSafeName(result);
    expect(extractExtension(result)).toBe("txt");
  });

  it("ne laisse ni antislash, ni deux-points, ni traversee pour un chemin Windows absolu", () => {
    const result = sanitizeFilename("C:\\Users\\x\\a.pdf"); // Defaut 1
    expectSafeName(result);
    expect(result).not.toContain(":");
    expect(extractExtension(result)).toBe("pdf");
  });
});

describe("sanitizeFilename : troncature a 200 caracteres", () => {
  it("borne a 200 caracteres un nom de 250 caracteres finissant par \".pdf\"", () => {
    const raw = `${"a".repeat(246)}.pdf`; // Defaut 2 : on n'affirme que la borne
    expect(raw).toHaveLength(250);
    const result = sanitizeFilename(raw);
    expect(result).toHaveLength(200);
    expectSafeName(result);
  });

  it("laisse intact un nom de 200 caracteres", () => {
    const raw = `${"b".repeat(196)}.pdf`;
    expect(raw).toHaveLength(200);
    const result = sanitizeFilename(raw);
    expect(result).toBe(raw);
    expect(extractExtension(result)).toBe("pdf");
  });

  it("borne a 200 caracteres un nom de 201 caracteres", () => {
    const raw = `${"c".repeat(197)}.pdf`; // Defaut 2 : on n'affirme que la borne
    expect(raw).toHaveLength(201);
    const result = sanitizeFilename(raw);
    expect(result).toHaveLength(200);
    expectSafeName(result);
  });
});

describe("sanitizeFilename : fichiers commencant par un point", () => {
  it("conserve \".env\" et \".htaccess\" tels quels", () => {
    expect(sanitizeFilename(".env")).toBe(".env");
    expect(sanitizeFilename(".htaccess")).toBe(".htaccess");
    expectSafeName(sanitizeFilename(".env"));
    expectSafeName(sanitizeFilename(".htaccess"));
  });

  it("ne resout aucun type MIME autorise pour \".env\"", () => {
    expect(
      validateMimeExtConsistency(undefined, ".env", ALLOWED_MIME_FIXTURE, EXT_TO_MIMES_FIXTURE),
    ).toBeNull();
  });
});

describe("sanitizeFilename : chemins avec \"..\"", () => {
  it("ne rend pas un nom traversant pour \"..\" ni pour \".\"", () => {
    // Defaut 3 : le repli "file" n'est pas applique. On n'affirme que la surete.
    for (const raw of ["..", "."]) {
      const result = sanitizeFilename(raw);
      expectSafeName(result);
      expect(result).not.toBe("..");
    }
  });

  it("ne garde que le dernier segment de \"a/../b.txt\"", () => {
    const result = sanitizeFilename("a/../b.txt");
    expect(result).toBe("b.txt");
    expectSafeName(result);
  });

  it("reduit la suite de points de \"....txt\" a un seul point", () => {
    const result = sanitizeFilename("....txt");
    expect(result).toBe(".txt");
    expectSafeName(result);
  });
});

describe("sanitizeFilename : unicode", () => {
  it("remplace une lettre accentuee par un underscore", () => {
    const result = sanitizeFilename("caf\u00e9.txt");
    expect(result).toBe("caf_.txt");
    expectSafeName(result);
  });

  it("remplace un emoji par des underscores", () => {
    // Un emoji hors BMP occupe deux unites UTF-16, donc deux underscores.
    const result = sanitizeFilename("rapport\u{1F600}.pdf");
    expect(result).toBe("rapport__.pdf");
    expectSafeName(result);
    expect(extractExtension(result)).toBe("pdf");
  });

  it("remplace des caracteres CJK par des underscores", () => {
    const result = sanitizeFilename("\u6587\u4ef6.txt");
    expect(result).toBe("__.txt");
    expectSafeName(result);
  });
});

describe("extractExtension", () => {
  it("rend l'extension en minuscules", () => {
    expect(extractExtension("Rapport.TXT")).toBe("txt");
    expect(extractExtension("photo.JpG")).toBe("jpg");
  });

  it("prend le dernier segment pour un nom a plusieurs points", () => {
    expect(extractExtension("archive.tar.GZ")).toBe("gz");
  });

  it("sans point, rend le nom entier en minuscules", () => {
    expect(extractExtension("RAPPORT")).toBe("rapport");
  });

  it("rend une chaine vide pour une entree vide ou un point final", () => {
    expect(extractExtension("")).toBe("");
    expect(extractExtension("rapport.")).toBe("");
  });
});

describe("buildExtToMimes", () => {
  it("regroupe plusieurs MIME sous la meme extension", () => {
    expect(buildExtToMimes(ALLOWED_MIME_FIXTURE)).toEqual({
      jpg: ["image/jpeg", "image/pjpeg"],
      png: ["image/png"],
      pdf: ["application/x-pdf"],
    });
  });

  it("rend un objet vide pour une table vide", () => {
    expect(buildExtToMimes({})).toEqual({});
  });
});

describe("validateMimeExtConsistency", () => {
  it("rend null si l'extension n'est pas autorisee", () => {
    expect(
      validateMimeExtConsistency("image/jpeg", "rapport.exe", ALLOWED_MIME_FIXTURE, EXT_TO_MIMES_FIXTURE),
    ).toBeNull();
  });

  it("rend null si le MIME fourni n'est pas autorise", () => {
    expect(
      validateMimeExtConsistency("image/gif", "photo.jpg", ALLOWED_MIME_FIXTURE, EXT_TO_MIMES_FIXTURE),
    ).toBeNull();
  });

  it("rend null si le MIME fourni ne correspond pas a l'extension", () => {
    expect(
      validateMimeExtConsistency("image/png", "photo.jpg", ALLOWED_MIME_FIXTURE, EXT_TO_MIMES_FIXTURE),
    ).toBeNull();
  });

  it("rend le MIME fourni quand il est coherent avec l'extension", () => {
    expect(
      validateMimeExtConsistency("image/pjpeg", "Photo.JPG", ALLOWED_MIME_FIXTURE, EXT_TO_MIMES_FIXTURE),
    ).toBe("image/pjpeg");
  });

  it("rend le premier MIME de l'extension quand aucun MIME n'est fourni", () => {
    expect(
      validateMimeExtConsistency(undefined, "photo.jpg", ALLOWED_MIME_FIXTURE, EXT_TO_MIMES_FIXTURE),
    ).toBe("image/jpeg");
    expect(
      validateMimeExtConsistency("", "rapport.pdf", ALLOWED_MIME_FIXTURE, EXT_TO_MIMES_FIXTURE),
    ).toBe("application/x-pdf");
  });
});

describe("validateMimeExtConsistency : casse du type MIME", () => {
  // Defaut 4 : "IMAGE/JPEG" et "Application/PDF" sont refuses (null). Aucune
  // assertion ne fige ce refus ; seule la forme minuscule, qui restera valide
  // apres correction, est assertie.
  it("accepte un type MIME en minuscules coherent avec l'extension", () => {
    expect(
      validateMimeExtConsistency("image/jpeg", "photo.jpg", ALLOWED_MIME_CASE_FIXTURE, EXT_TO_MIMES_CASE_FIXTURE),
    ).toBe("image/jpeg");
    expect(
      validateMimeExtConsistency("application/pdf", "rapport.pdf", ALLOWED_MIME_CASE_FIXTURE, EXT_TO_MIMES_CASE_FIXTURE),
    ).toBe("application/pdf");
  });

  it("normalise la casse de l'extension du nom de fichier", () => {
    expect(extractExtension("PHOTO.JPG")).toBe("jpg");
    expect(
      validateMimeExtConsistency("image/jpeg", "PHOTO.JPG", ALLOWED_MIME_CASE_FIXTURE, EXT_TO_MIMES_CASE_FIXTURE),
    ).toBe("image/jpeg");
  });
});
