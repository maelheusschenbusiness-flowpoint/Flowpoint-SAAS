# Bêta 2.0 : inventaire exhaustif des écarts fonctionnels entre `Test-Replit` et `Flowpoint`

État au 25/12/2026. `Flowpoint` @ `9de9bb87` (production), `Test-Replit` @ `0cc505d3` (bêta 2.0), base commune `9c57783a`.
Branche de travail : `claude/beta2-ecarts` (documentation uniquement, aucun code applicatif, aucune PR). Complète et corrige `inventaire-beta2.md` du 19/12.

## 1. Lecture rapide

- **Le nombre de commits ne mesure rien** : 3 588 commits côté Test-Replit et 306 côté Flowpoint recouvrent 841 fichiers réellement différents (476 absents de Flowpoint, 253 modifiés des deux côtés, **112 présents uniquement sur Flowpoint**). Ces écarts se regroupent en **57 fonctionnalités** (identifiants M/B/S/A/P/D/O) issues de 327 PR fusionnées dans Test-Replit et 88 dans Flowpoint.
- Statuts : 37 FINALISÉES (à porter, en tout ou en résidu), 12 DÉJÀ PORTÉES (vérifiées dans le code de Flowpoint), 4 EXPÉRIMENTALES, 4 OBSOLÈTES.
- **Ce qui manque réellement à la production** : facturation (lot 2), sécurité (lot 3), inscription/langue/e-mails (lot 4), tableau de bord (i18n, onboarding, indicateurs honnêtes), honnêteté des données SEO/Local/rapports, quelques add-ons résiduels (GSC isolé, emplacements GBP). **Les add-ons du lot 5 sont, pour l'essentiel, déjà en production** (PR #546 à #591, #631, #632) : l'inventaire du 19/12 les comptait encore comme à porter.
- **Fausse piste évitée** : une fusion de Test-Replit supprimerait 112 fichiers propres à Flowpoint (AI Content Strategist, SAML, tables CRM/GBP/Market Intel/Behavioral CRO, `funnel-tracking.js`, `checkout.js`, `behavioral-session-auth.ts`…) et remplacerait `pricing.html`/`dashboard.js`/`plans.ts` par des versions plus anciennes sur les add-ons récents. Liste complète dans le JSON (`fichiers_uniquement_sur_flowpoint_a_preserver`).
- **Effort total à porter : 118.5 jours-agent** (hors rejeux de certification), soit environ 140 avec revue/CI/reprises (+20 %). Calendrier réaliste avec parallélisation : **7 à 8 semaines** (voir §6).

## 2. Écarts à signaler au propriétaire (constats vérifiés)

