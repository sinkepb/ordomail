# OrdoMail — conventions de développement

## Approche modulaire (02/10/2026)

Pour tout nouveau développement ou toute extension significative d'une
fonctionnalité existante : découper par défaut, ne pas laisser grossir un
fichier container jusqu'à devenir un god component.

Contexte : l'audit de dette technique du 02/10/2026 a trouvé
`RappelsSection.jsx` à 1323 lignes, ~30 `useState`, 0 test — un frein direct
à la vitesse d'itération sur le module (rappels de renouvellement) qui porte
l'essentiel de l'engagement client. Le découpage effectué ce jour-là (voir
`src/components/rappels/`) sert de patron à reproduire.

Règles concrètes :
- **Séparer logique pure et UI** dès qu'une fonction ne dépend pas de l'état
  React (formatage, validation, calcul de date, détection de pattern) →
  fichier `.js` à part, testable indépendamment sans monter de composant.
- **Un composant modal/formulaire = un fichier.** Dès qu'un fichier contient
  plus d'un composant exporté top-level (hors le composant container
  lui-même), extraire les autres dans des fichiers séparés, idéalement dans
  un sous-dossier nommé d'après le domaine (ex. `components/rappels/`,
  `components/offres/`).
- **Constantes et libellés partagés** (statuts, labels, mappings d'icônes)
  dans leur propre fichier, importés plutôt que redéfinis localement.
- **Taille indicative d'alerte : ~400-500 lignes** pour un fichier de
  composant React. Au-delà, chercher une frontière naturelle à extraire
  avant d'ajouter la fonctionnalité suivante, pas après.
- **Tester ce qui est extrait.** Une fonction pure sortie d'un composant
  pour la modularité doit gagner un test au passage si elle n'en a pas —
  c'est tout l'intérêt de l'extraction, pas juste cosmétique.
- Ce découpage est un déplacement de code, pas une réécriture : à chaque
  extraction, vérifier lint + build + tests avant de considérer le
  changement terminé, exactement comme pour n'importe quelle autre
  modification.

Cette convention s'applique aux prochains chantiers de développement, pas
seulement au module rappels où elle a été appliquée en premier.

## Colonnes publiques lisibles par `anon` (19/12/2026)

La table `pharmacies` (et toute autre table lue directement par le rôle
`anon`, hors RPC/edge function) a DEUX couches de sécurité indépendantes :
une policy RLS (filtre les LIGNES) et un `GRANT SELECT (colonnes...) ON
... TO anon` (liste blanche des COLONNES, posée dans
`supabase/migrations/20260723_phase1_security.sql`). Les deux doivent être
vérifiées, car une relecture de policy RLS ne dit rien sur la liste de
colonnes autorisées.

**Incident de référence** : le 13/10/2026, la colonne `feature_overrides` a
été ajoutée au `SELECT` de `fetchPharmaciePublic()`
(`src/lib/supabase/pharmacies.js`, lu par toute page patient ouverte via
`?patient=&t=` ou `?qr=`) sans étendre le `GRANT` correspondant. Résultat :
tout scan de QR code de dépôt d'ordonnance, pour TOUTES les pharmacies,
échouait silencieusement (retour à l'accueil, aucune erreur visible)
pendant plus de deux mois — repéré seulement le 19/12/2026 via un
signalement terrain.

**Règle** : toute colonne ajoutée à une table lisible par `anon`, et
utilisée dans un `SELECT` appelable par un client non authentifié, doit
immédiatement :
1. Ajouter un `GRANT SELECT (colonne) ON <table> TO anon;` dans une nouvelle
   migration (jamais modifier une migration déjà appliquée en prod).
2. Étendre le test
   `src/lib/supabase/__tests__/rls.live.test.js` ("colonnes publiques
   (fetchPharmaciePublic) toujours accordées à anon") pour inclure cette
   colonne dans le `.select(...)` testé — ce test réplique volontairement
   le SELECT exact du code public, pas une liste indépendante qui pourrait
   diverger du code réel.

Ce test est un test "live" (`npm run test:rls`) : il ne tourne qu'avec les
secrets `RLS_TEST_SERVICE_ROLE_KEY`/`RLS_TEST_JWT_SECRET` configurés
(CI ou exécution manuelle), pas par défaut en local.
