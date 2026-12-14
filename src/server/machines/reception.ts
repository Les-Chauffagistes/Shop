import { z } from "zod";
import { type BatchKind } from "../../../prisma/generated/client";
import { machines as machinesLabel } from "../../lib/plural";
import { authUserIdToDb } from "../auth";
import { batchNotFound } from "../batches";
import { getDb } from "../db";
import { ApiError } from "../errors";
import type { Tx, Actor } from "../types";
import { BULK, serialRequired } from "./shared";
import { receptionInput, extraMachinesInput } from "./inputs";
import { machinesByIds, getBatchMachines } from "./read";
import { lockMachines } from "./status";

// ─── Réception ───

/** Refuse les numéros déjà portés par une autre machine du modèle, en les nommant (`409 serial_taken`). */
export async function assertSerialsFree(tx: Tx, modelId: string, serials: readonly string[], exceptMachineId?: string) {
  if (serials.length === 0) return;
  const taken = await tx.machine.findMany({
    where: { model_id: modelId, serial: { in: [...serials] }, ...(exceptMachineId ? { id: { not: exceptMachineId } } : {}) },
    select: { serial: true },
  });
  if (taken.length > 0) {
    const list = taken.map((t) => `« ${t.serial} »`).join(", ");
    throw new ApiError(
      409,
      "serial_taken",
      `${taken.length > 1 ? "Ces numéros de série sont déjà enregistrés" : "Ce numéro de série est déjà enregistré"} sur une autre machine de ce modèle : ${list}.`,
      undefined,
      { details: { serials: taken.map((t) => t.serial!) } },
    );
  }
}



/** Marque reçues des machines attendues (journal) et leur donne leurs numéros de série, dans l'ordre. */
async function receive(tx: Tx, ids: readonly string[], serials: readonly string[], actor: Actor) {
  const by = authUserIdToDb(actor.authUserId);
  // Le numéro de série se pose AVANT le journal (Machine_serial_received_check) ; une machine qui en a déjà un n'en reçoit pas
  for (const [i, s] of serials.entries()) await tx.machine.update({ where: { id: ids[i] }, data: { serial: s } });
  const without = await tx.machine.findMany({ where: { id: { in: [...ids] }, serial: null }, select: { id: true } });
  if (without.length > 0) throw serialRequired(without.map((m) => m.id));
  await tx.machineStatusChange.createMany({
    data: ids.map((id) => ({
      machine_id: id,
      from_logistical: "expected" as const,
      to_logistical: "in_stock" as const,
      from_functional: "unknown" as const,
      to_functional: "unknown" as const,
      changed_by_auth_user_id: by,
    })),
  });
}



/**
 * Réception en bloc des machines attendues d'un lot (palette ou lot de stock), à tout statut du lot sauf annulé.
 * Plus de numéros que de machines attendues : `409 reception_exceeds_expected` (une machine en plus d'une palette
 * s'enregistre par « Machine en plus »). Renvoie les machines du lot.
 */
