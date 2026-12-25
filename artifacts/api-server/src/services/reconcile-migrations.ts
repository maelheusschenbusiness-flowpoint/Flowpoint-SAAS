/**
 * reconcile-migrations.ts — migrations SQL additives de reconciliation Test-Replit -> Flowpoint (029+).
 *
 * POURQUOI UN RUNNER : en production, les fichiers migrations/*.sql ne sont lus que quand migrate.ts les
 * nomme explicitement. Ce module applique, dans l'ordre, la liste FERMEE ci-dessous, avec :
 *   - registre `schema_migrations` (migration_id + checksum SHA-256 du fichier) : un fichier deja applique
 *     n'est pas rejoue ; un fichier modifie apres application est REFUSE (jamais de reecriture) ;
 *   - une transaction par migration (sauf les fichiers `@fp:no-transaction`, ex. CREATE INDEX CONCURRENTLY) ;
 *   - lock_timeout 5 s en transaction (SET LOCAL ; on echoue plutot que d'attendre et de bloquer les ecritures derriere un verrou) ;
 *   - un pre-controle de doublons pour l'unicite de l'e-mail proprietaire : jamais de suppression de donnee.
 * Voir docs/MIGRATIONS-RECONCILIATION.md. Retours arriere : migrations/rollback/*.down.sql.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";

export interface ReconcileMigration {
  id: string;
  file: string;
  /** false : executee hors transaction (CREATE INDEX CONCURRENTLY). */
  transactional: boolean;
}

/** Liste FERMEE et ORDONNEE. Ajouter une entree = nouvelle migration ; ne jamais en modifier une appliquee. */
export const RECONCILE_MIGRATIONS: readonly ReconcileMigration[] = [
  { id: "reconcile-029-organizations-billing-state-columns", file: "029_organizations_billing_state_columns.sql", transactional: true },
  { id: "reconcile-030-organizations-past-due-since", file: "030_organizations_past_due_since.sql", transactional: true },
  { id: "reconcile-031-ai-credit-refunds", file: "031_ai_credit_refunds.sql", transactional: true },
  { id: "reconcile-032-ai-usage-logs-idempotency-org-scope", file: "032_ai_usage_logs_idempotency_org_scope.sql", transactional: true },
  { id: "reconcile-033-sso-providers-provider-nullable", file: "033_sso_providers_provider_nullable.sql", transactional: true },
  { id: "reconcile-034-organizations-owner-email-unique", file: "034_organizations_owner_email_unique.sql", transactional: false },
];

export const OWNER_EMAIL_INDEX = "organizations_owner_email_active_uniq";
const OWNER_EMAIL_MIGRATION_ID = "reconcile-034-organizations-owner-email-unique";

export type ReconcileOutcome = "applied" | "already-applied" | "skipped" | "pending";
export interface ReconcileResult { id: string; outcome: ReconcileOutcome; detail?: string }

export class ReconcileDuplicateOwnerEmailError extends Error {
  constructor(public readonly groups: number, public readonly maxGroupSize: number) {
    super(
      `034 owner_email : ${groups} adresse(s) proprietaire(s) ont plusieurs organisations non supprimees ` +
      `(plus grand groupe : ${maxGroupSize}). Index ${OWNER_EMAIL_INDEX} NON cree ; AUCUNE donnee modifiee. ` +
      `Lancer migrations/diagnostics/034_detect_duplicate_org_owner_email.sql (lecture seule), traiter les ` +
      `doublons a la main, puis relancer. (FP_RECONCILE_OWNER_EMAIL_ON_DUPLICATE=skip pour passer outre.)`,
    );
    this.name = "ReconcileDuplicateOwnerEmailError";
  }
}

export interface ReconcileOptions {
  /** Dossier des fichiers .sql (URL de migrations/ ou chemin). */
  dir: URL | string;
  /** "apply" (defaut) | "report" : ne rien appliquer, lister l'etat. */
  mode?: "apply" | "report";
  /** Comportement si l'e-mail proprietaire a des doublons : "fail" (defaut) | "skip". */
  onDuplicateOwnerEmail?: "fail" | "skip";
  /** Sous-ensemble d'identifiants (tests). */
  only?: readonly string[];
  log?: (line: string) => void;
}

export function reconcileChecksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

async function readMigration(dir: URL | string, file: string): Promise<string> {
  const base = typeof dir === "string" ? dir : fileURLToPath(dir);
  return readFile(path.join(base, file), "utf8");
}

