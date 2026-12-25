-- a10_paid_access_preflight.sql — PREFLIGHT LECTURE SEULE avant PAID_ACCESS_MODE=enforce.
--
-- À exécuter en production, en LECTURE SEULE (SELECT uniquement, aucune écriture, aucune donnée personnelle :
-- seuls des compteurs et des préfixes de 8 caractères d'identifiants d'organisation sont renvoyés).
-- Il reproduit sans l'exécuter le verdict de resolveAccessMode() (lib/subscription-state.ts) sur chaque ligne de
-- `organizations` et liste ce qui BASCULERAIT en lecture seule ou en blocage au passage en `enforce`.
-- Attendu pour une production saine : 0 ligne `BLOQUE`, 0 `LECTURE_SEULE` hors comptes réellement impayés/annulés.
--
-- Les colonnes récentes (past_due_since, cancel_at_period_end, current_period_end, trial_consumed_at, is_internal_qa)
-- sont lues via to_jsonb(o) : la requête s'exécute AUSSI sur un schéma où elles sont absentes (production avant 029/030).
--
-- Limites : ne lit pas l'ancre PAST_DUE_RULE_ACTIVATED_AT (variable d'environnement) ; l'organisation de repli
-- `org_settings` (comptes legacy sans ligne `organizations`) n'est pas couverte (voir la requête 4).
-- Paramètre : la grace est 3 jours par défaut (PAST_DUE_GRACE_DAYS) ; adapter `grace_days` si la variable est posée.

