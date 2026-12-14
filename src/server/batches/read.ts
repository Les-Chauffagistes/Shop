import { z } from "zod";
import { BatchKind, BatchStatus, Prisma } from "../../../prisma/generated/client";
import { availableTransitions, BATCH_KIND_LABELS, batchStatusLabel, EDITABLE_FIELDS } from "../batch-status";
import { getDb } from "../db";
import { bigintToJson } from "../http";
import type { Db } from "../types";
import { batchNotFound } from "./shared";
import { batchListQuery } from "./inputs";
import { loadFacts, usageByOptionValue, loadMenus, wishlistInterest, type FactsEntry } from "./facts";

// ─── Sorties ───

const batchInclude = { model: { select: { id: true, name: true } } } satisfies Prisma.BatchInclude;


type BatchRow = Prisma.BatchGetPayload<{ include: typeof batchInclude }>;



function batchSummaryDto(batch: BatchRow, { facts, counters, updatedAt, priorityEndsAt }: FactsEntry) {
  return {
    id: batch.id,
    name: batch.name,
    /** wholesale (palette) ou stock (lot de stock du modèle), immuable */
    kind: batch.kind,
    kindLabel: BATCH_KIND_LABELS[batch.kind],
    status: batch.status,
    /** Libellé du statut ; lot de stock en brouillon : « En pause » */
    statusLabel: batchStatusLabel(batch.kind, batch.status),
    model: batch.model,
    quantity: batch.quantity,
    purchasePrice: bigintToJson(batch.purchase_price),
    resaleUnitPrice: bigintToJson(batch.resale_unit_price),
    createdAt: batch.created_at.toISOString(),
    updatedAt,
    /** Fin de la journée de priorité (null : aucune) */
    priorityEndsAt,
    counters,
    transitions: availableTransitions(facts),
  };
}



/** Nombre de lots par statut (tous les statuts, 0 compris), filtré par modèle et par type s'ils sont donnés. */
async function countByStatus(db: Db, modelId?: string, kind?: BatchKind): Promise<Record<BatchStatus, number>> {
  const groups = await db.batch.groupBy({
    by: ["status"],
    where: { ...(modelId ? { model_id: modelId } : {}), ...(kind ? { kind } : {}) },
    _count: { _all: true },
  });
  const counts = Object.fromEntries(Object.values(BatchStatus).map((s) => [s, 0])) as Record<BatchStatus, number>;
  for (const g of groups) counts[g.status] = g._count._all;
  return counts;
}



