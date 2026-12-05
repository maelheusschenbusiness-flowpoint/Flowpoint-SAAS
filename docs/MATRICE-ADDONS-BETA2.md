# Matrice définitive des add-ons — bêta 2.0 (TEST)

Générée le 2026-12-06 depuis `artifacts/api-server/src/lib/addon-catalog.reference.json` (qui reflète `lib/plans.ts`) et les preuves des vérifications de la branche `claude/integration-addons-test`. **Aucun nom, tarif ni droit de forfait n'est modifié par ce document.**

Légende « État fonctionnel » : *Fonctionnel* = comportement testé (tests ciblés + vérification visuelle locale) ; *Partiel* = fonctionne mais une partie dépend d'un fournisseur externe ou reste incomplète ; *Bloqué externe* = tout dépend d'une autorisation/certification externe, protégé (fail-closed) et non commercialisable ; aucune donnée inventée dans aucun cas. « Prix » = prix catalogue ; les add-ons à garde de prix (`PRICE_GATED_ADDONS`) ne sont vendables que si la variable de prix Stripe existe.

AI Workspace Launch est **supprimé définitivement** (statut `removed`, 410) ; `prioritySupport` aussi.

| Clé | Nom | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|
| `monitorsPack10` | +10 Monitors | 9 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `monitorsPack50` | +50 Monitors | 19 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `globalMonitoring` | Global Monitoring | 49 €/mois | coming_soon | — | — | Bloqué externe | Isolation par org, 503 sans Better Stack, aucune métrique inventée ; coming_soon | Moniteur QA Better Stack autorisé |
| `slaMonitoring` | SLA Monitoring Avancé | 19 €/mois | coming_soon | — | — | Partiel | Routes gardées, cibles SLA, dates validées ; coming_soon | Certification Better Stack |
| `advancedSeoLab` | Advanced SEO Lab | 29 €/mois | available | — | pro,ultra | Partiel | Panneau + generate-missions ; paramètres obligatoires, quota réellement appliqué | DataForSEO + GSC |
| `keywordDomination` | Keyword Domination Engine | 39 €/mois | available | pro,ultra | — | Fonctionnel | Panneau + /keywords/domination ; isolation par org, difficulté inconnue explicite | DataForSEO (positions) |
| `backlinkIntelligence` | Backlink Intelligence | 24 €/mois | beta | — | pro,ultra | Bloqué externe | Route/panneau honnêtes, cache 6 h, aucune métrique inventée | DataForSEO |
| `aiContentStrategist` | AI Content Strategist | 34 €/mois | coming_soon | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `seoContentDecayRadar` | SEO Content Decay Radar | 12 €/mois | available | standard,pro,ultra | — | Fonctionnel | Radar + migration gsc_page_data + fenêtre 56 j ; garde de prix | Données GSC réelles |
| `seoChangeImpact` | SEO Change Impact | 15 €/mois | available | standard,pro,ultra | — | Fonctionnel | Comparaison d'audits mesurée | - |
| `agencyPortfolioPriorities` | Agency Portfolio Priorities | 19 €/mois | available | standard,pro,ultra | — | Fonctionnel | Priorités par audit ; clics GSC "—" sans GSC | GSC (clics) |
| `technicalSeoFixVerification` | Technical SEO Fix Verification | 19 €/mois | available | standard,pro,ultra | — | Fonctionnel | Comparaison de deux audits comparables | - |
| `organicCampaignTracker` | Organic Campaign Tracker | 12 €/mois | available | standard,pro,ultra | — | Fonctionnel | Objectifs/évaluation ; état gsc_not_connected | GSC |
| `gbpSlots10` | +10 Emplacements GBP | 19 €/mois | coming_soon | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `gbpPerformanceLeads` | GBP Performance & Leads | 15 €/mois | available | standard,pro,ultra | — | Partiel | Objectifs/alertes ; état connexion requise honnête | Google Business Profile |
| `localLandingOpportunities` | Local Landing Opportunities | 15 €/mois | available | standard,pro,ultra | — | Fonctionnel | Opportunités GSC ; état gsc_not_connected | GSC |
| `aiGbpPosting` | AI GBP Posting | 29 €/mois | coming_soon | — | — | Bloqué externe (UI et serveur prêts) | Calendrier, brouillons, approbation, programmation, annulation OK ; la publication exige l'API Google : fail-closed ; pricing.html « Bientôt disponible » | API Business Profile (quota 0) |
| `reviewIntelligence` | Review Intelligence | 19 €/mois | coming_soon | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `localDominationMaps` | Local Domination Maps | 24 €/mois | available | pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `localPresenceOptimizer` | Local Presence Optimizer | 9 €/mois | available | pro,ultra | — | Fonctionnel | Score et actions sur fiches synchronisées | Synchro Google |
| `aiCro` | AI CRO Strategist | 34 €/mois | beta | pro,ultra | — | Fonctionnel | Recommandations réelles ; données CRO synthétiques supprimées | Fournisseur IA réel (certification) |
| `conversionOpportunityEngine` | Conversion Opportunity Engine | 12 €/mois | available | standard,pro,ultra | — | Fonctionnel | Seuils persistés ; état ga4_not_connected | GA4 |
| `behavioralAI` | Behavioral AI | 34 €/mois | beta | pro,ultra | ultra | Fonctionnel | Snippet consentement+GPC, GET /behavioral/sites, ingestion attestée, insights sous quota ; 34 € cohérent Billing/pricing/devis ; prix Stripe TEST 34,00 € confirmé | Site client réel pour certification |
| `revenueLeak` | Revenue Leak AI | 29 €/mois | beta | pro,ultra | — | Partiel | Opportunités observées OK ; montants seulement avec GA4 | GA4 |
| `abTestingAI` | AB Testing IA | 24 €/mois | coming_soon | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `whiteLabel` | White-Label Exports | 17 €/mois | available | — | standard,pro,ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `agencyPacks` | Agency Reporting Packs | 49 €/mois | coming_soon | — | — | Partiel | Packs, PDF, portail, planification, consolidation ; coming_soon | Envoi e-mail réel non certifié |
| `aiExecutiveReport` | AI Executive Reporting | 24 €/mois | coming_soon | — | — | Partiel (fail-closed sans clé IA) | Route /reports/ai-executive-summary persistée, quotas, PDF ; 422 sans donnée réelle ; 503 sans clé IA | Fournisseur IA ; GA4/GSC pour les mesures |
| `aiForecasting` | AI Forecasting Engine | 39 €/mois | beta | pro,ultra | ultra | Fonctionnel (GSC) | Prévisions GSC ; conversions/revenu avec >=14 j GA4 sinon null ; panneau Ultra ou add-on | GA4 |
| `marketIntelligence` | AI Market Intelligence | 49 €/mois | beta | pro,ultra | — | Fonctionnel | Dashboard + rapports, 503 si panne base, titres localisés | Classements concurrents réels (DataForSEO) |
| `aiWorkflows` | AI Automation Workflows | 34 €/mois | coming_soon | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `extraSeats` | +5 Sièges | 35 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `enterprisePermissions` | Enterprise Permissions | 19 €/mois | available | — | pro,ultra | Fonctionnel | Inclus Pro/Ultra ; routes de rôles gardées côté serveur | - |
| `retention90d` | Rétention 90 jours | 9 €/mois | available | standard,pro,ultra | pro,ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `retention365d` | Rétention 365 jours | 19 €/mois | available | ultra | ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `advancedWebhooks` | Webhooks Avancés | 14 €/mois | available | — | pro,ultra | Fonctionnel | Inclus Pro/Ultra ; route générique gardée ; URL https publique obligatoire | - |
| `zapierIntegration` | Zapier / Make | 19 €/mois | available | pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `crmIntegration` | Intégration CRM | 29 €/mois | coming_soon | — | — | Bloqué externe | HubSpot contre fausse API (48 tests), états honnêtes ; coming_soon | Certification HubSpot réelle |
| `customDomain` | Custom Domain | 9 €/mois | coming_soon | — | ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `ssoEnterprise` | SSO Enterprise | 49 €/mois | coming_soon | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiWorkspaceLaunch` | AI Workspace Launch | 49 €/mois | removed | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `prioritySupport` | Support Prioritaire | 29 €/mois | removed | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `auditsPack200` | Pack audits +200 | 12 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `auditsPack1000` | Pack audits +1 000 | 39 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `pdfPack200` | Pack PDF +200 | 12 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `exportsPack1000` | Pack exports +1 000 | 14 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiCreditsPack50k` | +50 000 crédits IA | 4 € | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiCreditsPack200k` | +200 000 crédits IA | 9 € | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiCreditsPack500k` | +500 000 crédits IA | 19 € | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
