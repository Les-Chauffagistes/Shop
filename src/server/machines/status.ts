import { byCodeUnit } from "@/lib/sort";
import { z } from "zod";
import { MachineFunctionalStatus, MachineLogisticalStatus, type RefundCause } from "../../../prisma/generated/client";
import { authUserIdToDb } from "../auth";
import { getDb } from "../db";
import { ApiError, describeConstraint, pgFailureOf } from "../errors";
import type { Tx, Actor } from "../types";
import { BULK, machineNotFound } from "./shared";
import { statusChangesInput, scrapReturnInput, hashboardsInput, checkOkInput, machinePatch } from "./inputs";
import { machinesByIds, getMachine } from "./read";
import { withSurplusRefunds } from "./shortage";
import { assertSerialsFree } from "./reception";

// ─── Écritures : statuts, contrôle, hashboards ───

type LockedMachine = {
  id: string;
  batch_id: string;
  model_id: string;
  hashboard_qtt: number;
  logistical_status: MachineLogisticalStatus;
  functional_status: MachineFunctionalStatus;
};



/** Verrouille des machines par id (ordre des verrous) ; 404 si l'une n'existe pas. */
export async function lockMachines(tx: Tx, ids: readonly string[]): Promise<Map<string, LockedMachine>> {
  const sorted = [...ids].sort(byCodeUnit);
  const rows = await tx.$queryRaw<LockedMachine[]>`
    SELECT m."id", m."batch_id", m."model_id", mo."hashboard_qtt",
      m."logistical_status"::text AS "logistical_status", m."functional_status"::text AS "functional_status"
    FROM "Machine" m JOIN "Model" mo ON mo."id" = m."model_id"
    WHERE m."id" = ANY(${sorted}::uuid[]) ORDER BY m."id" FOR NO KEY UPDATE OF m`;
  if (rows.length !== sorted.length) throw machineNotFound();
  return new Map(rows.map((r) => [r.id, r]));
}



export async function writeHashboards(tx: Tx, machineId: string, entries: { index: number; status: "ok" | "degraded" | "dead" }[], actor: Actor) {
  const by = authUserIdToDb(actor.authUserId);
  for (const { index, status } of entries) {
    await tx.hashboardStatus.upsert({
      where: { machine_id_index: { machine_id: machineId, index } },
      create: { machine_id: machineId, index, status, checked_by_auth_user_id: by },
      update: { status, checked_by_auth_user_id: by },
    });
  }
}



const allOk = (qtt: number) => Array.from({ length: qtt }, (_, index) => ({ index, status: "ok" as const }));



type StatusItem = z.output<typeof statusChangesInput>["items"][number];



/** Montage déclaré d'une machine (en stock ou en montage, sinon la base refuse : MachineMounting_machine_status). */
async function writeMounting(tx: Tx, machineId: string, optionValueIds: readonly string[]) {
  await tx.machineMounting.deleteMany({ where: { machine_id: machineId } });
  const unique = [...new Set(optionValueIds)];
  if (unique.length > 0) await tx.machineMounting.createMany({ data: unique.map((option_value_id) => ({ machine_id: machineId, option_value_id })) });
}



/** Une ligne au journal des statuts, puis les hashboards (machine désormais en main) et le suivi. */
async function writeStatusChange(tx: Tx, m: LockedMachine, item: StatusItem, actor: Actor) {
  if (item.mounting) await writeMounting(tx, m.id, item.mounting);
  const toFunctional = item.to.functional ?? item.from.functional;
  await tx.machineStatusChange.create({
    data: {
      machine_id: m.id,
      from_logistical: item.from.logistical,
      to_logistical: item.to.logistical ?? item.from.logistical,
      from_functional: item.from.functional,
      to_functional: toFunctional,
      note: item.note ?? null,
      changed_by_auth_user_id: authUserIdToDb(actor.authUserId),
    },
  });
  // OK = toutes les hashboards OK (Machine_hashboards) : celles qui ne sont pas données le sont d'office
  let boards = item.hashboards ?? [];
  if (toFunctional === "ok" && item.from.functional !== "ok") {
    const given = new Set(boards.map((h) => h.index));
    boards = [...boards, ...allOk(m.hashboard_qtt).filter((h) => !given.has(h.index))];
  }
  await writeHashboards(tx, m.id, boards, actor);
  if (item.tracking) await upsertShipment(tx, m.id, item.tracking);
}



/**
 * Suivi de l'envoi de la facture de la machine (une ligne `Shipment` par facture, créée au besoin). Seuls les champs
 * donnés sont écrits ; les dates sont posées par la base. 409 shipment_no_order : machine sans facture payée.
 */
