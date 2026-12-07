# Bêta 2.0 — limitations connues après la mise en production

État au 6 décembre 2026, après la fusion de la PR #589 (commit `80851f31`).
Ce document ne rouvre aucun chantier : il liste ce qui est volontairement limité ou reste à traiter.

## 1. Enterprise Permissions — rôles personnalisés

- Un rôle personnalisé enregistre un nom, une description, une couleur et une matrice de permissions (14 ressources × 6 actions : view, create, update, delete, export, admin). Ces données sont relues et affichées après rechargement ; la création et la modification sont validées côté serveur (400 sur ressource, action ou couleur invalides) et protégées par `requireAddon("enterprisePermissions")`.
- **Limitation : ces permissions ne sont pas appliquées aux accès réels.** Les accès d'un membre proviennent de `organization_members.role` ; `team_members.role_id` n'est lu que pour compter les membres d'un rôle. Attribuer un rôle personnalisé à un membre ne change donc pas ses droits. Le modal de création l'indique. L'application effective des permissions sur les routes est un chantier distinct, non commencé.
- La table `roles` a le RLS forcé ; le service utilise le pool brut comme avant (comportement inchangé).

## 2. Anomalies mineures identifiées (non bloquantes)

| # | Anomalie | Zone probable |
|---|---|---|
| 1 | Au chargement du dashboard, 7 requêtes renvoient 402 pour des add-ons inactifs (automation workflows, market-intelligence, local-maps, competitors, revenue-leak, cro) ; le front n'évite ce 402 que pour Market Intelligence. | `dashboard.js` (gardes de chargement) |
| 2 | Le modal « Créer un rôle » peut se vider si on l'ouvre dans la première seconde, quand un re-render du panneau le recrée. | `renderPermissions`, `#fp-role-modal` |
| 3 | Textes restés en français en EN/ES : bandeau « Vous avez N add-ons actifs ou inclus… » et badge « Bêta — Inclus » de Facturation ; sous-libellés KPI, descriptions de rôles système, cartes « Rôles par défaut » et bouton « Annuler » du panneau Permissions. | `dashboard.js` |
| 4 | Sur le dashboard Standard, « Non disponible avec votre forfait » passe sur deux lignes ou déborde légèrement sur certaines cartes. | CSS des cartes add-on |
| 5 | Atouts d'add-on chiffrés non mesurés conservés (ex. « +12 % visibilité locale », « +40 % trafic local estimé »). | catalogue `allAddons` |
| 6 | Prix du détail d'add-on et bouton « Activer — … » restent en français. | catalogue de prix |
| 7 | Promesses de forfait « SSO SAML » et « Custom domain » (Ultra), lignes « SSO Enterprise » et « Monitoring avancé / SLA » du comparatif : les add-ons correspondants sont `coming_soon`. À arbitrer côté produit. | `pricing.html` |
| 8 | Intermittence locale (non reproduite en CI) du test `behavioral-chain-db` quand plusieurs fichiers de test font du DDL en parallèle sur une base partagée. | test, pas le code applicatif |

## 3. Dépendances externes toujours bloquantes pour la vente

`globalMonitoring`, `agencyPacks`, `crmIntegration` et `aiGbpPosting` restent `coming_soon` par décision du propriétaire ; `slaMonitoring`, `customDomain`, `ssoEnterprise`, `aiContentStrategist` et `aiExecutiveReport` sont également servis comme non achetables. `aiWorkflows`, `abTestingAI`, `gbpSlots10` et `reviewIntelligence` ne sont plus publiés commercialement (statut `retired`, clés et droits conservés côté serveur). SEO Content Decay Radar n'apparaît dans le catalogue que si sa variable de prix Stripe existe dans l'environnement.

## 4. Hors périmètre signalé

- `routes/diagnostics.ts` et `services/competitor-analysis-service.ts` font des `fetch` sur des URL fournies par des utilisateurs, hors du client sortant sécurisé des webhooks ; à traiter avec le garde `url-fetcher.ts`.
- Les deux copies de `dashboard.js` (`src/frontend` et `artifacts/flowpoint-export`) ont divergé (notamment l'onboarding) ; la copie servie est celle de `flowpoint-export`.