async function ensureLedger(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id           SERIAL      PRIMARY KEY,
      migration_id TEXT        UNIQUE NOT NULL,
      executed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      checksum     TEXT
    )`);
  await client.query(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`);
  await client.query(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS duration_ms INTEGER`);
}

async function ownerEmailDuplicates(client: PoolClient): Promise<{ groups: number; maxGroupSize: number }> {
  const r = await client.query<{ groups: string; max: string }>(`
    SELECT count(*)::text AS groups, COALESCE(max(n), 0)::text AS max
      FROM (SELECT count(*) AS n FROM organizations
             WHERE owner_email IS NOT NULL AND owner_email <> '' AND status IS DISTINCT FROM 'deleted'
             GROUP BY lower(owner_email) HAVING count(*) > 1) d`);
  return { groups: Number(r.rows[0]?.groups ?? 0), maxGroupSize: Number(r.rows[0]?.max ?? 0) };
}

async function record(client: PoolClient, id: string, checksum: string, durationMs: number | null = null): Promise<void> {
  await client.query(
    `INSERT INTO schema_migrations (migration_id, checksum, duration_ms) VALUES ($1, $2, $3)
     ON CONFLICT (migration_id) DO UPDATE SET checksum = EXCLUDED.checksum, executed_at = NOW(), duration_ms = EXCLUDED.duration_ms`,
    [id, checksum, durationMs],
  );
}

/**
 * Migrations HISTORIQUES lues par migrate.ts a chaque execution (et non par ce runner). Amorcage
 * retro-compatible : si leur EFFET est constate (sonde SQL), on les inscrit au registre comme deja
 * appliquees (sans les rejouer ni les modifier) pour suivre leur checksum. Jamais de DDL ici.
 */
export const LEGACY_TRACKED: ReadonlyArray<{ id: string; file: string; probe: string }> = [
  { id: "legacy-005-missing-tables", file: "005_missing_tables.sql",
    probe: `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='connectors' AND column_name='provider')` },
  { id: "legacy-019-funnel-events", file: "019_funnel_events.sql", probe: `SELECT to_regclass('public.funnel_events') IS NOT NULL` },
  { id: "legacy-020-funnel-events-utm", file: "020_funnel_events_utm.sql",
    probe: `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='funnel_events' AND column_name='utm_campaign')` },
  { id: "legacy-021-funnel-events-etapes", file: "021_funnel_events_etapes_transactionnelles.sql",
    probe: `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='funnel_events_etape_check' AND pg_get_constraintdef(oid) LIKE '%checkout_payment_failed%')` },
];

export async function bootstrapLegacyLedger(
  pool: Pick<Pool, "connect">, dir: URL | string, opts: { strict?: boolean; log?: (l: string) => void } = {},
): Promise<ReconcileResult[]> {
  const log = opts.log ?? (() => undefined);
  const out: ReconcileResult[] = [];
  const client = await pool.connect();
  try {
    await ensureLedger(client);
    for (const m of LEGACY_TRACKED) {
      const checksum = reconcileChecksum(await readMigration(dir, m.file));
      const prior = await client.query<{ checksum: string | null }>(`SELECT checksum FROM schema_migrations WHERE migration_id = $1`, [m.id]);
      if (prior.rows[0]) {
        if (prior.rows[0].checksum && prior.rows[0].checksum !== checksum) {
          const msg = `${m.id} : ${m.file} a ete modifie depuis son enregistrement (checksum different)`;
          if (opts.strict) throw new Error(msg);
          log(`  ! ${msg}`);
        }
        out.push({ id: m.id, outcome: "already-applied" });
        continue;
      }
      const effect = (await client.query<{ bool: boolean }>(`${m.probe} AS bool`)).rows[0]?.bool === true;
      if (!effect) { out.push({ id: m.id, outcome: "pending", detail: "effet non constate" }); continue; }
      await record(client, m.id, checksum, 0);
      log(`  + ${m.id} amorcee (effet constate, non rejouee)`);
      out.push({ id: m.id, outcome: "applied", detail: "bootstrap" });
    }
    return out;
  } finally { client.release(); }
}

/** Mode strict (FP_MIGRATIONS_STRICT=1) : echoue si un fichier enregistre au registre a ete modifie. */
export async function assertMigrationsIntact(pool: Pick<Pool, "connect">, dir: URL | string): Promise<void> {
  const client = await pool.connect();
  try {
    const led = await client.query<{ migration_id: string; checksum: string | null }>(`SELECT migration_id, checksum FROM schema_migrations`);
    const byId = new Map(led.rows.map((r) => [r.migration_id, r.checksum]));
    const all = [...RECONCILE_MIGRATIONS, ...LEGACY_TRACKED];
    for (const m of all) {
      const old = byId.get(m.id);
      if (!old) continue;
      if (old !== reconcileChecksum(await readMigration(dir, m.file))) throw new Error(`${m.id} : ${m.file} modifie apres application`);
    }
  } finally { client.release(); }
}

export async function applyReconcileMigrations(pool: Pick<Pool, "connect">, opts: ReconcileOptions): Promise<ReconcileResult[]> {
  const log = opts.log ?? (() => undefined);
  const mode = opts.mode ?? "apply";
  const onDup = opts.onDuplicateOwnerEmail ?? "fail";
  const wanted = opts.only ? RECONCILE_MIGRATIONS.filter((m) => opts.only!.includes(m.id)) : RECONCILE_MIGRATIONS;
  const results: ReconcileResult[] = [];
  const client = await pool.connect();
  try {
    await ensureLedger(client);
    for (const m of wanted) {
      const sql = await readMigration(opts.dir, m.file);
      const checksum = reconcileChecksum(sql);
      const prior = await client.query<{ checksum: string | null }>(
        `SELECT checksum FROM schema_migrations WHERE migration_id = $1`, [m.id]);
      if (prior.rows[0]) {
        const old = prior.rows[0].checksum;
        if (old && old !== checksum) {
          throw new Error(
            `${m.id} : le fichier ${m.file} a ete MODIFIE apres application (checksum different). ` +
            `Une migration appliquee ne se reecrit jamais : creer une nouvelle migration.`);
        }
        if (!old) await client.query(`UPDATE schema_migrations SET checksum = $2 WHERE migration_id = $1`, [m.id, checksum]);
        results.push({ id: m.id, outcome: "already-applied" });
        log(`  = ${m.id} deja appliquee`);
        continue;
      }
      if (mode === "report") {
        results.push({ id: m.id, outcome: "pending" });
        log(`  ? ${m.id} EN ATTENTE (non appliquee : mode report)`);
        continue;
      }

      if (m.id === OWNER_EMAIL_MIGRATION_ID) {
        const out = await applyOwnerEmailUnique(client, m, sql, checksum, onDup, log);
        results.push(out);
        continue;
      }

      const t0 = Date.now();
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL lock_timeout = '5s'`);
        await client.query(sql);
        await record(client, m.id, checksum, Date.now() - t0);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error(`${m.id} : ${(err as Error).message} (transaction annulee, rien n'a ete modifie)`);
      }
      results.push({ id: m.id, outcome: "applied" });
      log(`  + ${m.id} appliquee`);
    }
    return results;
  } finally {
    client.release();
  }
}

