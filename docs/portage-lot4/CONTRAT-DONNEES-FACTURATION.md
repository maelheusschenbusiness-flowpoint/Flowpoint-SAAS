# Contrat des données de facturation dans le nouveau parcours (lot 4 → lot 2)

## Constat (vérifié dans le code)
- `signin.html` (4 champs) ne collecte plus société, pays, adresse, ville, code postal, téléphone ni TVA.
- `checkout-payment.html` (Flowpoint **et** Test-Replit) envoie `billingAddress: null` et monte un Payment Element
  sans Address Element ni collecte de numéro de TVA : le Payment Element ne demande que la carte (pays + code
  postal) ou l'IBAN SEPA (nom + e-mail préremplis).
- Le serveur (`public-billing.ts` payment-intent) accepte déjà `req.body.billingAddress` et le fusionne dans le Customer
  Stripe ; à défaut il utilise l'adresse de `pending_signups` (ancien contrat), sinon le Customer est créé sans adresse.
- **Aujourd'hui rien ne collecte société / adresse / TVA dans le nouveau parcours** : les factures Stripe des nouveaux
  comptes n'auront ni adresse ni numéro de TVA du client.

## Contrat proposé
| Donnée | Statut | Où la collecter |
|---|---|---|
| Prénom, nom, e-mail, langue | requis (inscription) | `signin.html` |
| Pays de facturation, code postal | requis par Stripe/taxe (carte) | Payment Element (déjà) |
| Nom légal / société | requis pour une facture B2B française | Address Element `mode: 'billing'` (champ organisation) |
| Adresse complète | requise sur une facture FR (mention du client) | Address Element `mode: 'billing'` → `billingAddress` |
| N° de TVA intracommunautaire | requis pour l'autoliquidation UE B2B ; optionnel sinon | collecte de Tax ID Stripe (Checkout `tax_id_collection`) ou portail de facturation Stripe |
| Téléphone | optionnel | profil |

## Point de collecte recommandé (lot 2, `checkout-payment.html`)
Ajouter l'Address Element Stripe (billing, nom + organisation) au-dessus du Payment Element et transmettre son résultat dans
`billingAddress` (le serveur le gère déjà) ; proposer le numéro de TVA via la collecte de Tax ID Stripe. Après l'activation, le
profil du tableau de bord (`/api/me`, `/api/location`) et le portail de facturation Stripe permettent de compléter ou corriger.
La collecte reste **optionnelle côté serveur** (jamais bloquante pour l'essai) tant que la décision produit sur l'obligation n'est pas prise.
