# Roadmap et décisions

**Nouvelle session : commencer par la section « Reprise (à lire en premier dans une nouvelle session) », plus bas dans ce fichier.** Les jalons sont dans `rules.md`. Ce fichier suit l'avancement, les décisions métier de Hugo (source de vérité avec `specs.md`) et les questions ouvertes.

## Reprise (à lire en premier dans une nouvelle session)

### État au 2026-12-14
- **Livré** : jalons 0 à 5 (dont 5 bis, ter et quater), jalon R complet (refonte machines et stock, vente manuelle, expédition par commande `Shipment`, montage conforme, import CSV du contrôle), jalon L1. Le détail jalon par jalon est dans `docs/roadmap-historique.md`.
- **En attente** : jalon L2 (conformité légale, attend le juriste), déploiement du staging (voir « Déploiement staging » plus bas) et les questions de « Questions ouvertes ».
- **Qualité** : audit du 2026-12-14 (types partagés, catalogue d'erreurs séparé, tests renommés par sujet, code mort retiré) ; branche `refactor/qualite`. Suite complète : lint et typecheck propres, `test:unit` 470, `test:integration` 1141.
- **Tests instables connus** : `machine-status-vs-sql` (échoue une fois dans la suite complète, passe seul) ; `e2e/montage-ui.spec.ts` et « actions groupées » de `machines-reception-and-scrap.spec.ts` (délai dépassé au premier chargement à froid de `next dev`, passent en relançant seuls).

### Avant de travailler
- Docker Desktop doit tourner (`open -a Docker`), puis `npm run db:up` (base de dev `localhost:5440`, base de tests `localhost:5441`, noms finissant par `_test`). Sans `.env`, copier `.env.example`. Base de dev à zéro : `npm run db:reset`.
- Un seul agent à la fois sur la base de test, le port des e2e et `next dev`. Un seul `next dev` à la fois ; au moindre doute, supprimer `.next`. Playwright se lance avec `--workers=1` ; le premier chargement à froid peut dépasser le délai : relancer avant de conclure à un bug.
- Si Node manque (session cloud) : `export PATH=$HOME/.local/node/bin:$PATH` puis `npm ci`.
- Règles de travail, économie de tokens et changement de session : `rules.md` et `CLAUDE.md`. L'orchestrateur prévient Hugo quand il est temps de compacter.
- Ordre d'un jalon : `db-designer` (SQL, Prisma, dbml, seed, tests, `docs/api.md`) → `backend-dev` → `frontend-dev` → vérification complète (lint, typecheck, unitaires, intégration, e2e `--workers=1`, `next build`) → mise à jour de cette section.

### Principes

- les migrations déjà appliquées sont immuables (staging en recette) : tout changement de schéma passe par une **nouvelle migration**, jamais par la modification d'un fichier existant ni par une réinitialisation de la base de staging ; une règle écrite en TypeScript et en SQL est liée par un test d'égalité exhaustif ; les noms de contraintes et de fonctions SQL sont conservés pour que les tests se portent ; zéro friction pour le dev, l'admin et l'utilisateur ; une seule personne fait tourner la boutique ; l'UI n'empêche jamais, l'API décide.

### Dette connue, pièges et idées
- **Pièges connus** : une colonne Ag Grid dont le `valueGetter` ne change pas quand la donnée affichée change n'est pas redessinée (donner une valeur qui évolue) ; un panneau qui affiche un message de succès après `router.refresh()` ne doit pas se démonter quand la donnée change ; `getByLabel` de Playwright cherche par sous-chaîne (utiliser `exact: true`) ; Ag Grid et le dialogue de confirmation : voir les tests de placement de `ConfirmDialog`.
- **Écarts d'API connus** (signalés par R3b et R5c, à traiter quand utile) : `Transition.toLabel` donne « Brouillon » pour la pause d'un lot de stock (l'UI recalcule avec `batchStatusLabel(kind, to)`) ; `MachineSummary` sans type précis ; `EDITABLE_FIELDS.stock.draft` ne contient pas `modelId` alors que la création l'exige ; la fiche machine n'a pas de nom ni de date de réassort pour l'origine (`restockId` seul) ; « Remboursements à envoyer » sans e-mail du client (un client sans compte s'affiche « Client sans compte ») ; les lignes de `AdminOrder` sans `machineId` ni numéro de série (la page facture charge toutes les machines du lot) ; pas de route dédiée pour lister les lots vendables (l'écran de vente lit les lots publics) ; liste de machines plafonnée à 500 dans l'écran de vente ; la page « Mes commandes » d'un client avec compte qui a une vente manuelle n'a pas été revue (panneaux de paiement orientés Bitcoin) ; formulaires « Rabais » et « Annuler des machines » toujours ouverts sur une facture payée ; deux créations simultanées de client avec le même e-mail peuvent créer un doublon (pas de contrainte d'unicité).
**Restes connus à traiter plus tard** : `lockedReason` (UI) répète les messages serveur ; pas de scénario `db-down` pour la boutique ; pagination/filtre de l'accueil et plafond de la liste publique ; prix de `Mes intérêts` (instantané + avertissement, fait) ; `shop_stock` accepte l'initiateur `system` mais rien ne le crée ; `refundAttentionOrder` choisit `admin_other` même pour un lot abandonné (même payeur de frais) ; les `created_at` d'`Address`/`User`/`Machine`/`Batch`/`Model` restent posés par le client (sans effet sur les délais) ; l'identifiant admin du journal d'adresses n'est pas vérifié contre la whitelist ; pas de vérification de somme de contrôle des adresses Bitcoin en base ; `forbidden()` repose sur `experimental.authInterrupts` (repli possible par un 403 posé dans le proxy) ; reliquat du formulaire de lot si un autre admin modifie le lot pendant la saisie (flux `409 batch_modified`).
**Idées en réserve** : message `menu_without_choice` à adapter pour un Avec/Sans ; `blockers` avec l'id du menu ; avertissement en direct quand on décoche « Avec » ; lien vers la correction d'inventaire sur une livraison rejouée ; `note` différente ignorée lors d'un rejeu identique de livraison ; référence ou lien d'achat sur un produit d'option (question à Hugo, sans réponse) ; section « Écarts connus » de `rules.md` obsolète à retirer.

### Repères
**Simuler un paiement en dev** : voir la commande `curl` de `docs/api.md` (`POST /api/internal/payments` avec `Authorization: Bearer $PAYMENT_WEBHOOK_SECRET` et `{ address, txid, vout, amountSats }`).
**Variables d'environnement à connaître** (`.env.example`) : `PUBLIC_URL` (obligatoire en production), `BACKOFFICE_USER_IDS` (whitelist ; vide = personne), `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET` (sans valeur, la route interne répond 404), `PAYMENT_BTC_PRICE_EUR_CENTS` (défaut 90 000 €), `PAYMENT_REFUND_NETWORK_FEE_SATS` (défaut 2 000). Réglages de boutique en base : table `ShopSettings` (plafond de wishlists 5, machines par facture 10, délai 5 min, blocage 3 abandons en 24 h).
**À faire par Hugo hors dépôt** : déployer le `SameSite=Lax` d'auth-service (modifié dans `auth-service back/src/v1/cookie.py`, non commité) ; définir `PUBLIC_URL` au déploiement ; ajouter `PAYMENT_SERVICE_URL` et le secret `PAYMENT_SERVICE_TOKEN` au stack `miner-shop` (repo deploy) pour activer le vrai service de paiement Bitcoin.

## Décisions métier (Hugo, 2026-10-06)

### Paiement
- Service de paiement Bitcoin maison, une adresse de réception par facture. À écarter du périmètre immédiat si possible : on modélise la commande et son paiement, pas le service.
- On paie toujours la totalité (machine + options), sans acompte.
- Annulation : tout ce qui a été payé est remboursé avec le même moyen de paiement (Bitcoin).

### Stock et précommandes
- Stock théorique d'un lot = nombre de machines achetées (`Batch.quantity`). Chaque précommande payée retire une machine du stock théorique. Les précommandes sont plafonnées par ce stock : la demande ne peut pas le dépasser.
- Une wishlist (intérêt, sans argent) devient une précommande quand l'utilisateur confirme et paie, pendant la phase de précommande.
- Priorité : les utilisateurs ayant manifesté leur intérêt ont 1 jour de priorité à l'ouverture des précommandes. Ensuite, premier arrivé, premier servi.
- Pendant le Tuning (machines reçues et triées), on parle de commandes et non plus de précommandes ; elles restent possibles tant que le stock le permet.
- Un utilisateur peut prendre plusieurs machines d'un même lot. Modélisation à choisir par le designeur : une ligne par machine (une configuration par ligne) est la piste préférée.

### Réservation et paiement tardif (2026-10-06)
- Une facture en attente réserve le stock pendant 30 minutes. Passé ce délai elle expire et libère la place.
- Un paiement reçu après expiration est accepté s'il reste de la place ; sinon la somme reçue est remboursée.
- Garde-fou contre l'accaparement : à définir (piste : une seule facture en attente par utilisateur et par lot, nombre de lignes plafonné).
- Remboursement : on renvoie la somme BTC reçue (montant BTC, pas de conversion).
- Wishlist : autorisée uniquement pendant le sondage.
- Pas de retour arrière du lot vers Sondage ou Brouillon une fois la précommande ouverte.

### Écarts de paiement, remboursements et accaparement (2026-10-06)
- Montant reçu inférieur au montant attendu : on demande l'appoint (la facture reste en attente de complément). Montant supérieur : on rembourse la différence. Le montant attendu en sats doit donc être modélisé et les paiements partiels tracés (jalon 4).
- Frais du réseau Bitcoin sur les remboursements : à la charge de la boutique.
- Remboursement partiel (ligne annulée, rabais) : au prorata de ce qui a été reçu.
- ~~La configuration d'une wishlist reste modifiable après le sondage~~ : remplacé le 2026-10-07, voir « Décisions du jalon 3 » (immuable dès la Précommande).
- Garde-fou anti-accaparement validé : une seule facture en attente vivante par utilisateur et par lot (trigger sous verrou du lot), plafond de lignes par facture ou par utilisateur, délai entre deux factures expirées d'un même utilisateur. Valeurs chiffrées à fixer au jalon 4 (à rendre configurables).

### Options par défaut et menus masqués (2026-10-06)
- La valeur par défaut d'un menu est toujours gratuite (0 €), sans pièce ni action : c'est la machine « brute ». À garantir en base (CHECK/trigger sur prix et pièces de la valeur par défaut).
- Un lot peut masquer un menu entier : la valeur par défaut s'applique d'office, sans choix pour l'utilisateur. Schéma : indicateur par menu et par lot, plus bouton « Masquer ce menu » dans le formulaire de lot. À planifier avec `db-designer` après les correctifs en cours.

### Prix, devise et menus ajoutés (2026-10-06)
- Le prix catalogue d'une valeur d'option est figé dès qu'un lot du modèle est publié (hors brouillon). Pour changer un prix, on passe par une dérogation de lot.
- Devise unique : l'euro. Retirer `currency` du schéma, de l'API et de l'UI.
- Un menu ajouté à un modèle après la publication d'un lot ne s'applique pas aux lots déjà publiés (ils n'ont pas ce menu ; sa valeur par défaut s'applique implicitement).

### Décisions sur le schéma v4 (2026-10-07)
- Le prix catalogue se débloque quand le lot passe `closed` ou `cancelled` (comportement implémenté).
- Masquer un menu au sondage alors que des wishlists y ont fait un choix : ces choix sont ramenés à la valeur par défaut, avec un avertissement à l'admin.
- Menu Avec/Sans : « Sans » est toujours la valeur par défaut (gratuite, sans pièce). « Avec » ne peut jamais être le défaut. Un toggle a exactement deux valeurs, dont l'une est le défaut « Sans ».
- Changer la valeur par défaut d'un menu après publication : autorisé seulement s'il ne change ni une wishlist ni une commande existante.
- Configuration complète : une machine (wishlist ou ligne de commande) porte une valeur pour chaque menu visible, y compris « Sans » à 0 €. Un menu masqué n'a pas de ligne. Une configuration est un instantané qui ne change plus avec le catalogue.
- Valeur ajoutée à un menu après publication d'un lot : l'admin peut la proposer sur ce lot après coup (bouton « Proposer sur ce lot »).
- Options = produits unitaires et irréductibles, achetés tels quels (ex. Silent kit), jamais fabriqués à partir de matériel en stock. L'unité à surveiller est le kit lui-même, et il faut gérer le stock d'options.
- **`Part` est conservée** comme produit physique et unité de stock : un même produit (ex. Silent kit, compatible avec presque tous les appareils) est partagé par les valeurs d'option de plusieurs modèles. Le stock est commun à tous les lots et indépendant d'eux.
- Pour chaque lot, l'admin doit voir combien de chaque produit il faut (demande des configurations du lot), le stock commun disponible, et ce qu'il reste à commander, pour éviter les mauvaises surprises. La décision de commander reste manuelle.
- La règle « défaut sans pièce » est supprimée (le défaut n'a rien à acheter) ; « défaut gratuit » reste.
- **Pression sur le stock d'options** : par produit, pression = demande des lots en cours ÷ stock disponible (ex. 10 kits, deux lots qui en demandent 8 : 16/10). Avertissement au-dessus de 1, avec le manque à commander. Demande ferme = configurations payées + factures en attente non expirées ; demande potentielle = wishlists du sondage, affichée à part. Ne comptent que les lots qui n'ont pas encore consommé leurs kits (un kit monté sort du stock par un mouvement). Distinguer stock physique, kits commandés / en route, demande. Calculé à l'affichage, jamais stocké. Affiché sur la fiche du lot et sur une vue d'ensemble des produits d'options. Pas de palier intermédiaire pour l'instant.
- Reste à concevoir (db-designer) : suivi du stock commun (journal de mouvements : réception, correction manuelle), lien avec `BatchPartOrder` (commandé / attente de livraison / livré) et vue « besoin par lot ».
- Stock d'options, comportements validés par Hugo (2026-10-06) : réception de kits possible sans commande de lot (réassort) ; une seule réception par commande de lot, quantité libre, pas de livraison partielle ; le verrou du changement de défaut ignore les wishlists retirées, les lignes remboursées et les lots clos ou annulés ; la demande potentielle ne compte que les wishlists des lots au sondage ; un kit peut être monté à tout statut de lot, sans plafond par rapport à la demande.
- Hugo autorise la modification de `SameSite` (`Lax`) dans auth-service à la reprise du travail. Le faire en montrant d'abord le fichier et la ligne.

### Clôture et cookie (2026-10-06)
- Clôture d'un lot : les machines invendues restent en stock et seront vendues hors du flux grossiste. Seule la livraison des machines vendues est exigée (comportement actuel, à conserver).
- Pas de domaines croisés : seulement des sous-domaines d'un même domaine. Le cookie d'auth peut donc passer en `SameSite=Lax` (changement à faire dans auth-service, hors de ce dépôt).

### Machines défectueuses et surplus
- Seules des machines contrôlées et fonctionnelles peuvent être attribuées à un utilisateur.
- S'il y a plus de commandes payées que de machines fonctionnelles, les dernières commandes en trop sont remboursées (ordre : paiement le plus récent d'abord).

### Workflow
- Le passage à « Commande en cours » est manuel, décidé par l'admin.
- Admin et technicien sont la même personne : un seul rôle (whitelist), pas de garde par rôle sur les transitions.
- Machine morte : retirée du stock, jamais vendue. Si elle était attribuée, elle est remplacée ; sinon l'utilisateur est remboursé. Une hashboard défectueuse est marquée telle quelle ; le technicien décide ensuite (annulation, remplacement, rabais).
- Expédition partielle possible : on peut expédier la partie d'un lot qui n'a pas besoin de montage sans attendre le reste.
- Pièces d'options : commandées en une fois, une fois les précommandes terminées, pour la quantité demandée.
- Un statut terminal après `in_transit` est accepté.
- Une option retirée pour un lot ne peut pas être la valeur par défaut du modèle.


### Décisions du jalon 3 (Hugo, 2026-10-07)
- Plafond de wishlists par utilisateur et par lot : 5 par défaut (`WISHLIST_MAX_PER_USER_PER_BATCH`, 1 à 1000, plafonné par la quantité du lot).
- Le nom du lot est exposé au public s'il est renseigné ; le nom par défaut est « {quantité} {modèle} ».
- La configuration d'une wishlist est immuable dès que le lot passe en Précommande (modifiable seulement pendant le Sondage). Le retrait reste possible.
- On peut souhaiter une option au-delà de son `maxQty` (on mesure la demande).
- Lot dépublié (Sondage → Brouillon) : les wishlists restent visibles de l'utilisateur, pour qu'il ne croie pas l'avoir perdue.
- Principe : l'UI n'empêche jamais une action, les règles sont imposées par l'API (l'UI affiche les drapeaux et les erreurs du serveur). Retour après connexion : chemin complet d'origine (chemin relatif du site uniquement).
- Retirer une wishlist déjà convertie en commande payée est refusé par l'API (`409 wishlist_converted`) : on passe par l'annulation de la commande (jalon 4).
- **Invariant : on ne supprime jamais une facture** (dans le doute, jamais). Elle trace l'adresse de paiement : si on la supprimait avec ce à quoi elle est liée, l'utilisateur pourrait payer une adresse qui n'est plus supervisée, et le remboursement deviendrait difficile. Une facture (et son adresse) survit à la suppression ou au retrait de tout ce qui y est lié (wishlist retirée, lot, etc.) ; si besoin, on rembourse. Ce qui est en base aujourd'hui : toutes les clés étrangères de `Order`/`OrderLine` sont en `Restrict`, `payment_address` est unique ; à conserver au jalon 4 (pas de `DELETE`, pas de cascade sur les factures, adresses de paiement jamais réutilisées).
- Une ligne payée liée à une wishlist retirée est donc acceptable : l'invariant est de tracer et pouvoir rembourser, pas d'interdire.
- Prix dans « Mes intérêts » : la configuration reste un instantané ; l'UI affiche aussi le prix actuel du lot avec un avertissement quand il diffère.
- Pas de `loading.tsx` dans la boutique ni le backoffice (il fait répondre 200 aux pages introuvables). Le 403 du backoffice repose sur `forbidden()` (`experimental.authInterrupts`, accepté) ; repli possible par un 403 posé dans le proxy si l'API expérimentale change.
- Accueil : pas de pagination ni de filtre pour l'instant (peu de lots en sondage) ; la liste publique de l'API n'est pas plafonnée (à traiter avec le volume).
- Une facture en attente liée à une wishlist qui est ensuite retirée garde son statut (elle réserve déjà du stock 30 min) ; seule une nouvelle facture perd la priorité.
- Retirer une wishlist après l'ouverture des précommandes fait perdre la priorité (à appliquer au jalon 4).
- Lacunes de schéma mineures à voir avec `db-designer` : plafond de wishlists imposé seulement par le code ; pas de trigger sur la modification d'une configuration de wishlist (à fermer avec l'immuabilité dès la Précommande) ; pas de date de dernière modification sur `Configuration`.

