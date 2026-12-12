#!/usr/bin/env node
/**
 * Garde-fou : aucun fichier de test orphelin dans artifacts/api-server.
 *
 * Contexte : `vitest.config.ts` etait une liste blanche de ~130 fichiers. Un
 * test ajoute sans etre liste ne tournait JAMAIS, et personne ne le voyait :
 * 22 fichiers etaient dans ce cas (voir docs/TESTS-ORPHELINS.md).
 *
 * Regle appliquee ici. Tout fichier `*.test.*` / `*.spec.*` du paquet doit
 * etre soit
 *   - execute par vitest (il correspond a un motif de `include`), soit
 *   - declare dans `vitest.exclusions.mjs` AVEC sa raison.
 * Sinon la verification echoue. Les exclusions elles-memes sont verifiees : une
 * entree sans raison, ou qui ne designe plus aucun fichier, fait echouer aussi
 * (sinon la liste pourrirait en silence).
 *
 * Depuis le 11/12/2026, deux controles de plus, parce que le glob ci-dessus etait
 * MORT : une seconde cle `include: [ ...248 fichiers ]` dans l'objet `test` de
 * vitest.config.ts ecrasait `include: INCLUDE` (en JavaScript, la derniere cle
 * d'un litteral gagne), et 219 fichiers de test ne tournaient pas alors que ce
 * script affichait « aucun orphelin » :
 *   1. statique (toujours) : `vitest.config.ts` doit declarer `include` et
 *      `exclude` UNE seule fois, sous la forme `include: INCLUDE` et une
 *      exclusion construite depuis EXCLUSIONS ;
 *   2. reel (`--vitest`, apres `pnpm install`) : la liste des fichiers que
 *      vitest selectionne VRAIMENT (`vitest list --filesOnly --json`) doit etre
 *      exactement celle que ce script attend. Ce controle ne lit plus le texte
 *      de la configuration : il attrape toute autre forme d'ecrasement.
 *
 *   node scripts/verifier-tests-orphelins.mjs            # statique, sans dependances
 *   node scripts/verifier-tests-orphelins.mjs --vitest   # + selection reelle de vitest
 */
