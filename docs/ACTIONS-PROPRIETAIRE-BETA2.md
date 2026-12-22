# Actions personnelles pour clore la bêta 2.0 — une seule session, dans l'ordre

Tout se fait dans des interfaces web. Aucun terminal. Les secrets ne passent jamais par le chat : collez-les directement dans Render.

## 1. GitHub (≈ 5 min)
Avec le second compte (`maelheusschen07-ship-it`) : approuver les PR #631 (intégration des add-ons) et #632 (rétention 30 j, quotas, Zapier). Claude les fusionne ensuite.

## 2. HubSpot (≈ 15 min) — add-on `crmIntegration`
1. Se connecter au compte **développeur** HubSpot qui contient l'application « Flowpoint » (projet `integrations/hubspot/marketplace`), rubrique Développement > Apps (https://developers.hubspot.com/ puis « Open developer account »).
2. Application « Flowpoint » > onglet **Auth** : vérifier ces valeurs exactes.
   - Redirect URL : `https://app.flowpoint.pro/api/crm/oauth/hubspot/callback`
   - Scopes requis : `oauth` et `crm.objects.contacts.read` (rien d'autre)
3. Copier **Client ID** et **Client secret**.
4. Onglet **Distribution** : « Begin publishing » et accepter l'Acceptable Use Policy (sinon aucune installation hors comptes de test).
5. Render > service `flowpoint-main-fra` > Environment : coller `HUBSPOT_CLIENT_ID` et `HUBSPOT_CLIENT_SECRET`. Vérifier que `CRM_OAUTH_REDIRECT_BASE` vaut `https://app.flowpoint.pro` (la variable existe déjà).
6. `CRM_TOKEN_ENCRYPTION_KEY` : déjà posée par Claude (22/12) sur `flowpoint-main-fra`, jamais affichée.
7. **Garde de vente** : `crmIntegration` reste « bientôt disponible » tant que ces trois variables ne sont pas toutes présentes et valides (code `isHubspotConfigured`). Dès qu'elles sont posées, un déploiement de `flowpoint-main-fra` le rend achetable : aucun changement de code.
Remarque : l'URL du webhook HubSpot (temps réel) est encore celle du service de test dans le projet HubSpot ; elle ne se change qu'avec l'outil en ligne de commande HubSpot. Elle n'est pas nécessaire pour la bêta : la synchronisation manuelle suffit.

## 3. Stripe LIVE — 5 prix mensuels récurrents en euros (≈ 10 min)
Mode LIVE > Catalogue de produits > Ajouter un produit (mêmes réglages de taxe que vos add-ons existants). Pour chaque produit, copier l'identifiant du prix (`price_…`) dans la variable Render de `flowpoint-main-fra` :

| Produit | Prix | Variable Render |
|---|---:|---|
| SEO Content Decay Radar | 12 € | `STRIPE_PRICE_ID_SEO_CONTENT_DECAY_RADAR` |
| Agency Portfolio Priorities | 19 € | `STRIPE_PRICE_ID_AGENCY_PORTFOLIO_PRIORITIES` |
| GBP Performance & Leads | 15 € | `STRIPE_PRICE_ID_GBP_PERFORMANCE_LEADS` |
| Local Landing Opportunities | 15 € | `STRIPE_PRICE_ID_LOCAL_LANDING_OPPORTUNITIES` |
| Local Presence Optimizer | 9 € | `STRIPE_PRICE_ID_LOCAL_PRESENCE_OPTIMIZER` |

## 4. Cloudflare (≈ 15 min)
**a) Audit gratuit (obligatoire)** : Workers & Pages > `flowpoint-public-audit-gateway-staging` > Settings > Variables and Secrets : `PUBLIC_SITE_ORIGIN` = `https://flowpoint.pro` > déployer.

