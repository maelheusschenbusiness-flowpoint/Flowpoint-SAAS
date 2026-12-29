-- FlowPoint beta 2.0 — Supabase SQL Editor read-only fallback
-- Candidate: e0283ba178a04deac37f759e76920fe5087dd5fc
-- Run once on the verified PRODUCTION project, not the TEST project.
-- Single SELECT: no migration, no DDL, no data change, no credential output.
-- Export the single result row as CSV. Catalog = metadata, not client records.
-- If any query fails, stop; do not repair the database manually.
-- This is NOT a backup, nor a GO by itself. Compare to the 19/12 fixture,
-- explain differences, inspect warnings and verify a restorable backup first.
WITH
expected_migrations(migration_id, expected_checksum) AS (
  VALUES
    ('reconcile-029-organizations-billing-state-columns', '98287a535effe5322123cb1a2cacfb2bba71bf0c5d517fcfb056ffdae0024234'),
    ('reconcile-030-organizations-past-due-since', '42163106c5d8be494535086b74b044bb9e00cc040b5e7aeacb4a0a293adbd1a6'),
    ('reconcile-031-ai-credit-refunds', '210ae7c06ec24b21e044235c9906f72ad0a42421f1253b666f6ffff545834484'),
    ('reconcile-032-ai-usage-logs-idempotency-org-scope', '7d95614f663cbcfa7264c4d1fd15029875b01a9df680401609ce5fbef6adfdd4'),
    ('reconcile-033-sso-providers-provider-nullable', '521c8dd6b0b17503b806fea83f284967205eb43aa71701b306a4f2d138a7854f'),
    ('reconcile-034-organizations-owner-email-unique', '0bb0477df614eb48feb872686865ee726d08d405711ef64b8646e593fd2db8b7'),
    ('reconcile-035-pending-signups-language', '16aea939dee0a2c52e7dfda66fa4f582a9d7363d9443d278131e5300dd9ced0b'),
    ('reconcile-036-billing-details', '8366e0a4fc86d3727e2386d271dc391a84a17055fae9148dc5539a6be969dd6d')
),
required_columns(table_name, column_name) AS (
  VALUES ('organizations','id'), ('organizations','owner_email'),
    ('organizations','status'), ('organizations','subscription_status'),
    ('organizations','stripe_subscription_id'), ('ai_usage_logs','org_id'),
    ('ai_usage_logs','idempotency_key'), ('schema_migrations','migration_id'),
    ('funnel_events','etape')
),
actual_columns AS (
  SELECT table_name, column_name, data_type, is_nullable
  FROM information_schema.columns WHERE table_schema='public'
),
missing_columns AS (
  SELECT r.table_name || '.' || r.column_name AS item FROM required_columns r
  WHERE NOT EXISTS (SELECT 1 FROM actual_columns c
                    WHERE c.table_name=r.table_name AND c.column_name=r.column_name)
),
ledger AS (
  SELECT e.migration_id, CASE
    WHEN m.migration_id IS NULL THEN 'pending'
    WHEN to_jsonb(m)->>'checksum' IS NULL THEN 'checksum_missing'
    WHEN to_jsonb(m)->>'checksum'=e.expected_checksum THEN 'match'
    ELSE 'checksum_mismatch' END AS status
  FROM expected_migrations e
  LEFT JOIN public.schema_migrations m ON m.migration_id=e.migration_id
),
idx AS (
  SELECT i.indexrelid::regclass::text AS name, i.indisvalid, i.indisunique,
         pg_get_indexdef(i.indexrelid) AS definition
  FROM pg_index i
  WHERE i.indexrelid IN (to_regclass('public.ai_usage_logs_org_idem_uidx'),
                         to_regclass('public.organizations_owner_email_active_uniq'))
)
SELECT
  now() AS captured_at,
  jsonb_build_object(
    'candidate', 'e0283ba178a04deac37f759e76920fe5087dd5fc',
    'postgres_version', current_setting('server_version'),
    'role_bypasses_rls', COALESCE((SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user),false),
    'missing_required_columns', COALESCE((SELECT jsonb_agg(item ORDER BY item) FROM missing_columns),'[]'::jsonb),
    'organizations_id_type', (SELECT data_type FROM actual_columns WHERE table_name='organizations' AND column_name='id'),
    'organization_count', (SELECT count(*) FROM public.organizations),
    'past_due_without_date', (SELECT count(*) FROM public.organizations o
        WHERE subscription_status='past_due' AND to_jsonb(o)->>'past_due_since' IS NULL),
    'duplicate_owner_email_groups', (SELECT count(*) FROM (
        SELECT 1 FROM public.organizations WHERE owner_email IS NOT NULL AND owner_email<>'' AND status IS DISTINCT FROM 'deleted'
        GROUP BY lower(owner_email) HAVING count(*)>1) d),
    'duplicate_trimmed_owner_email_groups', (SELECT count(*) FROM (
        SELECT 1 FROM public.organizations WHERE owner_email IS NOT NULL AND btrim(owner_email)<>'' AND status IS DISTINCT FROM 'deleted'
        GROUP BY lower(btrim(owner_email)) HAVING count(*)>1) d),
    'duplicate_ai_idempotency_groups', (SELECT count(*) FROM (
        SELECT 1 FROM public.ai_usage_logs WHERE idempotency_key IS NOT NULL
        GROUP BY org_id,idempotency_key HAVING count(*)>1) d),
    'unknown_funnel_steps', (SELECT count(*) FROM public.funnel_events WHERE etape NOT IN (
        'landing_vue','tarifs_vus','cta_clique','signup_started','signup_form_engaged',
        'signup_submitted','signup_failed','signup_form_completed','checkout_started','checkout_completed','checkout_payment_failed',
        'trial_activated','trial_expired','subscription_activated','payment_succeeded','payment_failed')),
    'long_transactions', (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
        AND state<>'idle' AND pid<>pg_backend_pid() AND xact_start < now()-interval '1 minute'),
    'target_indexes', COALESCE((SELECT jsonb_agg(to_jsonb(idx) ORDER BY name) FROM idx),'[]'::jsonb),
    'migration_checks', COALESCE((SELECT jsonb_object_agg(migration_id,status) FROM ledger),'{}'::jsonb)
  ) AS checks,
  jsonb_build_object(
    'tables', COALESCE((SELECT jsonb_object_agg(tablename,''::text) FROM pg_tables WHERE schemaname='public'),'{}'::jsonb),
    'columns', COALESCE((SELECT jsonb_object_agg(table_name||'.'||column_name,data_type||'|'||is_nullable) FROM actual_columns),'{}'::jsonb),
    'indexes', COALESCE((SELECT jsonb_object_agg(indexname,indexdef) FROM pg_indexes WHERE schemaname='public'),'{}'::jsonb),
    'constraints', COALESCE((SELECT jsonb_object_agg(c.conrelid::regclass::text||'.'||c.conname,pg_get_constraintdef(c.oid))
        FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public'),'{}'::jsonb),
    'policies', COALESCE((SELECT jsonb_object_agg(tablename||'.'||policyname,cmd||'|'||COALESCE(qual,'')||'|'||COALESCE(with_check,''))
        FROM pg_policies WHERE schemaname='public'),'{}'::jsonb),
    'rls_flags', COALESCE((SELECT jsonb_object_agg(c.relname,jsonb_build_object('enabled',c.relrowsecurity,'forced',c.relforcerowsecurity))
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')),'{}'::jsonb)
  ) AS schema_catalog;
