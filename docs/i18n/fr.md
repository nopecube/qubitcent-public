# Qubitcent v0.1 en français

> Translation pending payment terminology review. [English reference](../../README.md).

[Autres langues](README.md) · [Documentation principale en anglais](../../README.md)

Qubitcent est une implémentation de référence en TypeScript d’un protocole de paiement à deux signatures post-quantiques. Chaque paiement exige à la fois ML-DSA-65 et SLH-DSA-SHA2-192s. La protection des logiciels, des clés et des communications doit aussi être évaluée.

[Partagez vos idées sur Qubitcent dans le fil Bitcointalk en anglais](https://bitcointalk.org/index.php?topic=5602770.0). La discussion est publique. N’y publiez aucune donnée privée ni aucun signalement de sécurité.

## État du projet

- **Disponible maintenant** — un réseau de recherche local de quatre validateurs avec des soldes fictifs.
- **En préparation** — le réseau de test public. Le fichier de genèse, les points d’accès indépendants et les règles de réinitialisation doivent être publiés avant l’ouverture.
- **En attente** — le réseau principal. Le lancement exige des opérateurs indépendants, une répartition initiale signée, des exercices de restauration et une évaluation externe.

Il n’y a pas de vente publique. Les tQC n’ont aucune valeur monétaire. N’envoyez jamais d’argent réel et ne communiquez ni vos clés privées ni vos données de récupération. N’utilisez aucune clé de production.

## Démarrage local

Utilisez une copie neuve du dépôt, Node.js 24 et OpenSSL 3.5. À la racine du dépôt, exécutez les commandes suivantes.

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

Dans un second terminal, lancez `npm run web:dev` depuis le même répertoire. Ouvrez l’adresse locale indiquée. Arrêtez les processus avec `Ctrl+C`. Les fichiers de `devnet/wallets/` contiennent des clés de test en clair. Ne les publiez pas et ne les réutilisez jamais.

## Interpréter les résultats

Pour confirmer définitivement un bloc, il faut des signatures représentant plus des deux tiers des droits de vote. Avec 64 validateurs de poids égal, il faut 43 voix. Plusieurs clés peuvent dépendre d’un seul opérateur. Une mesure sur un Mac ne démontre donc pas l’indépendance du réseau.

Lors de deux essais locaux sur un Mac avec 64 processus de validation, chaque essai a confirmé 32 transactions et établi la concordance de 640 enregistrements de blocs sur dix hauteurs. Ces mesures ne prédisent pas les performances d’un réseau public.

## Pour aller plus loin en anglais

[Protocole](../../PROTOCOL.md) · [Observateur en lecture seule](../observer.md) · [Sécurité du réseau](../network-security.md) · [Critères de lancement](../genesis-mainnet.md) · [Signaler un problème en privé](../../SECURITY.md)
