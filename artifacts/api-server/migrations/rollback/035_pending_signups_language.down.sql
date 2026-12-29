-- Retour arriere de 035 : supprime pending_signups.language (perd la langue choisie des inscriptions EN COURS
-- d'activation ; retirer d'abord le code qui lit/ecrit la colonne). Les comptes crees ne sont pas affectes.
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v confirm_drop_pending_signups_language=yes -f 035_..._down.sql
\if :{?confirm_drop_pending_signups_language}
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE IF EXISTS public.pending_signups DROP COLUMN IF EXISTS language;
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-035-pending-signups-language';
COMMIT;
\else
DO $$ BEGIN RAISE EXCEPTION '035 down refuse : passer -v confirm_drop_pending_signups_language=yes (voir en-tete)'; END $$;
\endif