async function applyOwnerEmailUnique(
  client: PoolClient, m: ReconcileMigration, sql: string, checksum: string,
  onDup: "fail" | "skip", log: (l: string) => void,
): Promise<ReconcileResult> {
  const prereq = await client.query<{ ok: boolean }>(`
    SELECT to_regclass('public.organizations') IS NOT NULL
       AND (SELECT count(*) FROM information_schema.columns
             WHERE table_schema='public' AND table_name='organizations' AND column_name IN ('owner_email','status')) = 2 AS ok`);
  if (!prereq.rows[0]?.ok) {
    log(`  - ${m.id} ignoree : organizations/owner_email/status absents`);
    return { id: m.id, outcome: "skipped", detail: "prerequis absents" };
  }
  // Index invalide (construction CONCURRENTLY interrompue) : a supprimer avant recreation.
  const idx = await client.query<{ indisvalid: boolean }>(
    `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.${OWNER_EMAIL_INDEX}')`);
  if (idx.rows[0]?.indisvalid === false) {
    log(`  ! index ${OWNER_EMAIL_INDEX} INVALIDE : suppression puis recreation`);
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${OWNER_EMAIL_INDEX}`);
  }
  const dup = await ownerEmailDuplicates(client);
  if (dup.groups > 0 && !(idx.rows[0]?.indisvalid === true)) {
    const err = new ReconcileDuplicateOwnerEmailError(dup.groups, dup.maxGroupSize);
    if (onDup === "fail") throw err;
    log(`  ! ${err.message}`);
    return { id: m.id, outcome: "skipped", detail: `doublons: ${dup.groups}` };
  }
  // Pas de SET de session (pooler Supabase en mode transaction) : CREATE INDEX CONCURRENTLY ne bloque pas les ecritures.
  const t0 = Date.now();
  try {
    await client.query(sql);
  } catch (err) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${OWNER_EMAIL_INDEX}`).catch(() => undefined);
    const e = err as { code?: string; message: string };
    throw new Error(
      e.code === "23505"
        ? `${m.id} : un doublon est apparu pendant la construction de l'index (23505). Index invalide supprime, rien d'autre modifie : relancer apres traitement.`
        : `${m.id} : ${e.message} (index invalide eventuel supprime, rien d'autre modifie)`);
  }
  const ok = await client.query<{ indisvalid: boolean }>(
    `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.${OWNER_EMAIL_INDEX}')`);
  if (ok.rows[0]?.indisvalid !== true) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${OWNER_EMAIL_INDEX}`).catch(() => undefined);
    throw new Error(`${m.id} : l'index est invalide apres creation ; supprime, relancer.`);
  }
  await record(client, m.id, checksum, Date.now() - t0);
  log(`  + ${m.id} appliquee`);
  return { id: m.id, outcome: "applied" };
}
