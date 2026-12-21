# Certifications réelles bêta 2.0 — procédures (interface uniquement, aucun terminal)

Règle : un achat Stripe réussi ne prouve pas qu'un add-on fonctionne. Chaque ligne ci-dessous est « livrée » seulement quand
l'effet attendu est constaté **chez le fournisseur réel**. À exécuter après fusion et déploiement des PR #631 et #632, sur une
organisation Pro de test (jamais un client). Les vérifications côté journaux Render/Resend sont faites par Claude.

| # | Fournisseur | Add-ons | Pré-requis (une personne) | Procédure | Preuve attendue |
|---|---|---|---|---|---|
| 1 | Better Stack | globalMonitoring, slaMonitoring | `BETTERSTACK_API_TOKEN` déjà posé | Activer SLA Monitoring → Monitors > « Monitors Better Stack » → créer un monitor sur un site de test → attendre 5 min → SLA > « Charger le rapport » → fixer une cible, exporter le CSV → activer Global, créer un monitor 2 régions → désactiver les add-ons | Le monitor existe dans Better Stack ; disponibilité identique ; 2 régions listées ; monitors en pause après désactivation |
| 2 | IA (Anthropic/OpenAI/Gemini) | aiExecutiveReport, aiContentStrategist | clés IA déjà posées | Rapports > « Synthèse exécutive IA » > Générer (≥ 1 audit ou monitor) ; Stratège de contenu > Générer (≥ 3 mots-clés suivis) | Contenu cohérent avec les données ; crédits IA décrémentés ; 422 sans donnée ; 503 sans clé |
| 3 | Resend | aiExecutiveReport, agencyPacks | domaine d'envoi vérifié ; variable de lien public (`PUBLIC_BASE_URL`) | Envoyer la synthèse par e-mail ; Packs d'agence > planifier puis « Envoyer maintenant » | `POST /emails` 200 dans les journaux Resend (vérifié par Claude) ; mail reçu avec lien de portail valide |
| 4 | HubSpot | crmIntegration | Application OAuth HubSpot (redirection `<base>/api/crm/oauth/hubspot/callback`, webhook `<base>/api/crm/webhook/hubspot`, portées `oauth` + `crm.objects.contacts.read`) ; variables `HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET`, `CRM_TOKEN_ENCRYPTION_KEY` (64 hex), `FRONTEND_URL` | Intégrations > CRM > Connecter HubSpot → synchroniser → créer un contact dans HubSpot → vérifier l'arrivée (webhook) → désactiver l'add-on | Nombre de contacts identique ; contact reçu ; jetons effacés et révoqués à la désactivation |
| 5 | SAML (Okta developer gratuit ou Entra) | ssoEnterprise | `PUBLIC_BASE_URL` ; un IdP de test | SSO > SAML : métadonnées SP → créer l'application chez l'IdP → coller l'IdP dans FlowPoint → publier le TXT DNS de preuve de domaine → « Connexion SSO entreprise » sur `login.html` | Connexion réussie, utilisateur créé dans la bonne organisation ; assertion d'une autre org refusée ; passage de `beta` à `available` seulement après ce test |
| 6 | Zapier / Make | zapierIntegration | aucun | Créer un Zap (Catch Hook) ou un scénario Make (Custom webhook) → URL dans FlowPoint > Intégrations → lancer un audit | Événement `audit.completed` reçu côté Zapier/Make ; `monitor.down`/`up` reçus ; URL privée refusée |

## Custom Domain (customDomain, 9 €, inclus Ultra) — solution sans frais
- Render **ne convient pas** : le plan Hobby inclut 2 domaines personnalisés (déjà utilisés par `flowpoint.pro` et `www`), puis 0,25 $ par domaine et par mois ; les clés API à portée limitée exigent « Scale plan or higher » et ne se limitent pas à un service ([custom domains](https://render.com/docs/custom-domains), [scoped API keys](https://render.com/docs/scoped-api-keys)).
- **Solution retenue : Cloudflare for SaaS** (la zone `flowpoint.pro` est déjà sur Cloudflare) : 100 noms d'hôte personnalisés inclus sur le plan Free, puis 0,10 $ par nom ([plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/)). Le client crée un CNAME vers un nom de repli ; Cloudflare délivre le certificat ; le trafic part vers l'origine Render existante. Aucun accès Render nécessaire.
- Permission minimale : un jeton API Cloudflare limité à la zone `flowpoint.pro` (droit de gestion des noms d'hôte personnalisés/SSL, à confirmer dans le tableau de bord Cloudflare). Plafond de 100 domaines côté code pour ne jamais dépasser le gratuit.
- Réalisation : environ 1 jour **après** création du jeton et activation de Cloudflare for SaaS (geste du propriétaire). Tant que ce n'est pas fait, `customDomain` reste « bientôt disponible ».

## Google Business Profile (aiGbpPosting) — déblocage du quota
Un quota de 0 requête/minute signifie que le projet Google Cloud n'est pas approuvé ; à 300 QPM il l'est. Procédure ([prérequis Google](https://developers.google.com/my-business/content/prereqs), [limites](https://developers.google.com/my-business/content/limits)) :
1. Utiliser le projet Google Cloud de l'application FlowPoint (celui dont l'ID client OAuth est en production) et noter son **numéro de projet**.
2. Remplir le formulaire de contact de l'API Business Profile, option « Application for Basic API Access » (société, e-mail de contact, numéro de projet, description du cas d'usage : publication de posts pour le compte de clients connectés).
3. Après approbation, activer les API Business Profile sur le projet et vérifier le quota (300 QPM).
Délai et critères non publiés : des retours de développeurs font état d'attentes sans réponse. Tant que le quota est à 0, `aiGbpPosting` reste « bientôt disponible » (échec propre, aucune publication simulée).
