# Lot 2b — accès payant, lecture seule et grâce `past_due` (portage Test-Replit, câblage progressif)

**Base** : `claude/port-lot2-billing` (PR #640). **Dépendance** : `claude/mig-reconcile` (migrations 029 `cancel_at_period_end`/`current_period_end`, 030 `past_due_since`).
**Sources Test-Replit** : `6d059a03` (lecture seule + grâce), `b43147ce`/`f773b079` (B-03, gardes `planGate`), `fc844f98`/`2b0b92ea` (matrices d'intégration),
fichiers `middlewares/requirePaidAccess.ts`, `middlewares/planGate.ts` (3 gardes), `routes/ai-credits.ts`, `routes/me.ts`, `lib/subscription-state.ts` (déjà porté par le lot 2).

## Règle commerciale portée (mode `enforce`)

| État de l'organisation | Accès | Détail |
|---|---|---|
| `active`, `trialing` valide | **complet** | quotas et droits par plan inchangés (`planGate`) |
| `active` + `cancel_at_period_end`, période en cours | complet | « se termine le … » exposé par `/api/me` |
| `active` + `cancel_at_period_end`, période échue (webhook de fin manquant) | lecture seule | on ne laisse pas un accès illimité dépendre d'un webhook perdu |
| `canceled` | complet jusqu'à `current_period_end`, puis **lecture seule** | **sans date de période** : complet 14 j (`CANCELED_UNKNOWN_END_GRACE_DAYS`) depuis `PAST_DUE_RULE_ACTIVATED_AT`, puis lecture seule (une donnée manquante ne bascule pas un client) |
| organisation `is_internal_qa = true` | **toujours complet** | exemption par drapeau explicite (organisation de certification) |
| `past_due` | complet pendant `PAST_DUE_GRACE_DAYS` (**3 j** par défaut, 0..30) depuis `past_due_since`, puis **lecture seule** | `current_period_end` n'est volontairement PAS utilisé (Stripe l'avance avant que la période soit payée) |
| `past_due` sans `past_due_since` | grâce ancrée sur `PAST_DUE_RULE_ACTIVATED_AT` (sinon démarrage du processus) | la migration 030 pose `past_due_since = NOW()` : la grâce démarre à son application |
| `unpaid`, `paused` | lecture seule immédiate | |
| `pending_billing`, essai expiré, `incomplete`, `none`, statut inconnu, « active » sans souscription Stripe | **bloqué** (402 `SUBSCRIPTION_REQUIRED`) | `/me`, facturation, plans, auth, export restent ouverts |

**Lecture seule** : `GET/HEAD/OPTIONS` passent (exports de ses propres données inclus) ; toute écriture est refusée en **402 `SUBSCRIPTION_READ_ONLY`**
(`recovery.reactivate` fourni), sauf : `/billing/*` (portail, réactivation, nouvelle souscription, **suppression du compte** `/billing/account`), `/auth`, `/sessions`, `/sso`,
`/public`, `/plans`, `/me` (hors `/me/addons`, `/me/settings`, `/me/dataforseo`), `/preferences`, `/security`, `/onboarding`, `/team/invitations`, `/settings/data`
(**droit à l'effacement**), `/admin`, `/qa`, `/webhooks`, `/stripe`, `/crm/webhook`. **Aucune donnée n'est supprimée.** La consommation de crédits IA
(`POST /ai-credits/consume`, préfixe exempté du blocage total) est refusée par une garde dans la route.

**Jamais évaluées** : les requêtes sans contexte d'organisation (webhooks Stripe signés, `/public`, appel de service `default`) → `allowed`. Les deux chemins webhook sont aussi exemptés par préfixe.

## Câblage progressif : `PAID_ACCESS_MODE`

| Valeur | Effet | Usage |
|---|---|---|
| `off` | aucun contrôle, **aucune lecture de facturation** | retour arrière absolu |
| `report` (**défaut**) | décision calculée et **journalisée** (`PAID_ACCESS_WOULD_BLOCK`, 1 ligne/org/type/méthode/min), jamais appliquée ; aucun en-tête ; `/api/me` garde sa sémantique historique (`readOnly:false`) | observation |
| `enforce` | 402 / 503 appliqués, bannière du dashboard, `hasPremiumAccess`/`mustCompleteBilling` selon la règle | activation |

Valeur inconnue → `report` (jamais `enforce` par accident). La variable est relue à **chaque requête** : repasser de `enforce` à `report`/`off` est effectif à la requête
suivante, sans redéploiement (sur Render : modifier la variable d'environnement ; un redémarrage du service suffit si la plateforme l'exige).
Autres variables : `PAST_DUE_GRACE_DAYS`, `PAST_DUE_RULE_ACTIVATED_AT` (déjà portées par le lot 2), `PAID_ACCESS_CACHE_TTL_MS` (0..60000, défaut 5000 ; 0 = pas de cache).

Écarts volontaires avec Test-Replit : (1) mode `off|report|enforce` (absent de Test-Replit, où la règle est toujours appliquée) ; (2) cache de verdict 5 s par organisation, **invalidé par
`persistOrgData`** (une requête à la ligne `organizations` + `org_addons` en moins par appel) ; (3) `planGate` de Flowpoint conservé (grandfathering, `resolveOrgAddonEntitlement`,
`resolveGbpPostingEntitlement` : **non repris** de Test-Replit qui ne les a pas) avec les seules gardes `enforcePaidAccess` ajoutées ; (4) `/api/me` : champs additifs + bascule des
champs historiques seulement en `enforce` ; (5) liste d'exemptions complétée (`/crm/webhook`, `/crm/oauth`) ; (6) bannière du dashboard sans dépendance à `fp-locale.js` et visible seulement en `enforce`.

## Fichiers touchés et coordination RLS (#636)

| Fichier | Nature | Conflit probable avec #636 |
|---|---|---|
| `middlewares/requirePaidAccess.ts` (nouveau), `lib/paid-access-cache.ts` (nouveau), `lib/access-config.ts` | nouveau | non |
| `app.ts` | +1 import, +1 `app.use("/api", requirePaidAccess)` avant `router` | faible (autre région que `dbContext`) |
| `middlewares/planGate.ts` | 5 gardes appellent `enforcePaidAccess` | non (#636 ne le touche pas) |
| `routes/ai-credits.ts` | garde dans `consume` | non |
| `routes/me.ts` | champs additifs + 2 champs conditionnels (région `res.json`) | **oui, région voisine** de celle migrée vers `req.orgDb` ; `billing-context.ts` et `org-data.ts` : #636 SUPPRIME les champs d'accès ajoutés par le lot 2 (sa base précède #640) : conflit déjà présent dans #640, pas aggravé ici |
| `services/org-data.ts` | `persistOrgData` enveloppée (invalide le cache) | oui, déjà en conflit via le lot 2 |
| `artifacts/flowpoint-export/dashboard.js`, `src/frontend/dashboard.js`, `dashboard.html` (version du script) | bannière | non |

### Requêtes SQL ajoutées / exécutées par le code de cette PR (style `pool.query` de Flowpoint conservé)

| Appelant | SQL | Exécuteur | Classe RLS |
|---|---|---|---|
| `requirePaidAccess` → `loadBillingContext(orgId)` → `loadOrgData` | `SELECT plan, subscription_status, … FROM organizations WHERE …` (ORG_BILLING_SELECT, déjà existante) puis repli `org_settings` si absente | `pool` (privilégié) | **B** : lecture avant routage, organisation = `req.orgId` de la session vérifiée ; mêmes lectures que webhooks/cron |
| idem | `SELECT addon_key, active, quantity FROM org_addons WHERE org_id = $1` (déjà existante) | `pool` | **B** (idem) ; après #636, `loadBillingContext(orgId, db)` acceptera un exécuteur lié à l'organisation : passer ici `{ query: (t, v) => req.orgDb(t, v) }` |
| `ai-credits/consume`, gardes `planGate` | même `loadBillingContext` (mis en cache sur la requête et 5 s par organisation) | `pool` | B |
| `persistOrgData` | **inchangé** (seule la fin invalide le cache) | `pool` | inchangé |
| `me.ts` | **aucune requête nouvelle** (champs lus depuis `billingData` déjà chargé) | — | — |

Aucune nouvelle requête sur une table d'organisation ; aucune écriture ; aucun `pool.query` ajouté dans une route.

## Tests

| Fichier | Contenu | Portage |
|---|---|---|
| `lib/access-mode.test.ts` | matrice pure `resolveAccessMode` (statuts × temps, grâce, config) | repris de Test-Replit tel quel |
| `middlewares/requirePaidAccess-db.test.ts`, `read-only-access-db.test.ts`, `read-only-integration-matrix.test.ts`, `planGate-subscription-status-db.test.ts` | middleware + gardes sur PostgreSQL réel, routes de régularisation, 503 retryable | repris, mode `enforce` forcé |
| `lib/paid-access-mode.test.ts` | analyse stricte de `PAID_ACCESS_MODE`, TTL, cache | **nouveau** |
| `middlewares/paid-access-report-db.test.ts` | `report` ne refuse jamais, journalise sans donnée personnelle ; `off` sans lecture ; retour arrière à chaud ; requêtes sans org jamais évaluées | **nouveau** |
| `middlewares/paid-access-regression-db.test.ts` | application complète, vraies routes et sessions : actif jamais bloqué, grâce, lecture seule sans perte de données (export, effacement, paiement ouverts), essai expiré, add-ons, webhooks Stripe jamais bloqués, isolation, invalidation du cache | **nouveau** |
| `middlewares/paid-access-prod-simulation.test.ts` | simulation sur fixtures anonymisées des 4 organisations (`SIMULATION-PAID-ACCESS.md`) | **nouveau** |

## Risque client et plan d'activation

**Risque estimé (selon le relevé du 25/12)** : *relevé réel du 25/12 : QA interne (exemptée), `canceled` sans fin de période (grâce 14 j, aucune bascule brutale), `past_due` (grâce 3 j dès la migration 030), `trialing` (accès complet si essai en cours ou souscription Stripe). Aucune organisation `active`, donc aucun risque « active sans souscription » (0 constaté). Risque faible, modéré seulement pour l'organisation `past_due`*
(lecture seule 3 jours après l'application de la migration 030 si le paiement n'est pas régularisé : prévenir le client / régulariser avant). Risques résiduels à écarter **avant** `enforce` :
1. une ligne `active`/`past_due` **sans `stripe_subscription_id`** serait **bloquée** (0 constaté au relevé) — requête 3a du preflight ; de même un `trialing` sans souscription (402 + écran de paiement, requête 3d) ;
2. `canceled` sans `current_period_end` (cas réel du relevé) : grâce de 14 j depuis l'activation ; **fixer `PAST_DUE_RULE_ACTIVATED_AT` à la date d'activation** avant `enforce`, sinon la grâce glisse à chaque redémarrage (requête 3b) ;
3. migration 030 non appliquée : la grâce ne se termine jamais tant que l'ancre est le démarrage du processus ;
4. coût : 2 lectures PostgreSQL par requête authentifiée sans le cache (désormais ≤ 1 par organisation et par 5 s) — surveiller le pool après activation ;
5. `loadBillingContext` illisible en production → 503 retryable en `enforce` (jamais d'accès accordé par défaut), `would_unavailable` en `report`.

**Plan recommandé** (aucun déploiement sans l'accord du propriétaire) :
1. J0 — déployer la PR avec `PAID_ACCESS_MODE` **non défini** (= `report`) après application des migrations 029/030 ; exécuter le preflight en lecture seule ; corriger tout cas 3a/3b.
2. J0 → J+2 (≥ 48 h) — surveiller `PAID_ACCESS_WOULD_BLOCK` (filtre Render : `PAID_ACCESS_WOULD_BLOCK`) : attendu = uniquement `past_due`, `canceled` sans fin de période et, selon son état, `trialing` sans souscription (jamais la QA interne) ; toute autre organisation = stop et analyse.
3. J+2 — `PAID_ACCESS_MODE=enforce` avec un seuil d'alerte (402 `SUBSCRIPTION_*` inattendus, 503 `BILLING_STATE_UNAVAILABLE`) ; observer 24 h.
4. Retour arrière : `PAID_ACCESS_MODE=report` (ou `off`) — effet à la requête suivante, aucune donnée à restaurer (la règle ne supprime ni ne modifie rien).
5. Certification Stripe TEST (protocole lot 2, §4.3–4.5) en `enforce` avant la production : impayé simulé → grâce → lecture seule → paiement → accès rétabli.
