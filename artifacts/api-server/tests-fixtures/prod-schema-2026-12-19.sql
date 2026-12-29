-- FlowPoint production : schema logique (genere en lecture seule le 2026-12-19, avant deploiement 67101007)
SET client_min_messages=warning;

-- ===== extensions =====
CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ===== sequences =====
CREATE SEQUENCE public.funnel_events_id_seq AS bigint START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1;
CREATE SEQUENCE public.google_tokens_id_seq AS bigint START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1;
CREATE SEQUENCE public.schema_migrations_id_seq AS integer START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1;
CREATE SEQUENCE public.github_connections_id_seq AS bigint START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1;
CREATE SEQUENCE public.seo_forecasts_id_seq AS bigint START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1;
CREATE SEQUENCE public.usage_events_id_seq AS bigint START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1;
CREATE SEQUENCE public.billing_events_id_seq AS integer START 1 INCREMENT 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1;

-- ===== functions =====
CREATE OR REPLACE FUNCTION public.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  insert into public.users (id, email, created_at)
  values (new.id, new.email, now())
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$function$
;

-- ===== tables =====
CREATE TABLE public.activity_logs (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  type text NOT NULL DEFAULT 'misc'::text,
  label text NOT NULL DEFAULT ''::text,
  target_id text,
  target_type text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  action_key text,
  action_params jsonb,
  user_id text,
  user_name text
);

CREATE TABLE public.agency_customer_portals (
  id text NOT NULL,
  org_id text NOT NULL,
  token_hash text NOT NULL,
  client_name text NOT NULL,
  report_ids jsonb NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  revoked_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  created_by text
);