### Décisions de clôture du jalon 2 (Hugo, 2026-10-07)
- Noms uniques sans casse ni espaces de bord (modèle, menu par modèle, valeur par menu, produit) ; les accents et espaces internes ne comptent pas. Index en base (migration `*_catalog`), créés sur une base neuve depuis la consolidation des migrations du 2026-11-10 (plus de contrôle préalable des doublons).
- Un menu visible (choix ou Avec/Sans) qui propose moins de deux valeurs sur le lot bloque la publication et le PATCH d'un lot publié ; « Avec » à 0 € reste permis ; un menu masqué est hors règle.
- Alerte de marge non bloquante : revente × quantité < prix d'achat.
- Libellé d'une valeur modifiable après publication (inchangé).
- `from` obligatoire dans une transition de lot ; rejouer une livraison avec une autre quantité → `409 part_order_already_delivered` (rejeu identique : 200 sans effet).
- Les sondes e2e de la recette ont été supprimées.

### Décisions du jalon 4 (Hugo, 2026-10-07)
- Garde-fou anti-accaparement (valeurs par défaut, configurables) : une seule facture en attente vivante par utilisateur et par lot, 10 machines au plus par facture, 5 minutes entre deux factures expirées d'un même utilisateur.
- Appoint : l'expiration de 30 min court depuis la création de la facture (pas depuis chaque complément) ; un appoint est accepté tant qu'il reste de la place.
- Service de paiement Bitcoin simulé : un point d'entrée interne enregistre un paiement reçu sur une adresse de facture ; le vrai service l'appellera plus tard. Aucune adresse réutilisée, aucune facture supprimée.
- Notifications : dans l'app pour l'instant, e-mail branché plus tard.
- Priorité d'un jour : elle ne vaut que pour le nombre de machines wishlistées de l'utilisateur ; un lot sans wishlist active n'a pas de priorité.
- Délai de 5 min entre deux factures expirées : par utilisateur et par lot.
- Facture expirée partiellement payée : pas de remboursement automatique. L'utilisateur choisit entre l'appoint et le remboursement de ce qu'il a avancé, avec les frais réseau à sa charge dans ce cas (exception à « frais à la charge de la boutique »).
- Statut d'annulation d'une facture en attente impayée (libère la réservation sans attendre l'expiration).
- Prorata de remboursement arrondi au sat le plus proche sur le cumul.
- Paiement reçu après un remboursement intégral ou sur un lot abandonné : pas de remboursement automatique dans le doute, décision de l'admin, état « à traiter » dans le backoffice.
- Réglages (`ShopSettings`) : pas d'écran pour l'instant ; seuls les réglages par lot ou souvent modifiés doivent être accessibles facilement, le reste relève de la config de déploiement.
- Statut maximal acceptant des commandes : par défaut jusqu'à Packaging inclus (En transit refusé : machines remises au transporteur), à confirmer par Hugo. Les machines invendues se vendent hors flux grossiste.

- Renoncer à une commande payée : l'utilisateur peut le faire lui-même jusqu'au statut Précommande inclus, avec remboursement (même moyen, tout ce qui a été payé) ; après, seul l'admin.
- Adresse de remboursement : demandée à la création de la facture (facultative), mémorisée sur la facture ; sans adresse, le remboursement apparaît « à traiter » et l'admin contacte la personne.
- Utilisateur qui ne répond jamais sur une facture expirée partiellement payée : l'admin peut rembourser après contact, avec les frais réseau à la charge de l'utilisateur (il reçoit ce qu'il a envoyé moins les frais).
- Commandes acceptées jusqu'à Packaging inclus (confirmé). Service de paiement simulé : 1 BTC = 90 000 €, 2 000 sats de frais par remboursement, configurables (`PAYMENT_BTC_PRICE_EUR_CENTS`, `PAYMENT_REFUND_NETWORK_FEE_SATS`) ; Paiement complet **vu** (mempool) : le décompte de 30 min s'arrête (`POST /api/internal/payments/seen`, prolongation unique de 24 h au plus, `Order.payment_seen_at`). `HttpPaymentService` (bitcoin-service) est sélectionné quand `PAYMENT_SERVICE_URL` et `PAYMENT_SERVICE_TOKEN` sont définis, sinon `SimulatedPaymentService`.


### Décisions de Hugo sur les remboursements (jalon 4, 2026-10-07/08)
- **Frais réseau** : la boutique ne les paie que lorsqu'elle initie l'annulation d'une commande payée (stock, machine défectueuse, lot abandonné, autre annulation par l'admin), plus le paiement tardif sans place et le rabais. Ils sont à la charge de l'utilisateur pour le renoncement, l'excédent de paiement et le paiement partiel sans réponse (il reçoit ce qu'il a envoyé moins les frais). Règle unique : fonction SQL `refund_cause_fee_payer(cause)`, facile à inverser. Remplace « frais à la charge de la boutique » des décisions précédentes. **Inversé pour le renoncement au jalon L1 (2026-11-05)** : frais à la charge de la boutique.
- **Aucune décision automatique en cas ambigu** : excédent inférieur ou égal aux frais, paiement partiel inférieur aux frais (on attend l'appoint), paiement reçu après un remboursement intégral ou sur un lot abandonné : la facture reste « à traiter », l'admin décide et contacte la personne. Aucun délai automatique, pas de délai minimal avant un remboursement admin aux frais de l'utilisateur.
- L'admin choisit le motif d'un remboursement parmi ceux valides pour le cas (`planAdminRefund`, validés) ; il peut enregistrer un renoncement (`user_renounce`) à toute étape via `cancel-lines` (v5g). Pas de « conserver un excédent sans rembourser » pour l'instant.
- L'utilisateur peut renoncer à une commande payée jusqu'en Précommande incluse (frais à sa charge) ; ne compte pas comme un abandon pour l'anti-squatting ; pas de plafond sur les renoncements répétés. **Remplacé au jalon L1** : frais à la charge de la boutique, et les renoncements comptent avec les abandons pour le blocage.
- Adresse de remboursement (**obligatoire à la création depuis le jalon L1**) : facultative à la création de la facture, modifiable tant qu'aucun remboursement n'est envoyé, journal d'audit append-only (trigger), pas de confirmation par e-mail, pas de mémorisation sur l'utilisateur, pas de route « envoyer ailleurs » (l'admin change l'adresse de la facture).
- Anti-squatting : délai 5 min par utilisateur et par lot après toute facture abandonnée (annulée ou expirée sans paiement complet, remboursement d'un paiement partiel compris), blocage au 3e abandon en 24 h jusqu'à levée par l'admin (`OrderBlockRelease`) ; valeurs dans `ShopSettings`.
- Commandes acceptées jusqu'à Packaging inclus (En transit refusé, fonction `batch_accepts_orders`).

### Décisions de Hugo à la clôture du jalon 4 (2026-10-09)
- **Lot annulé avec factures impayées** : les factures en attente sans aucun versement passent automatiquement à `cancelled` (réservation libérée, le client voit « Lot annulé »). Elles ne sont **jamais supprimées** (on doit savoir qui a payé et pourquoi, pour rembourser). Un versement reçu ensuite reste « à traiter », sans remboursement ni acceptation automatiques. Implémenté en base par `BatchStatusTransition_apply` (migration `*_batches` depuis la consolidation du 2026-11-10) ; `changeBatchStatus` verrouille d'abord les factures en attente quand `to = cancelled` (évite un interblocage avec un paiement concurrent). Une transition écrite en SQL direct (fixtures, seed) contourne ce verrou ; le seul chemin de production est `changeBatchStatus`.
- **Excédent de paiement** : plus aucun remboursement automatique, aucun seuil de poussière. Tout excédent reste « à traiter » et l'admin décide. La base impose que le motif `overpayment` soit réservé à l'initiateur admin (contrainte `NOT VALID`). Seul remboursement automatique restant : `late_payment_no_room`. Conséquence : chaque excédent, même de 1 sat, devient une ligne de « À traiter » (charge de travail de l'admin en hausse).


### Décisions de Hugo sur le jalon 5 (2026-11-16)
**Appliquées par le lot « jalon 5 bis » (terminé le 2026-11-16)** :
- 1, 7, 10, 11 : recommandations validées. 6 : validée, **à rendre extensible** (table de correspondance cas → motif de remboursement, pas de valeurs en dur).
- 2 : une machine `degraded` ne s'attribue qu'avec **l'acceptation explicite du client**, à enregistrer (qui l'a donnée, quand), en plus du motif et du rabais.
- 3 : `degraded` est **assignable** mais ne se confond jamais avec une machine 100 % opérationnelle : la distinction existe partout (base, API, compteurs, écrans) ; à auditer.
- 4 : **route admin d'annulation d'une facture en attente sans versement** (cause `admin`, jamais comptée comme abandon, voir R4b).
- 5 : **numéro de série obligatoire dès la réception et le début du contrôle des hashboards**, et au plus tard quand la machine est à vendre ; règle en base, sans casser seed ni tests.
- 8 : blocages de sortie du Contrôle d'une palette (machines attendues ni reçues ni manquantes, lignes à remplacer, commandes en trop ; Packaging bloqué tant qu'une ligne payée n'a pas de machine). Les machines non attribuées partent au stock (clôture ou « Transférer au stock »), donc ne bloquent pas.
- 9 : mise au rebut **réversible** (retour « En stock » avec motif obligatoire tracé, la base vérifie que la place n'a pas été revendue) ; **gros avertissement avant validation** du rebut.

### Décisions de Hugo sur les questions ouvertes du jalon 4 (2026-10-09 ; livrées en v5i/v5j/v5k)
- **E-mail du client** : auth-service n'a pas d'adresse e-mail en base. L'e-mail vit dans la base de ce projet, car seul ce projet le consomme ; l'admin le voit pour contacter la personne. Reste à concevoir (db-designer) : où et quand il est recueilli (à la création de la facture ou de la wishlist ?), vérification éventuelle, vie privée.
- **Excédent inférieur ou égal aux frais** : action « classer sans suite » avec journal d'audit.
- **Reliquat d'excédent d'un renoncement complet** : l'admin choisit (décision de l'admin, pas un départ automatique avec l'annulation).
- **Lot qui ferme les commandes sans être annulé** (En transit, etc.) : ses factures impayées sont aussi annulées automatiquement, jamais supprimées (même règle que le lot annulé).
- **Option retirée d'un lot pour une wishlist figée** : l'utilisateur ne retire pas la machine ; l'option est seulement retirée de sa wishlist et il en est prévenu. La priorité est conservée.
- Réponses de Hugo aux questions de la v5i (2026-10-09) : (1) l'e-mail est une donnée du profil (`User.email`, modifiable par l'utilisateur dans une vue profil), l'instantané reste figé sur la facture, l'admin voit les deux s'ils diffèrent, pas de correction admin ; (2) versement après un classement sans suite : rien d'automatique, l'admin décide ; (3) annulation de toute une commande payée par la boutique : l'excédent reste « à traiter », comme pour le renoncement ; (4) option retirée : ajustement immédiat avec avertissement, sondage compris ; pas d'avertissement pour les wishlists retirées ou converties.
### Décisions de Hugo sur les recommandations de la revue qualité v5k (2026-10-13)
- **Cause d'annulation** : `Order.cancel_reason` posée par la base (v5l) ; l'écran la lit et ne la déduit plus de l'état du lot (qui sert seulement à nommer son statut).
- **Surplus resté / versement arrivé après le remboursement** : montants calculés par la base (`surplusLeftSats`, `paidAfterRefundSats`), aucune comparaison de dates à l'écran ; les deux messages s'affichent s'ils sont tous deux non nuls.
- **Ordre « Rembourser » / « Classer sans suite »** : inversé dans le seul cas où l'excédent ne dépasse pas les frais réseau (« Classer sans suite » principal) ; aucun bouton masqué.
- **« Mon profil »** reste dans la zone compte de l'en-tête.
- **Grille « À traiter »** : pas d'élargissement ; colonnes de montants réduites, « Facture » et « Client » épinglées à gauche, pas de défilement horizontal à 1280 px.


## Jalon R : refonte machines et stock (vente hors lot)
Besoin : vendre des machines hors du cycle d'une palette (invendus, retours, réassorts), sans enfermer la machine dans son lot. Architecture retenue (option A+, db-designer) : `Batch` reste l'offre, avec un type immuable `kind` (`wholesale` palette, `stock` lot de stock, **un par modèle**, statuts `draft` en pause ↔ `on_sale` en vente) ; la machine est un objet durable (origine immuable, lot courant changé seulement par un transfert). Décisions de Hugo (2026-11-10) : un seul lot de stock par modèle, plusieurs palettes par modèle ; pause d'un lot de stock ; machines reçues en plus d'une palette au stock ; transfert des invendus palette → stock possible avant la clôture ; une palette vend ses machines même non contrôlées, le stock ne vend que du fonctionnel contrôlé (`degraded` exclue) ; blocage anti-abus pour tout ; rétractation sur le stock hors périmètre (L2) ; zéro friction pour le dev (une seule source par règle, test d'égalité TS ↔ SQL), l'admin et l'utilisateur.

### Décisions de Hugo pendant le jalon R
- **Décision de Hugo (2026-11-17) : la vente manuelle ne cherche que parmi les comptes locaux de la boutique** (la personne doit s'être connectée une fois). Le JWT d'auth-service ne porte que `sub` et `pseudo` (pas d'e-mail) : `User.pseudo` (facultatif, donnée personnelle jamais loggée ; migrations modifiées en place) est enregistré à la création du compte local et rafraîchi s'il change (`findOrCreateUser`, sans écriture à chaque requête) ; `GET /api/backoffice/customers?q=` cherche par pseudo OU e-mail. Un compte neuf se vend : l'admin saisit l'e-mail de la facture (champ ajouté à l'écran, obligatoire si le compte n'a pas d'e-mail) et l'adresse. Plus tard, si les ventes manuelles deviennent fréquentes : route de recherche côté auth-service (hors périmètre pour l'instant).
- **Décision de Hugo (2026-11-16) : la boutique est 100 % en ligne.** La vente manuelle reste, mais le client doit déjà avoir un compte créé par lui-même : plus de client sans compte, plus de création de client par l'admin (`POST /api/backoffice/customers`, `customer_exists` supprimés ; recherche par e-mail parmi les comptes existants, message « Cette personne doit d'abord créer un compte sur la boutique »). `User.auth_user_id` obligatoire ; `User_account_check`, `User_created_by_check`, `User_auth_link`, `User_immutable` et `created_by_auth_user_id` supprimés (migrations modifiées en place) ; seed : Henri devient un compte. Sans objet : rattachement d'un compte, prix négocié (on ne vend jamais à un autre prix que l'affiché ; le rabais après coup reste), e-mail obligatoire au comptoir. Les lignes R5a à R5c ci-dessous décrivent l'état avant cette décision.
- Décisions de Hugo pour R5 (2026-11-11, toutes les recommandations du modèle cible validées) : vente manuelle = `Order` canal `manual` payée hors chaîne (`offchain`), admin et motif tracés ; `Payment` et `Refund` généralisés par `method` (sats en Bitcoin, centimes hors chaîne), clé étrangère composite vers `Order(id, payment_method)`, pas de tables parallèles ; mêmes triggers que la boutique (pas de survente entre comptoir et boutique) ; client sans compte = `User` sans `auth_user_id`, données conservées ; remboursement d'une vente manuelle enregistré dans l'app (en euros, au prorata reçu, sans frais réseau, référence, date posée par la base, visible dans « À traiter » et « Remboursements ») ; blocage anti-abus pour toute facture, y compris de l'admin (qui lève le blocage, tracé) ; ni adresse de remboursement ni adresse de paiement Bitcoin hors chaîne ; facture manuelle née payée ; rétractation et renoncement hors périmètre ; machine `degraded` non vendable depuis le stock ; moyens hors chaîne : catégorie courte (espèces, virement, autre) et référence libre.

## Jalon L : conformité légale (vente à des particuliers)
Source des faits, décisions et points ouverts : `docs/legal-cadrage.md`. Contrainte de Hugo : une seule personne fait tourner la boutique, aucune mesure ne doit créer de travail manuel.

### L1 : points figés (décidés par Hugo le 2026-11-05) : livré le 2026-11-05
- [x] Migration `20261105090000_l1_renounce_fee_refund_address_block_expiry`, backend, `docs/api.md`, seed, tests (unitaires, intégration `tests/integration/orders-renunciation-fees-and-blocks.test.ts`), e2e mis à jour, textes de l'UI corrigés (frais du renoncement, adresse de remboursement requise, plus de bouton « Effacer »).
- Valeurs proposées, **à confirmer par Hugo** : 3 abandons ou renoncements sur 30 jours (`abandoned_order_limit` = 3, `abandoned_order_window_hours` = 720, avant 24), blocage de 72 h (`order_block_duration_hours`, CHECK 1 à 720 h). Compteur par utilisateur et par lot, comme avant. Un renoncement ne déclenche pas le délai de 5 min après abandon. Une adresse de remboursement ne s'efface plus (elle se remplace). Seed : Alice est désormais bloquée sur le lot B (2 abandons + 1 renoncement).
- Reste pour frontend-dev : afficher la date de levée automatique (`blockEndsAt`) dans la grille « Blocages » et sur la page de commande, textes de la page Blocages (« levée automatique, ou avant par vous »), libellé « Abandons » à renommer (« Abandons et renoncements »).
1. **Frais réseau du renoncement à la boutique** : `user_renounce` passe à la charge de la boutique dans `refund_cause_fee_payer` (règle unique, migration). Reste à la charge de l'utilisateur : excédent de paiement, paiement partiel sans réponse. Mettre à jour les textes de l'UI et de `docs/api.md` qui annoncent « frais déduits ».
2. **Adresse de remboursement obligatoire** à la création de la facture (facultative aujourd'hui). Une adresse déjà saisie reste modifiable tant qu'aucun remboursement n'est envoyé (décision v5 inchangée).
3. **Blocage anti-abus automatique qui expire seul** : les renoncements comptent avec les abandons dans le compteur existant (seuils dans `ShopSettings`, par exemple 3 sur 30 jours, à fixer par l'agent et à confirmer par Hugo) ; la durée du blocage est bornée et la levée est automatique, sans `OrderBlockRelease` (qui reste possible pour l'admin). Aujourd'hui : un renoncement ne compte pas comme un abandon et le blocage dure jusqu'à la levée par l'admin.

### L2 : en attente (juriste ou business, ne pas commencer)
- Fonction de rétractation en ligne conforme (déclaration en deux étapes, libellé « renoncer au contrat ici », accessible jusqu'à 14 jours après réception) : exige une **date de livraison par commande**, un **envoi d'e-mails** (accusé de réception ; aucun e-mail n'existe, notifications dans l'app pour l'instant) et la confirmation du texte par le juriste.
- Frais de livraison (environ 30 € par commande) : affichage avant commande, modélisation sur la commande ; reste à savoir si le tarif dépend du nombre de machines et s'il est TTC.
- Date de livraison estimée par lot et règle en cas de dépassement.
- Pages et textes : mentions légales, CGV, politique de retours et remboursements, formulaire de rétractation, confidentialité, case d'acceptation des CGV avec version et horodatage sur la commande.
- Machine `degraded` : attribution seulement avec acceptation explicite du client, remboursement par défaut (à intégrer au jalon 5).

### Critères d'acceptation L1
- Le payeur des frais d'un renoncement est la boutique, y compris côté admin (`cancel-lines` avec `user_renounce`), sans changer les autres causes.
- Une facture sans adresse de remboursement valide est refusée à la création, côté serveur et en base ; l'UI le demande avant paiement.
- Un utilisateur qui dépasse le seuil de renoncements et d'abandons est bloqué, puis débloqué sans intervention à l'échéance ; tests d'intégration avec antidatage de la base, jamais d'attente réelle.
- `npm run lint`, la vérification de types, les tests unitaires et d'intégration passent ; `schema.dbml` et `prisma/schema.prisma` restent alignés.

## Déploiement staging
**Livré dans le dépôt (2026-10-13)** : `Dockerfile` multi-stage (image agnostique, build sans variable, sortie `standalone`, Node 24, non root), `.dockerignore`, `docker/entrypoint.sh` (validation de la configuration, `prisma migrate deploy`, `exec` de l'application, secrets `<VAR>_FILE`), build corrigé (pages dynamiques, configuration lue à l'exécution), `docs/deploy.md` et le brouillon `docs/deploy/miner-shop.staging.yml`. L'image a été éprouvée en local (migrations, `/api/health`, accueil, arrêt sans variables).

**Reste à faire par Hugo, hors dépôt** :
- créer les secrets Swarm `miner_shop_staging_db_password`, `miner_shop_staging_database_url`, `miner_shop_staging_payment_webhook_secret` (commandes dans `docs/deploy.md` ; le JWT réutilise `auth_staging_jwt_secret`) ;
- choisir le sous-domaine et créer l'entrée DNS (`stacks/staging/shop.yml`, l'ancienne boutique, occupe `shop.staging.chauffagistes-btc.fr`) ;
- déployer le `SameSite=Lax` d'auth-service ;
- copier le stack file dans `les-chauffagistes/deploy` (`stacks/staging/miner-shop.yml`), remplacer les placeholders (domaine, `BACKOFFICE_USER_IDS`, tag d'image), puis committer sur `develop` ;
- décider du sort de l'ancien `stacks/staging/shop.yml` (volumes et secret `shop_staging_db_password`).

## Questions ouvertes
- R4b (anti-abus) : **décidé par Hugo (2026-11-16)** : une facture **annulée par l'admin** (`cancel_reason = admin`) ne pénalise jamais le client (ni abandon, ni délai de 5 min, ni blocage) ; seules l'annulation par l'utilisateur (`user`) et l'expiration sans paiement complet restent des abandons (`order_abandoned_at` corrigée, test dans `orders-abandoned.test.ts`). De même, une facture partiellement payée sur un lot qui ferme, remboursée ensuite par l'admin, compte comme un abandon.
- 500 non reproduit sur `POST /api/backoffice/batches` à froid (piste : `connectionTimeoutMillis: 5000` de `src/server/db.ts` atteint pendant la compilation de `next dev`).
- Grille « À traiter » du backoffice : filtre, recherche, colonnes tronquées.
- Seuil d'alerte conseillé avant passage à « Commande en cours » (indicatif, la décision reste manuelle) ?
- Procédure en cas de colis perdu.
- Notifications aux utilisateurs : dans l'app pour l'instant, e-mail à brancher plus tard (décision de Hugo) ; la table de notifications / l'état lu-non lu n'est pas modélisé (les notifications se dérivent des journaux).

