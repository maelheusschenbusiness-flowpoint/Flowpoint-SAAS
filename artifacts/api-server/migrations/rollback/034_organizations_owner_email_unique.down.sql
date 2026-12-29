-- Retour arriere de 034 : supprime l'index unique partiel. Ne touche a aucune donnee.
-- Reversible, idempotent, sans verrou bloquant (DROP INDEX CONCURRENTLY, hors transaction).
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f 034_..._down.sql
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS public.organizations_owner_email_active_uniq;
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-034-organizations-owner-email-unique';
