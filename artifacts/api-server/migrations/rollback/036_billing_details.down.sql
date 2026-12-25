-- Retour arriere de 036 : supprime pending_signups.billing_details et organizations.billing_details (perd les
-- informations de facturation saisies au paiement, copiees sur le Customer Stripe : l'adresse et le Tax ID restent chez
-- Stripe). Retirer d'abord le code qui lit / ecrit ces colonnes. Les comptes crees ne sont pas affectes.
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v confirm_drop_billing_details=yes -f 036_billing_details.down.sql
\if :{?confirm_drop_billing_details}
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE IF EXISTS public.pending_signups DROP COLUMN IF EXISTS billing_details;
ALTER TABLE IF EXISTS public.organizations DROP COLUMN IF EXISTS billing_details;
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-036-billing-details';
COMMIT;
\else
DO $$ BEGIN RAISE EXCEPTION '036 down refuse : passer -v confirm_drop_billing_details=yes (voir en-tete)'; END $$;
\endif
