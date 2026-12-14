# Règles du projet

Boutique de mineurs (machines de minage) pour Les Chauffagistes : achat de lots en gros, revente à l'unité. Le fonctionnement métier est décrit dans `specs.md`, le schéma relationnel dans `schema.dbml`. En cas de contradiction, `specs.md` fait foi pour le métier, `schema.dbml` pour les données (et doit alors être corrigé).

## Contraintes techniques
- Base de données : PostgresSQL
- ORM : Prisma
- Composants à privilégier : Ag Grid, MUI Charts
- Compatible Docker Swarm (multi environnement, multi node)
- Testabilité via tests d'intégration et unitaires
- Tests de bout en bout : Playwright (`@playwright/test`, config dans `playwright.config.ts`, `npm run e2e`, scénarios dans `e2e/`)

### Précisions
- Framework : Next.js (App Router). Cette version a des changements cassants : lire le guide concerné dans `node_modules/next/dist/docs/` avant d'écrire du code (voir `AGENTS.md`).
- Docker Swarm : application sans état local (pas de fichier ou de session stockés sur le disque du conteneur), configuration par variables d'environnement ou secrets Swarm, endpoint de healthcheck, migrations Prisma appliquées au démarrage par `docker/entrypoint.sh` (`prisma migrate deploy`, verrou consultatif de Prisma contre les démarrages concurrents ; les migrations restent courtes), logs sur stdout.
- Montants : entiers en centimes (bigint), devise unique : l'euro (pas de colonne devise). Aucun `float` pour l'argent.
- Les transitions de statut d'un lot sont validées côté serveur, dans une seule fonction de domaine. L'UI n'est jamais la seule garde.
- Toute opération multi-tables (attribution d'une machine, passage de précommande à commande, changement de statut) est transactionnelle et résiste à la concurrence (le stock ne peut pas être survendu).
- Langue : interface et textes en français. Code, noms de variables, tables et commits en anglais.

## UI/UX :
- Pro épuré, style Apple Store, couleur d'accent orange
- Les grilles du backoffice utilisent Ag Grid, les graphiques MUI Charts
- Accessibilité de base : contrastes suffisants (attention au texte blanc sur orange), navigation clavier, états de chargement, d'erreur et vides traités
- Un écran backoffice doit permettre de réaliser l'action métier en peu de clics, avec le statut du lot et la prochaine action visibles

## Intégration avec les microservices existants
- L'authentification fonctionne avec auth-service-back et auth-service-front (disponibles dans le répertoire parent ../)
- Le registre privé verdaccio ne fonctionne pas pour le moment, donc la lib de code partagée chauff-cmn peut ne pas être installable dans l'immédiat. Remplacer par son emplacement sur le disque : /Users/hugo/Code/chauffagistes/chauff-cmn
- `User.auth_user_id` référence l'identifiant du service d'auth. La boutique ne stocke ni mot de passe ni session propre.
- Ne jamais modifier les services voisins depuis ce dépôt. Si un changement y est nécessaire, le signaler à Hugo.

## Backoffice
- Accès via une whitelist de user_id
- Pas de système de permission complexe. Accès complet ou rien
- La whitelist est lue depuis la configuration (variable d'environnement), pas depuis la base. Elle est vérifiée côté serveur sur chaque route et chaque action du backoffice.

## Paiement et données sensibles
- Paiement privilégié en Bitcoin (voir `specs.md`, statut Précommande). Le mode de rapprochement paiement/commande n'est pas défini : c'est une question ouverte, à ne pas deviner.
- Données personnelles (adresses de facturation et de livraison) : ne jamais les logger, ne les exposer qu'à l'utilisateur concerné et au backoffice.
- Aucun secret dans le dépôt. Fichier `.env.example` à jour.

## Organisation du travail

### Principe
Claude (session principale) joue le rôle de **Gestion de projet** : il découpe le travail en jalons, délègue aux agents spécialisés (définis dans `.claude/agents/`), arbitre et rend compte à Hugo. Les agents ne se parlent pas directement : tout passe par l'orchestrateur.

### Équipe
| Agent | Fichier | Écrit du code ? | Produit |
|---|---|---|---|
| Gestion de projet | (session principale) | Non | `docs/roadmap.md`, découpage des tâches |
| Designeur de base de données | `db-designer` | `schema.dbml`, `prisma/` | schéma, migrations, seed |
| Développeur backend | `backend-dev` | Oui (`src/app/api`, `src/server`) | routes, logique de domaine |
| Développeur frontend | `frontend-dev` | Oui (UI) | pages, composants |
| Dev qualité | `quality-dev` | Tests, et corrections de qualité | tests, rapports de dette |
| Agent logistique | `logistics-agent` | Non | revue des workflows (`docs/reviews/`) |
| Client test | `customer-tester` | Non | scénarios et bugs (`docs/reviews/`) |
| Logisticien test | `logistician-tester` | Non | scénarios et bugs (`docs/reviews/`) |

Les agents de revue et de test n'écrivent que dans `docs/reviews/` (et leurs scénarios Playwright d'exploration dans `e2e/customer/` ou `e2e/logistician/`, jamais dans les dossiers suivis). Ils signalent, ils ne corrigent pas. Ces rapports, leurs captures et les scénarios d'exploration des testeurs restent locaux (ignorés par git) : seules les décisions retenues vont dans `docs/roadmap.md` et les tests utiles dans `e2e/` et `tests/`.

### Boucle de travail d'un jalon
1. **Cadrage** (gestion de projet) : objectif, périmètre, critères d'acceptation, rédigés dans `docs/roadmap.md`.
2. **Revue métier** (agent logistique) : le workflow prévu est-il cohérent avec `specs.md` et praticable au quotidien ?
3. **Données** (designeur BDD) : le schéma permet-il le workflow ? Migration prête avant le backend.
4. **Implémentation** : backend d'abord (contrat d'API), puis frontend. Les deux peuvent avancer en parallèle une fois le contrat figé.
5. **Tests** (dev qualité) : tests unitaires et d'intégration sur le périmètre du jalon.
6. **Recette** (client test, logisticien test) : parcours de bout en bout, bugs consignés dans `docs/reviews/`.
7. **Revue qualité** (dev qualité) : doublons, sur-ingénierie, travaux inachevés.
8. **Clôture** : l'orchestrateur résume à Hugo ce qui est fait, ce qui reste, et les décisions à prendre.

