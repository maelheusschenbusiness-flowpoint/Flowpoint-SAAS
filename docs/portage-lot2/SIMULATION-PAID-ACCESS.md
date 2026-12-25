# Simulation de l'activation de l'accès payant sur les 4 organisations de production

Fixtures **anonymisées** (aucune donnée de production lue) reproduisant le relevé du 25/12 : trois organisations `active`
(A, B, C) et une `past_due` sans date (D). Les plans sont représentatifs (standard / pro / ultra) : les plans exacts sont à
confirmer par `migrations/diagnostics/a10_paid_access_preflight.sql` (lecture seule). Résultat obtenu avec le **vrai**
middleware `requirePaidAccess` et le **vrai** `loadBillingContext` sur PostgreSQL, `PAID_ACCESS_MODE=enforce`.

Légende : **OK** = autorisé ; **LECTURE SEULE** = 402 `SUBSCRIPTION_READ_ONLY` (ecriture refusee, donnees conservees) ;
**REFUSE** = 402 `SUBSCRIPTION_REQUIRED` ; la consommation de credits IA est en plus gardee dans la route elle-meme.

Lecture du tableau :
* **A, B, C** : aucune route bloquée, aucune méthode. Aucun changement visible pour ces clients.
* **D0 / D2 (grâce de 3 jours depuis la migration 030)** : accès complet ; **D4** : lecture seule (les lectures, l'export, la
  suppression à la demande, le paiement, la réactivation, la déconnexion et les webhooks restent possibles).
* **D\*\*** : si la migration 030 n'est pas appliquée, `past_due_since` reste NULL et l'ancre est le démarrage du processus
  (ou `PAST_DUE_RULE_ACTIVATED_AT`) : la grâce est recalculée à chaque redémarrage — ce n'est jamais un basculement brutal,
  mais la grâce ne se termine pas tant que l'ancre se renouvelle : **appliquer 030 avant `enforce`** (ou fixer `PAST_DUE_RULE_ACTIVATED_AT`).
* **V1–V3** : variantes de sensibilité (ne figurent PAS dans le relevé) ; V1 est le piège principal à écarter par le preflight.

| Cle | Fixture | Plan | Statut | past_due_since | Periode payee jusqu'a |
|---|---|---|---|---|---|
| A | Org A — standard, active | standard | active | — | dans 12 j |
| B | Org B — pro, active | pro | active | — | dans 20 j |
| C | Org C — ultra, active | ultra | active | — | dans 5 j |
| D0 | Org D — standard, past_due, migration 030 appliquee a l'instant (J0) | standard | past_due | maintenant | dans 10 j |
| D2 | Org D — idem a J+2 (grace de 3 j en cours) | standard | past_due | il y a 2 j | dans 10 j |
| D4 | Org D — idem a J+4 (grace echue, sans paiement) | standard | past_due | il y a 4 j | dans 10 j |
| D* | Org D — migration 030 NON appliquee (past_due_since NULL), ancre de regle = il y a 4 j | standard | past_due | — | dans 10 j |
| D** | Org D — migration 030 NON appliquee, ancre = demarrage du processus (defaut) | standard | past_due | — | dans 10 j |
| V1 | Variante — « active » SANS stripe_subscription_id (ligne creee a la main / ancienne) | standard | active | — | — |
| V2 | Variante — canceled sans current_period_end | standard | canceled | — | — |
| V3 | Variante — active + cancel_at_period_end, periode echue de 1 j (webhook de fin manquant) | pro | active (+cancel_at_period_end) | — | il y a 1 j |

| Methode | Route | Usage | A | B | C | D0 | D2 | D4 | D* | D** | V1 | V2 | V3 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| GET | `/api/me` | Profil, droits, etat d'acces | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| GET | `/api/overview` | Tableau de bord | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | OK | OK |
| GET | `/api/audits` | Lire les audits | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | OK | OK |
| POST | `/api/audits` | Lancer un audit | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | REFUSE | LECTURE SEULE | LECTURE SEULE |
| GET | `/api/monitors` | Lire les moniteurs | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | OK | OK |
| POST | `/api/monitors` | Creer un moniteur | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | REFUSE | LECTURE SEULE | LECTURE SEULE |
| DELETE | `/api/monitors/abc` | Supprimer un moniteur | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | REFUSE | LECTURE SEULE | LECTURE SEULE |
| GET | `/api/reports` | Lire les rapports | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | OK | OK |
| POST | `/api/reports` | Generer un rapport | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | REFUSE | LECTURE SEULE | LECTURE SEULE |
| POST | `/api/ai/chat` | Assistant IA (consomme des credits) | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | REFUSE | LECTURE SEULE | LECTURE SEULE |
| POST | `/api/ai-credits/consume` | Consommer des credits IA | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE |
| PATCH | `/api/team/members/x` | Modifier l'equipe | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | REFUSE | LECTURE SEULE | LECTURE SEULE |
| POST | `/api/addons/seoChangeImpact/activate` | Activer un add-on | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE |
| GET | `/api/settings/data-export` | EXPORT de ses donnees | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| DELETE | `/api/settings/data` | SUPPRESSION de ses donnees (droit a l'effacement) | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| DELETE | `/api/billing/account` | Suppression du compte | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| GET | `/api/billing/subscription` | Lire l'abonnement | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/portal` | Portail de facturation Stripe | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/reactivate` | Reactiver / reprendre l'abonnement | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/checkout-ai-credits` | Acheter des credits IA | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/auth/logout` | Se deconnecter | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| PATCH | `/api/preferences` | Preferences utilisateur | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| PATCH | `/api/me/settings` | Parametres metier | OK | OK | OK | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE |
| POST | `/api/webhooks/stripe` | Webhook Stripe | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/webhook` | Webhook Stripe (alias) | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
