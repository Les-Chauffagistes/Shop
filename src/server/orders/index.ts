/**
 * Factures de l'utilisateur connecté (précommande, puis commande simple) : création sur un lot
 * ouvert aux commandes, lecture et suivi, annulation d'une facture impayée, remboursement d'un
 * paiement partiel (frais réseau à sa charge) et renoncement à une commande payée (frais réseau à la
 * charge de la boutique), adresse de remboursement de la facture (obligatoire, journalisée avec son auteur). Une facture = un utilisateur, un lot, une ligne par machine
 * (configuration complète, prix relus en base), payée en totalité en Bitcoin sur une adresse qui lui
 * est propre. Jamais supprimée (Order_no_delete). Règles : ./order-rules.ts (domaine pur) et la base.
 * Chacun ne voit que ses factures : celle d'un autre répond 404, comme une facture inconnue.
 */

export { orderNotFound } from "./shared";
export { bitcoinAddress, choices, addressInput, orderInput, orderListQuery, orderingQuery, userRefundInput, refundAddressInput, renounceInput, emptyInput } from "./inputs";
export { loadBalances, loadBalance } from "./balance";
export { shipmentDto, orderDto, findOrders, listOrders, getOrder, listAddresses } from "./dto";
export type { OrderDto } from "./dto";
export { loadOrderingContext, getOrderingStatus } from "./ordering";
export { rethrowCreationFailure, resolveAddress, createOrder } from "./create";
export { cancelOrder, assertPendingCancellable, refundState, writeRefund, writeWholeCancellation, cancelOrderLines, prorataSats, renounceOrder } from "./refunds";
export { declareActor, writeOrderRefundAddress, setOwnRefundAddress, requestUserRefund } from "./refund-address";
