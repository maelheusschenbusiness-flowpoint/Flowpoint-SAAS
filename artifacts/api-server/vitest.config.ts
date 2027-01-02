import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  resolve: {
    alias: {
      // Workspace packages — resolves to source so oxc can transform them
      "@workspace/db":      resolve(__dirname, "../../lib/db/src/index.ts"),
      "@workspace/api-zod": resolve(__dirname, "../../lib/api-zod/src/index.ts"),
    },
  },
  test: {
    // crmIntegration n'est vendable que si HubSpot est configure (plans.ts isHubspotConfigured) : les tests de
    // catalogue supposent la configuration de production complete.
    env: {
      HUBSPOT_CLIENT_ID: "test-client-id",
      HUBSPOT_CLIENT_SECRET: "test-client-secret",
      CRM_TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
    },
    // Run only files that are self-contained (pure functions / no live DB required)
    include: [
      // Portage du contrat Render TEST : aucun accès distant.
      "src/lib/url-base.test.ts",
      "src/lib/render-test-config.test.ts",
      "src/services/garde-cible-base.test.ts",
      "src/services/db-startup-attestation.test.ts",
      "src/services/render-test-startup.test.ts",
      "src/tests/render-test-startup-contract.test.ts",
      // Lot 3b securite : checkout_post_tokens (#602), webhooks Slack/GitHub signes (A2), isolation TEST/LIVE (#311),
      // secret Behavioral sans repli, /admin/test-session ferme en production.
      "src/services/checkout-post-tokens-rls-db.test.ts",
      "src/services/rls-backend-only-classification.test.ts",
      "src/services/inbound-webhook-signature.test.ts",
      "src/lib/security-lot3b.test.ts",
      "src/routes/security-test-session.test.ts",
      "src/services/stripe-factory.test.ts",
      "src/routes/stripe-webhook-secret-test-seul.test.ts",
      "src/routes/stripe-webhook-signature.test.ts",
      "src/routes/stripe-webhook-unsigned-containment.test.ts",
      // Lot 4 — inscription a quatre champs, langue, e-mails localises.
      "src/lib/default-language.test.ts",
      "src/lib/request-language.test.ts",
      "src/services/signup-language.test.ts",
      "src/services/signup-language-db.test.ts",
      "src/services/email-localization.test.ts",
      "src/services/email-copy.test.ts",
      "src/services/mailer-nodemailer10.test.ts",
      "src/services/mailer-lot4-localise.test.ts",
      "src/services/mailer-ci-no-real-send.test.ts",
      "src/tests/signup-4-champs-db.test.ts",
      "src/tests/signup-preregister-sans-compte-db.test.ts",
      "src/tests/tunnel-inscription-anglais-themes.test.ts",
      "src/tests/signin-session-restore-regressions.test.ts",
      "src/tests/funnel-language-continuity.test.ts",
      "src/routes/billing-verify-plan-guard.test.ts",
      // GBP : Business Information API, pagination, erreurs typees, mapping google_locations.
      "src/services/google-service-gbp.test.ts",
      // AI GBP Posting : tables, publication reelle (jamais simulee), isolation, generation.
      "src/services/gbp-posting-tables-db.test.ts",
      "src/services/keyword-domination.test.ts",
      "src/services/organic-campaign-tracker.test.ts",
      "src/services/technical-seo-fix-verification.test.ts",
      "src/routes/technical-seo-fix-verification.test.ts",
      "src/routes/organic-campaign-tracker.test.ts",
      "src/services/agency-portfolio-priorities.test.ts",
      "src/routes/agency-portfolio-priorities.test.ts",
      "src/services/seo-change-impact.test.ts",
      "src/routes/seo-change-impact.test.ts",
       "src/routes/keyword-domination-postgres.test.ts",
      "src/services/keyword-engine-sync.test.ts",
      "src/services/global-monitoring.test.ts",
       "src/services/global-monitoring-postgres.test.ts",
      "src/services/content-decay-strategy.test.ts",
      "src/routes/gbp-performance-postgres.test.ts",
      "src/services/monitor-cron.test.ts",
      "src/services/forecasting-service.test.ts",
      "src/services/market-intel-service.test.ts",
      "src/services/backlink-intel.test.ts",
      "src/routes/sla-addon-gate.test.ts",
      "src/routes/betterstack-sla-route.test.ts",
      // C-16 : sonde de monitor a DNS epingle (anti-rebinding, 08/11/2026).
      "src/services/monitor-ssrf-pinned.test.ts",
      "src/services/competitor-ssrf.test.ts",
      "src/services/executive-report-facts.test.ts",
      "src/routes/agency-packs.test.ts",
      "src/services/crm-service.test.ts",
      "src/routes/crm-readiness.test.ts",
       "src/routes/agency-packs-postgres.test.ts",
      "src/services/local-maps-summary.test.ts",
      "src/services/local-heatmap-grid.test.ts",
      "src/services/gbp-posting-publish.test.ts",
       "src/services/gbp-posting-generation.test.ts",
       "src/services/local-presence-optimizer.test.ts",
       "src/services/local-landing-opportunities.test.ts",
       "src/routes/local-landing-opportunities.test.ts",
      "src/routes/gbp-posts.test.ts",
      // Garde reelle plan Pro/Ultra + add-on aiGbpPosting (402 / 403 / 200) et planificateur
      "src/routes/gbp-posts-addon-gate.test.ts",
      "src/routes/gbp-posts-org-isolation.test.ts",
      "src/routes/gbp-posts-lifecycle-postgres.test.ts",
      // SSO Enterprise : SAML 2.0 SP complet contre un IdP local (PostgreSQL reel, signatures XML reelles)
      "src/routes/sso-saml-postgres.test.ts",
      "src/services/gbp-posting-generation.test.ts",
      "src/services/gbp-posting-publish.test.ts",
      "src/services/gbp-publish-honesty.test.ts",
      "src/routes/reports-ai-executive.test.ts",
      "src/services/executive-report-facts.test.ts",
      "src/tests/executive-report-ui.test.ts",
      // F3 : boutons _fpMQ interpoles, traductions EN/ES completes, incoherences residuelles des panneaux.
      "src/tests/f3-dashboard-final-fixes.test.ts",
      // Catalogue commercial cible : 8 sections / 32 cartes, prix, statuts, plans, packs regroupés, garde de prix (anti-régression).
      "src/tests/catalog-32-cards.test.ts",
      "src/tests/gbp-posting-ui-lifecycle.test.ts",
      "src/tests/stripe-webhook-addon-checkout-guard.test.ts",
      "src/routes/gbp-posts-org-isolation.test.ts",
      "src/lib/ids.test.ts",
       "src/services/conversion-opportunity-engine.test.ts",
       "src/routes/conversion-opportunity-engine.test.ts",
      // Conversion B — fp_lid attribution
      "src/tests/conversion-b-fp-lid.test.ts",
      // AI Lab — emission des jalons de conversion (signup, checkout, trial, paid).
      "src/tests/ai-lab-conversion-emitters.test.ts",
      // Les handlers eux-memes : prouve que quelqu un appelle l emetteur.
      "src/tests/ai-lab-conversion-handlers.test.ts",
      // File durable des jalons Conversion B : service endormi (21/10/2026).
      "src/lib/conversion-outbox-db.test.ts",
      "src/routes/conversion-b-funnel-route-db.test.ts",
      "src/tests/funnel-tracking-inscription.test.ts",
      // Croissance — faits commerciaux par jour ouvre (clients, essais, MRR).
      "src/tests/growth-facts.test.ts",
      // Conversion A — funnel fixes
      // Politique fail-closed des appels payants DataForSEO (17/10/2026).
      "src/routes/advanced-seo-lab.test.ts",
      "src/services/betterstack-tenancy-db.test.ts",
      // Gardes de creation, migration autonome, non-regression du natif.
      "src/services/betterstack-creation-guards-db.test.ts",
      "src/lib/logger-redaction.test.ts",
      "src/lib/logger-pii.test.ts",
      "src/lib/carry-params.test.ts",
      // file-validation : noms Windows, troncature avec extension, « . »/« .. », MIME en majuscules,
      // noms sans extension (« pdf » n'est pas un PDF).
      "src/lib/file-validation.test.ts",
      "src/lib/file-validation-corrections.test.ts",
      "src/services/funnel-events.test.ts",
      "src/services/funnel-transactionnel-db.test.ts",
      // Reconciliation des migrations Test-Replit -> Flowpoint (029+) : base simulant la production,
      // aucune perte, rejeu, retour arriere, doublons owner_email, numerotation, schema reel de production.
      "src/services/reconcile-migrations-db.test.ts",
      "src/services/migrations-numbering.test.ts",
      "src/services/prod-schema-compat-db.test.ts",
      "src/tests/checkout-payment-echec-mesure.test.ts",
      // Attribution fine Instagram (UTM) : route, webhook, agregats admin.
      "src/routes/attribution-utm-db.test.ts",
      // Migration 020 au demarrage + reponses d echec distinctes (HTTP 500 du 29/10).
      "src/services/funnel-events-schema-utm.test.ts",
      "src/routes/attribution-erreurs.test.ts",
      "src/tests/attribution-utm-webhook.test.ts",
      "src/middlewares/rate-limit-public-checkout.test.ts",
      "src/middlewares/csrf-cors-origin.test.ts",
      "src/tests/conversion-a-funnel-guards.test.ts",
      "src/lib/startup-retry.test.ts",
      "src/startup-bootstrap.test.ts",
      "src/tests/pdf_white_label.test.ts",
      // C-04 : garde d'ecriture par defaut + inventaire des routes non-GET.
      "src/tests/write-role-guard.test.ts",
      "src/tests/write-role-inventory.test.ts",
      "src/tests/session_restore_precedence.test.ts",
      "src/tests/signup-session-dashboard-refresh.test.ts",
      // P0 anti-double-facturation : un checkout = un abonnement.
      // Tables pre-compte : RLS forcee sans policy, et pourquoi rien ne casse (18/10/2026).
      // Garde de cible : un service ne modifie que la base qu'il declare (18/10/2026).
      // Fuite reelle d'un identifiant dans le journal de la garde (18/10/2026).
      // Ordre du durcissement RLS au demarrage, mesure sur base neuve (18/10/2026).
      // ALTER sur une table que rien ne cree — defaut mesure le 18/10/2026.
      // Mesure du tunnel commercial (18/10/2026).
      // File durable des jalons Conversion B : service endormi (21/10/2026).
      "src/lib/conversion-outbox-db.test.ts",
      // Enumeration de comptes sur login-request (18/10/2026).
      // C-07 — OAuth : state lie au cookie, e-mail verifie, nonce Apple.
      "src/routes/oauth-login-security.test.ts",
      "src/routes/login-request-behavior.test.ts",
      // Mesure du tunnel posee sur la page d'inscription (18/10/2026).
      // Verification TLS : racine Supabase epinglee, verification active (18/10/2026).
      "../../lib/db/src/ssl-supabase.test.ts",
      // Taille du pool face au plafond du pooler Supabase (18/10/2026).
      "../../lib/db/src/pool-taille.test.ts",
      "src/services/ai-economy.test.ts",
      "src/services/ai-engine.credit-calc.test.ts",
      "src/services/ai-economy-db.test.ts",
      "src/services/ai-usage-tracking-db.test.ts",
      "src/services/ai-usage-failclosed.test.ts",
      "src/services/ai-rls-isolation-db.test.ts",
      // Le contournement d'authentification de developpement exige une intention (17/10/2026).
      // C-15 : garde-fous de configuration de securite au demarrage (08/11/2026).
      "src/middlewares/requireAuth-dev-bypass.test.ts",
      "src/services/url-fetcher-plages-speciales.test.ts",
      // Garde statique RLS : aucun nouvel acces pool.* dans routes/middlewares hors baseline versionnee.
      "src/tests/pool-access-guard.test.ts",
      // Lot 3 : tentatives d'attaque reelles (cookies forges/expires, CSRF, CORS, role lecteur).
      "src/tests/security-attaques-lot3-db.test.ts",
      "src/lib/security-config.test.ts",
      // C-14 + P1 : masquage central des secrets, e-mails et telephones dans les journaux.
      "src/lib/logger-redaction.test.ts",
      // #443 / #449 / #460 / #468 : parametres de requete entiers lus strictement et bornes.
      "src/lib/query-params.test.ts",
      "src/routes/activity-pagination.test.ts",
      "src/routes/gsc-query-params.test.ts",
      "src/routes/missions-pagination.test.ts",
      // C-06 : X-Forwarded-For forge et limiteurs de debit.
      "src/middlewares/rate-limit-xff-spoof.test.ts",
      // C-09 / C-13 : comparaison en temps constant + jeton en query limite au SSE (08/11/2026).
      "src/middlewares/auth-token-hardening.test.ts",
      "src/routes/ai-classifier.test.ts",
      "src/routes/ai-chat-failclosed.test.ts",
      "src/routes/ai-chat-ratelimit.test.ts",
      "src/routes/ai-lock-lifecycle.test.ts",
      "src/routes/ai-confirmation-preview.test.ts",
      "src/routes/ai-recommendations-localization.test.ts",
      "src/agent/tool-executor-user-text.test.ts",
      "src/services/ai-attachments.test.ts",
      "src/services/ai-attachments-db.test.ts",
      "src/services/ai-attachment-parser.test.ts",
      "src/services/ai-attachment-parser-db.test.ts",
      "src/services/ai-multimodal.test.ts",
      "src/routes/ai-chat-attachments.test.ts",
      "src/routes/team-files.test.ts",
      "src/services/ga4-connection-status.test.ts",
      "src/routes/overview.test.ts",
      "src/routes/growth-objectives.test.ts",
      "src/services/ensure-stripe-customer.test.ts",
      "src/agent/ai-tool-gate.test.ts",
      "src/lib/plans.test.ts",
      // Catalogue d'add-ons : test bloquant contre addon-catalog.reference.json
      "src/lib/addon-catalog-reference.test.ts",
      "src/lib/hubspot-sale-gate.test.ts",
      // aiWorkspaceLaunch retire (24/11/2026) : 410 ADDON_REMOVED sur add-on et routes residuelles, assistant retire
      "src/routes/addon-ai-workspace-launch-removed.test.ts",
      // Droits acquis : keywordDomination Ultra conserve pour les organisations anterieures a la matrice
      "src/lib/addon-grandfathering.test.ts",
      // Groupe C SEO : Keyword Domination, Advanced SEO Lab, Backlink Intelligence (parametres obligatoires, quota rembourse, 503 sans donnee)
      "src/services/keyword-domination.test.ts",
      "src/lib/effective-retention.test.ts",
      // D-07 : declencheurs automatiques reels (Zapier/Make/webhooks) — portes depuis Test-Replit.
      "src/services/automation-triggers.test.ts",
      "src/routes/advanced-seo-lab.test.ts",
      "src/routes/seo-required-params.test.ts",
      "src/services/dataforseo-backlinks.test.ts",
      "src/services/backlink-intel.test.ts",
      "src/services/keyword-engine-sync.test.ts",
      "src/services/market-report-i18n.test.ts",
      // Affichage « Inclus ✓ » du droit acquis keywordDomination (annonce serveur + deux copies de dashboard.js)
      "src/tests/addon-grandfathered-included-ui.test.ts",
      "src/tests/background-jobs-switch.test.ts",
      // Coherence des surfaces commerciales des add-ons : dashboard Billing, pricing.html, devis / panier, /api/plans/catalog
      "src/tests/addon-surfaces-coherence.test.ts",
      "src/tests/seo-data-panels.test.ts",
      // Lot 1 add-ons : garde prix LIVE (add-on invisible et non achetable sans variable de prix)
      "src/lib/addon-price-gate.test.ts",
      // Separation stricte des prix Stripe TEST / LIVE : chaque add-on facture et chaque plan
      "src/lib/stripe-test-live-separation.test.ts",
      "src/lib/addon-test-price-overrides.test.ts",
      "src/lib/addon-market-intelligence-test-price.test.ts",
      // gsc_keyword_data creee hors du bloc v3 (absente de la production)
      "src/services/gsc-keyword-data-schema-db.test.ts",
      // gsc_page_data creee hors du bloc v3 (absente de la production)
      "src/services/gsc-page-data-schema-db.test.ts",
      // gsc_page_data creee hors du bloc v3 (absente de la production) + synchro 56 jours
      "src/services/gsc-page-data-schema.test.ts",
      // Local Domination Maps : local_opportunities / local_visibility_scores (absentes)
      "src/services/local-maps-tables-db.test.ts",
      // Behavioral AI / AI CRO / Revenue Leak : tables, ingestion par jeton de site, analyses
      "src/routes/behavioral-chain-db.test.ts",
      "src/tests/revenue-leak-attribution-ui.test.ts",
      "src/tests/behavioral-dashboard-i18n.test.ts",
      "src/routes/behavioral-snippet.test.ts",
      "src/routes/cro-recommendation-state.test.ts",
      "src/routes/revenue-leak-ga4.test.ts",
      "src/routes/revenue-leak-ownership.test.ts",
      "src/services/behavioral-service.test.ts",
      "src/services/behavioral-session-id.test.ts",
      "src/services/behavioral-session-auth.test.ts",
      "src/routes/behavioral-access.test.ts",
      "src/middlewares/plangate-addon-entitlement.test.ts",
      "src/services/conversion-observations.test.ts",
      "src/services/cro-service.test.ts",
      "src/services/revenue-leak-attribution.test.ts",
      // CRM Integrations : OAuth HubSpot chiffre, synchronisation, webhooks, tables CRM
      "src/services/crm-tables-db.test.ts",
      "src/services/crm/crm-hubspot.test.ts",
      "src/services/crm/crm-addon-cancel.test.ts",
      "src/services/crm-service.test.ts",
      "src/routes/crm-readiness.test.ts",
      // Market Intelligence : ai_market_reports (absente) + generation de rapport
      "src/services/market-intel-tables-db.test.ts",
      "src/services/market-intel-service.test.ts",
      "src/services/market-intel-window.test.ts",
      "src/routes/market-intelligence-routes.test.ts",
      // [lot1:organicCampaignTracker]
      "src/routes/organic-campaign-tracker.test.ts",
      "src/services/organic-campaign-tracker.test.ts",
      "src/lib/addon-organic-campaign-tracker-gate.test.ts",

      // [lot1:technicalSeoFixVerification]
      "src/routes/technical-seo-fix-verification.test.ts",
      "src/services/technical-seo-fix-verification.test.ts",
      "src/lib/addon-technical-seo-fix-verification-gate.test.ts",

      // [lot1:seoChangeImpact]
      "src/routes/seo-change-impact.test.ts",
      "src/services/seo-change-impact.test.ts",
      "src/lib/addon-seo-change-impact-gate.test.ts",

      // [lot1:conversionOpportunityEngine]
      "src/routes/conversion-opportunity-engine.test.ts",
      "src/services/conversion-opportunity-engine.test.ts",
      "src/lib/addon-conversion-opportunity-engine-gate.test.ts",
      // Lot 2 add-ons : garde prix
      "src/lib/addon-price-gate-lot2.test.ts",
      // [lot2:agencyPortfolioPriorities]
      "src/routes/agency-portfolio-priorities.test.ts",
      "src/routes/agency-portfolio-priorities.db.test.ts",
      "src/services/agency-portfolio-priorities.test.ts",
      "src/lib/addon-agency-portfolio-priorities-gate.test.ts",

      // [lot2:localLandingOpportunities]
      "src/routes/local-landing-opportunities.test.ts",
      "src/services/local-landing-opportunities.test.ts",
      "src/lib/addon-local-landing-opportunities-gate.test.ts",

      // [lot2:localPresenceOptimizer]
      "src/routes/local-presence-optimizer.test.ts",
      "src/services/local-presence-optimizer.test.ts",
      "src/lib/addon-local-presence-optimizer-gate.test.ts",

      // [lot2:gbpPerformanceLeads]
      "src/routes/gbp-performance.test.ts",
      "src/routes/gbp-performance-postgres.test.ts",
      "src/services/gbp-performance-addon.test.ts",
      "src/services/gbp-performance-api.test.ts",
      "src/lib/addon-gbp-performance-leads-gate.test.ts",

      // [portage:seoContentDecayRadar]
      "src/routes/seo-content-decay-radar.test.ts",
      "src/services/content-decay.test.ts",
      "src/services/content-decay-strategy.test.ts",
      "src/lib/addon-seo-content-decay-radar-gate.test.ts",
      // [beta2:aiContentStrategist]
      "src/routes/content-strategist.db.test.ts",
      "src/services/content-strategist.test.ts",
      "src/tests/ai-content-strategist-ui.test.ts",
      "src/services/billing-quote.test.ts",
      "src/services/billing-schedule.test.ts",
      "src/routes/white-label.test.ts",
      "src/services/addons-provisioning.test.ts",
      "src/routes/stripe-webhook-addon-reconcile.test.ts",
      "src/services/google-oauth-scopes.test.ts",
      "src/services/monitor-addon-quota.test.ts",
      "src/routes/addon-activate-quantity.test.ts",
      "src/routes/gsc-site-ownership.test.ts",
      "src/services/gsc-sync-ownership.test.ts",
      "src/services/gsc-search-analytics-pagination.test.ts",
      // AI Forecasting — stored forecast summary (growth sign, stale rows; PR #496)
      "src/services/forecasting-service.test.ts", "src/routes/forecast.test.ts", "src/tests/forecast-addon-panel.test.ts",
      // Lot V1 : panneaux IA & analytics (droits add-on, site actif, etats honnetes)
      "src/tests/ai-analytics-panels-v1.test.ts",
      // Revenue Leak : aucune requete /api/revenue-leak tant que les droits sont inconnus ou l'add-on inactif (402).
      "src/tests/revenue-leak-addon-gate.test.ts",
      "src/services/ga4-property-discovery.test.ts",
      "src/routes/chat-notifications.test.ts",
      "src/routes/team-chat-reliability.test.ts",
      "src/routes/addon-only-checkout.test.ts",
      // #649 : webhook signé, convergence et isolement sur PostgreSQL réel.
      "src/routes/stripe-webhook-standalone-addon-db.test.ts",
      "src/routes/onboarding.test.ts",
      "src/routes/billing-period-end.test.ts",
      "src/routes/team-invite-accept.test.ts",
      "src/services/seat-entitlement.test.ts",
      "src/routes/team-seat-gate.test.ts",
      "src/routes/team-list-owner.test.ts",
      "src/routes/monitors-delete.test.ts",
       "src/routes/team-member-removal-security.test.ts",
      // Account deletion — early session revocation (preKillSessions) patch
      "src/services/account-deletion-session-kill.test.ts",
      "src/tests/cross_tenant_rbac_sso.test.ts",
      // Cles API fp_pub_/fp_sec_ : roles, organisations, journaux, revocation, interrupteur (23/10/2026).
      "src/tests/security-api-keys-db.test.ts",
      // Phase 7 — analyze_url SSRF IPv6 + IPv4 classification
      "src/services/url-fetcher-ipv6.test.ts",
      "src/services/url-fetcher-ipv4.test.ts",
      // Task #592 — AI engine CR fixes regression suite
      "src/tests/ai-engine.test.ts",
      // Task #592 item #11 — multi-tenant mission isolation
      "src/tests/ai-multitenant.test.ts",
      // Task #608 — AI engine maturity: FP_NAV leak, scope discipline, HYBRID tools, analyze_site
      "src/agent/nav-sanitize.test.ts",
      "src/routes/ai-intent-tools.test.ts",
      "src/services/site-crawler.test.ts",
      // P0 — GET /api/me entitlement fail-closed on unavailable billing data
      "src/routes/me-entitlement.test.ts",
      // Add-on entitlement: plan inclusion + org_addons gate logic
      "src/routes/addon-entitlement.test.ts",
      "src/routes/permissions-enterprise-gate.test.ts",
      "src/routes/permissions-roles-validation.test.ts",
      "src/services/role-permissions.test.ts",
      "src/services/permissions-roles-db.test.ts",
      // P0 — quantity add-on entitlement expansion + idempotency + deactivation race guard
      "src/routes/addon-entitlement-quantity.test.ts",
      // P0-B — addon-stripe-sync independent subscription certification (21 cases + 5 invariants)
      "src/services/addon-stripe-sync.test.ts",
      // P0 — addon lifecycle guards: coming_soon, removed, plan-restricted
      // P0/P1 — streak owner vs member isolation
      "src/routes/streak-owner-member.test.ts",
      // PATCH /me/prefs — persistence without settings, SQL failures not hidden
      "src/routes/me-prefs-db.test.ts",
      // Canonical activity-day source, identity, and timezone-safe streak semantics
      "src/services/activity-streak.test.ts",
      // Canonical user_id/org_id session contract and legacy-session policy
      "src/services/session-identity-canonical.test.ts",
      // Task #628 — Activity real aggregates: pagination contract + per-member counts/streaks
      "src/routes/activity-pagination.test.ts",
      "src/routes/team-aggregates.test.ts",
      // Task #628 — Local SEO: Review Intelligence canonical entitlement +
      // ranking-history result counts / usage contract
      "src/routes/local-seo-entitlement.test.ts",
       "src/routes/local-seo-rankings-route.test.ts",
      // Local Domination Maps — heatmap scan (grid, scan claim/quota/unavailable, summary, GBP recommendations, routes)
      "src/services/local-heatmap-grid.test.ts",
      "src/services/local-maps-scan.test.ts",
      "src/services/local-maps-summary.test.ts",
      "src/services/local-maps-recommendations.test.ts",
      "src/routes/local-maps-heatmap-route.test.ts",
      // Task #628 — Agency Lab / client-mode backend reliability: SQL/schema
      // failures surface (no silent empty arrays), genuine empty states preserved.
      "src/services/client-mode-service.test.ts",
      // Reactivation service: 14 cases covering Stripe idempotency, plan prices, concurrency
      "src/tests/reactivate-subscription.test.ts",
      // P0 billing legacy mapping: A-G (legacy customer reuse, trial gate, webhook sub ID)
      "src/tests/billing-legacy-customer.test.ts",
      // P0 pre-register customer reuse + trial anchor: Tests A-F
      "src/tests/billing-preregister-customer.test.ts",
      // P0 admin purge — SAVEPOINT fix + 7 regression tests
      "src/tests/admin-purge-all-clients.test.ts",
      "src/tests/billing-checkout-session-dedup.test.ts",
       "src/tests/seller-attribution.test.ts",
       "src/tests/seller-financial-ledger.test.ts",
      // Seller admin: scoped SELLER_ADMIN_KEY, canonical fp_ref link, exact list totals
      "src/tests/seller-admin-routes.test.ts",
      "src/tests/sso-frontend-honesty.test.ts",
      "src/tests/diagnostics-platform-admin.test.ts",
      "src/tests/seller-list-totals.db.test.ts",
      // P0 fixes: org_members legacy + email-as-UUID guard
      "src/tests/p0-org-members-legacy.test.ts",
      "src/tests/p0-email-uuid-guard.test.ts",
      // Resubscription: existing org → canceled sub → same customer invariant
      "src/tests/billing-resubscription-same-customer.test.ts",
      // Browser account isolation + dashboard/Stripe reactivation source contracts
      "src/tests/session-dashboard-billing-reactivation.test.ts",
       "src/tests/dashboard-plan-notification.test.ts",
      // finalize-checkout Path C: PI/SI metadata pre_register_token recovery
      "src/tests/finalize-checkout-path-c.test.ts",
      // P0 2026-09-15: a valid signup token wins over a stale browser session
      "src/tests/signup-token-over-stale-session.test.ts",
      "src/tests/onboarding-frontend.test.ts",
      // Smart billing upgrade routing: server-side reactivation vs Checkout
      "src/tests/billing-upgrade-reactivation.test.ts",
      // Checkout abandonné — gardes contre les mutations prématurées
      "src/tests/checkout-abandon-guards.test.ts",
      "src/tests/public-pages-fpsource.test.ts",
      "src/services/stripe-factory-securite.test.ts",
      "src/lib/addon-masquage-temporaire.test.ts",
      "src/routes/integrations-connections-guard.test.ts",
      // Lot V3 : webhooks avances (garde + SSRF), roles systeme, honnetete des panneaux (deux dashboard.js).
      "src/routes/v3-webhooks-guard.test.ts",
      "src/services/permissions-roles-system.test.ts",
      // automation_integrations.provider NOT NULL sans defaut : INSERT explicite + DEFAULT additif
      "src/services/integrations-provider-db.test.ts",
      "src/tests/auth-login-verify-stripe-mode.test.ts",
      // P0 webhook race: customer.subscription.* before finalize-checkout commits the UUID org
      "src/tests/stripe-webhook-pending-activation.test.ts",
      // Livraison Stripe : signature reelle, cinq familles d'evenements, rejeu,
      // separation live/test et exemption des webhooks du compteur global
      "src/tests/stripe-webhook-delivery.test.ts",
      // Prevision : requete d historique GSC (colonne date TEXT) et jour ISO.
      "src/services/forecasting-generate-sql.test.ts",
      // Groupe D : CRM Hub, Global Monitoring, SLA Monitoring.
      "src/tests/crm-hub-ui.test.ts",
      // Lot V4 : garde d'acces des panneaux d'add-ons, cache d'ecriture, etats honnetes (deux copies de dashboard.js).
      "src/tests/v4-addon-panels-ui.test.ts",
      "src/services/sla-compliance.test.ts",
      "src/services/global-monitoring.test.ts",
      "src/services/global-monitoring-postgres.test.ts",
      "src/services/betterstack-service-tenancy.test.ts",
      "src/services/betterstack-tenancy-db.test.ts",
      "src/services/betterstack-creation-guards-db.test.ts",
      // Add-ons Global Monitoring + SLA Monitoring : achat, activation, droits, isolation, annulation (PG réel + faux contrat Better Stack).
      "src/services/betterstack-addons-db.test.ts",
      "src/services/sla-targets-db.test.ts",
      "src/routes/betterstack-sla-route.test.ts",
      "src/routes/sla-addon-gate.test.ts",
      "src/routes/monitors-create-uptime-honest.test.ts",
      "src/tests/monitoring-agency-frontend-honesty.test.ts",
      // Groupe D : Agency Reporting Packs.
      "src/routes/agency-packs.test.ts",
      "src/routes/agency-portal.test.ts",
      "src/routes/agency-packs-postgres.test.ts",
      "src/routes/reporting-addons-e2e-postgres.test.ts",
      "src/services/agency-reporting.test.ts",
      "src/services/agency-report-scheduler.test.ts",
      "src/services/pdf-agency-report.test.ts",
      // Advanced Webhooks : client sortant anti-SSRF / DNS rebinding / redirections.
      "src/lib/safe-outbound-fetch.test.ts",
      // Optimisation PostgreSQL (portage #614 / #616 / #620 / #621) : cron echelonne et garde,
      // reclamation atomique des moniteurs, sonde perimee, bail IA distribue, metriques du pool,
      // billing sans connexion retenue pendant Stripe.
      "src/lib/guarded-interval.test.ts",
      "src/services/pool-monitor.test.ts",
      "src/services/monitor-cron.test.ts",
      "src/tests/pg-pooler-compat.test.ts",
      "src/services/pg-pool-optimization-db.test.ts",
      "src/services/organizations-rls-policy-db.test.ts",
      "src/services/rls-isolation-generic-db.test.ts",
      "src/services/init-rls-coverage-policies-db.test.ts",
      "src/agent/agent-rls-db.test.ts",
      "src/lib/rls-mode.test.ts",
      "src/services/users-rls-policy-db.test.ts",
      "src/routes/team-me-security-rls-db.test.ts",
      "src/services/rls-mig-misc-db.test.ts",
      "src/services/rls-isolation-security-db.test.ts",
      "src/routes/connectors-isolation-db.test.ts",
      // Lot RLS Google / GSC / GA4 / Local Maps / SEO local / keyword-engine : isolation sur base reelle sous app_user.
      "src/routes/google-lot-rls-db.test.ts",
      "src/services/withorgdb-connection-reuse-db.test.ts",
      "src/lib/keyword-limit.test.ts",
      "src/services/pg-pool-concurrency-db.test.ts",
      "src/services/monitor-stale-probe-db.test.ts",
      "src/services/monitor-frequency-db.test.ts",
      "src/services/billing-pool-release-db.test.ts",
      // LOT 2 — integrite de la facturation (port de Test-Replit, avec le code qu'ils couvrent)
      "src/routes/billing-verify-ownership.test.ts",
      "src/routes/checkout-single-subscription.test.ts",
      "src/routes/stripe-subscription-lifecycle-db.test.ts",
      "src/routes/stripe-webhook-ai-cart-db.test.ts",
      "src/routes/stripe-webhook-ai-credits-db.test.ts",
      "src/routes/stripe-webhook-ai-refunds-db.test.ts",
      "src/routes/stripe-webhook-ordering-db.test.ts",
      "src/routes/stripe-webhook-past-due-db.test.ts",
      // Lot 2b : acces payant / lecture seule (PAID_ACCESS_MODE=off|report|enforce) — logique pure, middleware sur PostgreSQL reel, matrice des routes
      "src/lib/access-mode.test.ts",
      "src/lib/paid-access-mode.test.ts",
      "src/middlewares/requirePaidAccess-db.test.ts",
      "src/middlewares/read-only-access-db.test.ts",
      "src/middlewares/read-only-integration-matrix.test.ts",
      "src/middlewares/planGate-subscription-status-db.test.ts",
      "src/middlewares/paid-access-report-db.test.ts",
      "src/middlewares/paid-access-regression-db.test.ts",
      "src/middlewares/paid-access-prod-simulation.test.ts",
      "src/services/billing-verify-guards.test.ts",
      "src/services/canonical-subscription-db.test.ts",
      "src/services/checkout-subscription-claim-db.test.ts",
      "src/services/pending-signup-stripe-customer.test.ts",
      "src/services/signup-activation-concurrency-db.test.ts",
      "src/services/stripe-trial-history.test.ts",
      "src/tests/signup-activation-lock-contract.test.ts",
      "src/tests/trial-subscription-reconcile-db.test.ts",
      "src/tests/trial-subscription-webhook-db.test.ts",
      "src/services/org-data-colonnes-absentes.test.ts",
      // Revue ChatGPT #641 : preuve de paiement exigee avant `active` (identifiant d'abonnement seul insuffisant).
      "src/lib/subscription-state-preuve.test.ts",
      // Facturation collectee a l'etape de paiement (adresse, societe, TVA) : validation, persistance, Customer Stripe simule.
      "src/services/billing-details.test.ts",
      "src/services/billing-details-db.test.ts",
      "src/tests/checkout-billing-front.test.ts",
      "src/tests/certification-test-env-script.test.ts",
      "src/lib/paid-access-enforce-anchor.test.ts",
      "src/middlewares/paid-access-get-side-effects.test.ts",
      "src/services/billing-context-preuve-db.test.ts",
    ],
    environment: "node",
    globals:     false,
    reporters:   ["verbose"],
    // Mock heavy deps that would require a real DB connection
    setupFiles:  ["./src/vitest.setup.ts"],
    // Use the isolated tsconfig so oxc does NOT pick up the composite/references
    // from tsconfig.json (which targets compiled workspace packages, not source).
    // tsconfig.json composite+references must stay intact for tsc project build.
    typecheck: { tsconfig: "./tsconfig.vitest.json" },
  },
});
