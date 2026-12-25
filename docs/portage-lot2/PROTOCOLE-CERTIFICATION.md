# Protocole de certification Stripe TEST — Lot 2 (intégrité de la facturation)

Statut : **à exécuter par le propriétaire** sur le service de test (`flowpoint-test-fra`, Stripe **TEST** uniquement).
Aucun test automatisé de cette PR n'appelle Stripe : tout est simulé (client Stripe injecté). Ce protocole est la
seule certification contre le vrai Stripe, et elle n'a lieu qu'**après** application de la migration de
réconciliation (`claude/mig-reconcile`) sur la base de **test**.

## 0. Garde-fous (à vérifier avant tout)

| Contrôle | Attendu |
|---|---|
| `STRIPE_TEST_MODE` sur le service de test | `true`, clé `sk_test_…`, secret de webhook de test |
| `GET /api/billing/config` | `publishableKey` commence par `pk_test_` (jamais `pk_live_`) |
| Variables de prix | `STRIPE_TEST_PRICE_ID_STANDARD/PRO/ULTRA` (+ add-ons TEST) renseignées ; **aucune** variable LIVE lue en TEST |
| Base | colonnes `organizations.last_subscription_event_at`, `current_period_end`, `cancel_at_period_end`, `cancel_at`, `past_due_since` et table `ai_credit_refunds` présentes (voir README, § « Prérequis de schéma ») |
| Comptes | uniquement jetables `cert-<horodatage>-<tag>@flowpoint.test`, jamais une adresse réelle ; **aucun paiement réel** |