1. **Production : `app.flowpoint.pro` sert bien l'ancien parcours** : `signin.html` de Flowpoint contient 10 champs saisis (prénom, nom, e-mail, société, pays, adresse, ville, code postal, téléphone, TVA) ; celui de Test-Replit en contient 3 visibles + 1 champ piège anti-robot `_hp`. **Le « formulaire à quatre champs » correspond donc à 3 champs saisis + 1 champ piège** : à confirmer avec vous (un 4e champ saisi n'existe pas dans la bêta).
2. **Cookie de session** : Flowpoint le pose en `SameSite=None` en production et n'a ni contrôle `Origin/Referer` ni CORS en liste blanche (S01) ; secrets de repli en dur encore présents dans `behavioral-session-auth.ts` (S02).
3. **Facturation** : aucun filigrane d'ordre des événements, pas de mode lecture seule après `past_due`/annulation, pas d'essai unique par personne, pas de table de remboursement des crédits IA, pas d'index d'unicité sur l'e-mail propriétaire. Colonnes `subscription_event_watermark`, `past_due_since`, table `ai_credit_refunds` absentes de la production (relevé du 22/12).
4. **Contradiction documentaire** : Enterprise Permissions « appliquées » (PR #209) contre « non appliquées » (`LIMITATIONS-BETA2.md`, 6/12) : classée EXPÉRIMENTALE (S06).
5. **Preuves de validation** : la seule certification en conditions réelles est Stripe TEST « partielle avancée » du 13/11 (3 plans, essai, webhooks signés, annulation). Non exécutés en réel : 3-D Secure, carte refusée, double clic, désordre/rejeu de webhooks, premier prélèvement par l'application, remboursements. La certification navigateur utilise un faux Stripe ; la vérification navigateur des routes privées du dashboard est « BLOCKED ». La conversion SaaS vers AI Lab est « PARTIELLE ». Aucune de ces limites n'est une raison de ne pas porter, mais le « validé » du programme doit être rejoué sur le commit porté.
6. **Quotas Ultra** : aller-retour 2 000 (#324) puis 1 000 (#335) sur Test-Replit : valeur à confirmer (B11).

## 3. Tableau des fonctionnalités

Légende risque : faible / moyen / élevé (conflit avec le code récent de Flowpoint, RLS #636, add-ons, audit). Effort en jours-agent. « Dép. » = dépendances (fonctionnalités, migrations ou PR).

| ID | Fonctionnalité | Catégorie / lot | Statut | PR sources | Dép. | Migr. | Risque | j | Décision |
|---|---|---|---|---|---|---|---|---|---|
| M01 | Réconciliation des migrations 019 à 028 (numérotation, équivalences, diagnostics, retours arrière) | Migrations / Transverse (mig-reconcile) | FINALISÉE (à porter) | #141, #155, #175, #390 | - | 019, 020, 021, 022, 023, 025, 026, 027, 028 | eleve | 3 | oui, en premier (dépendance de B01, B02, B04, B06, S09) |
| B01 | État d'abonnement canonique et modes d'accès (plein / lecture seule / bloqué ; annulation en fin de période ; past_due avec grâce) | Facturation / Lot 2 | FINALISÉE (à porter) | #138, #143, #376, #390 | M01, B02 | 021, 023, 028 | eleve | 4 | oui |
| B02 | Webhook Stripe ordonné et sûr : événements périmés ignorés (filigrane), org non canonique sans boucle 500, non signés refusés, past_due_since, remboursements | Facturation / Lot 2 | FINALISÉE (à porter) | #137, #166, #390, #446, #447 | M01 | 020, 028 | eleve | 4 | oui |
| B03 | Essai gratuit unique par personne (historique Stripe) et garde-fous de facturation G1/G3/G6 | Facturation / Lot 2 | FINALISÉE (à porter) | #390, #410, #426 | B04 | - | moyen | 2 | oui |
| B04 | Un seul abonnement par checkout : claims d'abonnement, création idempotente, verrou d'activation, réconciliation d'essai, une organisation par propriétaire | Facturation / Lot 2 | FINALISÉE (à porter) | #145, #146, #379, #390, #410 | M01, B02, B05 | 025 | eleve | 6 | oui |
| B05 | Pré-inscription : client Stripe en attente réutilisé, jeton hors clé d'idempotence | Facturation / Lot 2 | FINALISÉE (à porter) | #410, #500, #620 | M01 | - | moyen | 1.5 | oui |
| B06 | Crédits IA : panier, vérification serveur du paiement, remboursements, débit idempotent et sûr en concurrence | Facturation / Lot 2 | FINALISÉE (à porter) | #135, #390 | M01, B02 | 019, 027 | eleve | 4 | oui |
| B07 | Vérification du retour de paiement, SetupIntent carte seule, réactivation d'abonnement, pages de retour | Facturation / Lot 2 | FINALISÉE (à porter) | #320, #321, #402, #407, #415, #450 | B04 | - | eleve | 3 | oui |
| B08 | Séparation Stripe TEST/LIVE : prix du mode actif, clé publiable centralisée | Facturation / Lot 2 | DÉJÀ PORTÉE | #142, #144, #292, #293, #311, #528, #569, #605 | - | - | faible | 1 | résidu mineur : tests avec le code |
| B09 | Facturation des add-ons : pas de triple/double facturation, abonnement principal préservé | Facturation / Lot 5 | DÉJÀ PORTÉE | #509, #511, #514, #515, #533, #566 | - | - | moyen | 1 | résidu mineur |
| B10 | Suppression de compte complète (toutes les tables, deux organisations, orphelins) | Facturation / Lot 2 | FINALISÉE (à porter) | #162, #163, #390 | M01 | - | moyen | 2 | oui |
| B11 | Quotas annoncés réellement appliqués : CORE_QUOTAS dérivé des plans, exports fail-closed, plafond DataForSEO | Facturation / Lot 2 | FINALISÉE (à porter) | #160, #198, #261, #324, #335, #363, #385 | B01 | - | eleve | 4 | oui, avec arbitrage Ultra |
| B12 | Ledger vendeur, commissions, attribution | Facturation / Déjà en production | DÉJÀ PORTÉE | #22, #23, #27, #30, #33 | - | 018 | faible | 0.5 | non (vérifier seulement) |
| S01 | Défense CSRF par contrôle Origin/Referer, CORS en liste blanche, cookie de session SameSite=Lax | Sécurité / Lot 3 | FINALISÉE (à porter) | #362 | - | - | eleve | 3 | oui, avec test navigateur |
| S02 | Jetons et authentification durcis : plus de secret JWT en dur, jeton invalide refusé, jeton en query limité au SSE, comparaisons en temps constant, démarrage fail-closed | Sécurité / Lot 3 | FINALISÉE (à porter) | #244, #360, #378 | - | - | eleve | 3 | oui |
| S03 | Politique de demande de connexion (lien magique) : anti-énumération de comptes, réponses uniformes, limitation | Inscription/Auth / Lot 3 / Lot 4 | FINALISÉE (à porter) | #178, #330, #423 | S02 | - | moyen | 2 | oui |
| S04 | OAuth sécurisé : state lié au navigateur, nonce Apple, e-mail vérifié, inscription Google (compte existant, e-mail normalisé, transaction) | Sécurité / Lot 3 | FINALISÉE (à porter) | #367, #371 | S02 | - | eleve | 3 | oui |
| S05 | Garde de rôle en écriture par défaut, politique RBAC V1, palette de commandes soumise aux permissions | Sécurité / Lot 3 | FINALISÉE (à porter) | #129, #130, #133, #373, #418 | S02 | - | eleve | 3 | oui |
| S06 | Moteur de permissions Enterprise : rôles personnalisés appliqués | Sécurité / Lot 5 | EXPÉRIMENTALE | #209, #233 | S05 | - | moyen | 3 | décision produit d'abord |
| S07 | Sorties réseau protégées (SSRF) : webhooks épinglés, concurrents, sondes de moniteurs, plages IPv6 spéciales | Sécurité / Lot 3 | DÉJÀ PORTÉE | #359, #364, #380, #615, #617, #623 | - | - | moyen | 2 | oui (résidu) |
| S08 | Isolation inter-organisations des add-ons et routes (BetterStack, GBP, audits d'agence, classements, Behavioral) | Sécurité / Lot 3 / Lot 5 | DÉJÀ PORTÉE | #161, #226, #260, #346, #370, #559 | - | - | moyen | 1.5 | résidu à confirmer |
| S09 | Application de la RLS et portes de déploiement : rls-enforcement, rls-guc-repair, schéma attesté, policies activity_logs, tables d'identité et pré-compte | Sécurité / Lot 3 | FINALISÉE (à porter) | #148, #149, #150, #152, #154, #170, #171, #266 … | RLS #636, M01 | 026 | eleve | 4 | à coordonner (attendre RLS) |
| S10 | Journaux sans données personnelles ni jetons | Sécurité / Lot 3 | FINALISÉE (à porter) | #159, #169, #365 | - | - | faible | 1.5 | oui |
| S11 | Paramètres de requête entiers lus strictement et bornés (limit, days, page, offset) sur ~12 routes | Sécurité / Lot 3 | FINALISÉE (à porter) | #443, #449, #458, #460, #463, #467, #468, #469 … | - | - | moyen | 2 | oui |
| S12 | Délais sur les sorties réseau, cycle de vie des flux IA, sonde de disponibilité /healthz/ready | Sécurité / Lot 3 | FINALISÉE (à porter) | #151, #163, #176, #177, #334 | - | - | faible | 1.5 | oui |
| S13 | Sessions : révocation et liste des sessions | Sécurité / Lot 3 | FINALISÉE (à porter) | #132, #384 | S02 | - | faible | 1 | oui |
| S14 | SSO : états explicites 'options non appliquées' | Sécurité / Lot 3 | FINALISÉE (à porter) | #381 | - | 022 | moyen | 0.5 | oui (résidu) |
| S15 | TLS Supabase : un seul contexte pour le pool, certificat du pooler | Sécurité / Lot 3 | FINALISÉE (à porter) | #169, #207 | RLS #636 | - | moyen | 1.5 | oui, après RLS |
| S16 | Correctifs de dépendances (audit du 18/10) | Sécurité / Lot 3 | OBSOLÈTE | #188 | - | - | faible | 0.5 | refaire à neuf |
| A01 | Nouveau formulaire d'inscription minimal : prénom, nom, e-mail professionnel (+ champ piège anti-robot) | Inscription/Auth / Lot 4 | FINALISÉE (à porter) | #417, #419 | A02, B04 | - | eleve | 2 | oui |
| A02 | Tunnel d'achat en anglais intégral, essai gratuit mis en avant, thèmes clair/sombre, pages de retour (signin, checkout, success, cancel, pricing) | Inscription/Auth / Lot 4 | FINALISÉE (à porter) | #299, #300, #301, #302, #303, #374, #419, #421 … | M01 | - | eleve | 6 | oui, fichier par fichier |
| A03 | Langue : anglais par défaut, résolution utilisateur > organisation > anglais, langue d'inscription conservée, continuité ?lang= site vitrine -> application | Inscription/Auth / Lot 4 | FINALISÉE (à porter) | #299, #422, #433 | A01, M01 | - | eleve | 4 | oui |
| A04 | E-mails transactionnels localisés (connexion, activation, factures, alertes, équipe, rapports) | Inscription/Auth / Lot 4 | FINALISÉE (à porter) | #423 | A03 | - | eleve | 4 | oui |
| A05 | Connexion : pages login / login-verify (lien magique), acceptation d'invitation, vue de rapport partagé | Inscription/Auth / Lot 4 | FINALISÉE (à porter) | #300, #309, #330, #369, #419 | A02, A03, S03 | - | moyen | 3 | oui |
| A06 | Mesure du tunnel : corrections D2/D3/D6/D9 (jeton hors clé, add-ons sans trial_activated, visiteurs fp-test-, CTA fermé) | Conversion / Lot 4 | DÉJÀ PORTÉE | #178, #180, #184, #186, #187, #429, #437, #451 … | A02 | - | moyen | 2 | résidu |
| P01 | Catalogue commercial 8 sections / 32 cartes et catalogue de référence versionné | Add-ons/Produit / Lot 5 | DÉJÀ PORTÉE | #518, #520, #521, #549, #550, #591, #593 | - | - | faible | 0.5 | non |
| P02 | Add-ons SEO/Local/Conversion/Reporting/IA des lots 1 et 2 (Organic Campaign Tracker, Technical SEO Fix, Agency Portfolio, Local Landing, Local Presence, GBP Performance, Keyword Domination, Content Decay, Local Maps, Market Intelligence, Forecasting, Revenue Leak, Behavioral, AI Executive, Agency Reporting, Global/SLA Monitoring) | Add-ons/Produit / Lot 5 | DÉJÀ PORTÉE | #183, #190, #196, #199, #201, #205, #206, #227 … | - | - | moyen | 2 | non (hors résidus P11, S08, S11) |
| P03 | Add-ons plus récents propres à Flowpoint (AI Content Strategist, SAML/SSO, tables CRM, GBP posting, Market Intelligence, Behavioral CRO, DISABLE_BACKGROUND_JOBS) | Add-ons/Produit / Lot 5 | DÉJÀ PORTÉE | #546, #547, #548, #551, #606, #631 | - | - | eleve | 0 | NE PAS SUPPRIMER |
| P04 | AI Workspace Launch (assistant de lancement) : historique, rapport hebdomadaire, sorties | Add-ons/Produit / Lot 5 | OBSOLÈTE | #191, #203, #235, #236, #237, #248, #255, #258 … | - | - | faible | 0 | non |
| P05 | Tests A/B assistés par IA : variantes stables, hypothèses, télémétrie v2, échecs d'écriture rapportés | Add-ons/Produit / Lot 5 | OBSOLÈTE | #185, #229, #231, #239, #246, #252, #256, #257 | - | - | moyen | 3 | décision produit |
| P06 | Domaine personnalisé automatisé via l'API Render (white-label) | Add-ons/Produit / Lot 5 | EXPÉRIMENTALE | #327, #328, #329, #331, #332, #333 | S01 | - | eleve | 5 | décision produit |
| P07 | Google Search Console : OAuth isolé, stockage des jetons, schéma réparé au démarrage, synchronisation quotidienne | Intégrations / Lot 5 | FINALISÉE (à porter) | #216, #268, #604 | M01, RLS #636 | - | moyen | 3 | oui, après RLS |
| P08 | Emplacements GBP achetés appliqués à la synchronisation, paramètres GBP Performance idempotents | Add-ons/Produit / Lot 5 | FINALISÉE (à porter) | #208, #347 | P07 | - | moyen | 1.5 | oui |
| P09 | Automatisations honnêtes : n'activer que ce que le backend exécute, capacités, planification des workflows | Add-ons/Produit / Lot 5 | FINALISÉE (à porter) | #197, #377 | - | - | moyen | 3 | oui pour #377, décision pour #197 |
| P10 | SEO avancé côté interface : optimisation de contenu dans le détail d'audit, missions issues de mots-clés réels | Add-ons/Produit / Lot 5 | FINALISÉE (à porter) | #210, #211, #352, #358 | P11 | - | moyen | 2 | oui |
| P11 | Honnêteté des données : plus de zéros, gains ou rapports inventés (visibilité IA, backlinks, citations locales, KPI d'audit, Quick Wins, recommandations Local, heatmaps, CRO réel) | Add-ons/Produit / Lot 5 | FINALISÉE (à porter) | #212, #213, #214, #264, #265, #272, #285, #338 … | - | - | moyen | 5 | oui |
| P12 | Intégration GitHub (OAuth, dépôts, chiffrement AES-256-GCM des jetons) | Intégrations / Lot 5 | EXPÉRIMENTALE | #608, #611, #612 | - | - | moyen | 4 | non |
| P13 | CRM HubSpot (OAuth2, jetons chiffrés, synchronisation idempotente, webhooks signés) et échec fermé des intégrations CRM incomplètes | Intégrations / Lot 5 | DÉJÀ PORTÉE | #326, #440, #442, #548, #582 | - | - | eleve | 0 | non |
| D01 | Tableau de bord : onboarding six étapes, anglais par défaut et langue du compte, indicateurs honnêtes, palette soumise aux permissions, couleur white-label, rafraîchissement sans perte des réglages, mobile | Tableau de bord/UI / Transverse | FINALISÉE (à porter) | #126, #127, #128, #130, #134, #179, #232, #299 … | A03, S05 | - | eleve | 10 | oui, découpé en 3 PR (i18n, onboarding/KPI, responsive) |
| D02 | Tableaux de bord de conversion globaux et sortants (administration, lecture seule) | Conversion / Lot 5 | FINALISÉE (à porter) | #434, #439 | S02 | - | faible | 2 | oui |
| D03 | Conversion SaaS -> AI Lab (côté SaaS uniquement) : fp_lid, file durable, rejeu borné, fp_lid synthétique jamais envoyé | Conversion / Déjà en production | DÉJÀ PORTÉE | #119, #120, #121, #122, #218, #220, #221, #429 … | - | - | faible | 0.5 | tests uniquement |
| D04 | Lot 1 : pool PostgreSQL, cron échelonné, bail IA, sonde périmée, fréquence des moniteurs | Outillage/CI/Tests / Lot 1 | DÉJÀ PORTÉE | #614, #616, #620, #621 | - | - | faible | 0 | non |
| O01 | Suites de certification navigateur et Stripe TEST réel (Playwright, harnais faux Stripe, tools/certification-*) | Outillage/CI/Tests / Outillage | FINALISÉE (à porter) | #164, #395, #444, #448, #450, #488, #497 | A01 | - | faible | 3 | en dernier, pour certification |
| O02 | CI de tests : clé include unique, exclusions documentées, garde-fou anti-tests-orphelins, scripts d'audit | Outillage/CI/Tests / Outillage | FINALISÉE (à porter) | #156, #165, #387, #603 | - | - | moyen | 1 | au fil de l'eau |
| O03 | Accès QA, sessions de test, fixtures et configuration Render Test | Outillage/CI/Tests / Outillage | EXPÉRIMENTALE | #243, #244, #249, #310, #317, #330, #331, #332 … | - | - | eleve | 0 | non |
| O04 | Retrait de Mongo et nettoyage du dépôt (captures, archives) ; cache mémoire TTL | Outillage/CI/Tests / Outillage | OBSOLÈTE | #131, #383, #441 | - | - | faible | 1 | non (décision séparée) |
| O05 | Documentation de bêta (docs/*, rapports, matrices, scripts de vérification) | Outillage/CI/Tests / Outillage | FINALISÉE (à porter) | #351, #519, #522, #523, #590, #609 | - | - | faible | 1 | avec les lots concernés |

## 4. Fiches par fonctionnalité

### M01 : Réconciliation des migrations 019 à 028 (numérotation, équivalences, diagnostics, retours arrière)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Migrations ; **lot** : Transverse (mig-reconcile) ; **risque** : eleve ; **effort** : 3 j.
- **Description et vérification** : Fichiers SQL 019-028 de Test-Replit (+ diagnostics et rollback). 019 (idempotence IA par organisation) est déjà équivalente en production (colonne et index présents). 019/020/021 de Flowpoint sont des migrations d'entonnoir : conflit de numérotation. 021/023 (current_period_end, cancel_at_period_end) déjà présentes en production. 020 (filigrane), 025 (index unique owner_email, pré-contrôle des doublons), 027 (ai_credit_refunds), 028 (past_due_since) à recréer sous de nouveaux numéros >= 029, additives et idempotentes. 022 (sso_providers.legacy_provider nullable) et 026 (policies activity_logs) à vérifier contre l'état réel. init-schema-reconcile (22 tables, 31 colonnes manquantes, PR 155) recoupe claude/mig-reconcile.
- **Fichiers** : 26 (dont 3 tests). Principaux : `src/services/init-schema-reconcile.ts`, `src/migrate.ts`, `scripts/test-migrations-025-026-local.sh`, `migrations/019_ai_usage_logs_idempotency_org_scope.sql`, `migrations/026_rls_activity_logs_tenant_policies.sql`.
- **PR sources** : #141, #155, #175, #390. **Migrations** : 019, 020, 021, 022, 023, 025, 026, 027, 028. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Numéros 019/020/021 déjà pris par Flowpoint (entonnoir) ; src/migrate.ts modifié des deux côtés ; recoupe claude/mig-reconcile et le chantier RLS.
- **Preuve de validation** : docs/MIGRATIONS-025-026-RUNBOOK.md (état relevé en lecture seule sur la base de TEST, 0 doublon, restauration vérifiée en local) ; scripts/test-migrations-025-026-local.sh. Aucune exécution en production.

### B01 : État d'abonnement canonique et modes d'accès (plein / lecture seule / bloqué ; annulation en fin de période ; past_due avec grâce)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : eleve ; **effort** : 4 j.
- **Description et vérification** : Une organisation dont l'abonnement ne couvre plus une fonctionnalité payante la perd réellement (P0 #138/#376). Annulation programmée persistée : accès jusqu'à current_period_end puis lecture seule. past_due : grâce de 3 jours depuis past_due_since puis lecture seule. Vérifié : subscription-state de Flowpoint ne contient ni resolveAccessMode ni past_due_since.
- **Fichiers** : 16 (dont 12 tests). Principaux : `src/middlewares/requirePaidAccess.ts`, `src/lib/subscription-state.ts`, `src/middlewares/planGate.ts`, `src/routes/me-entitlement.ts`.
- **PR sources** : #138, #143, #376, #390. **Migrations** : 021, 023, 028. **Dépendances** : M01, B02.
- **Conflits avec le code récent de Flowpoint** : planGate.ts modifié des deux côtés ; requirePaidAccess absent de Flowpoint ; app.ts. Les routes d'add-ons de Flowpoint (#589/#631) utilisent planGate : fusionner, ne pas écraser.
- **Preuve de validation** : Matrice de tests de tous les états (#376), tests DB (planGate-subscription-status-db, cancel-at-period-end-db). Pas de certification navigateur du mode lecture seule.

### B02 : Webhook Stripe ordonné et sûr : événements périmés ignorés (filigrane), org non canonique sans boucle 500, non signés refusés, past_due_since, remboursements
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : eleve ; **effort** : 4 j.
- **Description et vérification** : Colonne organizations.subscription_event_watermark : un événement plus ancien que le dernier appliqué n'écrase plus l'état (#137). Une organisation à identifiant non canonique ne fait plus boucler Stripe en 500 (#446, défaut réel observé en TEST). Webhook non signé refusé hors production (#166). refund.updated, past_due_since.
- **Fichiers** : 14 (dont 13 tests). Principaux : `src/routes/stripe-webhook.ts`.
- **PR sources** : #137, #166, #390, #446, #447. **Migrations** : 020, 028. **Dépendances** : M01.
- **Conflits avec le code récent de Flowpoint** : routes/stripe-webhook.ts modifié des deux côtés (Flowpoint +726 lignes propres : add-ons #515/#566, séparation d'environnements #157 ; TR +308). Fusion manuelle bloc par bloc. Fichier commun avec B04, B06, A03, A04.
- **Preuve de validation** : Certification Stripe TEST réelle partielle avancée (13/11 : signatures réelles, 3 plans, annulation) + 299 tests de simulation sur 22 fichiers. Désordre/rejeu réels non exécutés.

### B03 : Essai gratuit unique par personne (historique Stripe) et garde-fous de facturation G1/G3/G6
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Un essai appartient à une personne : recherche des clients Stripe connus et de ceux dont l'e-mail correspond ; les abonnements annulés comptent ; toute erreur fournisseur échoue fermé. Appel Stripe synchrone dans pre-register (latence, mode dégradé à documenter). Aucune table nouvelle.
- **Fichiers** : 6 (dont 5 tests). Principaux : `src/services/stripe-trial-history.ts`.
- **PR sources** : #390, #410, #426. **Migrations** : aucune. **Dépendances** : B04.
- **Conflits avec le code récent de Flowpoint** : public-billing.ts (pre-register) partagé avec B04, B05, A01, A03.
- **Preuve de validation** : Tests unitaires et de garde-fous ; couvert par les 299 tests de simulation. Pas de rejeu réel du refus d'un second essai.

### B04 : Un seul abonnement par checkout : claims d'abonnement, création idempotente, verrou d'activation, réconciliation d'essai, une organisation par propriétaire
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : eleve ; **effort** : 6 j.
- **Description et vérification** : Table checkout_subscription_claims + verrou : un checkout ne crée jamais deux abonnements Stripe (#146), l'abonnement est ancré sur la ligne canonique (#145), finalize-checkout et webhook convergent sur une organisation par propriétaire (#379, avec index unique owner_email de la migration 025). Défaut A-09 : essais sans abonnement réconciliés.
- **Fichiers** : 17 (dont 11 tests). Principaux : `src/routes/public-billing.ts`, `src/services/signup-subscription.ts`, `src/services/checkout-subscription-claim.ts`, `src/services/trial-subscription-reconcile.ts`, `src/services/signup-activation-lock.ts`.
- **PR sources** : #145, #146, #379, #390, #410. **Migrations** : 025. **Dépendances** : M01, B02, B05.
- **Conflits avec le code récent de Flowpoint** : public-billing.ts : Flowpoint +730 lignes propres (conversion, #464 fin du double compte, #465), TR +651 ; fichier le plus disputé avec le lot 4. 025 exige le pré-contrôle des doublons (0 doublon le 22/12) et un instantané.
- **Preuve de validation** : Certification Stripe TEST réelle : exactement un abonnement trialing, bon prix, pour Standard, Pro, Ultra (13/11) ; tests DB de concurrence.

### B05 : Pré-inscription : client Stripe en attente réutilisé, jeton hors clé d'idempotence
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : moyen ; **effort** : 1.5 j.
- **Description et vérification** : Réutilise le client Stripe d'une pré-inscription ; le jeton pre-register sort de la clé d'idempotence (D2, #500). La libération de connexion pendant les appels Stripe (#620) est déjà sur Flowpoint via #622.
- **Fichiers** : 3 (dont 2 tests). Principaux : `src/services/pending-signup-stripe-customer.ts`.
- **PR sources** : #410, #500, #620. **Migrations** : aucune. **Dépendances** : M01.
- **Conflits avec le code récent de Flowpoint** : public-billing.ts, stripe-webhook.ts.
- **Preuve de validation** : Tests unitaires ; cert. Stripe TEST réelle de la pré-inscription.

### B06 : Crédits IA : panier, vérification serveur du paiement, remboursements, débit idempotent et sûr en concurrence
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : eleve ; **effort** : 4 j.
- **Description et vérification** : Panier vérifié côté serveur, remboursement (table ai_credit_refunds, migration 027, absente en production), débit atomique et idempotent par organisation (index ai_usage_logs_org_idem_uidx déjà présent en production). ai-engine et ai-provider portent aussi le cycle de vie des flux IA (#177).
- **Fichiers** : 12 (dont 4 tests). Principaux : `src/services/ai-credit-refunds.ts`, `src/services/ai-credit-verification.ts`, `src/services/ai-credit-cart.ts`, `src/services/ai-usage-idempotency-schema.ts`, `src/routes/ai.ts`.
- **PR sources** : #135, #390. **Migrations** : 019, 027. **Dépendances** : M01, B02.
- **Conflits avec le code récent de Flowpoint** : Bail IA du lot 1 déjà porté (#622) ; routes/ai.ts migré vers req.orgDb par #636 : porter en gardant pool.query.
- **Preuve de validation** : Tests DB (stripe-webhook-ai-cart/credits/refunds-db, ai-credits-atomic-db). Pas de certification navigateur de l'achat de crédits.

### B07 : Vérification du retour de paiement, SetupIntent carte seule, réactivation d'abonnement, pages de retour
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : eleve ; **effort** : 3 j.
- **Description et vérification** : Garde de plan sur la vérification du retour (#402/#407 déjà sur Flowpoint pour les sessions d'abonnement), confirmations SetupIntent en TEST (#415), checkout carte seule (#450), changements de plan TEST (#321), retours Stripe des add-ons et crédits IA (#320).
- **Fichiers** : 14 (dont 9 tests). Principaux : `src/routes/billing.ts`, `src/services/billing-service.ts`, `src/services/billing-verify-guards.ts`, `src/services/billing-context.ts`, `src/services/reactivate-subscription.ts`.
- **PR sources** : #320, #321, #402, #407, #415, #450. **Migrations** : aucune. **Dépendances** : B04.
- **Conflits avec le code récent de Flowpoint** : routes/billing.ts modifié des deux côtés ; billing-context et billing-service touchés par la RLS (#636) ; pages checkout (voir A02).
- **Preuve de validation** : Cert. réelle Stripe TEST (3 plans) ; tests billing-verify-*, setup-intent-card-only.

### B08 : Séparation Stripe TEST/LIVE : prix du mode actif, clé publiable centralisée
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : faible ; **effort** : 1 j.
- **Description et vérification** : Vérifié dans Flowpoint : #528 (clé LIVE jamais en TEST) et #569 (séparation stricte des prix) y sont. Reste : tests de couverture de prix TEST, publishable-key-mode et écarts mineurs de stripe-factory.
- **Fichiers** : 9 (dont 7 tests). Principaux : `src/services/stripe-factory.ts`, `src/services/ensure-stripe-customer.ts`.
- **PR sources** : #142, #144, #292, #293, #311, #528, #569, #605. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : plans.ts (voir B11).
- **Preuve de validation** : Tests ; #311/#292 certifiées en TEST.

### B09 : Facturation des add-ons : pas de triple/double facturation, abonnement principal préservé
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Facturation ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 1 j.
- **Description et vérification** : Vérifié : #515 (Flowpoint) et #589/#631/#632 couvrent #511/#514 ; addon-stripe-sync.ts diffère peu. Reste init-replacement-addon-tables (#509) à reprendre avec P02.
- **Fichiers** : 11 (dont 7 tests). Principaux : `src/services/init-replacement-addon-tables.ts`, `src/services/addon-stripe-sync.ts`, `src/services/billing-quote.ts`, `src/routes/stripe.ts`.
- **PR sources** : #509, #511, #514, #515, #533, #566. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : addons-service.ts (RLS #636) ; addon-stripe-sync.ts.
- **Preuve de validation** : docs/CERTIFICATION-ADDONS-STRIPE-TEST-LOT2-2026-11-21.md (4 add-ons : achat, droits, annulation réussis).

### B10 : Suppression de compte complète (toutes les tables, deux organisations, orphelins)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Trois chemins de suppression oubliaient jusqu'à 100 tables sur 114 (#162) : risque RGPD et orphelins.
- **Fichiers** : 4 (dont 3 tests). Principaux : `src/services/account-deletion.ts`.
- **PR sources** : #162, #163, #390. **Migrations** : aucune. **Dépendances** : M01.
- **Conflits avec le code récent de Flowpoint** : account-deletion.ts modifié des deux côtés ; tables ajoutées par Flowpoint (CRM, GBP, Behavioral, Market Intel) à inclure.
- **Preuve de validation** : Tests DB org-deletion-orphans/two-orgs.

### B11 : Quotas annoncés réellement appliqués : CORE_QUOTAS dérivé des plans, exports fail-closed, plafond DataForSEO
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Facturation ; **lot** : Lot 2 ; **risque** : eleve ; **effort** : 4 j.
- **Description et vérification** : Plafond DataForSEO (#160), quotas d'export fiables et fail-closed (#363), CORE_QUOTAS dérivé de PLAN_DEFINITIONS, plan agency = Ultra (#385). Aller-retour des quotas Ultra (#324 : 2 000, puis #335 : retour à 1 000) : valeur finale de Test-Replit à confirmer par le propriétaire.
- **Fichiers** : 17 (dont 9 tests). Principaux : `src/lib/plans.ts`, `src/services/org-data.ts`, `src/lib/config.ts`, `src/routes/org-data-export.ts`, `src/routes/plans.ts`.
- **PR sources** : #160, #198, #261, #324, #335, #363, #385. **Migrations** : aucune. **Dépendances** : B01.
- **Conflits avec le code récent de Flowpoint** : lib/plans.ts : 909 lignes de différence, modifié des deux côtés (catalogue add-ons) : reprise ciblée des seuls quotas, jamais du fichier.
- **Preuve de validation** : Tests DB quota-coverage, export-quota.

### B12 : Ledger vendeur, commissions, attribution
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Facturation ; **lot** : Déjà en production ; **risque** : faible ; **effort** : 0.5 j.
- **Description et vérification** : Vérifié : seller-attribution et routes admin existent des deux côtés (écarts minimes) ; ledger vendeur sur Flowpoint depuis #33.
- **Fichiers** : 5 (dont 2 tests). Principaux : `src/routes/admin.ts`, `tools/seller-e2e-cert.mjs`, `src/services/seller-attribution.ts`.
- **PR sources** : #22, #23, #27, #30, #33. **Migrations** : 018. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : routes/admin.ts : ne rien reprendre sans lecture.
- **Preuve de validation** : Tests seller-admin-routes.

### S01 : Défense CSRF par contrôle Origin/Referer, CORS en liste blanche, cookie de session SameSite=Lax
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : eleve ; **effort** : 3 j.
- **Description et vérification** : Vérifié : Flowpoint n'a ni csrfOrigin ni cors-policy ; son cookie de session est posé avec sameSite 'none' en production. Test-Replit refuse les origines non listées sur les méthodes d'écriture et pose SameSite=Lax. Vérifier les origines autorisées avant bascule (risque de déconnexion).
- **Fichiers** : 7 (dont 2 tests). Principaux : `src/routes/security.ts`, `src/app.ts`, `src/middlewares/csrfOrigin.ts`, `src/lib/cors-policy.ts`, `src/lib/session-cookie.ts`.
- **PR sources** : #362. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : app.ts modifié des deux côtés ; routes/auth.ts et team.ts (RLS #636).
- **Preuve de validation** : Tests csrf-cors-origin ; pas de certification navigateur multi-origines.

### S02 : Jetons et authentification durcis : plus de secret JWT en dur, jeton invalide refusé, jeton en query limité au SSE, comparaisons en temps constant, démarrage fail-closed
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : eleve ; **effort** : 3 j.
- **Description et vérification** : Supprime les replis de secrets en dur. Flowpoint contient encore un repli 'dev-secret-change-me-in-prod-min32chars' dans services/behavioral-session-auth.ts (fichier propre à Flowpoint, à durcir sans le supprimer).
- **Fichiers** : 14 (dont 7 tests). Principaux : `src/lib/security-config.ts`, `src/routes/admin-conversion.ts`, `src/middlewares/requireAuth.ts`, `src/lib/access-config.ts`, `src/lib/auth-token.ts`.
- **PR sources** : #244, #360, #378. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : requireAuth.ts, orgContext.ts (RLS #636), index.ts ; behavioral-session-auth.ts n'existe que sur Flowpoint.
- **Preuve de validation** : Tests auth-token-hardening, security-config, requireAuth-dev-bypass.

### S03 : Politique de demande de connexion (lien magique) : anti-énumération de comptes, réponses uniformes, limitation
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Inscription/Auth ; **lot** : Lot 3 / Lot 4 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Fermeture de l'énumération de comptes (#178) et politique de demande de lien magique. Sert A05.
- **Fichiers** : 7 (dont 5 tests). Principaux : `src/services/login-request-policy.ts`, `src/middlewares/rateLimiter.ts`.
- **PR sources** : #178, #330, #423. **Migrations** : aucune. **Dépendances** : S02.
- **Conflits avec le code récent de Flowpoint** : routes/auth.ts, rateLimiter.ts.
- **Preuve de validation** : Tests login-request-enumeration/behavior.

### S04 : OAuth sécurisé : state lié au navigateur, nonce Apple, e-mail vérifié, inscription Google (compte existant, e-mail normalisé, transaction)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : eleve ; **effort** : 3 j.
- **Description et vérification** : state OAuth lié au navigateur, nonce Apple ; Google : e-mail vérifié obligatoire, compte existant géré (409), transaction unique.
- **Fichiers** : 5 (dont 2 tests). Principaux : `src/routes/auth.ts`, `src/services/oauth-state.ts`, `src/services/apple-id-token.ts`.
- **PR sources** : #367, #371. **Migrations** : aucune. **Dépendances** : S02.
- **Conflits avec le code récent de Flowpoint** : routes/auth.ts partagé avec S01, S03, A01, A03, A05 : un seul propriétaire de fichier à la fois.
- **Preuve de validation** : Tests oauth-login-security, google-signup-account-guard.

### S05 : Garde de rôle en écriture par défaut, politique RBAC V1, palette de commandes soumise aux permissions
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : eleve ; **effort** : 3 j.
- **Description et vérification** : Un rôle absent ne vaut plus 'propriétaire' (H4), les routes d'écriture exigent un rôle d'écriture par défaut (C-04), politique V1 validée.
- **Fichiers** : 9 (dont 5 tests). Principaux : `src/middlewares/writeRoleGuard.ts`, `src/routes/index.ts`, `src/routes/permissions.ts`, `src/middlewares/requireRole.ts`.
- **PR sources** : #129, #130, #133, #373, #418. **Migrations** : aucune. **Dépendances** : S02.
- **Conflits avec le code récent de Flowpoint** : routes/index.ts (montage : Flowpoint a ajouté les routes d'add-ons) ; requireRole.ts utilisé par la RLS.
- **Preuve de validation** : Tests write-role-guard/inventory, rbac-policy-v1.

### S06 : Moteur de permissions Enterprise : rôles personnalisés appliqués
- **Statut** : EXPÉRIMENTALE ; **catégorie** : Sécurité ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 3 j.
- **Description et vérification** : Contradiction documentaire : #209 'Enforce custom roles' vs docs/LIMITATIONS-BETA2.md (6/12) : les permissions personnalisées ne sont pas appliquées. Add-on 'inclus seulement (non vendable)' (#583). Statut non tranché.
- **Fichiers** : 2 (dont 1 tests). Principaux : `src/services/enterprise-permission-engine.ts`.
- **PR sources** : #209, #233. **Migrations** : aucune. **Dépendances** : S05.
- **Conflits avec le code récent de Flowpoint** : requireRole.ts, permissions.ts.
- **Preuve de validation** : Test enterprise-permission-engine ; contredit par la doc de limitations.

### S07 : Sorties réseau protégées (SSRF) : webhooks épinglés, concurrents, sondes de moniteurs, plages IPv6 spéciales
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Vérifié : Flowpoint a un équivalent distinct (lib/safe-outbound-fetch.ts + lib/public-ip.ts, résolution et épinglage DNS, utilisés par routes/integrations.ts et integrations-service.ts) : l'objectif de #359/#615/#623 est atteint autrement. Reste : classifieur url-fetcher NAT64/6to4/Teredo (#617), garde du fetch de concurrents (#364), sonde de moniteur à DNS épinglé (#380) ; vérifier le refus des littéraux IPv6 (#623).
- **Fichiers** : 15 (dont 7 tests). Principaux : `src/routes/integrations.ts`, `src/services/webhook-url-safety.ts`, `src/services/url-fetcher.ts`, `src/services/integrations-service.ts`, `src/services/integration-response.ts`.
- **PR sources** : #359, #364, #380, #615, #617, #623. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : url-fetcher.ts, competitor-analysis-service.ts, monitor-cron.ts (lot 1 porté).
- **Preuve de validation** : Tests webhook-ssrf-pinning, url-fetcher-ipv6, competitor-ssrf.

### S08 : Isolation inter-organisations des add-ons et routes (BetterStack, GBP, audits d'agence, classements, Behavioral)
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Sécurité ; **lot** : Lot 3 / Lot 5 ; **risque** : moyen ; **effort** : 1.5 j.
- **Description et vérification** : Vérifié : isolation des add-ons dans #588/#589/#631 ; betterstack-service.ts de Flowpoint plus complet que celui de Test-Replit. Reste à examiner : #370 (404 inter-organisations, identifiants GBP non prévisibles).
- **Fichiers** : 8 (dont 5 tests). Principaux : `src/services/betterstack-service.ts`, `src/routes/betterstack.ts`, `src/routes/gbp-posts.ts`.
- **PR sources** : #161, #226, #260, #346, #370, #559. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Fichiers betterstack* plus récents sur Flowpoint : ne rien écraser.
- **Preuve de validation** : Tests d'isolation sur base réelle côté Test-Replit.

### S09 : Application de la RLS et portes de déploiement : rls-enforcement, rls-guc-repair, schéma attesté, policies activity_logs, tables d'identité et pré-compte
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : eleve ; **effort** : 4 j.
- **Description et vérification** : Application de RLS au démarrage, réparation des GUC, attestation de la base visée, policies checkout_post_tokens/activity_logs. CHEVAUCHE le chantier RLS (PR #636 et branches rls-*) : ne pas porter avant fusion de #636 ; ne reprendre ensuite que ce qui n'y figure pas.
- **Fichiers** : 26 (dont 18 tests). Principaux : `lib/db/src/rls-enforcement.ts`, `src/services/garde-cible-base.ts`, `src/services/rls-guc-repair.ts`, `src/services/schema-gate-status.ts`, `src/lib/url-base.ts`.
- **PR sources** : #148, #149, #150, #152, #154, #170, #171, #266 …. **Migrations** : 026. **Dépendances** : RLS #636, M01.
- **Conflits avec le code récent de Flowpoint** : Communs avec #636 : init-rls-migration.ts, lib/db/src/index.ts, billing-context, store, orgContext.
- **Preuve de validation** : Tests DB d'isolation inter-organisations ; état RLS réel exposé (#382).

### S10 : Journaux sans données personnelles ni jetons
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : faible ; **effort** : 1.5 j.
- **Description et vérification** : Masquage central des e-mails, téléphones, en-têtes dans logger.ts ; un jeton d'inscription partait en clair (#159).
- **Fichiers** : 3 (dont 2 tests). Principaux : `src/lib/logger.ts`.
- **PR sources** : #159, #169, #365. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : logger.ts commun (faible).
- **Preuve de validation** : Tests logger-pii/redaction.

### S11 : Paramètres de requête entiers lus strictement et bornés (limit, days, page, offset) sur ~12 routes
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Une limite négative ou non entière est refusée ; correction de l'ordre des routes /audits/schedules (#471).
- **Fichiers** : 27 (dont 10 tests). Principaux : `src/routes/keywords.ts`, `src/routes/monitors.ts`, `src/lib/carry-params.ts`, `src/routes/location.ts`, `src/routes/competitors.ts`.
- **PR sources** : #443, #449, #458, #460, #463, #467, #468, #469 …. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Routes touchées par la RLS (#636) : rebaser après #636.
- **Preuve de validation** : Tests query-params + routes.

### S12 : Délais sur les sorties réseau, cycle de vie des flux IA, sonde de disponibilité /healthz/ready
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : faible ; **effort** : 1.5 j.
- **Description et vérification** : withTimeout borné et nettoyé ; 24 sorties réseau avec délai dont 6 sur le chemin de connexion.
- **Fichiers** : 6 (dont 3 tests). Principaux : `src/services/readiness.ts`, `src/lib/with-timeout.ts`, `src/routes/health.ts`.
- **PR sources** : #151, #163, #176, #177, #334. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : health.ts.
- **Preuve de validation** : Tests with-timeout, readiness.

### S13 : Sessions : révocation et liste des sessions
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : faible ; **effort** : 1 j.
- **Description et vérification** : Révocation et liste des sessions (D-08).
- **Fichiers** : 2 (dont 2 tests). Principaux : aucun fichier de différence (propre à Flowpoint).
- **PR sources** : #132, #384. **Migrations** : aucune. **Dépendances** : S02.
- **Conflits avec le code récent de Flowpoint** : routes/security.ts, sessions.ts.
- **Preuve de validation** : Tests session_revocation, security-session-revoke.

### S14 : SSO : états explicites 'options non appliquées'
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : moyen ; **effort** : 0.5 j.
- **Description et vérification** : Les options SSO non appliquées sont signalées (C-11). Flowpoint possède saml-sso.ts et plus de routes SSO (#631) absents de Test-Replit : ne reprendre que l'état explicite.
- **Fichiers** : 4 (dont 2 tests). Principaux : `src/routes/sso.ts`, `src/services/sso-service.ts`.
- **PR sources** : #381. **Migrations** : 022. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : routes/sso.ts : Flowpoint plus riche.
- **Preuve de validation** : Tests sso-options-not-applied, sso-readiness.

### S15 : TLS Supabase : un seul contexte pour le pool, certificat du pooler
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : moyen ; **effort** : 1.5 j.
- **Description et vérification** : Un seul SecureContext TLS pour tout le pool (OOM de flowpoint-test, #207). Recoupe le lot 1 et la RLS.
- **Fichiers** : 5 (dont 3 tests). Principaux : `lib/db/src/index.ts`, `lib/db/src/ssl-supabase.ts`.
- **PR sources** : #169, #207. **Migrations** : aucune. **Dépendances** : RLS #636.
- **Conflits avec le code récent de Flowpoint** : lib/db/src/index.ts touché par lot 1 et RLS.
- **Preuve de validation** : Tests ssl-supabase, pool-taille.

### S16 : Correctifs de dépendances (audit du 18/10)
- **Statut** : OBSOLÈTE ; **catégorie** : Sécurité ; **lot** : Lot 3 ; **risque** : faible ; **effort** : 0.5 j.
- **Description et vérification** : Audit daté d'octobre : ne pas porter le lockfile ; relancer 'pnpm audit' sur Flowpoint et corriger à neuf.
- **Fichiers** : 4 (dont 0 tests). Principaux : `pnpm-lock.yaml`, `security/dependency-audit-2026-10-18.md`, `package.json`, `pnpm-workspace.yaml`.
- **PR sources** : #188. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : pnpm-lock.yaml divergent.
- **Preuve de validation** : Document daté du 18/10.

### A01 : Nouveau formulaire d'inscription minimal : prénom, nom, e-mail professionnel (+ champ piège anti-robot)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Inscription/Auth ; **lot** : Lot 4 ; **risque** : eleve ; **effort** : 2 j.
- **Description et vérification** : Vérifié dans le HTML : signin.html de Test-Replit n'a que 3 champs visibles (firstName, lastName, email) plus le champ piège _hp (4 balises input) ; Flowpoint en a 10 (prénom, nom, e-mail, société, pays, adresse, ville, code postal, téléphone, TVA). À clarifier : un formulaire 'à quatre champs' correspond à 3 champs + 1 piège. Adresse de facturation et TVA sont collectées par Stripe ; le serveur accepte encore les anciens champs.
- **Fichiers** : 3 (dont 2 tests). Principaux : `artifacts/flowpoint-export/signin.html`.
- **PR sources** : #417, #419. **Migrations** : aucune. **Dépendances** : A02, B04.
- **Conflits avec le code récent de Flowpoint** : signin.html ; auth.ts et public-billing.ts (pre-register).
- **Preuve de validation** : Tests signup-preregister-champs-minimaux, signin-mesure-tunnel ; parcours réel Stripe TEST du 13/11 (la suite Playwright reste à mettre à jour : #companyName etc.).

### A02 : Tunnel d'achat en anglais intégral, essai gratuit mis en avant, thèmes clair/sombre, pages de retour (signin, checkout, success, cancel, pricing)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Inscription/Auth ; **lot** : Lot 4 ; **risque** : eleve ; **effort** : 6 j.
- **Description et vérification** : Anglais par défaut, bouton de plan direct vers inscription/paiement (#374), écran plan d'abord en essai (#421), thèmes (#419), cartes tarifs mobiles 44 px (#435). pricing.html : Flowpoint est plus récent (add-ons globalMonitoring/slaMonitoring 'available' après #631, 'coming_soon' sur Test-Replit) : ne pas écraser. Flowpoint-only à conserver : checkout.js et funnel-tracking.js (mesure de conversion).
- **Fichiers** : 25 (dont 10 tests). Principaux : `artifacts/flowpoint-export/billing-i18n-en.js`, `src/frontend/billing-i18n-en.js`, `artifacts/flowpoint-export/checkout-return.html`, `artifacts/flowpoint-export/success.html`, `artifacts/flowpoint-export/checkout-payment.html`.
- **PR sources** : #299, #300, #301, #302, #303, #374, #419, #421 …. **Migrations** : aucune. **Dépendances** : M01.
- **Conflits avec le code récent de Flowpoint** : pricing.html, checkout*.html, success.html modifiés des deux côtés ; checkout.js/funnel-tracking.js (Flowpoint-only) référencés par les pages.
- **Preuve de validation** : docs/audits/flowpoint-english-certification-2026-10-25.md (routes publiques revérifiées en EN) ; tests statiques ; Playwright sur faux Stripe.

### A03 : Langue : anglais par défaut, résolution utilisateur > organisation > anglais, langue d'inscription conservée, continuité ?lang= site vitrine -> application
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Inscription/Auth ; **lot** : Lot 4 ; **risque** : eleve ; **effort** : 4 j.
- **Description et vérification** : pending_signups.language puis user_prefs.settings.language / organizations.language à l'activation (sans écraser un choix existant) ; cookie court fp_signup_lang pour Google. La colonne pending_signups.language est ajoutée par ALTER IF NOT EXISTS au démarrage (à passer en migration additive numérotée). 12 langues.
- **Fichiers** : 19 (dont 10 tests). Principaux : `artifacts/flowpoint-export/settings-i18n-en.js`, `src/frontend/settings-i18n-en.js`, `scripts/audit-langues.mjs`, `artifacts/flowpoint-export/fp-backend.js`, `scripts/audit-langues-baseline.json`.
- **PR sources** : #299, #422, #433. **Migrations** : aucune. **Dépendances** : A01, M01.
- **Conflits avec le code récent de Flowpoint** : fp-locale.js (quasi identique), fp-backend.js, stripe-webhook.ts, public-billing.ts, dashboard.js.
- **Preuve de validation** : Tests DB signup-language-db, audit-langues, certification EN du 25/10 ; autres langues non certifiées en navigateur.

### A04 : E-mails transactionnels localisés (connexion, activation, factures, alertes, équipe, rapports)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Inscription/Auth ; **lot** : Lot 4 ; **risque** : eleve ; **effort** : 4 j.
- **Description et vérification** : Les e-mails lisent la langue du destinataire (organisation) ; email-copy.ts (1 296 lignes de textes) et email-localization.ts. mailer.ts a divergé : Flowpoint +609 lignes propres (rapports d'agence), TR +746.
- **Fichiers** : 9 (dont 5 tests). Principaux : `src/services/mailer.ts`, `src/services/email-copy.ts`, `src/services/email-localization.ts`, `src/services/alert-events-service.ts`.
- **PR sources** : #423. **Migrations** : aucune. **Dépendances** : A03.
- **Conflits avec le code récent de Flowpoint** : mailer.ts, routes/reports.ts, agency-report-scheduler : fusionner les deux comportements.
- **Preuve de validation** : Tests email-copy/localization ; aucune livraison réelle certifiée.

### A05 : Connexion : pages login / login-verify (lien magique), acceptation d'invitation, vue de rapport partagé
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Inscription/Auth ; **lot** : Lot 4 ; **risque** : moyen ; **effort** : 3 j.
- **Description et vérification** : Pages en anglais avec repli, thème partagé, contenu utilisateur protégé de la traduction ; report-view adapte la forme réelle de l'API publique (rapport fantôme et faux lien de partage supprimés, D-05).
- **Fichiers** : 8 (dont 3 tests). Principaux : `artifacts/flowpoint-export/login.html`, `artifacts/flowpoint-export/report-view.html`, `artifacts/flowpoint-export/login-verify.html`, `artifacts/flowpoint-export/accept-invitation.html`, `artifacts/flowpoint-export/login-verify.js`.
- **PR sources** : #300, #309, #330, #369, #419. **Migrations** : aucune. **Dépendances** : A02, A03, S03.
- **Conflits avec le code récent de Flowpoint** : Peu de conflits (login*.html non modifiés côté Flowpoint depuis la base).
- **Preuve de validation** : Tests statiques, report-share-frontend, certification EN.

### A06 : Mesure du tunnel : corrections D2/D3/D6/D9 (jeton hors clé, add-ons sans trial_activated, visiteurs fp-test-, CTA fermé)
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Conversion ; **lot** : Lot 4 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Vérifié : #189/#225/#462/#464/#465 de Flowpoint portent l'essentiel (funnel-events.ts de Flowpoint est plus complet). Reste : corrections D3/D6/D9 (gardes et tests), sans écraser funnel-events.ts.
- **Fichiers** : 5 (dont 4 tests). Principaux : `src/services/funnel-events.ts`.
- **PR sources** : #178, #180, #184, #186, #187, #429, #437, #451 …. **Migrations** : aucune. **Dépendances** : A02.
- **Conflits avec le code récent de Flowpoint** : funnel-events.ts : Flowpoint plus riche ; funnel-tracking.js et checkout.js propres à Flowpoint.
- **Preuve de validation** : Tests DB funnel-events ; certification conversion partielle du 14/11.

### P01 : Catalogue commercial 8 sections / 32 cartes et catalogue de référence versionné
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : faible ; **effort** : 0.5 j.
- **Description et vérification** : Vérifié : addon-catalog.reference.json et le test bloquant existent sur Flowpoint (#550, #591). L'écart restant vient de décisions plus récentes de Flowpoint (#631/#632) : ne pas porter.
- **Fichiers** : 5 (dont 2 tests). Principaux : `src/lib/addon-catalog.reference.json`, `docs/beta2-addon-matrix.md`, `docs/MATRICE-ADDONS-BETA2.md`.
- **PR sources** : #518, #520, #521, #549, #550, #591, #593. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : pricing.html, plans.ts.
- **Preuve de validation** : Test bloquant du catalogue sur les deux branches.

### P02 : Add-ons SEO/Local/Conversion/Reporting/IA des lots 1 et 2 (Organic Campaign Tracker, Technical SEO Fix, Agency Portfolio, Local Landing, Local Presence, GBP Performance, Keyword Domination, Content Decay, Local Maps, Market Intelligence, Forecasting, Revenue Leak, Behavioral, AI Executive, Agency Reporting, Global/SLA Monitoring)
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Vérifié par existence et identité des fichiers sur Flowpoint (agency-reporting, executive-report-facts, revenue-leak-service, cro-service, gbp-performance, seo-change-impact, organic-campaign-tracker, technical-seo-fix-verification, agency-portfolio-priorities, crm/hubspot, ai-operation-lease... identiques ou plus riches). PR de portage : #546-#548, #551, #585-#589, #631, #632. Les fichiers de ce regroupement qui diffèrent encore sont surtout des fichiers où Flowpoint est PLUS RÉCENT ou touchés par la RLS ; l'écart utile est traité par P11, S08, S11 et D01.
- **Fichiers** : 99 (dont 54 tests). Principaux : `src/services/init-data-tables.ts`, `src/routes/white-label.ts`, `src/services/forecasting-service.ts`, `src/routes/reports.ts`, `src/routes/me.ts`.
- **PR sources** : #183, #190, #196, #199, #201, #205, #206, #227 …. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Beaucoup de fichiers migrés vers req.orgDb par #636 : rien à porter dans ce regroupement sans rebase.
- **Preuve de validation** : docs/CERTIFICATION-ADDONS-STRIPE-TEST-LOT2-2026-11-21.md (achat/droits réussis pour 4 add-ons, résultats non vérifiés sans intégration Google réelle) ; matrice : plusieurs add-ons 'Partiel' ou 'Bloqué externe'.

### P03 : Add-ons plus récents propres à Flowpoint (AI Content Strategist, SAML/SSO, tables CRM, GBP posting, Market Intelligence, Behavioral CRO, DISABLE_BACKGROUND_JOBS)
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : eleve ; **effort** : 0 j.
- **Description et vérification** : Fichiers présents UNIQUEMENT sur Flowpoint : une fusion à l'aveugle de Test-Replit les supprimerait (112 fichiers marqués supprimés dans le diff). À PRÉSERVER.
- **Fichiers** : 0 (dont 0 tests). Principaux : aucun fichier de différence (propre à Flowpoint).
- **PR sources** : #546, #547, #548, #551, #606, #631. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Risque de suppression silencieuse en cas de fusion globale.
- **Preuve de validation** : Tests propres à Flowpoint (crm-tables-db, market-intel-tables-db, behavioral-chain-db...).

### P04 : AI Workspace Launch (assistant de lancement) : historique, rapport hebdomadaire, sorties
- **Statut** : OBSOLÈTE ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : faible ; **effort** : 0 j.
- **Description et vérification** : Retiré définitivement de l'offre des deux côtés (#554 Flowpoint, #555 Test-Replit) ; routes en 410 ADDON_REMOVED. awl-history, awl-weekly-report, workspace-launch-output restent sur Test-Replit sans appelant utile. Ne pas porter. (addons.ts et addons-service.ts regroupés ici : diffs liés au retrait et à la RLS.)
- **Fichiers** : 9 (dont 3 tests). Principaux : `src/services/awl-weekly-report.ts`, `src/services/workspace-launch-output.ts`, `src/routes/addons.ts`, `src/services/awl-history.ts`, `src/services/addons-service.ts`.
- **PR sources** : #191, #203, #235, #236, #237, #248, #255, #258 …. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Aucun si non porté.
- **Preuve de validation** : Décision du propriétaire du 24/11.

### P05 : Tests A/B assistés par IA : variantes stables, hypothèses, télémétrie v2, échecs d'écriture rapportés
- **Statut** : OBSOLÈTE ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 3 j.
- **Description et vérification** : La clé abTestingAI est dans RETIRED_ADDONS sur les deux branches (non commercialisée, droits conservés). routes/ab-testing.ts, suggestion et tests n'existent que sur Test-Replit. Ne pas porter sauf décision de remise en vente.
- **Fichiers** : 6 (dont 4 tests). Principaux : `src/routes/ab-testing.ts`, `src/services/ab-testing-suggestion.ts`.
- **PR sources** : #185, #229, #231, #239, #246, #252, #256, #257. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Aucun aujourd'hui.
- **Preuve de validation** : Tests DB ab-testing-*, mais add-on retiré.

### P06 : Domaine personnalisé automatisé via l'API Render (white-label)
- **Statut** : EXPÉRIMENTALE ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : eleve ; **effort** : 5 j.
- **Description et vérification** : customDomain est coming_soon ; dépend de l'API Render, d'une exception RESERVED_DOMAIN désactivée par défaut et d'un hôte de certification QA. Pas de preuve de bout en bout. Ne pas promouvoir sans décision et environnement Render dédié.
- **Fichiers** : 7 (dont 3 tests). Principaux : `src/services/custom-domain-service.ts`, `src/middlewares/customDomainHost.ts`, `tools/custom-domain-cert-preflight.ts`, `tools/CUSTOM_DOMAIN_CERTIFICATION.md`.
- **PR sources** : #327, #328, #329, #331, #332, #333. **Migrations** : aucune. **Dépendances** : S01.
- **Conflits avec le code récent de Flowpoint** : routes/white-label.ts (TR +410), app.ts.
- **Preuve de validation** : tools/CUSTOM_DOMAIN_CERTIFICATION.md (préflight non exécuté en production).

### P07 : Google Search Console : OAuth isolé, stockage des jetons, schéma réparé au démarrage, synchronisation quotidienne
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Intégrations ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 3 j.
- **Description et vérification** : Complète les add-ons GSC (Content Decay, Local Landing, Organic Campaign Tracker). Flowpoint a google_tokens (#581) mais pas le stockage isolé.
- **Fichiers** : 2 (dont 0 tests). Principaux : `src/scripts/gsc-daily-sync.ts`, `GSC_RENDER_CRON.md`.
- **PR sources** : #216, #268, #604. **Migrations** : aucune. **Dépendances** : M01, RLS #636.
- **Conflits avec le code récent de Flowpoint** : google-service.ts et gsc-service.ts (RLS #636 : google).
- **Preuve de validation** : Tests DB gsc-oauth-schema-db, gsc-oauth-service.

### P08 : Emplacements GBP achetés appliqués à la synchronisation, paramètres GBP Performance idempotents
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 1.5 j.
- **Description et vérification** : Les emplacements GBP achetés sont appliqués (#208) ; initialisation idempotente du schéma (#347).
- **Fichiers** : 2 (dont 1 tests). Principaux : `src/services/gbp-location-quota.ts`.
- **PR sources** : #208, #347. **Migrations** : aucune. **Dépendances** : P07.
- **Conflits avec le code récent de Flowpoint** : google-service.ts.
- **Preuve de validation** : Tests gbp-location-quota.

### P09 : Automatisations honnêtes : n'activer que ce que le backend exécute, capacités, planification des workflows
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 3 j.
- **Description et vérification** : #377 : une automatisation ne s'active que si le backend l'exécute. #197 planification des workflows IA : la clé aiWorkflows est retirée de la vente : vérifier l'utilité avant de porter workflow-schedule-cron.
- **Fichiers** : 7 (dont 4 tests). Principaux : `src/services/automation-service.ts`, `src/services/workflow-schedule-cron.ts`, `src/routes/automation.ts`.
- **PR sources** : #197, #377. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : automation-service.ts ; Flowpoint #632 (Zapier/Make déclenchés).
- **Preuve de validation** : Tests automation-honesty, automation-capabilities.

### P10 : SEO avancé côté interface : optimisation de contenu dans le détail d'audit, missions issues de mots-clés réels
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 2 j.
- **Description et vérification** : Deux scripts front (content-optimization-addon.js, seo-missions-addon.js) absents de Flowpoint ; routes du Lab déjà en grande partie présentes.
- **Fichiers** : 4 (dont 1 tests). Principaux : `e2e/parcours/advanced-seo-lab.spec.mjs`, `artifacts/flowpoint-export/content-optimization-addon.js`, `artifacts/flowpoint-export/seo-missions-addon.js`.
- **PR sources** : #210, #211, #352, #358. **Migrations** : aucune. **Dépendances** : P11.
- **Conflits avec le code récent de Flowpoint** : dashboard.html/dashboard.js.
- **Preuve de validation** : Tests seo-data-panels, advanced-seo-lab.

### P11 : Honnêteté des données : plus de zéros, gains ou rapports inventés (visibilité IA, backlinks, citations locales, KPI d'audit, Quick Wins, recommandations Local, heatmaps, CRO réel)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Add-ons/Produit ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 5 j.
- **Description et vérification** : Corrections 'jamais de donnée inventée' (D-01 à D-08). Une partie est déjà sur Flowpoint (behavioral/revenue leak #551, GBP publication #547) ; le reste (SEO/Local/rapports/Overview) ne l'est pas : tests orphelins côté Flowpoint.
- **Fichiers** : 3 (dont 3 tests). Principaux : aucun fichier de différence (propre à Flowpoint).
- **PR sources** : #212, #213, #214, #264, #265, #272, #285, #338 …. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : reports.ts, seo.ts, overview-service.ts (RLS #636).
- **Preuve de validation** : Tests ciblés par PR ; pas de certification navigateur.

### P12 : Intégration GitHub (OAuth, dépôts, chiffrement AES-256-GCM des jetons)
- **Statut** : EXPÉRIMENTALE ; **catégorie** : Intégrations ; **lot** : Lot 5 ; **risque** : moyen ; **effort** : 4 j.
- **Description et vérification** : Chantier arrêté, PR #610 en brouillon, aucune certification, absent de l'offre. Ne pas promouvoir.
- **Fichiers** : 10 (dont 4 tests). Principaux : `src/services/github-service.ts`, `src/routes/github.ts`, `src/services/github-oauth-state.ts`, `src/lib/github-token-crypto.ts`, `src/services/github-integration-schema.ts`.
- **PR sources** : #608, #611, #612. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : routes/github.ts existe aussi sur Flowpoint.
- **Preuve de validation** : Aucune.

### P13 : CRM HubSpot (OAuth2, jetons chiffrés, synchronisation idempotente, webhooks signés) et échec fermé des intégrations CRM incomplètes
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Intégrations ; **lot** : Lot 5 ; **risque** : eleve ; **effort** : 0 j.
- **Description et vérification** : Vérifié : services/crm/hubspot.ts, crm-core.ts et les tables CRM sont sur Flowpoint (#548, #631) ; HubSpot non certifié des deux côtés. Chantier HubSpot/CRM en cours : ne pas toucher.
- **Fichiers** : 1 (dont 0 tests). Principaux : `docs/CRM-INTEGRATIONS.md`.
- **PR sources** : #326, #440, #442, #548, #582. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Chantier parallèle HubSpot/CRM.
- **Preuve de validation** : docs/CERTIFICATION-HUBSPOT-PROTOCOLE.md : protocole, pas de certification.

### D01 : Tableau de bord : onboarding six étapes, anglais par défaut et langue du compte, indicateurs honnêtes, palette soumise aux permissions, couleur white-label, rafraîchissement sans perte des réglages, mobile
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Tableau de bord/UI ; **lot** : Transverse ; **risque** : eleve ; **effort** : 10 j.
- **Description et vérification** : dashboard.js : 12 542 lignes de différence (Test-Replit +7 987, Flowpoint +4 555). Flowpoint contient des panneaux d'add-ons plus récents (#631) absents de Test-Replit ; Test-Replit contient l'i18n, l'onboarding et les corrections de rendu. Deux copies du fichier (src/frontend et flowpoint-export) ont divergé. Portage par blocs fonctionnels, jamais par fichier. La vérification navigateur des routes privées est BLOCKED dans la certification i18n.
- **Fichiers** : 13 (dont 8 tests). Principaux : `src/frontend/dashboard.js`, `artifacts/flowpoint-export/dashboard.js`, `docs/audits/dashboard-private-i18n-matrix-2026-10-26.md`, `artifacts/flowpoint-export/dashboard.html`, `artifacts/flowpoint-export/dashboard.css`.
- **PR sources** : #126, #127, #128, #130, #134, #179, #232, #299 …. **Migrations** : aucune. **Dépendances** : A03, S05.
- **Conflits avec le code récent de Flowpoint** : Fichier le plus risqué du programme ; panneaux d'add-ons de Flowpoint à conserver.
- **Preuve de validation** : Tests statiques (31 i18n, dashboard-render-regressions) ; certification navigateur des routes privées non faite.

### D02 : Tableaux de bord de conversion globaux et sortants (administration, lecture seule)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Conversion ; **lot** : Lot 5 ; **risque** : faible ; **effort** : 2 j.
- **Description et vérification** : Page /admin-conversion et routes admin en lecture seule alimentées par funnel_events.
- **Fichiers** : 5 (dont 3 tests). Principaux : `src/services/conversion-dashboards.ts`, `artifacts/flowpoint-export/admin-conversion.html`.
- **PR sources** : #434, #439. **Migrations** : aucune. **Dépendances** : S02.
- **Conflits avec le code récent de Flowpoint** : routes/index.ts (montage).
- **Preuve de validation** : Tests admin-conversion + conversion-dashboards-db.

### D03 : Conversion SaaS -> AI Lab (côté SaaS uniquement) : fp_lid, file durable, rejeu borné, fp_lid synthétique jamais envoyé
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Conversion ; **lot** : Déjà en production ; **risque** : faible ; **effort** : 0.5 j.
- **Description et vérification** : Vérifié : lib/conversion-outbox.ts, conversion-events, conversion-observations, growth-facts sont identiques sur Flowpoint (#120, #125, #221, #462, #465, #618). Restent des tests de certification du contrat AI Lab (ai-lab-conversion-certification.test.ts + fixture figée). Hors orchestrateur/AI Lab.
- **Fichiers** : 11 (dont 6 tests). Principaux : `scripts/certify-conversion-local.mjs`, `e2e-growth-server.ts`, `vitest.growth-e2e.config.ts`, `src/routes/conversion-opportunity-engine.ts`, `src/routes/conversion.ts`.
- **PR sources** : #119, #120, #121, #122, #218, #220, #221, #429 …. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Aucun.
- **Preuve de validation** : docs/CERTIFICATION-CONVERSION-AI-LAB-2026-11-14.md : statut PARTIEL (réception de bout en bout par AI Lab non prouvée).

### D04 : Lot 1 : pool PostgreSQL, cron échelonné, bail IA, sonde périmée, fréquence des moniteurs
- **Statut** : DÉJÀ PORTÉE ; **catégorie** : Outillage/CI/Tests ; **lot** : Lot 1 ; **risque** : faible ; **effort** : 0 j.
- **Description et vérification** : Déjà porté par #622.
- **Fichiers** : 2 (dont 2 tests). Principaux : aucun fichier de différence (propre à Flowpoint).
- **PR sources** : #614, #616, #620, #621. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Aucun.
- **Preuve de validation** : CI de #622.

### O01 : Suites de certification navigateur et Stripe TEST réel (Playwright, harnais faux Stripe, tools/certification-*)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Outillage/CI/Tests ; **lot** : Outillage ; **risque** : faible ; **effort** : 3 j.
- **Description et vérification** : Outillage de certification : à ne pas promouvoir seul ; sert de preuve du programme (rejeu sur le commit porté, hors production). La suite Stripe réelle remplit encore l'ancien formulaire : à adapter avant rejeu.
- **Fichiers** : 101 (dont 48 tests). Principaux : `e2e/parcours/10-addons-authorises.spec.mjs`, `tools/certify-addons.mjs`, `e2e/helpers/stripe-test-resource-cleanup.mjs`, `e2e/parcours/checkout-abandonment.spec.mjs`, `tools/e2e-addon-cert.mjs`.
- **PR sources** : #164, #395, #444, #448, #450, #488, #497. **Migrations** : aucune. **Dépendances** : A01.
- **Conflits avec le code récent de Flowpoint** : Aucun fichier d'exécution.
- **Preuve de validation** : docs/CERTIFICATION-NAVIGATEUR.md, docs/CERTIFICATION-STRIPE-REEL.md.

### O02 : CI de tests : clé include unique, exclusions documentées, garde-fou anti-tests-orphelins, scripts d'audit
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Outillage/CI/Tests ; **lot** : Outillage ; **risque** : moyen ; **effort** : 1 j.
- **Description et vérification** : La config vitest de Flowpoint (liste include explicite) ne doit pas être remplacée : n'enregistrer que les tests portés avec leur code.
- **Fichiers** : 7 (dont 0 tests). Principaux : `vitest.config.ts`, `vitest.exclusions.mjs`, `scripts/verifier-tests-orphelins.mjs`, `.github/workflows/ci.yml`, `scripts/verifier-site-vitrine.mjs`.
- **PR sources** : #156, #165, #387, #603. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : vitest.config.ts modifié par tous les lots : point de contention.
- **Preuve de validation** : CI Test-Replit.

### O03 : Accès QA, sessions de test, fixtures et configuration Render Test
- **Statut** : EXPÉRIMENTALE ; **catégorie** : Outillage/CI/Tests ; **lot** : Outillage ; **risque** : eleve ; **effort** : 0 j.
- **Description et vérification** : Sessions de connexion QA réservées à l'environnement de test : ne pas promouvoir en production (surface d'authentification supplémentaire). render.yaml de Test-Replit vise Render Test et non Francfort.
- **Fichiers** : 4 (dont 0 tests). Principaux : `render.yaml`, `infra/ailab-test/render.yaml`, `src/routes/qa-fixtures.ts`, `src/services/qa-test-session.ts`.
- **PR sources** : #243, #244, #249, #310, #317, #330, #331, #332 …. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Aucun si non porté.
- **Preuve de validation** : Usage test uniquement.

### O04 : Retrait de Mongo et nettoyage du dépôt (captures, archives) ; cache mémoire TTL
- **Statut** : OBSOLÈTE ; **catégorie** : Outillage/CI/Tests ; **lot** : Outillage ; **risque** : faible ; **effort** : 1 j.
- **Description et vérification** : Test-Replit a supprimé le code Mongo ; Flowpoint conserve lib/mongo.ts et 5 modèles (aucun import d'exécution trouvé, mais mongoose reste une dépendance). Décision séparée, aucune suppression dans ce programme. cache.ts (#441, TTL borné, requêtes dédupliquées) est une vraie amélioration à examiner à part ; src/index.ts regroupé ici par défaut (voir S09/M01).
- **Fichiers** : 23 (dont 6 tests). Principaux : `src/index.ts`, `src/lib/cache.ts`, `src/lib/file-validation.ts`, `ARCHITECTURE.md`, `.agents/memory/addon-v1-testing-boundary.md`.
- **PR sources** : #131, #383, #441. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : Aucun.
- **Preuve de validation** : Test no-mongo-vestige côté Test-Replit.

### O05 : Documentation de bêta (docs/*, rapports, matrices, scripts de vérification)
- **Statut** : FINALISÉE (à porter) ; **catégorie** : Outillage/CI/Tests ; **lot** : Outillage ; **risque** : faible ; **effort** : 1 j.
- **Description et vérification** : 63 documents : reprendre seulement ceux qui décrivent du code porté (runbooks 025/026, procédure de passage, matrice add-ons).
- **Fichiers** : 41 (dont 0 tests). Principaux : `docs/perimetre-vitest-2026-12-11/apres.txt`, `docs/INTEGRATION-TEST-REPLIT.md`, `docs/CERTIFICATION-STRIPE-REEL.md`, `docs/perimetre-vitest-2026-12-11/ajoutes.txt`, `docs/perimetre-vitest-2026-12-11/avant.txt`.
- **PR sources** : #351, #519, #522, #523, #590, #609. **Migrations** : aucune. **Dépendances** : aucune.
- **Conflits avec le code récent de Flowpoint** : MATRICE-ADDONS-BETA2.md et LIMITATIONS déjà modifiés sur Flowpoint.
- **Preuve de validation** : n/a

## 5. Dépendances, migrations et ordre de portage

### 5.1 Graphe de dépendances (une flèche A -> B signifie « B exige A »)

```
M01 (migrations, numéros >= 029) -----+--> B02 (webhook ordonné) --> B01 (états d'accès) --> B11 (quotas)
                                      |         |
                                      |         +--> B04 (un abonnement/checkout) --> B03 (essai unique) --> B07 (retours paiement)
                                      +--> B05 (pré-inscription) --^         |
                                      +--> B06 (crédits IA)  [après B02]     +--> A01 (formulaire 3 champs)
                                      +--> B10 (suppression de compte)
S02 (jetons) --> S03 (lien magique) --> A05 (pages de connexion)
S02 --> S04 (OAuth) ; S02 --> S05 (rôles d'écriture) --> D01 (dashboard) ; S02 --> S13, D02
A02 (pages du tunnel) --> A01 --> A03 (langue) --> A04 (e-mails localisés) ; A03 --> A05 ; A03 --> D01
RLS #636 (autre chantier) --> S09, S15, P07 --> P08
Indépendants : S01, S07, S10, S11*, S12, S14, P09, P10, P11, D03 (tests), B08 (tests)
(* S11 touche des routes migrées par #636 : à rebaser après.)
Hors programme tant qu'il n'y a pas de décision : S06, P05, P06, P12, O03 (EXPÉRIMENTALES/OBSOLÈTES), P04, O04.
```

Points de contention (un seul propriétaire à la fois) : `routes/public-billing.ts` (B04, B05, B03, A01, A03), `routes/stripe-webhook.ts` (B02, B04, B06, A03, A04), `routes/auth.ts` (S02 à S04, A01, A03, A05), `dashboard.js` (D01, P10, A03), `lib/plans.ts` (B11 seulement, jamais de remplacement), `vitest.config.ts` (tous), `pricing.html` (A02).

### 5.2 Migrations : état réel et proposition

Aucune migration déjà appliquée n'est réécrite. Production (relevé du 22/12, lecture seule) : `current_period_end`, `cancel_at_period_end`, `ai_usage_logs.idempotency_key` et son index PRÉSENTS ; `subscription_event_watermark`, `past_due_since`, table `ai_credit_refunds`, index unique `owner_email` ABSENTS.

| Test-Replit | Contenu | Situation production | Proposition (numérotation finale décidée par `claude/mig-reconcile`) |
|---|---|---|---|
| 019 idempotence IA par organisation | index unique org + clé | déjà équivalente | ne pas rejouer sous 019 (numéro pris par l'entonnoir) ; garde idempotente au besoin |
| 020 filigrane d'événements | `organizations.subscription_event_watermark` | absente | nouvelle migration >= 029, `ADD COLUMN IF NOT EXISTS` |
| 021 / 023 | `current_period_end`, `cancel_at_period_end` | présentes | no-op idempotent (garde `IF NOT EXISTS`) pour les bases neuves |
| 022 | `sso_providers.legacy_provider` nullable | à vérifier | contrôle puis `ALTER ... DROP NOT NULL` gardé |
| 025 | index unique partiel `lower(owner_email)` | absent, 0 doublon le 22/12 | pré-contrôle `025_detect_duplicate_org_owner_email.sql`, instantané, puis création ; rollback `rollback/025_*.down.sql` |
| 026 | policies tenant `activity_logs` | à comparer à #636 | probablement no-op ; à traiter avec S09 |
| 027 | table `ai_credit_refunds` | absente | nouvelle migration, rollback `027_*.down.sql` |
| 028 | `past_due_since` | absente | nouvelle migration, rollback `028_*.down.sql` |
| (code de démarrage) | `pending_signups.language`, `organizations.language`, `checkout_subscription_claims` | `ALTER`/`CREATE IF NOT EXISTS` au démarrage de Test-Replit | à ajouter en migrations additives versionnées plutôt que dans `init-*` |

Les scripts de diagnostic (`diagnostics/*`) et de retour arrière (`rollback/*`) de Test-Replit sont réutilisables tels quels. Aucune de ces migrations ne supprime ni ne réécrit de donnée.

### 5.3 Ordre de portage recommandé (vagues)

| Vague | Contenu | Pourquoi |
|---|---|---|
| 0 | M01 | Débloque tout ce qui touche le schéma ; tests de compatibilité avec le schéma de production. |
| 1 (parallèle) | B02 puis B01 ; B05 puis B04 ; S01, S02, S07, S10, S12 ; A02 (front seul) ; P11 | Sécurité et facturation avant l'inscription ; fronts indépendants du serveur. |
| 2 (parallèle) | B03, B06, B07, B10, B11 ; S03, S04, S05, S13, S14 ; A01, A03 ; D02, P09, P10, A06 | Dépend de B04/S02. |
| 3 | A04, A05 ; D01 en 3 PR (i18n, onboarding/indicateurs, responsive) | Dépend de A03 et S05. |
| 4 (après fusion de la RLS #636) | S09, S15, P07, P08 ; rebase de S11 | Évite d'anticiper la RLS. |
| 5 | O01/O02 : rejeu des suites de certification (Stripe TEST réel, navigateur) sur le commit exact ; matrice finale | Preuve, jamais promue seule. |

Chaque fonctionnalité = une branche depuis `origin/Flowpoint` et une PR avec ses dépendances déclarées ; migrations dans leur propre PR.

## 6. Estimation

| Poste | Jours-agent |
|---|---|
| Facturation (B01 à B11) | 32,5 |
| Sécurité et authentification (S, hors RLS) | 24,5 |
| Sécurité dépendant de la RLS (S09, S15) | 5,5 |
| Inscription, langue, e-mails (A) | 21 |
| Tableau de bord et add-ons résiduels, intégrations (D, P) | 27 |
| Migrations (M01) et outillage/tests (O) | 8 |
| **Total brut** | **118.5 (arrondi à ~120)** |
| Revue, CI, reprises de conflits (+20 %) | ~24 |
| **Total réaliste** | **~145 jours-agent** |

Calendrier avec parallélisation (5 voies : facturation, sécurité, inscription/front, dashboard/add-ons, migrations/RLS) : chemin critique M01 (3 j) -> B02 (4) -> B04 (6) -> A01 (2) -> A03 (4) -> A04 (4) -> D01 (10, en partie parallélisable) -> rejeu des certifications (4) soit **~33 jours ouvrés = 7 semaines**. Scénarios : optimiste 6 semaines (RLS fusionnée tôt, aucun arbitrage produit en attente) ; **réaliste 7 à 8 semaines** ; pessimiste 10 semaines (RLS tardive, reprises de `dashboard.js`, arbitrages Ultra/Enterprise/formulaire). Ces délais supposent des revues de PR sous 48 h et excluent tout déploiement, soumis à votre autorisation.

Portes de décision côté propriétaire : (1) formulaire « quatre champs » = 3 + 1 piège ; (2) quotas Ultra ; (3) Enterprise Permissions (S06) ; (4) A/B Testing IA (P05) et domaine personnalisé (P06) : remise en vente ou abandon ; (5) pré-contrôle et instantané avant la migration 025 en production.

## 7. Limites de cet inventaire

- Regroupement au niveau des fichiers et des PR, pas ligne par ligne ; l'affectation d'un fichier à une fonctionnalité suit des motifs de chemins (premier motif gagnant). Les fichiers du regroupement P02 (add-ons déjà portés) n'ont pas tous été relus : les écarts utiles ont été isolés dans P11, S08, S11, D01.
- 146 PR fusionnées dans Test-Replit sont arrivées par des branches d'intégration (#390, #497, #506, #593…) : leurs fichiers viennent de l'API REST des PR et non de commits de fusion.
- « DÉJÀ PORTÉE » signifie vérifié dans le code de Flowpoint (existence, identité ou équivalent fonctionnel), pas dans les titres de PR. « FINALISÉE » signifie fusionnée dans Test-Replit avec tests ; la preuve de validation de chaque fiche est indiquée, y compris son absence.
- Aucune migration, aucun déploiement, aucun accès à la production n'a été fait.
