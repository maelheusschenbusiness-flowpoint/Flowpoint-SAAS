-- Retour arriere de 032 : par defaut NE SUPPRIME RIEN. En production l'index
-- ai_usage_logs_org_idem_uidx PREEXISTAIT a 032 (il protege la facturation IA contre le double debit) :
-- le supprimer rouvrirait ce defaut. Ce script ne retire donc que la trace du registre, pour que 032
-- puisse etre rejouee. Pour supprimer reellement l'index (base ou 032 l'a cree, ex. staging) :
--   -v confirm_drop_index=yes   (l'index global init-ai-migration reste, l'unicite par cle seule demeure)
-- Les colonnes/tables de quarantaine ne sont jamais supprimees (elles tracent des lignes reelles).
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 [-v confirm_drop_index=yes] -f 032_..._down.sql
SET lock_timeout = '5s';
\if :{?confirm_drop_index}
DROP INDEX IF EXISTS public.ai_usage_logs_org_idem_uidx;
\endif
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-032-ai-usage-logs-idempotency-org-scope';
