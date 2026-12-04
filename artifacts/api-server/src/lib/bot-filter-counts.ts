/**
 * Compteurs bruts des requetes ecartees par le filtre robots, pour l'audit :
 * (jour, etape, motif) -> n. Aucune IP, aucun user-agent, aucun identifiant.
 * Ne leve jamais.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger.js";

let pret = false;
export async function compterFiltre(stage: string, reason: string): Promise<void> {
  try {
    if (!pret) {
      await pool.query(`CREATE TABLE IF NOT EXISTS conversion_bot_filter_counts (
        day date NOT NULL, stage text NOT NULL, reason text NOT NULL,
        n integer NOT NULL DEFAULT 0, PRIMARY KEY (day, stage, reason))`);
      pret = true;
    }
    await pool.query(`INSERT INTO conversion_bot_filter_counts (day, stage, reason, n)
      VALUES (current_date, $1, $2, 1)
      ON CONFLICT (day, stage, reason) DO UPDATE SET n = conversion_bot_filter_counts.n + 1`,
      [stage, reason]);
  } catch (err) {
    logger.warn({ err: (err as Error)?.name }, "[AI Lab] bot filter counter skipped (non-fatal)");
  }
}
