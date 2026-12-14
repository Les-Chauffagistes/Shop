import { REFUND_CAUSE_LABELS } from "../order-rules";
import { byCodeUnit } from "@/lib/sort";
import { type RefundCause } from "../../../prisma/generated/client";
import { machines as machinesLabel, plural } from "../../lib/plural";
import { authUserIdToDb } from "../auth";
import { getDb } from "../db";
import { ApiError, type JsonValue } from "../errors";
import { cancelOrderLines } from "../orders";
import { getPaymentService } from "../payment-service";
import type { Tx, Actor } from "../types";
import { BULK } from "./shared";

// ─── Machines en moins : remboursement des lignes payées en trop ───

type Refundable = { lineId: string; orderId: string; batchId: string; paidAt: string | null; contactEmail: string | null; amount: string };


type Shortage = { batchId: string; refunds: Refundable[]; missing: number; pendingOrders: number; pendingToCancel: string[]; coverable: boolean };



/** Lot qui manque de machines après l'écriture courante (non validée) : lève l'annulation de la transaction. */
class ShortageFound extends Error {
  constructor(readonly shortages: Shortage[]) {
    super("machine shortage");
  }
}



/**
 * Lots où l'écriture en cours laisse plus de lignes payées et réservées que de places (batch_available_stock < 0) :
 * les lignes à rembourser sont les premières de batch_surplus_lines (lignes à servir avant les lignes déjà servies, la plus récente d'abord dans chaque groupe), celles qui rendent une place (`frees_place`), autant que de places
 * manquantes. `missing` > 0 : les lignes payées ne suffisent pas, des factures en attente occupent les places.
 */
async function findShortages(tx: Tx, batchIds: readonly string[]): Promise<Shortage[]> {
  const deficits = await tx.$queryRaw<{ batch_id: string; available: number }[]>`
    SELECT b AS "batch_id", "batch_available_stock"(b) AS "available" FROM unnest(${[...batchIds]}::uuid[]) b ORDER BY b`;
  const shortages: Shortage[] = [];
  for (const { batch_id: batchId, available } of deficits) {
    if (available >= 0) continue;
    const deficit = -available;
    const lines = await tx.$queryRaw<
      { line_id: string; order_id: string; paid_at: Date | null; contact_email: string | null; amount: bigint }[]
    >`
      SELECT s."line_id", s."order_id", s."paid_at", o."contact_email", l."amount"
      FROM "batch_surplus_lines"(${batchId}::uuid) s
      JOIN "Order" o ON o."id" = s."order_id"
      JOIN "OrderLine" l ON l."id" = s."line_id"
      WHERE s."frees_place"
      ORDER BY s."rank" DESC
      LIMIT ${deficit}`;
    const [{ pending }] = await tx.$queryRaw<{ pending: number }[]>`
      SELECT count(*)::int AS "pending" FROM "Order" o
      WHERE o."batch_id" = ${batchId}::uuid AND o."status" = 'pending_payment' AND "order_holds_stock"(o."status", o."expires_at")`;
    // Factures en attente à annuler pour combler `missing` (la plus récente d'abord), jusqu'à couvrir le manque.
    // Une facture qui a reçu un versement ne s'annule pas (order_cancel_paid) : elle garde sa place jusqu'à l'expiration.
    const holders = await tx.$queryRaw<{ id: string; lines: number }[]>`
      SELECT o."id", (SELECT count(*)::int FROM "OrderLine" l WHERE l."order_id" = o."id") AS "lines"
      FROM "Order" o
      WHERE o."batch_id" = ${batchId}::uuid AND o."status" = 'pending_payment' AND "order_holds_stock"(o."status", o."expires_at")
        AND o."received_sats" = 0
      ORDER BY o."created_at" DESC, o."id" DESC`;
    const pendingToCancel: string[] = [];
    let covered = 0;
    for (let i = 0; covered < deficit - lines.length && i < holders.length; i++) {
      pendingToCancel.push(holders[i].id);
      covered += holders[i].lines;
    }
    shortages.push({
      batchId,
      refunds: lines.map((l) => ({
        lineId: l.line_id,
        orderId: l.order_id,
        batchId,
        paidAt: l.paid_at?.toISOString() ?? null,
        contactEmail: l.contact_email,
        amount: l.amount.toString(),
      })),
      missing: deficit - lines.length,
      pendingOrders: pending,
      pendingToCancel,
      coverable: covered >= deficit - lines.length,
    });
  }
  return shortages;
}



function shortageError(shortages: Shortage[]): ApiError {
  const refunds = shortages.flatMap((s) => s.refunds);
  const detailRefunds = refunds as unknown as JsonValue[];
  const missing = shortages.reduce((sum, s) => sum + s.missing, 0);
  if (missing > 0) {
    const pendingOrders = shortages.reduce((sum, s) => sum + s.pendingOrders, 0);
    return new ApiError(
      409,
      "machine_shortage_reserved",
      `Il manquerait ${machinesLabel(missing)} : ${plural(pendingOrders, "facture en attente de paiement occupe", "factures en attente de paiement occupent")} les dernières places du lot. Attendez la fin de leur réservation (30 minutes au plus), puis recommencez.`,
      undefined,
      { details: { pendingOrders, refunds: detailRefunds } },
    );
  }
  const who =
    refunds.length === 1
      ? "la commande payée la plus récente sera remboursée pour une machine"
      : `les ${refunds.length} machines payées les plus récentes seront remboursées`;
  return new ApiError(
    409,
    "machine_shortage",
    `Il n'y a plus assez de machines pour toutes les commandes payées du lot : ${who} (frais à la charge de la boutique). Confirmez pour continuer.`,
    undefined,
    { details: { refunds: detailRefunds } },
  );
}



