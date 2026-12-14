import { z } from "zod";
import { byCodeUnit } from "@/lib/sort";
import { machines } from "../../lib/plural";
import { BatchKind } from "../../../prisma/generated/client";
import { authUserIdToDb } from "../auth";
import { getDb } from "../db";
import { ApiError, pgFailureOf } from "../errors";
import type { Tx, Actor } from "../types";
import { batchNotFound } from "./shared";
import { restockInput, transferInput } from "./inputs";
import { loadFacts } from "./facts";
import { getBatch, restockDto } from "./read";
import { touchBatch } from "./write";

// ─── Réassort et transfert vers le stock ───

const notStockBatch = () =>
  new ApiError(409, "not_stock_batch", "Seul un lot de stock se réassortit : une palette reçoit les machines de sa quantité.");



/**
 * Réassort d'un lot de stock (en vente ou en pause) : une ligne au journal StockRestock, la base crée `quantity`
 * machines attendues dans le lot (StockRestock_generate_machines), à recevoir et contrôler comme les autres avant
 * d'être vendables. Sous verrou du lot ; change `updatedAt` du lot.
 */
export async function restockBatch(batchId: string, input: z.output<typeof restockInput>, actor: Actor) {
  await getDb().$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ kind: BatchKind; model_id: string }[]>`
      SELECT "kind"::text AS "kind", "model_id" FROM "Batch" WHERE "id" = ${batchId}::uuid FOR UPDATE`;
    if (!row) throw batchNotFound();
    if (row.kind !== "stock") throw notStockBatch();
    await tx.stockRestock.create({
      data: {
        batch_id: batchId,
        model_id: row.model_id,
        quantity: input.quantity,
        purchase_price: input.purchasePrice,
        note: input.note ?? null,
        created_by_auth_user_id: authUserIdToDb(actor.authUserId),
      },
    });
    await touchBatch(tx, batchId);
  });
  return getBatch(batchId);
}



/** Réassorts d'un lot de stock, du plus ancien au plus récent ; `[]` pour une palette. */
export async function listRestocks(batchId: string) {
  const db = getDb();
  if ((await db.batch.count({ where: { id: batchId } })) === 0) throw batchNotFound();
  const rows = await db.stockRestock.findMany({
    where: { batch_id: batchId },
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
    include: { _count: { select: { machines: true } } },
  });
  return { items: rows.map(restockDto) };
}



/**
 * Lot de stock du modèle, créé en pause s'il n'existe pas encore : règle unique en base (stock_batch_of, partagée
 * avec la clôture d'une palette), création journalisée au nom de l'acteur.
 */
async function stockBatchOf(tx: Tx, modelId: string, actor: Actor, origin: string): Promise<string> {
  const note = `Créé par un transfert depuis le lot ${origin}`;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "stock_batch_of"(${modelId}::uuid, ${authUserIdToDb(actor.authUserId)}, ${note}) AS "id"`;
  return row.id;
}



/**
 * Transfert de machines d'une palette vers le lot de stock de son modèle (motif `admin`), à tout statut de la
 * palette sauf annulée (avant la clôture : invendus ; après : machine retournée). Le lot de stock est créé en pause
 * s'il n'existe pas. Règles de la base (MachineTransfer_apply), seule source : machine de la palette, en main ou
 * retournée, machine d'aucune ligne non remboursée ; la palette garde de quoi servir ses commandes payées et réservées
 * (Batch_stock au COMMIT : `409 transfer_exceeds_capacity`). Verrous : machines (par id), puis lots (par id).
 * Renvoie la palette à jour.
 */
export async function transferToStock(batchId: string, input: z.output<typeof transferInput>, actor: Actor) {
  try {
    await getDb().$transaction(async (tx) => {
      const ids = [...input.machineIds].sort(byCodeUnit);
      const locked = await tx.$queryRaw<{ id: string; batch_id: string }[]>`
        SELECT "id", "batch_id" FROM "Machine" WHERE "id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR NO KEY UPDATE`;
      const batch = await tx.batch.findUnique({ where: { id: batchId }, select: { kind: true, model_id: true, name: true } });
      if (!batch) throw batchNotFound();
      if (batch.kind !== "wholesale") {
        throw new ApiError(409, "transfer_from_stock", "Les machines d'un lot de stock y restent : seule une palette transfère ses machines vers le stock.");
      }
      if (locked.length !== ids.length || locked.some((m) => m.batch_id !== batchId)) {
        throw new ApiError(
          409,
          "machine_not_in_batch",
          "Une des machines choisies n'appartient pas (ou plus) à ce lot : rechargez la page.",
        );
      }
      const stockId = await stockBatchOf(tx, batch.model_id, actor, batch.name);
      await tx.machineTransfer.createMany({
        data: ids.map((machineId) => ({
          machine_id: machineId,
          from_batch_id: batchId,
          to_batch_id: stockId,
          reason: "admin" as const,
          note: input.note ?? null,
          changed_by_auth_user_id: authUserIdToDb(actor.authUserId),
        })),
      });
      for (const id of [batchId, stockId].sort(byCodeUnit)) await touchBatch(tx, id);
    });
  } catch (error) {
    if (pgFailureOf(error)?.constraint === "Batch_stock") {
      const { counters } = (await loadFacts(getDb(), [batchId])).get(batchId)!;
      throw new ApiError(
        409,
        "transfer_exceeds_capacity",
        `La palette doit garder de quoi servir ses commandes (${machines(counters.orderedMachines)} payées ou réservées, ${counters.capacity} place(s) aujourd'hui) : transférez moins de machines.`,
        undefined,
        { details: { orderedMachines: counters.orderedMachines, capacity: counters.capacity } },
      );
    }
    throw error;
  }
  return getBatch(batchId);
}
