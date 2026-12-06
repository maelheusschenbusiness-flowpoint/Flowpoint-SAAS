# Passage en production — bêta 2.0 (PR #589) et rollback

Document de procédure. Aucune étape ne doit être exécutée sans le GO explicite du propriétaire.
Les commits « cert-only » (amorce `PG*`, TLS Supabase, attestation de démarrage de Flowpoint-Test) ne font pas partie de #589 et ne doivent pas être fusionnés.

## 1. Pré-requis (avant la fusion)

- CI verte sur le dernier commit de #589 (job « Types, build, tests »).
- Flowpoint-Test déployé sur le même contenu applicatif que #589, démarrage propre dans les journaux Render, rendu navigateur vérifié.
- Relever le commit actuellement `live` en production sur Render (id du déploiement et SHA) : c'est la cible du rollback.
- Sauvegarde / point de restauration de la base de production (snapshot Supabase) juste avant la fusion.
- Aucune variable de prix n'est à créer pour la fusion elle-même : les add-ons dépendant d'une variable `STRIPE_PRICE_ID_*` absente restent masqués et non achetables (comportement attendu, garde de prix).

## 2. Migrations de base de données

Toutes sont additives et idempotentes (`CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), exécutées au démarrage par `init-data-tables` hors du bloc déjà enregistré `missing-production-tables-v3` :

- `google_tokens` (colonnes de migration), `gsc_page_data`, `sla_targets`, tables Agency / Behavioral / add-ons du lot 1, `roles.color` (rôles personnalisés).
- Aucune suppression, aucun renommage, aucune réécriture de données existantes. Il n'y a donc pas de migration descendante à prévoir : un retour au code précédent ignore simplement les nouvelles colonnes et tables.
- Vérification après démarrage : journaux `[init-data-tables] ... done`, puis `select column_name from information_schema.columns where table_name='roles' and column_name='color'` doit renvoyer `color`.

## 3. Séquence de déploiement

1. Annoncer la fenêtre, noter le SHA live actuel (rollback).
2. Fusionner #589 dans `Flowpoint` (fusion normale, pas de squash des commits cert).
3. Laisser Render déployer automatiquement ; suivre le déploiement jusqu'à `live`.
4. Lire les journaux de démarrage : pas d'erreur `FATAL`, migrations `done`, serveur en écoute.
5. Fermer les PR individuelles devenues redondantes (#577, #581–#588) une fois #589 fusionnée.

## 4. Tests de fumée (production, lecture seule d'abord)

- `GET /api/health` : 200.
- `GET /api/plans` : catalogue cohérent ; Behavioral AI à 34 €/mois ; AI Workspace Launch absent ; `globalMonitoring`, `agencyPacks`, `crmIntegration`, `aiGbpPosting` toujours « coming_soon » sans bouton d'achat.
- Connexion avec un compte réel, ouverture du dashboard, de Facturation > Add-ons, de la page tarifs et du panier : mêmes add-ons achetables, aucun add-on bloqué achetable.
- Enterprise Permissions et Advanced Webhooks : accès 402 pour un forfait non éligible, accès normal pour Ultra ; création d'un rôle personnalisé avec permissions et couleur.
- Aucun achat ni abonnement payant ne doit être effectué pour ces tests.

## 5. Droits acquis

Les add-ons déjà actifs restent actifs : l'éligibilité au forfait n'est vérifiée qu'à l'activation et au devis, pas à l'usage. Aucun droit acquis n'est retiré par cette version.

## 6. Rollback

Critères : erreur au démarrage, régression de facturation ou d'authentification, fuite inter-organisations, ou décision du propriétaire.

1. Render > service de production > Deploys : « Rollback » vers le déploiement live noté à l'étape 1 (restitue immédiatement l'ancien code, sans rebuild).
2. En parallèle, rétablir la branche : `git revert -m 1 <SHA de fusion de #589>` sur `Flowpoint`, via une PR de revert, pour que le prochain déploiement automatique ne ramène pas le code retiré.
3. Base de données : ne rien supprimer. Les tables et colonnes ajoutées sont inoffensives pour l'ancien code ; ne restaurer le snapshot que si une corruption de données est constatée (décision du propriétaire, perte des écritures postérieures au snapshot).
4. Contrôler `GET /api/health`, la connexion et la facturation après le rollback.
5. Stripe : aucune modification de prix ou de produit n'étant faite par cette version, aucune action Stripe n'est requise au rollback.

## 7. Points à connaître

- Les permissions d'un rôle personnalisé sont enregistrées et affichées, mais ne sont pas encore appliquées aux accès réels des membres (l'accès provient de `organization_members.role`). Le modal l'indique.
- Les promesses « SSO SAML » et « Custom domain » listées pour Ultra restent à arbitrer côté produit : les add-ons correspondants sont « coming_soon ».
- SEO Content Decay Radar n'est visible et achetable que lorsque sa variable de prix Stripe existe dans l'environnement ciblé.
- Les appels sortants des webhooks passent par un client protégé (DNS rebinding, redirections, IP privées, 3 sauts https maximum) ; les plateformes `custom` et `webhook` n'acceptent plus que https et les ports 443/8443.
