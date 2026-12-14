import { z } from "zod";
import type { PaymentMethod, RefundCause, RefundFeePayer, RefundInitiator, RefundKind } from "../../../prisma/generated/client";
import { getDb } from "../db";
import { ApiError } from "../errors";
import { checkOffchainRefund, checkUserRenounce, displayStatus, ORDER_STATUS_LABELS, planLineCancellation } from "../order-rules";
import { getPaymentService } from "../payment-service";
import type { Tx } from "../types";
import { orderNotFound } from "./shared";
import { renounceInput } from "./inputs";
import { loadBalance, type OrderBalance } from "./balance";
import { getOrder } from "./dto";

// ─── Annulation et remboursement par l'utilisateur ───

/** Verrouille une facture de l'utilisateur (404 si elle est à un autre) et lit son solde. */
export async function lockOwnOrder(tx: Tx, userId: string, orderId: string) {
  const [own] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Order" WHERE "id" = ${orderId}::uuid AND "user_id" = ${userId}::uuid FOR NO KEY UPDATE`;
  if (!own) throw orderNotFound();
  return loadBalance(tx, orderId);
}



/**
 * Annule une facture en attente impayée : la réservation est libérée tout de suite. Rien reçu et
 * réservation vivante (sinon refus, aussi imposé par la base : Order_cancel_unpaid, Order_cancel_expired).
 * L'annulation compte comme un abandon (délai, plafond). Rejouée sur une facture déjà annulée : sans effet.
 */
export async function cancelOrder(userId: string, orderId: string) {
  await getDb().$transaction(async (tx) => {
    const b = await lockOwnOrder(tx, userId, orderId);
    if (b.status === "cancelled") return;
    assertPendingCancellable(b);
    // cancelled_at est posé par la base (horloge de la base) ; la cause est immuable ensuite
    await tx.order.update({ where: { id: orderId }, data: { status: "cancelled", cancel_reason: "user" } });
  });
  return getOrder(userId, orderId);
}



/**
 * Une facture ne s'annule que si elle attend son paiement : rien reçu et réservation vivante (sinon refus, aussi imposé
 * par la base : Order_cancel_unpaid, Order_cancel_expired). Commun à l'annulation du client et à celle de l'admin.
 */
export function assertPendingCancellable(b: OrderBalance) {
  const status = displayStatus(b.status, b.expiresAt, b.now);
  if (b.receivedSats > 0n && (status === "pending_payment" || status === "expired")) {
    throw new ApiError(
      409,
      "order_cancel_paid",
      "Un paiement a été reçu sur cette facture : elle ne peut plus être annulée. Demandez plutôt le remboursement de votre versement, ou complétez le paiement.",
    );
  }
  if (status === "expired") {
    throw new ApiError(409, "order_cancel_expired", "Cette facture a déjà expiré : la réservation est terminée, il n'y a plus rien à annuler.");
  }
  if (status !== "pending_payment") {
    throw new ApiError(
      409,
      "order_not_cancellable",
      `Cette facture est ${ORDER_STATUS_LABELS[status].toLowerCase()} : seule une facture en attente de paiement peut être annulée.`,
    );
  }
}



/** Qui paie les frais réseau d'un motif de remboursement (refund_cause_fee_payer : source unique, en base). */
async function refundFeePayer(tx: Tx, cause: RefundCause): Promise<RefundFeePayer> {
  const [{ payer }] = await tx.$queryRaw<{ payer: RefundFeePayer }[]>`
    SELECT "refund_cause_fee_payer"(${cause}::"refund_cause")::text AS "payer"`;
  return payer;
}



type RefundWrite = {
  kind: RefundKind;
  /** Motif : fixe qui paie les frais réseau (refund_cause_fee_payer) */
  cause: RefundCause;
  /** Centimes (0 pour un excédent) ; hors chaîne, c'est ce qui est rendu au client */
  amount: bigint;
  /**
   * Facture Bitcoin seulement : sats sortis du solde (brut ; l'utilisateur reçoit brut − frais quand les frais
   * sont à sa charge) et frais réseau estimés. Ignoré pour une vente hors chaîne (euros, sans frais).
   */
  sats: { gross: bigint; networkFee: bigint };
  /** Qui décide (Refund.initiated_by) ; admin : `createdBy` obligatoire (Refund_admin_traced_check) */
  initiatedBy: RefundInitiator;
  createdBy?: bigint | null;
  reason: string;
  /** Facture Bitcoin : adresse choisie pour ce remboursement ; refusée hors chaîne */
  destinationAddress?: string | null;
};



/** Moyen de paiement d'une facture et centimes encore remboursables (total − annulations et rabais déjà faits). */
export async function refundState(tx: Tx, orderId: string): Promise<{ method: PaymentMethod; refundableCents: bigint }> {
  const [row] = await tx.$queryRaw<{ method: PaymentMethod; refundable: bigint }[]>`
    SELECT o."payment_method"::text AS "method",
      o."total_amount" - coalesce((SELECT sum(r."amount") FROM "Refund" r WHERE r."order_id" = o."id" AND r."kind" <> 'overpayment'), 0)::bigint
        AS "refundable"
    FROM "Order" o WHERE o."id" = ${orderId}::uuid`;
  if (!row) throw orderNotFound();
  return { method: row.method, refundableCents: row.refundable };
}



/**
 * Écrit un remboursement au moyen de la facture :
 * - Bitcoin : payeur des frais lu en base selon le motif, montant versé = brut (− frais s'ils sont à
 *   l'utilisateur). Frais à la charge de l'utilisateur qui absorbent tout le brut : `409 refund_below_network_fee`
 *   (la base refuse aussi : Refund_user_net_positive) ;
 * - hors chaîne (vente manuelle) : `amount` centimes rendus, sans sats, sans frais ni adresse ; motifs
 *   OFFCHAIN_REFUND_CAUSES (`422 refund_cause_not_allowed`), adresse refusée (`422 refund_address_offchain`).
 */
