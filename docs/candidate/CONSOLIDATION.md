# Branche candidate consolidée — `claude/candidate-beta2-consolidated`

Base `origin/Flowpoint`. Intègre, dans l'ordre : #637 (`claude/mig-reconcile`), #636 (`claude/rls-organizations-policy`), #639 + #643
(`claude/port-lot3-security`, `claude/port-lot3b-security-rest`), #640 + #641 (`claude/port-lot2-billing`, `claude/port-lot2b-paid-access`),
#638 + #642 (`claude/port-lot4-signup`, `claude/port-lot4b-preregister`). Aucun déploiement, aucun paiement LIVE, aucune dépense.

## Conflits de fusion résolus (les deux comportements conservés)
| Fichier | Fusion |
|---|---|
| `services/local-maps-service.ts` (#636 × #639) | `Queryable` (RLS) + identifiants `newId("hm")` |
| `routes/auth.ts` (#643 × #638) | envoi du lien de connexion par l'expéditeur localisé `mailer.sendLoginLink` (12 langues, anglais par défaut) **avec** journaux masqués (`maskEmailForAuthLog`), réponse neutre et suppression du jeton si l'envoi échoue (#643) ; cookie de langue d'inscription **et** état OAuth lié au cookie |
| `routes/public-billing.ts`, `routes/stripe-webhook.ts` (#640/#641 × #638, #638 × #642) | import `subPeriodEnd` + langue/nom d'organisation neutre ; ancrage de l'abonnement dans la transaction d'activation |
| `artifacts/flowpoint-export/login.html` | message neutre (anti-énumération) + lien « créer un compte » + erreurs localisées |
| `tests/conversion-b-fp-lid.test.ts`, `docs/portage-lot2/README.md` | assertions alignées sur l'état OAuth aléatoire de #643 ; entrée « lot 4b » conservée |

## Décisions d'intégration (revues ChatGPT et exigences du propriétaire)
1. **Schéma canonique complet par `pnpm run migrate`** (`services/schema-bootstrap.ts`, `migrate.ts`) : `users`, `organization_members`, `org_member_permissions`, tables agent IA / CRM / comportement-CRO / GBP / veille / stratégie, outbox IA, `checkout_post_tokens`, politiques d'isolation du démarrage. Vérifié : le schéma issu de `migrate` est **identique** à celui d'une base migrée puis démarrée (diff `pg_dump` vide). La suppression des politiques `USING (true)` de production (`sellers_app_user_all`, …) reste réservée au démarrage : `migrate` ne retire aucun objet (garde `prod-schema-compat-db`). Les fixtures factices des tests (création de `users`, colonnes `language`…) sont supprimées : les tests passent sur une base vierge migrée.
2. **#641 `normalizeSubscriptionStatus`** : un identifiant d'abonnement seul ne prouve plus un statut actif. `active` exige une preuve (événement d'abonnement authentifié postérieur à la fin d'essai — `last_subscription_event_at` — ou période payée future) ; sinon `trialing` borné pendant `SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS` (72 h), puis `incomplete` + `needsReconciliation` (journalisé). Tests : essai expiré avec identifiant périmé, paiement refusé, webhook retardé, rejeu, renouvellement réussi.
3. **Avant `enforce`** : `PAID_ACCESS_MODE=report` par défaut (test dédié) ; `enforce` est **refusé** sans `PAST_DUE_RULE_ACTIVATED_AT` valide (hors NODE_ENV=test) ; GET à effet de bord / coût (`/overview/insights`, `/behavioral/snippet`, `/seo/maps`, `/local-seo/citations`, `/competitors/suggestions`, `/pagespeed/*`) traités comme écritures en lecture seule ; liste des préfixes exemptés figée par test ; grâce « annulé sans date de fin » = `CANCELED_UNKNOWN_END_GRACE_DAYS` (**14 j : politique à confirmer par le propriétaire**). Workers / cron : voir « Points ouverts ».
4. **Facturation au paiement** : `POST /api/public/billing-details` et `billingAddress` / `taxId` de `payment-intent` ; Address Element (billing) + TVA + raison sociale facultative dans `checkout-payment.html` ; persistance `pending_signups.billing_details` → `organizations.billing_details` (migration additive **036**, retour arrière fourni) ; Customer Stripe : adresse, nom de facturation, Tax ID (`eu_vat`, `gb_vat`, `ch_vat`, `no_vat`), langue de facturation. Le formulaire d'inscription reste à quatre champs.
5. **`/admin/test-session`** : 404 inconditionnel en production, sur Render / tout hébergement et si Stripe est en LIVE ; en environnement isolé : `ADMIN_TEST_SESSION_ENABLED=true` + `ADMIN_KEY`. Outils `tools/record-*.mjs` : usage réservé aux environnements isolés.
6. **RLS** : `loadBillingContext(orgId, requestExecutor(req))` dans le middleware d'accès payant et les routes de facturation ; `planGate` lit plan / add-ons sous `orgScopedDb`. Baseline `pool-access-baseline.json` régénérée : uniquement des **baisses** (migrations d'accès vers `orgDb`), aucun nouvel accès privé ; les accès restants sont classe B (voir `docs/RLS-CHEMINS-PRIVILEGIES.md`).
7. **Journaux sans donnée personnelle** : adresse e-mail masquée et messages d'erreur fournisseur expurgés (mailer, connexion par lien).

## Points ouverts (décisions du propriétaire)
- Grâce « annulé sans date de fin » : 14 jours provisoires.
- `enforce` : à n'activer qu'après décision explicite + `PAST_DUE_RULE_ACTIVATED_AT` fixé ; **workers / cron** (rapports planifiés, audits récurrents, IA autopilote) ne consultent pas encore le mode d'accès : une organisation en lecture seule continuerait à être traitée en tâche de fond — à traiter avant `enforce` (inventaire : `grep -rn "setInterval\|cron" artifacts/api-server/src`).
- Détection systématique des abonnements « à réconcilier » (`needsReconciliation`) : aujourd'hui journalisée ; une requête SQL de contrôle est fournie dans le protocole, un worker de rattrapage reste à décider.
- Index unique `organizations(owner_email)` (034) : toujours dormant.
- PostgreSQL local de validation : 16 (la CI GitHub utilise 17).