import { readdirSync, readFileSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { INCLUDE, EXCLUSIONS } from "../artifacts/api-server/vitest.exclusions.mjs";

const racine = resolve(dirname(fileURLToPath(import.meta.url)), "../artifacts/api-server");
// Dossiers parcourus : le paquet lui-meme et le paquet voisin dont vitest.config.ts
// inclut les tests (../../lib/db/src).
const RACINES = [racine, resolve(racine, "../../lib/db")];
const IGNORER = new Set(["node_modules", "dist", ".git", "coverage"]);
const EST_TEST = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/;

function parcourir(dossier, sortie = []) {
  for (const nom of readdirSync(dossier)) {
    if (IGNORER.has(nom)) continue;
    const chemin = join(dossier, nom);
    if (statSync(chemin).isDirectory()) parcourir(chemin, sortie);
    else if (EST_TEST.test(nom)) sortie.push(relative(racine, chemin).split("\\").join("/"));
  }
  return sortie;
}

/** Convertit un glob simple (`**`, `*`) en expression reguliere. */
function glob(motif) {
  // Les jokers sont remplaces par des marqueurs AVANT le remplacement de `*` simple : sinon le `*` de
  // `(?:.*/)?` etait lui-meme reecrit en `[^/]*` et `src/**/*.test.ts` ne couvrait que UN niveau de
  // dossier (un test sous src/services/crm/ etait declare orphelin alors que vitest l'execute).
  const re = motif
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000D\u0000")
    .replace(/\*\*/g, "\u0000A\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000D\u0000/g, "(?:.*/)?")
    .replace(/\u0000A\u0000/g, ".*");
  return new RegExp(`^${re}$`);
}

const inclus = INCLUDE.map(glob);
const exclus = EXCLUSIONS.map((e) => ({ ...e, re: glob(e.fichier) }));
const fichiers = RACINES.flatMap((r) => parcourir(r)).sort();
const erreurs = [];

for (const e of exclus) {
  if (!e.raison || e.raison.trim().length < 20) {
    erreurs.push(`Exclusion sans raison explicite : ${e.fichier}`);
  }
  if (!fichiers.some((f) => e.re.test(f))) {
    erreurs.push(`Exclusion obsolete (aucun fichier ne correspond) : ${e.fichier}`);
  }
}

const orphelins = [];
const attendus = [];
for (const f of fichiers) {
  const exclu = exclus.some((e) => e.re.test(f));
  const execute = !exclu && inclus.some((re) => re.test(f));
  if (execute) attendus.push(f);
  else if (!exclu) orphelins.push(f);
}
const nbExecutes = attendus.length;

// ── 1. Controle statique de vitest.config.ts ─────────────────────────────────
// Chaque cle de perimetre doit apparaitre une seule fois, et sous la forme qui la relie a
// vitest.exclusions.mjs. Une seconde cle ecrase silencieusement la premiere.
const config = readFileSync(resolve(racine, "vitest.config.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:"'])\/\/.*$/gm, "$1");
for (const cle of ["include", "exclude"]) {
  const n = (config.match(new RegExp(`\\b${cle}\\s*:`, "g")) ?? []).length;
  if (n !== 1) {
    erreurs.push(
      `vitest.config.ts declare \`${cle}:\` ${n} fois (attendu : 1). Une cle repetee dans un objet ` +
        "JavaScript ecrase la precedente : le perimetre de vitest.exclusions.mjs ne s'appliquerait plus.",
    );
  }
}
if (!/\binclude\s*:\s*INCLUDE\s*,/.test(config)) {
  erreurs.push("vitest.config.ts doit declarer `include: INCLUDE` (importe de vitest.exclusions.mjs), rien d'autre.");
}
if (!/\bexclude\s*:\s*\[[^\]]*EXCLUSIONS\.map/.test(config)) {
  erreurs.push("vitest.config.ts doit construire `exclude` depuis EXCLUSIONS (vitest.exclusions.mjs).");
}

// ── 2. Controle reel : ce que vitest selectionne ─────────────────────────────
if (process.argv.includes("--vitest")) {
  const dossier = mkdtempSync(join(tmpdir(), "vitest-list-"));
  const sortie = join(dossier, "liste.json");
  try {
    // `vitest list` collecte les fichiers sans executer les tests (aucune base requise pour
    // la selection elle-meme).
    execFileSync("pnpm", ["exec", "vitest", "list", "--filesOnly", `--json=${sortie}`], {
      cwd: racine,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const reels = new Set(
      JSON.parse(readFileSync(sortie, "utf8")).map((t) =>
        relative(racine, t.file).split("\\").join("/"),
      ),
    );
    const attendusSet = new Set(attendus);
    const nonSelectionnes = attendus.filter((f) => !reels.has(f));
    const inattendus = [...reels].filter((f) => !attendusSet.has(f)).sort();
    if (nonSelectionnes.length) {
      erreurs.push(
        `${nonSelectionnes.length} test(s) couvert(s) par INCLUDE mais NON selectionne(s) par vitest ` +
          "(cle `include` ecrasee ? filtre ajoute ?) :\n  " + nonSelectionnes.join("\n  "),
      );
    }
    if (inattendus.length) {
      erreurs.push(
        `${inattendus.length} fichier(s) selectionne(s) par vitest hors du perimetre attendu :\n  ` +
          inattendus.join("\n  "),
      );
    }
    console.log(`vitest list : ${reels.size} fichiers selectionnes (attendus : ${attendus.length}).`);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
}

if (orphelins.length) {
  erreurs.push(
    `${orphelins.length} fichier(s) de test ORPHELIN(S) : hors \`include\` ET hors exclusions declarees.\n  ` +
      orphelins.join("\n  ") +
      "\n\nSoit le fichier doit tourner (renommez-le *.test.ts sous src/ ou tests/), soit " +
      "ajoutez-le a artifacts/api-server/vitest.exclusions.mjs avec la raison de son exclusion.",
  );
}

console.log(
  `${fichiers.length} fichiers de test trouves : ${nbExecutes} executes par vitest, ` +
    `${fichiers.length - nbExecutes - orphelins.length} exclus avec raison, ${orphelins.length} orphelin(s).`,
);
if (erreurs.length) {
  for (const e of erreurs) console.error(`\n✗ ${e}`);
  process.exit(1);
}
console.log("✓ Aucun test orphelin.");
