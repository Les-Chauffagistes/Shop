import { z } from "zod";
import type { ActorKind } from "../../../prisma/generated/client";
import { getDb } from "../db";
import { ApiError, apiErrorOf, REFUND_ADDRESS_OFFCHAIN } from "../errors";
import { planUserRefund } from "../order-rules";
import { getPaymentService } from "../payment-service";
import type { Tx } from "../types";
import { userRefundInput, refundAddressInput } from "./inputs";
import { getOrder } from "./dto";
import { lockOwnOrder, refundState, writeWholeCancellation } from "./refunds";

// ─── Adresse de remboursement ───

/**
 * Déclare l'auteur de la transaction (declare_actor) : obligatoire avant toute écriture de
 * Order.refund_address, que la base journalise (OrderRefundAddressChange). Portée : la transaction.
 */
export async function declareActor(tx: Tx, kind: ActorKind, authUserId: bigint) {
  await tx.$queryRaw`SELECT "declare_actor"(${kind}::"actor_kind", ${authUserId}::bigint)`;
}



/** Déclare l'utilisateur de la boutique `userId` (son identifiant auth-service, lu en base). */
export async function declareUserActor(tx: Tx, userId: string) {
  const { auth_user_id } = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { auth_user_id: true } });
  await declareActor(tx, "user", auth_user_id);
}



/**
 * Écrit l'adresse de remboursement d'une facture, avec son auteur. Refusée par la base dès qu'un
 * remboursement de la facture est envoyé (`409 refund_address_frozen`, sous verrou de la facture, comme
 * l'envoi), ou si c'est une adresse de paiement de la boutique (`422 refund_address_ours`).
 */
export async function writeOrderRefundAddress(
  tx: Tx,
  orderId: string,
  address: string,
  actor: { kind: "user"; userId: string } | { kind: "admin"; authUserId: bigint },
) {
  // Vente réglée hors chaîne : ni adresse ni remboursement en Bitcoin (la base l'impose aussi : Order_method_check)
  if ((await refundState(tx, orderId)).method === "offchain") throw apiErrorOf(REFUND_ADDRESS_OFFCHAIN);
  if (actor.kind === "user") await declareUserActor(tx, actor.userId);
  else await declareActor(tx, "admin", actor.authUserId);
  await tx.order.update({ where: { id: orderId }, data: { refund_address: address } });
}



/** L'utilisateur donne ou change l'adresse de remboursement d'une de ses factures. */
export async function setOwnRefundAddress(userId: string, orderId: string, input: z.output<typeof refundAddressInput>) {
  await getDb().$transaction(async (tx) => {
    await lockOwnOrder(tx, userId, orderId);
    await writeOrderRefundAddress(tx, orderId, input.refundAddress, { kind: "user", userId });
  });
  return getOrder(userId, orderId);
}



/**
 * Remboursement d'un paiement partiel demandé par l'utilisateur, avant comme après l'expiration,
 * frais réseau à sa charge (estimés par le service de paiement). Une transaction : adresse écrite sur
 * la facture si elle est fournie, remboursement de toutes les lignes (sans adresse propre : celle de
 * la facture s'applique), facture remboursée. C'est un abandon (délai, plafond). Le lot doit accepter
 * encore les commandes (sinon c'est la boutique qui rembourse, frais à sa charge).
 */
export async function requestUserRefund(userId: string, orderId: string, input: z.output<typeof userRefundInput>) {
  const fee = await getPaymentService().estimateRefundNetworkFeeSats();
  await getDb().$transaction(async (tx) => {
    const b = await lockOwnOrder(tx, userId, orderId);
    const plan = planUserRefund(b, fee);
    if (plan instanceof ApiError) throw plan;
    if (input.refundAddress) await writeOrderRefundAddress(tx, orderId, input.refundAddress, { kind: "user", userId });
    await writeWholeCancellation(tx, orderId, {
      cause: "partial_payment",
      amount: b.totalAmount,
      sats: { gross: plan.amountSats + plan.networkFeeSats, networkFee: plan.networkFeeSats },
      initiatedBy: "user",
      reason: "Remboursement du versement demandé par l'utilisateur (frais réseau à sa charge)",
    });
  });
  return getOrder(userId, orderId);
}
