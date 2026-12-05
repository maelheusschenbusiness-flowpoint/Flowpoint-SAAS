# HubSpot — distribution Marketplace (SaaS multi-clients)

Sources : pages officielles developers.hubspot.com (app-configuration, manage-apps-in-hubspot, app-marketplace-listing-requirements, usage-guidelines), lues le 05/12/2026.

## Pourquoi pas une app privée
| Mode | Comptes installables |
|---|---|
| `private` + jeton statique | 1 compte (+10 comptes de test) |
| `private` + OAuth | 10 comptes allowlistés (100 pour un Solutions Partner) |
| `marketplace` + OAuth, avant listing | 25 comptes |
| `marketplace` + OAuth, listing approuvé | illimité |

Un SaaS multi-clients doit donc utiliser `distribution: marketplace` (OAuth obligatoire).

## Fichiers
- `integrations/hubspot/marketplace/` : projet HubSpot (plateforme 2026.03), app « Flowpoint » en `marketplace`, portées `oauth` + `crm.objects.contacts.read`, redirections production et test, webhooks contacts. Déployé dans le compte développeur 149914518 (build n°1).
- `integrations/hubspot/test-private/` : app privée de test utilisée pour la certification réelle sur Flowpoint-Test.

Déploiement : `hs project upload` depuis le dossier du projet. Note d'environnement : si l'API `api.hubapi.com` est interceptée par un proxy, exporter `HUBAPI_DOMAIN_OVERRIDE=api.hubspot`.

## Avant le listing (actions propriétaire)
1. Onglet Distribution de l'app : « Begin publishing » et acceptation de l'Acceptable Use Policy (sans cela, installation impossible hors comptes de test développeur).
2. Variables Render de l'app marketplace : `HUBSPOT_CLIENT_ID` / `HUBSPOT_CLIENT_SECRET` (le secret signe aussi les webhooks). En production, uniquement après validation.
3. `webhooks-hsmeta.json` : remplacer `targetUrl` par l'URL de production `https://app.flowpoint.pro/api/crm/webhook/hubspot` au moment du lancement.
4. Pages publiques requises : guide d'installation, support, conditions d'utilisation, politique de confidentialité (URLs de moins de 250 caractères ; autoriser le « HubSpot Crawler »).
5. Tarifs de la fiche identiques à ceux du site.
6. Accord Technology Partner.

## Exigences de listing
- 3 installations actives non affiliées, avec 30 jours d'activité réussie (requêtes API OAuth ou webhooks signés).
- OAuth uniquement ; portées minimales (déjà le cas : lecture des contacts).
- Revue : premier retour sous 10 jours ouvrés ; processus complet jusqu'à 60 jours ; une seule soumission à la fois.
- Limites d'API : 110 requêtes / 10 s par compte installateur.

## À confirmer auprès de HubSpot
Mécanisme exact de bascule `private` → `marketplace` (non documenté dans les pages lues) : on crée ici une app `marketplace` distincte plutôt que de basculer l'app de test.
