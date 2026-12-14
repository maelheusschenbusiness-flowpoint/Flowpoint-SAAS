# GitHub : évolution possible vers une GitHub App (lecture seule granulaire)

Statut : étude, **rien n'est implémenté**. L'intégration actuelle (OAuth App « FlowPoint TEST » / production) reste
la référence ; voir `artifacts/api-server/src/routes/github.ts`.

## Limite de l'OAuth App actuelle
Une OAuth App ne propose pas de lecture seule des dépôts privés : il faut le scope `repo` (lecture **et** écriture
chez GitHub). FlowPoint ne fait que lire, mais le jeton, s'il fuitait, aurait plus de pouvoir que nécessaire.
Mitigations en place : chiffrement AES-256-GCM, révocation du seul jeton, option `GITHUB_INTEGRATION_SCOPE=public_repo`.

## Ce qu'apporterait une GitHub App
- Permissions **granulaires en lecture seule**, déclarées une fois : Metadata (obligatoire), Contents, Actions,
  Deployments, Issues, Pull requests, Commit statuses — toutes en *Read-only*.
- Installation **par compte/organisation GitHub**, avec choix des dépôts accessibles (ex. un seul dépôt).
- Deux modes de jeton : *installation token* (serveur, ~1 h, aucun jeton utilisateur stocké) ou *user-to-server*
  (peut expirer, avec refresh token). Le mode installation convient à FlowPoint (analyse côté serveur).
- Webhooks natifs (push, deployment, workflow_run) à la place du polling ; quotas d'API plus élevés.

## Coût de la migration (à arbitrer plus tard)
1. Création de l'App (par l'organisation FlowPoint, **distincte** des Apps AI Lab), clé privée à stocker en secret.
2. Nouveau flux : redirection vers la page d'installation, retour avec `installation_id` (à valider par le même
   mécanisme de `state` que `github_oauth_states`), puis génération d'un JWT d'App → installation token à la demande.
3. Schéma : remplacer `access_token` par `installation_id` (+ compte, dépôts autorisés) ; plus de secret par organisation.
4. Gestion des évènements `installation` / `installation_repositories` (suppression, suspension) et des quotas.
5. Migration des organisations connectées en OAuth (aujourd'hui : 0 en TEST et en production).

## Recommandation
Le nombre de connexions existantes est nul : le moment est favorable pour basculer **avant** l'ouverture commerciale
si l'analyse de dépôts privés est un argument de vente. Sinon, conserver l'OAuth App avec les mitigations ci-dessus et
planifier la GitHub App avec le premier client demandant « accès en lecture seule, un dépôt seulement ».
Les noms de permissions et la durée des jetons doivent être revérifiés dans la documentation GitHub au moment de l'étude détaillée.