WITH params AS (SELECT 3::int AS grace_days),
norm AS (
  SELECT o.id,
         o.plan,
         o.subscription_status AS raw_status,
         (to_jsonb(o) ->> 'current_period_end')::timestamptz                       AS current_period_end,
         COALESCE((to_jsonb(o) ->> 'cancel_at_period_end')::boolean, false)        AS cancel_at_period_end,
         (to_jsonb(o) ->> 'past_due_since')::timestamptz                           AS past_due_since,
         (NULLIF(btrim(COALESCE(o.stripe_subscription_id, '')), '') IS NOT NULL) AS has_sub,
         (NULLIF(btrim(COALESCE(o.stripe_customer_id, '')), '')     IS NOT NULL) AS has_customer,
         (o.trial_ends_at IS NOT NULL AND o.trial_ends_at > NOW())                AS trial_active,
         ((to_jsonb(o) ->> 'trial_consumed_at') IS NOT NULL)                       AS trial_consumed,
         COALESCE((to_jsonb(o) ->> 'is_internal_qa')::boolean, false)              AS qa
    FROM organizations o
),
status_norm AS (
  -- reproduit normalizeSubscriptionStatus()
  SELECT n.*,
    CASE
      WHEN raw_status = 'pending_billing' THEN CASE WHEN has_sub THEN CASE WHEN trial_active THEN 'trialing' ELSE 'active' END ELSE 'pending_billing' END
      WHEN raw_status IN ('active','past_due','unpaid','paused') THEN
        CASE WHEN has_sub THEN raw_status
             WHEN trial_active AND trial_consumed THEN 'trialing'
             WHEN trial_active THEN 'pending_billing'
             WHEN has_customer THEN 'incomplete' ELSE 'none' END
      WHEN raw_status = 'canceled' THEN 'canceled'
      WHEN raw_status = 'trialing' THEN
        CASE WHEN has_sub THEN CASE WHEN trial_active THEN 'trialing' ELSE 'active' END
             WHEN NOT trial_consumed THEN 'pending_billing'
             WHEN trial_active THEN 'trialing'
             WHEN has_customer THEN 'incomplete' ELSE 'none' END
      WHEN raw_status = 'incomplete' THEN CASE WHEN has_customer THEN 'incomplete' ELSE 'none' END
      WHEN has_customer THEN 'incomplete' ELSE 'none'
    END AS status
  FROM norm n
),
verdict AS (
  -- reproduit resolveAccessMode()
  SELECT s.*, p.grace_days,
    CASE
      WHEN s.qa THEN 'COMPLET'
      WHEN s.status IN ('active','trialing') AND s.cancel_at_period_end AND s.current_period_end IS NOT NULL AND s.current_period_end <= NOW() THEN 'LECTURE_SEULE'
      WHEN s.status IN ('active','trialing') THEN 'COMPLET'
      WHEN s.status = 'canceled' AND s.current_period_end IS NOT NULL AND s.current_period_end > NOW() THEN 'COMPLET'
      WHEN s.status = 'canceled' AND s.current_period_end IS NULL THEN 'GRACE_FIN_INCONNUE'  -- complet 14 j (CANCELED_UNKNOWN_END_GRACE_DAYS) depuis PAST_DUE_RULE_ACTIVATED_AT, puis lecture seule
      WHEN s.status = 'canceled' THEN 'LECTURE_SEULE'
      WHEN s.status = 'past_due' AND COALESCE(s.past_due_since, NOW()) + make_interval(days => p.grace_days) > NOW() THEN 'COMPLET'
      WHEN s.status = 'past_due' THEN 'LECTURE_SEULE'
      WHEN s.status IN ('unpaid','paused') THEN 'LECTURE_SEULE'
      ELSE 'BLOQUE'
    END AS acces
  FROM status_norm s CROSS JOIN params p
)
-- 1+2. Répartition (compteurs) puis détail des organisations qui ne seraient PAS en accès complet (préfixe d'id seulement)
SELECT 'repartition' AS kind, acces, status AS statut_normalise, raw_status AS statut_brut, plan, COUNT(*)::text AS valeur
  FROM verdict GROUP BY acces, status, raw_status, plan
UNION ALL
SELECT 'detail', acces, status, raw_status, plan,
       left(id::text, 8) || CASE WHEN current_period_end IS NULL THEN ' sans_date_periode' ELSE '' END
                         || CASE WHEN raw_status = 'past_due' AND past_due_since IS NULL THEN ' sans_past_due_since' ELSE '' END
  FROM verdict WHERE acces <> 'COMPLET'
ORDER BY 1, 2, 3, 4, 5;

-- 3. États suspects à corriger AVANT enforce (chacun = bascule inattendue d'un client)
--   a) « active » / « past_due » sans stripe_subscription_id  → seraient BLOQUÉS (état impossible normalisé)
SELECT left(id::text, 8) AS org, subscription_status, plan
  FROM organizations
 WHERE subscription_status IN ('active','past_due','unpaid','paused')
   AND NULLIF(btrim(COALESCE(stripe_subscription_id,'')), '') IS NULL;
--   b) canceled sans current_period_end → grace de 14 j depuis l'activation de la regle (PAST_DUE_RULE_ACTIVATED_AT a FIXER), puis lecture seule ;
--      si une date d'annulation fiable existe (Stripe), renseigner current_period_end AVANT enforce
SELECT left(id::text, 8) AS org, plan FROM organizations WHERE subscription_status = 'canceled' AND (to_jsonb(organizations) ->> 'current_period_end') IS NULL;
--   c) past_due sans past_due_since (avant la migration 030) : la grace démarrera à l'application de la migration
SELECT COUNT(*) AS past_due_sans_horodatage FROM organizations
 WHERE subscription_status = 'past_due' AND (to_jsonb(organizations) ->> 'past_due_since') IS NULL;

--   d) trialing : essai en cours (OK), essai echu AVEC souscription (devient active, OK), essai SANS souscription (bloque : 402 + ecran de paiement)
SELECT left(id::text, 8) AS org,
       NULLIF(btrim(COALESCE(stripe_subscription_id,'')), '') IS NOT NULL AS a_souscription,
       trial_ends_at > NOW() AS essai_en_cours,
       (to_jsonb(organizations) ->> 'trial_consumed_at') IS NOT NULL AS essai_stripe_reel
  FROM organizations WHERE subscription_status = 'trialing'
   AND NULLIF(btrim(COALESCE(stripe_subscription_id,'')), '') IS NULL;
--   e) organisation QA interne : toujours COMPLET si is_internal_qa = true (drapeau explicite, jamais deduit du plan/statut)
SELECT left(id::text, 8) AS org, plan, subscription_status, COALESCE((to_jsonb(organizations) ->> 'is_internal_qa')::boolean,false) AS qa
  FROM organizations WHERE plan = 'ultra' AND subscription_status IN ('none','incomplete') OR (to_jsonb(organizations) ->> 'is_internal_qa') = 'true';

-- 4. Comptes legacy hors `organizations` (repli org_settings) : à examiner à part
SELECT COUNT(*) AS org_settings_sans_organisation
  FROM org_settings s
 WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id::text = s.org_id::text);
