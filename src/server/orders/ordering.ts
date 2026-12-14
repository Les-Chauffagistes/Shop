import type { BatchKind, BatchStatus } from "../../../prisma/generated/client";
import { batchNotFound } from "../batches";
import { getDb } from "../db";
import { checkOrderCreation, displayStatus, ORDER_STATUS_LABELS, type OrderingContext } from "../order-rules";
import type { Db } from "../types";

// ─── Contexte de commande d'un lot pour l'utilisateur ───

type ContextRow = {
  kind: BatchKind;
  status: BatchStatus;
  accepts: boolean;
  priority_ends_at: Date | null;
  machines_left: number | null;
  live_order_id: string | null;
  blocked_at: Date | null;
  block_ends_at: Date | null;
  cooldown_ends_at: Date | null;
  available: number;
  max_lines: number;
  now: Date;
};



/** Contexte de commande (fonctions SQL de la base, source unique des règles) ; null si le lot n'existe pas. */
export async function loadOrderingContext(db: Db, batchId: string, userId: string): Promise<OrderingContext | null> {
  const [r] = await db.$queryRaw<ContextRow[]>`
    SELECT b."kind"::text AS "kind", b."status"::text AS "status",
      coalesce("batch_accepts_orders"(b."status"), false) AS "accepts",
      "batch_priority_ends_at"(b."id") AS "priority_ends_at",
      "order_priority_machines_left"(b."id", ${userId}::uuid) AS "machines_left",
      (SELECT o."id" FROM "Order" o
        WHERE o."user_id" = ${userId}::uuid AND o."batch_id" = b."id"
          AND o."status" = 'pending_payment' AND o."expires_at" > now()
        ORDER BY o."created_at" DESC LIMIT 1) AS "live_order_id",
      bl."blocked_at", bl."ends_at" AS "block_ends_at",
      "user_batch_cooldown_ends_at"(b."id", ${userId}::uuid) AS "cooldown_ends_at",
      "batch_available_stock"(b."id") AS "available",
      (SELECT "order_max_lines" FROM "shop_settings"()) AS "max_lines",
      now() AS "now"
    FROM "Batch" b
    LEFT JOIN LATERAL "user_batch_block"(b."id", ${userId}::uuid) bl ON true
    WHERE b."id" = ${batchId}::uuid`;
  if (!r) return null;
  return {
    batchKind: r.kind,
    batchStatus: r.status,
    acceptsOrders: r.accepts,
    priorityEndsAt: r.priority_ends_at,
    machinesLeft: r.machines_left,
    liveOrderId: r.live_order_id,
    blockedAt: r.blocked_at,
    blockEndsAt: r.block_ends_at,
    cooldownEndsAt: r.cooldown_ends_at,
    available: r.available,
    maxLines: r.max_lines,
    now: r.now,
  };
}



/**
 * Ce que l'utilisateur peut faire sur un lot maintenant (pour afficher les messages avant l'envoi :
 * priorité, délai, blocage, facture en cours, stock). L'UI n'empêche rien : `POST /api/orders` tranche.
 */
export async function getOrderingStatus(userId: string, batchId: string) {
  const db = getDb();
  const ctx = await loadOrderingContext(db, batchId, userId);
  if (!ctx || ctx.batchStatus === "draft") throw batchNotFound();
  const wishlists = await db.wishlist.findMany({
    where: {
      user_id: userId,
      batch_id: batchId,
      cancelled_at: null,
      order_lines: { none: { refund_id: null, order: { status: "paid" } } },
    },
    select: { id: true },
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
  });
  const refusal = checkOrderCreation(ctx, 1);
  const mine = await db.order.findMany({
    where: { user_id: userId, batch_id: batchId },
    select: { id: true, status: true, expires_at: true, created_at: true },
    orderBy: [{ created_at: "desc" }, { id: "desc" }],
  });
  const { email } = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  return {
    batchId,
    batchKind: ctx.batchKind,
    batchStatus: ctx.batchStatus,
    acceptsOrders: ctx.acceptsOrders,
    /** Fin de la journée de priorité (null : pas de priorité sur ce lot) */
    priorityEndsAt: ctx.priorityEndsAt?.toISOString() ?? null,
    /** Machines encore permises en priorité ; null hors journée de priorité */
    priorityMachinesLeft: ctx.machinesLeft,
    /** Facture en attente encore vivante sur ce lot */
    pendingOrderId: ctx.liveOrderId,
    /** Blocage en cours (abandons et renoncements) : début et levée automatique ; null : pas bloqué */
    blockedAt: ctx.blockedAt?.toISOString() ?? null,
    blockEndsAt: ctx.blockEndsAt?.toISOString() ?? null,
    cooldownEndsAt: ctx.cooldownEndsAt?.toISOString() ?? null,
    availableQuantity: Math.max(0, ctx.available),
    maxMachinesPerOrder: ctx.maxLines,
    /** Manifestations d'intérêt actives non converties, à reprendre dans une facture (`lines[].wishlistId`) */
    wishlistIds: wishlists.map((w) => w.id),
    /** Factures de l'utilisateur sur ce lot, la plus récente d'abord : de quoi lier « Mes commandes » vers la bonne facture */
    orders: mine.map((o) => {
      const status = displayStatus(o.status, o.expires_at, ctx.now);
      return { id: o.id, status, statusLabel: ORDER_STATUS_LABELS[status], createdAt: o.created_at.toISOString() };
    }),
    /** E-mail du profil, pour préremplir `contactEmail` (null : à saisir, obligatoire) */
    profileEmail: email,
    /** Refus qu'aurait une facture d'une machine maintenant (null : rien ne s'y oppose a priori) */
    refusal: refusal ? { code: refusal.code, message: refusal.message, details: refusal.extra.details ?? null } : null,
  };
}