CREATE TABLE public.agency_portfolio_priority_settings (
  org_id text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{"priorityWeights": {}}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.agency_report_schedule_runs (
  id text NOT NULL,
  schedule_id text NOT NULL,
  org_id text NOT NULL,
  slot text NOT NULL,
  status text NOT NULL DEFAULT 'running'::text,
  report_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  error text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.agency_report_schedules (
  id text NOT NULL,
  org_id text NOT NULL,
  client_name text NOT NULL,
  recipient_email text NOT NULL,
  audit_ids jsonb NOT NULL,
  cron_expression text NOT NULL,
  timezone text NOT NULL DEFAULT 'UTC'::text,
  enabled boolean NOT NULL DEFAULT true,
  last_run_at timestamp with time zone,
  last_status text,
  last_error text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_action_logs (
  id text NOT NULL,
  org_id text NOT NULL,
  user_id text NOT NULL,
  conversation_id text,
  message_id text,
  proposal_id text,
  provider text,
  model text,
  tool text NOT NULL,
  args jsonb,
  confirmation_level text,
  result text NOT NULL DEFAULT 'pending'::text,
  error text,
  undo_snapshot jsonb,
  undone_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  version_after text
);

CREATE TABLE public.ai_action_proposals (
  id text NOT NULL,
  org_id text NOT NULL,
  user_id text NOT NULL,
  conversation_id text NOT NULL,
  message_id text,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  resource_version text,
  status text NOT NULL DEFAULT 'proposed'::text,
  provider text,
  model text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone NOT NULL
);

CREATE TABLE public.ai_alerts (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  alert_type text NOT NULL,
  message text NOT NULL,
  threshold integer,
  current_value integer,
  triggered_at timestamp with time zone NOT NULL DEFAULT now(),
  resolved_at timestamp with time zone,
  metadata jsonb
);

CREATE TABLE public.ai_autopilot_grants (
  org_id text NOT NULL,
  tool_name text NOT NULL,
  granted_by text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_chat_history (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  user_id text,
  role text NOT NULL DEFAULT 'user'::text,
  content text NOT NULL DEFAULT ''::text,
  feature text,
  model text,
  tokens_used integer,
  conversation_id text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_credit_purchases (
  id text NOT NULL,
  org_id uuid,
  user_id uuid,
  credits_added integer,
  stripe_session_id text,
  created_at timestamp with time zone DEFAULT now(),
  pack text NOT NULL DEFAULT ''::text,
  credits integer NOT NULL DEFAULT 0,
  amount_eur_cents integer NOT NULL DEFAULT 0,
  stripe_payment_intent text
);

CREATE TABLE public.ai_generated_missions (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  profile_id text,
  title text NOT NULL,
  description text,
  category text NOT NULL DEFAULT 'seo'::text,
  priority integer NOT NULL DEFAULT 5,
  estimated_impact text,
  estimated_effort text,
  status text NOT NULL DEFAULT 'pending'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  completed_at timestamp with time zone
);

CREATE TABLE public.ai_market_reports (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  title text NOT NULL,
  summary text NOT NULL DEFAULT ''::text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text,
  generated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_monthly_usage (
  id text NOT NULL,
  org_id uuid,
  user_id uuid,
  month text,
  credits_used integer DEFAULT 0,
  estimated_cost numeric(10,4) DEFAULT 0,
  created_at timestamp with time zone DEFAULT now(),
  cost_eur real NOT NULL DEFAULT 0,
  tokens_used integer NOT NULL DEFAULT 0,
  reset_at timestamp with time zone,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  request_count integer NOT NULL DEFAULT 0,
  credits_limit integer NOT NULL DEFAULT 100000,
  credits_extra integer NOT NULL DEFAULT 0
);

CREATE TABLE public.ai_rate_limit_windows (
  org_id text NOT NULL,
  bucket text NOT NULL,
  window_start timestamp with time zone NOT NULL DEFAULT now(),
  request_count integer NOT NULL DEFAULT 0,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_recommendations (
  id text NOT NULL DEFAULT ('rec_'::text || (gen_random_uuid())::text),
  org_id text NOT NULL,
  type text NOT NULL DEFAULT 'general'::text,
  title text NOT NULL,
  description text,
  priority integer NOT NULL DEFAULT 5,
  status text NOT NULL DEFAULT 'active'::text,
  source text DEFAULT 'ai'::text,
  metadata jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone
);

CREATE TABLE public.ai_setup_logs (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  session_id text,
  step text NOT NULL,
  message text,
  level text NOT NULL DEFAULT 'info'::text,
  metadata jsonb,
  logged_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_usage_logs (
  id text NOT NULL,
  org_id uuid,
  user_id text,
  model text,
  feature text,
  credits_used integer DEFAULT 0,
  estimated_cost numeric(10,4) DEFAULT 0,
  created_at timestamp with time zone DEFAULT now(),
  provider text,
  cached_tokens integer NOT NULL DEFAULT 0,
  real_cost_eur real NOT NULL DEFAULT 0,
  credits_debited integer NOT NULL DEFAULT 0,
  duration_ms integer NOT NULL DEFAULT 0,
  cost_eur real NOT NULL DEFAULT 0,
  tokens_in integer NOT NULL DEFAULT 0,
  tokens_out integer NOT NULL DEFAULT 0,
  latency_ms integer NOT NULL DEFAULT 0,
  success boolean NOT NULL DEFAULT true,
  metadata jsonb,
  idempotency_key text,
  idempotency_key_quarantined text
);

CREATE TABLE public.ai_usage_logs_idempotency_quarantine (
  log_id text NOT NULL,
  org_id text NOT NULL,
  idempotency_key text NOT NULL,
  kept_log_id text NOT NULL,
  group_size integer NOT NULL,
  quarantined_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_usage_pending_writes (
  id text NOT NULL,
  request_id text NOT NULL,
  org_id text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  next_retry_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ai_workspace_profiles (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  session_id text,
  business_name text,
  niche text,
  location text,
  goals jsonb,
  competitors jsonb,
  stack jsonb,
  priorities jsonb,
  generated_roadmap jsonb,
  generated_strategy text,
  seo_score integer,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.alert_events (
  id text NOT NULL,
  rule_id text NOT NULL DEFAULT ''::text,
  rule_name text NOT NULL DEFAULT ''::text,
  type text NOT NULL DEFAULT 'seo_score'::text,
  metric_value real,
  threshold real,
  operator text,
  severity text NOT NULL DEFAULT 'warning'::text,
  message text NOT NULL DEFAULT ''::text,
  site_url text NOT NULL DEFAULT ''::text,
  read_at timestamp without time zone,
  resolved_at timestamp without time zone,
  triggered_at timestamp without time zone NOT NULL DEFAULT now(),
  org_id text NOT NULL DEFAULT 'default'::text,
  monitor_id text NOT NULL DEFAULT ''::text,
  status text NOT NULL DEFAULT 'open'::text,
  dedupe_key text
);

CREATE TABLE public.alert_rules (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL DEFAULT ''::text,
  type text NOT NULL DEFAULT 'seo_score'::text,
  operator text,
  threshold real,
  duration_min integer NOT NULL DEFAULT 0,
  channels jsonb NOT NULL DEFAULT '["email"]'::jsonb,
  site_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.audit_schedules (
  id text NOT NULL,
  url text NOT NULL,
  frequency text NOT NULL DEFAULT 'weekly'::text,
  next_run timestamp without time zone,
  last_run timestamp without time zone,
  enabled boolean NOT NULL DEFAULT true,
  org_id text NOT NULL DEFAULT 'default'::text,
  created_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.audit_trail (
  id text NOT NULL,
  org_id text NOT NULL,
  user_id text,
  action text NOT NULL,
  target_id text,
  target_type text,
  ip_address text,
  user_agent text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  severity text NOT NULL DEFAULT 'info'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.audits (
  id text NOT NULL,
  url text NOT NULL,
  score integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'processing'::text,
  speed integer NOT NULL DEFAULT 0,
  date text NOT NULL DEFAULT ''::text,
  issues integer NOT NULL DEFAULT 0,
  origin text DEFAULT 'manual'::text,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL DEFAULT ''::text,
  notes text NOT NULL DEFAULT ''::text,
  created_by text
);

CREATE TABLE public.automation_integrations (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  provider text NOT NULL DEFAULT 'custom'::text,
  name text NOT NULL DEFAULT ''::text,
  status text NOT NULL DEFAULT 'disconnected'::text,
  endpoint_url text,
  secret_key text,
  headers jsonb DEFAULT '{}'::jsonb,
  timeout_ms integer DEFAULT 30000,
  max_retries integer DEFAULT 3,
  retry_enabled boolean DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  type text NOT NULL DEFAULT 'outgoing'::text,
  platform text NOT NULL DEFAULT 'custom'::text,
  events jsonb NOT NULL DEFAULT '[]'::jsonb,
  active boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  success_count integer DEFAULT 0,
  failure_count integer DEFAULT 0,
  last_triggered timestamp without time zone
);

CREATE TABLE public.automation_logs (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  integration_id text,
  level text NOT NULL DEFAULT 'info'::text,
  message text,
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  run_id text
);

CREATE TABLE public.automation_runs (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  integration_id text,
  status text NOT NULL DEFAULT 'pending'::text,
  event_type text,
  payload jsonb,
  triggered_at timestamp with time zone NOT NULL DEFAULT now(),
  finished_at timestamp with time zone,
  error text,
  output jsonb,
  attempt integer NOT NULL DEFAULT 1,
  data jsonb DEFAULT '{}'::jsonb,
  http_status integer
);

CREATE TABLE public.automation_templates (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL DEFAULT ''::text,
  description text,
  platform text NOT NULL DEFAULT 'custom'::text,
  category text NOT NULL DEFAULT 'general'::text,
  trigger_event text NOT NULL DEFAULT ''::text,
  action_type text NOT NULL DEFAULT ''::text,
  config_template jsonb DEFAULT '{}'::jsonb,
  icon text DEFAULT '⚡'::text,
  color text DEFAULT '#2563EB'::text,
  popularity integer DEFAULT 0,
  plan_required text DEFAULT 'Standard'::text,
  active boolean DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.automation_workflows (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  icon text,
  description text,
  trigger_type text NOT NULL DEFAULT 'manual'::text,
  trigger_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  runs_count integer NOT NULL DEFAULT 0,
  category text DEFAULT 'general'::text,
  updated_at timestamp with time zone DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  last_run_at timestamp without time zone
);

CREATE TABLE public.behavior_events (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  session_id text NOT NULL DEFAULT ''::text,
  site_url text NOT NULL DEFAULT ''::text,
  page text NOT NULL DEFAULT '/'::text,
  event_type text NOT NULL DEFAULT ''::text,
  element text,
  x_pos integer,
  y_pos integer,
  scroll_depth integer,
  time_on_page integer,
  metadata jsonb,
  created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.behavior_insights (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  site_url text NOT NULL DEFAULT ''::text,
  insight_type text NOT NULL DEFAULT ''::text,
  severity text NOT NULL DEFAULT 'medium'::text,
  title text NOT NULL DEFAULT ''::text,
  description text NOT NULL DEFAULT ''::text,
  affected_pages jsonb DEFAULT '[]'::jsonb,
  estimated_impact text,
  ai_suggestion text,
  status text NOT NULL DEFAULT 'open'::text,
  created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.behavior_nonces (
  site_url text NOT NULL,
  nonce text NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

CREATE TABLE public.behavior_sessions (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  site_url text NOT NULL DEFAULT ''::text,
  user_agent text,
  device_type text DEFAULT 'desktop'::text,
  country text,
  page_views integer NOT NULL DEFAULT 1,
  bounce boolean NOT NULL DEFAULT true,
  engagement_score integer NOT NULL DEFAULT 0,
  rage_clicks integer NOT NULL DEFAULT 0,
  exit_page text,
  started_at timestamp with time zone,
  ended_at timestamp with time zone
);

CREATE TABLE public.behavior_site_tokens (
  token_hash text NOT NULL,
  site_url text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  created_at timestamp with time zone DEFAULT now(),
  last_used_at timestamp with time zone
);

CREATE TABLE public.billing_events (
  id integer NOT NULL DEFAULT nextval('billing_events_id_seq'::regclass),
  org_id text NOT NULL DEFAULT '_system_'::text,
  type text NOT NULL DEFAULT ''::text,
  stripe_event_id text,
  amount integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'eur'::text,
  metadata jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.bs_monitor_ownership (
  bs_id text NOT NULL,
  org_id text NOT NULL,
  claimed_via text NOT NULL,
  claimed_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.calendar_events (
  id text NOT NULL,
  title text NOT NULL,
  site text NOT NULL DEFAULT ''::text,
  type text NOT NULL DEFAULT 'Autre'::text,
  date text NOT NULL DEFAULT ''::text,
  start_time text NOT NULL DEFAULT ''::text,
  duration integer NOT NULL DEFAULT 60,
  notes text NOT NULL DEFAULT ''::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  priority text NOT NULL DEFAULT 'normal'::text,
  color text NOT NULL DEFAULT ''::text,
  reminder integer NOT NULL DEFAULT 0,
  linked_mission_id text,
  client_name text NOT NULL DEFAULT ''::text,
  rrule text,
  series_id text
);

CREATE TABLE public.checkout_post_tokens (
  token_hash text NOT NULL,
  stripe_session_id text NOT NULL,
  stripe_event_id text,
  org_id text NOT NULL,
  email text NOT NULL,
  pre_register_token text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone NOT NULL DEFAULT (now() + '00:15:00'::interval)
);

CREATE TABLE public.checkout_subscription_claims (
  attempt_key text NOT NULL,
  intent_id text NOT NULL,
  plan text NOT NULL DEFAULT ''::text,
  price_id text NOT NULL DEFAULT ''::text,
  org_ref text,
  subscription_id text,
  attempts integer NOT NULL DEFAULT 1,
  claimed_at timestamp with time zone NOT NULL DEFAULT now(),
  claim_expires_at timestamp with time zone NOT NULL DEFAULT now(),
  settled_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.competitor_analysis (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  competitor_id text NOT NULL,
  url_fetched text NOT NULL DEFAULT ''::text,
  value_prop text NOT NULL DEFAULT 'Non déterminé'::text,
  target_audience text NOT NULL DEFAULT 'Non déterminé'::text,
  products text NOT NULL DEFAULT 'Non déterminé'::text,
  arguments jsonb NOT NULL DEFAULT '[]'::jsonb,
  differentiators jsonb NOT NULL DEFAULT '[]'::jsonb,
  features jsonb NOT NULL DEFAULT '[]'::jsonb,
  plans jsonb NOT NULL DEFAULT '[]'::jsonb,
  pricing text NOT NULL DEFAULT 'Non déterminé'::text,
  trial text NOT NULL DEFAULT 'Non déterminé'::text,
  ctas jsonb NOT NULL DEFAULT '[]'::jsonb,
  strengths jsonb NOT NULL DEFAULT '[]'::jsonb,
  weaknesses jsonb NOT NULL DEFAULT '[]'::jsonb,
  advantages jsonb NOT NULL DEFAULT '[]'::jsonb,
  disadvantages jsonb NOT NULL DEFAULT '[]'::jsonb,
  differentiating jsonb NOT NULL DEFAULT '[]'::jsonb,
  you_better jsonb NOT NULL DEFAULT '[]'::jsonb,
  they_better jsonb NOT NULL DEFAULT '[]'::jsonb,
  opportunities jsonb NOT NULL DEFAULT '[]'::jsonb,
  feature_matrix jsonb NOT NULL DEFAULT '[]'::jsonb,
  sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  snapshot_hash text NOT NULL DEFAULT ''::text,
  changes_detected jsonb NOT NULL DEFAULT '[]'::jsonb,
  pages_fetched integer NOT NULL DEFAULT 0,
  ai_available boolean NOT NULL DEFAULT false,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  updated_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.competitor_map_results (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  keyword text NOT NULL,
  location text NOT NULL,
  place_id text NOT NULL,
  name text NOT NULL,
  address text,
  category text,
  rating real,
  review_count integer NOT NULL DEFAULT 0,
  rank integer,
  photo_url text,
  authority_score integer NOT NULL DEFAULT 0,
  source text NOT NULL DEFAULT 'dataforseo_maps'::text,
  fetched_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.competitor_movements (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  competitor text NOT NULL,
  type text NOT NULL DEFAULT 'ranking_gain'::text,
  description text,
  detected_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.competitor_rankings (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  competitor_domain text NOT NULL,
  keyword text,
  "position" integer,
  url text,
  checked_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.competitors (
  id text NOT NULL,
  name text NOT NULL,
  url text NOT NULL,
  domain_rating integer NOT NULL DEFAULT 0,
  keywords integer NOT NULL DEFAULT 0,
  traffic integer NOT NULL DEFAULT 0,
  threat_level text NOT NULL DEFAULT 'low'::text,
  delta integer DEFAULT 0,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  org_id text NOT NULL DEFAULT 'default'::text,
  data_status text NOT NULL DEFAULT 'unavailable'::text,
  data_provider text,
  provider_model text,
  data_fetched_at timestamp without time zone,
  data_error text
);

CREATE TABLE public.connectors (
  id text NOT NULL,
  provider text NOT NULL,
  status text NOT NULL DEFAULT 'disconnected'::text,
  connected boolean NOT NULL DEFAULT false,
  access_token text,
  refresh_token text,
  webhook_secret text,
  config text DEFAULT '{}'::text,
  last_sync text,
  sync_status text DEFAULT 'idle'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  org_id text NOT NULL DEFAULT 'default'::text
);

CREATE TABLE public.conversion_event_outbox (
  event_id text NOT NULL,
  stage text NOT NULL,
  source text NOT NULL,
  fp_lid text,
  occurred_at timestamp with time zone NOT NULL,
  status text NOT NULL DEFAULT 'pending'::text,
  attempts integer NOT NULL DEFAULT 0,
  last_status text,
  next_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  closed_at timestamp with time zone,
  rejets_400 integer NOT NULL DEFAULT 0
);

CREATE TABLE public.conversion_opportunity_settings (
  org_id text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.crm_contacts (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  provider text NOT NULL DEFAULT ''::text,
  external_id text NOT NULL DEFAULT ''::text,
  name text,
  email text,
  phone text,
  status text,
  source text,
  external_updated_at text,
  synced_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.crm_field_mappings (
  id text NOT NULL,
  crm_integration_id text NOT NULL,
  entity_type text NOT NULL,
  flowpoint_field text NOT NULL,
  crm_field text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  org_id text NOT NULL DEFAULT 'default'::text
);

CREATE TABLE public.crm_integrations (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  provider text NOT NULL DEFAULT ''::text,
  name text,
  status text NOT NULL DEFAULT 'active'::text,
  access_token text,
  refresh_token text,
  token_expires_at timestamp with time zone,
  portal_id text,
  scope text,
  instance_url text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_sync_at timestamp with time zone,
  last_sync_status text,
  synced_contacts integer NOT NULL DEFAULT 0,
  connected_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.crm_oauth_states (
  state_hash text NOT NULL,
  org_id text NOT NULL,
  provider text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.crm_sync_logs (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  crm_integration_id text,
  provider text,
  direction text NOT NULL DEFAULT 'import'::text,
  entity_type text,
  status text NOT NULL DEFAULT 'pending'::text,
  count integer NOT NULL DEFAULT 0,
  records_processed integer NOT NULL DEFAULT 0,
  records_created integer NOT NULL DEFAULT 0,
  records_updated integer NOT NULL DEFAULT 0,
  records_failed integer NOT NULL DEFAULT 0,
  duration_ms integer,
  error text,
  started_at timestamp with time zone NOT NULL DEFAULT now(),
  completed_at timestamp with time zone
);

CREATE TABLE public.crm_webhook_events (
  provider text NOT NULL,
  event_id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  received_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.cro_experiments (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  site_url text NOT NULL DEFAULT ''::text,
  page text NOT NULL DEFAULT '/'::text,
  name text NOT NULL DEFAULT ''::text,
  hypothesis text,
  variant_a jsonb DEFAULT '{}'::jsonb,
  variant_b jsonb DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'draft'::text,
  winner text,
  conversion_a real,
  conversion_b real,
  confidence real,
  started_at timestamp with time zone,
  ended_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.cro_recommendations (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  site_url text NOT NULL,
  page text NOT NULL,
  type text NOT NULL,
  priority text NOT NULL DEFAULT 'medium'::text,
  title text NOT NULL,
  description text,
  implementation text,
  estimated_uplift real DEFAULT 0,
  status text NOT NULL DEFAULT 'pending'::text,
  ai_generated boolean DEFAULT false,
  source text DEFAULT 'rules'::text,
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.custom_dashboards (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  description text NOT NULL DEFAULT ''::text,
  widgets jsonb NOT NULL DEFAULT '[]'::jsonb,
  icon text NOT NULL DEFAULT '📊'::text,
  color text NOT NULL DEFAULT '#2563EB'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.custom_domains (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  domain text NOT NULL DEFAULT ''::text,
  status text NOT NULL DEFAULT 'pending_dns'::text,
  ssl_active boolean NOT NULL DEFAULT false,
  verification_token text,
  verified_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.dataforseo_quota (
  org_id text NOT NULL DEFAULT 'default'::text,
  date date NOT NULL DEFAULT CURRENT_DATE,
  requests_used integer NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.funnel_events (
  id bigint NOT NULL DEFAULT nextval('funnel_events_id_seq'::regclass),
  etape text NOT NULL,
  visiteur_id text,
  org_ref text,
  plan text,
  source text,
  cle_idempotence text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  utm_source text,
  utm_medium text,
  utm_campaign text
);

CREATE TABLE public.funnel_steps (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  funnel_id uuid NOT NULL,
  "position" integer NOT NULL,
  name text NOT NULL,
  event_name text,
  page_path_match_type text,
  page_path_value text,
  parameter_filters jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  page_location_match_type text,
  page_location_value text
);

CREATE TABLE public.funnels (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  site_url text NOT NULL,
  name text NOT NULL,
  description text,
  ga4_property_id text,
  is_open_funnel boolean NOT NULL DEFAULT false,
  lookback_days integer NOT NULL DEFAULT 30,
  breakdown_dimension text,
  created_by text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ga4_properties (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  account_id text,
  property_id text NOT NULL DEFAULT ''::text,
  property_name text,
  is_active boolean NOT NULL DEFAULT true,
  website_url text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gbp_locations (
  id text NOT NULL,
  org_id text NOT NULL,
  account_id text NOT NULL,
  name text,
  address text,
  city text,
  postal_code text,
  country text,
  latitude numeric(10,7),
  longitude numeric(10,7),
  raw_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  synced_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gbp_media_assets (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  location_id text,
  url text NOT NULL DEFAULT ''::text,
  media_type text NOT NULL DEFAULT 'PHOTO'::text,
  filename text,
  size_bytes integer,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gbp_performance_settings (
  org_id text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{"goals": {}, "locationId": null, "periodDays": 30, "alertDropPercent": 20}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gbp_post_queue (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  post_id text NOT NULL,
  scheduled_for timestamp with time zone,
  status text NOT NULL DEFAULT 'pending'::text,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gbp_posts (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  location_id text,
  location_name text,
  post_type text NOT NULL DEFAULT 'STANDARD'::text,
  title text,
  content text NOT NULL DEFAULT ''::text,
  cta_type text,
  cta_url text,
  media_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  event_title text,
  event_start timestamp with time zone,
  event_end timestamp with time zone,
  offer_code text,
  status text NOT NULL DEFAULT 'draft'::text,
  scheduled_at timestamp with time zone,
  published_at timestamp with time zone,
  seo_keywords jsonb NOT NULL DEFAULT '[]'::jsonb,
  ai_generated boolean NOT NULL DEFAULT false,
  views integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  calls integer NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  offer_terms text,
  approved_at timestamp with time zone,
  google_post_id text,
  generation_options jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error_code text,
  last_error_message text
);

CREATE TABLE public.github_connections (
  id bigint NOT NULL DEFAULT nextval('github_connections_id_seq'::regclass),
  org_id text NOT NULL DEFAULT 'default'::text,
  github_user_id bigint NOT NULL DEFAULT 0,
  login text,
  name text,
  email text,
  avatar_url text,
  access_token text,
  scope text,
  connected_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone
);

CREATE TABLE public.google_accounts (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  google_id text,
  email text,
  access_token text,
  refresh_token text,
  token_expiry timestamp with time zone,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  connected_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone
);

CREATE TABLE public.google_locations (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  location_id text,
  name text NOT NULL DEFAULT ''::text,
  primary_category text,
  rating real,
  reviews_count integer NOT NULL DEFAULT 0,
  phone text,
  website text,
  lat real,
  lng real,
  raw_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_sync_at timestamp with time zone
);

CREATE TABLE public.google_oauth_states (
  state text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.google_product_connections (
  org_id text NOT NULL,
  product text NOT NULL,
  connected boolean NOT NULL DEFAULT true,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.google_reviews (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  location_id text,
  review_id text NOT NULL DEFAULT ''::text,
  reviewer_name text,
  reviewer_photo text,
  rating integer,
  comment text,
  create_time text,
  update_time text,
  owner_reply text,
  reply_comment text,
  reply_updated_at timestamp with time zone
);

CREATE TABLE public.google_tokens (
  id bigint NOT NULL DEFAULT nextval('google_tokens_id_seq'::regclass),
  org_id text NOT NULL,
  account_id text NOT NULL,
  access_token text,
  refresh_token text,
  expires_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.growth_objectives (
  id text NOT NULL,
  org_id text NOT NULL,
  label text NOT NULL,
  target numeric NOT NULL DEFAULT 0,
  unit text NOT NULL DEFAULT ''::text,
  deadline text NOT NULL DEFAULT ''::text,
  next_action text NOT NULL DEFAULT ''::text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gsc_keyword_data (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  keyword text NOT NULL DEFAULT ''::text,
  date text NOT NULL DEFAULT ''::text,
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  ctr real NOT NULL DEFAULT 0,
  "position" real NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gsc_page_data (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  page text NOT NULL DEFAULT ''::text,
  date text NOT NULL DEFAULT ''::text,
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  ctr real NOT NULL DEFAULT 0,
  "position" real NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.gsc_sites (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  site_url text NOT NULL DEFAULT ''::text,
  display_name text,
  permission_level text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.incoming_webhooks (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  token text NOT NULL,
  source text NOT NULL DEFAULT 'custom'::text,
  action text NOT NULL DEFAULT 'create_mission'::text,
  action_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  active boolean NOT NULL DEFAULT true,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.industry_signals (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  type text NOT NULL DEFAULT 'trend'::text,
  title text NOT NULL,
  description text,
  severity text NOT NULL DEFAULT 'info'::text,
  expires_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.keyword_clusters (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  description text,
  intent text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  keywords jsonb,
  keyword_count integer DEFAULT 0,
  avg_position real,
  avg_volume integer DEFAULT 0,
  avg_difficulty integer DEFAULT 0,
  total_volume integer DEFAULT 0,
  ai_summary text,
  color text DEFAULT '#2563EB'::text,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.keyword_history (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  keyword_id text NOT NULL,
  "position" integer,
  search_volume integer DEFAULT 0,
  recorded_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.keyword_opportunities (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  type text DEFAULT 'ranking_gap'::text,
  keyword text,
  title text,
  description text,
  opportunity_score integer DEFAULT 0,
  search_volume integer DEFAULT 0,
  difficulty integer DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  cpc numeric DEFAULT 0,
  intent text,
  current_position integer,
  potential_position integer,
  estimated_traffic integer DEFAULT 0,
  ai_explanation text,
  status text DEFAULT 'new'::text,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.local_heatmaps (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  location_id text,
  name text,
  keyword text,
  center_lat real,
  center_lng real,
  lat real,
  lng real,
  radius_km real,
  grid_size integer NOT NULL DEFAULT 5,
  status text NOT NULL DEFAULT 'pending'::text,
  results jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.local_landing_opportunity_settings (
  org_id text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{"services": [], "locations": [], "maximumPosition": 30, "minimumImpressions": 10}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.local_opportunities (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  location_id text,
  keyword text,
  title text NOT NULL DEFAULT ''::text,
  description text,
  opportunity_type text NOT NULL DEFAULT 'general'::text,
  score integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open'::text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.local_pack_history (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  recorded_date date NOT NULL DEFAULT CURRENT_DATE,
  avg_position numeric(5,2),
  in_pack_count integer DEFAULT 0,
  keyword_count integer DEFAULT 0,
  source text NOT NULL DEFAULT 'dataforseo'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.local_presence_settings (
  org_id text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.local_seo_ranking_history (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  keyword text NOT NULL,
  location text NOT NULL,
  results jsonb NOT NULL DEFAULT '[]'::jsonb,
  searched_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.local_visibility_scores (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  location_id text,
  heatmap_id text,
  keyword text,
  score integer NOT NULL DEFAULT 0,
  avg_rank real,
  coverage real,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.login_audits (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  user_id text,
  email text,
  action text NOT NULL DEFAULT 'login'::text,
  method text,
  ip text,
  user_agent text,
  success boolean NOT NULL DEFAULT true,
  failure_reason text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.magic_link_tokens (
  token text NOT NULL,
  email text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  used boolean NOT NULL DEFAULT false,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.market_opportunities (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  type text DEFAULT 'content_gap'::text,
  title text NOT NULL,
  description text,
  score integer DEFAULT 0,
  estimated_impact text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.market_trends (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  keyword text NOT NULL,
  category text,
  volume integer DEFAULT 0,
  growth integer DEFAULT 0,
  opportunity_score integer DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.member_activity_days (
  org_id text NOT NULL,
  user_id text NOT NULL,
  day date NOT NULL
);

CREATE TABLE public.mission_ai_logs (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  trigger text DEFAULT 'manual'::text,
  inserted integer DEFAULT 0,
  skipped integer DEFAULT 0,
  message text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.mission_history (
  id text NOT NULL,
  mission_id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  action text NOT NULL,
  from_status text,
  to_status text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.missions (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  title text NOT NULL,
  description text,
  category text DEFAULT 'seo'::text,
  type text DEFAULT 'manual'::text,
  priority text DEFAULT 'medium'::text,
  status text DEFAULT 'todo'::text,
  impact text,
  effort text,
  score integer DEFAULT 0,
  source_type text DEFAULT 'manual'::text,
  ai_explanation text,
  ai_action_steps jsonb DEFAULT '[]'::jsonb,
  steps jsonb DEFAULT '[]'::jsonb,
  due_date timestamp with time zone,
  completed_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  priority_score integer DEFAULT 50,
  source_data jsonb,
  estimated_traffic_impact numeric,
  estimated_revenue_impact numeric,
  estimated_seo_impact numeric,
  estimated_conversion_impact numeric,
  difficulty_score integer,
  business_impact_score integer,
  ai_quick_win boolean DEFAULT false,
  ai_reasoning text,
  ai_summary text,
  dismissed_at timestamp with time zone,
  last_refreshed_at timestamp with time zone,
  source_url text,
  source_audit_id text,
  assigned_to text,
  history jsonb DEFAULT '[]'::jsonb,
  created_by text
);

CREATE TABLE public.monitor_checks (
  id text NOT NULL,
  monitor_id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  checked_at bigint NOT NULL,
  ok boolean NOT NULL,
  latency integer DEFAULT 0,
  status_code integer,
  error text
);

CREATE TABLE public.monitor_incidents (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id text DEFAULT 'default'::text,
  title text,
  severity text,
  started_at timestamp with time zone DEFAULT now(),
  resolved_at timestamp with time zone,
  monitor_id text NOT NULL DEFAULT ''::text,
  duration_s integer,
  error text
);

CREATE TABLE public.monitor_logs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid,
  monitor_name text,
  status text,
  response_time integer,
  checked_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.monitors (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  url text NOT NULL,
  status text NOT NULL DEFAULT 'up'::text,
  uptime real NOT NULL DEFAULT 100,
  latency integer,
  last_check text,
  alert_email text NOT NULL DEFAULT ''::text,
  alert_phone text NOT NULL DEFAULT ''::text,
  is_critical boolean NOT NULL DEFAULT false,
  frequency text NOT NULL DEFAULT '5min'::text,
  last_alert_sent bigint,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  updated_at timestamp without time zone NOT NULL DEFAULT now(),
  enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE public.my_table (
  id uuid NOT NULL DEFAULT uuid_generate_v4(),
  user_id uuid,
  analyses_count integer DEFAULT 0
);

CREATE TABLE public.notifications (
  id text NOT NULL,
  type text NOT NULL DEFAULT 'info'::text,
  title text NOT NULL,
  message text NOT NULL,
  read boolean NOT NULL DEFAULT false,
  link text,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  org_id text NOT NULL DEFAULT 'default'::text,
  recipient_id text
);

CREATE TABLE public.oauth_connections (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid,
  provider text,
  access_token text,
  refresh_token text,
  expires_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.onboarding_sessions (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  user_id text NOT NULL DEFAULT 'demo'::text,
  status text NOT NULL DEFAULT 'in_progress'::text,
  site_url text,
  business_name text,
  niche text,
  location text,
  company_size text,
  activity_type text,
  started_at timestamp with time zone NOT NULL DEFAULT now(),
  completed_at timestamp with time zone,
  metadata jsonb
);

CREATE TABLE public.org_addons (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid,
  addon_key text NOT NULL,
  active boolean DEFAULT true,
  stripe_subscription_id text,
  created_at timestamp with time zone DEFAULT now(),
  expires_at timestamp with time zone,
  activated_at timestamp with time zone,
  quantity integer NOT NULL DEFAULT 1,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.org_auth_config (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  provider text,
  client_id text,
  client_secret text,
  metadata_url text,
  enabled boolean NOT NULL DEFAULT false,
  sso_required boolean NOT NULL DEFAULT false,
  allow_magic_link boolean NOT NULL DEFAULT true,
  allow_password boolean NOT NULL DEFAULT true,
  session_ttl_hours integer NOT NULL DEFAULT 24,
  mfa_enabled boolean NOT NULL DEFAULT false,
  allowed_domains text[] NOT NULL DEFAULT '{}'::text[],
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.org_checklist (
  org_id text NOT NULL,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.org_member_permissions (
  org_id text NOT NULL,
  user_id text NOT NULL,
  permission text NOT NULL,
  mode text NOT NULL,
  created_by text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.org_secrets (
  org_id text NOT NULL DEFAULT 'default'::text,
  key text NOT NULL DEFAULT ''::text,
  value text NOT NULL DEFAULT ''::text,
  created_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.org_settings (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  plan text NOT NULL DEFAULT 'standard'::text,
  settings jsonb DEFAULT '{}'::jsonb,
  usage jsonb DEFAULT '{}'::jsonb,
  addons jsonb DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  address text,
  city text,
  postal_code text,
  country text,
  latitude numeric(10,7),
  longitude numeric(10,7),
  service_area jsonb DEFAULT '[]'::jsonb,
  location_configured boolean DEFAULT false,
  location_source text DEFAULT 'manual'::text,
  trial_ending_notified_at timestamp with time zone,
  trial_ends_at timestamp with time zone,
  email text,
  first_name text,
  subscription_status text NOT NULL DEFAULT 'none'::text,
  last_name text,
  org_name text,
  website text,
  stripe_customer_id text,
  timezone text,
  language text,
  currency text,
  date_format text,
  time_format text,
  region text,
  phone text,
  stripe_subscription_id text,
  pending_plan text,
  pending_plan_date text,
  trial_consumed_at timestamp with time zone,
  trial_started_at timestamp with time zone,
  vat text,
  _readonly_since timestamp with time zone
);

CREATE TABLE public.organic_campaign_goals (
  id text NOT NULL,
  org_id text NOT NULL,
  keyword text NOT NULL,
  target_position real NOT NULL,
  minimum_clicks integer NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.organization_members (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'member'::text,
  status text NOT NULL DEFAULT 'active'::text,
  invited_by uuid,
  joined_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.organizations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text,
  plan text DEFAULT 'standard'::text,
  stripe_customer_id text,
  stripe_subscription_id text,
  created_at timestamp with time zone DEFAULT now(),
  owner_user_id text NOT NULL DEFAULT ''::text,
  status text NOT NULL DEFAULT 'active'::text,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  subscription_status text NOT NULL DEFAULT 'none'::text,
  trial_ends_at timestamp with time zone,
  trial_consumed_at timestamp with time zone,
  trial_started_at timestamp with time zone,
  addons jsonb NOT NULL DEFAULT '{}'::jsonb,
  website text,
  timezone text,
  language text,
  currency text,
  region text,
  phone text,
  vat text,
  postal_code text,
  owner_email text,
  owner_first_name text,
  owner_last_name text,
  pending_plan text,
  pending_plan_date text,
  trial_ending_notified_at timestamp with time zone,
  ai_autonomy_level text NOT NULL DEFAULT 'copilot'::text,
  welcome_email_sent_at timestamp with time zone,
  trial_started_email_sent_at timestamp with time zone,
  welcome_email_eligible_at timestamp with time zone,
  trial_started_email_eligible_at timestamp with time zone,
  welcome_email_claimed_at timestamp with time zone,
  trial_started_email_claimed_at timestamp with time zone,
  is_internal_qa boolean NOT NULL DEFAULT false,
  seller_id text,
  seller_attribution_method text NOT NULL DEFAULT 'ref_link'::text,
  fp_lid text,
  last_subscription_event_at timestamp with time zone,
  current_period_end timestamp with time zone,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  cancel_at timestamp with time zone
);

CREATE TABLE public.overview_insights_cache (
  org_id text NOT NULL,
  content text NOT NULL,
  context_hash text NOT NULL,
  generated_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone NOT NULL
);

CREATE TABLE public.overview_insights_rl (
  org_id text NOT NULL,
  window_start timestamp with time zone NOT NULL DEFAULT now(),
  gen_count integer NOT NULL DEFAULT 0,
  generating boolean NOT NULL DEFAULT false,
  gen_started timestamp with time zone,
  last_gen_at timestamp with time zone
);

CREATE TABLE public.pending_signups (
  token text NOT NULL,
  email text NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  company_name text NOT NULL,
  country text,
  address text,
  city text,
  postal_code text,
  phone text,
  vat text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone NOT NULL DEFAULT (now() + '02:00:00'::interval),
  consumed_at timestamp with time zone,
  stripe_customer_id text,
  seller_id text,
  fp_lid text
);

CREATE TABLE public.permission_logs (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  user_id text,
  resource text NOT NULL DEFAULT ''::text,
  action text NOT NULL DEFAULT ''::text,
  allowed boolean NOT NULL DEFAULT false,
  reason text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.ranking_alerts (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  keyword text,
  keyword_id text,
  type text NOT NULL DEFAULT 'position_drop'::text,
  message text,
  read boolean NOT NULL DEFAULT false,
  triggered_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.report_exports (
  id text NOT NULL,
  report_id text NOT NULL DEFAULT ''::text,
  org_id text NOT NULL DEFAULT 'default'::text,
  format text NOT NULL DEFAULT 'pdf'::text,
  url text,
  size integer DEFAULT 0,
  expires_at timestamp without time zone,
  created_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.report_templates (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL DEFAULT ''::text,
  logo_url text,
  primary_color text,
  secondary_color text,
  font text,
  footer_text text,
  header_text text,
  hide_flowpoint_branding boolean NOT NULL DEFAULT false,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.reports (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  type text NOT NULL DEFAULT 'PDF'::text,
  date text NOT NULL DEFAULT ''::text,
  pages integer NOT NULL DEFAULT 0,
  shared boolean NOT NULL DEFAULT false,
  audit_id text DEFAULT ''::text,
  white_label boolean NOT NULL DEFAULT false,
  pdf_ready boolean NOT NULL DEFAULT false,
  meeting_notes_json text DEFAULT '[]'::text,
  date_start text DEFAULT ''::text,
  date_end text DEFAULT ''::text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  template_key text NOT NULL DEFAULT 'seo'::text,
  created_by text,
  generation_metadata_json text NOT NULL DEFAULT '{}'::text
);

CREATE TABLE public.revenue_leak_resolutions (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  site_url text NOT NULL DEFAULT ''::text,
  page text NOT NULL DEFAULT '/'::text,
  event_type text NOT NULL DEFAULT 'conversion'::text,
  resolved_observed_events integer NOT NULL DEFAULT 0,
  resolved_affected_sessions integer NOT NULL DEFAULT 0,
  resolved_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.revenue_leaks (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  site_url text,
  leak_type text NOT NULL DEFAULT 'conversion'::text,
  page text NOT NULL DEFAULT '/'::text,
  title text NOT NULL DEFAULT ''::text,
  description text,
  estimated_monthly_loss real DEFAULT 0,
  impact_score integer DEFAULT 50,
  fix_difficulty_min integer DEFAULT 60,
  quick_fix text,
  status text NOT NULL DEFAULT 'active'::text,
  metadata jsonb DEFAULT '{}'::jsonb,
  detected_at timestamp with time zone NOT NULL DEFAULT now(),
  resolved_at timestamp with time zone
);

CREATE TABLE public.reviews (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  author text,
  rating integer,
  text text,
  sentiment text,
  platform text NOT NULL DEFAULT 'google'::text,
  replied boolean NOT NULL DEFAULT false,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.roles (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL DEFAULT ''::text,
  description text,
  is_system boolean NOT NULL DEFAULT false,
  permissions jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  color text
);

CREATE TABLE public.schema_migrations (
  id integer NOT NULL DEFAULT nextval('schema_migrations_id_seq'::regclass),
  migration_id text NOT NULL,
  executed_at timestamp with time zone NOT NULL DEFAULT now(),
  checksum text
);

CREATE TABLE public.seller_commissions (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  seller_id text NOT NULL,
  org_id text NOT NULL,
  customer_email text NOT NULL,
  stripe_customer_id text,
  stripe_subscription_id text,
  stripe_checkout_session_id text,
  stripe_invoice_id text,
  stripe_payment_intent_id text,
  plan text NOT NULL,
  eligible_amount_cents integer NOT NULL DEFAULT 0,
  commission_rate_bps integer NOT NULL DEFAULT 3500,
  commission_amount_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'eur'::text,
  status text NOT NULL DEFAULT 'pending'::text,
  attribution_method text NOT NULL DEFAULT 'ref_link'::text,
  attributed_at timestamp with time zone NOT NULL DEFAULT now(),
  earned_at timestamp with time zone,
  paid_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  paid_by text,
  notes text
);

CREATE TABLE public.seller_financial_ledger (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  seller_id text NOT NULL,
  org_id text,
  event_type text NOT NULL,
  source_key text NOT NULL,
  amount_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'eur'::text,
  commission_id text,
  stripe_invoice_id text,
  stripe_payment_intent_id text,
  stripe_charge_id text,
  stripe_refund_id text,
  stripe_subscription_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.sellers (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  seller_code text NOT NULL,
  name text,
  email text,
  status text NOT NULL DEFAULT 'active'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  deactivated_at timestamp with time zone
);

CREATE TABLE public.seo_change_impact_settings (
  org_id text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{"lookbackDays": 30, "minimumScoreChange": 0}'::jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.seo_forecasts (
  id bigint NOT NULL DEFAULT nextval('seo_forecasts_id_seq'::regclass),
  org_id text NOT NULL,
  site_url text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  computed_at timestamp with time zone NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'legacy'::text
);

CREATE TABLE public.share_tokens (
  token text NOT NULL,
  report_id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  report_json text DEFAULT '{}'::text,
  branding_json text DEFAULT '{}'::text,
  audits_json text DEFAULT '[]'::text,
  meeting_notes_json text DEFAULT '[]'::text,
  views integer NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone
);

CREATE TABLE public.sla_reports (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid,
  availability numeric(5,2),
  incidents integer,
  created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.sla_targets (
  org_id text NOT NULL,
  monitor_id text NOT NULL,
  target_pct numeric(6,3) NOT NULL,
  updated_by text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.sso_providers (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  type text NOT NULL DEFAULT 'saml'::text,
  name text,
  client_id text,
  issuer text,
  enabled boolean NOT NULL DEFAULT true,
  default_role text NOT NULL DEFAULT 'member'::text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  provider_type text
);

CREATE TABLE public.subscriptions (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  stripe_customer_id text,
  stripe_subscription_id text,
  plan text,
  status text,
  trial_end timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  org_id text NOT NULL DEFAULT 'default'::text
);

CREATE TABLE public.team_channels (
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  created_by text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.team_files (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  name text NOT NULL,
  type text NOT NULL DEFAULT 'file'::text,
  size integer DEFAULT 0,
  content text,
  shared_by text DEFAULT ''::text,
  created_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.team_invitations (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  email text NOT NULL DEFAULT ''::text,
  role text NOT NULL DEFAULT 'viewer'::text,
  token_hash text NOT NULL DEFAULT ''::text,
  status text NOT NULL DEFAULT 'pending'::text,
  invited_by_user_id text,
  expires_at timestamp with time zone NOT NULL DEFAULT (now() + '7 days'::interval),
  accepted_at timestamp with time zone,
  revoked_at timestamp with time zone,
  resend_count integer NOT NULL DEFAULT 0,
  last_resent_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.team_members (
  id text NOT NULL DEFAULT (gen_random_uuid())::text,
  org_id text,
  email text,
  role text DEFAULT 'viewer'::text,
  created_at timestamp with time zone DEFAULT now(),
  status text NOT NULL DEFAULT 'pending'::text,
  invited_at timestamp with time zone NOT NULL DEFAULT now(),
  invited_by text NOT NULL DEFAULT ''::text,
  invitation_token_hash text,
  expires_at timestamp with time zone,
  accepted_at timestamp with time zone,
  email_status text NOT NULL DEFAULT 'pending'::text,
  resend_message_id text,
  email_error text,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  name text NOT NULL DEFAULT ''::text,
  joined text NOT NULL DEFAULT ''::text,
  user_id text,
  first_name text,
  last_name text,
  invited_by_user_id text,
  joined_at timestamp with time zone,
  resend_count integer NOT NULL DEFAULT 0
);

CREATE TABLE public.team_members_backup_20260715 (
  id uuid,
  org_id uuid,
  email text,
  role text,
  created_at timestamp with time zone,
  status text,
  invited_at timestamp with time zone,
  invited_by text,
  invitation_token_hash text,
  expires_at timestamp with time zone,
  accepted_at timestamp with time zone,
  email_status text,
  resend_message_id text,
  email_error text,
  updated_at timestamp with time zone,
  name text,
  joined text
);

CREATE TABLE public.team_messages (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  sender_id text NOT NULL DEFAULT 'user'::text,
  sender_name text NOT NULL DEFAULT ''::text,
  content text NOT NULL DEFAULT ''::text,
  channel text NOT NULL DEFAULT 'general'::text,
  type text NOT NULL DEFAULT 'text'::text,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  attachment_url text,
  attachment_name text
);

CREATE TABLE public.technical_seo_fix_verifications (
  id text NOT NULL,
  org_id text NOT NULL,
  url text NOT NULL,
  before_audit_id text NOT NULL,
  after_audit_id text NOT NULL,
  before_issue_count integer NOT NULL,
  after_issue_count integer NOT NULL,
  status text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.tracked_keywords (
  id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  keyword text NOT NULL,
  target_url text,
  location text NOT NULL DEFAULT 'France'::text,
  device text NOT NULL DEFAULT 'desktop'::text,
  intent text,
  tag text,
  cluster_id text,
  active boolean NOT NULL DEFAULT true,
  current_position integer,
  prev_position integer,
  position_change integer DEFAULT 0,
  search_volume integer DEFAULT 0,
  difficulty integer DEFAULT 0,
  trend text DEFAULT 'stable'::text,
  volatility real DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  url text,
  last_sync_at timestamp with time zone
);

CREATE TABLE public.usage (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  analyses_count integer NOT NULL DEFAULT 0,
  org_id text NOT NULL DEFAULT 'default'::text
);

CREATE TABLE public.usage_events (
  id bigint NOT NULL DEFAULT nextval('usage_events_id_seq'::regclass),
  org_id text NOT NULL,
  kind text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.user_activity_days (
  org_id text NOT NULL DEFAULT 'default'::text,
  user_id text NOT NULL DEFAULT 'default'::text,
  day date NOT NULL
);

CREATE TABLE public.user_prefs (
  org_id text NOT NULL DEFAULT 'default'::text,
  streak integer NOT NULL DEFAULT 0,
  pinned jsonb NOT NULL DEFAULT '{}'::jsonb,
  checklist jsonb,
  settings jsonb,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.user_sessions (
  token text NOT NULL,
  user_id text NOT NULL,
  org_id text NOT NULL DEFAULT 'default'::text,
  email text NOT NULL,
  role text NOT NULL DEFAULT 'member'::text,
  expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  user_id_v2 uuid,
  ip_address text,
  user_agent text
);

CREATE TABLE public.users (
  id uuid NOT NULL,
  email text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending'::text,
  email_verified boolean NOT NULL DEFAULT false,
  auth_provider text NOT NULL DEFAULT 'magic_link'::text,
  last_login_at timestamp with time zone,
  first_name text,
  last_name text,
  updated_at timestamp with time zone DEFAULT now()
);

CREATE TABLE public.workflow_runs (
  id text NOT NULL,
  workflow_id text NOT NULL,
  status text NOT NULL DEFAULT 'running'::text,
  started_at timestamp with time zone NOT NULL DEFAULT now(),
  ended_at timestamp with time zone,
  duration_ms integer,
  steps_completed integer DEFAULT 0,
  error text,
  org_id text NOT NULL DEFAULT 'default'::text,
  completed_at timestamp without time zone,
  output jsonb,
  steps_failed integer DEFAULT 0
);

-- ===== constraints =====
ALTER TABLE ONLY public.activity_logs ADD CONSTRAINT activity_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.agency_customer_portals ADD CONSTRAINT agency_customer_portals_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.agency_portfolio_priority_settings ADD CONSTRAINT agency_portfolio_priority_settings_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.agency_report_schedule_runs ADD CONSTRAINT agency_report_schedule_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.agency_report_schedules ADD CONSTRAINT agency_report_schedules_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_action_logs ADD CONSTRAINT ai_action_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_action_proposals ADD CONSTRAINT ai_action_proposals_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_alerts ADD CONSTRAINT ai_alerts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_autopilot_grants ADD CONSTRAINT ai_autopilot_grants_pkey PRIMARY KEY (org_id, tool_name);
ALTER TABLE ONLY public.ai_chat_history ADD CONSTRAINT ai_chat_history_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_credit_purchases ADD CONSTRAINT ai_credit_purchases_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_generated_missions ADD CONSTRAINT ai_generated_missions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_market_reports ADD CONSTRAINT ai_market_reports_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_monthly_usage ADD CONSTRAINT ai_monthly_usage_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_rate_limit_windows ADD CONSTRAINT ai_rate_limit_windows_pkey PRIMARY KEY (org_id, bucket);
ALTER TABLE ONLY public.ai_recommendations ADD CONSTRAINT ai_recommendations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_setup_logs ADD CONSTRAINT ai_setup_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_usage_logs ADD CONSTRAINT ai_usage_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_usage_logs_idempotency_quarantine ADD CONSTRAINT ai_usage_logs_idempotency_quarantine_pkey PRIMARY KEY (log_id);
ALTER TABLE ONLY public.ai_usage_pending_writes ADD CONSTRAINT ai_usage_pending_writes_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ai_workspace_profiles ADD CONSTRAINT ai_workspace_profiles_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.alert_events ADD CONSTRAINT alert_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.alert_rules ADD CONSTRAINT alert_rules_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.audit_schedules ADD CONSTRAINT audit_schedules_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.audit_trail ADD CONSTRAINT audit_trail_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.audits ADD CONSTRAINT audits_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.automation_integrations ADD CONSTRAINT automation_integrations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.automation_logs ADD CONSTRAINT automation_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.automation_runs ADD CONSTRAINT automation_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.automation_templates ADD CONSTRAINT automation_templates_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.automation_workflows ADD CONSTRAINT automation_workflows_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.behavior_events ADD CONSTRAINT behavior_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.behavior_insights ADD CONSTRAINT behavior_insights_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.behavior_nonces ADD CONSTRAINT behavior_nonces_pkey PRIMARY KEY (site_url, nonce);
ALTER TABLE ONLY public.behavior_sessions ADD CONSTRAINT behavior_sessions_pkey PRIMARY KEY (org_id, id);
ALTER TABLE ONLY public.billing_events ADD CONSTRAINT billing_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.bs_monitor_ownership ADD CONSTRAINT bs_monitor_ownership_pkey PRIMARY KEY (bs_id);
ALTER TABLE ONLY public.calendar_events ADD CONSTRAINT calendar_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.checkout_post_tokens ADD CONSTRAINT checkout_post_tokens_pkey PRIMARY KEY (token_hash);
ALTER TABLE ONLY public.checkout_subscription_claims ADD CONSTRAINT checkout_subscription_claims_pkey PRIMARY KEY (attempt_key);
ALTER TABLE ONLY public.competitor_analysis ADD CONSTRAINT competitor_analysis_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.competitor_map_results ADD CONSTRAINT competitor_map_results_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.competitor_movements ADD CONSTRAINT competitor_movements_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.competitor_rankings ADD CONSTRAINT competitor_rankings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.competitors ADD CONSTRAINT competitors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.connectors ADD CONSTRAINT connectors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.conversion_event_outbox ADD CONSTRAINT conversion_event_outbox_pkey PRIMARY KEY (event_id);
ALTER TABLE ONLY public.conversion_opportunity_settings ADD CONSTRAINT conversion_opportunity_settings_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.crm_contacts ADD CONSTRAINT crm_contacts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.crm_field_mappings ADD CONSTRAINT crm_field_mappings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.crm_integrations ADD CONSTRAINT crm_integrations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.crm_oauth_states ADD CONSTRAINT crm_oauth_states_pkey PRIMARY KEY (state_hash);
ALTER TABLE ONLY public.crm_sync_logs ADD CONSTRAINT crm_sync_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.crm_webhook_events ADD CONSTRAINT crm_webhook_events_pkey PRIMARY KEY (provider, event_id);
ALTER TABLE ONLY public.cro_experiments ADD CONSTRAINT cro_experiments_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.cro_recommendations ADD CONSTRAINT cro_recommendations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.custom_dashboards ADD CONSTRAINT custom_dashboards_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.custom_domains ADD CONSTRAINT custom_domains_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.dataforseo_quota ADD CONSTRAINT dataforseo_quota_pkey PRIMARY KEY (org_id, date);
ALTER TABLE ONLY public.funnel_events ADD CONSTRAINT funnel_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.funnel_steps ADD CONSTRAINT funnel_steps_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.funnels ADD CONSTRAINT funnels_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ga4_properties ADD CONSTRAINT ga4_properties_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.gbp_locations ADD CONSTRAINT gbp_locations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.gbp_media_assets ADD CONSTRAINT gbp_media_assets_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.gbp_performance_settings ADD CONSTRAINT gbp_performance_settings_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.gbp_post_queue ADD CONSTRAINT gbp_post_queue_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.gbp_posts ADD CONSTRAINT gbp_posts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.github_connections ADD CONSTRAINT github_connections_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.google_accounts ADD CONSTRAINT google_accounts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.google_locations ADD CONSTRAINT google_locations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.google_oauth_states ADD CONSTRAINT google_oauth_states_pkey PRIMARY KEY (state);
ALTER TABLE ONLY public.google_product_connections ADD CONSTRAINT google_product_connections_pkey PRIMARY KEY (org_id, product);
ALTER TABLE ONLY public.google_reviews ADD CONSTRAINT google_reviews_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.google_tokens ADD CONSTRAINT google_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.growth_objectives ADD CONSTRAINT growth_objectives_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.gsc_keyword_data ADD CONSTRAINT gsc_keyword_data_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.gsc_page_data ADD CONSTRAINT gsc_page_data_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.gsc_sites ADD CONSTRAINT gsc_sites_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.incoming_webhooks ADD CONSTRAINT incoming_webhooks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.industry_signals ADD CONSTRAINT industry_signals_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.keyword_clusters ADD CONSTRAINT keyword_clusters_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.keyword_history ADD CONSTRAINT keyword_history_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.keyword_opportunities ADD CONSTRAINT keyword_opportunities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.local_heatmaps ADD CONSTRAINT local_heatmaps_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.local_landing_opportunity_settings ADD CONSTRAINT local_landing_opportunity_settings_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.local_opportunities ADD CONSTRAINT local_opportunities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.local_pack_history ADD CONSTRAINT local_pack_history_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.local_presence_settings ADD CONSTRAINT local_presence_settings_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.local_seo_ranking_history ADD CONSTRAINT local_seo_ranking_history_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.local_visibility_scores ADD CONSTRAINT local_visibility_scores_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.login_audits ADD CONSTRAINT login_audits_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.magic_link_tokens ADD CONSTRAINT magic_link_tokens_pkey PRIMARY KEY (token);
ALTER TABLE ONLY public.market_opportunities ADD CONSTRAINT market_opportunities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.market_trends ADD CONSTRAINT market_trends_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.member_activity_days ADD CONSTRAINT member_activity_days_pkey PRIMARY KEY (org_id, user_id, day);
ALTER TABLE ONLY public.mission_ai_logs ADD CONSTRAINT mission_ai_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.mission_history ADD CONSTRAINT mission_history_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.missions ADD CONSTRAINT missions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.monitor_checks ADD CONSTRAINT monitor_checks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.monitor_incidents ADD CONSTRAINT monitor_incidents_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.monitor_logs ADD CONSTRAINT monitor_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.monitors ADD CONSTRAINT monitors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.my_table ADD CONSTRAINT my_table_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.notifications ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.oauth_connections ADD CONSTRAINT oauth_connections_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.onboarding_sessions ADD CONSTRAINT onboarding_sessions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.org_addons ADD CONSTRAINT org_addons_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.org_auth_config ADD CONSTRAINT org_auth_config_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.org_checklist ADD CONSTRAINT org_checklist_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.org_member_permissions ADD CONSTRAINT org_member_permissions_pkey PRIMARY KEY (org_id, user_id, permission);
ALTER TABLE ONLY public.org_secrets ADD CONSTRAINT org_secrets_pkey PRIMARY KEY (org_id, key);
ALTER TABLE ONLY public.org_settings ADD CONSTRAINT org_settings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.organic_campaign_goals ADD CONSTRAINT organic_campaign_goals_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.organizations ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.overview_insights_cache ADD CONSTRAINT overview_insights_cache_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.overview_insights_rl ADD CONSTRAINT overview_insights_rl_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.pending_signups ADD CONSTRAINT pending_signups_pkey PRIMARY KEY (token);
ALTER TABLE ONLY public.permission_logs ADD CONSTRAINT permission_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ranking_alerts ADD CONSTRAINT ranking_alerts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.report_exports ADD CONSTRAINT report_exports_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.report_templates ADD CONSTRAINT report_templates_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.reports ADD CONSTRAINT reports_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.revenue_leak_resolutions ADD CONSTRAINT revenue_leak_resolutions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.revenue_leaks ADD CONSTRAINT revenue_leaks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.reviews ADD CONSTRAINT reviews_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.roles ADD CONSTRAINT roles_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.schema_migrations ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.seller_commissions ADD CONSTRAINT seller_commissions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.seller_financial_ledger ADD CONSTRAINT seller_financial_ledger_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.sellers ADD CONSTRAINT sellers_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.seo_change_impact_settings ADD CONSTRAINT seo_change_impact_settings_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.seo_forecasts ADD CONSTRAINT seo_forecasts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.share_tokens ADD CONSTRAINT share_tokens_pkey PRIMARY KEY (token);
ALTER TABLE ONLY public.sla_reports ADD CONSTRAINT sla_reports_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.sla_targets ADD CONSTRAINT sla_targets_pkey PRIMARY KEY (org_id, monitor_id);
ALTER TABLE ONLY public.sso_providers ADD CONSTRAINT sso_providers_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.subscriptions ADD CONSTRAINT subscriptions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.team_channels ADD CONSTRAINT team_channels_pkey PRIMARY KEY (org_id, name);
ALTER TABLE ONLY public.team_files ADD CONSTRAINT team_files_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.team_invitations ADD CONSTRAINT team_invitations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.team_members ADD CONSTRAINT team_members_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.team_messages ADD CONSTRAINT team_messages_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.technical_seo_fix_verifications ADD CONSTRAINT technical_seo_fix_verifications_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.tracked_keywords ADD CONSTRAINT tracked_keywords_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.usage ADD CONSTRAINT usage_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.usage_events ADD CONSTRAINT usage_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.user_activity_days ADD CONSTRAINT user_activity_days_pkey PRIMARY KEY (org_id, user_id, day);
ALTER TABLE ONLY public.user_prefs ADD CONSTRAINT user_prefs_pkey PRIMARY KEY (org_id);
ALTER TABLE ONLY public.user_sessions ADD CONSTRAINT user_sessions_pkey PRIMARY KEY (token);
ALTER TABLE ONLY public.users ADD CONSTRAINT users_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.workflow_runs ADD CONSTRAINT workflow_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.agency_customer_portals ADD CONSTRAINT agency_customer_portals_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY public.agency_report_schedule_runs ADD CONSTRAINT agency_report_schedule_runs_schedule_id_slot_key UNIQUE (schedule_id, slot);
ALTER TABLE ONLY public.ai_usage_pending_writes ADD CONSTRAINT ai_usage_pending_writes_request_id_key UNIQUE (request_id);
ALTER TABLE ONLY public.billing_events ADD CONSTRAINT billing_events_stripe_event_id_key UNIQUE (stripe_event_id);
ALTER TABLE ONLY public.checkout_post_tokens ADD CONSTRAINT checkout_post_tokens_stripe_session_id_key UNIQUE (stripe_session_id);
ALTER TABLE ONLY public.competitor_analysis ADD CONSTRAINT competitor_analysis_competitor_id_org_id_key UNIQUE (competitor_id, org_id);
ALTER TABLE ONLY public.competitor_map_results ADD CONSTRAINT competitor_map_results_org_id_keyword_location_place_id_key UNIQUE (org_id, keyword, location, place_id);
ALTER TABLE ONLY public.crm_field_mappings ADD CONSTRAINT crm_field_mappings_unique UNIQUE (crm_integration_id, entity_type, flowpoint_field);
ALTER TABLE ONLY public.funnel_steps ADD CONSTRAINT funnel_steps_funnel_id_position_key UNIQUE (funnel_id, "position");
ALTER TABLE ONLY public.ga4_properties ADD CONSTRAINT ga4_properties_org_id_key UNIQUE (org_id);
ALTER TABLE ONLY public.github_connections ADD CONSTRAINT github_connections_org_id_key UNIQUE (org_id);
ALTER TABLE ONLY public.google_accounts ADD CONSTRAINT google_accounts_org_id_key UNIQUE (org_id);
ALTER TABLE ONLY public.google_tokens ADD CONSTRAINT google_tokens_org_account_unique UNIQUE (org_id, account_id);
ALTER TABLE ONLY public.incoming_webhooks ADD CONSTRAINT incoming_webhooks_token_key UNIQUE (token);
ALTER TABLE ONLY public.org_auth_config ADD CONSTRAINT org_auth_config_org_id_key UNIQUE (org_id);
ALTER TABLE ONLY public.org_settings ADD CONSTRAINT org_settings_org_id_key UNIQUE (org_id);
ALTER TABLE ONLY public.organic_campaign_goals ADD CONSTRAINT organic_campaign_goals_org_id_keyword_key UNIQUE (org_id, keyword);
ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_unique UNIQUE (organization_id, user_id);
ALTER TABLE ONLY public.organizations ADD CONSTRAINT organizations_slug_key UNIQUE (slug);
ALTER TABLE ONLY public.schema_migrations ADD CONSTRAINT schema_migrations_migration_id_key UNIQUE (migration_id);
ALTER TABLE ONLY public.seller_commissions ADD CONSTRAINT uq_seller_commissions_org UNIQUE (org_id);
ALTER TABLE ONLY public.seller_financial_ledger ADD CONSTRAINT seller_financial_ledger_source_key_key UNIQUE (source_key);
ALTER TABLE ONLY public.sellers ADD CONSTRAINT sellers_seller_code_key UNIQUE (seller_code);
ALTER TABLE ONLY public.seo_forecasts ADD CONSTRAINT seo_forecasts_org_site_unique UNIQUE (org_id, site_url);
ALTER TABLE ONLY public.technical_seo_fix_verifications ADD CONSTRAINT technical_seo_fix_verificatio_org_id_before_audit_id_after__key UNIQUE (org_id, before_audit_id, after_audit_id);
ALTER TABLE ONLY public.tracked_keywords ADD CONSTRAINT tracked_keywords_org_id_keyword_key UNIQUE (org_id, keyword);
ALTER TABLE ONLY public.tracked_keywords ADD CONSTRAINT tracked_keywords_org_kw_dev_loc_key UNIQUE (org_id, keyword, device, location);
ALTER TABLE ONLY public.funnel_events ADD CONSTRAINT funnel_events_etape_check CHECK ((etape = ANY (ARRAY['landing_vue'::text, 'tarifs_vus'::text, 'cta_clique'::text, 'signup_started'::text, 'signup_form_engaged'::text, 'signup_submitted'::text, 'signup_failed'::text, 'signup_form_completed'::text, 'checkout_started'::text, 'checkout_completed'::text, 'checkout_payment_failed'::text, 'trial_activated'::text, 'trial_expired'::text, 'subscription_activated'::text, 'payment_succeeded'::text, 'payment_failed'::text])));
ALTER TABLE ONLY public.funnel_steps ADD CONSTRAINT funnel_steps_name_check CHECK ((TRIM(BOTH FROM name) <> ''::text));
ALTER TABLE ONLY public.funnel_steps ADD CONSTRAINT funnel_steps_position_check CHECK ((("position" >= 1) AND ("position" <= 10)));
ALTER TABLE ONLY public.funnels ADD CONSTRAINT funnels_lookback_days_check CHECK (((lookback_days >= 1) AND (lookback_days <= 365)));
ALTER TABLE ONLY public.funnels ADD CONSTRAINT funnels_name_check CHECK ((TRIM(BOTH FROM name) <> ''::text));
ALTER TABLE ONLY public.org_member_permissions ADD CONSTRAINT org_member_permissions_mode_check CHECK ((mode = ANY (ARRAY['grant'::text, 'revoke'::text])));
ALTER TABLE ONLY public.organic_campaign_goals ADD CONSTRAINT organic_campaign_goals_minimum_clicks_check CHECK ((minimum_clicks >= 0));
ALTER TABLE ONLY public.organic_campaign_goals ADD CONSTRAINT organic_campaign_goals_target_position_check CHECK ((target_position > (0)::double precision));
ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text, 'viewer'::text])));
ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_status_check CHECK ((status = ANY (ARRAY['active'::text, 'pending'::text, 'suspended'::text, 'removed'::text])));
ALTER TABLE ONLY public.seller_financial_ledger ADD CONSTRAINT seller_financial_ledger_event_type_ck CHECK ((event_type = ANY (ARRAY['payment_received'::text, 'refund'::text, 'commission_generated'::text, 'commission_paid'::text, 'commission_reversed'::text, 'commission_clawback'::text])));
ALTER TABLE ONLY public.sla_targets ADD CONSTRAINT sla_targets_target_pct_check CHECK (((target_pct >= (90)::numeric) AND (target_pct <= 99.999)));
ALTER TABLE ONLY public.team_invitations ADD CONSTRAINT team_invitations_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'member'::text, 'viewer'::text])));
ALTER TABLE ONLY public.team_invitations ADD CONSTRAINT team_invitations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'revoked'::text, 'expired'::text])));
ALTER TABLE ONLY public.team_members ADD CONSTRAINT team_members_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text, 'viewer'::text])));
ALTER TABLE ONLY public.team_members ADD CONSTRAINT team_members_status_check CHECK ((status = ANY (ARRAY['active'::text, 'pending'::text, 'removed'::text, 'suspended'::text])));
ALTER TABLE ONLY public.ai_credit_purchases ADD CONSTRAINT ai_credit_purchases_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.ai_monthly_usage ADD CONSTRAINT ai_monthly_usage_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.ai_usage_logs ADD CONSTRAINT ai_usage_logs_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.automation_logs ADD CONSTRAINT automation_logs_integration_fkey FOREIGN KEY (integration_id) REFERENCES automation_integrations(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.automation_runs ADD CONSTRAINT automation_runs_integration_fkey FOREIGN KEY (integration_id) REFERENCES automation_integrations(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.mission_history ADD CONSTRAINT mission_history_mission_fkey FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.monitor_logs ADD CONSTRAINT monitor_logs_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.my_table ADD CONSTRAINT my_table_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id);
ALTER TABLE ONLY public.oauth_connections ADD CONSTRAINT oauth_connections_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.org_addons ADD CONSTRAINT org_addons_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.seller_commissions ADD CONSTRAINT seller_commissions_seller_id_fkey FOREIGN KEY (seller_id) REFERENCES sellers(id);
ALTER TABLE ONLY public.seller_financial_ledger ADD CONSTRAINT seller_financial_ledger_seller_id_fkey FOREIGN KEY (seller_id) REFERENCES sellers(id);
ALTER TABLE ONLY public.sla_reports ADD CONSTRAINT sla_reports_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.subscriptions ADD CONSTRAINT subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.usage ADD CONSTRAINT usage_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.workflow_runs ADD CONSTRAINT workflow_runs_workflow_fkey FOREIGN KEY (workflow_id) REFERENCES automation_workflows(id) ON DELETE CASCADE;

-- ===== indexes =====
CREATE INDEX connectors_provider_idx ON public.connectors USING btree (provider);
CREATE INDEX tracked_keywords_org_active_idx ON public.tracked_keywords USING btree (org_id, active);
CREATE INDEX tracked_keywords_position_idx ON public.tracked_keywords USING btree (org_id, current_position);
CREATE INDEX tracked_keywords_cluster_idx ON public.tracked_keywords USING btree (cluster_id);
CREATE INDEX tracked_keywords_trend_idx ON public.tracked_keywords USING btree (org_id, trend);
CREATE INDEX keyword_clusters_org_idx ON public.keyword_clusters USING btree (org_id);
CREATE INDEX keyword_opportunities_org_idx ON public.keyword_opportunities USING btree (org_id, opportunity_score DESC);
CREATE INDEX ranking_alerts_org_idx ON public.ranking_alerts USING btree (org_id, triggered_at DESC);
CREATE INDEX ranking_alerts_read_idx ON public.ranking_alerts USING btree (org_id, read, triggered_at DESC);
CREATE INDEX competitor_rankings_org_idx ON public.competitor_rankings USING btree (org_id, checked_at DESC);
CREATE INDEX competitor_rankings_domain_idx ON public.competitor_rankings USING btree (org_id, competitor_domain);
CREATE INDEX keyword_history_kw_idx ON public.keyword_history USING btree (org_id, keyword_id, recorded_at DESC);
CREATE INDEX automation_runs_org_idx ON public.automation_runs USING btree (org_id, triggered_at DESC);
CREATE INDEX automation_runs_status_idx ON public.automation_runs USING btree (org_id, status);
CREATE INDEX automation_runs_intg_idx ON public.automation_runs USING btree (integration_id);
CREATE INDEX incoming_webhooks_org_idx ON public.incoming_webhooks USING btree (org_id, active);
CREATE INDEX incoming_webhooks_token_idx ON public.incoming_webhooks USING btree (token);
CREATE INDEX market_trends_org_idx ON public.market_trends USING btree (org_id, opportunity_score DESC);
CREATE INDEX market_opportunities_org_idx ON public.market_opportunities USING btree (org_id, score DESC);
CREATE INDEX industry_signals_org_idx ON public.industry_signals USING btree (org_id, created_at DESC);
CREATE INDEX competitor_movements_org_idx ON public.competitor_movements USING btree (org_id, detected_at DESC);
CREATE INDEX idx_org_settings_city ON public.org_settings USING btree (city);
CREATE INDEX idx_org_settings_country ON public.org_settings USING btree (country);
CREATE INDEX idx_crm_field_mappings_integration ON public.crm_field_mappings USING btree (crm_integration_id);
CREATE INDEX idx_audit_trail_org ON public.audit_trail USING btree (org_id);
CREATE INDEX idx_audit_trail_action ON public.audit_trail USING btree (action);
CREATE INDEX idx_audit_trail_created ON public.audit_trail USING btree (created_at DESC);
CREATE INDEX idx_google_tokens_org ON public.google_tokens USING btree (org_id);
CREATE INDEX idx_seo_forecasts_org ON public.seo_forecasts USING btree (org_id);
CREATE INDEX idx_gbp_locations_org ON public.gbp_locations USING btree (org_id);
CREATE INDEX idx_automation_workflows_org ON public.automation_workflows USING btree (org_id);
CREATE INDEX idx_automation_workflows_enabled ON public.automation_workflows USING btree (org_id, enabled);
CREATE INDEX idx_missions_org ON public.missions USING btree (org_id);
CREATE INDEX idx_missions_status ON public.missions USING btree (org_id, status);
CREATE INDEX idx_missions_priority ON public.missions USING btree (org_id, priority);
CREATE INDEX idx_ai_org ON public.automation_integrations USING btree (org_id);
CREATE INDEX idx_ai_platform ON public.automation_integrations USING btree (platform);
CREATE INDEX idx_missions_quick_win ON public.missions USING btree (org_id, ai_quick_win) WHERE (ai_quick_win = true);
CREATE INDEX idx_aw_org ON public.automation_workflows USING btree (org_id);
CREATE INDEX idx_aw_enabled ON public.automation_workflows USING btree (org_id, enabled);
CREATE INDEX idx_wr_workflow ON public.workflow_runs USING btree (workflow_id);
CREATE INDEX idx_wr_started_at ON public.workflow_runs USING btree (started_at DESC);
CREATE INDEX idx_wr_status ON public.workflow_runs USING btree (status);
CREATE INDEX idx_al_org ON public.automation_logs USING btree (org_id);
CREATE INDEX idx_al_integration ON public.automation_logs USING btree (integration_id);
CREATE INDEX idx_al_created ON public.automation_logs USING btree (created_at DESC);
CREATE INDEX idx_ar_org ON public.automation_runs USING btree (org_id);
CREATE INDEX idx_ar_integration ON public.automation_runs USING btree (integration_id);
CREATE INDEX idx_ar_triggered ON public.automation_runs USING btree (triggered_at DESC);
CREATE UNIQUE INDEX idx_iw_token ON public.incoming_webhooks USING btree (token);
CREATE INDEX idx_iw_org ON public.incoming_webhooks USING btree (org_id);
CREATE INDEX idx_missions_due ON public.missions USING btree (due_date);
CREATE INDEX idx_mh_mission ON public.mission_history USING btree (mission_id);
CREATE INDEX idx_mh_org ON public.mission_history USING btree (org_id);
CREATE INDEX idx_mal_org ON public.mission_ai_logs USING btree (org_id);
CREATE INDEX idx_missions_org_id ON public.missions USING btree (org_id);
CREATE INDEX idx_mission_history_mission_id ON public.mission_history USING btree (mission_id);
CREATE INDEX idx_workflow_runs_workflow_id ON public.workflow_runs USING btree (workflow_id);
CREATE INDEX idx_automation_runs_org ON public.automation_runs USING btree (org_id);
CREATE INDEX audits_url_idx ON public.audits USING btree (url);
CREATE INDEX audits_created_at_idx ON public.audits USING btree (created_at);
CREATE INDEX audit_schedules_url_idx ON public.audit_schedules USING btree (url);
CREATE INDEX audit_schedules_org_id_idx ON public.audit_schedules USING btree (org_id);
CREATE INDEX notifications_created_at_idx ON public.notifications USING btree (created_at);
CREATE INDEX notifications_read_idx ON public.notifications USING btree (read);
CREATE INDEX competitors_domain_rating_idx ON public.competitors USING btree (domain_rating);
CREATE INDEX alert_events_triggered_at_idx ON public.alert_events USING btree (triggered_at DESC);
CREATE INDEX alert_events_read_at_idx ON public.alert_events USING btree (read_at);
CREATE INDEX calendar_events_date_idx ON public.calendar_events USING btree (date);
CREATE INDEX calendar_events_org_id_idx ON public.calendar_events USING btree (org_id);
CREATE INDEX monitors_org_id_idx ON public.monitors USING btree (org_id);
CREATE INDEX monitor_checks_monitor_id_idx ON public.monitor_checks USING btree (monitor_id);
CREATE INDEX monitor_checks_org_id_idx ON public.monitor_checks USING btree (org_id);
CREATE INDEX monitor_checks_checked_at_idx ON public.monitor_checks USING btree (checked_at);
CREATE INDEX monitor_incidents_monitor_id_idx ON public.monitor_incidents USING btree (monitor_id);
CREATE INDEX monitor_incidents_started_at_idx ON public.monitor_incidents USING btree (started_at);
CREATE INDEX idx_workflow_runs_org ON public.workflow_runs USING btree (org_id);
CREATE INDEX report_exports_org_id_idx ON public.report_exports USING btree (org_id);
CREATE INDEX report_exports_created_at_idx ON public.report_exports USING btree (created_at);
CREATE INDEX team_messages_org_id_idx ON public.team_messages USING btree (org_id);
CREATE INDEX team_messages_channel_idx ON public.team_messages USING btree (channel);
CREATE INDEX org_settings_trial_ends_at_idx ON public.org_settings USING btree (trial_ends_at) WHERE (trial_ends_at IS NOT NULL);
CREATE INDEX org_settings_sub_status_idx ON public.org_settings USING btree (subscription_status);
CREATE INDEX audits_org_id_idx ON public.audits USING btree (org_id);
CREATE INDEX reports_org_id_idx ON public.reports USING btree (org_id);
CREATE INDEX reports_date_idx ON public.reports USING btree (date DESC);
CREATE INDEX share_tokens_report_id_idx ON public.share_tokens USING btree (report_id);
CREATE INDEX google_oauth_states_expires_idx ON public.google_oauth_states USING btree (expires_at);
CREATE INDEX idx_google_oauth_states_org_id ON public.google_oauth_states USING btree (org_id);
CREATE INDEX monitor_incidents_org_id_idx ON public.monitor_incidents USING btree (org_id);
CREATE INDEX idx_auto_intg_org_active ON public.automation_integrations USING btree (org_id, active);
CREATE INDEX idx_auto_runs_intg ON public.automation_runs USING btree (integration_id) WHERE (integration_id IS NOT NULL);
CREATE INDEX idx_incoming_wh_token ON public.incoming_webhooks USING btree (token) WHERE (token IS NOT NULL);
CREATE INDEX team_files_org_id_idx ON public.team_files USING btree (org_id);
CREATE INDEX ai_usage_logs_provider_idx ON public.ai_usage_logs USING btree (provider, created_at DESC);
CREATE INDEX ai_usage_logs_model_idx ON public.ai_usage_logs USING btree (model, created_at DESC);
CREATE INDEX ai_usage_logs_feature_idx ON public.ai_usage_logs USING btree (feature, created_at DESC);
CREATE INDEX org_secrets_org_id_idx ON public.org_secrets USING btree (org_id);
CREATE INDEX alert_rules_org_id_idx ON public.alert_rules USING btree (org_id);
CREATE INDEX team_members_org_id_idx ON public.team_members USING btree (org_id);
CREATE INDEX team_members_email_idx ON public.team_members USING btree (org_id, email);
CREATE INDEX team_members_org_idx ON public.team_members USING btree (org_id, email);
CREATE INDEX ai_recommendations_org_idx ON public.ai_recommendations USING btree (org_id, priority, created_at DESC);
CREATE INDEX ai_recommendations_status_idx ON public.ai_recommendations USING btree (org_id, status, expires_at);
CREATE INDEX onboarding_sessions_org_idx ON public.onboarding_sessions USING btree (org_id);
CREATE INDEX onboarding_sessions_org_started_idx ON public.onboarding_sessions USING btree (org_id, started_at DESC);
CREATE INDEX ai_workspace_profiles_org_idx ON public.ai_workspace_profiles USING btree (org_id);
CREATE INDEX ai_workspace_profiles_session_idx ON public.ai_workspace_profiles USING btree (session_id);
CREATE INDEX ai_generated_missions_org_idx ON public.ai_generated_missions USING btree (org_id);
CREATE INDEX ai_generated_missions_profile_idx ON public.ai_generated_missions USING btree (profile_id);
CREATE INDEX ai_setup_logs_org_idx ON public.ai_setup_logs USING btree (org_id);
CREATE INDEX ai_setup_logs_session_idx ON public.ai_setup_logs USING btree (session_id);
CREATE INDEX growth_objectives_org_idx ON public.growth_objectives USING btree (org_id);
CREATE INDEX seo_forecasts_org_site_idx ON public.seo_forecasts USING btree (org_id, site_url);
CREATE INDEX alert_events_org_id_idx ON public.alert_events USING btree (org_id);
CREATE INDEX alert_events_monitor_id_idx ON public.alert_events USING btree (monitor_id);
CREATE UNIQUE INDEX alert_events_open_dedupe_key_idx ON public.alert_events USING btree (dedupe_key) WHERE ((dedupe_key IS NOT NULL) AND (status = 'open'::text));
CREATE INDEX team_members_org_fk_idx ON public.team_members USING btree (org_id);
CREATE INDEX organizations_owner_idx ON public.organizations USING btree (owner_user_id);
CREATE INDEX organizations_slug_idx ON public.organizations USING btree (slug);
CREATE INDEX team_invitations_org_idx ON public.team_invitations USING btree (org_id);
CREATE INDEX team_invitations_token_idx ON public.team_invitations USING btree (token_hash);
CREATE INDEX team_invitations_email_idx ON public.team_invitations USING btree (org_id, lower(email));
CREATE INDEX team_invitations_status_idx ON public.team_invitations USING btree (org_id, status);
CREATE UNIQUE INDEX team_invitations_pending_email_idx ON public.team_invitations USING btree (org_id, lower(email)) WHERE (status = 'pending'::text);
CREATE UNIQUE INDEX team_invitations_token_hash_unique_idx ON public.team_invitations USING btree (token_hash) WHERE (status = 'pending'::text);
CREATE INDEX funnels_org_id_idx ON public.funnels USING btree (org_id);
CREATE INDEX funnels_org_site_idx ON public.funnels USING btree (org_id, site_url);
CREATE INDEX funnel_steps_org_id_idx ON public.funnel_steps USING btree (org_id);
CREATE INDEX funnel_steps_funnel_pos_idx ON public.funnel_steps USING btree (funnel_id, "position");
CREATE INDEX local_pack_history_org_date_idx ON public.local_pack_history USING btree (org_id, recorded_date DESC);
CREATE UNIQUE INDEX local_pack_history_org_date_src_uidx ON public.local_pack_history USING btree (org_id, recorded_date, source);
CREATE INDEX pending_signups_email_idx ON public.pending_signups USING btree (email);
CREATE INDEX pending_signups_expires_idx ON public.pending_signups USING btree (expires_at);
CREATE INDEX cpt_org_idx ON public.checkout_post_tokens USING btree (org_id);
CREATE INDEX cpt_expires_idx ON public.checkout_post_tokens USING btree (expires_at);
CREATE INDEX users_email_idx ON public.users USING btree (email);
CREATE INDEX org_members_org_idx ON public.organization_members USING btree (organization_id);
CREATE INDEX org_members_user_idx ON public.organization_members USING btree (user_id);
CREATE INDEX org_members_role_idx ON public.organization_members USING btree (role);
CREATE INDEX org_members_status_idx ON public.organization_members USING btree (status);
CREATE INDEX user_sessions_user_id_v2_idx ON public.user_sessions USING btree (user_id_v2) WHERE (user_id_v2 IS NOT NULL);
CREATE INDEX organizations_sub_status_idx ON public.organizations USING btree (subscription_status);
CREATE INDEX organizations_stripe_cust_idx ON public.organizations USING btree (stripe_customer_id) WHERE (stripe_customer_id IS NOT NULL);
CREATE INDEX users_status_idx ON public.users USING btree (status);
CREATE INDEX aap_org_conv_idx ON public.ai_action_proposals USING btree (org_id, conversation_id);
CREATE INDEX aap_expires_idx ON public.ai_action_proposals USING btree (expires_at);
CREATE INDEX aal_org_conv_idx ON public.ai_action_logs USING btree (org_id, conversation_id);
CREATE INDEX calendar_events_date_org_idx ON public.calendar_events USING btree (org_id, date);
CREATE INDEX ach_conv_idx ON public.ai_chat_history USING btree (org_id, conversation_id);
CREATE INDEX notifications_org_id_idx ON public.notifications USING btree (org_id);
CREATE INDEX calendar_events_series_idx ON public.calendar_events USING btree (org_id, series_id) WHERE (series_id IS NOT NULL);
CREATE INDEX org_settings_trial_consumed_idx ON public.org_settings USING btree (trial_consumed_at) WHERE (trial_consumed_at IS NOT NULL);
CREATE INDEX activity_logs_org_created_idx ON public.activity_logs USING btree (org_id, created_at DESC);
CREATE INDEX activity_logs_type_idx ON public.activity_logs USING btree (type);
CREATE INDEX github_connections_org_idx ON public.github_connections USING btree (org_id);
CREATE INDEX permission_logs_org_idx ON public.permission_logs USING btree (org_id, created_at DESC);
CREATE INDEX report_templates_org_idx ON public.report_templates USING btree (org_id);
CREATE UNIQUE INDEX google_reviews_review_org_idx ON public.google_reviews USING btree (review_id, org_id);
CREATE INDEX google_reviews_org_loc_idx ON public.google_reviews USING btree (org_id, location_id);
CREATE INDEX gbp_posts_org_idx ON public.gbp_posts USING btree (org_id, created_at DESC);
CREATE INDEX roles_org_idx ON public.roles USING btree (org_id);
CREATE UNIQUE INDEX gsc_sites_org_url_idx ON public.gsc_sites USING btree (org_id, site_url);
CREATE INDEX reviews_org_idx ON public.reviews USING btree (org_id, created_at DESC);
CREATE INDEX crm_sync_logs_org_idx ON public.crm_sync_logs USING btree (org_id, started_at DESC);
CREATE INDEX automation_templates_org_idx ON public.automation_templates USING btree (org_id);
CREATE INDEX local_heatmaps_org_idx ON public.local_heatmaps USING btree (org_id, created_at DESC);
CREATE INDEX login_audits_org_idx ON public.login_audits USING btree (org_id, created_at DESC);
CREATE INDEX login_audits_email_idx ON public.login_audits USING btree (email);
CREATE UNIQUE INDEX crm_integrations_org_provider_idx ON public.crm_integrations USING btree (org_id, provider);
CREATE INDEX google_locations_org_idx ON public.google_locations USING btree (org_id);
CREATE INDEX sso_providers_org_idx ON public.sso_providers USING btree (org_id);
CREATE UNIQUE INDEX ga4_properties_org_idx ON public.ga4_properties USING btree (org_id);
CREATE INDEX idx_usage_events_org_month ON public.usage_events USING btree (org_id, kind, created_at);
CREATE INDEX google_product_connections_org_idx ON public.google_product_connections USING btree (org_id);
CREATE INDEX user_activity_days_org_idx ON public.user_activity_days USING btree (org_id, day DESC);
CREATE INDEX team_channels_org_idx ON public.team_channels USING btree (org_id);
CREATE INDEX idx_auto_logs_org_created ON public.automation_logs USING btree (org_id, created_at DESC);
CREATE UNIQUE INDEX idx_ai_monthly_usage_org_month ON public.ai_monthly_usage USING btree (org_id, month);
CREATE INDEX ai_alerts_org_idx ON public.ai_alerts USING btree (org_id, triggered_at DESC);
CREATE INDEX competitor_map_results_org_idx ON public.competitor_map_results USING btree (org_id, fetched_at DESC);
CREATE UNIQUE INDEX organization_members_unique_idx ON public.organization_members USING btree (organization_id, user_id);
CREATE UNIQUE INDEX pending_signups_email_active_uniq ON public.pending_signups USING btree (lower(email)) WHERE (consumed_at IS NULL);
CREATE INDEX magic_link_tokens_email_idx ON public.magic_link_tokens USING btree (email);
CREATE INDEX magic_link_tokens_expires_idx ON public.magic_link_tokens USING btree (expires_at);
CREATE UNIQUE INDEX users_email_unique ON public.users USING btree (email);
CREATE INDEX competitors_org_id_idx ON public.competitors USING btree (org_id);
CREATE INDEX lsrh_org_idx ON public.local_seo_ranking_history USING btree (org_id, searched_at DESC);
CREATE INDEX cd_org_idx ON public.custom_dashboards USING btree (org_id, created_at DESC);
CREATE INDEX member_activity_days_org_user_idx ON public.member_activity_days USING btree (org_id, user_id, day DESC);
CREATE INDEX competitor_analysis_org_idx ON public.competitor_analysis USING btree (org_id);
CREATE INDEX competitor_analysis_comp_idx ON public.competitor_analysis USING btree (competitor_id);
CREATE INDEX custom_domains_org_id_idx ON public.custom_domains USING btree (org_id);
CREATE INDEX revenue_leaks_org_id_idx ON public.revenue_leaks USING btree (org_id);
CREATE INDEX idx_missions_org_priority ON public.missions USING btree (org_id, priority_score DESC, created_at DESC);
CREATE INDEX billing_events_org_id_idx ON public.billing_events USING btree (org_id);
CREATE INDEX billing_events_stripe_event_id_idx ON public.billing_events USING btree (stripe_event_id);
CREATE INDEX user_prefs_org_idx ON public.user_prefs USING btree (org_id);
CREATE INDEX org_addons_org_idx ON public.org_addons USING btree (org_id);
CREATE INDEX org_addons_key_idx ON public.org_addons USING btree (org_id, addon_key);
CREATE INDEX user_sessions_org_idx ON public.user_sessions USING btree (org_id);
CREATE INDEX user_sessions_expiry_idx ON public.user_sessions USING btree (expires_at);
CREATE INDEX seller_financial_ledger_seller_idx ON public.seller_financial_ledger USING btree (seller_id, occurred_at DESC);
CREATE INDEX seller_financial_ledger_org_idx ON public.seller_financial_ledger USING btree (org_id, occurred_at DESC);
CREATE INDEX seller_financial_ledger_stripe_idx ON public.seller_financial_ledger USING btree (stripe_invoice_id, stripe_payment_intent_id, stripe_charge_id);
CREATE INDEX sellers_deactivated_at_idx ON public.sellers USING btree (deactivated_at);
CREATE UNIQUE INDEX ai_usage_logs_org_idem_uidx ON public.ai_usage_logs USING btree (org_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE INDEX checkout_subscription_claims_intent_idx ON public.checkout_subscription_claims USING btree (intent_id);
CREATE INDEX bs_own_org_idx ON public.bs_monitor_ownership USING btree (org_id);
CREATE INDEX funnel_events_etape_date_idx ON public.funnel_events USING btree (etape, created_at);
CREATE UNIQUE INDEX funnel_events_idem_uniq ON public.funnel_events USING btree (cle_idempotence) WHERE (cle_idempotence IS NOT NULL);
CREATE UNIQUE INDEX ai_usage_logs_idempotency_key_idx ON public.ai_usage_logs USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE INDEX conversion_event_outbox_due_idx ON public.conversion_event_outbox USING btree (next_attempt_at) WHERE (status = 'pending'::text);
CREATE UNIQUE INDEX gsc_keyword_data_org_kw_date_idx ON public.gsc_keyword_data USING btree (org_id, keyword, date);
CREATE INDEX gsc_keyword_data_org_idx ON public.gsc_keyword_data USING btree (org_id);
CREATE INDEX organic_campaign_goals_org_idx ON public.organic_campaign_goals USING btree (org_id);
CREATE INDEX technical_seo_fix_verifications_org_created_idx ON public.technical_seo_fix_verifications USING btree (org_id, created_at DESC);
CREATE INDEX local_opportunities_org_score_idx ON public.local_opportunities USING btree (org_id, score DESC);
CREATE INDEX local_visibility_scores_org_idx ON public.local_visibility_scores USING btree (org_id, created_at DESC);
CREATE INDEX gbp_posts_due_idx ON public.gbp_posts USING btree (scheduled_at) WHERE (status = 'scheduled'::text);
CREATE INDEX gbp_post_queue_org_idx ON public.gbp_post_queue USING btree (org_id, scheduled_for);
CREATE INDEX gbp_media_assets_org_idx ON public.gbp_media_assets USING btree (org_id, created_at DESC);
CREATE INDEX ai_market_reports_org_history_idx ON public.ai_market_reports USING btree (org_id, generated_at DESC, id DESC);
CREATE INDEX crm_oauth_states_expiry_idx ON public.crm_oauth_states USING btree (expires_at);
CREATE INDEX crm_oauth_states_org_idx ON public.crm_oauth_states USING btree (org_id);
CREATE UNIQUE INDEX crm_contacts_org_provider_ext_idx ON public.crm_contacts USING btree (org_id, provider, external_id);
CREATE INDEX crm_contacts_org_created_idx ON public.crm_contacts USING btree (org_id, created_at DESC);
CREATE INDEX crm_webhook_events_org_idx ON public.crm_webhook_events USING btree (org_id);
CREATE UNIQUE INDEX crm_sync_logs_one_running_idx ON public.crm_sync_logs USING btree (crm_integration_id) WHERE (status = 'running'::text);
CREATE INDEX behavior_events_org_site_created_idx ON public.behavior_events USING btree (org_id, site_url, created_at DESC);
CREATE INDEX behavior_events_org_id_idx ON public.behavior_events USING btree (org_id);
CREATE INDEX behavior_sessions_org_site_idx ON public.behavior_sessions USING btree (org_id, site_url);
CREATE INDEX behavior_sessions_org_id_idx ON public.behavior_sessions USING btree (org_id);
CREATE INDEX behavior_insights_org_site_created_idx ON public.behavior_insights USING btree (org_id, site_url, created_at DESC);
CREATE INDEX behavior_insights_org_id_idx ON public.behavior_insights USING btree (org_id);
CREATE INDEX behavior_nonces_expires_idx ON public.behavior_nonces USING btree (expires_at);
CREATE UNIQUE INDEX behavior_site_tokens_site_url_uidx ON public.behavior_site_tokens USING btree (site_url);
CREATE UNIQUE INDEX behavior_site_tokens_token_hash_uidx ON public.behavior_site_tokens USING btree (token_hash);
CREATE INDEX behavior_site_tokens_org_id_idx ON public.behavior_site_tokens USING btree (org_id);
CREATE INDEX cro_recommendations_org_id_idx ON public.cro_recommendations USING btree (org_id);
CREATE INDEX cro_recommendations_org_site_idx ON public.cro_recommendations USING btree (org_id, site_url, updated_at DESC);
CREATE INDEX cro_experiments_org_id_idx ON public.cro_experiments USING btree (org_id);
CREATE INDEX revenue_leak_resolutions_org_id_idx ON public.revenue_leak_resolutions USING btree (org_id);
CREATE INDEX agency_report_schedules_org_idx ON public.agency_report_schedules USING btree (org_id, enabled);
CREATE INDEX agency_report_schedule_runs_org_idx ON public.agency_report_schedule_runs USING btree (org_id, created_at DESC);
CREATE INDEX agency_customer_portals_org_idx ON public.agency_customer_portals USING btree (org_id, created_at DESC);
CREATE UNIQUE INDEX gsc_page_data_org_page_date_idx ON public.gsc_page_data USING btree (org_id, page, date);
CREATE INDEX gsc_page_data_org_idx ON public.gsc_page_data USING btree (org_id);
CREATE INDEX agency_portfolio_priority_settings_updated_idx ON public.agency_portfolio_priority_settings USING btree (updated_at);
CREATE UNIQUE INDEX team_members_org_lower_email_idx ON public.team_members USING btree (org_id, lower(email)) WHERE (status = 'pending'::text);
CREATE UNIQUE INDEX team_members_unique_live_email_idx ON public.team_members USING btree (org_id, lower(TRIM(BOTH FROM email))) WHERE (status = ANY (ARRAY['active'::text, 'pending'::text, 'suspended'::text]));

-- ===== rls =====
ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_customer_portals ENABLE ROW LEVEL SECURITY; ALTER TABLE public.agency_customer_portals FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agency_portfolio_priority_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agency_report_schedule_runs ENABLE ROW LEVEL SECURITY; ALTER TABLE public.agency_report_schedule_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agency_report_schedules ENABLE ROW LEVEL SECURITY; ALTER TABLE public.agency_report_schedules FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_action_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_action_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_autopilot_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_chat_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_credit_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_generated_missions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_market_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_monthly_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_rate_limit_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_setup_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_logs_idempotency_quarantine ENABLE ROW LEVEL SECURITY; ALTER TABLE public.ai_usage_logs_idempotency_quarantine FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_pending_writes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_workspace_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alert_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alert_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_trail ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.behavior_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.behavior_insights ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.behavior_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY; ALTER TABLE public.billing_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.bs_monitor_ownership ENABLE ROW LEVEL SECURITY; ALTER TABLE public.bs_monitor_ownership FORCE ROW LEVEL SECURITY;
ALTER TABLE public.calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_post_tokens ENABLE ROW LEVEL SECURITY; ALTER TABLE public.checkout_post_tokens FORCE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_subscription_claims ENABLE ROW LEVEL SECURITY; ALTER TABLE public.checkout_subscription_claims FORCE ROW LEVEL SECURITY;
ALTER TABLE public.competitor_analysis ENABLE ROW LEVEL SECURITY; ALTER TABLE public.competitor_analysis FORCE ROW LEVEL SECURITY;
ALTER TABLE public.competitor_map_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competitor_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competitor_rankings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversion_event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversion_opportunity_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_field_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_sync_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cro_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cro_recommendations ENABLE ROW LEVEL SECURITY; ALTER TABLE public.cro_recommendations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.custom_dashboards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.custom_domains ENABLE ROW LEVEL SECURITY; ALTER TABLE public.custom_domains FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dataforseo_quota ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.funnel_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.funnel_steps ENABLE ROW LEVEL SECURITY; ALTER TABLE public.funnel_steps FORCE ROW LEVEL SECURITY;
ALTER TABLE public.funnels ENABLE ROW LEVEL SECURITY; ALTER TABLE public.funnels FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ga4_properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gbp_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gbp_media_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gbp_performance_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gbp_post_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gbp_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.github_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_product_connections ENABLE ROW LEVEL SECURITY; ALTER TABLE public.google_product_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE public.google_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.growth_objectives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsc_keyword_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsc_page_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gsc_sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.incoming_webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.industry_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.keyword_clusters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.keyword_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.keyword_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_heatmaps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_landing_opportunity_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_pack_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_presence_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_seo_ranking_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_visibility_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.login_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.magic_link_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_trends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_activity_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mission_ai_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mission_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.missions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitor_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitor_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitor_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.my_table ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.onboarding_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_addons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_auth_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_checklist ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_member_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organic_campaign_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_members ENABLE ROW LEVEL SECURITY; ALTER TABLE public.organization_members FORCE ROW LEVEL SECURITY;
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.overview_insights_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.overview_insights_rl ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_signups ENABLE ROW LEVEL SECURITY; ALTER TABLE public.pending_signups FORCE ROW LEVEL SECURITY;
ALTER TABLE public.permission_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ranking_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.revenue_leak_resolutions ENABLE ROW LEVEL SECURITY; ALTER TABLE public.revenue_leak_resolutions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.revenue_leaks ENABLE ROW LEVEL SECURITY; ALTER TABLE public.revenue_leaks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seller_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seller_financial_ledger ENABLE ROW LEVEL SECURITY; ALTER TABLE public.seller_financial_ledger FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sellers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seo_change_impact_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seo_forecasts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.share_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sla_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sla_targets ENABLE ROW LEVEL SECURITY; ALTER TABLE public.sla_targets FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sso_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_members_backup_20260715 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.technical_seo_fix_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tracked_keywords ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY; ALTER TABLE public.usage_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.user_activity_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_runs ENABLE ROW LEVEL SECURITY;

-- ===== policies =====
CREATE POLICY agency_customer_portals_tenant ON public.agency_customer_portals AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY agency_portal_bearer_select ON public.agency_customer_portals AS PERMISSIVE FOR SELECT TO public USING ((token_hash = current_setting('app.agency_portal_token_hash'::text, true)));
CREATE POLICY tenant_delete ON public.agency_portfolio_priority_settings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.agency_portfolio_priority_settings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.agency_portfolio_priority_settings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.agency_portfolio_priority_settings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY agency_report_schedule_runs_tenant ON public.agency_report_schedule_runs AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY agency_report_schedules_tenant ON public.agency_report_schedules AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_action_logs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_action_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_action_logs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_action_logs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_action_proposals AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_action_proposals AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_action_proposals AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_action_proposals AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_alerts AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_alerts AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_alerts AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_alerts AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_autopilot_grants AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_autopilot_grants AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_autopilot_grants AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_autopilot_grants AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_chat_history AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_chat_history AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_chat_history AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_chat_history AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_credit_purchases AS PERMISSIVE FOR DELETE TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_credit_purchases AS PERMISSIVE FOR INSERT TO public WITH CHECK (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_credit_purchases AS PERMISSIVE FOR SELECT TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_credit_purchases AS PERMISSIVE FOR UPDATE TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_generated_missions AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_generated_missions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_generated_missions AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_generated_missions AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_market_reports AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_market_reports AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_market_reports AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_market_reports AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_monthly_usage AS PERMISSIVE FOR DELETE TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_monthly_usage AS PERMISSIVE FOR INSERT TO public WITH CHECK (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_monthly_usage AS PERMISSIVE FOR SELECT TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_monthly_usage AS PERMISSIVE FOR UPDATE TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_rate_limit_windows AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_rate_limit_windows AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_rate_limit_windows AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_rate_limit_windows AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY ai_recommendations_org_isolation ON public.ai_recommendations AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_recommendations AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_recommendations AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_recommendations AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_recommendations AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_setup_logs AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_setup_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_setup_logs AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_setup_logs AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_usage_logs AS PERMISSIVE FOR DELETE TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_usage_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_usage_logs AS PERMISSIVE FOR SELECT TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_usage_logs AS PERMISSIVE FOR UPDATE TO public USING (((org_id)::text = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_usage_logs_idempotency_quarantine AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_usage_logs_idempotency_quarantine AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_usage_logs_idempotency_quarantine AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_usage_logs_idempotency_quarantine AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY org_isolation ON public.ai_usage_pending_writes AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ai_workspace_profiles AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ai_workspace_profiles AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ai_workspace_profiles AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ai_workspace_profiles AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.alert_events AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.alert_events AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.alert_events AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.alert_events AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.alert_rules AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.alert_rules AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.alert_rules AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.alert_rules AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.audit_schedules AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.audit_schedules AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.audit_schedules AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.audit_schedules AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.audit_trail AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.audit_trail AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.audit_trail AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.audit_trail AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.audits AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.audits AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.audits AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.audits AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.automation_integrations AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.automation_integrations AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.automation_integrations AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.automation_integrations AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.automation_logs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.automation_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.automation_logs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.automation_logs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.automation_runs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.automation_runs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.automation_runs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.automation_runs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.automation_templates AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.automation_templates AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.automation_templates AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.automation_templates AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.automation_workflows AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.automation_workflows AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.automation_workflows AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.automation_workflows AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.behavior_events AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.behavior_events AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.behavior_events AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.behavior_events AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.behavior_insights AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.behavior_insights AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.behavior_insights AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.behavior_insights AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.behavior_sessions AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.behavior_sessions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.behavior_sessions AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.behavior_sessions AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY be_select ON public.billing_events AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.bs_monitor_ownership AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.bs_monitor_ownership AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.bs_monitor_ownership AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.bs_monitor_ownership AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.calendar_events AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.calendar_events AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.calendar_events AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.calendar_events AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.checkout_post_tokens AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.checkout_post_tokens AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.checkout_post_tokens AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.checkout_post_tokens AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.competitor_analysis AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.competitor_analysis AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.competitor_analysis AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.competitor_analysis AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.competitor_movements AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.competitor_movements AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.competitor_movements AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.competitor_movements AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.competitor_rankings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.competitor_rankings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.competitor_rankings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.competitor_rankings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.competitors AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.competitors AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.competitors AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.competitors AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.connectors AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.connectors AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.connectors AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.connectors AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.conversion_opportunity_settings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.conversion_opportunity_settings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.conversion_opportunity_settings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.conversion_opportunity_settings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.crm_contacts AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.crm_contacts AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.crm_contacts AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.crm_contacts AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.crm_field_mappings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.crm_field_mappings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.crm_field_mappings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.crm_field_mappings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.crm_integrations AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.crm_integrations AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.crm_integrations AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.crm_integrations AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.crm_oauth_states AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.crm_oauth_states AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.crm_oauth_states AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.crm_oauth_states AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.crm_sync_logs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.crm_sync_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.crm_sync_logs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.crm_sync_logs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.crm_webhook_events AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.crm_webhook_events AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.crm_webhook_events AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.crm_webhook_events AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.cro_experiments AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.cro_experiments AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.cro_experiments AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.cro_experiments AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.cro_recommendations AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.cro_recommendations AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.cro_recommendations AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.cro_recommendations AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY cd_delete ON public.custom_dashboards AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY cd_insert ON public.custom_dashboards AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY cd_select ON public.custom_dashboards AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY cd_update ON public.custom_dashboards AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY custom_domains_tenant_delete ON public.custom_domains AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY custom_domains_tenant_insert ON public.custom_domains AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY custom_domains_tenant_select ON public.custom_domains AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY custom_domains_tenant_update ON public.custom_domains AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.dataforseo_quota AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.dataforseo_quota AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.dataforseo_quota AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.dataforseo_quota AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY funnel_steps_isolation ON public.funnel_steps AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY funnels_isolation ON public.funnels AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ga4_properties AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ga4_properties AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ga4_properties AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ga4_properties AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gbp_locations AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gbp_locations AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gbp_locations AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gbp_locations AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gbp_media_assets AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gbp_media_assets AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gbp_media_assets AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gbp_media_assets AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gbp_performance_settings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gbp_performance_settings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gbp_performance_settings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gbp_performance_settings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gbp_post_queue AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gbp_post_queue AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gbp_post_queue AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gbp_post_queue AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gbp_posts AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gbp_posts AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gbp_posts AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gbp_posts AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.github_connections AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.github_connections AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.github_connections AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.github_connections AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.google_accounts AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.google_accounts AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.google_accounts AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.google_accounts AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.google_locations AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.google_locations AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.google_locations AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.google_locations AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.google_oauth_states AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.google_oauth_states AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.google_oauth_states AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.google_oauth_states AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.google_product_connections AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.google_product_connections AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.google_product_connections AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.google_product_connections AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.google_reviews AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.google_reviews AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.google_reviews AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.google_reviews AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.google_tokens AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.google_tokens AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.google_tokens AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.google_tokens AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.growth_objectives AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.growth_objectives AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.growth_objectives AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.growth_objectives AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gsc_keyword_data AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gsc_keyword_data AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gsc_keyword_data AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gsc_keyword_data AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gsc_page_data AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gsc_page_data AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gsc_page_data AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gsc_page_data AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.gsc_sites AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.gsc_sites AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.gsc_sites AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.gsc_sites AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.incoming_webhooks AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.incoming_webhooks AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.incoming_webhooks AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.incoming_webhooks AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.industry_signals AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.industry_signals AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.industry_signals AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.industry_signals AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.keyword_clusters AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.keyword_clusters AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.keyword_clusters AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.keyword_clusters AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.keyword_history AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.keyword_history AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.keyword_history AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.keyword_history AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.keyword_opportunities AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.keyword_opportunities AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.keyword_opportunities AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.keyword_opportunities AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.local_heatmaps AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.local_heatmaps AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.local_heatmaps AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.local_heatmaps AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.local_landing_opportunity_settings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.local_landing_opportunity_settings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.local_landing_opportunity_settings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.local_landing_opportunity_settings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.local_opportunities AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.local_opportunities AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.local_opportunities AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.local_opportunities AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.local_pack_history AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.local_pack_history AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.local_pack_history AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.local_pack_history AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.local_presence_settings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.local_presence_settings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.local_presence_settings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.local_presence_settings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY lsrh_delete ON public.local_seo_ranking_history AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY lsrh_insert ON public.local_seo_ranking_history AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY lsrh_select ON public.local_seo_ranking_history AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.local_visibility_scores AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.local_visibility_scores AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.local_visibility_scores AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.local_visibility_scores AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.login_audits AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.login_audits AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.login_audits AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.login_audits AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.market_opportunities AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.market_opportunities AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.market_opportunities AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.market_opportunities AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.market_trends AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.market_trends AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.market_trends AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.market_trends AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY mad_insert ON public.member_activity_days AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY mad_select ON public.member_activity_days AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.mission_ai_logs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.mission_ai_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.mission_ai_logs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.mission_ai_logs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.mission_history AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.mission_history AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.mission_history AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.mission_history AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.missions AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.missions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.missions AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.missions AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.monitor_checks AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.monitor_checks AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.monitor_checks AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.monitor_checks AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.monitor_incidents AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.monitor_incidents AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.monitor_incidents AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.monitor_incidents AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.monitor_logs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.monitor_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.monitor_logs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.monitor_logs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.monitors AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.monitors AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.monitors AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.monitors AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.notifications AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.notifications AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.notifications AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.notifications AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.oauth_connections AS PERMISSIVE FOR DELETE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.oauth_connections AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.oauth_connections AS PERMISSIVE FOR SELECT TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.oauth_connections AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.onboarding_sessions AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.onboarding_sessions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.onboarding_sessions AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.onboarding_sessions AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.org_addons AS PERMISSIVE FOR DELETE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.org_addons AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.org_addons AS PERMISSIVE FOR SELECT TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.org_addons AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.org_auth_config AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.org_auth_config AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.org_auth_config AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.org_auth_config AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.org_checklist AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.org_checklist AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.org_checklist AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.org_checklist AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.org_member_permissions AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.org_member_permissions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.org_member_permissions AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.org_member_permissions AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.org_secrets AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.org_secrets AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.org_secrets AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.org_secrets AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.org_settings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.org_settings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.org_settings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.org_settings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.organic_campaign_goals AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.organic_campaign_goals AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.organic_campaign_goals AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.organic_campaign_goals AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.organization_members AS PERMISSIVE FOR DELETE TO public USING ((organization_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.organization_members AS PERMISSIVE FOR INSERT TO public WITH CHECK ((organization_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.organization_members AS PERMISSIVE FOR SELECT TO public USING ((organization_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.organization_members AS PERMISSIVE FOR UPDATE TO public USING ((organization_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.overview_insights_cache AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.overview_insights_cache AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.overview_insights_cache AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.overview_insights_cache AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.overview_insights_rl AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.overview_insights_rl AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.overview_insights_rl AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.overview_insights_rl AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.permission_logs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.permission_logs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.permission_logs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.permission_logs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.ranking_alerts AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.ranking_alerts AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.ranking_alerts AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.ranking_alerts AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.report_exports AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.report_exports AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.report_exports AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.report_exports AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.report_templates AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.report_templates AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.report_templates AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.report_templates AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.reports AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.reports AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.reports AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.reports AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.revenue_leak_resolutions AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.revenue_leak_resolutions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.revenue_leak_resolutions AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.revenue_leak_resolutions AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY revenue_leaks_tenant_delete ON public.revenue_leaks AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY revenue_leaks_tenant_insert ON public.revenue_leaks AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY revenue_leaks_tenant_select ON public.revenue_leaks AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY revenue_leaks_tenant_update ON public.revenue_leaks AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.reviews AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.reviews AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.reviews AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.reviews AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.roles AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.roles AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.roles AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.roles AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY seller_commissions_app_user_all ON public.seller_commissions AS PERMISSIVE FOR ALL TO app_user USING (true) WITH CHECK (true);
CREATE POLICY sellers_app_user_all ON public.sellers AS PERMISSIVE FOR ALL TO app_user USING (true) WITH CHECK (true);
CREATE POLICY tenant_delete ON public.seo_change_impact_settings AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.seo_change_impact_settings AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.seo_change_impact_settings AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.seo_change_impact_settings AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.seo_forecasts AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.seo_forecasts AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.seo_forecasts AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.seo_forecasts AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.share_tokens AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.share_tokens AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.share_tokens AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.share_tokens AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.sla_reports AS PERMISSIVE FOR DELETE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.sla_reports AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.sla_reports AS PERMISSIVE FOR SELECT TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.sla_reports AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY sla_targets_tenant_delete ON public.sla_targets AS PERMISSIVE FOR DELETE TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY sla_targets_tenant_insert ON public.sla_targets AS PERMISSIVE FOR INSERT TO public WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY sla_targets_tenant_select ON public.sla_targets AS PERMISSIVE FOR SELECT TO public USING ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY sla_targets_tenant_update ON public.sla_targets AS PERMISSIVE FOR UPDATE TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.sso_providers AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.sso_providers AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.sso_providers AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.sso_providers AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY subscriptions_insert_own ON public.subscriptions AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK ((auth.uid() = user_id));
CREATE POLICY subscriptions_select_own ON public.subscriptions AS PERMISSIVE FOR SELECT TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY subscriptions_update_own ON public.subscriptions AS PERMISSIVE FOR UPDATE TO authenticated USING ((auth.uid() = user_id)) WITH CHECK ((auth.uid() = user_id));
CREATE POLICY tenant_delete ON public.subscriptions AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.subscriptions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.subscriptions AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.subscriptions AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tc_delete ON public.team_channels AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tc_insert ON public.team_channels AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tc_select ON public.team_channels AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tc_update ON public.team_channels AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.team_files AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.team_files AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.team_files AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.team_files AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.team_invitations AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.team_invitations AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.team_invitations AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.team_invitations AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.team_members AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = COALESCE(current_setting('app.current_org_id'::text, true), 'default'::text)));
CREATE POLICY tenant_insert ON public.team_members AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = COALESCE(current_setting('app.current_org_id'::text, true), 'default'::text)));
CREATE POLICY tenant_select ON public.team_members AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = COALESCE(current_setting('app.current_org_id'::text, true), 'default'::text)));
CREATE POLICY tenant_update ON public.team_members AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = COALESCE(current_setting('app.current_org_id'::text, true), 'default'::text))) WITH CHECK ((COALESCE(org_id, 'default'::text) = COALESCE(current_setting('app.current_org_id'::text, true), 'default'::text)));
CREATE POLICY tenant_delete ON public.team_members_backup_20260715 AS PERMISSIVE FOR DELETE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.team_members_backup_20260715 AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.team_members_backup_20260715 AS PERMISSIVE FOR SELECT TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.team_members_backup_20260715 AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE((org_id)::text, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.team_messages AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.team_messages AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.team_messages AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.team_messages AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.technical_seo_fix_verifications AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.technical_seo_fix_verifications AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.technical_seo_fix_verifications AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.technical_seo_fix_verifications AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.tracked_keywords AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.tracked_keywords AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.tracked_keywords AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.tracked_keywords AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.usage AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.usage AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.usage AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.usage AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY usage_delete_own ON public.usage AS PERMISSIVE FOR DELETE TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY usage_insert_own ON public.usage AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK ((auth.uid() = user_id));
CREATE POLICY usage_select_own ON public.usage AS PERMISSIVE FOR SELECT TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY usage_update_own ON public.usage AS PERMISSIVE FOR UPDATE TO authenticated USING ((auth.uid() = user_id)) WITH CHECK ((auth.uid() = user_id));
CREATE POLICY usage_events_org_isolation ON public.usage_events AS PERMISSIVE FOR ALL TO public USING ((org_id = current_setting('app.current_org_id'::text, true))) WITH CHECK ((org_id = current_setting('app.current_org_id'::text, true)));
CREATE POLICY uad_delete ON public.user_activity_days AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY uad_insert ON public.user_activity_days AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY uad_select ON public.user_activity_days AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.user_prefs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.user_prefs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.user_prefs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.user_prefs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_delete ON public.user_sessions AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.user_sessions AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.user_sessions AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.user_sessions AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY users_insert_own ON public.users AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK ((auth.uid() = id));
CREATE POLICY users_select_own ON public.users AS PERMISSIVE FOR SELECT TO authenticated USING ((auth.uid() = id));
CREATE POLICY users_update_own ON public.users AS PERMISSIVE FOR UPDATE TO authenticated USING ((auth.uid() = id)) WITH CHECK ((auth.uid() = id));
CREATE POLICY tenant_delete ON public.workflow_runs AS PERMISSIVE FOR DELETE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_insert ON public.workflow_runs AS PERMISSIVE FOR INSERT TO public WITH CHECK ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_select ON public.workflow_runs AS PERMISSIVE FOR SELECT TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));
CREATE POLICY tenant_update ON public.workflow_runs AS PERMISSIVE FOR UPDATE TO public USING ((COALESCE(org_id, 'default'::text) = current_setting('app.current_org_id'::text, true)));

-- ===== grants =====
GRANT DELETE ON public.activity_logs TO app_user;
GRANT INSERT ON public.activity_logs TO app_user;
GRANT SELECT ON public.activity_logs TO app_user;
GRANT UPDATE ON public.activity_logs TO app_user;
GRANT DELETE ON public.activity_logs TO service_role;
GRANT INSERT ON public.activity_logs TO service_role;
GRANT MAINTAIN ON public.activity_logs TO service_role;
GRANT REFERENCES ON public.activity_logs TO service_role;
GRANT SELECT ON public.activity_logs TO service_role;
GRANT TRIGGER ON public.activity_logs TO service_role;
GRANT TRUNCATE ON public.activity_logs TO service_role;
GRANT UPDATE ON public.activity_logs TO service_role;
GRANT DELETE ON public.agency_customer_portals TO app_user;
GRANT INSERT ON public.agency_customer_portals TO app_user;
GRANT SELECT ON public.agency_customer_portals TO app_user;
GRANT UPDATE ON public.agency_customer_portals TO app_user;
GRANT DELETE ON public.agency_customer_portals TO service_role;
GRANT INSERT ON public.agency_customer_portals TO service_role;
GRANT MAINTAIN ON public.agency_customer_portals TO service_role;
GRANT REFERENCES ON public.agency_customer_portals TO service_role;
GRANT SELECT ON public.agency_customer_portals TO service_role;
GRANT TRIGGER ON public.agency_customer_portals TO service_role;
GRANT TRUNCATE ON public.agency_customer_portals TO service_role;
GRANT UPDATE ON public.agency_customer_portals TO service_role;
GRANT DELETE ON public.agency_portfolio_priority_settings TO app_user;
GRANT INSERT ON public.agency_portfolio_priority_settings TO app_user;
GRANT SELECT ON public.agency_portfolio_priority_settings TO app_user;
GRANT UPDATE ON public.agency_portfolio_priority_settings TO app_user;
GRANT DELETE ON public.agency_portfolio_priority_settings TO service_role;
GRANT INSERT ON public.agency_portfolio_priority_settings TO service_role;
GRANT MAINTAIN ON public.agency_portfolio_priority_settings TO service_role;
GRANT REFERENCES ON public.agency_portfolio_priority_settings TO service_role;
GRANT SELECT ON public.agency_portfolio_priority_settings TO service_role;
GRANT TRIGGER ON public.agency_portfolio_priority_settings TO service_role;
GRANT TRUNCATE ON public.agency_portfolio_priority_settings TO service_role;
GRANT UPDATE ON public.agency_portfolio_priority_settings TO service_role;
GRANT DELETE ON public.agency_report_schedule_runs TO app_user;
GRANT INSERT ON public.agency_report_schedule_runs TO app_user;
GRANT SELECT ON public.agency_report_schedule_runs TO app_user;
GRANT UPDATE ON public.agency_report_schedule_runs TO app_user;
GRANT DELETE ON public.agency_report_schedule_runs TO service_role;
GRANT INSERT ON public.agency_report_schedule_runs TO service_role;
GRANT MAINTAIN ON public.agency_report_schedule_runs TO service_role;
GRANT REFERENCES ON public.agency_report_schedule_runs TO service_role;
GRANT SELECT ON public.agency_report_schedule_runs TO service_role;
GRANT TRIGGER ON public.agency_report_schedule_runs TO service_role;
GRANT TRUNCATE ON public.agency_report_schedule_runs TO service_role;
GRANT UPDATE ON public.agency_report_schedule_runs TO service_role;
GRANT DELETE ON public.agency_report_schedules TO app_user;
GRANT INSERT ON public.agency_report_schedules TO app_user;
GRANT SELECT ON public.agency_report_schedules TO app_user;
GRANT UPDATE ON public.agency_report_schedules TO app_user;
GRANT DELETE ON public.agency_report_schedules TO service_role;
GRANT INSERT ON public.agency_report_schedules TO service_role;
GRANT MAINTAIN ON public.agency_report_schedules TO service_role;
GRANT REFERENCES ON public.agency_report_schedules TO service_role;
GRANT SELECT ON public.agency_report_schedules TO service_role;
GRANT TRIGGER ON public.agency_report_schedules TO service_role;
GRANT TRUNCATE ON public.agency_report_schedules TO service_role;
GRANT UPDATE ON public.agency_report_schedules TO service_role;
GRANT DELETE ON public.ai_action_logs TO app_user;
GRANT INSERT ON public.ai_action_logs TO app_user;
GRANT SELECT ON public.ai_action_logs TO app_user;
GRANT UPDATE ON public.ai_action_logs TO app_user;
GRANT DELETE ON public.ai_action_logs TO service_role;
GRANT INSERT ON public.ai_action_logs TO service_role;
GRANT MAINTAIN ON public.ai_action_logs TO service_role;
GRANT REFERENCES ON public.ai_action_logs TO service_role;
GRANT SELECT ON public.ai_action_logs TO service_role;
GRANT TRIGGER ON public.ai_action_logs TO service_role;
GRANT TRUNCATE ON public.ai_action_logs TO service_role;
GRANT UPDATE ON public.ai_action_logs TO service_role;
GRANT DELETE ON public.ai_action_proposals TO app_user;
GRANT INSERT ON public.ai_action_proposals TO app_user;
GRANT SELECT ON public.ai_action_proposals TO app_user;
GRANT UPDATE ON public.ai_action_proposals TO app_user;
GRANT DELETE ON public.ai_action_proposals TO service_role;
GRANT INSERT ON public.ai_action_proposals TO service_role;
GRANT MAINTAIN ON public.ai_action_proposals TO service_role;
GRANT REFERENCES ON public.ai_action_proposals TO service_role;
GRANT SELECT ON public.ai_action_proposals TO service_role;
GRANT TRIGGER ON public.ai_action_proposals TO service_role;
GRANT TRUNCATE ON public.ai_action_proposals TO service_role;
GRANT UPDATE ON public.ai_action_proposals TO service_role;
GRANT DELETE ON public.ai_alerts TO app_user;
GRANT INSERT ON public.ai_alerts TO app_user;
GRANT SELECT ON public.ai_alerts TO app_user;
GRANT UPDATE ON public.ai_alerts TO app_user;
GRANT DELETE ON public.ai_alerts TO service_role;
GRANT INSERT ON public.ai_alerts TO service_role;
GRANT MAINTAIN ON public.ai_alerts TO service_role;
GRANT REFERENCES ON public.ai_alerts TO service_role;
GRANT SELECT ON public.ai_alerts TO service_role;
GRANT TRIGGER ON public.ai_alerts TO service_role;
GRANT TRUNCATE ON public.ai_alerts TO service_role;
GRANT UPDATE ON public.ai_alerts TO service_role;
GRANT DELETE ON public.ai_autopilot_grants TO app_user;
GRANT INSERT ON public.ai_autopilot_grants TO app_user;
GRANT SELECT ON public.ai_autopilot_grants TO app_user;
GRANT UPDATE ON public.ai_autopilot_grants TO app_user;
GRANT DELETE ON public.ai_autopilot_grants TO service_role;
GRANT INSERT ON public.ai_autopilot_grants TO service_role;
GRANT MAINTAIN ON public.ai_autopilot_grants TO service_role;
GRANT REFERENCES ON public.ai_autopilot_grants TO service_role;
GRANT SELECT ON public.ai_autopilot_grants TO service_role;
GRANT TRIGGER ON public.ai_autopilot_grants TO service_role;
GRANT TRUNCATE ON public.ai_autopilot_grants TO service_role;
GRANT UPDATE ON public.ai_autopilot_grants TO service_role;
GRANT DELETE ON public.ai_chat_history TO app_user;
GRANT INSERT ON public.ai_chat_history TO app_user;
GRANT SELECT ON public.ai_chat_history TO app_user;
GRANT UPDATE ON public.ai_chat_history TO app_user;
GRANT DELETE ON public.ai_chat_history TO service_role;
GRANT INSERT ON public.ai_chat_history TO service_role;
GRANT MAINTAIN ON public.ai_chat_history TO service_role;
GRANT REFERENCES ON public.ai_chat_history TO service_role;
GRANT SELECT ON public.ai_chat_history TO service_role;
GRANT TRIGGER ON public.ai_chat_history TO service_role;
GRANT TRUNCATE ON public.ai_chat_history TO service_role;
GRANT UPDATE ON public.ai_chat_history TO service_role;
GRANT DELETE ON public.ai_credit_purchases TO app_user;
GRANT INSERT ON public.ai_credit_purchases TO app_user;
GRANT SELECT ON public.ai_credit_purchases TO app_user;
GRANT UPDATE ON public.ai_credit_purchases TO app_user;
GRANT DELETE ON public.ai_credit_purchases TO service_role;
GRANT INSERT ON public.ai_credit_purchases TO service_role;
GRANT MAINTAIN ON public.ai_credit_purchases TO service_role;
GRANT REFERENCES ON public.ai_credit_purchases TO service_role;
GRANT SELECT ON public.ai_credit_purchases TO service_role;
GRANT TRIGGER ON public.ai_credit_purchases TO service_role;
GRANT TRUNCATE ON public.ai_credit_purchases TO service_role;
GRANT UPDATE ON public.ai_credit_purchases TO service_role;
GRANT DELETE ON public.ai_generated_missions TO app_user;
GRANT INSERT ON public.ai_generated_missions TO app_user;
GRANT SELECT ON public.ai_generated_missions TO app_user;
GRANT UPDATE ON public.ai_generated_missions TO app_user;
GRANT DELETE ON public.ai_generated_missions TO service_role;
GRANT INSERT ON public.ai_generated_missions TO service_role;
GRANT MAINTAIN ON public.ai_generated_missions TO service_role;
GRANT REFERENCES ON public.ai_generated_missions TO service_role;
GRANT SELECT ON public.ai_generated_missions TO service_role;
GRANT TRIGGER ON public.ai_generated_missions TO service_role;
GRANT TRUNCATE ON public.ai_generated_missions TO service_role;
GRANT UPDATE ON public.ai_generated_missions TO service_role;
GRANT DELETE ON public.ai_market_reports TO app_user;
GRANT INSERT ON public.ai_market_reports TO app_user;
GRANT SELECT ON public.ai_market_reports TO app_user;
GRANT UPDATE ON public.ai_market_reports TO app_user;
GRANT DELETE ON public.ai_market_reports TO service_role;
GRANT INSERT ON public.ai_market_reports TO service_role;
GRANT MAINTAIN ON public.ai_market_reports TO service_role;
GRANT REFERENCES ON public.ai_market_reports TO service_role;
GRANT SELECT ON public.ai_market_reports TO service_role;
GRANT TRIGGER ON public.ai_market_reports TO service_role;
GRANT TRUNCATE ON public.ai_market_reports TO service_role;
GRANT UPDATE ON public.ai_market_reports TO service_role;
GRANT DELETE ON public.ai_monthly_usage TO app_user;
GRANT INSERT ON public.ai_monthly_usage TO app_user;
GRANT SELECT ON public.ai_monthly_usage TO app_user;
GRANT UPDATE ON public.ai_monthly_usage TO app_user;
GRANT DELETE ON public.ai_monthly_usage TO service_role;
GRANT INSERT ON public.ai_monthly_usage TO service_role;
GRANT MAINTAIN ON public.ai_monthly_usage TO service_role;
GRANT REFERENCES ON public.ai_monthly_usage TO service_role;
GRANT SELECT ON public.ai_monthly_usage TO service_role;
GRANT TRIGGER ON public.ai_monthly_usage TO service_role;
GRANT TRUNCATE ON public.ai_monthly_usage TO service_role;
GRANT UPDATE ON public.ai_monthly_usage TO service_role;
GRANT DELETE ON public.ai_rate_limit_windows TO app_user;
GRANT INSERT ON public.ai_rate_limit_windows TO app_user;
GRANT SELECT ON public.ai_rate_limit_windows TO app_user;
GRANT UPDATE ON public.ai_rate_limit_windows TO app_user;
GRANT DELETE ON public.ai_rate_limit_windows TO service_role;
GRANT INSERT ON public.ai_rate_limit_windows TO service_role;
GRANT MAINTAIN ON public.ai_rate_limit_windows TO service_role;
GRANT REFERENCES ON public.ai_rate_limit_windows TO service_role;
GRANT SELECT ON public.ai_rate_limit_windows TO service_role;
GRANT TRIGGER ON public.ai_rate_limit_windows TO service_role;
GRANT TRUNCATE ON public.ai_rate_limit_windows TO service_role;
GRANT UPDATE ON public.ai_rate_limit_windows TO service_role;
GRANT DELETE ON public.ai_recommendations TO app_user;
GRANT INSERT ON public.ai_recommendations TO app_user;
GRANT SELECT ON public.ai_recommendations TO app_user;
GRANT UPDATE ON public.ai_recommendations TO app_user;
GRANT DELETE ON public.ai_recommendations TO service_role;
GRANT INSERT ON public.ai_recommendations TO service_role;
GRANT MAINTAIN ON public.ai_recommendations TO service_role;
GRANT REFERENCES ON public.ai_recommendations TO service_role;
GRANT SELECT ON public.ai_recommendations TO service_role;
GRANT TRIGGER ON public.ai_recommendations TO service_role;
GRANT TRUNCATE ON public.ai_recommendations TO service_role;
GRANT UPDATE ON public.ai_recommendations TO service_role;
GRANT DELETE ON public.ai_setup_logs TO app_user;
GRANT INSERT ON public.ai_setup_logs TO app_user;
GRANT SELECT ON public.ai_setup_logs TO app_user;
GRANT UPDATE ON public.ai_setup_logs TO app_user;
GRANT DELETE ON public.ai_setup_logs TO service_role;
GRANT INSERT ON public.ai_setup_logs TO service_role;
GRANT MAINTAIN ON public.ai_setup_logs TO service_role;
GRANT REFERENCES ON public.ai_setup_logs TO service_role;
GRANT SELECT ON public.ai_setup_logs TO service_role;
GRANT TRIGGER ON public.ai_setup_logs TO service_role;
GRANT TRUNCATE ON public.ai_setup_logs TO service_role;
GRANT UPDATE ON public.ai_setup_logs TO service_role;
GRANT DELETE ON public.ai_usage_logs TO app_user;
GRANT INSERT ON public.ai_usage_logs TO app_user;
GRANT SELECT ON public.ai_usage_logs TO app_user;
GRANT UPDATE ON public.ai_usage_logs TO app_user;
GRANT DELETE ON public.ai_usage_logs TO service_role;
GRANT INSERT ON public.ai_usage_logs TO service_role;
GRANT MAINTAIN ON public.ai_usage_logs TO service_role;
GRANT REFERENCES ON public.ai_usage_logs TO service_role;
GRANT SELECT ON public.ai_usage_logs TO service_role;
GRANT TRIGGER ON public.ai_usage_logs TO service_role;
GRANT TRUNCATE ON public.ai_usage_logs TO service_role;
GRANT UPDATE ON public.ai_usage_logs TO service_role;
GRANT DELETE ON public.ai_usage_logs_idempotency_quarantine TO app_user;
GRANT INSERT ON public.ai_usage_logs_idempotency_quarantine TO app_user;
GRANT SELECT ON public.ai_usage_logs_idempotency_quarantine TO app_user;
GRANT UPDATE ON public.ai_usage_logs_idempotency_quarantine TO app_user;
GRANT DELETE ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT INSERT ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT MAINTAIN ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT REFERENCES ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT SELECT ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT TRIGGER ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT TRUNCATE ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT UPDATE ON public.ai_usage_logs_idempotency_quarantine TO service_role;
GRANT DELETE ON public.ai_usage_pending_writes TO app_user;
GRANT INSERT ON public.ai_usage_pending_writes TO app_user;
GRANT SELECT ON public.ai_usage_pending_writes TO app_user;
GRANT UPDATE ON public.ai_usage_pending_writes TO app_user;
GRANT DELETE ON public.ai_usage_pending_writes TO service_role;
GRANT INSERT ON public.ai_usage_pending_writes TO service_role;
GRANT MAINTAIN ON public.ai_usage_pending_writes TO service_role;
GRANT REFERENCES ON public.ai_usage_pending_writes TO service_role;
GRANT SELECT ON public.ai_usage_pending_writes TO service_role;
GRANT TRIGGER ON public.ai_usage_pending_writes TO service_role;
GRANT TRUNCATE ON public.ai_usage_pending_writes TO service_role;
GRANT UPDATE ON public.ai_usage_pending_writes TO service_role;
GRANT DELETE ON public.ai_workspace_profiles TO app_user;
GRANT INSERT ON public.ai_workspace_profiles TO app_user;
GRANT SELECT ON public.ai_workspace_profiles TO app_user;
GRANT UPDATE ON public.ai_workspace_profiles TO app_user;
GRANT DELETE ON public.ai_workspace_profiles TO service_role;
GRANT INSERT ON public.ai_workspace_profiles TO service_role;
GRANT MAINTAIN ON public.ai_workspace_profiles TO service_role;
GRANT REFERENCES ON public.ai_workspace_profiles TO service_role;
GRANT SELECT ON public.ai_workspace_profiles TO service_role;
GRANT TRIGGER ON public.ai_workspace_profiles TO service_role;
GRANT TRUNCATE ON public.ai_workspace_profiles TO service_role;
GRANT UPDATE ON public.ai_workspace_profiles TO service_role;
GRANT DELETE ON public.alert_events TO app_user;
GRANT INSERT ON public.alert_events TO app_user;
GRANT SELECT ON public.alert_events TO app_user;
GRANT UPDATE ON public.alert_events TO app_user;
GRANT DELETE ON public.alert_events TO service_role;
GRANT INSERT ON public.alert_events TO service_role;
GRANT MAINTAIN ON public.alert_events TO service_role;
GRANT REFERENCES ON public.alert_events TO service_role;
GRANT SELECT ON public.alert_events TO service_role;
GRANT TRIGGER ON public.alert_events TO service_role;
GRANT TRUNCATE ON public.alert_events TO service_role;
GRANT UPDATE ON public.alert_events TO service_role;
GRANT DELETE ON public.alert_rules TO app_user;
GRANT INSERT ON public.alert_rules TO app_user;
GRANT SELECT ON public.alert_rules TO app_user;
GRANT UPDATE ON public.alert_rules TO app_user;
GRANT DELETE ON public.alert_rules TO service_role;
GRANT INSERT ON public.alert_rules TO service_role;
GRANT MAINTAIN ON public.alert_rules TO service_role;
GRANT REFERENCES ON public.alert_rules TO service_role;
GRANT SELECT ON public.alert_rules TO service_role;
GRANT TRIGGER ON public.alert_rules TO service_role;
GRANT TRUNCATE ON public.alert_rules TO service_role;
GRANT UPDATE ON public.alert_rules TO service_role;
GRANT DELETE ON public.audit_schedules TO app_user;
GRANT INSERT ON public.audit_schedules TO app_user;
GRANT SELECT ON public.audit_schedules TO app_user;
GRANT UPDATE ON public.audit_schedules TO app_user;
GRANT DELETE ON public.audit_schedules TO service_role;
GRANT INSERT ON public.audit_schedules TO service_role;
GRANT MAINTAIN ON public.audit_schedules TO service_role;
GRANT REFERENCES ON public.audit_schedules TO service_role;
GRANT SELECT ON public.audit_schedules TO service_role;
GRANT TRIGGER ON public.audit_schedules TO service_role;
GRANT TRUNCATE ON public.audit_schedules TO service_role;
GRANT UPDATE ON public.audit_schedules TO service_role;
GRANT DELETE ON public.audit_trail TO app_user;
GRANT INSERT ON public.audit_trail TO app_user;
GRANT SELECT ON public.audit_trail TO app_user;
GRANT UPDATE ON public.audit_trail TO app_user;
GRANT DELETE ON public.audit_trail TO service_role;
GRANT INSERT ON public.audit_trail TO service_role;
GRANT MAINTAIN ON public.audit_trail TO service_role;
GRANT REFERENCES ON public.audit_trail TO service_role;
GRANT SELECT ON public.audit_trail TO service_role;
GRANT TRIGGER ON public.audit_trail TO service_role;
GRANT TRUNCATE ON public.audit_trail TO service_role;
GRANT UPDATE ON public.audit_trail TO service_role;
GRANT DELETE ON public.audits TO app_user;
GRANT INSERT ON public.audits TO app_user;
GRANT SELECT ON public.audits TO app_user;
GRANT UPDATE ON public.audits TO app_user;
GRANT DELETE ON public.audits TO service_role;
GRANT INSERT ON public.audits TO service_role;
GRANT MAINTAIN ON public.audits TO service_role;
GRANT REFERENCES ON public.audits TO service_role;
GRANT SELECT ON public.audits TO service_role;
GRANT TRIGGER ON public.audits TO service_role;
GRANT TRUNCATE ON public.audits TO service_role;
GRANT UPDATE ON public.audits TO service_role;
GRANT DELETE ON public.automation_integrations TO app_user;
GRANT INSERT ON public.automation_integrations TO app_user;
GRANT SELECT ON public.automation_integrations TO app_user;
GRANT UPDATE ON public.automation_integrations TO app_user;
GRANT DELETE ON public.automation_integrations TO service_role;
GRANT INSERT ON public.automation_integrations TO service_role;
GRANT MAINTAIN ON public.automation_integrations TO service_role;
GRANT REFERENCES ON public.automation_integrations TO service_role;
GRANT SELECT ON public.automation_integrations TO service_role;
GRANT TRIGGER ON public.automation_integrations TO service_role;
GRANT TRUNCATE ON public.automation_integrations TO service_role;
GRANT UPDATE ON public.automation_integrations TO service_role;
GRANT DELETE ON public.automation_logs TO app_user;
GRANT INSERT ON public.automation_logs TO app_user;
GRANT SELECT ON public.automation_logs TO app_user;
GRANT UPDATE ON public.automation_logs TO app_user;
GRANT DELETE ON public.automation_logs TO service_role;
GRANT INSERT ON public.automation_logs TO service_role;
GRANT MAINTAIN ON public.automation_logs TO service_role;
GRANT REFERENCES ON public.automation_logs TO service_role;
GRANT SELECT ON public.automation_logs TO service_role;
GRANT TRIGGER ON public.automation_logs TO service_role;
GRANT TRUNCATE ON public.automation_logs TO service_role;
GRANT UPDATE ON public.automation_logs TO service_role;
GRANT DELETE ON public.automation_runs TO app_user;
GRANT INSERT ON public.automation_runs TO app_user;
GRANT SELECT ON public.automation_runs TO app_user;
GRANT UPDATE ON public.automation_runs TO app_user;
GRANT DELETE ON public.automation_runs TO service_role;
GRANT INSERT ON public.automation_runs TO service_role;
GRANT MAINTAIN ON public.automation_runs TO service_role;
GRANT REFERENCES ON public.automation_runs TO service_role;
GRANT SELECT ON public.automation_runs TO service_role;
GRANT TRIGGER ON public.automation_runs TO service_role;
GRANT TRUNCATE ON public.automation_runs TO service_role;
GRANT UPDATE ON public.automation_runs TO service_role;
GRANT DELETE ON public.automation_templates TO app_user;
GRANT INSERT ON public.automation_templates TO app_user;
GRANT SELECT ON public.automation_templates TO app_user;
GRANT UPDATE ON public.automation_templates TO app_user;
GRANT DELETE ON public.automation_templates TO service_role;
GRANT INSERT ON public.automation_templates TO service_role;
GRANT MAINTAIN ON public.automation_templates TO service_role;
GRANT REFERENCES ON public.automation_templates TO service_role;
GRANT SELECT ON public.automation_templates TO service_role;
GRANT TRIGGER ON public.automation_templates TO service_role;
GRANT TRUNCATE ON public.automation_templates TO service_role;
GRANT UPDATE ON public.automation_templates TO service_role;
GRANT DELETE ON public.automation_workflows TO app_user;
GRANT INSERT ON public.automation_workflows TO app_user;
GRANT SELECT ON public.automation_workflows TO app_user;
GRANT UPDATE ON public.automation_workflows TO app_user;
GRANT DELETE ON public.automation_workflows TO service_role;
GRANT INSERT ON public.automation_workflows TO service_role;
GRANT MAINTAIN ON public.automation_workflows TO service_role;
GRANT REFERENCES ON public.automation_workflows TO service_role;
GRANT SELECT ON public.automation_workflows TO service_role;
GRANT TRIGGER ON public.automation_workflows TO service_role;
GRANT TRUNCATE ON public.automation_workflows TO service_role;
GRANT UPDATE ON public.automation_workflows TO service_role;
GRANT DELETE ON public.behavior_events TO app_user;
GRANT INSERT ON public.behavior_events TO app_user;
GRANT SELECT ON public.behavior_events TO app_user;
GRANT UPDATE ON public.behavior_events TO app_user;
GRANT DELETE ON public.behavior_events TO service_role;
GRANT INSERT ON public.behavior_events TO service_role;
GRANT MAINTAIN ON public.behavior_events TO service_role;
GRANT REFERENCES ON public.behavior_events TO service_role;
GRANT SELECT ON public.behavior_events TO service_role;
GRANT TRIGGER ON public.behavior_events TO service_role;
GRANT TRUNCATE ON public.behavior_events TO service_role;
GRANT UPDATE ON public.behavior_events TO service_role;
GRANT DELETE ON public.behavior_insights TO app_user;
GRANT INSERT ON public.behavior_insights TO app_user;
GRANT SELECT ON public.behavior_insights TO app_user;
GRANT UPDATE ON public.behavior_insights TO app_user;
GRANT DELETE ON public.behavior_insights TO service_role;
GRANT INSERT ON public.behavior_insights TO service_role;
GRANT MAINTAIN ON public.behavior_insights TO service_role;
GRANT REFERENCES ON public.behavior_insights TO service_role;
GRANT SELECT ON public.behavior_insights TO service_role;
GRANT TRIGGER ON public.behavior_insights TO service_role;
GRANT TRUNCATE ON public.behavior_insights TO service_role;
GRANT UPDATE ON public.behavior_insights TO service_role;
GRANT DELETE ON public.behavior_nonces TO app_user;
GRANT INSERT ON public.behavior_nonces TO app_user;
GRANT SELECT ON public.behavior_nonces TO app_user;
GRANT UPDATE ON public.behavior_nonces TO app_user;
GRANT DELETE ON public.behavior_nonces TO service_role;
GRANT INSERT ON public.behavior_nonces TO service_role;
GRANT MAINTAIN ON public.behavior_nonces TO service_role;
GRANT REFERENCES ON public.behavior_nonces TO service_role;
GRANT SELECT ON public.behavior_nonces TO service_role;
GRANT TRIGGER ON public.behavior_nonces TO service_role;
GRANT TRUNCATE ON public.behavior_nonces TO service_role;
GRANT UPDATE ON public.behavior_nonces TO service_role;
GRANT DELETE ON public.behavior_sessions TO app_user;
GRANT INSERT ON public.behavior_sessions TO app_user;
GRANT SELECT ON public.behavior_sessions TO app_user;
GRANT UPDATE ON public.behavior_sessions TO app_user;
GRANT DELETE ON public.behavior_sessions TO service_role;
GRANT INSERT ON public.behavior_sessions TO service_role;
GRANT MAINTAIN ON public.behavior_sessions TO service_role;
GRANT REFERENCES ON public.behavior_sessions TO service_role;
GRANT SELECT ON public.behavior_sessions TO service_role;
GRANT TRIGGER ON public.behavior_sessions TO service_role;
GRANT TRUNCATE ON public.behavior_sessions TO service_role;
GRANT UPDATE ON public.behavior_sessions TO service_role;
GRANT DELETE ON public.behavior_site_tokens TO app_user;
GRANT INSERT ON public.behavior_site_tokens TO app_user;
GRANT SELECT ON public.behavior_site_tokens TO app_user;
GRANT UPDATE ON public.behavior_site_tokens TO app_user;
GRANT DELETE ON public.behavior_site_tokens TO service_role;
GRANT INSERT ON public.behavior_site_tokens TO service_role;
GRANT MAINTAIN ON public.behavior_site_tokens TO service_role;
GRANT REFERENCES ON public.behavior_site_tokens TO service_role;
GRANT SELECT ON public.behavior_site_tokens TO service_role;
GRANT TRIGGER ON public.behavior_site_tokens TO service_role;
GRANT TRUNCATE ON public.behavior_site_tokens TO service_role;
GRANT UPDATE ON public.behavior_site_tokens TO service_role;
GRANT DELETE ON public.billing_events TO app_user;
GRANT INSERT ON public.billing_events TO app_user;
GRANT SELECT ON public.billing_events TO app_user;
GRANT UPDATE ON public.billing_events TO app_user;
GRANT DELETE ON public.billing_events TO service_role;
GRANT INSERT ON public.billing_events TO service_role;
GRANT MAINTAIN ON public.billing_events TO service_role;
GRANT REFERENCES ON public.billing_events TO service_role;
GRANT SELECT ON public.billing_events TO service_role;
GRANT TRIGGER ON public.billing_events TO service_role;
GRANT TRUNCATE ON public.billing_events TO service_role;
GRANT UPDATE ON public.billing_events TO service_role;
GRANT DELETE ON public.bs_monitor_ownership TO app_user;
GRANT INSERT ON public.bs_monitor_ownership TO app_user;
GRANT SELECT ON public.bs_monitor_ownership TO app_user;
GRANT UPDATE ON public.bs_monitor_ownership TO app_user;
GRANT DELETE ON public.bs_monitor_ownership TO service_role;
GRANT INSERT ON public.bs_monitor_ownership TO service_role;
GRANT MAINTAIN ON public.bs_monitor_ownership TO service_role;
GRANT REFERENCES ON public.bs_monitor_ownership TO service_role;
GRANT SELECT ON public.bs_monitor_ownership TO service_role;
GRANT TRIGGER ON public.bs_monitor_ownership TO service_role;
GRANT TRUNCATE ON public.bs_monitor_ownership TO service_role;
GRANT UPDATE ON public.bs_monitor_ownership TO service_role;
GRANT DELETE ON public.calendar_events TO app_user;
GRANT INSERT ON public.calendar_events TO app_user;
GRANT SELECT ON public.calendar_events TO app_user;
GRANT UPDATE ON public.calendar_events TO app_user;
GRANT DELETE ON public.calendar_events TO service_role;
GRANT INSERT ON public.calendar_events TO service_role;
GRANT MAINTAIN ON public.calendar_events TO service_role;
GRANT REFERENCES ON public.calendar_events TO service_role;
GRANT SELECT ON public.calendar_events TO service_role;
GRANT TRIGGER ON public.calendar_events TO service_role;
GRANT TRUNCATE ON public.calendar_events TO service_role;
GRANT UPDATE ON public.calendar_events TO service_role;
GRANT DELETE ON public.checkout_post_tokens TO app_user;
GRANT INSERT ON public.checkout_post_tokens TO app_user;
GRANT SELECT ON public.checkout_post_tokens TO app_user;
GRANT UPDATE ON public.checkout_post_tokens TO app_user;
GRANT DELETE ON public.checkout_post_tokens TO service_role;
GRANT INSERT ON public.checkout_post_tokens TO service_role;
GRANT MAINTAIN ON public.checkout_post_tokens TO service_role;
GRANT REFERENCES ON public.checkout_post_tokens TO service_role;
GRANT SELECT ON public.checkout_post_tokens TO service_role;
GRANT TRIGGER ON public.checkout_post_tokens TO service_role;
GRANT TRUNCATE ON public.checkout_post_tokens TO service_role;
GRANT UPDATE ON public.checkout_post_tokens TO service_role;
GRANT DELETE ON public.checkout_subscription_claims TO app_user;
GRANT INSERT ON public.checkout_subscription_claims TO app_user;
GRANT SELECT ON public.checkout_subscription_claims TO app_user;
GRANT UPDATE ON public.checkout_subscription_claims TO app_user;
GRANT DELETE ON public.checkout_subscription_claims TO service_role;
GRANT INSERT ON public.checkout_subscription_claims TO service_role;
GRANT MAINTAIN ON public.checkout_subscription_claims TO service_role;
GRANT REFERENCES ON public.checkout_subscription_claims TO service_role;
GRANT SELECT ON public.checkout_subscription_claims TO service_role;
GRANT TRIGGER ON public.checkout_subscription_claims TO service_role;
GRANT TRUNCATE ON public.checkout_subscription_claims TO service_role;
GRANT UPDATE ON public.checkout_subscription_claims TO service_role;
GRANT DELETE ON public.competitor_analysis TO app_user;
GRANT INSERT ON public.competitor_analysis TO app_user;
GRANT SELECT ON public.competitor_analysis TO app_user;
GRANT UPDATE ON public.competitor_analysis TO app_user;
GRANT DELETE ON public.competitor_analysis TO service_role;
GRANT INSERT ON public.competitor_analysis TO service_role;
GRANT MAINTAIN ON public.competitor_analysis TO service_role;
GRANT REFERENCES ON public.competitor_analysis TO service_role;
GRANT SELECT ON public.competitor_analysis TO service_role;
GRANT TRIGGER ON public.competitor_analysis TO service_role;
GRANT TRUNCATE ON public.competitor_analysis TO service_role;
GRANT UPDATE ON public.competitor_analysis TO service_role;
GRANT DELETE ON public.competitor_map_results TO app_user;
GRANT INSERT ON public.competitor_map_results TO app_user;
GRANT SELECT ON public.competitor_map_results TO app_user;
GRANT UPDATE ON public.competitor_map_results TO app_user;
GRANT DELETE ON public.competitor_map_results TO service_role;
GRANT INSERT ON public.competitor_map_results TO service_role;
GRANT MAINTAIN ON public.competitor_map_results TO service_role;
GRANT REFERENCES ON public.competitor_map_results TO service_role;
GRANT SELECT ON public.competitor_map_results TO service_role;
GRANT TRIGGER ON public.competitor_map_results TO service_role;
GRANT TRUNCATE ON public.competitor_map_results TO service_role;
GRANT UPDATE ON public.competitor_map_results TO service_role;
GRANT DELETE ON public.competitor_movements TO app_user;
GRANT INSERT ON public.competitor_movements TO app_user;
GRANT SELECT ON public.competitor_movements TO app_user;
GRANT UPDATE ON public.competitor_movements TO app_user;
GRANT DELETE ON public.competitor_movements TO service_role;
GRANT INSERT ON public.competitor_movements TO service_role;
GRANT MAINTAIN ON public.competitor_movements TO service_role;
GRANT REFERENCES ON public.competitor_movements TO service_role;
GRANT SELECT ON public.competitor_movements TO service_role;
GRANT TRIGGER ON public.competitor_movements TO service_role;
GRANT TRUNCATE ON public.competitor_movements TO service_role;
GRANT UPDATE ON public.competitor_movements TO service_role;
GRANT DELETE ON public.competitor_rankings TO app_user;
GRANT INSERT ON public.competitor_rankings TO app_user;
GRANT SELECT ON public.competitor_rankings TO app_user;
GRANT UPDATE ON public.competitor_rankings TO app_user;
GRANT DELETE ON public.competitor_rankings TO service_role;
GRANT INSERT ON public.competitor_rankings TO service_role;
GRANT MAINTAIN ON public.competitor_rankings TO service_role;
GRANT REFERENCES ON public.competitor_rankings TO service_role;
GRANT SELECT ON public.competitor_rankings TO service_role;
GRANT TRIGGER ON public.competitor_rankings TO service_role;
GRANT TRUNCATE ON public.competitor_rankings TO service_role;
GRANT UPDATE ON public.competitor_rankings TO service_role;
GRANT DELETE ON public.competitors TO app_user;
GRANT INSERT ON public.competitors TO app_user;
GRANT SELECT ON public.competitors TO app_user;
GRANT UPDATE ON public.competitors TO app_user;
GRANT DELETE ON public.competitors TO service_role;
GRANT INSERT ON public.competitors TO service_role;
GRANT MAINTAIN ON public.competitors TO service_role;
GRANT REFERENCES ON public.competitors TO service_role;
GRANT SELECT ON public.competitors TO service_role;
GRANT TRIGGER ON public.competitors TO service_role;
GRANT TRUNCATE ON public.competitors TO service_role;
GRANT UPDATE ON public.competitors TO service_role;
GRANT DELETE ON public.connectors TO app_user;
GRANT INSERT ON public.connectors TO app_user;
GRANT SELECT ON public.connectors TO app_user;
GRANT UPDATE ON public.connectors TO app_user;
GRANT DELETE ON public.connectors TO service_role;
GRANT INSERT ON public.connectors TO service_role;
GRANT MAINTAIN ON public.connectors TO service_role;
GRANT REFERENCES ON public.connectors TO service_role;
GRANT SELECT ON public.connectors TO service_role;
GRANT TRIGGER ON public.connectors TO service_role;
GRANT TRUNCATE ON public.connectors TO service_role;
GRANT UPDATE ON public.connectors TO service_role;
GRANT DELETE ON public.conversion_event_outbox TO app_user;
GRANT INSERT ON public.conversion_event_outbox TO app_user;
GRANT SELECT ON public.conversion_event_outbox TO app_user;
GRANT UPDATE ON public.conversion_event_outbox TO app_user;
GRANT DELETE ON public.conversion_event_outbox TO service_role;
GRANT INSERT ON public.conversion_event_outbox TO service_role;
GRANT MAINTAIN ON public.conversion_event_outbox TO service_role;
GRANT REFERENCES ON public.conversion_event_outbox TO service_role;
GRANT SELECT ON public.conversion_event_outbox TO service_role;
GRANT TRIGGER ON public.conversion_event_outbox TO service_role;
GRANT TRUNCATE ON public.conversion_event_outbox TO service_role;
GRANT UPDATE ON public.conversion_event_outbox TO service_role;
GRANT DELETE ON public.conversion_opportunity_settings TO app_user;
GRANT INSERT ON public.conversion_opportunity_settings TO app_user;
GRANT SELECT ON public.conversion_opportunity_settings TO app_user;
GRANT UPDATE ON public.conversion_opportunity_settings TO app_user;
GRANT DELETE ON public.conversion_opportunity_settings TO service_role;
GRANT INSERT ON public.conversion_opportunity_settings TO service_role;
GRANT MAINTAIN ON public.conversion_opportunity_settings TO service_role;
GRANT REFERENCES ON public.conversion_opportunity_settings TO service_role;
GRANT SELECT ON public.conversion_opportunity_settings TO service_role;
GRANT TRIGGER ON public.conversion_opportunity_settings TO service_role;
GRANT TRUNCATE ON public.conversion_opportunity_settings TO service_role;
GRANT UPDATE ON public.conversion_opportunity_settings TO service_role;
GRANT DELETE ON public.crm_contacts TO app_user;
GRANT INSERT ON public.crm_contacts TO app_user;
GRANT SELECT ON public.crm_contacts TO app_user;
GRANT UPDATE ON public.crm_contacts TO app_user;
GRANT DELETE ON public.crm_contacts TO service_role;
GRANT INSERT ON public.crm_contacts TO service_role;
GRANT MAINTAIN ON public.crm_contacts TO service_role;
GRANT REFERENCES ON public.crm_contacts TO service_role;
GRANT SELECT ON public.crm_contacts TO service_role;
GRANT TRIGGER ON public.crm_contacts TO service_role;
GRANT TRUNCATE ON public.crm_contacts TO service_role;
GRANT UPDATE ON public.crm_contacts TO service_role;
GRANT DELETE ON public.crm_field_mappings TO app_user;
GRANT INSERT ON public.crm_field_mappings TO app_user;
GRANT SELECT ON public.crm_field_mappings TO app_user;
GRANT UPDATE ON public.crm_field_mappings TO app_user;
GRANT DELETE ON public.crm_field_mappings TO service_role;
GRANT INSERT ON public.crm_field_mappings TO service_role;
GRANT MAINTAIN ON public.crm_field_mappings TO service_role;
GRANT REFERENCES ON public.crm_field_mappings TO service_role;
GRANT SELECT ON public.crm_field_mappings TO service_role;
GRANT TRIGGER ON public.crm_field_mappings TO service_role;
GRANT TRUNCATE ON public.crm_field_mappings TO service_role;
GRANT UPDATE ON public.crm_field_mappings TO service_role;
GRANT DELETE ON public.crm_integrations TO app_user;
GRANT INSERT ON public.crm_integrations TO app_user;
GRANT SELECT ON public.crm_integrations TO app_user;
GRANT UPDATE ON public.crm_integrations TO app_user;
GRANT DELETE ON public.crm_integrations TO service_role;
GRANT INSERT ON public.crm_integrations TO service_role;
GRANT MAINTAIN ON public.crm_integrations TO service_role;
GRANT REFERENCES ON public.crm_integrations TO service_role;
GRANT SELECT ON public.crm_integrations TO service_role;
GRANT TRIGGER ON public.crm_integrations TO service_role;
GRANT TRUNCATE ON public.crm_integrations TO service_role;
GRANT UPDATE ON public.crm_integrations TO service_role;
GRANT DELETE ON public.crm_oauth_states TO app_user;
GRANT INSERT ON public.crm_oauth_states TO app_user;
GRANT SELECT ON public.crm_oauth_states TO app_user;
GRANT UPDATE ON public.crm_oauth_states TO app_user;
GRANT DELETE ON public.crm_oauth_states TO service_role;
GRANT INSERT ON public.crm_oauth_states TO service_role;
GRANT MAINTAIN ON public.crm_oauth_states TO service_role;
GRANT REFERENCES ON public.crm_oauth_states TO service_role;
GRANT SELECT ON public.crm_oauth_states TO service_role;
GRANT TRIGGER ON public.crm_oauth_states TO service_role;
GRANT TRUNCATE ON public.crm_oauth_states TO service_role;
GRANT UPDATE ON public.crm_oauth_states TO service_role;
GRANT DELETE ON public.crm_sync_logs TO app_user;
GRANT INSERT ON public.crm_sync_logs TO app_user;
GRANT SELECT ON public.crm_sync_logs TO app_user;
GRANT UPDATE ON public.crm_sync_logs TO app_user;
GRANT DELETE ON public.crm_sync_logs TO service_role;
GRANT INSERT ON public.crm_sync_logs TO service_role;
GRANT MAINTAIN ON public.crm_sync_logs TO service_role;
GRANT REFERENCES ON public.crm_sync_logs TO service_role;
GRANT SELECT ON public.crm_sync_logs TO service_role;
GRANT TRIGGER ON public.crm_sync_logs TO service_role;
GRANT TRUNCATE ON public.crm_sync_logs TO service_role;
GRANT UPDATE ON public.crm_sync_logs TO service_role;
GRANT DELETE ON public.crm_webhook_events TO app_user;
GRANT INSERT ON public.crm_webhook_events TO app_user;
GRANT SELECT ON public.crm_webhook_events TO app_user;
GRANT UPDATE ON public.crm_webhook_events TO app_user;
GRANT DELETE ON public.crm_webhook_events TO service_role;
GRANT INSERT ON public.crm_webhook_events TO service_role;
GRANT MAINTAIN ON public.crm_webhook_events TO service_role;
GRANT REFERENCES ON public.crm_webhook_events TO service_role;
GRANT SELECT ON public.crm_webhook_events TO service_role;
GRANT TRIGGER ON public.crm_webhook_events TO service_role;
GRANT TRUNCATE ON public.crm_webhook_events TO service_role;
GRANT UPDATE ON public.crm_webhook_events TO service_role;
GRANT DELETE ON public.cro_experiments TO app_user;
GRANT INSERT ON public.cro_experiments TO app_user;
GRANT SELECT ON public.cro_experiments TO app_user;
GRANT UPDATE ON public.cro_experiments TO app_user;
GRANT DELETE ON public.cro_experiments TO service_role;
GRANT INSERT ON public.cro_experiments TO service_role;
GRANT MAINTAIN ON public.cro_experiments TO service_role;
GRANT REFERENCES ON public.cro_experiments TO service_role;
GRANT SELECT ON public.cro_experiments TO service_role;
GRANT TRIGGER ON public.cro_experiments TO service_role;
GRANT TRUNCATE ON public.cro_experiments TO service_role;
GRANT UPDATE ON public.cro_experiments TO service_role;
GRANT DELETE ON public.cro_recommendations TO app_user;
GRANT INSERT ON public.cro_recommendations TO app_user;
GRANT SELECT ON public.cro_recommendations TO app_user;
GRANT UPDATE ON public.cro_recommendations TO app_user;
GRANT DELETE ON public.cro_recommendations TO service_role;
GRANT INSERT ON public.cro_recommendations TO service_role;
GRANT MAINTAIN ON public.cro_recommendations TO service_role;
GRANT REFERENCES ON public.cro_recommendations TO service_role;
GRANT SELECT ON public.cro_recommendations TO service_role;
GRANT TRIGGER ON public.cro_recommendations TO service_role;
GRANT TRUNCATE ON public.cro_recommendations TO service_role;
GRANT UPDATE ON public.cro_recommendations TO service_role;
GRANT DELETE ON public.custom_dashboards TO app_user;
GRANT INSERT ON public.custom_dashboards TO app_user;
GRANT SELECT ON public.custom_dashboards TO app_user;
GRANT UPDATE ON public.custom_dashboards TO app_user;
GRANT DELETE ON public.custom_dashboards TO service_role;
GRANT INSERT ON public.custom_dashboards TO service_role;
GRANT MAINTAIN ON public.custom_dashboards TO service_role;
GRANT REFERENCES ON public.custom_dashboards TO service_role;
GRANT SELECT ON public.custom_dashboards TO service_role;
GRANT TRIGGER ON public.custom_dashboards TO service_role;
GRANT TRUNCATE ON public.custom_dashboards TO service_role;
GRANT UPDATE ON public.custom_dashboards TO service_role;
GRANT DELETE ON public.custom_domains TO app_user;
GRANT INSERT ON public.custom_domains TO app_user;
GRANT SELECT ON public.custom_domains TO app_user;
GRANT UPDATE ON public.custom_domains TO app_user;
GRANT DELETE ON public.custom_domains TO service_role;
GRANT INSERT ON public.custom_domains TO service_role;
GRANT MAINTAIN ON public.custom_domains TO service_role;
GRANT REFERENCES ON public.custom_domains TO service_role;
GRANT SELECT ON public.custom_domains TO service_role;
GRANT TRIGGER ON public.custom_domains TO service_role;
GRANT TRUNCATE ON public.custom_domains TO service_role;
GRANT UPDATE ON public.custom_domains TO service_role;
GRANT DELETE ON public.dataforseo_quota TO app_user;
GRANT INSERT ON public.dataforseo_quota TO app_user;
GRANT SELECT ON public.dataforseo_quota TO app_user;
GRANT UPDATE ON public.dataforseo_quota TO app_user;
GRANT DELETE ON public.dataforseo_quota TO service_role;
GRANT INSERT ON public.dataforseo_quota TO service_role;
GRANT MAINTAIN ON public.dataforseo_quota TO service_role;
GRANT REFERENCES ON public.dataforseo_quota TO service_role;
GRANT SELECT ON public.dataforseo_quota TO service_role;
GRANT TRIGGER ON public.dataforseo_quota TO service_role;
GRANT TRUNCATE ON public.dataforseo_quota TO service_role;
GRANT UPDATE ON public.dataforseo_quota TO service_role;
GRANT DELETE ON public.funnel_events TO app_user;
GRANT INSERT ON public.funnel_events TO app_user;
GRANT SELECT ON public.funnel_events TO app_user;
GRANT UPDATE ON public.funnel_events TO app_user;
GRANT DELETE ON public.funnel_events TO service_role;
GRANT INSERT ON public.funnel_events TO service_role;
GRANT MAINTAIN ON public.funnel_events TO service_role;
GRANT REFERENCES ON public.funnel_events TO service_role;
GRANT SELECT ON public.funnel_events TO service_role;
GRANT TRIGGER ON public.funnel_events TO service_role;
GRANT TRUNCATE ON public.funnel_events TO service_role;
GRANT UPDATE ON public.funnel_events TO service_role;
GRANT DELETE ON public.funnel_steps TO app_user;
GRANT INSERT ON public.funnel_steps TO app_user;
GRANT SELECT ON public.funnel_steps TO app_user;
GRANT UPDATE ON public.funnel_steps TO app_user;
GRANT DELETE ON public.funnel_steps TO service_role;
GRANT INSERT ON public.funnel_steps TO service_role;
GRANT MAINTAIN ON public.funnel_steps TO service_role;
GRANT REFERENCES ON public.funnel_steps TO service_role;
GRANT SELECT ON public.funnel_steps TO service_role;
GRANT TRIGGER ON public.funnel_steps TO service_role;
GRANT TRUNCATE ON public.funnel_steps TO service_role;
GRANT UPDATE ON public.funnel_steps TO service_role;
GRANT DELETE ON public.funnels TO app_user;
GRANT INSERT ON public.funnels TO app_user;
GRANT SELECT ON public.funnels TO app_user;
GRANT UPDATE ON public.funnels TO app_user;
GRANT DELETE ON public.funnels TO service_role;
GRANT INSERT ON public.funnels TO service_role;
GRANT MAINTAIN ON public.funnels TO service_role;
GRANT REFERENCES ON public.funnels TO service_role;
GRANT SELECT ON public.funnels TO service_role;
GRANT TRIGGER ON public.funnels TO service_role;
GRANT TRUNCATE ON public.funnels TO service_role;
GRANT UPDATE ON public.funnels TO service_role;
GRANT DELETE ON public.ga4_properties TO app_user;
GRANT INSERT ON public.ga4_properties TO app_user;
GRANT SELECT ON public.ga4_properties TO app_user;
GRANT UPDATE ON public.ga4_properties TO app_user;
GRANT DELETE ON public.ga4_properties TO service_role;
GRANT INSERT ON public.ga4_properties TO service_role;
GRANT MAINTAIN ON public.ga4_properties TO service_role;
GRANT REFERENCES ON public.ga4_properties TO service_role;
GRANT SELECT ON public.ga4_properties TO service_role;
GRANT TRIGGER ON public.ga4_properties TO service_role;
GRANT TRUNCATE ON public.ga4_properties TO service_role;
GRANT UPDATE ON public.ga4_properties TO service_role;
GRANT DELETE ON public.gbp_locations TO app_user;
GRANT INSERT ON public.gbp_locations TO app_user;
GRANT SELECT ON public.gbp_locations TO app_user;
GRANT UPDATE ON public.gbp_locations TO app_user;
GRANT DELETE ON public.gbp_locations TO service_role;
GRANT INSERT ON public.gbp_locations TO service_role;
GRANT MAINTAIN ON public.gbp_locations TO service_role;
GRANT REFERENCES ON public.gbp_locations TO service_role;
GRANT SELECT ON public.gbp_locations TO service_role;
GRANT TRIGGER ON public.gbp_locations TO service_role;
GRANT TRUNCATE ON public.gbp_locations TO service_role;
GRANT UPDATE ON public.gbp_locations TO service_role;
GRANT DELETE ON public.gbp_media_assets TO app_user;
GRANT INSERT ON public.gbp_media_assets TO app_user;
GRANT SELECT ON public.gbp_media_assets TO app_user;
GRANT UPDATE ON public.gbp_media_assets TO app_user;
GRANT DELETE ON public.gbp_media_assets TO service_role;
GRANT INSERT ON public.gbp_media_assets TO service_role;
GRANT MAINTAIN ON public.gbp_media_assets TO service_role;
GRANT REFERENCES ON public.gbp_media_assets TO service_role;
GRANT SELECT ON public.gbp_media_assets TO service_role;
GRANT TRIGGER ON public.gbp_media_assets TO service_role;
GRANT TRUNCATE ON public.gbp_media_assets TO service_role;
GRANT UPDATE ON public.gbp_media_assets TO service_role;
GRANT DELETE ON public.gbp_performance_settings TO app_user;
GRANT INSERT ON public.gbp_performance_settings TO app_user;
GRANT SELECT ON public.gbp_performance_settings TO app_user;
GRANT UPDATE ON public.gbp_performance_settings TO app_user;
GRANT DELETE ON public.gbp_performance_settings TO service_role;
GRANT INSERT ON public.gbp_performance_settings TO service_role;
GRANT MAINTAIN ON public.gbp_performance_settings TO service_role;
GRANT REFERENCES ON public.gbp_performance_settings TO service_role;
GRANT SELECT ON public.gbp_performance_settings TO service_role;
GRANT TRIGGER ON public.gbp_performance_settings TO service_role;
GRANT TRUNCATE ON public.gbp_performance_settings TO service_role;
GRANT UPDATE ON public.gbp_performance_settings TO service_role;
GRANT DELETE ON public.gbp_post_queue TO app_user;
GRANT INSERT ON public.gbp_post_queue TO app_user;
GRANT SELECT ON public.gbp_post_queue TO app_user;
GRANT UPDATE ON public.gbp_post_queue TO app_user;
GRANT DELETE ON public.gbp_post_queue TO service_role;
GRANT INSERT ON public.gbp_post_queue TO service_role;
GRANT MAINTAIN ON public.gbp_post_queue TO service_role;
GRANT REFERENCES ON public.gbp_post_queue TO service_role;
GRANT SELECT ON public.gbp_post_queue TO service_role;
GRANT TRIGGER ON public.gbp_post_queue TO service_role;
GRANT TRUNCATE ON public.gbp_post_queue TO service_role;
GRANT UPDATE ON public.gbp_post_queue TO service_role;
GRANT DELETE ON public.gbp_posts TO app_user;
GRANT INSERT ON public.gbp_posts TO app_user;
GRANT SELECT ON public.gbp_posts TO app_user;
GRANT UPDATE ON public.gbp_posts TO app_user;
GRANT DELETE ON public.gbp_posts TO service_role;
GRANT INSERT ON public.gbp_posts TO service_role;
GRANT MAINTAIN ON public.gbp_posts TO service_role;
GRANT REFERENCES ON public.gbp_posts TO service_role;
GRANT SELECT ON public.gbp_posts TO service_role;
GRANT TRIGGER ON public.gbp_posts TO service_role;
GRANT TRUNCATE ON public.gbp_posts TO service_role;
GRANT UPDATE ON public.gbp_posts TO service_role;
GRANT DELETE ON public.github_connections TO app_user;
GRANT INSERT ON public.github_connections TO app_user;
GRANT SELECT ON public.github_connections TO app_user;
GRANT UPDATE ON public.github_connections TO app_user;
GRANT DELETE ON public.github_connections TO service_role;
GRANT INSERT ON public.github_connections TO service_role;
GRANT MAINTAIN ON public.github_connections TO service_role;
GRANT REFERENCES ON public.github_connections TO service_role;
GRANT SELECT ON public.github_connections TO service_role;
GRANT TRIGGER ON public.github_connections TO service_role;
GRANT TRUNCATE ON public.github_connections TO service_role;
GRANT UPDATE ON public.github_connections TO service_role;
GRANT DELETE ON public.google_accounts TO app_user;
GRANT INSERT ON public.google_accounts TO app_user;
GRANT SELECT ON public.google_accounts TO app_user;
GRANT UPDATE ON public.google_accounts TO app_user;
GRANT DELETE ON public.google_accounts TO service_role;
GRANT INSERT ON public.google_accounts TO service_role;
GRANT MAINTAIN ON public.google_accounts TO service_role;
GRANT REFERENCES ON public.google_accounts TO service_role;
GRANT SELECT ON public.google_accounts TO service_role;
GRANT TRIGGER ON public.google_accounts TO service_role;
GRANT TRUNCATE ON public.google_accounts TO service_role;
GRANT UPDATE ON public.google_accounts TO service_role;
GRANT DELETE ON public.google_locations TO app_user;
GRANT INSERT ON public.google_locations TO app_user;
GRANT SELECT ON public.google_locations TO app_user;
GRANT UPDATE ON public.google_locations TO app_user;
GRANT DELETE ON public.google_locations TO service_role;
GRANT INSERT ON public.google_locations TO service_role;
GRANT MAINTAIN ON public.google_locations TO service_role;
GRANT REFERENCES ON public.google_locations TO service_role;
GRANT SELECT ON public.google_locations TO service_role;
GRANT TRIGGER ON public.google_locations TO service_role;
GRANT TRUNCATE ON public.google_locations TO service_role;
GRANT UPDATE ON public.google_locations TO service_role;
GRANT DELETE ON public.google_oauth_states TO app_user;
GRANT INSERT ON public.google_oauth_states TO app_user;
GRANT SELECT ON public.google_oauth_states TO app_user;
GRANT UPDATE ON public.google_oauth_states TO app_user;
GRANT DELETE ON public.google_oauth_states TO service_role;
GRANT INSERT ON public.google_oauth_states TO service_role;
GRANT MAINTAIN ON public.google_oauth_states TO service_role;
GRANT REFERENCES ON public.google_oauth_states TO service_role;
GRANT SELECT ON public.google_oauth_states TO service_role;
GRANT TRIGGER ON public.google_oauth_states TO service_role;
GRANT TRUNCATE ON public.google_oauth_states TO service_role;
GRANT UPDATE ON public.google_oauth_states TO service_role;
GRANT DELETE ON public.google_product_connections TO app_user;
GRANT INSERT ON public.google_product_connections TO app_user;
GRANT SELECT ON public.google_product_connections TO app_user;
GRANT UPDATE ON public.google_product_connections TO app_user;
GRANT DELETE ON public.google_product_connections TO service_role;
GRANT INSERT ON public.google_product_connections TO service_role;
GRANT MAINTAIN ON public.google_product_connections TO service_role;
GRANT REFERENCES ON public.google_product_connections TO service_role;
GRANT SELECT ON public.google_product_connections TO service_role;
GRANT TRIGGER ON public.google_product_connections TO service_role;
GRANT TRUNCATE ON public.google_product_connections TO service_role;
GRANT UPDATE ON public.google_product_connections TO service_role;
GRANT DELETE ON public.google_reviews TO app_user;
GRANT INSERT ON public.google_reviews TO app_user;
GRANT SELECT ON public.google_reviews TO app_user;
GRANT UPDATE ON public.google_reviews TO app_user;
GRANT DELETE ON public.google_reviews TO service_role;
GRANT INSERT ON public.google_reviews TO service_role;
GRANT MAINTAIN ON public.google_reviews TO service_role;
GRANT REFERENCES ON public.google_reviews TO service_role;
GRANT SELECT ON public.google_reviews TO service_role;
GRANT TRIGGER ON public.google_reviews TO service_role;
GRANT TRUNCATE ON public.google_reviews TO service_role;
GRANT UPDATE ON public.google_reviews TO service_role;
GRANT DELETE ON public.google_tokens TO app_user;
GRANT INSERT ON public.google_tokens TO app_user;
GRANT SELECT ON public.google_tokens TO app_user;
GRANT UPDATE ON public.google_tokens TO app_user;
GRANT DELETE ON public.google_tokens TO service_role;
GRANT INSERT ON public.google_tokens TO service_role;
GRANT MAINTAIN ON public.google_tokens TO service_role;
GRANT REFERENCES ON public.google_tokens TO service_role;
GRANT SELECT ON public.google_tokens TO service_role;
GRANT TRIGGER ON public.google_tokens TO service_role;
GRANT TRUNCATE ON public.google_tokens TO service_role;
GRANT UPDATE ON public.google_tokens TO service_role;
GRANT DELETE ON public.growth_objectives TO app_user;
GRANT INSERT ON public.growth_objectives TO app_user;
GRANT SELECT ON public.growth_objectives TO app_user;
GRANT UPDATE ON public.growth_objectives TO app_user;
GRANT DELETE ON public.growth_objectives TO service_role;
GRANT INSERT ON public.growth_objectives TO service_role;
GRANT MAINTAIN ON public.growth_objectives TO service_role;
GRANT REFERENCES ON public.growth_objectives TO service_role;
GRANT SELECT ON public.growth_objectives TO service_role;
GRANT TRIGGER ON public.growth_objectives TO service_role;
GRANT TRUNCATE ON public.growth_objectives TO service_role;
GRANT UPDATE ON public.growth_objectives TO service_role;
GRANT DELETE ON public.gsc_keyword_data TO app_user;
GRANT INSERT ON public.gsc_keyword_data TO app_user;
GRANT SELECT ON public.gsc_keyword_data TO app_user;
GRANT UPDATE ON public.gsc_keyword_data TO app_user;
GRANT DELETE ON public.gsc_keyword_data TO service_role;
GRANT INSERT ON public.gsc_keyword_data TO service_role;
GRANT MAINTAIN ON public.gsc_keyword_data TO service_role;
GRANT REFERENCES ON public.gsc_keyword_data TO service_role;
GRANT SELECT ON public.gsc_keyword_data TO service_role;
GRANT TRIGGER ON public.gsc_keyword_data TO service_role;
GRANT TRUNCATE ON public.gsc_keyword_data TO service_role;
GRANT UPDATE ON public.gsc_keyword_data TO service_role;
GRANT DELETE ON public.gsc_page_data TO app_user;
GRANT INSERT ON public.gsc_page_data TO app_user;
GRANT SELECT ON public.gsc_page_data TO app_user;
GRANT UPDATE ON public.gsc_page_data TO app_user;
GRANT DELETE ON public.gsc_page_data TO service_role;
GRANT INSERT ON public.gsc_page_data TO service_role;
GRANT MAINTAIN ON public.gsc_page_data TO service_role;
GRANT REFERENCES ON public.gsc_page_data TO service_role;
GRANT SELECT ON public.gsc_page_data TO service_role;
GRANT TRIGGER ON public.gsc_page_data TO service_role;
GRANT TRUNCATE ON public.gsc_page_data TO service_role;
GRANT UPDATE ON public.gsc_page_data TO service_role;
GRANT DELETE ON public.gsc_sites TO app_user;
GRANT INSERT ON public.gsc_sites TO app_user;
GRANT SELECT ON public.gsc_sites TO app_user;
GRANT UPDATE ON public.gsc_sites TO app_user;
GRANT DELETE ON public.gsc_sites TO service_role;
GRANT INSERT ON public.gsc_sites TO service_role;
GRANT MAINTAIN ON public.gsc_sites TO service_role;
GRANT REFERENCES ON public.gsc_sites TO service_role;
GRANT SELECT ON public.gsc_sites TO service_role;
GRANT TRIGGER ON public.gsc_sites TO service_role;
GRANT TRUNCATE ON public.gsc_sites TO service_role;
GRANT UPDATE ON public.gsc_sites TO service_role;
GRANT DELETE ON public.incoming_webhooks TO app_user;
GRANT INSERT ON public.incoming_webhooks TO app_user;
GRANT SELECT ON public.incoming_webhooks TO app_user;
GRANT UPDATE ON public.incoming_webhooks TO app_user;
GRANT DELETE ON public.incoming_webhooks TO service_role;
GRANT INSERT ON public.incoming_webhooks TO service_role;
GRANT MAINTAIN ON public.incoming_webhooks TO service_role;
GRANT REFERENCES ON public.incoming_webhooks TO service_role;
GRANT SELECT ON public.incoming_webhooks TO service_role;
GRANT TRIGGER ON public.incoming_webhooks TO service_role;
GRANT TRUNCATE ON public.incoming_webhooks TO service_role;
GRANT UPDATE ON public.incoming_webhooks TO service_role;
GRANT DELETE ON public.industry_signals TO app_user;
GRANT INSERT ON public.industry_signals TO app_user;
GRANT SELECT ON public.industry_signals TO app_user;
GRANT UPDATE ON public.industry_signals TO app_user;
GRANT DELETE ON public.industry_signals TO service_role;
GRANT INSERT ON public.industry_signals TO service_role;
GRANT MAINTAIN ON public.industry_signals TO service_role;
GRANT REFERENCES ON public.industry_signals TO service_role;
GRANT SELECT ON public.industry_signals TO service_role;
GRANT TRIGGER ON public.industry_signals TO service_role;
GRANT TRUNCATE ON public.industry_signals TO service_role;
GRANT UPDATE ON public.industry_signals TO service_role;
GRANT DELETE ON public.keyword_clusters TO app_user;
GRANT INSERT ON public.keyword_clusters TO app_user;
GRANT SELECT ON public.keyword_clusters TO app_user;
GRANT UPDATE ON public.keyword_clusters TO app_user;
GRANT DELETE ON public.keyword_clusters TO service_role;
GRANT INSERT ON public.keyword_clusters TO service_role;
GRANT MAINTAIN ON public.keyword_clusters TO service_role;
GRANT REFERENCES ON public.keyword_clusters TO service_role;
GRANT SELECT ON public.keyword_clusters TO service_role;
GRANT TRIGGER ON public.keyword_clusters TO service_role;
GRANT TRUNCATE ON public.keyword_clusters TO service_role;
GRANT UPDATE ON public.keyword_clusters TO service_role;
GRANT DELETE ON public.keyword_history TO app_user;
GRANT INSERT ON public.keyword_history TO app_user;
GRANT SELECT ON public.keyword_history TO app_user;
GRANT UPDATE ON public.keyword_history TO app_user;
GRANT DELETE ON public.keyword_history TO service_role;
GRANT INSERT ON public.keyword_history TO service_role;
GRANT MAINTAIN ON public.keyword_history TO service_role;
GRANT REFERENCES ON public.keyword_history TO service_role;
GRANT SELECT ON public.keyword_history TO service_role;
GRANT TRIGGER ON public.keyword_history TO service_role;
GRANT TRUNCATE ON public.keyword_history TO service_role;
GRANT UPDATE ON public.keyword_history TO service_role;
GRANT DELETE ON public.keyword_opportunities TO app_user;
GRANT INSERT ON public.keyword_opportunities TO app_user;
GRANT SELECT ON public.keyword_opportunities TO app_user;
GRANT UPDATE ON public.keyword_opportunities TO app_user;
GRANT DELETE ON public.keyword_opportunities TO service_role;
GRANT INSERT ON public.keyword_opportunities TO service_role;
GRANT MAINTAIN ON public.keyword_opportunities TO service_role;
GRANT REFERENCES ON public.keyword_opportunities TO service_role;
GRANT SELECT ON public.keyword_opportunities TO service_role;
GRANT TRIGGER ON public.keyword_opportunities TO service_role;
GRANT TRUNCATE ON public.keyword_opportunities TO service_role;
GRANT UPDATE ON public.keyword_opportunities TO service_role;
GRANT DELETE ON public.local_heatmaps TO app_user;
GRANT INSERT ON public.local_heatmaps TO app_user;
GRANT SELECT ON public.local_heatmaps TO app_user;
GRANT UPDATE ON public.local_heatmaps TO app_user;
GRANT DELETE ON public.local_heatmaps TO service_role;
GRANT INSERT ON public.local_heatmaps TO service_role;
GRANT MAINTAIN ON public.local_heatmaps TO service_role;
GRANT REFERENCES ON public.local_heatmaps TO service_role;
GRANT SELECT ON public.local_heatmaps TO service_role;
GRANT TRIGGER ON public.local_heatmaps TO service_role;
GRANT TRUNCATE ON public.local_heatmaps TO service_role;
GRANT UPDATE ON public.local_heatmaps TO service_role;
GRANT DELETE ON public.local_landing_opportunity_settings TO app_user;
GRANT INSERT ON public.local_landing_opportunity_settings TO app_user;
GRANT SELECT ON public.local_landing_opportunity_settings TO app_user;
GRANT UPDATE ON public.local_landing_opportunity_settings TO app_user;
GRANT DELETE ON public.local_landing_opportunity_settings TO service_role;
GRANT INSERT ON public.local_landing_opportunity_settings TO service_role;
GRANT MAINTAIN ON public.local_landing_opportunity_settings TO service_role;
GRANT REFERENCES ON public.local_landing_opportunity_settings TO service_role;
GRANT SELECT ON public.local_landing_opportunity_settings TO service_role;
GRANT TRIGGER ON public.local_landing_opportunity_settings TO service_role;
GRANT TRUNCATE ON public.local_landing_opportunity_settings TO service_role;
GRANT UPDATE ON public.local_landing_opportunity_settings TO service_role;
GRANT DELETE ON public.local_opportunities TO app_user;
GRANT INSERT ON public.local_opportunities TO app_user;
GRANT SELECT ON public.local_opportunities TO app_user;
GRANT UPDATE ON public.local_opportunities TO app_user;
GRANT DELETE ON public.local_opportunities TO service_role;
GRANT INSERT ON public.local_opportunities TO service_role;
GRANT MAINTAIN ON public.local_opportunities TO service_role;
GRANT REFERENCES ON public.local_opportunities TO service_role;
GRANT SELECT ON public.local_opportunities TO service_role;
GRANT TRIGGER ON public.local_opportunities TO service_role;
GRANT TRUNCATE ON public.local_opportunities TO service_role;
GRANT UPDATE ON public.local_opportunities TO service_role;
GRANT DELETE ON public.local_pack_history TO app_user;
GRANT INSERT ON public.local_pack_history TO app_user;
GRANT SELECT ON public.local_pack_history TO app_user;
GRANT UPDATE ON public.local_pack_history TO app_user;
GRANT DELETE ON public.local_pack_history TO service_role;
GRANT INSERT ON public.local_pack_history TO service_role;
GRANT MAINTAIN ON public.local_pack_history TO service_role;
GRANT REFERENCES ON public.local_pack_history TO service_role;
GRANT SELECT ON public.local_pack_history TO service_role;
GRANT TRIGGER ON public.local_pack_history TO service_role;
GRANT TRUNCATE ON public.local_pack_history TO service_role;
GRANT UPDATE ON public.local_pack_history TO service_role;
GRANT DELETE ON public.local_presence_settings TO app_user;
GRANT INSERT ON public.local_presence_settings TO app_user;
GRANT SELECT ON public.local_presence_settings TO app_user;
GRANT UPDATE ON public.local_presence_settings TO app_user;
GRANT DELETE ON public.local_presence_settings TO service_role;
GRANT INSERT ON public.local_presence_settings TO service_role;
GRANT MAINTAIN ON public.local_presence_settings TO service_role;
GRANT REFERENCES ON public.local_presence_settings TO service_role;
GRANT SELECT ON public.local_presence_settings TO service_role;
GRANT TRIGGER ON public.local_presence_settings TO service_role;
GRANT TRUNCATE ON public.local_presence_settings TO service_role;
GRANT UPDATE ON public.local_presence_settings TO service_role;
GRANT DELETE ON public.local_seo_ranking_history TO app_user;
GRANT INSERT ON public.local_seo_ranking_history TO app_user;
GRANT SELECT ON public.local_seo_ranking_history TO app_user;
GRANT UPDATE ON public.local_seo_ranking_history TO app_user;
GRANT DELETE ON public.local_seo_ranking_history TO service_role;
GRANT INSERT ON public.local_seo_ranking_history TO service_role;
GRANT MAINTAIN ON public.local_seo_ranking_history TO service_role;
GRANT REFERENCES ON public.local_seo_ranking_history TO service_role;
GRANT SELECT ON public.local_seo_ranking_history TO service_role;
GRANT TRIGGER ON public.local_seo_ranking_history TO service_role;
GRANT TRUNCATE ON public.local_seo_ranking_history TO service_role;
GRANT UPDATE ON public.local_seo_ranking_history TO service_role;
GRANT DELETE ON public.local_visibility_scores TO app_user;
GRANT INSERT ON public.local_visibility_scores TO app_user;
GRANT SELECT ON public.local_visibility_scores TO app_user;
GRANT UPDATE ON public.local_visibility_scores TO app_user;
GRANT DELETE ON public.local_visibility_scores TO service_role;
GRANT INSERT ON public.local_visibility_scores TO service_role;
GRANT MAINTAIN ON public.local_visibility_scores TO service_role;
GRANT REFERENCES ON public.local_visibility_scores TO service_role;
GRANT SELECT ON public.local_visibility_scores TO service_role;
GRANT TRIGGER ON public.local_visibility_scores TO service_role;
GRANT TRUNCATE ON public.local_visibility_scores TO service_role;
GRANT UPDATE ON public.local_visibility_scores TO service_role;
GRANT DELETE ON public.login_audits TO app_user;
GRANT INSERT ON public.login_audits TO app_user;
GRANT SELECT ON public.login_audits TO app_user;
GRANT UPDATE ON public.login_audits TO app_user;
GRANT DELETE ON public.login_audits TO service_role;
GRANT INSERT ON public.login_audits TO service_role;
GRANT MAINTAIN ON public.login_audits TO service_role;
GRANT REFERENCES ON public.login_audits TO service_role;
GRANT SELECT ON public.login_audits TO service_role;
GRANT TRIGGER ON public.login_audits TO service_role;
GRANT TRUNCATE ON public.login_audits TO service_role;
GRANT UPDATE ON public.login_audits TO service_role;
GRANT DELETE ON public.magic_link_tokens TO app_user;
GRANT INSERT ON public.magic_link_tokens TO app_user;
GRANT SELECT ON public.magic_link_tokens TO app_user;
GRANT UPDATE ON public.magic_link_tokens TO app_user;
GRANT DELETE ON public.magic_link_tokens TO service_role;
GRANT INSERT ON public.magic_link_tokens TO service_role;
GRANT MAINTAIN ON public.magic_link_tokens TO service_role;
GRANT REFERENCES ON public.magic_link_tokens TO service_role;
GRANT SELECT ON public.magic_link_tokens TO service_role;
GRANT TRIGGER ON public.magic_link_tokens TO service_role;
GRANT TRUNCATE ON public.magic_link_tokens TO service_role;
GRANT UPDATE ON public.magic_link_tokens TO service_role;
GRANT DELETE ON public.market_opportunities TO app_user;
GRANT INSERT ON public.market_opportunities TO app_user;
GRANT SELECT ON public.market_opportunities TO app_user;
GRANT UPDATE ON public.market_opportunities TO app_user;
GRANT DELETE ON public.market_opportunities TO service_role;
GRANT INSERT ON public.market_opportunities TO service_role;
GRANT MAINTAIN ON public.market_opportunities TO service_role;
GRANT REFERENCES ON public.market_opportunities TO service_role;
GRANT SELECT ON public.market_opportunities TO service_role;
GRANT TRIGGER ON public.market_opportunities TO service_role;
GRANT TRUNCATE ON public.market_opportunities TO service_role;
GRANT UPDATE ON public.market_opportunities TO service_role;
GRANT DELETE ON public.market_trends TO app_user;
GRANT INSERT ON public.market_trends TO app_user;
GRANT SELECT ON public.market_trends TO app_user;
GRANT UPDATE ON public.market_trends TO app_user;
GRANT DELETE ON public.market_trends TO service_role;
GRANT INSERT ON public.market_trends TO service_role;
GRANT MAINTAIN ON public.market_trends TO service_role;
GRANT REFERENCES ON public.market_trends TO service_role;
GRANT SELECT ON public.market_trends TO service_role;
GRANT TRIGGER ON public.market_trends TO service_role;
GRANT TRUNCATE ON public.market_trends TO service_role;
GRANT UPDATE ON public.market_trends TO service_role;
GRANT DELETE ON public.member_activity_days TO app_user;
GRANT INSERT ON public.member_activity_days TO app_user;
GRANT SELECT ON public.member_activity_days TO app_user;
GRANT UPDATE ON public.member_activity_days TO app_user;
GRANT DELETE ON public.member_activity_days TO service_role;
GRANT INSERT ON public.member_activity_days TO service_role;
GRANT MAINTAIN ON public.member_activity_days TO service_role;
GRANT REFERENCES ON public.member_activity_days TO service_role;
GRANT SELECT ON public.member_activity_days TO service_role;
GRANT TRIGGER ON public.member_activity_days TO service_role;
GRANT TRUNCATE ON public.member_activity_days TO service_role;
GRANT UPDATE ON public.member_activity_days TO service_role;
GRANT DELETE ON public.mission_ai_logs TO app_user;
GRANT INSERT ON public.mission_ai_logs TO app_user;
GRANT SELECT ON public.mission_ai_logs TO app_user;
GRANT UPDATE ON public.mission_ai_logs TO app_user;
GRANT DELETE ON public.mission_ai_logs TO service_role;
GRANT INSERT ON public.mission_ai_logs TO service_role;
GRANT MAINTAIN ON public.mission_ai_logs TO service_role;
GRANT REFERENCES ON public.mission_ai_logs TO service_role;
GRANT SELECT ON public.mission_ai_logs TO service_role;
GRANT TRIGGER ON public.mission_ai_logs TO service_role;
GRANT TRUNCATE ON public.mission_ai_logs TO service_role;
GRANT UPDATE ON public.mission_ai_logs TO service_role;
GRANT DELETE ON public.mission_history TO app_user;
GRANT INSERT ON public.mission_history TO app_user;
GRANT SELECT ON public.mission_history TO app_user;
GRANT UPDATE ON public.mission_history TO app_user;
GRANT DELETE ON public.mission_history TO service_role;
GRANT INSERT ON public.mission_history TO service_role;
GRANT MAINTAIN ON public.mission_history TO service_role;
GRANT REFERENCES ON public.mission_history TO service_role;
GRANT SELECT ON public.mission_history TO service_role;
GRANT TRIGGER ON public.mission_history TO service_role;
GRANT TRUNCATE ON public.mission_history TO service_role;
GRANT UPDATE ON public.mission_history TO service_role;
GRANT DELETE ON public.missions TO app_user;
GRANT INSERT ON public.missions TO app_user;
GRANT SELECT ON public.missions TO app_user;
GRANT UPDATE ON public.missions TO app_user;
GRANT DELETE ON public.missions TO service_role;
GRANT INSERT ON public.missions TO service_role;
GRANT MAINTAIN ON public.missions TO service_role;
GRANT REFERENCES ON public.missions TO service_role;
GRANT SELECT ON public.missions TO service_role;
GRANT TRIGGER ON public.missions TO service_role;
GRANT TRUNCATE ON public.missions TO service_role;
GRANT UPDATE ON public.missions TO service_role;
GRANT DELETE ON public.monitor_checks TO app_user;
GRANT INSERT ON public.monitor_checks TO app_user;
GRANT SELECT ON public.monitor_checks TO app_user;
GRANT UPDATE ON public.monitor_checks TO app_user;
GRANT DELETE ON public.monitor_checks TO service_role;
GRANT INSERT ON public.monitor_checks TO service_role;
GRANT MAINTAIN ON public.monitor_checks TO service_role;
GRANT REFERENCES ON public.monitor_checks TO service_role;
GRANT SELECT ON public.monitor_checks TO service_role;
GRANT TRIGGER ON public.monitor_checks TO service_role;
GRANT TRUNCATE ON public.monitor_checks TO service_role;
GRANT UPDATE ON public.monitor_checks TO service_role;
GRANT DELETE ON public.monitor_incidents TO app_user;
GRANT INSERT ON public.monitor_incidents TO app_user;
GRANT SELECT ON public.monitor_incidents TO app_user;
GRANT UPDATE ON public.monitor_incidents TO app_user;
GRANT DELETE ON public.monitor_incidents TO service_role;
GRANT INSERT ON public.monitor_incidents TO service_role;
GRANT MAINTAIN ON public.monitor_incidents TO service_role;
GRANT REFERENCES ON public.monitor_incidents TO service_role;
GRANT SELECT ON public.monitor_incidents TO service_role;
GRANT TRIGGER ON public.monitor_incidents TO service_role;
GRANT TRUNCATE ON public.monitor_incidents TO service_role;
GRANT UPDATE ON public.monitor_incidents TO service_role;
GRANT DELETE ON public.monitor_logs TO app_user;
GRANT INSERT ON public.monitor_logs TO app_user;
GRANT SELECT ON public.monitor_logs TO app_user;
GRANT UPDATE ON public.monitor_logs TO app_user;
GRANT DELETE ON public.monitor_logs TO service_role;
GRANT INSERT ON public.monitor_logs TO service_role;
GRANT MAINTAIN ON public.monitor_logs TO service_role;
GRANT REFERENCES ON public.monitor_logs TO service_role;
GRANT SELECT ON public.monitor_logs TO service_role;
GRANT TRIGGER ON public.monitor_logs TO service_role;
GRANT TRUNCATE ON public.monitor_logs TO service_role;
GRANT UPDATE ON public.monitor_logs TO service_role;
GRANT DELETE ON public.monitors TO app_user;
GRANT INSERT ON public.monitors TO app_user;
GRANT SELECT ON public.monitors TO app_user;
GRANT UPDATE ON public.monitors TO app_user;
GRANT DELETE ON public.monitors TO service_role;
GRANT INSERT ON public.monitors TO service_role;
GRANT MAINTAIN ON public.monitors TO service_role;
GRANT REFERENCES ON public.monitors TO service_role;
GRANT SELECT ON public.monitors TO service_role;
GRANT TRIGGER ON public.monitors TO service_role;
GRANT TRUNCATE ON public.monitors TO service_role;
GRANT UPDATE ON public.monitors TO service_role;
GRANT DELETE ON public.my_table TO app_user;
GRANT INSERT ON public.my_table TO app_user;
GRANT SELECT ON public.my_table TO app_user;
GRANT UPDATE ON public.my_table TO app_user;
GRANT DELETE ON public.my_table TO service_role;
GRANT INSERT ON public.my_table TO service_role;
GRANT MAINTAIN ON public.my_table TO service_role;
GRANT REFERENCES ON public.my_table TO service_role;
GRANT SELECT ON public.my_table TO service_role;
GRANT TRIGGER ON public.my_table TO service_role;
GRANT TRUNCATE ON public.my_table TO service_role;
GRANT UPDATE ON public.my_table TO service_role;
GRANT DELETE ON public.notifications TO app_user;
GRANT INSERT ON public.notifications TO app_user;
GRANT SELECT ON public.notifications TO app_user;
GRANT UPDATE ON public.notifications TO app_user;
GRANT DELETE ON public.notifications TO service_role;
GRANT INSERT ON public.notifications TO service_role;
GRANT MAINTAIN ON public.notifications TO service_role;
GRANT REFERENCES ON public.notifications TO service_role;
GRANT SELECT ON public.notifications TO service_role;
GRANT TRIGGER ON public.notifications TO service_role;
GRANT TRUNCATE ON public.notifications TO service_role;
GRANT UPDATE ON public.notifications TO service_role;
GRANT DELETE ON public.oauth_connections TO app_user;
GRANT INSERT ON public.oauth_connections TO app_user;
GRANT SELECT ON public.oauth_connections TO app_user;
GRANT UPDATE ON public.oauth_connections TO app_user;
GRANT DELETE ON public.oauth_connections TO service_role;
GRANT INSERT ON public.oauth_connections TO service_role;
GRANT MAINTAIN ON public.oauth_connections TO service_role;
GRANT REFERENCES ON public.oauth_connections TO service_role;
GRANT SELECT ON public.oauth_connections TO service_role;
GRANT TRIGGER ON public.oauth_connections TO service_role;
GRANT TRUNCATE ON public.oauth_connections TO service_role;
GRANT UPDATE ON public.oauth_connections TO service_role;
GRANT DELETE ON public.onboarding_sessions TO app_user;
GRANT INSERT ON public.onboarding_sessions TO app_user;
GRANT SELECT ON public.onboarding_sessions TO app_user;
GRANT UPDATE ON public.onboarding_sessions TO app_user;
GRANT DELETE ON public.onboarding_sessions TO service_role;
GRANT INSERT ON public.onboarding_sessions TO service_role;
GRANT MAINTAIN ON public.onboarding_sessions TO service_role;
GRANT REFERENCES ON public.onboarding_sessions TO service_role;
GRANT SELECT ON public.onboarding_sessions TO service_role;
GRANT TRIGGER ON public.onboarding_sessions TO service_role;
GRANT TRUNCATE ON public.onboarding_sessions TO service_role;
GRANT UPDATE ON public.onboarding_sessions TO service_role;
GRANT DELETE ON public.org_addons TO app_user;
GRANT INSERT ON public.org_addons TO app_user;
GRANT SELECT ON public.org_addons TO app_user;
GRANT UPDATE ON public.org_addons TO app_user;
GRANT DELETE ON public.org_addons TO service_role;
GRANT INSERT ON public.org_addons TO service_role;
GRANT MAINTAIN ON public.org_addons TO service_role;
GRANT REFERENCES ON public.org_addons TO service_role;
GRANT SELECT ON public.org_addons TO service_role;
GRANT TRIGGER ON public.org_addons TO service_role;
GRANT TRUNCATE ON public.org_addons TO service_role;
GRANT UPDATE ON public.org_addons TO service_role;
GRANT DELETE ON public.org_auth_config TO app_user;
GRANT INSERT ON public.org_auth_config TO app_user;
GRANT SELECT ON public.org_auth_config TO app_user;
GRANT UPDATE ON public.org_auth_config TO app_user;
GRANT DELETE ON public.org_auth_config TO service_role;
GRANT INSERT ON public.org_auth_config TO service_role;
GRANT MAINTAIN ON public.org_auth_config TO service_role;
GRANT REFERENCES ON public.org_auth_config TO service_role;
GRANT SELECT ON public.org_auth_config TO service_role;
GRANT TRIGGER ON public.org_auth_config TO service_role;
GRANT TRUNCATE ON public.org_auth_config TO service_role;
GRANT UPDATE ON public.org_auth_config TO service_role;
GRANT DELETE ON public.org_checklist TO app_user;
GRANT INSERT ON public.org_checklist TO app_user;
GRANT SELECT ON public.org_checklist TO app_user;
GRANT UPDATE ON public.org_checklist TO app_user;
GRANT DELETE ON public.org_checklist TO service_role;
GRANT INSERT ON public.org_checklist TO service_role;
GRANT MAINTAIN ON public.org_checklist TO service_role;
GRANT REFERENCES ON public.org_checklist TO service_role;
GRANT SELECT ON public.org_checklist TO service_role;
GRANT TRIGGER ON public.org_checklist TO service_role;
GRANT TRUNCATE ON public.org_checklist TO service_role;
GRANT UPDATE ON public.org_checklist TO service_role;
GRANT DELETE ON public.org_member_permissions TO app_user;
GRANT INSERT ON public.org_member_permissions TO app_user;
GRANT SELECT ON public.org_member_permissions TO app_user;
GRANT UPDATE ON public.org_member_permissions TO app_user;
GRANT DELETE ON public.org_member_permissions TO service_role;
GRANT INSERT ON public.org_member_permissions TO service_role;
GRANT MAINTAIN ON public.org_member_permissions TO service_role;
GRANT REFERENCES ON public.org_member_permissions TO service_role;
GRANT SELECT ON public.org_member_permissions TO service_role;
GRANT TRIGGER ON public.org_member_permissions TO service_role;
GRANT TRUNCATE ON public.org_member_permissions TO service_role;
GRANT UPDATE ON public.org_member_permissions TO service_role;
GRANT DELETE ON public.org_secrets TO app_user;
GRANT INSERT ON public.org_secrets TO app_user;
GRANT SELECT ON public.org_secrets TO app_user;
GRANT UPDATE ON public.org_secrets TO app_user;
GRANT DELETE ON public.org_secrets TO service_role;
GRANT INSERT ON public.org_secrets TO service_role;
GRANT MAINTAIN ON public.org_secrets TO service_role;
GRANT REFERENCES ON public.org_secrets TO service_role;
GRANT SELECT ON public.org_secrets TO service_role;
GRANT TRIGGER ON public.org_secrets TO service_role;
GRANT TRUNCATE ON public.org_secrets TO service_role;
GRANT UPDATE ON public.org_secrets TO service_role;
GRANT DELETE ON public.org_settings TO app_user;
GRANT INSERT ON public.org_settings TO app_user;
GRANT SELECT ON public.org_settings TO app_user;
GRANT UPDATE ON public.org_settings TO app_user;
GRANT DELETE ON public.org_settings TO service_role;
GRANT INSERT ON public.org_settings TO service_role;
GRANT MAINTAIN ON public.org_settings TO service_role;
GRANT REFERENCES ON public.org_settings TO service_role;
GRANT SELECT ON public.org_settings TO service_role;
GRANT TRIGGER ON public.org_settings TO service_role;
GRANT TRUNCATE ON public.org_settings TO service_role;
GRANT UPDATE ON public.org_settings TO service_role;
GRANT DELETE ON public.organic_campaign_goals TO app_user;
GRANT INSERT ON public.organic_campaign_goals TO app_user;
GRANT SELECT ON public.organic_campaign_goals TO app_user;
GRANT UPDATE ON public.organic_campaign_goals TO app_user;
GRANT DELETE ON public.organic_campaign_goals TO service_role;
GRANT INSERT ON public.organic_campaign_goals TO service_role;
GRANT MAINTAIN ON public.organic_campaign_goals TO service_role;
GRANT REFERENCES ON public.organic_campaign_goals TO service_role;
GRANT SELECT ON public.organic_campaign_goals TO service_role;
GRANT TRIGGER ON public.organic_campaign_goals TO service_role;
GRANT TRUNCATE ON public.organic_campaign_goals TO service_role;
GRANT UPDATE ON public.organic_campaign_goals TO service_role;
GRANT DELETE ON public.organization_members TO app_user;
GRANT INSERT ON public.organization_members TO app_user;
GRANT SELECT ON public.organization_members TO app_user;
GRANT UPDATE ON public.organization_members TO app_user;
GRANT DELETE ON public.organization_members TO service_role;
GRANT INSERT ON public.organization_members TO service_role;
GRANT MAINTAIN ON public.organization_members TO service_role;
GRANT REFERENCES ON public.organization_members TO service_role;
GRANT SELECT ON public.organization_members TO service_role;
GRANT TRIGGER ON public.organization_members TO service_role;
GRANT TRUNCATE ON public.organization_members TO service_role;
GRANT UPDATE ON public.organization_members TO service_role;
GRANT DELETE ON public.organizations TO app_user;
GRANT INSERT ON public.organizations TO app_user;
GRANT SELECT ON public.organizations TO app_user;
GRANT UPDATE ON public.organizations TO app_user;
GRANT DELETE ON public.organizations TO service_role;
GRANT INSERT ON public.organizations TO service_role;
GRANT MAINTAIN ON public.organizations TO service_role;
GRANT REFERENCES ON public.organizations TO service_role;
GRANT SELECT ON public.organizations TO service_role;
GRANT TRIGGER ON public.organizations TO service_role;
GRANT TRUNCATE ON public.organizations TO service_role;
GRANT UPDATE ON public.organizations TO service_role;
GRANT DELETE ON public.overview_insights_cache TO app_user;
GRANT INSERT ON public.overview_insights_cache TO app_user;
GRANT SELECT ON public.overview_insights_cache TO app_user;
GRANT UPDATE ON public.overview_insights_cache TO app_user;
GRANT DELETE ON public.overview_insights_cache TO service_role;
GRANT INSERT ON public.overview_insights_cache TO service_role;
GRANT MAINTAIN ON public.overview_insights_cache TO service_role;
GRANT REFERENCES ON public.overview_insights_cache TO service_role;
GRANT SELECT ON public.overview_insights_cache TO service_role;
GRANT TRIGGER ON public.overview_insights_cache TO service_role;
GRANT TRUNCATE ON public.overview_insights_cache TO service_role;
GRANT UPDATE ON public.overview_insights_cache TO service_role;
GRANT DELETE ON public.overview_insights_rl TO app_user;
GRANT INSERT ON public.overview_insights_rl TO app_user;
GRANT SELECT ON public.overview_insights_rl TO app_user;
GRANT UPDATE ON public.overview_insights_rl TO app_user;
GRANT DELETE ON public.overview_insights_rl TO service_role;
GRANT INSERT ON public.overview_insights_rl TO service_role;
GRANT MAINTAIN ON public.overview_insights_rl TO service_role;
GRANT REFERENCES ON public.overview_insights_rl TO service_role;
GRANT SELECT ON public.overview_insights_rl TO service_role;
GRANT TRIGGER ON public.overview_insights_rl TO service_role;
GRANT TRUNCATE ON public.overview_insights_rl TO service_role;
GRANT UPDATE ON public.overview_insights_rl TO service_role;
GRANT DELETE ON public.pending_signups TO app_user;
GRANT INSERT ON public.pending_signups TO app_user;
GRANT SELECT ON public.pending_signups TO app_user;
GRANT UPDATE ON public.pending_signups TO app_user;
GRANT DELETE ON public.pending_signups TO service_role;
GRANT INSERT ON public.pending_signups TO service_role;
GRANT MAINTAIN ON public.pending_signups TO service_role;
GRANT REFERENCES ON public.pending_signups TO service_role;
GRANT SELECT ON public.pending_signups TO service_role;
GRANT TRIGGER ON public.pending_signups TO service_role;
GRANT TRUNCATE ON public.pending_signups TO service_role;
GRANT UPDATE ON public.pending_signups TO service_role;
GRANT DELETE ON public.permission_logs TO app_user;
GRANT INSERT ON public.permission_logs TO app_user;
GRANT SELECT ON public.permission_logs TO app_user;
GRANT UPDATE ON public.permission_logs TO app_user;
GRANT DELETE ON public.permission_logs TO service_role;
GRANT INSERT ON public.permission_logs TO service_role;
GRANT MAINTAIN ON public.permission_logs TO service_role;
GRANT REFERENCES ON public.permission_logs TO service_role;
GRANT SELECT ON public.permission_logs TO service_role;
GRANT TRIGGER ON public.permission_logs TO service_role;
GRANT TRUNCATE ON public.permission_logs TO service_role;
GRANT UPDATE ON public.permission_logs TO service_role;
GRANT DELETE ON public.ranking_alerts TO app_user;
GRANT INSERT ON public.ranking_alerts TO app_user;
GRANT SELECT ON public.ranking_alerts TO app_user;
GRANT UPDATE ON public.ranking_alerts TO app_user;
GRANT DELETE ON public.ranking_alerts TO service_role;
GRANT INSERT ON public.ranking_alerts TO service_role;
GRANT MAINTAIN ON public.ranking_alerts TO service_role;
GRANT REFERENCES ON public.ranking_alerts TO service_role;
GRANT SELECT ON public.ranking_alerts TO service_role;
GRANT TRIGGER ON public.ranking_alerts TO service_role;
GRANT TRUNCATE ON public.ranking_alerts TO service_role;
GRANT UPDATE ON public.ranking_alerts TO service_role;
GRANT DELETE ON public.report_exports TO app_user;
GRANT INSERT ON public.report_exports TO app_user;
GRANT SELECT ON public.report_exports TO app_user;
GRANT UPDATE ON public.report_exports TO app_user;
GRANT DELETE ON public.report_exports TO service_role;
GRANT INSERT ON public.report_exports TO service_role;
GRANT MAINTAIN ON public.report_exports TO service_role;
GRANT REFERENCES ON public.report_exports TO service_role;
GRANT SELECT ON public.report_exports TO service_role;
GRANT TRIGGER ON public.report_exports TO service_role;
GRANT TRUNCATE ON public.report_exports TO service_role;
GRANT UPDATE ON public.report_exports TO service_role;
GRANT DELETE ON public.report_templates TO app_user;
GRANT INSERT ON public.report_templates TO app_user;
GRANT SELECT ON public.report_templates TO app_user;
GRANT UPDATE ON public.report_templates TO app_user;
GRANT DELETE ON public.report_templates TO service_role;
GRANT INSERT ON public.report_templates TO service_role;
GRANT MAINTAIN ON public.report_templates TO service_role;
GRANT REFERENCES ON public.report_templates TO service_role;
GRANT SELECT ON public.report_templates TO service_role;
GRANT TRIGGER ON public.report_templates TO service_role;
GRANT TRUNCATE ON public.report_templates TO service_role;
GRANT UPDATE ON public.report_templates TO service_role;
GRANT DELETE ON public.reports TO app_user;
GRANT INSERT ON public.reports TO app_user;
GRANT SELECT ON public.reports TO app_user;
GRANT UPDATE ON public.reports TO app_user;
GRANT DELETE ON public.reports TO service_role;
GRANT INSERT ON public.reports TO service_role;
GRANT MAINTAIN ON public.reports TO service_role;
GRANT REFERENCES ON public.reports TO service_role;
GRANT SELECT ON public.reports TO service_role;
GRANT TRIGGER ON public.reports TO service_role;
GRANT TRUNCATE ON public.reports TO service_role;
GRANT UPDATE ON public.reports TO service_role;
GRANT DELETE ON public.revenue_leak_resolutions TO app_user;
GRANT INSERT ON public.revenue_leak_resolutions TO app_user;
GRANT SELECT ON public.revenue_leak_resolutions TO app_user;
GRANT UPDATE ON public.revenue_leak_resolutions TO app_user;
GRANT DELETE ON public.revenue_leak_resolutions TO service_role;
GRANT INSERT ON public.revenue_leak_resolutions TO service_role;
GRANT MAINTAIN ON public.revenue_leak_resolutions TO service_role;
GRANT REFERENCES ON public.revenue_leak_resolutions TO service_role;
GRANT SELECT ON public.revenue_leak_resolutions TO service_role;
GRANT TRIGGER ON public.revenue_leak_resolutions TO service_role;
GRANT TRUNCATE ON public.revenue_leak_resolutions TO service_role;
GRANT UPDATE ON public.revenue_leak_resolutions TO service_role;
GRANT DELETE ON public.revenue_leaks TO app_user;
GRANT INSERT ON public.revenue_leaks TO app_user;
GRANT SELECT ON public.revenue_leaks TO app_user;
GRANT UPDATE ON public.revenue_leaks TO app_user;
GRANT DELETE ON public.revenue_leaks TO service_role;
GRANT INSERT ON public.revenue_leaks TO service_role;
GRANT MAINTAIN ON public.revenue_leaks TO service_role;
GRANT REFERENCES ON public.revenue_leaks TO service_role;
GRANT SELECT ON public.revenue_leaks TO service_role;
GRANT TRIGGER ON public.revenue_leaks TO service_role;
GRANT TRUNCATE ON public.revenue_leaks TO service_role;
GRANT UPDATE ON public.revenue_leaks TO service_role;
GRANT DELETE ON public.reviews TO app_user;
GRANT INSERT ON public.reviews TO app_user;
GRANT SELECT ON public.reviews TO app_user;
GRANT UPDATE ON public.reviews TO app_user;
GRANT DELETE ON public.reviews TO service_role;
GRANT INSERT ON public.reviews TO service_role;
GRANT MAINTAIN ON public.reviews TO service_role;
GRANT REFERENCES ON public.reviews TO service_role;
GRANT SELECT ON public.reviews TO service_role;
GRANT TRIGGER ON public.reviews TO service_role;
GRANT TRUNCATE ON public.reviews TO service_role;
GRANT UPDATE ON public.reviews TO service_role;
GRANT DELETE ON public.roles TO app_user;
GRANT INSERT ON public.roles TO app_user;
GRANT SELECT ON public.roles TO app_user;
GRANT UPDATE ON public.roles TO app_user;
GRANT DELETE ON public.roles TO service_role;
GRANT INSERT ON public.roles TO service_role;
GRANT MAINTAIN ON public.roles TO service_role;
GRANT REFERENCES ON public.roles TO service_role;
GRANT SELECT ON public.roles TO service_role;
GRANT TRIGGER ON public.roles TO service_role;
GRANT TRUNCATE ON public.roles TO service_role;
GRANT UPDATE ON public.roles TO service_role;
GRANT DELETE ON public.schema_migrations TO app_user;
GRANT INSERT ON public.schema_migrations TO app_user;
GRANT SELECT ON public.schema_migrations TO app_user;
GRANT UPDATE ON public.schema_migrations TO app_user;
GRANT DELETE ON public.schema_migrations TO service_role;
GRANT INSERT ON public.schema_migrations TO service_role;
GRANT MAINTAIN ON public.schema_migrations TO service_role;
GRANT REFERENCES ON public.schema_migrations TO service_role;
GRANT SELECT ON public.schema_migrations TO service_role;
GRANT TRIGGER ON public.schema_migrations TO service_role;
GRANT TRUNCATE ON public.schema_migrations TO service_role;
GRANT UPDATE ON public.schema_migrations TO service_role;
GRANT DELETE ON public.seller_commissions TO app_user;
GRANT INSERT ON public.seller_commissions TO app_user;
GRANT SELECT ON public.seller_commissions TO app_user;
GRANT UPDATE ON public.seller_commissions TO app_user;
GRANT DELETE ON public.seller_commissions TO service_role;
GRANT INSERT ON public.seller_commissions TO service_role;
GRANT MAINTAIN ON public.seller_commissions TO service_role;
GRANT REFERENCES ON public.seller_commissions TO service_role;
GRANT SELECT ON public.seller_commissions TO service_role;
GRANT TRIGGER ON public.seller_commissions TO service_role;
GRANT TRUNCATE ON public.seller_commissions TO service_role;
GRANT UPDATE ON public.seller_commissions TO service_role;
GRANT DELETE ON public.seller_financial_ledger TO app_user;
GRANT INSERT ON public.seller_financial_ledger TO app_user;
GRANT SELECT ON public.seller_financial_ledger TO app_user;
GRANT UPDATE ON public.seller_financial_ledger TO app_user;
GRANT DELETE ON public.seller_financial_ledger TO service_role;
GRANT INSERT ON public.seller_financial_ledger TO service_role;
GRANT MAINTAIN ON public.seller_financial_ledger TO service_role;
GRANT REFERENCES ON public.seller_financial_ledger TO service_role;
GRANT SELECT ON public.seller_financial_ledger TO service_role;
GRANT TRIGGER ON public.seller_financial_ledger TO service_role;
GRANT TRUNCATE ON public.seller_financial_ledger TO service_role;
GRANT UPDATE ON public.seller_financial_ledger TO service_role;
GRANT DELETE ON public.sellers TO app_user;
GRANT INSERT ON public.sellers TO app_user;
GRANT SELECT ON public.sellers TO app_user;
GRANT UPDATE ON public.sellers TO app_user;
GRANT DELETE ON public.sellers TO service_role;
GRANT INSERT ON public.sellers TO service_role;
GRANT MAINTAIN ON public.sellers TO service_role;
GRANT REFERENCES ON public.sellers TO service_role;
GRANT SELECT ON public.sellers TO service_role;
GRANT TRIGGER ON public.sellers TO service_role;
GRANT TRUNCATE ON public.sellers TO service_role;
GRANT UPDATE ON public.sellers TO service_role;
GRANT DELETE ON public.seo_change_impact_settings TO app_user;
GRANT INSERT ON public.seo_change_impact_settings TO app_user;
GRANT SELECT ON public.seo_change_impact_settings TO app_user;
GRANT UPDATE ON public.seo_change_impact_settings TO app_user;
GRANT DELETE ON public.seo_change_impact_settings TO service_role;
GRANT INSERT ON public.seo_change_impact_settings TO service_role;
GRANT MAINTAIN ON public.seo_change_impact_settings TO service_role;
GRANT REFERENCES ON public.seo_change_impact_settings TO service_role;
GRANT SELECT ON public.seo_change_impact_settings TO service_role;
GRANT TRIGGER ON public.seo_change_impact_settings TO service_role;
GRANT TRUNCATE ON public.seo_change_impact_settings TO service_role;
GRANT UPDATE ON public.seo_change_impact_settings TO service_role;
GRANT DELETE ON public.seo_forecasts TO app_user;
GRANT INSERT ON public.seo_forecasts TO app_user;
GRANT SELECT ON public.seo_forecasts TO app_user;
GRANT UPDATE ON public.seo_forecasts TO app_user;
GRANT DELETE ON public.seo_forecasts TO service_role;
GRANT INSERT ON public.seo_forecasts TO service_role;
GRANT MAINTAIN ON public.seo_forecasts TO service_role;
GRANT REFERENCES ON public.seo_forecasts TO service_role;
GRANT SELECT ON public.seo_forecasts TO service_role;
GRANT TRIGGER ON public.seo_forecasts TO service_role;
GRANT TRUNCATE ON public.seo_forecasts TO service_role;
GRANT UPDATE ON public.seo_forecasts TO service_role;
GRANT DELETE ON public.share_tokens TO app_user;
GRANT INSERT ON public.share_tokens TO app_user;
GRANT SELECT ON public.share_tokens TO app_user;
GRANT UPDATE ON public.share_tokens TO app_user;
GRANT DELETE ON public.share_tokens TO service_role;
GRANT INSERT ON public.share_tokens TO service_role;
GRANT MAINTAIN ON public.share_tokens TO service_role;
GRANT REFERENCES ON public.share_tokens TO service_role;
GRANT SELECT ON public.share_tokens TO service_role;
GRANT TRIGGER ON public.share_tokens TO service_role;
GRANT TRUNCATE ON public.share_tokens TO service_role;
GRANT UPDATE ON public.share_tokens TO service_role;
GRANT DELETE ON public.sla_reports TO app_user;
GRANT INSERT ON public.sla_reports TO app_user;
GRANT SELECT ON public.sla_reports TO app_user;
GRANT UPDATE ON public.sla_reports TO app_user;
GRANT DELETE ON public.sla_reports TO service_role;
GRANT INSERT ON public.sla_reports TO service_role;
GRANT MAINTAIN ON public.sla_reports TO service_role;
GRANT REFERENCES ON public.sla_reports TO service_role;
GRANT SELECT ON public.sla_reports TO service_role;
GRANT TRIGGER ON public.sla_reports TO service_role;
GRANT TRUNCATE ON public.sla_reports TO service_role;
GRANT UPDATE ON public.sla_reports TO service_role;
GRANT DELETE ON public.sla_targets TO app_user;
GRANT INSERT ON public.sla_targets TO app_user;
GRANT SELECT ON public.sla_targets TO app_user;
GRANT UPDATE ON public.sla_targets TO app_user;
GRANT DELETE ON public.sla_targets TO service_role;
GRANT INSERT ON public.sla_targets TO service_role;
GRANT MAINTAIN ON public.sla_targets TO service_role;
GRANT REFERENCES ON public.sla_targets TO service_role;
GRANT SELECT ON public.sla_targets TO service_role;
GRANT TRIGGER ON public.sla_targets TO service_role;
GRANT TRUNCATE ON public.sla_targets TO service_role;
GRANT UPDATE ON public.sla_targets TO service_role;
GRANT DELETE ON public.sso_providers TO app_user;
GRANT INSERT ON public.sso_providers TO app_user;
GRANT SELECT ON public.sso_providers TO app_user;
GRANT UPDATE ON public.sso_providers TO app_user;
GRANT DELETE ON public.sso_providers TO service_role;
GRANT INSERT ON public.sso_providers TO service_role;
GRANT MAINTAIN ON public.sso_providers TO service_role;
GRANT REFERENCES ON public.sso_providers TO service_role;
GRANT SELECT ON public.sso_providers TO service_role;
GRANT TRIGGER ON public.sso_providers TO service_role;
GRANT TRUNCATE ON public.sso_providers TO service_role;
GRANT UPDATE ON public.sso_providers TO service_role;
GRANT DELETE ON public.subscriptions TO app_user;
GRANT INSERT ON public.subscriptions TO app_user;
GRANT SELECT ON public.subscriptions TO app_user;
GRANT UPDATE ON public.subscriptions TO app_user;
GRANT DELETE ON public.subscriptions TO service_role;
GRANT INSERT ON public.subscriptions TO service_role;
GRANT MAINTAIN ON public.subscriptions TO service_role;
GRANT REFERENCES ON public.subscriptions TO service_role;
GRANT SELECT ON public.subscriptions TO service_role;
GRANT TRIGGER ON public.subscriptions TO service_role;
GRANT TRUNCATE ON public.subscriptions TO service_role;
GRANT UPDATE ON public.subscriptions TO service_role;
GRANT DELETE ON public.team_channels TO app_user;
GRANT INSERT ON public.team_channels TO app_user;
GRANT SELECT ON public.team_channels TO app_user;
GRANT UPDATE ON public.team_channels TO app_user;
GRANT DELETE ON public.team_channels TO service_role;
GRANT INSERT ON public.team_channels TO service_role;
GRANT MAINTAIN ON public.team_channels TO service_role;
GRANT REFERENCES ON public.team_channels TO service_role;
GRANT SELECT ON public.team_channels TO service_role;
GRANT TRIGGER ON public.team_channels TO service_role;
GRANT TRUNCATE ON public.team_channels TO service_role;
GRANT UPDATE ON public.team_channels TO service_role;
GRANT DELETE ON public.team_files TO app_user;
GRANT INSERT ON public.team_files TO app_user;
GRANT SELECT ON public.team_files TO app_user;
GRANT UPDATE ON public.team_files TO app_user;
GRANT DELETE ON public.team_files TO service_role;
GRANT INSERT ON public.team_files TO service_role;
GRANT MAINTAIN ON public.team_files TO service_role;
GRANT REFERENCES ON public.team_files TO service_role;
GRANT SELECT ON public.team_files TO service_role;
GRANT TRIGGER ON public.team_files TO service_role;
GRANT TRUNCATE ON public.team_files TO service_role;
GRANT UPDATE ON public.team_files TO service_role;
GRANT DELETE ON public.team_invitations TO app_user;
GRANT INSERT ON public.team_invitations TO app_user;
GRANT SELECT ON public.team_invitations TO app_user;
GRANT UPDATE ON public.team_invitations TO app_user;
GRANT DELETE ON public.team_invitations TO service_role;
GRANT INSERT ON public.team_invitations TO service_role;
GRANT MAINTAIN ON public.team_invitations TO service_role;
GRANT REFERENCES ON public.team_invitations TO service_role;
GRANT SELECT ON public.team_invitations TO service_role;
GRANT TRIGGER ON public.team_invitations TO service_role;
GRANT TRUNCATE ON public.team_invitations TO service_role;
GRANT UPDATE ON public.team_invitations TO service_role;
GRANT DELETE ON public.team_members TO app_user;
GRANT INSERT ON public.team_members TO app_user;
GRANT SELECT ON public.team_members TO app_user;
GRANT UPDATE ON public.team_members TO app_user;
GRANT DELETE ON public.team_members TO service_role;
GRANT INSERT ON public.team_members TO service_role;
GRANT MAINTAIN ON public.team_members TO service_role;
GRANT REFERENCES ON public.team_members TO service_role;
GRANT SELECT ON public.team_members TO service_role;
GRANT TRIGGER ON public.team_members TO service_role;
GRANT TRUNCATE ON public.team_members TO service_role;
GRANT UPDATE ON public.team_members TO service_role;
GRANT DELETE ON public.team_members_backup_20260715 TO app_user;
GRANT INSERT ON public.team_members_backup_20260715 TO app_user;
GRANT SELECT ON public.team_members_backup_20260715 TO app_user;
GRANT UPDATE ON public.team_members_backup_20260715 TO app_user;
GRANT DELETE ON public.team_members_backup_20260715 TO service_role;
GRANT INSERT ON public.team_members_backup_20260715 TO service_role;
GRANT MAINTAIN ON public.team_members_backup_20260715 TO service_role;
GRANT REFERENCES ON public.team_members_backup_20260715 TO service_role;
GRANT SELECT ON public.team_members_backup_20260715 TO service_role;
GRANT TRIGGER ON public.team_members_backup_20260715 TO service_role;
GRANT TRUNCATE ON public.team_members_backup_20260715 TO service_role;
GRANT UPDATE ON public.team_members_backup_20260715 TO service_role;
GRANT DELETE ON public.team_messages TO app_user;
GRANT INSERT ON public.team_messages TO app_user;
GRANT SELECT ON public.team_messages TO app_user;
GRANT UPDATE ON public.team_messages TO app_user;
GRANT DELETE ON public.team_messages TO service_role;
GRANT INSERT ON public.team_messages TO service_role;
GRANT MAINTAIN ON public.team_messages TO service_role;
GRANT REFERENCES ON public.team_messages TO service_role;
GRANT SELECT ON public.team_messages TO service_role;
GRANT TRIGGER ON public.team_messages TO service_role;
GRANT TRUNCATE ON public.team_messages TO service_role;
GRANT UPDATE ON public.team_messages TO service_role;
GRANT DELETE ON public.technical_seo_fix_verifications TO app_user;
GRANT INSERT ON public.technical_seo_fix_verifications TO app_user;
GRANT SELECT ON public.technical_seo_fix_verifications TO app_user;
GRANT UPDATE ON public.technical_seo_fix_verifications TO app_user;
GRANT DELETE ON public.technical_seo_fix_verifications TO service_role;
GRANT INSERT ON public.technical_seo_fix_verifications TO service_role;
GRANT MAINTAIN ON public.technical_seo_fix_verifications TO service_role;
GRANT REFERENCES ON public.technical_seo_fix_verifications TO service_role;
GRANT SELECT ON public.technical_seo_fix_verifications TO service_role;
GRANT TRIGGER ON public.technical_seo_fix_verifications TO service_role;
GRANT TRUNCATE ON public.technical_seo_fix_verifications TO service_role;
GRANT UPDATE ON public.technical_seo_fix_verifications TO service_role;
GRANT DELETE ON public.tracked_keywords TO app_user;
GRANT INSERT ON public.tracked_keywords TO app_user;
GRANT SELECT ON public.tracked_keywords TO app_user;
GRANT UPDATE ON public.tracked_keywords TO app_user;
GRANT DELETE ON public.tracked_keywords TO service_role;
GRANT INSERT ON public.tracked_keywords TO service_role;
GRANT MAINTAIN ON public.tracked_keywords TO service_role;
GRANT REFERENCES ON public.tracked_keywords TO service_role;
GRANT SELECT ON public.tracked_keywords TO service_role;
GRANT TRIGGER ON public.tracked_keywords TO service_role;
GRANT TRUNCATE ON public.tracked_keywords TO service_role;
GRANT UPDATE ON public.tracked_keywords TO service_role;
GRANT DELETE ON public.usage TO app_user;
GRANT INSERT ON public.usage TO app_user;
GRANT SELECT ON public.usage TO app_user;
GRANT UPDATE ON public.usage TO app_user;
GRANT DELETE ON public.usage TO service_role;
GRANT INSERT ON public.usage TO service_role;
GRANT MAINTAIN ON public.usage TO service_role;
GRANT REFERENCES ON public.usage TO service_role;
GRANT SELECT ON public.usage TO service_role;
GRANT TRIGGER ON public.usage TO service_role;
GRANT TRUNCATE ON public.usage TO service_role;
GRANT UPDATE ON public.usage TO service_role;
GRANT DELETE ON public.usage_events TO app_user;
GRANT INSERT ON public.usage_events TO app_user;
GRANT SELECT ON public.usage_events TO app_user;
GRANT UPDATE ON public.usage_events TO app_user;
GRANT DELETE ON public.usage_events TO service_role;
GRANT INSERT ON public.usage_events TO service_role;
GRANT MAINTAIN ON public.usage_events TO service_role;
GRANT REFERENCES ON public.usage_events TO service_role;
GRANT SELECT ON public.usage_events TO service_role;
GRANT TRIGGER ON public.usage_events TO service_role;
GRANT TRUNCATE ON public.usage_events TO service_role;
GRANT UPDATE ON public.usage_events TO service_role;
GRANT DELETE ON public.user_activity_days TO app_user;
GRANT INSERT ON public.user_activity_days TO app_user;
GRANT SELECT ON public.user_activity_days TO app_user;
GRANT UPDATE ON public.user_activity_days TO app_user;
GRANT DELETE ON public.user_activity_days TO service_role;
GRANT INSERT ON public.user_activity_days TO service_role;
GRANT MAINTAIN ON public.user_activity_days TO service_role;
GRANT REFERENCES ON public.user_activity_days TO service_role;
GRANT SELECT ON public.user_activity_days TO service_role;
GRANT TRIGGER ON public.user_activity_days TO service_role;
GRANT TRUNCATE ON public.user_activity_days TO service_role;
GRANT UPDATE ON public.user_activity_days TO service_role;
GRANT DELETE ON public.user_prefs TO app_user;
GRANT INSERT ON public.user_prefs TO app_user;
GRANT SELECT ON public.user_prefs TO app_user;
GRANT UPDATE ON public.user_prefs TO app_user;
GRANT DELETE ON public.user_prefs TO service_role;
GRANT INSERT ON public.user_prefs TO service_role;
GRANT MAINTAIN ON public.user_prefs TO service_role;
GRANT REFERENCES ON public.user_prefs TO service_role;
GRANT SELECT ON public.user_prefs TO service_role;
GRANT TRIGGER ON public.user_prefs TO service_role;
GRANT TRUNCATE ON public.user_prefs TO service_role;
GRANT UPDATE ON public.user_prefs TO service_role;
GRANT DELETE ON public.user_sessions TO app_user;
GRANT INSERT ON public.user_sessions TO app_user;
GRANT SELECT ON public.user_sessions TO app_user;
GRANT UPDATE ON public.user_sessions TO app_user;
GRANT DELETE ON public.user_sessions TO service_role;
GRANT INSERT ON public.user_sessions TO service_role;
GRANT MAINTAIN ON public.user_sessions TO service_role;
GRANT REFERENCES ON public.user_sessions TO service_role;
GRANT SELECT ON public.user_sessions TO service_role;
GRANT TRIGGER ON public.user_sessions TO service_role;
GRANT TRUNCATE ON public.user_sessions TO service_role;
GRANT UPDATE ON public.user_sessions TO service_role;
GRANT DELETE ON public.users TO app_user;
GRANT INSERT ON public.users TO app_user;
GRANT SELECT ON public.users TO app_user;
GRANT UPDATE ON public.users TO app_user;
GRANT DELETE ON public.users TO service_role;
GRANT INSERT ON public.users TO service_role;
GRANT MAINTAIN ON public.users TO service_role;
GRANT REFERENCES ON public.users TO service_role;
GRANT SELECT ON public.users TO service_role;
GRANT TRIGGER ON public.users TO service_role;
GRANT TRUNCATE ON public.users TO service_role;
GRANT UPDATE ON public.users TO service_role;
GRANT DELETE ON public.workflow_runs TO app_user;
GRANT INSERT ON public.workflow_runs TO app_user;
GRANT SELECT ON public.workflow_runs TO app_user;
GRANT UPDATE ON public.workflow_runs TO app_user;
GRANT DELETE ON public.workflow_runs TO service_role;
GRANT INSERT ON public.workflow_runs TO service_role;
GRANT MAINTAIN ON public.workflow_runs TO service_role;
GRANT REFERENCES ON public.workflow_runs TO service_role;
GRANT SELECT ON public.workflow_runs TO service_role;
GRANT TRIGGER ON public.workflow_runs TO service_role;
GRANT TRUNCATE ON public.workflow_runs TO service_role;
GRANT UPDATE ON public.workflow_runs TO service_role;

-- ===== setvals =====
SELECT setval('public.funnel_events_id_seq', 132, true);
SELECT setval('public.google_tokens_id_seq', 320, true);
SELECT setval('public.schema_migrations_id_seq', 2, true);
SELECT setval('public.github_connections_id_seq', 1, true);
SELECT setval('public.usage_events_id_seq', 113, true);
SELECT setval('public.billing_events_id_seq', 612, true);