/** Facture en attente annulée pour libérer une place (cause `admin` : jamais un abandon du client). */
type CancelledOrder = { orderId: string; cause: "admin" };



const REFUND_REASONS: Partial<Record<RefundCause, string>> = {
  shop_defective_machine: "Machine défectueuse : la boutique rembourse cette machine (frais à sa charge).",
  shop_stock: "Machine indisponible (manquante ou perdue) : la boutique rembourse cette machine (frais à sa charge).",
};



const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set([...a, ...b]).size === a.length;



/**
 * Exécute `write` (qui renvoie les lots touchés) dans une transaction et vérifie avant le COMMIT qu'aucun lot ne
 * manque de machines. Manque sans confirmation : `409 machine_shortage` (rien n'est écrit). Confirmation exacte
 * (`confirm` = lignes annoncées) : nouvelle transaction qui verrouille d'abord les factures, annule ces lignes
 * (cancelOrderLines, motif `cause`, frais boutique), puis rejoue `write` (`refunded` : lignes remboursées, pour ne
 * rien attribuer à l'une d'elles). Renvoie les lignes remboursées.
 */
export async function withSurplusRefunds(
  options: { confirm: readonly string[] | undefined; cause: RefundCause; actor: Actor; auto?: boolean },
  write: (tx: Tx, refunded: ReadonlySet<string>) => Promise<string[]>,
): Promise<{ refunds: Refundable[]; cancelledOrders: CancelledOrder[] }> {
  let plan: Refundable[] = [];
  let cancelPending: string[] = [];
  const fee = await getPaymentService().estimateRefundNetworkFeeSats();
  for (;;) {
    try {
      const cancelled = await getDb().$transaction(async (tx) => {
        if (plan.length > 0) await refundLines(tx, plan, options.cause, options.actor, fee);
        const cancelledNow = cancelPending.length > 0 ? await cancelPendingOrders(tx, cancelPending) : [];
        const batchIds = await write(tx, new Set(plan.map((p) => p.lineId)));
        const shortages = await findShortages(tx, batchIds);
        if (shortages.length > 0) throw new ShortageFound(shortages);
        return cancelledNow;
      }, BULK);
      return { refunds: plan, cancelledOrders: cancelled };
    } catch (error) {
      if (!(error instanceof ShortageFound)) throw error;
      ({ plan, cancelPending } = planAfterShortage(error, { plan, cancelPending }, options));
    }
  }
}



/**
 * Nouveau plan de remboursements après une pénurie constatée en base, ou refus : le plan ne change plus une fois
 * exécuté (le lot a bougé), une machine marquée automatiquement est toujours couverte, sinon l'admin doit confirmer.
 */
function planAfterShortage(
  error: ShortageFound,
  current: { plan: Refundable[]; cancelPending: string[] },
  options: { confirm: readonly string[] | undefined; auto?: boolean },
): { plan: Refundable[]; cancelPending: string[] } {
  if (current.plan.length > 0 || current.cancelPending.length > 0) {
    // Le lot a changé entre la lecture du plan et son exécution (autre paiement, autre machine) : à refaire
    throw new ApiError(409, "retry", "Le lot a changé pendant l'opération : rechargez la page et recommencez.");
  }
  const next = error.shortages.flatMap((s) => s.refunds);
  if (options.auto && error.shortages.every((s) => s.coverable)) {
    // Marquage d'une machine : jamais refusé. Les commandes payées en trop sont remboursées et les factures en
    // attente en trop annulées (cause admin, jamais un abandon), dans la même transaction.
    return { plan: next, cancelPending: error.shortages.flatMap((s) => s.pendingToCancel) };
  }
  const complete = error.shortages.every((s) => s.missing === 0);
  if (!complete || !options.confirm || !sameIds(options.confirm, next.map((r) => r.lineId))) {
    throw shortageError(error.shortages);
  }
  return { plan: next, cancelPending: [] };
}



/** Annule des factures en attente (geste de la boutique : cause admin, jamais un abandon), verrouillées d'abord par id. */
async function cancelPendingOrders(tx: Tx, orderIds: readonly string[]): Promise<CancelledOrder[]> {
  const sorted = [...orderIds].sort(byCodeUnit);
  await tx.$queryRaw`SELECT 1 FROM "Order" WHERE "id" = ANY(${sorted}::uuid[]) ORDER BY "id" FOR NO KEY UPDATE`;
  const where = { id: { in: sorted }, status: "pending_payment" as const };
  const pending = await tx.order.findMany({ where, select: { id: true }, orderBy: { id: "asc" } });
  await tx.order.updateMany({ where, data: { status: "cancelled", cancel_reason: "admin" } });
  return pending.map((o) => ({ orderId: o.id, cause: "admin" as const }));
}



/** Annule les lignes du plan, facture par facture (factures verrouillées d'abord, par id). */
async function refundLines(tx: Tx, plan: readonly Refundable[], cause: RefundCause, actor: Actor, fee: bigint) {
  const byOrder = new Map<string, string[]>();
  for (const p of plan) byOrder.set(p.orderId, [...(byOrder.get(p.orderId) ?? []), p.lineId]);
  const orderIds = [...byOrder.keys()].sort(byCodeUnit);
  await tx.$queryRaw`SELECT 1 FROM "Order" WHERE "id" = ANY(${orderIds}::uuid[]) ORDER BY "id" FOR NO KEY UPDATE`;
  for (const orderId of orderIds) {
    await cancelOrderLines(tx, orderId, byOrder.get(orderId), {
      cause,
      networkFeeSats: fee,
      initiatedBy: "admin",
      createdBy: authUserIdToDb(actor.authUserId),
      reason: REFUND_REASONS[cause] ?? REFUND_CAUSE_LABELS[cause],
    });
  }
}
