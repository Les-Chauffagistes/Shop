import { machines } from "../../lib/plural";
import { BatchKind, BatchStatus } from "../../../prisma/generated/client";
import { authUserIdToDb } from "../auth";
import { batchStatusLabel, evaluateTransition, inspectionExitBlock } from "../batch-status";
import { getDb } from "../db";
import { ApiError, pgFailureOf } from "../errors";
import type { Db, Actor } from "../types";
import { batchNotFound } from "./shared";
import { loadFacts } from "./facts";
import { getBatch } from "./read";

// ─── Statut ───

/**
 * Seul point d'entrée des changements de statut d'un lot. Dans une transaction, sous verrou du lot :
 * vérifie le statut attendu (`from`, obligatoire), le couple (TRANSITIONS), le motif et les conditions métier
 * (evaluateTransition), puis INSÈRE une BatchStatusTransition ; la base applique le statut et
 * revérifie le couple et l'absence de commande payée en cas d'annulation.
 */
export async function changeBatchStatus(
  batchId: string,
  input: { to: BatchStatus; from: BatchStatus; note?: string | null },
  actor: Actor,
) {
  let expectedLeft = 0;
  try {
    await getDb().$transaction(async (tx) => {
      // Lot qui ferme les commandes (annulé, en transit, clôturé : batch_accepts_orders faux) : le trigger de
      // la base annule les factures en attente sans versement (v5h, v5i). Elles se verrouillent AVANT le lot,
      // dans l'ordre des paiements et de l'annulation par l'utilisateur (facture puis lot, Order_check >
      // Batch_lock au COMMIT) : sinon un paiement en cours et cette transition s'attendraient l'un l'autre
      // (interblocage). Un paiement validé entre-temps exclut sa facture de l'annulation.
      await tx.$queryRaw`
        SELECT 1 FROM "Order"
        WHERE "batch_id" = ${batchId}::uuid AND "status" = 'pending_payment'
          AND NOT coalesce("batch_accepts_orders"(${input.to}::"batch_status"), false)
        ORDER BY "id" FOR NO KEY UPDATE`;
      // Clôture d'une palette : la base transfère ses invendus au lot de stock (lot, puis machines). Ordre des
      // verrous machines → lots : ses machines se verrouillent AVANT le lot, comme pour une écriture sur une machine.
      if (input.to === "closed") {
        await tx.$queryRaw`SELECT 1 FROM "Machine" WHERE "batch_id" = ${batchId}::uuid ORDER BY "id" FOR NO KEY UPDATE`;
      }
      const [row] = await tx.$queryRaw<{ status: BatchStatus; kind: BatchKind }[]>`
        SELECT "status"::text AS "status", "kind"::text AS "kind" FROM "Batch" WHERE "id" = ${batchId}::uuid FOR UPDATE`;
      if (!row) throw batchNotFound();
      if (input.from !== row.status) {
        throw new ApiError(
          409,
          "batch_status_changed",
          `Le lot est passé au statut « ${batchStatusLabel(row.kind, row.status)} » entre-temps. Rechargez la page.`,
        );
      }
      const { facts } = (await loadFacts(tx, [batchId])).get(batchId)!;
      const check = evaluateTransition(facts, input.to);
      if (!check) {
        throw new ApiError(
          409,
          "transition_not_allowed",
          `Impossible de passer de « ${batchStatusLabel(row.kind, row.status)} » à « ${batchStatusLabel(row.kind, input.to)} »${row.kind === "stock" ? " : un lot de stock est en vente ou en pause" : ""}.`,
        );
      }
      if (check.noteRequired && !input.note) {
        throw new ApiError(422, "note_required", `Indiquez un motif pour « ${check.action} ».`);
      }
      // Sortie du Contrôle : blocage nommé, avec les machines, lignes et commandes concernées (comme la base le dirait)
      const exitBlock = row.kind === "wholesale" ? inspectionExitBlock(facts, input.to) : null;
      if (exitBlock) throw (await inspectionExitBlocked(exitBlock, batchId, tx))!;
      if (!check.allowed) throw new ApiError(409, "transition_blocked", check.blockers.join(" "));
      if (input.to === "closed" && row.kind === "wholesale") {
        expectedLeft = await tx.machine.count({ where: { batch_id: batchId, logistical_status: "expected" } });
      }
      await tx.batchStatusTransition.create({
        data: {
          batch_id: batchId,
          from_status: row.status,
          to_status: input.to,
          note: input.note ?? null,
          changed_by_auth_user_id: authUserIdToDb(actor.authUserId),
        },
      });
    });
  } catch (error) {
    throw (await inspectionExitBlocked(pgFailureOf(error)?.constraint, batchId)) ?? error;
  }

  // Clôture d'une palette qui attend encore des machines : la clôture est faite, l'équipe est prévenue (à vérifier
  // avec le fournisseur ou à marquer manquantes)
  const warnings =
    expectedLeft > 0
      ? [
          {
            code: "palette_has_expected",
            message: `Palette clôturée alors qu'elle attendait encore ${machines(expectedLeft)} : vérifiez la livraison ou marquez-les manquantes.`,
            expected: expectedLeft,
          },
        ]
      : [];
  return { ...(await getBatch(batchId)), warnings };
}