export async function writeRefund(tx: Tx, orderId: string, refund: RefundWrite) {
  const { method } = await refundState(tx, orderId);
  const common = {
    order_id: orderId,
    kind: refund.kind,
    cause: refund.cause,
    amount: refund.amount,
    initiated_by: refund.initiatedBy,
    created_by_auth_user_id: refund.createdBy ?? null,
    reason: refund.reason,
  };
  if (method === "offchain") {
    const refused = checkOffchainRefund(refund.cause, refund.destinationAddress);
    if (refused) throw refused;
    const created = await tx.refund.create({ data: { ...common, network_fee_payer: "shop" }, select: { id: true } });
    return created.id;
  }
  const { gross, networkFee } = refund.sats;
  const payer = await refundFeePayer(tx, refund.cause);
  if (payer === "user" && gross <= networkFee) {
    throw new ApiError(
      409,
      "refund_below_network_fee",
      `Le montant à rembourser (${gross} sats) ne couvre pas les frais réseau (${networkFee} sats), à la charge de l'utilisateur pour ce motif.`,
      undefined,
      { details: { refundSats: gross.toString(), networkFeeSats: networkFee.toString() } },
    );
  }
  const created = await tx.refund.create({
    data: {
      ...common,
      amount_sats: payer === "user" ? gross - networkFee : gross,
      network_fee_sats: networkFee,
      network_fee_payer: payer,
      destination_address: refund.destinationAddress ?? null,
    },
    select: { id: true },
  });
  return created.id;
}



/** Écrit un remboursement qui annule toutes les lignes encore actives et passe la facture à remboursée. */
export async function writeWholeCancellation(tx: Tx, orderId: string, refund: Omit<RefundWrite, "kind">) {
  const id = await writeRefund(tx, orderId, { ...refund, kind: "cancellation" });
  await tx.orderLine.updateMany({ where: { order_id: orderId, refund_id: null }, data: { refund_id: id } });
  // refunded_at est posé par la base
  await tx.order.update({ where: { id: orderId }, data: { status: "refunded" } });
  return id;
}



/**
 * Annule des machines d'une commande payée (utilisateur qui renonce, ou admin) : sats bruts au prorata
 * de ce qui a été payé (refund_prorata_sats, arrondi au sat le plus proche sur le cumul), frais réseau
 * selon le motif. Toutes les machines annulées : la commande passe à remboursée. L'excédent de paiement
 * éventuel ne part jamais avec l'annulation, quelle qu'en soit la cause (décision Hugo 2026-10-09) : il
 * reste « à traiter » et l'admin le rembourse ou le classe sans suite. Appelée sous verrou de la facture.
 */
export async function cancelOrderLines(
  tx: Tx,
  orderId: string,
  lineIds: readonly string[] | undefined,
  refund: Omit<RefundWrite, "kind" | "amount" | "sats"> & { networkFeeSats: bigint },
) {
  const active = await tx.orderLine.findMany({ where: { order_id: orderId, refund_id: null }, select: { id: true, amount: true } });
  const { refundableCents } = await refundState(tx, orderId);
  const plan = planLineCancellation(active, lineIds, refundableCents);
  if (plan instanceof ApiError) throw plan;
  const { networkFeeSats, ...rest } = refund;
  const refundId = await writeRefund(tx, orderId, {
    ...rest,
    kind: "cancellation",
    amount: plan.amount,
    sats: { gross: await prorataSats(tx, orderId, plan.amount), networkFee: networkFeeSats },
  });
  await tx.orderLine.updateMany({ where: { id: { in: plan.lineIds }, order_id: orderId }, data: { refund_id: refundId } });
  if (!plan.whole) return;
  // refunded_at est posé par la base
  await tx.order.update({ where: { id: orderId }, data: { status: "refunded" } });
}



/**
 * Sats bruts d'un remboursement partiel de `amount` centimes d'une facture Bitcoin payée (refund_prorata_sats,
 * arrondi au sat le plus proche sur le cumul) ; 0 pour une vente hors chaîne (rien en sats : writeRefund l'ignore).
 */
export async function prorataSats(tx: Tx, orderId: string, amount: bigint): Promise<bigint> {
  const [{ sats }] = await tx.$queryRaw<{ sats: bigint | null }[]>`
    SELECT "refund_prorata_sats"(${orderId}::uuid, ${amount}) AS "sats"`;
  return sats ?? 0n;
}



/**
 * Renoncement de l'utilisateur à une commande payée (des machines ou toute la facture), tant que le
 * lot est au plus en Précommande : remboursement au prorata de ce qui a été payé, sans déduction, frais
 * réseau à la charge de la boutique (motif user_renounce, refund_cause_fee_payer). Sérialisé avec les
 * transitions du lot par la base (Refund_user_renounce_window, sous verrou du lot) : un passage à Commande
 * en cours validé avant fait échouer le renoncement. Il compte avec les abandons (délai, blocage).
 */
export async function renounceOrder(userId: string, orderId: string, input: z.output<typeof renounceInput>) {
  const fee = await getPaymentService().estimateRefundNetworkFeeSats();
  await getDb().$transaction(async (tx) => {
    const b = await lockOwnOrder(tx, userId, orderId);
    const refused = checkUserRenounce(b, b.batchKind);
    if (refused) throw refused;
    await cancelOrderLines(tx, orderId, input.lineIds, {
      cause: "user_renounce",
      networkFeeSats: fee,
      initiatedBy: "user",
      reason: "Renoncement de l'utilisateur",
    });
  });
  return getOrder(userId, orderId);
}