async function upsertShipment(
  tx: Tx,
  machineId: string,
  t: { carrier?: string | null; trackingNumber?: string | null; trackingUrl?: string | null },
) {
  const line = await tx.orderLine.findFirst({
    where: { machine_id: machineId, refund_id: null, order: { status: "paid" } },
    select: { order_id: true },
  });
  if (!line) {
    throw new ApiError(409, "shipment_no_order", "Le suivi s'enregistre sur la commande payée de la machine : attribuez-la d'abord.");
  }
  const data = { carrier: t.carrier, tracking_number: t.trackingNumber, tracking_url: t.trackingUrl };
  await tx.shipment.upsert({
    where: { order_id: line.order_id },
    create: { order_id: line.order_id, ...data },
    update: data,
  });
}



/**
 * Cas de machine qui fait rembourser une ligne en trop (clé de `MachineRefundCause`) : morte (`faulty`), dégradée
 * (`degraded`), perdue (`lost`), sinon manquante (`missing`).
 */
export function refundCaseOf(m: { functional?: MachineFunctionalStatus | null; logistical?: MachineLogisticalStatus | null }): string {
  if (m.functional === "faulty" || m.functional === "degraded") return m.functional;
  return m.logistical === "lost" ? "lost" : "missing";
}



/** Motif du remboursement d'un cas de machine, lu dans la table `MachineRefundCause` (`machine_refund_cause`) : aucune valeur en dur. */
export async function refundCauseOf(caseCode: string): Promise<RefundCause> {
  const [row] = await getDb().$queryRaw<{ cause: RefundCause | null }[]>`SELECT "machine_refund_cause"(${caseCode}) AS "cause"`;
  if (!row?.cause) {
    throw new ApiError(
      422,
      "refund_cause_unknown",
      "Aucun motif de remboursement n'est défini pour ce cas de machine : ajoutez-le à la table des motifs avant de continuer.",
      undefined,
      { details: { case: caseCode } },
    );
  }
  return row.cause;
}



/**
 * Changements de statut de machines (réception, contrôle, montage, préparation, expédition, livraison, perte, retour,
 * rebut), tout ou rien. Une machine qui devient inutilisable sur un lot plein fait rembourser la commande payée la
 * plus récente à servir (voir withSurplusRefunds). Renvoie les machines à jour, les lignes remboursées et les factures en attente annulées (`cancelledOrders`).
 */
export async function changeMachineStatuses(input: z.output<typeof statusChangesInput>, actor: Actor) {
  const ids = input.items.map((i) => i.machineId);
  // Motif lu dans MachineRefundCause : machine qui meurt ou se dégrade, sinon manquante ou perdue
  const trigger =
    input.items.find((i) => i.to.functional === "faulty" || i.to.functional === "degraded") ??
    input.items.find((i) => i.to.logistical === "lost" || i.to.logistical === "missing");
  const cause = await refundCauseOf(refundCaseOf({ functional: trigger?.to.functional, logistical: trigger?.to.logistical }));
  const { refunds, cancelledOrders } = await withSurplusRefunds({ confirm: input.confirmRefunds, cause, actor, auto: true }, async (tx) => {
    const locked = await lockMachines(tx, ids);
    for (const item of input.items) await writeStatusChange(tx, locked.get(item.machineId)!, item, actor);
    return [...new Set([...locked.values()].map((m) => m.batch_id))];
  }).catch(async (error) => {
    if (pgFailureOf(error)?.constraint === "Shipment_complete") throw await shipmentIncomplete(error, ids);
    throw error;
  });
  return { machines: await machinesByIds(getDb(), ids), refunds, cancelledOrders };
}



/**
 * Annule la mise au rebut (`scrapped → in_stock`, motif obligatoire, tracé au journal) : la machine reste défectueuse
 * et se recontrôle. La base vérifie que sa place n'a pas été reprise (`409 scrap_return_place_taken`, lot survendu).
 * `409 machine_not_scrapped` si la machine n'est pas au rebut.
 */
export async function returnScrappedMachine(machineId: string, input: z.output<typeof scrapReturnInput>, actor: Actor) {
  const m = await getDb().machine.findUnique({ where: { id: machineId }, select: { logistical_status: true, functional_status: true } });
  if (!m) throw machineNotFound();
  if (m.logistical_status !== "scrapped") {
    throw new ApiError(409, "machine_not_scrapped", "Cette machine n'est pas au rebut : rien à annuler.");
  }
  return changeMachineStatuses(
    {
      items: [
        {
          machineId,
          from: { logistical: m.logistical_status, functional: m.functional_status },
          to: { logistical: "in_stock" },
          note: input.note,
        },
      ],
    },
    actor,
  );
}



