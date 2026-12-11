/**
 * file-validation.test.ts
 *
 * Un nom de fichier televerse est une saisie du client : il peut contenir un
 * chemin (« ../../etc/passwd »), des caracteres que le systeme de fichiers
 * interprete, ou 4 Ko de texte. Et le type MIME annonce par le client n'est
 * qu'une declaration : rien n'empeche d'envoyer un « .exe » sous l'etiquette
 * « image/png ».
 *
 * Ces tests fixent donc deux choses : ce qu'il reste d'un nom apres
 * assainissement (un nom de base, sans separateur, borne en longueur, jamais
 * vide), et ce qui sort de la confrontation entre l'extension du nom et le
 * type annonce (un type sur, ou rien).
 */
import { describe, expect, it } from "vitest";
import {
  buildExtToMimes,
  extractExtension,
  sanitizeFilename,
  validateMimeExtConsistency,
} from "./file-validation.js";

/** Un catalogue fictif, avec deux types pour « jpg » afin de voir le regroupement. */
const TYPES_AUTORISES: Record<string, string> = {
  "image/jpeg":      "jpg",
  "image/pjpeg":     "jpg",
  "image/png":       "png",
  "application/pdf": "pdf",
};

const EXT_VERS_TYPES = buildExtToMimes(TYPES_AUTORISES);

/** « e » accentue, ecrit par son code pour garder ce fichier en pur ASCII. */
const E_ACCENT = String.fromCharCode(0xe9);
/** Octet nul, qu'un client malveillant peut glisser dans un nom. */
const NUL = String.fromCharCode(0);

describe("sanitizeFilename — ne garde que le nom de base", () => {
  it("retire le chemin d'une traversee de repertoire", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("../../../tmp/notes.txt")).toBe("notes.txt");
  });

  it("retire un chemin absolu", () => {
    expect(sanitizeFilename("/var/data/uploads/facture 2026.pdf")).toBe("facture 2026.pdf");
  });

  it("ne laisse aucun separateur dans le resultat", () => {
    for (const brut of [
      "../../etc/passwd",
      "C:\\Users\\test\\rapport final.pdf",
      "dossier\\sous-dossier\\photo.jpg",
      "mixte/chemin\\nom.csv",
    ]) {
      expect(sanitizeFilename(brut)).not.toMatch(/[/\\]/);
    }
  });

  it("conserve le nom de base d'un chemin a antislashs", () => {
    expect(sanitizeFilename("dossier\\sous-dossier\\photo.jpg")).toContain("photo.jpg");
  });

  it("laisse intact un nom deja sain", () => {
    expect(sanitizeFilename("rapport final 2026.pdf")).toBe("rapport final 2026.pdf");
    expect(sanitizeFilename("export_v1-2.csv")).toBe("export_v1-2.csv");
  });
});

describe("sanitizeFilename — caracteres et longueur", () => {
  it("remplace par « _ » tout caractere hors [a-zA-Z0-9 ._-]", () => {
    expect(sanitizeFilename("ra;pport&(1).csv")).toBe("ra_pport__1_.csv");
    expect(sanitizeFilename("photo*?.jpg")).toBe("photo__.jpg");
    expect(sanitizeFilename("notes@100%.txt")).toBe("notes_100_.txt");
  });

  it("remplace un octet nul et un caractere accentue", () => {
    expect(sanitizeFilename(`resume${NUL}.txt`)).toBe("resume_.txt");
    expect(sanitizeFilename(`${E_ACCENT}t${E_ACCENT}.txt`)).toBe("_t_.txt");
  });

  it("reduit une suite de points a un seul point", () => {
    expect(sanitizeFilename("rapport..csv")).toBe("rapport.csv");
    expect(sanitizeFilename("rapport....final..csv")).toBe("rapport.final.csv");
  });

  it("tronque a 200 caracteres", () => {
    expect(sanitizeFilename("a".repeat(300))).toHaveLength(200);
    expect(sanitizeFilename("a".repeat(201))).toBe("a".repeat(200));
  });

  it("laisse passer un nom de 200 caracteres exactement", () => {
    const limite = "b".repeat(196) + ".csv";
    expect(limite).toHaveLength(200);
    expect(sanitizeFilename(limite)).toBe(limite);
  });

  it("renvoie « file » quand il ne reste rien", () => {
    expect(sanitizeFilename("")).toBe("file");
    expect(sanitizeFilename("/")).toBe("file");
    expect(sanitizeFilename("///")).toBe("file");
  });
});