export async function receiveMachines(batchId: string, input: z.output<typeof receptionInput>, actor: Actor) {
  const serials = input.serials ?? [];
  await getDb().$transaction(async (tx) => {
    const batch = await tx.batch.findUnique({ where: { id: batchId }, select: { model_id: true, kind: true } });
    if (!batch) throw batchNotFound();
    let ids: string[];
    if (input.machineIds) {
      const locked = await lockMachines(tx, input.machineIds);
      if ([...locked.values()].some((m) => m.batch_id !== batchId || m.logistical_status !== "expected")) {
        throw new ApiError(
          409,
          "machine_not_expected",
          "Une des machines choisies n'est plus attendue dans ce lot (déjà reçue, manquante ou transférée) : rechargez la page.",
        );
      }
      ids = input.machineIds;
    } else {
      // Verrous par id (ordre commun à toutes les écritures sur des machines), puis les plus anciennes d'abord
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "Machine" WHERE "batch_id" = ${batchId}::uuid AND "logistical_status" = 'expected'
        ORDER BY "id" FOR NO KEY UPDATE`;
      const expected = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "Machine" WHERE "id" = ANY(${locked.map((m) => m.id)}::uuid[]) ORDER BY "created_at", "id"`;
      const wanted = serials.length > 0 ? serials.length : (input.count ?? expected.length);
      if (wanted > expected.length) {
        throw new ApiError(
          409,
          "reception_exceeds_expected",
          batch.kind === "stock"
            ? `Ce lot de stock n'attend plus que ${machinesLabel(expected.length)} : une machine de plus entre par un réassort (ou une machine en plus d'une palette), vérifiez la liste.`
            : `Ce lot n'attend plus que ${machinesLabel(expected.length)} : enregistrez les autres comme machines en plus (palette pleine) ou vérifiez la liste.`,
          undefined,
          { details: { expected: expected.length } },
        );
      }
      if (wanted === 0) {
        throw new ApiError(409, "reception_exceeds_expected", "Ce lot n'attend plus aucune machine.", undefined, { details: { expected: 0 } });
      }
      ids = expected.slice(0, wanted).map((m) => m.id);
    }
    await assertSerialsFree(tx, batch.model_id, serials);
    await receive(tx, ids, serials, actor);
  }, BULK);
  return getBatchMachines(batchId);
}



/**
 * Machines reçues en plus d'une palette : créées au lot de stock du modèle (créé en pause s'il n'existe pas,
 * stock_batch_of), origine la palette, et reçues aussitôt (à contrôler). Seulement une fois la palette pleine
 * (machines générées : Machine_origin) et sans machine encore attendue (`409 palette_has_expected`).
 */
export async function receiveExtraMachines(paletteId: string, input: z.output<typeof extraMachinesInput>, actor: Actor) {
  const serials = input.serials ?? [];
  const count = serials.length > 0 ? serials.length : (input.count ?? 1);
  const created = await getDb().$transaction(async (tx) => {
    const [palette] = await tx.$queryRaw<{ kind: BatchKind; model_id: string; name: string; expected: number }[]>`
      SELECT b."kind"::text AS "kind", b."model_id", b."name",
        (SELECT count(*)::int FROM "Machine" m WHERE m."batch_id" = b."id" AND m."logistical_status" = 'expected') AS "expected"
      FROM "Batch" b WHERE b."id" = ${paletteId}::uuid`;
    if (!palette) throw batchNotFound();
    if (palette.kind !== "wholesale") {
      throw new ApiError(409, "not_palette", "Seule une palette reçoit des machines en plus : un lot de stock se réassortit.");
    }
    if (palette.expected > 0) {
      throw new ApiError(
        409,
        "palette_has_expected",
        `Cette palette attend encore ${machinesLabel(palette.expected)} : recevez-les (ou marquez-les manquantes) avant d'enregistrer une machine en plus.`,
        undefined,
        { details: { expected: palette.expected } },
      );
    }
    await assertSerialsFree(tx, palette.model_id, serials);
    const stockNote = `Créé par une machine reçue en plus du lot ${palette.name}`;
    const [{ id: stockId }] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "stock_batch_of"(${palette.model_id}::uuid, ${authUserIdToDb(actor.authUserId)},
        ${stockNote}) AS "id"`;
    const machines = await tx.machine.createManyAndReturn({
      data: Array.from({ length: count }, () => ({
        model_id: palette.model_id,
        batch_id: stockId,
        origin_batch_id: paletteId,
        note: input.note ?? null,
      })),
      select: { id: true },
    });
    const ids = machines.map((m) => m.id);
    await receive(tx, ids, serials, actor);
    return { stockId, ids };
  }, BULK);
  return { stockBatchId: created.stockId, machines: await machinesByIds(getDb(), created.ids) };
}