Cartes de test Stripe (mode TEST seulement) : succès `4242 4242 4242 4242` (`pm_card_visa`), 3DS requis
`4000 0025 0000 3155`, refusée `4000 0000 0000 0002`, échec au renouvellement `4000 0000 0000 0341`
(s'attache puis échoue au prélèvement), fonds insuffisants `4000 0000 0000 9995`. Date future quelconque, CVC quelconque.

Scripts réutilisables (dossier de l'ancienne certification) : `lib.mjs` (`api`, `pk`, `confirmSetup`, `signupFlow`),
`one.mjs` (un parcours), `seq.mjs` (Pro puis Ultra), `batch.mjs` (6 inscriptions simultanées + double finalisation),
`idem.mjs` (concurrence pré-inscription / payment-intent), `addons.mjs`, `auth.mjs` (`provision`, `login`).
Adapter `BASE` dans `lib.mjs` à l'URL du service de test. Les scripts utilisent déjà le préfixe `cert-`.

## 1. Parcours nominaux

| # | Parcours | Commande / action | Résultat attendu |
|---|---|---|---|
| 1.1 | Inscription + essai gratuit Standard | `node one.mjs standard` | pré-inscription 200 ; payment-intent → SetupIntent (essai 0 €) ; confirmation `succeeded` ; finalize 200 ; **1 seule** souscription Stripe `trialing` ; organisation `trialing`, `trial_ends_at` = `trial_end` Stripe (J+14), `stripe_subscription_id` renseigné, `trial_consumed_at` posé |
| 1.2 | Idem Pro / Ultra | `node seq.mjs` | idem, plan correct dans `organizations.plan` |
| 1.3 | Plan + add-ons (paiement immédiat) | `node addons.mjs` | PaymentIntent du montant du devis serveur ; 1 abonnement plan + 1 abonnement d'add-ons **dédié** (`metadata.source=checkout_payment_addons`), droits activés une seule fois |
| 1.4 | Crédits IA seuls (achat in-app) | dashboard > Facturation > pack 50k (carte 4242) | webhook `payment_intent.succeeded` crédite **une** ligne `ai_credit_purchases` (`acp_pi_<id>`) ; `GET /billing/verify` renvoie `credits` lus dans le registre |
| 1.5 | Retour Checkout hébergé | add-on seul via `/billing/addon-checkout` | redirection `checkout-return.html?session_id=…&kind=addon` ; **202 pending** puis succès seulement quand le webhook a activé le droit (jamais « succès » présumé) |
| 1.6 | Annulation de paiement | fermer Stripe Checkout | `checkout-return.html?cancelled=1&kind=…` : message « Paiement annulé », rien d'activé |
| 1.7 | Abandon de panier (lot 4b) | pré-inscription, ouvrir le checkout, abandonner (jamais payer) | **aucune** ligne `users` / `organizations` / `org_settings` pour l'e-mail ; seule `pending_signups` existe ; à `expires_at + 1 h` la purge horaire la supprime ; aucun Customer supprimé automatiquement |
| 1.8 | Reprise après abandon (lot 4b) | refaire la pré-inscription (même e-mail) puis, séparément, « Continuer avec Google » | **même** `preRegisterToken` (jeton et Customer ancré conservés) ; une seule ligne `pending_signups` non consommée ; toujours aucun utilisateur ni organisation avant paiement/essai |

Depuis le lot 4b, `POST /auth/pre-register` n'écrit **que** `pending_signups` (aucun utilisateur, aucune organisation, aucun Customer Stripe) : l'utilisateur, l'organisation et l'abonnement naissent à l'activation (webhook ou finalize, idempotente). Contrôle SQL avant paiement : `SELECT (SELECT count(*) FROM users WHERE lower(email)=lower('<cert-…>')) u, (SELECT count(*) FROM organizations WHERE lower(owner_email)=lower('<cert-…>')) o, (SELECT count(*) FROM pending_signups WHERE lower(email)=lower('<cert-…>') AND consumed_at IS NULL) p;` doit renvoyer `0 | 0 | 1`.

Après chaque parcours, relever : `SELECT subscription_status, plan, stripe_subscription_id, trial_ends_at, trial_consumed_at, current_period_end, cancel_at_period_end, past_due_since, last_subscription_event_at FROM organizations WHERE owner_email = '<cert-…>'` et le nombre d'abonnements du client dans le Dashboard Stripe TEST.

## 2. Essai unique (un seul essai gratuit par identité)

1. Compte A : 1.1 terminé (essai consommé). Annuler l'abonnement (Dashboard TEST ou `POST /billing/cancel-trial`).
2. Refaire un parcours d'inscription avec **le même e-mail** puis avec **un autre e-mail mais la même carte** : le devis (`POST /api/billing/quote`) doit renvoyer `trialEligible=false` (« dû aujourd'hui » = prix du plan) et `finalize` ne doit **pas** accorder de `trial_end`.
3. Un e-mail jamais vu garde l'essai.

## 3. Idempotence, concurrence, rejeu (le cœur de la PR)

| # | Scénario | Action | Attendu |
|---|---|---|---|
| 3.1 | Double finalisation | `node batch.mjs` (2 finalize simultanés × 6 comptes) | 1 organisation et 1 souscription par compte ; statuts 200/409 uniquement |
| 3.2 | Webhook + finalize simultanés | confirmer un SetupIntent puis lancer finalize **et** laisser le webhook partir | 1 souscription ; `organizations.stripe_subscription_id` = celle de Stripe |
| 3.3 | Onglet fermé après confirmation | confirmer le SetupIntent (script `idem.mjs`/`confirmSetup`) **sans** appeler finalize | le webhook `setup_intent.succeeded` crée lui-même Customer + souscription d'essai ; organisation `trialing` (sinon `pending_billing`, non premium) |
| 3.4 | Rejeu d'un évènement | Dashboard TEST > Développeurs > Évènements > « Renvoyer » (`invoice.paid`, `customer.subscription.updated`, `payment_intent.succeeded`) | HTTP 200, **aucune** double écriture (crédits, droits, organisation) |
| 3.5 | Ordre inversé | renvoyer un ancien `customer.subscription.updated` après un plus récent | log `evenement d'abonnement perime` ; plan/statut **inchangés** ; `last_subscription_event_at` ne recule pas |
| 3.6 | Organisation non canonique | évènement dont `metadata.orgId` est un e-mail (ancienne session) | HTTP 200 (pas de 500 en boucle), aucune ligne `default` créée |
| 3.7 | Add-on pendant l'essai | acheter un add-on sur un compte `trialing` | l'abonnement du plan n'est **pas** écrasé ; le plan reste `trialing` après `invoice.paid` d'add-on |

## 4. Cycle de vie de l'abonnement (nouvelles colonnes)

| # | Action (Dashboard TEST) | Attendu en base |
|---|---|---|
| 4.1 | Programmer l'annulation en fin de période | `cancel_at_period_end=true`, `cancel_at` renseigné, statut inchangé ; retour arrière → `false`/NULL |
| 4.2 | Renouvellement (horloge de test / avancer le temps) | `current_period_end` avance |
| 4.3 | Carte `…0341` puis renouvellement échoué | `invoice.payment_failed` → `subscription_status=past_due`, `past_due_since` posé **une fois** (une relance ne le repousse pas) ; paiement réussi ensuite → `active`, `past_due_since` NULL |
| 4.4 | Remboursement de crédits IA | rembourser (total puis partiel) le paiement du pack 1.4 | crédits non consommés retirés (jamais de solde négatif), lignes `ai_credit_refunds` idempotentes par `re_…` ; rejouer l'évènement ne retire rien de plus |
| 4.5 | Réactivation | réactiver depuis le dashboard | statut `active`/`trialing`, `past_due_since` NULL |

## 5. Étanchéité TEST / LIVE

* Aucun `price_…` LIVE dans une session/intent TEST : inspecter les objets créés dans Stripe (tous `livemode:false`).
* Désactiver une variable de prix TEST d'add-on → la route répond **503** `ADDON_TEST_PRICE_NOT_CONFIGURED` **sans** appel Stripe.
* Un évènement signé du mauvais mode est refusé (400) et n'écrit rien.

## 6. Dégradation contrôlée (sur une base de test **sans** la migration, copie jetable)

Démarrer le service sur une copie de la base de test où les colonnes/table sont absentes :
connexion/`/me` OK (lecture dégradée, journal `ERROR … colonnes de facturation absentes`) ; webhook d'abonnement
200 (journal `ERROR … last_subscription_event_at ABSENTE`, garde d'ordre inactive) ; évènement de remboursement : journal
`AI_CREDIT_REFUNDS_TABLE_MISSING`, évènement non bloquant et **rejouable** une fois la table créée. Aucune donnée corrompue.

## 7. Nettoyage (obligatoire)

1. Dashboard Stripe TEST : supprimer les clients `cert-*` (supprime leurs abonnements).
2. Base de **test** uniquement : `DELETE FROM organizations WHERE owner_email LIKE 'cert-%@flowpoint.test'` après suppression des lignes dépendantes (`organization_members`, `org_settings`, `users`, `pending_signups`, `checkout_subscription_claims`, `ai_credit_purchases`, `ai_credit_refunds`, `billing_events`) — ou supprimer l'environnement de test entier.
3. Vérifier qu'aucun évènement LIVE n'a été reçu (`billing_events.livemode` / journal du webhook).

## 8. Critères de sortie

Tous les attendus ci-dessus vérifiés ; aucune souscription en double dans Stripe ; aucune erreur 5xx dans les journaux hors cas 6 ;
`SELECT owner_email, count(*) FROM organizations GROUP BY 1 HAVING count(*) > 1` vide. Consigner dates, versions du
commit et captures dans le dossier de certification.