**b) Custom Domain via Cloudflare for SaaS** (sans abonnement ; 100 noms d'hôte inclus sur le plan Free, 0,10 $ au-delà) :
1. Zone `flowpoint.pro` > SSL/TLS > Custom Hostnames > **Enable**. Cloudflare demande des informations de paiement pour les zones non Enterprise. N'acceptez **aucune** offre payante ; si elle est imposée, arrêtez et prévenez-moi.
2. DNS : ajouter un enregistrement **proxifié** (nuage orange) `domains` CNAME vers `flowpoint-main-fra.onrender.com` (service de production actuel ; l'ancien `flowpoint-saas-1` est le service Oregon suspendu et ne doit plus être utilisé). Relevé DNS du 22/12 : `app.flowpoint.pro` et `api.flowpoint.pro` sont déjà des CNAME vers `flowpoint-main-fra.onrender.com`, derrière Cloudflare. Puis Custom Hostnames > Fallback Origin > `domains.flowpoint.pro`, attendre « Active ».
3. Jeton API : My Profile > API Tokens > Create Token > Custom token. Permission : **Zone — SSL and Certificates — Edit** ; Zone Resources : Include > Specific zone > `flowpoint.pro` ; aucune autre permission. (Le nom exact du droit pour les noms d'hôte personnalisés n'est pas confirmé par la documentation : si l'appel échoue, Claude vous indiquera le droit manquant.) Coller le jeton dans Render sous `CLOUDFLARE_CUSTOM_HOSTNAMES_TOKEN` et l'ID de zone (page Overview de la zone) sous `CLOUDFLARE_ZONE_ID`.
4. Compatibilité avec Render — NON PROUVÉE, test bloquant : sur le plan Free, Cloudflare se connecte à l'origine avec le nom du client comme SNI et comme en-tête Host (la réécriture du SNI est réservée à l'offre Enterprise). Il faut donc que Render accepte une connexion TLS pour un nom inconnu (certificat non strict) et route la requête une fois l'en-tête Host réécrit vers `app.flowpoint.pro` par une règle d'origine (gratuite). Ni la documentation Cloudflare ni celle de Render ne tranchent. Le premier jour du chantier prouve cela avec UN domaine réel. Si Render refuse, la seule alternative est un domaine personnalisé Render par client (0,25 $ par domaine au-delà de 2 inclus) : non retenue sans votre accord, et `customDomain` reste « bientôt disponible ».

## 5. Google Business Profile (≈ 10 min, délai de réponse Google inconnu)
1. Google Cloud Console > projet de l'application FlowPoint (celui de l'ID client OAuth de production) > Accueil > **Numéro du projet**. Il correspond aussi au début de `GOOGLE_CLIENT_ID` (les chiffres avant le premier tiret).
2. Formulaire de contact de l'API Business Profile (https://developers.google.com/my-business/content/prereqs, lien « GBP API contact form ») : option **Application for Basic API Access**. Texte à coller (anglais) :

> Company: FlowPoint (flowpoint.pro). Contact: support@flowpoint.pro. Google Cloud project number: <numéro>. Use case: FlowPoint is a SaaS SEO platform. Our customers connect their own Google Business Profile with OAuth (scope business.manage). We read locations and performance metrics, and publish customer-approved local posts (draft, human approval, then scheduled publication) for locations the customer manages. We never access locations the signed-in user does not manage. Website: https://flowpoint.pro, application: https://app.flowpoint.pro. APIs: Account Management, Business Information, Business Profile Performance, My Business (posts).

3. Quand Google approuve : quota à 300 requêtes/minute ; Claude passe alors `aiGbpPosting` en vente après un essai réel.

## 6. Render — autorisations de déploiement
Autoriser Claude à déployer : (1) `flowpoint-marketing-staging` une fois (corrige le formulaire de contact et active l'audit) ; (2) `flowpoint-main-fra` une fois après la fusion de #631/#632 et la pose des variables ci-dessus.

## 7. Essais réels après déploiement
Voir `docs/CERTIFICATIONS-REELLES-BETA2.md` (Better Stack, IA, Resend, HubSpot, SAML, Zapier). Claude vérifie les journaux Render/Resend.