Les étapes 2 et 3 peuvent se faire en parallèle, ainsi que 6 pour les deux testeurs. Ne pas lancer d'agent sur une tâche qu'on peut faire en deux lectures.

### Définition de « terminé »
- Les critères d'acceptation du jalon sont satisfaits et démontrés (test ou parcours rejoué).
- `npm run lint`, la vérification de types et les tests passent.
- Aucun `TODO`, code mort, mock ou route factice laissé sans entrée dans `docs/roadmap.md`.
- Une seule implémentation par responsabilité (pas de doublon entre `src/` et un autre emplacement).
- `schema.dbml` et `prisma/schema.prisma` décrivent le même modèle.
- **Documentation de reprise à jour** : à la fin de chaque grande étape (jalon ou sous-jalon), l'orchestrateur met à jour `docs/roadmap.md` (section « Reprise » : état, branche, commandes de vérification et résultats ; jalon concerné : cases cochées, décisions, questions ouvertes ; écarts connus) pour qu'une nouvelle session reprenne sans contexte. Un contrat d'API modifié l'est aussi dans `docs/api.md`.

### Règles de collaboration
- Un agent ne modifie pas le périmètre d'un autre : il le signale à l'orchestrateur.
- Une question métier non tranchée par `specs.md` est remontée à Hugo, pas inventée. Elle est notée dans « Questions ouvertes » de `docs/roadmap.md`.
- Les rapports sont courts : constat, gravité (bloquant / important / mineur), proposition.
- On avance par petits incréments livrables. Pas d'abstraction pour un besoin hypothétique.

### Économie de tokens et gestion de session (orchestrateur et agents)
Constat (session du 2026-11-10 au 2026-11-15) : environ 20 agents, de 130 k à 410 k tokens chacun (plus de 4 millions au total), alors que le contexte de la session principale n'atteignait que 22 %. Le coût vient du volume délégué et des relectures répétées, pas du contexte seul. À appliquer :
- **Consignes aux agents ciblées** : donner la liste des fichiers et des sections utiles (par exemple « `docs/api.md` section Machines », « migration machines »), jamais « lis tout ». Chercher avec `grep` et lire par plages de lignes ; ne pas relire en entier `docs/api.md` (plus de 1 400 lignes), les migrations ou `schema.dbml` quand une section suffit.
- **Rapports courts** : l'agent écrit son détail dans la roadmap, `docs/api.md` ou `docs/reviews/` (local) et rend à l'orchestrateur **200 mots au plus** : résultats exacts des vérifications, fichiers clés, décisions à valider, risques. L'orchestrateur ne recopie pas un long rapport à Hugo : il résume.
- **Vérifications proportionnées** : pendant un lot, les agents lancent les tests ciblés ; la suite complète (lint, typecheck, unitaires, intégration, e2e `--workers=1`, `next build`) tourne **une fois, en fin de lot**. Un agent ne rend pas la main sans l'avoir lancée quand le lot est le dernier de son jalon.
- **Pas d'agent pour ce qu'on règle en deux lectures**, pas d'analyses parallèles quand la décision est prise, pas de relance d'un agent pour recommencer ce qu'un message de suivi (SendMessage) réglerait.
- **Tâches mécaniques** (mise à jour de documentation, tests répétitifs) : proposer à Hugo un modèle moins cher via le paramètre `model` de l'agent ; ne jamais le choisir sans son accord.
- **Un agent à la fois** sur la base de test, le port e2e et `next dev` (déjà acté plus haut).
- **L'orchestrateur prévient Hugo quand il est temps de compacter ou de changer de session**, sans attendre qu'il le demande. Déclencheurs : fin d'un jalon ou d'un lot important ; contexte au-delà d'environ 40 % de la fenêtre (le vérifier avec `/context`) ; environ cinq rapports d'agent accumulés dans la conversation ; avant de lancer un lot lourd quand la session est déjà chargée. Avant de le dire : mettre à jour `docs/roadmap.md` (section « Reprise ») et `docs/api.md` (règle « Documentation de reprise à jour »), puis donner à Hugo en quelques lignes l'état, la prochaine action et la phrase à coller dans la nouvelle session (par exemple « Reprends le jalon R : lis `docs/roadmap.md` section Reprise »).