/**
 * Blocages de sortie du Contrôle d'une palette (trigger BatchStatusTransition_1b_inspection_exit, jalon 5 bis) : la
 * base refuse, ce domaine nomme ce qui bloque (`409`, `details` : machines, lignes et commandes concernées). `null` si
 * l'erreur n'en est pas un.
 */
async function inspectionExitBlocked(constraint: string | undefined, batchId: string, db: Db = getDb()): Promise<ApiError | null> {
  const lines = (rows: { line_id: string; order_id: string; position: number; machine_id: string | null; serial?: string | null; why?: string }[]) =>
    rows.map((r) => ({
      lineId: r.line_id,
      orderId: r.order_id,
      position: r.position,
      machineId: r.machine_id,
      ...(r.why ? { machineSerial: r.serial ?? null, problem: r.why } : {}),
    }));
  switch (constraint) {
    case "BatchStatusTransition_inspection_expected": {
      const rows = await db.machine.findMany({
        where: { batch_id: batchId, logistical_status: "expected" },
        select: { id: true, serial: true },
        orderBy: [{ created_at: "asc" }, { id: "asc" }],
      });
      return new ApiError(
        409,
        "inspection_expected_machines",
        `${machines(rows.length)} ${rows.length > 1 ? "sont" : "est"} encore attendue${rows.length > 1 ? "s" : ""} : marquez-les reçues ou manquantes avant de quitter le Contrôle.`,
        undefined,
        { details: { machines: rows.map((r) => ({ machineId: r.id, serial: r.serial })) } },
      );
    }
    case "BatchStatusTransition_inspection_surplus": {
      const rows = await db.$queryRaw<{ line_id: string; order_id: string; position: number; machine_id: string | null }[]>`
        SELECT "line_id", "order_id", "position", "machine_id" FROM "batch_surplus_lines"(${batchId}::uuid) ORDER BY "rank"`;
      return new ApiError(
        409,
        "inspection_surplus_orders",
        `${rows.length} commande${rows.length > 1 ? "s payées dépassent" : " payée dépasse"} les machines utilisables : remboursez-les avant de quitter le Contrôle.`,
        undefined,
        { details: { lines: lines(rows), orderIds: [...new Set(rows.map((r) => r.order_id))] } },
      );
    }
    case "BatchStatusTransition_inspection_replace": {
      const rows = await db.$queryRaw<
        { line_id: string; order_id: string; position: number; machine_id: string | null; serial: string | null; why: string }[]>`
        SELECT l."id" AS "line_id", l."order_id", l."position", l."machine_id", m."serial",
          CASE WHEN m."functional_status" = 'faulty' THEN 'faulty' WHEN m."logistical_status" = 'lost' THEN 'lost'
            ELSE 'mounting' END AS "why"
        FROM "batch_active_lines"(${batchId}::uuid) a
        JOIN "OrderLine" l ON l."id" = a."id" JOIN "Machine" m ON m."id" = a."machine_id"
        WHERE m."functional_status" = 'faulty' OR m."logistical_status" = 'lost'
           OR NOT "machine_fits_configuration"(m, a."configuration_id")
        ORDER BY l."order_id", l."position"`;
      const remount = rows.filter((r) => r.why === "mounting").length;
      const broken = rows.length - remount;
      const parts = [
        broken > 0 && `${broken} ligne${broken > 1 ? "s ont" : " a"} une machine défectueuse ou perdue : remplacez-la`,
        remount > 0 &&
          `${remount} ligne${remount > 1 ? "s ont" : " a"} une machine au montage non conforme à la commande : remontez-la ou remplacez-la`,
      ].filter(Boolean);
      return new ApiError(
        409,
        "inspection_lines_to_replace",
        `${parts.join(" ; ")}, avant de quitter le Contrôle.`,
        undefined,
        { details: { lines: lines(rows), orderIds: [...new Set(rows.map((r) => r.order_id))] } },
      );
    }
    case "BatchStatusTransition_packaging_unassigned": {
      const rows = await db.$queryRaw<{ line_id: string; order_id: string; position: number; machine_id: string | null }[]>`
        SELECT l."id" AS "line_id", l."order_id", l."position", l."machine_id"
        FROM "batch_active_lines"(${batchId}::uuid) a JOIN "OrderLine" l ON l."id" = a."id"
        WHERE a."machine_id" IS NULL ORDER BY l."order_id", l."position"`;
      return new ApiError(
        409,
        "packaging_unassigned_lines",
        `${rows.length} ligne${rows.length > 1 ? "s payées n'ont" : " payée n'a"} pas de machine : attribuez-les avant le Packaging.`,
        undefined,
        { details: { lines: lines(rows), orderIds: [...new Set(rows.map((r) => r.order_id))] } },
      );
    }
    default:
      return null;
  }
}
