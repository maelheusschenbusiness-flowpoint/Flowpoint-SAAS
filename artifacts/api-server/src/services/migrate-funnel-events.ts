/**
 * 019 a créé la table ET réinstallait une ancienne liste d'étapes.
 * Rejouer cette seconde partie sur les données déjà valides selon 021 faisait
 * échouer tout le pre-deploy (23514). Le SQL historique reste immuable.
 *
 * On garde la création/index/RLS/revoke de 019, puis 020 et directement la
 * contrainte finale de 021, dans une seule transaction. Aucune ligne n'est
 * modifiée, aucune contrainte intermédiaire plus restrictive n'est validée.
 */
import type { Pool } from "pg";
import { readFile } from "node:fs/promises";

export async function migrateFunnelEvents(pool: Pick<Pool, "connect">, dir: URL): Promise<void> {
  const [bootstrap, utm, current] = await Promise.all([
    readFile(new URL("019_funnel_events.sql", dir), "utf8"),
    readFile(new URL("020_funnel_events_utm.sql", dir), "utf8"),
    readFile(new URL("021_funnel_events_etapes_transactionnelles.sql", dir), "utf8"),
  ]);
  // Borne exacte d'un fichier historique figé par MANIFEST.json. Ne jamais
  // exécuter la partie qui rétrécit une contrainte déjà en service.
  const boundary = "ALTER TABLE public.funnel_events DROP CONSTRAINT IF EXISTS funnel_events_etape_check;";
  const parts = bootstrap.split(boundary);
  if (parts.length !== 2 ||
      !parts[0]?.includes("CREATE TABLE IF NOT EXISTS public.funnel_events") ||
      !parts[0].includes("REVOKE ALL ON TABLE public.funnel_events FROM PUBLIC;") ||
      !parts[1]?.trimStart().startsWith("ALTER TABLE public.funnel_events ADD CONSTRAINT funnel_events_etape_check CHECK")) {
    throw new Error("funnel_events : structure historique 019 inattendue, migration refusée");
  }
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    // Sur une base existante, CREATE TABLE IF NOT EXISTS ne réinstalle PAS
    // son CHECK de création ; sur base neuve il est remplacé avant COMMIT.
    await client.query(parts[0]);
    await client.query(utm);
    // 021 valide réellement TOUTES les lignes et refuse les étapes inconnues.
    // Le DROP + ADD est atomique : une erreur restaure la contrainte initiale.
    await client.query(current);
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
