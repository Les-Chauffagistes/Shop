import { randomUUID } from "node:crypto";
import { z } from "zod";
import { batchNotFound } from "../batches";
import { type Choice, writeConfiguration } from "../configurations";
import { getDb } from "../db";
import { ApiError, pgFailureOf } from "../errors";
import { checkOrderCreation, type OrderingContext, resolveContactEmail } from "../order-rules";
import { getPaymentService } from "../payment-service";
import type { Tx } from "../types";
import { addressInput, orderInput } from "./inputs";
import { getOrder } from "./dto";
import { loadOrderingContext } from "./ordering";
import { declareUserActor } from "./refund-address";

// ─── Création ───

/** Contraintes de création dont le refus mérite d'être réexpliqué avec les dates et les nombres du domaine. */
const EXPLAINED_BY_DOMAIN: ReadonlySet<string> = new Set([
  "Order_batch_open",
  "Order_priority_window",
  "OrderLine_priority_quota",
  "Order_one_live_per_user_batch",
  "Order_abandoned_limit",
  "Order_abandoned_cooldown",
  "Order_max_lines",
  "Batch_stock",
]);



/**
 * La base a refusé une création de facture (course avec une autre transaction) : même refus, réexpliqué avec l'état
 * validé (dates, nombres) par `explain` (checkOrderCreation, ou checkManualSale côté admin) ; sinon l'erreur telle quelle.
 */
export async function rethrowCreationFailure(
  error: unknown,
  batchId: string,
  userId: string,
  explain: (ctx: OrderingContext) => ApiError | null,
): Promise<never> {
  const constraint = pgFailureOf(error)?.constraint;
  if (constraint && EXPLAINED_BY_DOMAIN.has(constraint)) {
    const ctx = await loadOrderingContext(getDb(), batchId, userId);
    const refused = ctx && explain(ctx);
    if (refused) throw refused;
  }
  throw error;
}



/** Adresse de l'utilisateur : la sienne (non archivée), ou une nouvelle (une adresse identique existante est reprise). */
export async function resolveAddress(tx: Tx, userId: string, input: z.output<typeof addressInput>): Promise<string> {
  if ("addressId" in input) {
    const found = await tx.address.findFirst({ where: { id: input.addressId, user_id: userId, archived_at: null }, select: { id: true } });
    if (!found) throw new ApiError(422, "unknown_address", "Adresse introuvable : saisissez-la de nouveau.");
    return found.id;
  }
  const data = {
    full_name: input.fullName,
    company: input.company ?? null,
    line1: input.line1,
    line2: input.line2 ?? null,
    postal_code: input.postalCode,
    city: input.city,
    country: input.country,
    phone: input.phone ?? null,
  };
  const same = await tx.address.findFirst({ where: { user_id: userId, archived_at: null, ...data }, select: { id: true } });
  if (same) return same.id;
  return (await tx.address.create({ data: { user_id: userId, ...data }, select: { id: true } })).id;
}



/** Choix des manifestations d'intérêt reprises (à l'utilisateur, sur ce lot, actives, non converties). */
async function wishlistChoices(tx: Tx, userId: string, batchId: string, ids: string[]): Promise<Map<string, Choice[]>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.wishlist.findMany({
    where: { id: { in: ids }, user_id: userId, cancelled_at: null },
    select: {
      id: true,
      batch_id: true,
      configuration: { select: { items: { select: { option_id: true, option_value_id: true } } } },
      order_lines: { where: { refund_id: null, order: { status: "paid" } }, select: { id: true }, take: 1 },
    },
  });
  if (rows.length !== ids.length) {
    throw new ApiError(404, "wishlist_not_found", "Une des manifestations d'intérêt indiquées est introuvable ou a été retirée.");
  }
  if (rows.some((w) => w.batch_id !== batchId)) {
    throw new ApiError(422, "wishlist_other_batch", "Une des manifestations d'intérêt indiquées concerne un autre lot.");
  }
  if (rows.some((w) => w.order_lines.length > 0)) {
    throw new ApiError(409, "wishlist_converted", "Une des manifestations d'intérêt indiquées est déjà devenue une commande payée.");
  }
  return new Map(
    rows.map((w) => [w.id, w.configuration.items.map((i) => ({ optionId: i.option_id, optionValueId: i.option_value_id }))]),
  );
}



