# Matrice définitive des add-ons — bêta 2.0 (TEST)

Générée le 2026-12-07 depuis `artifacts/api-server/src/lib/addon-catalog.reference.json` (qui reflète `lib/plans.ts`) et les preuves des vérifications de la branche `claude/integration-addons-test`. **Aucun nom ni tarif n'est modifié par ce document.**

## Structure commerciale : 8 sections, 32 cartes principales

Le catalogue commercial (Billing du dashboard, `pricing.html`, `/api/plans/catalog`, checkout, panier) est organisé en **8 sections et 32 cartes principales** quand toutes les variables de prix sont posées (**23 cartes** tant que les 9 add-ons à garde de prix n'ont pas leur variable Stripe : ils restent invisibles et non achetables).

Colonne « Type » :
- **add-on payant** : carte principale vendable (ou `coming_soon`/`beta` selon son statut) ;
- **fonctionnalité incluse** : fonctionnalité fournie par le forfait, **pas de carte commerciale** (drapeau `showAsCard:false` / `inclusionOnly:true`) ; clé, garde serveur, tableau de bord et comparatif des forfaits inchangés, toujours présente dans `includedByPlan` ;
- **pack regroupé** : quatre packs d'usage regroupés derrière la carte unique « Additional Usage Packs » (bouton unique ouvrant un panneau/modal, même chemin devis/checkout, aucun nouveau prix ni droit).

Légende « État fonctionnel » : *Fonctionnel* = comportement testé (tests ciblés + vérification visuelle locale) ; *Partiel* = fonctionne mais une partie dépend d'un fournisseur externe ou reste incomplète ; *Bloqué externe* = tout dépend d'une autorisation/certification externe, protégé (fail-closed) et non commercialisable ; aucune donnée inventée dans aucun cas. « Prix » = prix catalogue ; les add-ons à garde de prix (`PRICE_GATED_ADDONS`) ne sont vendables que si la variable de prix Stripe existe.

## Matrice de rétention

| Add-on | Achat | Inclus |
|---|---|---|
| `retention90d` (9 €/mois) | Standard uniquement | Pro, Ultra |
| `retention365d` (19 €/mois) | Standard, Pro | Ultra |

Aucun achat inutile n'est proposé. L'éligibilité n'est contrôlée **qu'à l'activation / au devis** : les droits déjà acquis ne sont jamais retirés (aucun effet rétroactif).

Autres décisions : `keywordDomination` achetable Pro/Ultra ; `behavioralAI` 34 € ; AI Workspace Launch (`aiWorkspaceLaunch`) et `prioritySupport` restent **supprimés** (statut `removed`, 410) ; `gbpSlots10`, `reviewIntelligence`, `abTestingAI` et `aiWorkflows` disparaissent du commercial (statut `retired`, non publiés par `/api/plans/catalog`) mais **gardent leurs clés et droits côté serveur**.

## Monitoring (4 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `monitorsPack10` | +10 Monitors | add-on payant | 9 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `monitorsPack50` | +50 Monitors | add-on payant | 19 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `globalMonitoring` | Global Monitoring | add-on payant | 49 €/mois | coming_soon | — | — | Bloqué externe | Isolation par org, 503 sans Better Stack, aucune métrique inventée ; coming_soon | Moniteur QA Better Stack autorisé |
| `slaMonitoring` | SLA Monitoring Avancé | add-on payant | 19 €/mois | coming_soon | — | — | Partiel | Routes gardées, cibles SLA, dates validées ; coming_soon | Certification Better Stack |

## SEO (6 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `keywordDomination` | Keyword Domination Engine | add-on payant | 39 €/mois | available | pro,ultra | — | Fonctionnel | Panneau + /keywords/domination ; isolation par org, difficulté inconnue explicite | DataForSEO (positions) |
| `aiContentStrategist` | AI Content Strategist | add-on payant | 34 €/mois | available | pro,ultra | — | Fonctionnel | `/api/content-strategist` : stratégie IA à partir des mots-clés suivis, GSC et audits ; chiffres calculés côté serveur, 422 sans donnée, 503 sans fournisseur IA ; persistance RLS par organisation ; tests sur PostgreSQL réel | Fournisseur IA (clé API) + crédits IA du plan |
| `seoContentDecayRadar` | SEO Content Decay Radar | add-on payant | 12 €/mois | available | standard,pro,ultra | — | Fonctionnel | Radar + migration gsc_page_data + fenêtre 56 j ; garde de prix | Données GSC réelles |
| `seoChangeImpact` | SEO Change Impact | add-on payant | 15 €/mois | available | standard,pro,ultra | — | Fonctionnel | Comparaison d'audits mesurée | - |
| `technicalSeoFixVerification` | Technical SEO Fix Verification | add-on payant | 19 €/mois | available | standard,pro,ultra | — | Fonctionnel | Comparaison de deux audits comparables | - |
| `organicCampaignTracker` | Organic Campaign Tracker | add-on payant | 12 €/mois | available | standard,pro,ultra | — | Fonctionnel | Objectifs/évaluation ; état gsc_not_connected | GSC |

## Local SEO (5 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `localDominationMaps` | Local Domination Maps | add-on payant | 24 €/mois | available | pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `gbpPerformanceLeads` | GBP Performance & Leads | add-on payant | 15 €/mois | available | standard,pro,ultra | — | Partiel | Objectifs/alertes ; état connexion requise honnête | Google Business Profile |
| `localLandingOpportunities` | Local Landing Opportunities | add-on payant | 15 €/mois | available | standard,pro,ultra | — | Fonctionnel | Opportunités GSC ; état gsc_not_connected | GSC |
| `localPresenceOptimizer` | Local Presence Optimizer | add-on payant | 9 €/mois | available | pro,ultra | — | Fonctionnel | Score et actions sur fiches synchronisées | Synchro Google |
| `aiGbpPosting` | AI GBP Posting | add-on payant | 29 €/mois | coming_soon | — | — | Bloqué externe (UI et serveur prêts) | Calendrier, brouillons, approbation, programmation, annulation OK ; la publication exige l'API Google : fail-closed ; pricing.html « Bientôt disponible » | API Business Profile (quota 0) |

## Conversion (4 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `aiCro` | AI CRO Strategist | add-on payant | 34 €/mois | beta | pro,ultra | — | Fonctionnel | Recommandations réelles ; données CRO synthétiques supprimées | Fournisseur IA réel (certification) |
| `conversionOpportunityEngine` | Conversion Opportunity Engine | add-on payant | 12 €/mois | available | standard,pro,ultra | — | Fonctionnel | Seuils persistés ; état ga4_not_connected | GA4 |
| `behavioralAI` | Behavioral AI | add-on payant | 34 €/mois | beta | pro,ultra | ultra | Fonctionnel | Snippet consentement+GPC, GET /behavioral/sites, ingestion attestée, insights sous quota ; 34 € cohérent Billing/pricing/devis ; prix Stripe TEST 34,00 € confirmé | Site client réel pour certification |
| `revenueLeak` | Revenue Leak AI | add-on payant | 29 €/mois | beta | pro,ultra | — | Partiel | Opportunités observées OK ; montants seulement avec GA4 | GA4 |

## Reporting (3 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `agencyPacks` | Agency Reporting Packs | add-on payant | 49 €/mois | available | pro,ultra | — | Fonctionnel | Packs de 3 rapports, rapport multi-sites, PDF, portail client, planification et « Envoyer maintenant » par e-mail ; test PostgreSQL bout en bout | Resend (RESEND_API_KEY) ; PUBLIC_URL ; AGENCY_REPORT_SCHEDULER_ENABLED=true pour les envois automatiques |
| `aiExecutiveReport` | AI Executive Reporting | add-on payant | 24 €/mois | available | pro,ultra | — | Fonctionnel (fail-closed sans clé IA) | Synthèse IA persistée, PDF, envoi e-mail ; 422 sans donnée réelle ; 503 sans clé IA ; 402 sans crédits IA ; test PostgreSQL bout en bout | Fournisseur IA ; Resend ; GA4/GSC facultatifs pour les mesures |
| `agencyPortfolioPriorities` | Agency Portfolio Priorities | add-on payant | 19 €/mois | available | standard,pro,ultra | — | Fonctionnel | Priorités par audit ; clics GSC "—" sans GSC | GSC (clics) |

## AI Intelligence (2 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `aiForecasting` | AI Forecasting Engine | add-on payant | 39 €/mois | beta | pro,ultra | ultra | Fonctionnel (GSC) | Prévisions GSC ; conversions/revenu avec >=14 j GA4 sinon null ; panneau Ultra ou add-on | GA4 |
| `marketIntelligence` | AI Market Intelligence | add-on payant | 49 €/mois | beta | pro,ultra | — | Fonctionnel | Dashboard + rapports, 503 si panne base, titres localisés | Classements concurrents réels (DataForSEO) |

## Capacity & Storage (4 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `extraSeats` | +5 Sièges | add-on payant | 35 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `retention90d` | Rétention 90 jours | add-on payant | 9 €/mois | available | standard | pro,ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `retention365d` | Rétention 365 jours | add-on payant | 19 €/mois | available | standard,pro | ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `additionalUsagePacks` | Additional Usage Packs | add-on payant (carte de regroupement) | dès 12 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Carte unique, bouton unique ouvrant le panneau des 4 packs ; mêmes devis/checkout | — |

## Integrations & Enterprise (4 cartes)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `zapierIntegration` | Zapier / Make | add-on payant | 19 €/mois | available | pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `crmIntegration` | Intégration CRM | add-on payant | 29 €/mois | coming_soon | — | — | Bloqué externe | HubSpot contre fausse API (48 tests), états honnêtes ; coming_soon | Certification HubSpot réelle |
| `customDomain` | Custom Domain | add-on payant | 9 €/mois | coming_soon | — | ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `ssoEnterprise` | SSO Enterprise | add-on payant | 49 €/mois | coming_soon | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |

## Fonctionnalités incluses sans carte commerciale (5)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `advancedSeoLab` | Advanced SEO Lab | fonctionnalité incluse | 29 €/mois | available | — | pro,ultra | Partiel | Panneau + generate-missions ; paramètres obligatoires, quota réellement appliqué | DataForSEO + GSC |
| `backlinkIntelligence` | Backlink Intelligence | fonctionnalité incluse | 24 €/mois | beta | — | pro,ultra | Bloqué externe | Route/panneau honnêtes, cache 6 h, aucune métrique inventée | DataForSEO |
| `whiteLabel` | White-Label Exports | fonctionnalité incluse | 17 €/mois | available | — | standard,pro,ultra | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `enterprisePermissions` | Enterprise Permissions | fonctionnalité incluse | 19 €/mois | available | — | pro,ultra | Fonctionnel | Inclus Pro/Ultra ; routes de rôles gardées côté serveur | - |
| `advancedWebhooks` | Webhooks Avancés | fonctionnalité incluse | 14 €/mois | available | — | pro,ultra | Fonctionnel | Inclus Pro/Ultra ; route générique gardée ; URL https publique obligatoire | - |

## Packs regroupés derrière « Additional Usage Packs » (4)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `auditsPack200` | Pack audits +200 | pack regroupé | 12 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `auditsPack1000` | Pack audits +1 000 | pack regroupé | 39 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `pdfPack200` | Pack PDF +200 | pack regroupé | 12 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `exportsPack1000` | Pack exports +1 000 | pack regroupé | 14 €/mois | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |

## Retirés du commercial, clés et droits conservés (4)

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `gbpSlots10` | +10 Emplacements GBP | retiré (clé conservée) | 19 €/mois | retired | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `reviewIntelligence` | Review Intelligence | retiré (clé conservée) | 19 €/mois | retired | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `abTestingAI` | AB Testing IA | retiré (clé conservée) | 24 €/mois | retired | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiWorkflows` | AI Automation Workflows | retiré (clé conservée) | 34 €/mois | retired | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |

## Supprimés et autres clés hors carte

| Clé | Nom | Type | Prix | Statut catalogue | Achat possible (forfaits) | Inclus dans | État fonctionnel | Preuve | Dépendance externe |
|---|---|---|---|---|---|---|---|---|---|
| `aiWorkspaceLaunch` | AI Workspace Launch | supprimé | 49 €/mois | removed | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `prioritySupport` | Support Prioritaire | supprimé | 29 €/mois | removed | — | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiCreditsPack50k` | +50 000 crédits IA | add-on hors carte (packs de crédits IA) | 4 € | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiCreditsPack200k` | +200 000 crédits IA | add-on hors carte (packs de crédits IA) | 9 € | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
| `aiCreditsPack500k` | +500 000 crédits IA | add-on hors carte (packs de crédits IA) | 19 € | available | standard,pro,ultra | — | Inchangé (hors périmètre bêta 2.0) | Certifications antérieures (PR #505, #516, #529, #530, #575) non rejouées | — |
