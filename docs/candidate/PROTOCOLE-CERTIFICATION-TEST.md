# Protocole de certification TEST — branche candidate `claude/candidate-beta2-consolidated`

**Périmètre : service Render TEST `flowpoint-test-fra` (Supabase TEST, Stripe TEST `acct_1StVIr9eqtbj6iPB`) UNIQUEMENT.**
Aucun paiement LIVE, aucune dépense, aucun déploiement en production. Toute étape qui toucherait `flowpoint-main-fra`,
`app.flowpoint.pro`, `api.flowpoint.pro`, Supabase de production ou une clé `*_live_*` est INTERDITE ; le script
`tools/certification-test-env.mjs` refuse d'ailleurs de tourner contre ces hôtes ou si la clé publique visible n'est pas `pk_test_`.

Ce document est un **protocole préparatoire** : il décrit quoi jouer, quoi constater et comment nettoyer. Rien n'a été
exécuté contre le service TEST par l'auteur (pas d'accès réseau Stripe / Render TEST depuis son environnement) ; les
contrôles automatisés ont été validés sur base PostgreSQL locale avec Stripe simulé. La campagne réelle est à jouer par le
propriétaire (ou sous son autorisation) après la bascule temporaire de `flowpoint-test-fra` sur la branche candidate.

## 0. Avant de commencer

| Étape | Action | Réversible |
|---|---|---|
| 0.1 | Noter l'état initial de `flowpoint-test-fra` : branche déployée, SHA, variables d'environnement (noms ET valeurs non secrètes), dernier déploiement | — |
| 0.2 | Bascule temporaire du service sur `claude/candidate-beta2-consolidated` (SHA indiqué dans le rapport de livraison) | oui : redéployer la branche d'origine (`Test-Replit`) |
| 0.3 | Vérifier les variables (section 8) ; exécuter la migration : le **Pre-Deploy** `node ./dist/migrate.mjs` s'exécute **avec `FP_RECONCILE_MIGRATIONS=apply`** sur TEST (en production le mode par défaut est `report`) | non destructif (additif) |
| 0.4 | `GET /api/health` = ok ; `GET /api/version` = SHA candidate | — |
| 0.5 | Lancer les sondes automatisées (section 9) : **tout doit être vert avant la campagne manuelle** | — |

Comptes de test : tous préfixés `cert-` (e-mails `cert-<AAAAMMJJ>-<rôle>@<domaine de test>`). Prévoir au minimum :
`cert-a` (propriétaire A), `cert-b` (propriétaire B, organisation distincte), `cert-trial` (essai unique), `cert-addon`, `cert-clock` (horloge de test).

## 1. Parcours d'inscription et d'essai

| # | Action | Attendu — application | Attendu — Stripe TEST | Attendu — base (lecture seule) | E-mails |
|---|---|---|---|---|---|
| 1.1 | `/signin.html` : quatre champs **prénom, nom, e-mail, langue** (honeypot invisible distinct) | aucun champ société / adresse / TVA / téléphone ; langue par défaut **anglais** | aucun Customer créé | une ligne `pending_signups` ; **aucun** `users`, `organizations`, `org_settings` | aucun |
| 1.2 | Choisir un plan → `checkout-payment.html` | adresse de facturation (Address Element), raison sociale facultative, TVA (affichée pour UE/GB/CH/NO) | SetupIntent créé, **0 € dû aujourd'hui**, 14 jours | `pending_signups.billing_details` rempli après saisie (colonnes `company_name`, `address`, `city`, `postal_code`, `country`, `vat` aussi) | aucun |
| 1.3 | Payer avec **4242 4242 4242 4242** | redirection `checkout-return.html`, compte actif en **trialing** | Customer (adresse, nom = société, Tax ID `eu_vat`), Subscription `trialing`, `trial_end` = J+14 | `users`, `organizations` (`subscription_status=trialing`, `trial_ends_at`, `trial_consumed_at`, `stripe_*`), `organizations.billing_details`, `language` = langue choisie | bienvenue + essai démarré (langue choisie) |
| 1.4 | Se déconnecter / se reconnecter par lien magique | lien reçu dans la langue du compte | — | `magic_link_tokens` consommé | lien de connexion |
| 1.5 | **Essai unique par personne** : refaire une inscription avec la même adresse puis avec la même carte / même Customer | refus ou abonnement **sans** nouvel essai (`canStartTrial=false`) | aucune seconde période d'essai | `trial_consumed_at` conservé, pas de seconde organisation (index 034 dormant : voir §10) | — |
| 1.6 | Reprise d'inscription : fermer l'onglet avant paiement, revenir avec le même jeton | même jeton réutilisé, rien d'orphelin | aucun Customer orphelin | une seule ligne `pending_signups` active par e-mail | — |

