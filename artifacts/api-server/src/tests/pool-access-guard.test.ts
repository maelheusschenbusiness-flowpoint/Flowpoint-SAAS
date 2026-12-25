/**
 * Garde statique RLS : aucun NOUVEL acces prive a PostgreSQL (`pool.query`, `pool.connect`)
 * dans les fichiers de routes et de middlewares, hors liste blanche versionnee.
 *
 * Contexte : `pool` se connecte avec un role qui contourne la RLS ; une route authentifiee qui lit
 * ou ecrit les donnees d'UNE organisation doit passer par `req.orgDb` / `withOrgDb`
 * (voir docs/RLS-CHEMINS-PRIVILEGIES.md, classes A/B/C de la PR #636).
 *
 * Fonctionnement :
 *  - `pool-access-baseline.json` fixe, par fichier, le nombre d'occurrences TOLEREES (etat au
 *    moment de l'ajout du garde-fou, ou apres migration vers orgDb : le nombre ne doit que baisser) ;
 *  - une occurrence precedee (dans les 6 lignes) du commentaire `PRIVILEGIE VOLONTAIRE` est un acces
 *    de classe B justifie (auth avant contexte, webhook signe, cron multi-organisations, DDL) : non comptee ;
 *  - le test echoue si un fichier depasse son quota, ou si un nouveau fichier apparait avec des acces prives ;
 *  - quand un fichier descend sous son quota (migration vers orgDb), le test echoue AUSSI en mode
 *    strict `POOL_GUARD_STRICT=true` pour forcer la mise a jour de la baseline (cliquet) ; hors mode strict
 *    il se contente d'un avertissement.
 *
 * Reutilisable : etendre SCANNED_DIRS (ex. "services") et regenerer la baseline avec
 *   POOL_GUARD_WRITE=true pnpm exec vitest run src/tests/pool-access-guard.test.ts
 */
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_PATH = join(dirname(fileURLToPath(import.meta.url)), "pool-access-baseline.json");
/** Repertoires (relatifs a src/) surveilles. Etendre ici pour couvrir `services`, `agent`, etc. */
export const SCANNED_DIRS = ["routes", "middlewares"];
const ACCESS = /\bpool\.(query|connect)\s*\(/g;
const MARKER = "PRIVILEGIE VOLONTAIRE";

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listTs(p));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

/** Nombre d'acces prives NON justifies par le marqueur, par fichier (chemin relatif a src/). */
export function scanPoolAccess(): Record<string, number> {
  const result: Record<string, number> = {};
  for (const d of SCANNED_DIRS) {
    const root = join(srcDir, d);
    if (!existsSync(root)) continue;
    for (const file of listTs(root)) {
      const lines = readFileSync(file, "utf8").split("\n");
      let n = 0;
      lines.forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, "");
        const hits = code.match(ACCESS);
        if (!hits) return;
        const window = lines.slice(Math.max(0, i - 6), i + 1).join("\n");
        if (window.includes(MARKER)) return;
        n += hits.length;
      });
      if (n > 0) result[relative(srcDir, file).split("\\").join("/")] = n;
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

describe("garde statique : acces prives a PostgreSQL (pool.query / pool.connect)", () => {
  const current = scanPoolAccess();

  if (process.env["POOL_GUARD_WRITE"] === "true") {
    it("regenere la baseline", () => {
      writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2) + "\n");
    });
    return;
  }

  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, number>;

  it("la baseline couvre un perimetre credible", () => {
    expect(Object.keys(baseline).length).toBeGreaterThan(5);
  });

  it("aucun nouveau fichier de routes/middlewares n'ouvre d'acces prive non justifie", () => {
    const nouveaux = Object.keys(current).filter((f) => !(f in baseline));
    expect(nouveaux, `Nouveaux acces pool.* hors liste blanche : utilisez req.orgDb / withOrgDb, ou justifiez par un commentaire « ${MARKER} » (classe B)`).toEqual([]);
  });

  it("aucun fichier ne depasse son quota d'acces prives", () => {
    const depassements = Object.entries(current)
      .filter(([f, n]) => f in baseline && n > baseline[f]!)
      .map(([f, n]) => `${f}: ${n} > ${baseline[f]}`);
    expect(depassements, `Acces pool.* supplementaires : utilisez req.orgDb / withOrgDb, ou « ${MARKER} » (classe B)`).toEqual([]);
  });

  it("cliquet : un fichier migre vers orgDb doit baisser sa baseline (strict uniquement)", () => {
    const baisses = Object.entries(baseline)
      .filter(([f, n]) => (current[f] ?? 0) < n)
      .map(([f, n]) => `${f}: ${current[f] ?? 0} < ${n}`);
    if (baisses.length > 0) console.warn("[pool-guard] baseline a abaisser :", baisses.join(" ; "));
    if (process.env["POOL_GUARD_STRICT"] === "true") expect(baisses).toEqual([]);
  });
});