## Conventions de code

### Organisation des dossiers
- `src/server/` : domaine et accès aux données (jamais importé par un composant client). Les types partagés `Tx`, `Db` et `Actor` viennent de `src/server/types.ts` : ne pas les redéfinir dans un module. Les refus nommés de la base (contrainte → code d'API) sont dans `src/server/db-errors.ts` ; le mécanisme d'erreurs (`ApiError`, `withErrorHandling`) dans `src/server/errors.ts`.
- `src/lib/` : code pur partagé par le serveur et le navigateur (formats `money.ts`, `dates.ts`, `decimal.ts`, `plural.ts`, client HTTP `api-client.ts`). Un format ou un client d'API ne se met pas dans `components/`.
- `src/components/shop/` et `src/components/backoffice/` : composants d'un espace. Ce qui sert aux deux espaces va dans `src/lib/`.
- Une route d'API est toujours `export const VERBE = withErrorHandling(async …)` : garde (`requireUser` / `requireBackoffice`), lecture validée (`readJson`, `pathId`), appel d'une fonction de domaine, `json(...)`. Seule exception : `api/health`, qui renvoie son propre 503.
- Taille : un module de domaine ou un composant qui dépasse environ 800 lignes se découpe par responsabilité avant d'y ajouter du code (entrées zod, lecture, écriture, règles pures).

### Base de données
- **Une migration déjà créée est immuable** : tout changement de schéma passe par une nouvelle migration (`npm run db:migrate`), jamais par la modification d'un fichier existant. Valable à partir du 2026-12-14 ; les migrations antérieures ont été consolidées par domaine le 2026-11-10 et restent telles quelles.
- Une règle écrite en SQL et en TypeScript est liée par un test d'égalité exhaustif (voir les tests `*-vs-sql`).

### Tests
- Nommer un fichier de test par son **sujet** (`orders-refund-address-and-renounce.test.ts`), jamais par un code de lot ou de jalon (`v5e`, `l1`). Un numéro de version n'a pas sa place dans un titre de `describe` ou de `it`.
- `e2e/` ne contient que des scénarios avec assertions. Aucun `console.log`, aucune capture ni attente fixe : les explorations vont dans `e2e/customer/` ou `e2e/logistician/` (ignorés par git).
- Les artefacts de résultat (`e2e/.results-*`, `coverage/`) ne sont pas suivis par git.

### Style
- Le style statique passe par des classes dans `boutique.css` ou `backoffice.css` ; `style={{ … }}` est réservé aux valeurs calculées (largeur d'une barre, couleur venue des données). Un même style inline répété trois fois devient une classe.
- Ne pas exporter un symbole qui n'est importé nulle part ailleurs.
- Pas de `console.log` hors `prisma/seed.ts` et des journaux d'erreur structurés du serveur.

## Jalons proposés
Ordre indicatif, à ajuster avec Hugo.

0. **Fondations** : Prisma + Postgres (Docker Compose local), intégration auth, whitelist backoffice, structure du projet, outillage de tests, healthcheck.
1. **Catalogue** : modèles de mineur, menus d'options et valeurs, pièces associées. CRUD backoffice.
2. **Lots et cycle de vie** : création de lot (brouillon), dérogations et limites d'options, machine à états des statuts, journal des transitions.
3. **Sondage** : publication, fiche produit publique, manifestation d'intérêt (wishlist) sans paiement.
4. **Précommande et paiement** : priorité aux utilisateurs ayant manifesté leur intérêt, contrôle du stock, coordonnées de facturation et de livraison, paiement Bitcoin.
5. **Réception et contrôle** : génération des machines du lot, saisie des numéros de série, état fonctionnel, état des hashboards, attribution aux utilisateurs.
6. **Options, tuning et packaging** : commande du matériel d'options (workflow parallèle), montage, préparation des colis.
7. **Expédition et suivi** : remise au transporteur, lien de suivi, notifications d'avancement aux utilisateurs.
8. **Durcissement** : observabilité, déploiement Swarm, sauvegardes, revue de sécurité.

Les écarts anciens entre `specs.md` et `schema.dbml` et les premières questions ouvertes ont tous été tranchés : voir `docs/roadmap.md` (décisions de Hugo et « Questions ouvertes »).
