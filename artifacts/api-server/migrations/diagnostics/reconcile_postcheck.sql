-- reconcile_postcheck.sql  —  LECTURE SEULE, sans donnee personnelle.
-- A lancer apres l'application des migrations 029-034. Usage : psql "$DATABASE_URL" -X -f ...
SET default_transaction_read_only = on;
SELECT migration_id, executed_at, left(checksum, 12) AS checksum
  FROM schema_migrations WHERE migration_id LIKE 'reconcile-%' ORDER BY migration_id;
SELECT 'colonnes_organizations' AS controle, column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_schema='public' AND table_name='organizations'
   AND column_name IN ('last_subscription_event_at','current_period_end','cancel_at_period_end','cancel_at','past_due_since')
 ORDER BY column_name;
SELECT 'ai_credit_refunds' AS controle, to_regclass('public.ai_credit_refunds') IS NOT NULL AS existe,
       (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.ai_credit_refunds')) AS rls,
       (SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename='ai_credit_refunds') AS politiques;
SELECT 'index' AS controle, c.relname, i.indisvalid AS valide, i.indisunique AS unique_
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
 WHERE c.relname IN ('organizations_owner_email_active_uniq','ai_usage_logs_org_idem_uidx');
SELECT 'sso_providers.provider_nullable' AS controle,
       (SELECT is_nullable FROM information_schema.columns
         WHERE table_schema='public' AND table_name='sso_providers' AND column_name='provider') AS is_nullable;
SELECT 'lignes' AS controle, (SELECT count(*) FROM organizations) AS organizations,
       (SELECT count(*) FROM ai_usage_logs) AS ai_usage_logs;
