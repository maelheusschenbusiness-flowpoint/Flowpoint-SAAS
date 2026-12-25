# Simulation de l'activation de l'accès payant sur les 4 organisations de production

Fixtures **anonymisées** (aucune donnée de production lue) reproduisant le **relevé réel du 25/12** (agrégats) : (Q) organisation **QA interne**
(`is_internal_qa=true`, ultra, statut `none`, sans abonnement) ; (K) standard **`canceled` sans `current_period_end`** ; (D) standard **`past_due`** sans date ;
(T) standard **`trialing`** (l'état exact de l'essai n'est pas connu : variantes T1 à T4). **Aucune organisation `active`.** Résultat obtenu avec le
**vrai** middleware `requirePaidAccess` et le **vrai** `loadBillingContext` sur PostgreSQL, `PAID_ACCESS_MODE=enforce`.

Légende : **OK** = autorisé ; **LECTURE SEULE** = 402 `SUBSCRIPTION_READ_ONLY` (écriture refusée, données conservées) ; **REFUSE** = 402 `SUBSCRIPTION_REQUIRED`.
La consommation de crédits IA est en plus gardée dans la route.

Règles décidées :
* **(a) QA interne** : exemptée par le drapeau explicite `is_internal_qa = true` (plus de dépendance à un UUID fixe), testée sur routes réelles ; Q' prouve que sans drapeau elle serait bloquée.
* **(b) `canceled` sans fin de période** : une donnée manquante ne bascule pas un client. Accès complet pendant **14 jours** (`CANCELED_UNKNOWN_END_GRACE_DAYS`, 0..60) mesurés depuis `PAST_DUE_RULE_ACTIVATED_AT`
  (date d'activation de la règle, **à fixer avant `enforce`**, sinon démarrage du processus = grâce glissante), puis lecture seule sans aucune perte. Renseigner `current_period_end` quand une date Stripe fiable existe supprime la grâce.
* **(c) `trialing`** : essai en cours (T1) ou souscription Stripe (T1, T2 : un essai échu avec souscription devient `active`) = accès complet ; essai échu/inexistant **sans souscription** (T3, T4) = 402 avec `/me`, facturation, plans, export, effacement et suppression de compte ouverts (écran de paiement, aucune donnée perdue). Le preflight (3d) liste les `trialing` sans souscription.
* **(d) `past_due`** : grâce de 3 jours démarrant à l'application de la migration 030 (D0, D2), lecture seule ensuite (D4) ; sans 030, la grâce suit l'ancre de règle (D\*).

| Cle | Fixture | Plan | Statut | past_due_since | Periode payee jusqu'a |
|---|---|---|---|---|---|
| Q | Org QA interne (is_internal_qa=true) — ultra, statut none, sans abonnement | ultra | none | — | — |
| Q' | Meme organisation QA si le drapeau etait absent (preuve que le drapeau seul protege) | ultra | none | — | — |
| K0 | Org K — standard, canceled SANS fin de periode ; regle activee maintenant (J0) | standard | canceled | — | — |
| K13 | Org K — idem, regle activee il y a 13 j (grace de 14 j en cours) | standard | canceled | — | — |
| K15 | Org K — idem, regle activee il y a 15 j (grace echue) | standard | canceled | — | — |
| D0 | Org D — standard, past_due ; migration 030 appliquee a l'instant (J0) | standard | past_due | maintenant | dans 10 j |
| D2 | Org D — idem a J+2 (grace de 3 j en cours) | standard | past_due | il y a 2 j | dans 10 j |
| D4 | Org D — idem a J+4 (grace echue, sans paiement) | standard | past_due | il y a 4 j | dans 10 j |
| D* | Org D — migration 030 NON appliquee (past_due_since NULL), ancre de regle = il y a 4 j | standard | past_due | — | dans 10 j |
| T1 | Org T — trialing, souscription Stripe, essai en cours (J+7) | standard | trialing | — | dans 7 j |
| T2 | Org T — trialing, souscription Stripe, essai ECHU (Stripe continue : devient active) | standard | trialing | — | dans 20 j |
| T3 | Org T — trialing SANS souscription, essai reel echu (carte jamais debitee) | standard | trialing | — | — |
| T4 | Org T — trialing SANS souscription ni trial_consumed_at (faux essai de l'ancien code) | standard | trialing | — | — |

| Methode | Route | Usage | Q | Q' | K0 | K13 | K15 | D0 | D2 | D4 | D* | T1 | T2 | T3 | T4 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| GET | `/api/me` | Profil, droits, etat d'acces | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| GET | `/api/overview` | Tableau de bord | OK | REFUSE | OK | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | REFUSE |
| GET | `/api/audits` | Lire les audits | OK | REFUSE | OK | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | REFUSE |
| POST | `/api/audits` | Lancer un audit | OK | REFUSE | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | REFUSE | REFUSE |
| GET | `/api/monitors` | Lire les moniteurs | OK | REFUSE | OK | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | REFUSE |
| POST | `/api/monitors` | Creer un moniteur | OK | REFUSE | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | REFUSE | REFUSE |
| DELETE | `/api/monitors/abc` | Supprimer un moniteur | OK | REFUSE | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | REFUSE | REFUSE |
| GET | `/api/reports` | Lire les rapports | OK | REFUSE | OK | OK | OK | OK | OK | OK | OK | OK | OK | REFUSE | REFUSE |
| POST | `/api/reports` | Generer un rapport | OK | REFUSE | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | REFUSE | REFUSE |
| POST | `/api/ai/chat` | Assistant IA (consomme des credits) | OK | REFUSE | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | REFUSE | REFUSE |
| POST | `/api/ai-credits/consume` | Consommer des credits IA | OK | OK | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | OK | OK |
| PATCH | `/api/team/members/x` | Modifier l'equipe | OK | REFUSE | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | REFUSE | REFUSE |
| POST | `/api/addons/seoChangeImpact/activate` | Activer un add-on | OK | OK | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | OK | OK |
| GET | `/api/settings/data-export` | EXPORT de ses donnees | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| DELETE | `/api/settings/data` | SUPPRESSION de ses donnees (droit a l'effacement) | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| DELETE | `/api/billing/account` | Suppression du compte | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| GET | `/api/billing/subscription` | Lire l'abonnement | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/portal` | Portail de facturation Stripe | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/reactivate` | Reactiver / reprendre l'abonnement | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/checkout-ai-credits` | Acheter des credits IA | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/auth/logout` | Se deconnecter | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| PATCH | `/api/preferences` | Preferences utilisateur | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| PATCH | `/api/me/settings` | Parametres metier | OK | OK | OK | OK | LECTURE SEULE | OK | OK | LECTURE SEULE | LECTURE SEULE | OK | OK | OK | OK |
| POST | `/api/webhooks/stripe` | Webhook Stripe | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
| POST | `/api/billing/webhook` | Webhook Stripe (alias) | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK | OK |
