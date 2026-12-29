-- Retour arriere de 031 : supprime la table d'audit ai_credit_refunds.
-- DESTRUCTIF pour l'historique des remboursements (les credits deja retires ne sont PAS rendus).
-- Refuse si la table contient des lignes, sauf -v allow_nonempty=yes (faire d'abord un pg_dump -t ai_credit_refunds).
-- Retirer d'abord le code du lot 2 qui ecrit dans cette table.
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v confirm_drop_ai_credit_refunds=yes [-v allow_nonempty=yes] -f 031_..._down.sql
\if :{?confirm_drop_ai_credit_refunds}
SET lock_timeout = '5s';
BEGIN;
DO $$
DECLARE n bigint := 0;
BEGIN
  IF to_regclass('public.ai_credit_refunds') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.ai_credit_refunds' INTO n;
  END IF;
  PERFORM set_config('fp.refund_rows', n::text, true);
END $$;
SELECT current_setting('fp.refund_rows')::bigint > 0 AS non_vide \gset
\if :non_vide
  \if :{?allow_nonempty}
  \else
    DO $$ BEGIN RAISE EXCEPTION '031 down refuse : la table contient des lignes (sauvegarder puis -v allow_nonempty=yes)'; END $$;
  \endif
\endif
DROP TABLE IF EXISTS public.ai_credit_refunds;
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-031-ai-credit-refunds';
COMMIT;
\else
DO $$ BEGIN RAISE EXCEPTION '031 down refuse : passer -v confirm_drop_ai_credit_refunds=yes (voir en-tete)'; END $$;
\endif