export async function listBatches(query: z.output<typeof batchListQuery>) {
  const db = getDb();
  const where: Prisma.BatchWhereInput = {
    ...(query.status.length > 0 ? { status: { in: query.status } } : {}),
    ...(query.modelId ? { model_id: query.modelId } : {}),
    ...(query.kind ? { kind: query.kind } : {}),
  };
  const [total, batches, statusCounts] = await Promise.all([
    db.batch.count({ where }),
    db.batch.findMany({
      where,
      include: batchInclude,
      orderBy: [{ updated_at: "desc" }, { id: "asc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    countByStatus(db, query.modelId, query.kind),
  ]);
  const facts = await loadFacts(db, batches.map((b) => b.id));
  return {
    items: batches.map((b) => batchSummaryDto(b, facts.get(b.id)!)),
    total,
    page: query.page,
    pageSize: query.pageSize,
    /** Lots par statut, sans le filtre `status` (compteurs des filtres de l'UI) */
    statusCounts,
  };
}



/** Disponibilité d'une valeur sur le lot. */
type Availability = "offered" | "withdrawn" | "not_offered";



export async function getBatch(batchId: string, db: Db = getDb()) {
  const batch = await db.batch.findUnique({
    where: { id: batchId },
    include: {
      model: {
        include: {
          options: {
            include: { values: { orderBy: [{ position: "asc" }, { label: "asc" }] } },
            orderBy: [{ position: "asc" }, { title: "asc" }],
          },
        },
      },
      option_values: true,
      status_transitions: { orderBy: { created_at: "asc" } },
      restocks: { orderBy: [{ created_at: "asc" }, { id: "asc" }], include: { _count: { select: { machines: true } } } },
      transfers_out: { orderBy: [{ created_at: "asc" }, { id: "asc" }], include: transferInclude },
      transfers_in: { orderBy: [{ created_at: "asc" }, { id: "asc" }], include: transferInclude },
    },
  });
  if (!batch) throw batchNotFound();
  const [facts, usage, menus, interest] = await Promise.all([
    loadFacts(db, [batchId]),
    usageByOptionValue(db, batchId),
    loadMenus(db, batchId),
    wishlistInterest(db, batchId),
  ]);
  const f = facts.get(batchId)!;
  const settings = new Map(batch.option_values.map((s) => [s.option_value_id, s]));
  const menuById = new Map(menus.map((m) => [m.optionId, m]));
  const { model } = batch;
  const draft = batch.status === "draft";
  // Proposer une valeur après coup : lot publié qui accepte encore des configurations
  const canOffer = !["draft", "closed", "cancelled"].includes(batch.status);

  return {
    ...batchSummaryDto({ ...batch, model: { id: model.id, name: model.name } }, f),
    model: { id: model.id, name: model.name, hashrate: bigintToJson(model.hashrate), hashboardQtt: model.hashboard_qtt },
    editableFields: EDITABLE_FIELDS[batch.kind][batch.status],
    /** Menus applicables au lot : tous ceux du modèle en brouillon, l'instantané de publication ensuite */
    options: model.options
      .filter((option) => menuById.has(option.id))
      .map((option) => ({
        id: option.id,
        kind: option.kind,
        title: option.title,
        description: option.description,
        position: option.position,
        /** Menu masqué : la valeur par défaut s'applique d'office */
        hidden: menuById.get(option.id)!.hidden,
        /** Choix (hors défaut) des wishlists actives : ramenés au défaut si le menu est masqué */
        wishlistChoices: interest.choicesByMenu.get(option.id) ?? 0,
        values: option.values.map((value) => {
          const s = settings.get(value.id);
          let availability: Availability = draft ? "offered" : "not_offered";
          if (s) availability = s.enabled ? "offered" : "withdrawn";
          const priceOverride = s?.price_override ?? null;
          return {
            id: value.id,
            label: value.label,
            isDefault: value.is_default,
            position: value.position,
            price: bigintToJson(value.price),
            availability,
            enabled: availability === "offered",
            /** Valeur ajoutée au catalogue après la publication : « Proposer sur ce lot » possible */
            canOffer: availability === "not_offered" && canOffer,
            priceOverride: bigintToJson(priceOverride),
            effectivePrice: bigintToJson(priceOverride ?? value.price),
            maxQty: s?.max_qty ?? null,
            /** Lignes payées ou réservées ayant choisi cette valeur (défaut compris) */
            used: usage.get(value.id) ?? 0,
            /** Manifestations d'intérêt actives ayant choisi cette valeur (défaut compris) : machines et utilisateurs distincts */
            interest: interest.byValue.get(value.id) ?? { machines: 0, users: 0 },
          };
        }),
      })),
    history: batch.status_transitions.map((t) => ({
      id: t.id,
      from: t.from_status,
      to: t.to_status,
      note: t.note,
      changedBy: t.changed_by_auth_user_id.toString(),
      createdAt: t.created_at.toISOString(),
    })),
    /** Lot de stock : ses réassorts, du plus ancien au plus récent ([] pour une palette) */
    restocks: batch.restocks.map(restockDto),
    /** Transferts de machines : sortants (palette → stock) puis entrants (stock), chacun du plus ancien au plus récent */
    transfers: [...batch.transfers_out, ...batch.transfers_in].map(transferDto),
  };
}



const transferInclude = {
  from_batch: { select: { id: true, name: true } },
  to_batch: { select: { id: true, name: true } },
  machine: { select: { serial: true } },
} satisfies Prisma.MachineTransferInclude;



type TransferRow = Prisma.MachineTransferGetPayload<{ include: typeof transferInclude }>;


type RestockRow = Prisma.StockRestockGetPayload<{ include: { _count: { select: { machines: true } } } }>;



export function restockDto(r: RestockRow) {
  return {
    id: r.id,
    quantity: r.quantity,
    /** Prix d'achat total du réassort, centimes */
    purchasePrice: bigintToJson(r.purchase_price),
    note: r.note,
    /** Machines créées par le réassort (attendues, puis reçues et contrôlées comme les autres) */
    machines: r._count.machines,
    createdBy: r.created_by_auth_user_id.toString(),
    createdAt: r.created_at.toISOString(),
  };
}



function transferDto(t: TransferRow) {
  return {
    id: t.id,
    machineId: t.machine_id,
    serial: t.machine.serial,
    from: t.from_batch,
    to: t.to_batch,
    /** batch_closed : clôture de la palette ; admin : décision de l'admin */
    reason: t.reason,
    note: t.note,
    changedBy: t.changed_by_auth_user_id.toString(),
    createdAt: t.created_at.toISOString(),
  };
}



export type BatchDetail = Awaited<ReturnType<typeof getBatch>>;
