-- Retour arriere de 030 : supprime past_due_since. PERD les dates de debut de grace posees depuis
-- l'application (les comptes past_due retomberont sur le repli du code : grace bornee par
-- current_period_end). Retirer d'abord le code qui lit la colonne. Sauvegarde conseillee :
--   CREATE TABLE bak_past_due_since AS SELECT id, past_due_since FROM organizations WHERE past_due_since IS NOT NULL;
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v confirm_drop_past_due_since=yes -f 030_..._down.sql
\if :{?confirm_drop_past_due_since}
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE public.organizations DROP COLUMN IF EXISTS past_due_since;
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-030-organizations-past-due-since';
COMMIT;
\else
DO $$ BEGIN RAISE EXCEPTION '030 down refuse : passer -v confirm_drop_past_due_since=yes (voir en-tete)'; END $$;
\endif
