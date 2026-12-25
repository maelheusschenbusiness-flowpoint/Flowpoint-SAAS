/**
 * Garde-fous de la numerotation et du figement des migrations (sans base de donnees).
 * Echoue si : un fichier de migration est modifie / supprime / renomme apres figement (MANIFEST.json),
 * si deux migrations partagent le meme numero (hors doublons historiques connus), si un fichier n'est pas
 * declare au manifeste, si un numero reserve a Test-Replit (025-028) est reutilise, ou si une migration
 * du runner n'a pas de script de retour arriere.
 */
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RECONCILE_MIGRATIONS } from "./reconcile-migrations.js";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");
const manifest = JSON.parse(readFileSync(path.join(DIR, "MANIFEST.json"), "utf8")) as {
  grandfatheredDuplicateNumbers: string[]; files: Array<{ file: string; sha256: string; role: string }>;
};
const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const sha = (f: string) => createHash("sha256").update(readFileSync(path.join(DIR, f))).digest("hex");
const numberOf = (f: string) => /^(\d{1,3})_/.exec(f)?.[1];

describe("migrations : figement et numerotation", () => {
  it("chaque fichier est declare au manifeste et son checksum est inchange (aucune modification, suppression ni renommage)", () => {
    const declared = new Set(manifest.files.map((e) => e.file));
    expect(files.filter((f) => !declared.has(f)), "fichier(s) non declare(s) : node tools/migration-manifest.mjs --add").toEqual([]);
    expect(manifest.files.filter((e) => !files.includes(e.file)).map((e) => e.file), "fichier(s) supprime(s)/renomme(s)").toEqual([]);
    expect(manifest.files.filter((e) => files.includes(e.file) && sha(e.file) !== e.sha256).map((e) => e.file),
      "fichier(s) MODIFIE(S) apres figement : creer une nouvelle migration").toEqual([]);
  });

  it("deux migrations ne partagent jamais le meme numero (hors doublons historiques 010 et 014)", () => {
    const byNum = new Map<string, string[]>();
    for (const f of files) { const n = numberOf(f); if (n) byNum.set(n, [...(byNum.get(n) ?? []), f]); }
    const dups = [...byNum.entries()].filter(([n, l]) => l.length > 1 && !manifest.grandfatheredDuplicateNumbers.includes(n));
    expect(dups).toEqual([]);
  });

  it("les numeros 025-028 (pris par Test-Replit avec un contenu different) ne sont pas reutilises", () => {
    expect(files.filter((f) => { const n = Number(numberOf(f)); return n >= 25 && n <= 28; })).toEqual([]);
  });

  it("les migrations du runner sont ordonnees, >= 029, uniques, declarees, avec retour arriere", () => {
    const nums = RECONCILE_MIGRATIONS.map((m) => Number(numberOf(m.file)));
    expect(nums.every((n) => n >= 29)).toBe(true);
    expect(nums).toEqual([...nums].sort((a, b) => a - b));
    expect(new Set(nums).size).toBe(nums.length);
    for (const m of RECONCILE_MIGRATIONS) {
      expect(existsSync(path.join(DIR, m.file)), m.file).toBe(true);
      expect(m.id.startsWith(`reconcile-${numberOf(m.file)}-`), m.id).toBe(true);
      expect(manifest.files.find((e) => e.file === m.file)?.role, m.file).toBe("reconcile-runner");
      expect(existsSync(path.join(DIR, "rollback", m.file.replace(/\.sql$/, ".down.sql"))), `down ${m.file}`).toBe(true);
      const noTx = /@fp:no-transaction/.test(readFileSync(path.join(DIR, m.file), "utf8"));
      expect(m.transactional, `${m.file} : drapeau transactionnel`).toBe(!noTx);
    }
    // tout fichier du manifeste de role reconcile-runner est dans le registre TS
    const reg = new Set(RECONCILE_MIGRATIONS.map((m) => m.file));
    expect(manifest.files.filter((e) => e.role === "reconcile-runner" && !reg.has(e.file)).map((e) => e.file)).toEqual([]);
  });

  it("une migration transactionnelle ne contient ni BEGIN/COMMIT ni CONCURRENTLY", () => {
    for (const m of RECONCILE_MIGRATIONS.filter((x) => x.transactional)) {
      const sql = readFileSync(path.join(DIR, m.file), "utf8").replace(/--.*$/gm, "");
      expect(/\b(BEGIN|COMMIT)\b\s*;/i.test(sql), m.file).toBe(false);
      expect(/CONCURRENTLY/i.test(sql), m.file).toBe(false);
    }
  });
});
