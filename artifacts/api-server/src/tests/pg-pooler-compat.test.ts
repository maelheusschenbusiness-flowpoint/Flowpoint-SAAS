/**
 * Garde-fous statiques — connexions PostgreSQL et pooler Supabase.
 *
 * 1. Chaque `pool.connect()` est libere dans un `finally` (liberation assuree en
 *    cas d'erreur, de delai depasse ou d'interruption). Aucune exception.
 * 2. Compatibilite avec le pooler en MODE TRANSACTION (port 6543) : le code de
 *    RUNTIME n'utilise ni verrou de session, ni LISTEN/NOTIFY, ni requete
 *    preparee nommee, ni etat de session persistant. Les seules exceptions sont
 *    le code de DEMARRAGE (migrations, DDL, sondes de role), qui doit continuer
 *    de s'executer sur une connexion directe ou en mode session — liste fermee
 *    ci-dessous : toute nouvelle exception doit etre ajoutee ICI, avec sa raison.
 * 3. Le calendrier des taches de fond est decale et conserve ses cadences.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { MONITOR_CRON_SCHEDULE } from "../services/monitor-cron.js";

const SRC = join(__dirname, "..");

function sources(dir = SRC, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== "node_modules") sources(p, out); continue; }
    if (p.endsWith(".ts") && !/\.test\.ts$/.test(p) && !p.includes("/tests/")) out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(SRC, p);

/** Retire commentaires de ligne et de bloc pour ne juger que le code. */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("pool.connect() — liberation garantie", () => {
  it("chaque client obtenu est libere dans un bloc finally", () => {
    const bad: string[] = [];
    for (const file of sources()) {
      const code = stripComments(readFileSync(file, "utf8"));
      for (const m of code.matchAll(/(?:const|let)\s+(\w+)\s*=\s*await\s+pool\.connect\(\)/g)) {
        const v = m[1]!;
        const after = code.slice(m.index! + m[0].length);
        const next = after.search(new RegExp(`(?:const|let)\\s+${v}\\s*=\\s*await\\s+pool\\.connect\\(\\)`));
        const seg = next >= 0 ? after.slice(0, next) : after;
        const inFinally = [...seg.matchAll(new RegExp(`\\b${v}\\??\\.release\\(`, "g"))].some((r) => {
          const tail = seg.slice(Math.max(0, r.index! - 200), r.index!);
          return /finally\s*\{\s*(?:[^{}]|\{[^{}]*\})*$/.test(tail);
        });
        if (!inFinally) bad.push(`${rel(file)}:${code.slice(0, m.index!).split("\n").length}`);
      }
    }
    expect(bad, `pool.connect() sans release() dans un finally :\n${bad.join("\n")}`).toEqual([]);
  });

  it("aucun appel externe lent (fournisseur IA) pendant qu'un client du pool est retenu — sites corriges", () => {
    const kw = readFileSync(join(SRC, "services/keyword-engine.ts"), "utf8");
    const start = kw.indexOf("export async function generateClusters");
    const end = kw.indexOf("export async function generateOpportunities");
    const fn = kw.slice(start, end);
    // La transaction d'ecriture (connexion dediee ou withOrgDb) n'est ouverte qu'APRES la reponse du fournisseur.
    expect(fn).not.toContain("pool.connect()");
    expect(fn.indexOf("await inTransaction(")).toBeGreaterThan(fn.indexOf("await aiChat("));
  });
});

/** Fichiers de DEMARRAGE autorises a utiliser des fonctions de session (connexion directe / mode session). */
const BOOT_ONLY = new Set([
  "services/init-rls-setup.ts",       // SET ROLE / RESET ROLE : sonde du role app_user au demarrage
  "services/init-data-tables.ts",     // table temporaire de session pour une migration au demarrage
  "services/rls-enforcement.ts",
  "migrate.ts",
]);

describe("compatibilite pooler Supabase en mode transaction", () => {
  const files = sources().filter((f) => !BOOT_ONLY.has(rel(f)));
  const lines = (f: string) => stripComments(readFileSync(f, "utf8"));

  it("aucun verrou consultatif de SESSION (seuls les verrous de transaction sont permis)", () => {
    const hits = files.filter((f) => /pg_(try_)?advisory_(lock|unlock)(_shared)?\s*\(/.test(lines(f)));
    expect(hits.map(rel)).toEqual([]);
  });

  it("aucun LISTEN / NOTIFY / UNLISTEN", () => {
    const hits = files.filter((f) => /["'`]\s*(LISTEN|UNLISTEN|NOTIFY)\s+\w+/i.test(lines(f)));
    expect(hits.map(rel)).toEqual([]);
  });

  it("aucune requete preparee nommee (`name:` dans une configuration de requete pg)", () => {
    const hits = files.filter((f) => /\.query\(\s*\{\s*name\s*:/.test(lines(f)) || /\bPREPARE\s+\w+/i.test(lines(f)));
    expect(hits.map(rel)).toEqual([]);
  });

  it("aucun etat de session persistant : SET (hors LOCAL), set_config(..., false), tables TEMP", () => {
    const hits = files.filter((f) => {
      const c = lines(f);
      return /["'`]\s*SET\s+(?!LOCAL\b)(SESSION\s+|ROLE\b|search_path\b|statement_timeout\b|lock_timeout\b|TIME ZONE\b)/i.test(c)
        || /set_config\([^)]*,\s*false\s*\)/i.test(c)
        || /CREATE\s+TEMP(ORARY)?\s+TABLE/i.test(c);
    });
    expect(hits.map(rel)).toEqual([]);
  });

  it("le contexte de tenant est pose par SET LOCAL / set_config(..., true) dans une transaction", () => {
    const db = readFileSync(join(SRC, "../../../lib/db/src/index.ts"), "utf8");
    expect(db).toContain('SET LOCAL "app.current_org_id"');
  });
});

describe("calendrier des taches de fond", () => {
  const perMinute = MONITOR_CRON_SCHEDULE.filter((j) => j.intervalMs === 60_000);

  it("cadences conservees (3 taches a la minute, 2 a 6 h)", () => {
    expect(perMinute.map((j) => j.name).sort()).toEqual(
      ["calendar-reminders", "monitor-health", "scheduled-audits"],
    );
    expect(MONITOR_CRON_SCHEDULE.filter((j) => j.intervalMs === 6 * 60 * 60 * 1000).map((j) => j.name).sort())
      .toEqual(["lifecycle-emails", "trial-ending"]);
  });

  it("departs tous distincts : aucune rafale simultanee de connexions", () => {
    const delays = MONITOR_CRON_SCHEDULE.map((j) => j.initialDelayMs);
    expect(new Set(delays).size).toBe(delays.length);
  });

  it("les taches a la minute sont espacees d'au moins 10 s dans la minute", () => {
    const offs = perMinute.map((j) => j.initialDelayMs % 60_000).sort((a, b) => a - b);
    for (let i = 1; i < offs.length; i++) expect(offs[i]! - offs[i - 1]!).toBeGreaterThanOrEqual(10_000);
  });
});
