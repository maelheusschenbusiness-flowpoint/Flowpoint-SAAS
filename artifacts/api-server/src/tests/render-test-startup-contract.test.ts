import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

describe("les deux véritables points d'entrée restent protégés", () => {
  it("branche la normalisation avant le pool et précède toute initialisation", () => {
    const env = readFileSync("src/lib/env.ts", "utf8");
    expect(env).toMatch(/import "\.\/url-base\.js";/);
    const index = readFileSync("src/index.ts", "utf8");
    const migrate = readFileSync("src/migrate.ts", "utf8");
    expect(migrate.indexOf('import "./lib/url-base.js"')).toBeLessThan(migrate.indexOf('from "@workspace/db"'));
    const bootGate = index.indexOf("await assertDbStartupReady(pool)");
    const migrationGate = migrate.indexOf("await assertDbStartupReady(pool)");
    expect(bootGate).toBeGreaterThan(0);
    expect(migrationGate).toBeGreaterThan(0);
    expect(bootGate).toBeLessThan(index.indexOf("await assertRenderTestMigrationsApplied"));
    expect(bootGate).toBeLessThan(index.indexOf("await runCriticalStartupStep("));
    expect(migrationGate).toBeLessThan(migrate.indexOf('await pool.query'));
    expect(index.indexOf("await assertRenderTestMigrationsApplied")).toBeLessThan(index.indexOf('await import("./app.js")'));
  });

  // Sans URL, les deux points d'entrée doivent reconstruire l'URL depuis PG*
  // puis refuser une base NON TEST avant tout accès au pool. Aucune connexion
  // réseau externe possible ici : cible locale avec mot de passe synthétique.
  for (const file of ["src/index.ts", "src/migrate.ts"]) {
    it(`${file} : le mauvais projet est refusé AVANT tout démarrage`, () => {
      const e: NodeJS.ProcessEnv = {
        ...process.env,
        RENDER: "true",
        RENDER_SERVICE_NAME: "flowpoint-test-fra",
        RENDER_EXTERNAL_HOSTNAME: "flowpoint-test-fra.onrender.com",
        RENDER_GIT_BRANCH: "claude/candidate-beta2-consolidated",
        NODE_ENV: "test", STRIPE_TEST_MODE: "true",
        STRIPE_TEST_KEY: "sk_test_synthetic", STRIPE_TEST_SECRET_KEY: "",
        STRIPE_TEST_PUBLISHABLE_KEY: "pk_test_synthetic",
        STRIPE_SECRET_KEY: "", STRIPE_LIVE_API_KEY: "", STRIPE_PUBLISHABLE_KEY: "", PUBLIC_STRIPE_API_KEY: "",
        PGHOST: "127.0.0.1", PGPORT: "1", PGUSER: "synthetic", PGPASSWORD: "synthetic#/?@+=",
        PGDATABASE: "postgres", PGSSLMODE: "verify-full",
        DB_HOTE_ATTENDU: "127.0.0.1/postgres", DB_UTILISATEUR_ATTENDU: "synthetic",
        FP_RECONCILE_MIGRATIONS: "apply", FP_RECONCILE_OWNER_EMAIL_UNIQUE: "", PAID_ACCESS_MODE: "report",
      };
      delete e.DATABASE_URL;
      delete e.MONGO_URI;
      const child = spawnSync(process.execPath, ["--import", "tsx", file], {
        env: e, encoding: "utf8", timeout: 20000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(1);
      expect(child.stderr).toContain("hôte Supabase non attestable");
      expect(child.stderr).not.toContain("synthetic#/?@+=");
      expect(child.stdout).not.toContain("FlowPoint API listening");
    }, 30000);
  }
});