describe("extractExtension", () => {
  it("renvoie l'extension en minuscules", () => {
    expect(extractExtension("facture.pdf")).toBe("pdf");
    expect(extractExtension("photo.JPEG")).toBe("jpeg");
    expect(extractExtension("notes.Md")).toBe("md");
  });

  it("renvoie la derniere extension d'un nom qui en compte plusieurs", () => {
    expect(extractExtension("archive.tar.gz")).toBe("gz");
    expect(extractExtension("rapport.Final.CSV")).toBe("csv");
  });

  it("renvoie une chaine vide quand le nom se termine par un point", () => {
    expect(extractExtension("facture.")).toBe("");
  });
});

describe("buildExtToMimes", () => {
  it("regroupe les types MIME par extension", () => {
    expect(buildExtToMimes(TYPES_AUTORISES)).toEqual({
      jpg: ["image/jpeg", "image/pjpeg"],
      png: ["image/png"],
      pdf: ["application/pdf"],
    });
  });

  it("rend une extension par type quand aucun n'est partage", () => {
    expect(buildExtToMimes({ "text/csv": "csv" })).toEqual({ csv: ["text/csv"] });
  });

  it("rend un catalogue vide pour une entree vide", () => {
    expect(buildExtToMimes({})).toEqual({});
  });
});

describe("validateMimeExtConsistency — ce qui est refuse", () => {
  it("refuse une extension non autorisee, meme avec un type autorise", () => {
    expect(validateMimeExtConsistency("image/png", "charge.exe", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBeNull();
    expect(validateMimeExtConsistency(undefined, "charge.exe", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBeNull();
  });

  it("refuse un type fourni absent du catalogue", () => {
    expect(
      validateMimeExtConsistency(
        "application/x-msdownload",
        "photo.jpg",
        TYPES_AUTORISES,
        EXT_VERS_TYPES,
      ),
    ).toBeNull();
  });

  it("refuse un type autorise mais incoherent avec l'extension", () => {
    expect(validateMimeExtConsistency("image/png", "photo.jpg", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBeNull();
    expect(
      validateMimeExtConsistency("application/pdf", "scan.png", TYPES_AUTORISES, EXT_VERS_TYPES),
    ).toBeNull();
  });
});

describe("validateMimeExtConsistency — ce qui est accepte", () => {
  it("rend le type fourni quand il est coherent avec l'extension", () => {
    expect(validateMimeExtConsistency("image/jpeg", "photo.jpg", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBe("image/jpeg");
    expect(validateMimeExtConsistency("image/pjpeg", "photo.jpg", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBe("image/pjpeg");
    expect(
      validateMimeExtConsistency("application/pdf", "facture.pdf", TYPES_AUTORISES, EXT_VERS_TYPES),
    ).toBe("application/pdf");
  });

  it("rend le premier type de l'extension quand aucun type n'est fourni", () => {
    expect(validateMimeExtConsistency(undefined, "photo.jpg", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBe("image/jpeg");
    expect(validateMimeExtConsistency(undefined, "scan.png", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBe("image/png");
  });

  it("ignore la casse de l'extension", () => {
    expect(validateMimeExtConsistency("image/jpeg", "PHOTO.JPG", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBe("image/jpeg");
    expect(validateMimeExtConsistency(undefined, "Scan.PNG", TYPES_AUTORISES, EXT_VERS_TYPES))
      .toBe("image/png");
  });
});
