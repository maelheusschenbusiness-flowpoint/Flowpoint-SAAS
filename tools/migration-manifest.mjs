#!/usr/bin/env node
/**
 * migration-manifest.mjs — maintient artifacts/api-server/migrations/MANIFEST.json (source de verite des
 * fichiers de migration : numero, checksum SHA-256, role).
 *   node tools/migration-manifest.mjs --check   (defaut) : echoue si le manifeste ne correspond pas aux fichiers
 *   node tools/migration-manifest.mjs --add     : AJOUTE les fichiers nouveaux ; ne modifie JAMAIS une entree existante
 * Le test src/services/migrations-numbering.test.ts applique les memes regles dans la suite vitest.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../artifacts/api-server/migrations");
const mf = path.join(dir, "MANIFEST.json");
const sha = (f) => createHash("sha256").update(readFileSync(path.join(dir, f))).digest("hex");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const manifest = JSON.parse(readFileSync(mf, "utf8"));
const known = new Map(manifest.files.map((e) => [e.file, e]));
let bad = 0;
for (const f of files) {
  const e = known.get(f);
  if (!e) { if (process.argv.includes("--add")) { manifest.files.push({ file: f, sha256: sha(f), role: "reconcile-runner" }); console.log("ajoute", f); } else { console.error("ABSENT du manifeste :", f); bad++; } }
  else if (e.sha256 !== sha(f)) { console.error("MODIFIE apres figement :", f); bad++; }
}
for (const e of manifest.files) if (!files.includes(e.file)) { console.error("fichier SUPPRIME/RENOMME :", e.file); bad++; }
if (process.argv.includes("--add")) { manifest.files.sort((a, b) => a.file.localeCompare(b.file)); writeFileSync(mf, JSON.stringify(manifest, null, 2) + "\n"); }
process.exit(bad ? 1 : 0);