/**
 * Crée une facture et toutes ses lignes dans une seule transaction (ensuite tout est figé) :
 * - verrou de l'utilisateur d'abord (FOR NO KEY UPDATE, comme Order_guard) : ses créations simultanées
 *   se suivent, et les contrôles du domaine (priorité, facture vivante, délai, blocage) lisent un état
 *   que lui seul pourrait changer ;
 * - une configuration complète par ligne, prix relus en base (writeConfiguration) ; une ligne issue
 *   d'une manifestation d'intérêt reprend ses choix et la référence (`wishlist_id`, ce qui termine la
 *   journée de priorité dès que toutes sont converties) ;
 * - e-mail de contact : celui saisi (mémorisé sur le profil s'il en diffère), sinon celui du profil ;
 * - montant attendu en sats et adresse de paiement unique fournis par le service de paiement ;
 * - stock, plafond d'options et cohérence vérifiés par la base au COMMIT (Batch_stock, Order_check).
 */
export async function createOrder(userId: string, input: z.output<typeof orderInput>) {
  const orderId = randomUUID();
  const payments = getPaymentService();
  try {
    await getDb().$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
      const ctx = await loadOrderingContext(tx, input.batchId, userId);
      if (!ctx || ctx.batchStatus === "draft") throw batchNotFound();
      const refused = checkOrderCreation(ctx, input.lines.length);
      if (refused) throw refused;
      const profile = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
      const contact = resolveContactEmail(input.contactEmail, profile.email);
      if (contact instanceof ApiError) throw contact;
      // E-mail saisi qui diffère du profil : mémorisé sur le profil (User_email_check : 422 invalid_contact_email)
      if (contact.remember) await tx.user.update({ where: { id: userId }, data: { email: contact.email } });

      const wished = await wishlistChoices(
        tx,
        userId,
        input.batchId,
        input.lines.flatMap((l) => (l.wishlistId ? [l.wishlistId] : [])),
      );
      const billingId = await resolveAddress(tx, userId, input.billingAddress);
      const shippingId = input.shippingAddress ? await resolveAddress(tx, userId, input.shippingAddress) : billingId;

      const lines: { configurationId: string; amount: bigint; wishlistId: string | null }[] = [];
      for (const line of input.lines) {
        const lineChoices = line.wishlistId ? wished.get(line.wishlistId)! : (line.choices ?? []);
        const configuration = await writeConfiguration(tx, input.batchId, lineChoices);
        lines.push({ configurationId: configuration.id, amount: configuration.amount, wishlistId: line.wishlistId ?? null });
      }
      const totalAmount = lines.reduce((sum, l) => sum + l.amount, 0n);
      const invoice = await payments.requestInvoice({ orderId, amountCents: totalAmount });

      // Adresse de remboursement : journalisée par la base avec l'acteur déclaré (Order_refund_address_log)
      await declareUserActor(tx, userId);
      await tx.order.create({
        data: {
          id: orderId,
          user_id: userId,
          batch_id: input.batchId,
          billing_address_id: billingId,
          shipping_address_id: shippingId,
          total_amount: totalAmount,
          expected_sats: invoice.expectedSats,
          payment_address: invoice.address,
          refund_address: input.refundAddress,
          contact_email: contact.email,
        },
      });
      await tx.orderLine.createMany({
        data: lines.map((l) => ({
          order_id: orderId,
          user_id: userId,
          batch_id: input.batchId,
          configuration_id: l.configurationId,
          wishlist_id: l.wishlistId,
          amount: l.amount,
        })),
      });
    });
  } catch (error) {
    await rethrowCreationFailure(error, input.batchId, userId, (ctx) => checkOrderCreation(ctx, input.lines.length));
  }
  return getOrder(userId, orderId);
}
