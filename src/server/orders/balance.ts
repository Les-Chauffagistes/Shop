import type { BatchKind, BatchStatus, OrderStatus, PaymentMethod } from "../../../prisma/generated/client";
import { type PaymentBalance } from "../order-rules";
import type { Db } from "../types";
import { orderNotFound } from "./shared";

type BalanceRow = {
  order_id: string;
  status: OrderStatus;
  expires_at: Date;
  total_amount: bigint;
  payment_method: PaymentMethod;
  expected_sats: bigint | null;
  received_sats: bigint;
  received_cents: bigint;
  refunded_cents: bigint;
  unsent_refund_cents: bigint;
  offchain_refund_unsent: boolean;
  refunded_sats: bigint;
  outstanding_sats: bigint;
  refund_due_sats: bigint;
  unsettled_sats: bigint;
  dismissed_sats: bigint;
  surplus_left_sats: bigint;
  paid_after_refund_sats: bigint;
  awaiting_decision: boolean;
  awaiting_user_decision: boolean;
  needs_admin_decision: boolean;
  needs_admin_attention: boolean;
  full_payment_hold: FullPaymentHold | null;
  user_refund_allowed: boolean;
  refund_address_missing: boolean;
  overpayment_unrefunded: boolean;
  fits_stock: boolean | null;
  user_renounce_allowed: boolean;
  abandoned_at: Date | null;
  batch_open: boolean;
  batch_public: boolean;
  batch_kind: BatchKind;
  status_at_creation: BatchStatus | null;
  now: Date;
};



/** Facture dont tout est payé mais pas acceptée (vue order_payment_balance.full_payment_hold) */
type FullPaymentHold = "settling" | "no_room" | "batch_closed";



export type OrderBalance = PaymentBalance & {
  /** Vente hors chaîne : centimes encaissés, remboursés (envoyés ou non) et décidés mais pas encore rendus */
  receivedCents: bigint;
  refundedCents: bigint;
  unsentRefundCents: bigint;
  outstandingSats: bigint;
  surplusLeftSats: bigint;
  paidAfterRefundSats: bigint;
  needsAdminAttention: boolean;
  fullPaymentHold: FullPaymentHold | null;
  abandonedAt: Date | null;
  batchPublic: boolean;
  batchKind: BatchKind;
  statusAtCreation: BatchStatus | null;
};



/**
 * Solde de paiement (vue order_payment_balance) et règles du lot, pour des factures. `lock` :
 * verrouille d'abord les factures (FOR NO KEY UPDATE, comme Payment_apply et Refund_partial_payment_allowed)
 * pour décider sur un solde que personne ne modifie avant le COMMIT.
 */
export async function loadBalances(db: Db, ids: string[], { lock = false } = {}): Promise<Map<string, OrderBalance>> {
  if (ids.length === 0) return new Map();
  if (lock) await db.$queryRaw`SELECT 1 FROM "Order" WHERE "id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR NO KEY UPDATE`;
  const rows = await db.$queryRaw<BalanceRow[]>`
    SELECT pb."order_id", pb."status"::text AS "status", o."expires_at", o."total_amount",
      pb."payment_method"::text AS "payment_method", pb."received_cents", pb."refunded_cents", pb."unsent_refund_cents",
      pb."offchain_refund_unsent", pb."expected_sats", pb."received_sats", pb."refunded_sats", pb."outstanding_sats", pb."refund_due_sats",
      pb."unsettled_sats", pb."dismissed_sats", pb."surplus_left_sats", pb."paid_after_refund_sats", pb."awaiting_decision", pb."awaiting_user_decision", pb."needs_admin_decision",
      pb."needs_admin_attention", pb."full_payment_hold"::text AS "full_payment_hold", pb."user_refund_allowed", pb."refund_address_missing", pb."overpayment_unrefunded",
      pb."fits_stock", pb."user_renounce_allowed", pb."abandoned_at",
      coalesce("batch_accepts_orders"(b."status"), false) AS "batch_open",
      coalesce("batch_is_public"(b."status"), false) AS "batch_public",
      b."kind"::text AS "batch_kind",
      (SELECT t."to_status"::text FROM "BatchStatusTransition" t
        WHERE t."batch_id" = o."batch_id" AND t."created_at" <= o."created_at"
        ORDER BY t."created_at" DESC, t."id" DESC LIMIT 1) AS "status_at_creation",
      now() AS "now"
    FROM "order_payment_balance" pb
    JOIN "Order" o ON o."id" = pb."order_id"
    JOIN "Batch" b ON b."id" = o."batch_id"
    WHERE pb."order_id" = ANY(${ids}::uuid[])`;
  return new Map(
    rows.map((r) => [
      r.order_id,
      {
        status: r.status,
        expiresAt: r.expires_at,
        totalAmount: r.total_amount,
        paymentMethod: r.payment_method,
        expectedSats: r.expected_sats,
        receivedSats: r.received_sats,
        receivedCents: r.received_cents,
        refundedCents: r.refunded_cents,
        unsentRefundCents: r.unsent_refund_cents,
        offchainRefundUnsent: r.offchain_refund_unsent,
        refundedSats: r.refunded_sats,
        outstandingSats: r.outstanding_sats,
        refundDueSats: r.refund_due_sats,
        unsettledSats: r.unsettled_sats,
        dismissedSats: r.dismissed_sats,
        surplusLeftSats: r.surplus_left_sats,
        paidAfterRefundSats: r.paid_after_refund_sats,
        batchOpen: r.batch_open,
        awaitingDecision: r.awaiting_decision,
        awaitingUserDecision: r.awaiting_user_decision,
        needsAdminDecision: r.needs_admin_decision,
        needsAdminAttention: r.needs_admin_attention,
        fullPaymentHold: r.full_payment_hold,
        userRefundAllowed: r.user_refund_allowed,
        refundAddressMissing: r.refund_address_missing,
        overpaymentUnrefunded: r.overpayment_unrefunded,
        fitsStock: r.fits_stock,
        userRenounceAllowed: r.user_renounce_allowed,
        abandonedAt: r.abandoned_at,
        batchPublic: r.batch_public,
        batchKind: r.batch_kind,
        statusAtCreation: r.status_at_creation,
        now: r.now,
      },
    ]),
  );
}



export async function loadBalance(db: Db, orderId: string, options?: { lock?: boolean }): Promise<OrderBalance> {
  const balance = (await loadBalances(db, [orderId], options)).get(orderId);
  if (!balance) throw orderNotFound();
  return balance;
}
