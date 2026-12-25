# Lot 2 — intégrité de la facturation (portage sélectif Test-Replit → Flowpoint)

Branche `claude/port-lot2-billing`, base `origin/Flowpoint`. **Pas de fusion de Test-Replit** : fichiers repris à la main,
fusion à trois voies avec la base commune `9c57783a`, et à chaque conflit les deux comportements sont conservés
(le code Flowpoint plus récent l'emporte : séparation stricte des prix TEST/LIVE de #311/#292/#605, garde HubSpot,
état des add-ons de #589/#631/#632, entonnoir transactionnel).

**Dépendance : `claude/mig-reconcile`** (DDL : migrations 029 `organizations_billing_state_columns`, 030 `past_due_since`, 031 `ai_credit_refunds`). Ce code *fonctionne* sans (dégradation contrôlée, voir plus bas) mais la
certification et les tests PostgreSQL de cette PR supposent le schéma ci-dessous.

## Prérequis de schéma (à fournir par la branche de migrations)

| Objet | Définition de référence (Test-Replit) | Présent en prod (22/12) | Utilisé par |
|---|---|---|---|
| `organizations.last_subscription_event_at TIMESTAMPTZ` (le « filigrane » ; migration 020 de TR) | nullable | **absente** | `claimSubscriptionEventOrder` (stripe-webhook) |
| `organizations.current_period_end TIMESTAMPTZ` (021) | nullable | présente | webhook, `org-data`, `billing-context` |
| `organizations.cancel_at_period_end BOOLEAN NOT NULL DEFAULT false` et `cancel_at TIMESTAMPTZ` (023) | | `cancel_at_period_end` présente, `cancel_at` **à vérifier** | webhook, `org-data` |
| `organizations.past_due_since TIMESTAMPTZ` (028) + rattrapage `SET past_due_since = NOW() WHERE subscription_status='past_due' AND past_due_since IS NULL` | additif | **absente** | `persistOrgData`, `billing-context`, réactivation |
| table `ai_credit_refunds` (027) (+ index `purchase_id`, `org_id,created_at`) | voir TR `migrations/027_ai_credit_refunds.sql` | **absente** | `ai-credit-refunds.ts` |
| `organizations.addons JSONB`, `pending_plan`, `pending_plan_date`, `owner_first_name`, `owner_last_name`, `website` (021) | additif | supposées présentes (lues par `loadOrgData` sur Flowpoint) | `org-data` |
| table `checkout_subscription_claims` (verrou d'idempotence de souscription) | créée à la demande par `ensureClaimTable` (`CREATE TABLE IF NOT EXISTS` + RLS forcée) | absente | `signup-subscription` |

Pour les tests locaux, ce DDL a été appliqué à une base jetable **sans** être commité comme migration ; la suite a ensuite été rejouée sur une base construite avec les migrations 029–031 réelles de `claude/mig-reconcile` (mêmes résultats). Attention : `ai_credit_refunds` y est en RLS forcée avec politiques tenant ; l'écriture du webhook (classe B) doit donc passer par le rôle privilégié du pool, comme `ai_credit_purchases`.
Aucune migration n'est ajoutée par cette PR. Le fichier `migrations/diagnostics/a09_trialing_sans_souscription.sql`
(lecture seule, requête de détection des essais sans souscription) est ajouté tel quel (pas un fichier de migration).

### Dégradations contrôlées (colonne/table absente = pas de corruption)
* `loadOrgData` : sur `42703`, relecture sans les colonnes récentes (NULL / false) + journal ERROR ; `persistOrgData` : écriture rejouée sans les colonnes optionnelles (le reste de l'état est écrit).
* `claimSubscriptionEventOrder` : fail-open journalisé ERROR (protection d'ordre inactive, jamais de blocage de transition légitime).
* Réactivation : statut écrit même sans `past_due_since`.
* Remboursement de crédits IA : table absente (`42P01`) → journal `AI_CREDIT_REFUNDS_TABLE_MISSING`, évènement non bloquant, **rejouable** après création de la table.

## Ce qui est porté

| Thème | Fichiers / sources (Test-Replit) |
|---|---|
| Ordre des évènements d'abonnement (filigrane), idempotence, rejeu | `stripe-webhook.ts` (`claimSubscriptionEventOrder`, `9427415b`/#137) |
| `current_period_end`, `cancel_at_period_end`, `cancel_at`, `past_due_since` persistés | `stripe-webhook.ts`, `org-data.ts`, `subscription-state.ts` (`resolveAccessMode`, fonctions pures), `billing-context.ts` (champs ajoutés, additifs), `access-config.ts` |
| Abonnement d'add-on ne remplace plus l'abonnement principal ; facture d'add-on ne fait pas passer `trialing→active` ; pas de double comptage entonnoir | `stripe-webhook.ts` (#511/#514, D3/D5), `signup-subscription.ts`, `public-billing.ts` |
| Organisation non canonique (e-mail) : plus de boucle 500 | `claimSubscriptionEventOrder` (`id::text = $1 OR owner_email = $1`), garde existante #446 |
| Essai unique par identité | `stripe-trial-history.ts`, `resolveTrialEligibility` (public-billing), revalidation à la finalisation |
| Souscription d'essai créée par le webhook (onglet fermé), sans doublon avec finalize | `signup-subscription.ts`, `checkout-subscription-claim.ts`, `checkout-subscription-create.ts`, `trial-subscription-reconcile.ts`, webhook `setup_intent/payment_intent.succeeded` |
| Un seul Customer par inscription, créé **après** confirmation | `pending-signup-stripe-customer.ts` (+ public-billing : plus de Customer à l'ouverture du checkout) |
| Verrou d'activation par e-mail / jeton (une organisation par propriétaire) | `signup-activation-lock.ts`, `activateNewSignup` |
| `GET /billing/verify` : id de session borné, erreurs Stripe classées (404/503/502), propriété de la session, crédits lus dans le registre, add-ons confirmés par le webhook (202 pending) | `billing-verify-guards.ts`, `billing.ts` ; la déduction du plan par le prix et le refus d'un rejeu d'une autre souscription étaient déjà sur Flowpoint |
| Crédits IA : pack/montant/bénéficiaire/mode recalculés côté serveur (jamais les metadata), panier combiné, remboursement | `ai-credit-verification.ts`, `ai-credit-cart.ts`, `ai-credit-refunds.ts`, webhook + finalize |
| Sélecteur unique de clé publiable alignée sur le mode (jamais `pk_live` avec un intent TEST) | `stripe-factory.ts` (`getPublishableKey`, `getStripeKeyPairMode`) |
| Page de retour de paiement honnête (états attente / échec / session invalide / non connecté, jamais de succès présumé) | `checkout-return.html` (+ `funnel-theme.css/js`, identiques à Test-Replit, déjà requis par la page) |
| Mise à niveau : lignes de plan dupliquées retirées | `billing.ts` (`/billing/upgrade`) |

## Non porté dans cette PR (et pourquoi)

| Élément | Raison / lot |
|---|---|
| Vérification de signature stricte liée au mode (`cd747571`, `4c2a9afe`, `feec8d13`), tests `stripe-webhook-signature`, `-unsigned-containment`, `-secret-test-seul` | Flowpoint a déjà sa propre séparation d'environnements (`897c6879`) ; la variante TR exige `sk_`/secret de mode et refuserait une clé restreinte `rk_` : **lot 3** (sécurité), à valider sur la config Render réelle. Constat : sans secret configuré hors production, Flowpoint accepte un évènement non signé |
| `requirePaidAccess` / `planGate` / mode lecture seule (`resolveAccessMode` appliqué), `routes/me.ts`, `ai-credits/consume` | Changement de comportement d'accès pour les clients existants (lecture seule après annulation / `past_due`) : PR dédiée avec simulation sur les 4 organisations de production. Les fonctions pures et les champs de contexte sont déjà là, **non appliqués** |
| `/auth/pre-register` « ligne pending uniquement » (CA-9) | Fichier `auth.ts` partagé avec le **lot 4** (formulaire 4 champs, langue). Flowpoint crée encore un utilisateur et un Customer Stripe à la pré-inscription : à porter avec le lot 4 (ou PR dédiée). Le code porté tolère les deux (le Customer pré-ancré est réutilisé) |
| Textes anglais/localisés (`language`, `applySignupLanguage`, e-mails `orgId`/`email-localization`, messages d'erreur EN de `public-billing`) | **Lot 4** ; messages français de Flowpoint conservés |
| `checkout.html`, `checkout-payment.html`, `success.html`, `cancel.html`, `pricing.html`, `billing-i18n-en.js`, `funnel-offer.js`, `pricing-funnel.js` | Inséparables de la traduction/thème (lot 4) ; Flowpoint est en avance sur `checkout.html` (messages de devis add-ons) et `pricing.html` |
| Tests `plan-price-mode`, `stripe-factory` (prix TEST/LIVE de TR) | Contredisent la résolution stricte de Flowpoint (déjà testée) |
| Migrations 019–028, index unique `owner_email` (025), RLS `checkout_post_tokens` (#602) | `claude/mig-reconcile` / lot 3 |
| `reactivate-subscription` « trial préservé », `account-deletion`, `ai-credit-cart` UI | `reactivate` : remise à zéro de `past_due_since` portée ; le reste déjà sur Flowpoint ou hors périmètre |
| SetupIntent : `payment_method_types:["card"]` (au lieu de `automatic_payment_methods`) | **Porté** (essai « carte obligatoire », BLIK/Link retirés) : à valider produit à la certification |

## Coordination RLS (#636) — requêtes SQL nouvelles ou modifiées

Aucune migration vers `req.orgDb` n'est anticipée : style `pool.query` de Flowpoint conservé. Classes de `docs/RLS-CHEMINS-PRIVILEGIES.md`.
Aucune de ces requêtes n'est une route authentifiée d'organisation (classe A) hors la première ligne.

| Fichier | Requête | Classe | Justification |
|---|---|---|---|
| `routes/billing.ts` (`GET /billing/verify`) | `SELECT SUM(credits) FROM ai_credit_purchases WHERE stripe_session_id=$1 AND org_id::text=$2` | **A** (org explicite) | route authentifiée ; à migrer vers `req.orgDb` par #636/consolidation (`org_id` déjà explicite) |
| `routes/stripe-webhook.ts` — `claimSubscriptionEventOrder`, `activateNewSignup` (INSERT/ON CONFLICT `organizations`, verrous), `billing_events` (montant), reprise d'état, remboursements | UPDATE/SELECT `organizations` par id ou `owner_email` | **B — PRIVILEGIE VOLONTAIRE** | l'organisation est résolue *depuis* le client/abonnement Stripe : aucun contexte d'organisation n'existe avant la résolution |
| `services/ai-credit-refunds.ts`, `ai-credit-verification.ts` | `ai_credit_purchases`, `ai_credit_refunds`, `organizations` (lookup par e-mail) | **B — PRIVILEGIE VOLONTAIRE** | appelés par le webhook seulement ; verrou consultatif par PaymentIntent |
| `services/signup-activation-lock.ts`, `signup-subscription.ts`, `pending-signup-stripe-customer.ts`, `checkout-subscription-claim.ts`, `stripe-trial-history.ts` | `pending_signups`, `organizations`, `checkout_subscription_claims`, verrous `pg_advisory_xact_lock` | **B — PRIVILEGIE VOLONTAIRE** | parcours public avant l'existence de l'organisation / verrous d'activation ; table de claims à RLS forcée sans politique (service uniquement) |
| `services/trial-subscription-reconcile.ts` | requête de rattrapage des essais sans souscription | **B — PRIVILEGIE VOLONTAIRE** | réconciliation planifiée, transversale aux organisations |
| `routes/public-billing.ts` (trial eligibility, expiry `pending_signups`, finalize) | `pending_signups`, `organizations` | **B** (jeton de pré-inscription) ; chemins authentifiés (`loadBillingContext`) inchangés | |
| `services/org-data.ts` | SELECT/UPDATE `organizations` | A/B mixte (inchangé) | fonctions déjà partagées ; SELECT/UPDATE enrichis de colonnes |
| `services/reactivate-subscription.ts` | UPDATE `organizations … past_due_since` | **B** | appelé à la connexion, hors contexte org |

Fichiers communs avec #636 : `services/billing-context.ts` (champs ajoutés, **modification additive minimale** : à fusionner avec le paramètre `db`),
`services/org-data.ts`, `routes/billing.ts`, `services/billing-service.ts` (non touché). Pas de reformatage.
