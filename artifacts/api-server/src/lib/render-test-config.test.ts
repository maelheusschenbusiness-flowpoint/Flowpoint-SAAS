import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { appliquerVariablesPg } from "./url-base.js";
import { assertRenderTestConfig, enforceRenderTestSsl, isRenderTestRuntime } from "./render-test-config.js";

const REF = "abcdefghijklmnopqrst";
const WRONG = "zyxwvutsrqponmlkjihg";
const HOST = "aws-1-eu-central-1.pooler.supabase.com";
const HASH = createHash("sha256").update(REF).digest("hex");
function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    RENDER: "true",
    RENDER_SERVICE_NAME: "flowpoint-test-fra",
    RENDER_EXTERNAL_HOSTNAME: "flowpoint-test-fra.onrender.com",
    RENDER_GIT_BRANCH: "claude/candidate-beta2-consolidated",
    NODE_ENV: "test",
    STRIPE_TEST_MODE: "true",
    STRIPE_TEST_KEY: "sk_test_synthetic",
    STRIPE_TEST_PUBLISHABLE_KEY: "pk_test_synthetic",
    PGHOST: HOST, PGPORT: "5432", PGUSER: "postgres." + REF, PGPASSWORD: "synthetic#/?@+= x",
    PGDATABASE: "postgres",
    DB_HOTE_ATTENDU: HOST + "/postgres", DB_UTILISATEUR_ATTENDU: "postgres." + REF,
    PAID_ACCESS_MODE: "report",
    ...overrides,
  };
}
function configure(e: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  appliquerVariablesPg(e);
  assertRenderTestConfig(e, HASH);
  enforceRenderTestSsl(e);
  return e;
}

describe("contrat Render TEST avant connexion", () => {
  it("reconnaît le service TEST de Francfort malgré la branche candidate", () => {
    const env = configure(testEnv());
    expect(isRenderTestRuntime(env)).toBe(true);
    expect(decodeURIComponent(new URL(env.DATABASE_URL!).password)).toBe("synthetic#/?@+= x");
    expect(env.PGSSLMODE).toBe("verify-full");
  });
  it("reconnaît aussi le service via son hostname Render", () => {
    expect(isRenderTestRuntime(testEnv({ RENDER_SERVICE_NAME: undefined }))).toBe(true);
  });
  it("refuse une candidate sur le service production ou inconnu", () => {
    for (const e of [
      testEnv({ RENDER_SERVICE_NAME: "flowpoint-main-fra", RENDER_EXTERNAL_HOSTNAME: "flowpoint-main-fra.onrender.com" }),
      testEnv({ RENDER_SERVICE_NAME: undefined, RENDER_EXTERNAL_HOSTNAME: undefined }),
    ]) expect(() => configure(e)).toThrow(/réservée/);
  });
  it("refuse une identité incohérente du service", () => {
    expect(() => configure(testEnv({ RENDER_EXTERNAL_HOSTNAME: "flowpoint-main-fra.onrender.com" }))).toThrow(/réservée/);
  });
  it("la DATABASE_URL explicite garde la priorité mais un autre projet Supabase est refusé", () => {
    const e = testEnv({ DATABASE_URL: "postgresql://postgres." + WRONG + ":synthetic@" + HOST + ":5432/postgres" });
    expect(() => configure(e)).toThrow(/non attesté/);
    expect(e.DATABASE_URL).toContain(WRONG);
  });
  it("même hôte de pooler et gardes alignées sur le MAUVAIS projet : refus par empreinte", () => {
    expect(() => configure(testEnv({ PGUSER: "postgres." + WRONG, DB_UTILISATEUR_ATTENDU: "postgres." + WRONG })))
      .toThrow(/non attesté/);
  });
  it("cible non attestable : refuse si déclaration absente", () => {
    expect(() => configure(testEnv({ DB_UTILISATEUR_ATTENDU: undefined }))).toThrow(/non attesté/);
  });
  it("ne transmet jamais la valeur du secret dans les erreurs", () => {
    try { configure(testEnv({ DB_UTILISATEUR_ATTENDU: undefined })); }
    catch (e) { expect(String(e)).not.toContain("synthetic#/?@+= x"); return; }
    throw new Error("refus manquant");
  });
  it("refuse une clé LIVE même dans un slot historique inactif", () => {
    for (const key of ["STRIPE_SECRET_KEY", "STRIPE_LIVE_API_KEY", "STRIPE_TEST_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY"]) {
      expect(() => configure(testEnv({ [key]: "sk_live_synthetic" }))).toThrow(/LIVE/);
    }
  });
  it("refuse Stripe TEST mal configuré ou absent", () => {
    for (const e of [
      testEnv({ STRIPE_TEST_MODE: "false" }),
      testEnv({ STRIPE_TEST_KEY: undefined }),
      testEnv({ STRIPE_TEST_PUBLISHABLE_KEY: undefined }),
    ]) expect(() => configure(e)).toThrow(/Stripe|STRIPE_TEST_MODE/);
  });
  it("refuse TLS désactivé et les paramètres d'URL qui remplaceraient la config du pool", () => {
    expect(() => configure(testEnv({ PGSSLMODE: "disable" }))).toThrow(/TLS/);
    expect(() => configure(testEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }))).toThrow(/TLS/);
    const url = "postgresql://postgres." + REF + ":synthetic@" + HOST + ":5432/postgres";
    for (const param of ["?sslmode=no-verify", "?host=example.com", "?user=postgres." + WRONG]) {
      expect(() => configure(testEnv({ DATABASE_URL: url + param }))).toThrow(/paramètres/);
    }
  });
  it("refuse paid access enforce et l'activation de l'index dormant", () => {
    expect(() => configure(testEnv({ PAID_ACCESS_MODE: "enforce" }))).toThrow(/report/);
    expect(() => configure(testEnv({ FP_RECONCILE_OWNER_EMAIL_UNIQUE: "apply" }))).toThrow(/034/);
  });
  it("la CI et la production non candidate gardent leur fonctionnement hors Render TEST", () => {
    const local = { NODE_ENV: "test", DATABASE_URL: "postgresql://u:p@localhost:5432/db" };
    expect(() => assertRenderTestConfig(local)).not.toThrow();
    expect(isRenderTestRuntime({ RENDER_SERVICE_NAME: "flowpoint-main-fra", RENDER_GIT_BRANCH: "Flowpoint" })).toBe(false);
  });
});