/**
 * `409 shipment_incomplete` (refusé par la base, transaction annulée) avec `details.lines` : les lignes actives sans
 * machine des factures des machines demandées (`lineId`, `orderId`, `position`, `label` = « Ligne n · modèle »).
 */
async function shipmentIncomplete(error: unknown, machineIds: readonly string[]): Promise<ApiError> {
  const rows = await getDb().$queryRaw<{ id: string; order_id: string; position: number; model_name: string }[]>`
    SELECT l."id", l."order_id", l."position", mo."name" AS "model_name"
    FROM "OrderLine" l
    JOIN "Batch" b ON b."id" = l."batch_id" JOIN "Model" mo ON mo."id" = b."model_id"
    WHERE l."refund_id" IS NULL AND l."machine_id" IS NULL
      AND l."order_id" IN (
        SELECT x."order_id" FROM "OrderLine" x JOIN "Order" o ON o."id" = x."order_id"
        WHERE x."machine_id" = ANY(${[...machineIds]}::uuid[]) AND x."refund_id" IS NULL AND o."status" = 'paid')
    ORDER BY l."order_id", l."position"`;
  const lines = rows.map((r) => ({ lineId: r.id, orderId: r.order_id, position: r.position, label: `Ligne ${r.position} · ${r.model_name}` }));
  const { status, code, message } = describeConstraint(error)!;
  return new ApiError(status, code, message, undefined, { details: { lines } });
}



/** Correction de hashboards sans changer l'état fonctionnel (seules les entrées envoyées sont écrites). */
export async function setHashboards(machineId: string, input: z.output<typeof hashboardsInput>, actor: Actor) {
  await getDb().$transaction(async (tx) => {
    await lockMachines(tx, [machineId]);
    await writeHashboards(tx, machineId, input.hashboards, actor);
  });
  return getMachine(machineId);
}



/**
 * « Tout OK » : pour chaque machine (en main), hashboards toutes OK et état fonctionnel OK. Sert aussi au recontrôle
 * d'une machine retournée ou retrouvée (déjà OK : hashboards ressaisies, elle redevient vendable). Corriger une
 * machine dégradée ou défectueuse exige `note`. Ne fait qu'ajouter des machines utilisables.
 */
export async function checkMachinesOk(input: z.output<typeof checkOkInput>, actor: Actor) {
  await getDb().$transaction(async (tx) => {
    const locked = await lockMachines(tx, input.machineIds);
    for (const m of locked.values()) {
      await writeHashboards(tx, m.id, allOk(m.hashboard_qtt), actor);
      if (m.functional_status !== "ok") {
        await tx.machineStatusChange.create({
          data: {
            machine_id: m.id,
            from_logistical: m.logistical_status,
            to_logistical: m.logistical_status,
            from_functional: m.functional_status,
            to_functional: "ok",
            note: input.note ?? null,
            changed_by_auth_user_id: authUserIdToDb(actor.authUserId),
          },
        });
      }
    }
  }, BULK);
  return { machines: await machinesByIds(getDb(), input.machineIds) };
}



/**
 * Saisie directe : numéros de série, note, suivi. `expectedUpdatedAt` comparé sous verrou à la microseconde
 * (`409 machine_modified`).
 */
export async function updateMachine(machineId: string, patch: z.output<typeof machinePatch>) {
  await getDb().$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ unchanged: boolean }[]>`
      SELECT "updated_at" = ${patch.expectedUpdatedAt}::timestamptz AS "unchanged"
      FROM "Machine" WHERE "id" = ${machineId}::uuid FOR NO KEY UPDATE`;
    if (!row) throw machineNotFound();
    if (!row.unchanged) {
      throw new ApiError(
        409,
        "machine_modified",
        "La machine a été modifiée entre-temps (autre onglet ou autre administrateur) : rechargez la page, vos modifications n'ont pas été enregistrées.",
      );
    }
    if (patch.serial) {
      const { model_id } = (await tx.machine.findUnique({ where: { id: machineId }, select: { model_id: true } }))!;
      await assertSerialsFree(tx, model_id, [patch.serial], machineId);
    }
    await tx.machine.update({
      where: { id: machineId },
      data: {
        serial: patch.serial,
        psu_serial: patch.psuSerial,
        note: patch.note,
      },
    });
    if (patch.carrier !== undefined || patch.trackingNumber !== undefined || patch.trackingUrl !== undefined) {
      await upsertShipment(tx, machineId, patch);
    }
  });
  return getMachine(machineId);
}
