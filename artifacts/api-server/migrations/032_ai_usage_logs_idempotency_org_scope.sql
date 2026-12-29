-- 032_ai_usage_logs_idempotency_org_scope.sql
--
-- Reprend Test-Replit 019. L'idempotence de la facturation IA repose sur un index UNIQUE
-- (org_id, idempotency_key) : recordCompletedUsage() fait INSERT ... ON CONFLICT DO NOTHING.
--
-- EN PRODUCTION l'index ai_usage_logs_org_idem_uidx est DEJA PRESENT (verifie le 22/12) : ce fichier
-- est alors un NO-OP complet (la quarantaine et la creation sont sautees). Il sert aux bases ou il
-- manque (bases neuves, staging, restaurations).
--
-- AUCUNE DONNEE SUPPRIMEE. Si des doublons (org_id, idempotency_key) existent et que l'index manque,
-- les lignes non canoniques (hors la plus ancienne created_at, id) voient leur cle DEPLACEE vers
-- idempotency_key_quarantined (valeur conservee, jamais recalcule de credit) et chaque deplacement
-- est trace dans ai_usage_logs_idempotency_quarantine pour reconciliation manuelle.
--
-- DIFFERENCE VOLONTAIRE avec Test-Replit 019 : l'index GLOBAL ai_usage_logs_idempotency_key_idx
-- (cree par init-ai-migration.ts, recree a chaque migrate) n'est PAS supprime ici. Sa suppression
-- est un changement de code (init-ai-migration.ts) a porter dans le lot 2 (facturation) ; tant que
-- les deux coexistent, l'unicite par org reste garantie (l'index global est plus strict, pas plus lache).
-- Verrou : CREATE UNIQUE INDEX (non concurrent) = SHARE sur ai_usage_logs pendant la construction
-- (ecritures IA bloquees quelques ms a quelques secondes selon le volume ; table de journal).
-- RETOUR ARRIERE : rollback/032_ai_usage_logs_idempotency_org_scope.down.sql

DO $$
BEGIN
  IF to_regclass('public.ai_usage_logs') IS NULL THEN
    RAISE NOTICE '032: ai_usage_logs absente : rien a faire';
    RETURN;
  END IF;

  ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

  IF to_regclass('public.ai_usage_logs_org_idem_uidx') IS NOT NULL THEN
    RAISE NOTICE '032: ai_usage_logs_org_idem_uidx deja present : rien a faire';
    RETURN;
  END IF;

  ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS idempotency_key_quarantined TEXT;

  CREATE TABLE IF NOT EXISTS ai_usage_logs_idempotency_quarantine (
    log_id          TEXT PRIMARY KEY,
    org_id          TEXT        NOT NULL,
    idempotency_key TEXT        NOT NULL,
    kept_log_id     TEXT        NOT NULL,
    group_size      INTEGER     NOT NULL,
    quarantined_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  ALTER TABLE ai_usage_logs_idempotency_quarantine ENABLE ROW LEVEL SECURITY;

  WITH ranked AS (
    SELECT id,
           org_id::text AS org_text,
           idempotency_key,
           first_value(id) OVER (PARTITION BY org_id, idempotency_key ORDER BY created_at, id) AS kept_id,
           count(*)        OVER (PARTITION BY org_id, idempotency_key) AS group_size
      FROM ai_usage_logs
     WHERE idempotency_key IS NOT NULL
  ),
  losers AS (SELECT * FROM ranked WHERE group_size > 1 AND id <> kept_id),
  trace AS (
    INSERT INTO ai_usage_logs_idempotency_quarantine (log_id, org_id, idempotency_key, kept_log_id, group_size)
    SELECT id, org_text, idempotency_key, kept_id, group_size FROM losers
    ON CONFLICT (log_id) DO NOTHING
    RETURNING log_id
  )
  UPDATE ai_usage_logs AS l
     SET idempotency_key_quarantined = COALESCE(l.idempotency_key_quarantined, l.idempotency_key),
         idempotency_key             = NULL
    FROM losers
   WHERE l.id = losers.id;

  CREATE UNIQUE INDEX IF NOT EXISTS ai_usage_logs_org_idem_uidx
    ON ai_usage_logs (org_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
END $$;