## 2. Moyens de paiement et refus (Stripe TEST)

| # | Carte TEST | Parcours | Attendu |
|---|---|---|---|
| 2.1 | `4000 0000 0000 0002` (refusée) | paiement immédiat (add-on sans essai) puis plan avec essai | message d'erreur Stripe localisé, aucun compte activé, `checkout_payment_failed` mesuré (sans motif), aucun `active` |
| 2.2 | `4000 0000 0000 9995` (fonds insuffisants) | idem | refus, aucun accès payant ; le compte pré-inscrit reste réutilisable |
| 2.3 | `4000 0025 0000 3155` (3D Secure **réussi**) | confirmation avec authentification | redirection `checkout-return.html`, activation une seule fois (webhook + finalize convergent : une organisation, un abonnement) |
| 2.4 | `4000 0084 0000 1629` (3D Secure **échoué**) | authentification refusée | retour à la page de paiement avec message ; **aucun** compte actif ni Customer orphelin |
| 2.5 | `4000 0000 0000 0341` (carte valide à l'attache, refusée aux débits suivants) | essai → fin d'essai | `invoice.payment_failed` → `past_due` (voir §4) |

## 3. Renouvellement, horloge de test, annulation
Utiliser une **horloge de test Stripe** (`test_helpers.test_clocks`) rattachée au Customer de `cert-clock` (créer le Customer sur l'horloge, pas après).

| # | Action (horloge) | Attendu — Stripe | Attendu — base / application |
|---|---|---|---|
| 3.1 | avancer à J+14 + 1 h (carte 4242) | `trialing → active`, facture payée | webhook `customer.subscription.updated` : `subscription_status=active`, `current_period_end` futur, `last_subscription_event_at` ≥ fin d'essai (preuve de paiement) ; `/api/me` : `subscriptionStatus=active` |
| 3.2 | avancer d'un mois | renouvellement payé | `current_period_end` avancé, `past_due_since` NULL |
| 3.3 | avancer à la fin d'essai avec carte `…0341` | `invoice.payment_failed` | `past_due`, `past_due_since` posé **une seule fois** ; accès complet pendant `PAST_DUE_GRACE_DAYS` (mode **report** : jamais de refus) |
| 3.4 | annulation en fin de période (portail) | `cancel_at_period_end=true` | `cancel_at_period_end=true`, accès conservé jusqu'à `current_period_end` |
| 3.5 | annulation immédiate | `customer.subscription.deleted` | `canceled`, `/api/me.accessMode` calculé (mode report : journal `PAID_ACCESS_WOULD_BLOCK` seulement) |
| 3.6 | **essai expiré sans preuve** : couper la livraison du webhook (désactiver temporairement l'endpoint TEST), avancer l'horloge | abonnement `active` côté Stripe | < 72 h : `/api/me` reste `trialing` (tolérance) ; > 72 h sans événement : `incomplete`, `needsReconciliation` journalisé ; **jamais `active` par l'identifiant seul** ; réactiver le webhook → `active` dès l'événement |

## 4. Webhooks : rejeu, désordre, signature
Outils : `stripe trigger <événement>` (CLI Stripe en mode TEST) ou **Developers → Webhooks → Resend**. Chaque cas se vérifie par : réponse HTTP du webhook, ligne en base, absence de doublon.

| # | Action | Attendu |
|---|---|---|
| 4.1 | Rejouer deux fois le même `customer.subscription.created` | une seule organisation / un seul abonnement ; réponse 200 idempotente |
| 4.2 | Envoyer `customer.subscription.updated` ANCIEN après un récent (rejeu hors ordre) | état **non écrasé** (journal « événement d'abonnement périmé ») ; `last_subscription_event_at` ne recule pas |
| 4.3 | `invoice.payment_failed` répété | `past_due_since` posé une seule fois (ne repousse pas la grâce) |
| 4.4 | Webhook **non signé** / mauvaise signature (`curl`) | 400 ; secret absent : 503 ; jamais 200 |
| 4.5 | Événement `livemode=true` signé avec le secret TEST (impossible côté Stripe) — vérifié par test automatique | rejeté (400 « mode mismatch ») |
| 4.6 | `charge.refunded` / remboursement d'un pack de crédits IA | crédits retirés une fois (`ai_credit_refunds`), pas de solde négatif |
| 4.7 | `payment_intent.succeeded` avant le retour navigateur (onglet fermé) | activation par le webhook seul ; le retour navigateur ultérieur ne crée rien de plus |

## 5. Add-ons : achat, activation, quotas
| # | Action | Attendu |
|---|---|---|
| 5.1 | Acheter un add-on récurrent (ex. `monitors10`) sur `cert-addon` | ligne `org_addons` active (quantité), ligne d'abonnement Stripe, quota monitors relevé |
| 5.2 | Add-on **à quantité** : 2 packs puis réduction à 1 | quota = base + 1 pack ; aucune donnée supprimée |
| 5.3 | Pack de crédits IA (paiement unique) | solde crédité **une fois** (rejeu du webhook sans effet) |
| 5.4 | Add-on inclus dans le plan (Pro/Ultra) | accessible sans achat ; organisation historique : droits préservés (grandfathering) |
| 5.5 | Dépassement de quota (créer le N+1ᵉ monitor / audit) | refus 402/403 explicite `QUOTA_EXCEEDED`, aucune création |
| 5.6 | Accès à une fonctionnalité d'add-on non acheté | refus `ADDON_REQUIRED` |
| 5.7 | Désactivation / annulation de l'add-on | quota redescend ; **données conservées** (lecture) |

## 6. Accès payant : mode report (jamais enforce)
`PAID_ACCESS_MODE` doit être **absent ou `report`** sur TEST. Vérifier :
- `/api/me` → `paidAccessMode: "report"` ; aucune réponse 402 `SUBSCRIPTION_*` pour aucun compte, même `past_due` hors grâce ;
- les journaux contiennent `PAID_ACCESS_WOULD_BLOCK` (dédoublonné) pour les comptes qui seraient bloqués ;
- **ne PAS** définir `PAID_ACCESS_MODE=enforce` : l'activation exige une validation explicite du propriétaire ET `PAST_DUE_RULE_ACTIVATED_AT` (date ISO fixe) — sans elle, `enforce` est refusé (retour à `report`, erreur journalisée).
Tester le refus : positionner `PAID_ACCESS_MODE=enforce` **sans** ancre sur TEST → journal « PAID_ACCESS_MODE=enforce REFUSE… », comportement `report` conservé (puis retirer la variable).

## 7. RLS : isolation entre organisations
Sondes automatiques : `tools/certification-test-env.mjs --with-sessions` (R1, R2). Sondes SQL manuelles sous `app_user` (base TEST, **lecture seule**) :

```sql
-- Rôle utilisable ? (attendu : f / f)
SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_user';
-- Isolation : avec le GUC de A, aucune ligne de B (attendu : 0)
BEGIN; SET LOCAL ROLE app_user; SELECT set_config('app.current_org_id', '<ORG_A_UUID>', true);
SELECT count(*) FROM monitors WHERE org_id = '<ORG_B_UUID>';
SELECT count(*) FROM org_addons WHERE org_id = '<ORG_B_UUID>';
SELECT count(*) FROM organizations WHERE id = '<ORG_B_UUID>';       -- 0 : tenant_select_own_org
SELECT count(*) FROM users;                                          -- seul le propriétaire / les membres de A
ROLLBACK;
-- Sans GUC : 0 ligne (attendu : 0)
BEGIN; SET LOCAL ROLE app_user; SELECT count(*) FROM monitors; ROLLBACK;
```
Procédure canari `RLS_ENFORCE_ORGS` (détaillée dans `docs/RLS-ACTIVATION.md`) : (1) `RLS_ENFORCE_ORGS=<UUID de cert-a>` → redémarrer → seul `cert-a` passe sous `app_user` ; (2) parcourir tableau de bord, monitors, audits, mots-clés, facturation, add-ons, CRM, notifications ; aucune erreur `42501` / `permission denied` / `row-level security` ; (3) élargir à `cert-b` puis `*` ; (4) retour arrière : `RLS_ROLE_SWITCH=off` + redémarrage.

## 8. Variables d'environnement à vérifier sur `flowpoint-test-fra` (NOMS UNIQUEMENT — ne jamais copier les valeurs)

**Doivent exister (TEST) :** `NODE_ENV`, `DATABASE_URL` (Supabase **TEST**), `JWT_SECRET`, `SESSION_SECRET`, `ADMIN_KEY`, `API_SECRET_KEY`, `PUBLIC_BASE_URL`, `STRIPE_TEST_MODE` (= `true`), `STRIPE_TEST_KEY` (ou `STRIPE_TEST_SECRET_KEY`), `STRIPE_TEST_PUBLISHABLE_KEY`, `STRIPE_TEST_WEBHOOK_SECRET`, `STRIPE_TEST_PRICE_ID_STANDARD`, `STRIPE_TEST_PRICE_ID_PRO`, `STRIPE_TEST_PRICE_ID_ULTRA` (si utilisée), `STRIPE_TEST_PRICE_ID_ADDON_MONITORS10`, `STRIPE_TEST_PRICE_AI_50K`, `STRIPE_TEST_PRICE_AI_200K`, `STRIPE_TEST_PRICE_AI_500K`, `RESEND_API_KEY` (ou `SMTP_HOST` + `SMTP_PASS`), `RESEND_FROM`, `CRM_TOKEN_ENCRYPTION_KEY`, `FP_RECONCILE_MIGRATIONS` (= `apply` pour la migration TEST).

**Doivent être ABSENTES ou sans effet (sécurité TEST/LIVE) :** `STRIPE_SECRET_KEY`, `STRIPE_LIVE_API_KEY`, `STRIPE_PUBLISHABLE_KEY` et `PUBLIC_STRIPE_API_KEY` (clés LIVE ; `/api/billing/config` ne doit jamais exposer `pk_live_`), `STRIPE_WEBHOOK_SECRET`, `STRIPE_WEBHOOK_SECRET_RENDER` (secrets LIVE), `ADMIN_TEST_SESSION_ENABLED` (sans effet sur un service hébergé : la route reste 404), `ALLOW_UNSIGNED_STRIPE_WEBHOOKS`, `ENABLE_TEST_MAILER` (sauf campagne e-mail locale), `ALLOW_UNAUTHENTICATED_DEV`, `ENABLE_QA_FIXTURES`.

**Accès payant (doivent rester au défaut) :** `PAID_ACCESS_MODE` (absent ou `report`), `PAID_ACCESS_CACHE_TTL_MS`, `PAST_DUE_GRACE_DAYS` (3 par défaut), `PAST_DUE_RULE_ACTIVATED_AT` (absente tant que `enforce` n'est pas décidé), `CANCELED_UNKNOWN_END_GRACE_DAYS` (14 par défaut — **politique produit à confirmer**), `SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS` (72 par défaut).

**RLS :** `RLS_ENFORCE_ORGS` (vide / canari), `RLS_ROLE_SWITCH` (absent ; `off` = retour arrière).

**Migrations :** `FP_RECONCILE_OWNER_EMAIL_UNIQUE` (absent : index 034 dormant), `FP_MIGRATIONS_STRICT`.

## 9. Sondes automatisées (`tools/certification-test-env.mjs`)
```
node tools/certification-test-env.mjs --base https://<hôte TEST> --json cert-rapport.json
CERT_TOKEN_A=… CERT_TOKEN_B=… node tools/certification-test-env.mjs --base https://<hôte TEST> --with-sessions
```
Elle vérifie (sans carte, sans LIVE) : santé ; clé publique `pk_test_` ; `/admin/test-session` = 404 ; webhook non signé refusé ; routes privées sans session = 401 ; inscription 4 champs + honeypot ; devis d'essai 14 j (SetupIntent, 0 € dû) ; facturation au paiement (adresse + TVA valide, TVA invalide refusée) ; avec jetons : deux organisations distinctes, mode d'accès payant `report`, isolation A/B en lecture et écriture. Elle **refuse de tourner** (code 2) sur `flowpoint-main-fra`, `app.flowpoint.pro`, `api.flowpoint.pro`, ou si la clé publique visible n'est pas `pk_test_`.
Les jetons de session `CERT_TOKEN_*` proviennent d'une connexion réelle des comptes `cert-a` / `cert-b` (lien magique) ; ne jamais les consigner.

## 10. Requêtes SQL de contrôle (LECTURE SEULE, base TEST)
```sql
-- État d'un compte de test
SELECT id, plan, subscription_status, stripe_customer_id, stripe_subscription_id, trial_ends_at, trial_consumed_at,
       current_period_end, cancel_at_period_end, past_due_since, last_subscription_event_at, language, billing_details
  FROM organizations WHERE owner_email LIKE 'cert-%';
-- Pré-inscriptions et facturation saisie au paiement
SELECT token, email, language, company_name, country, vat, billing_details IS NOT NULL AS billing, consumed_at, expires_at
  FROM pending_signups WHERE email LIKE 'cert-%';
-- Un seul utilisateur / une seule organisation par e-mail
SELECT lower(email), count(*) FROM users WHERE email LIKE 'cert-%' GROUP BY 1 HAVING count(*) > 1;
SELECT lower(owner_email), count(*) FROM organizations WHERE owner_email LIKE 'cert-%' AND status IS DISTINCT FROM 'deleted' GROUP BY 1 HAVING count(*) > 1;
-- Add-ons et quotas
SELECT org_id, addon_key, active, quantity FROM org_addons WHERE org_id IN (SELECT id::text FROM organizations WHERE owner_email LIKE 'cert-%');
-- Crédits IA et remboursements
SELECT org_id, count(*) FROM ai_credit_refunds GROUP BY 1;
-- Aucun abonnement Stripe attribué à deux organisations (attendu : 0 ligne)
SELECT stripe_subscription_id, count(*) FROM organizations WHERE stripe_subscription_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
-- Politiques RLS manquantes (attendu : 0 ligne)
SELECT tablename FROM pg_tables t WHERE schemaname='public' AND NOT rowsecurity;
```

## 11. Nettoyage (TEST uniquement)
1. Stripe TEST : annuler les abonnements des Customers `cert-*` puis supprimer les Customers (Dashboard TEST ou API en mode test), supprimer les horloges de test.
2. Base TEST : supprimer, dans l'ordre, les lignes dont l'e-mail commence par `cert-` : `org_addons`, `user_prefs`, `organization_members`, `organizations`, `users`, `pending_signups`, `magic_link_tokens`, `user_sessions` (requêtes `DELETE … WHERE … LIKE 'cert-%'` relues avant exécution ; **jamais** hors Supabase TEST).
3. Boîtes de réception de test : purge des e-mails `cert-`.
4. Vérifier : `SELECT count(*) FROM organizations WHERE owner_email LIKE 'cert-%'` = 0.

## 12. Restauration après certification
1. Redéployer `flowpoint-test-fra` sur la branche et le SHA notés à l'étape 0.1 (par défaut `Test-Replit`).
2. Restaurer **à l'identique** les variables d'environnement notées en 0.1 (supprimer celles ajoutées pour la campagne : `RLS_ENFORCE_ORGS`, `FP_RECONCILE_MIGRATIONS`…, toute variable `PAID_ACCESS_*` positionnée pour un essai).
3. Les colonnes ajoutées par les migrations 029-036 sont **additives** et restent en base TEST (aucun retour arrière nécessaire ; scripts `migrations/rollback/` disponibles sinon).
4. Contrôler `GET /api/version` = SHA d'origine et `GET /api/health` = ok.

## 13. Critères de sortie (tout doit être vrai)
- CI GitHub verte sur le SHA candidat (types, build, suite complète, garde « aucun test ignoré non déclaré ») ;
- sondes §9 : 100 % vertes ; parcours §1 à §5 sans écart ; §6 : aucun 402 d'accès payant ; §7 : 0 fuite inter-organisations, 0 erreur `42501` sur le canari ;
- aucun paiement LIVE, aucune dépense, aucun déploiement en production ; `flowpoint-test-fra` restauré.

## 14. Reprise exceptionnelle de Radar du 26/12 (Stripe TEST, sans repayer)

- Précondition : candidate déployée sur `flowpoint-test-fra`, configuration et base TEST attestées, CI verte. Le propriétaire du compte de certification A se connecte au même compte et ouvre `https://flowpoint-test-fra.onrender.com/addon-recovery.html`. Aucun ID Stripe, token, log ou secret à transmettre dans un chat.
- Lecture seule à l'ouverture : liste des paiements du Customer canonique, un seul achat standalone Radar de 12 EUR non remboursé/non contesté, panier et organisation recoupés, liste complète des renouvellements. Si un abonnement correspondant existe déjà, le bouton réconcilie le droit sans création Stripe. Si le paiement n'est pas unique ou vérifiable, arrêt et revue manuelle.
- Sans renouvellement, le bouton d'autorisation n'est ouvert qu'à partir de 25 h après le paiement d'origine (création automatique bornée à 23 h). Checkout Stripe `mode=setup` sans montant ni articles : seule une carte TEST est autorisée pour les échéances suivantes. Au retour, cliquer pour vérifier. Le SetupIntent, le Customer et le paiement d'origine sont recoupés côté serveur. Un claim PostgreSQL durable et non réutilisable autorise au plus une création de renouvellement ; en cas d'erreur ou de perte de réponse aucun retry aveugle/takeover. Le renouvellement est ancré au paiement d'origine + 30 jours, aucun paiement du premier mois ne doit être répété. Les webhooks de la session setup n'activent aucun droit. Rejouer le bouton après succès ne doit créer aucun abonnement ni débit supplémentaire.
- Vérifier dans Stripe TEST : un paiement initial de 12 EUR, un seul renouvellement Radar à 12 EUR/mois, période initiale prépayée jusqu'à la date indiquée, droit effectif et aucune mutation du plan principal. Aucun achat LIVE. En cas de blocage, garder le paiement initial et passer en revue manuelle (pas de réachat). Cette procédure ne certifie pas les paiements historiques en production, ni le cycle remboursement/résiliation après activation.
