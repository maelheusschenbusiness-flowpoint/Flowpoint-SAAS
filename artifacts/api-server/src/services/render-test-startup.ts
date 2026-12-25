/**
 * Garde partagée par index.ts et migrate.ts. Connexion en lecture seule
 * pour attester les paramètres effectifs du pool avant toute DDL / backfill.
 */
import type { Pool } from "pg";
import { assertRenderTestConfig, isRenderTestRuntime } from "../lib/render-test-config.js";
import { attestResolvedPool } from "./db-startup-attestation.js";
import { applyReconcileMigrations, OWNER_EMAIL_MIGRATION_ID, RECONCILE_MIGRATIONS } from "./reconcile-migrations.js";

export async function assertDbStartupReady(pool: Pick<Pool, "connect">): Promise<void> {
  assertRenderTestConfig();
  if (!isRenderTestRuntime()) return;
  const attestation = await attestResolvedPool(pool);
  // Exclusivement les statuts et empreintes, jamais les champs de connexion.
  console.log("[startup] DB TEST attestation", JSON.stringify(attestation));
  if (attestation.status !== "PASS") throw new Error("Render TEST : pool PostgreSQL non attesté, arrêt avant écriture.");
}

/** Refuse une candidate sur un schéma ancien même si la table audits existe. */
export async function assertRenderTestMigrationsApplied(pool: Pick<Pool, "connect">, dir: URL): Promise<void> {
  if (!isRenderTestRuntime()) return;
  const required = RECONCILE_MIGRATIONS.filter((m) => m.id !== OWNER_EMAIL_MIGRATION_ID).map((m) => m.id);
  const report = await applyReconcileMigrations(pool, { dir, mode: "report", only: required });
  if (report.length !== required.length || report.some((m) => m.outcome !== "already-applied")) {
    throw new Error("Render TEST : migrations 029+ non appliquées. Exécuter dist/migrate.mjs avec FP_RECONCILE_MIGRATIONS=apply sur la base attestée avant le démarrage.");
  }
  // Le mode report accepte un ancien registre sans somme : pour la candidate,
  // une migration n'est certifiée qu'avec checksum (posé par le runner apply).
  const client = await pool.connect();
  try {
    const rows = await client.query<{ migration_id: string; checksum: string | null }>(
      "SELECT migration_id, checksum FROM schema_migrations WHERE migration_id = ANY($1::text[])",
      [required],
    );
    if (required.some((id) => !rows.rows.some((r) => r.migration_id === id && /^[0-9a-f]{64}$/.test(r.checksum ?? "")))) {
      throw new Error("Render TEST : registre de migration incomplet (checksum absent).");
    }
  } finally { client.release(); }
  console.log("[startup] DB TEST migrations: required reconciliation ledger complete");
}
