-- Retour arriere de 029. NE SUPPRIME QUE `last_subscription_event_at`, seule colonne de 029 absente de la
-- production avant l'application. Les autres colonnes (current_period_end, cancel_at_period_end, cancel_at,
-- addons, pending_plan*, owner_*_name, website) sont VOLONTAIREMENT conservees : elles preexistaient en
-- production et sont lues par le code Flowpoint actuel (la supprimer casserait loadOrgData et le webhook).
-- Perte : le filigrane des evenements Stripe (les evenements anciens ne seront plus ecartes tant que le
-- code du lot 2 qui l'utilise est deploye : retirer ce code AVANT d'executer ce script).
-- Garde-fou : -v confirm_drop_watermark=yes
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v confirm_drop_watermark=yes -f 029_..._down.sql
\if :{?confirm_drop_watermark}
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE public.organizations DROP COLUMN IF EXISTS last_subscription_event_at;
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-029-organizations-billing-state-columns';
COMMIT;
\else
DO $$ BEGIN RAISE EXCEPTION '029 down refuse : passer -v confirm_drop_watermark=yes (voir en-tete)'; END $$;
\endif
