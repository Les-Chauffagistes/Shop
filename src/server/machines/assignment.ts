import { z } from "zod";
import { MachineFunctionalStatus } from "../../../prisma/generated/client";
import { authUserIdToDb } from "../auth";
import { batchStatusLabel } from "../batch-status";
import { batchNotFound } from "../batches";
import { getDb } from "../db";
import { ApiError } from "../errors";
import type { Tx, Actor } from "../types";
import { ASSIGNABLE_PALETTE, BULK, lineNotFound } from "./shared";
import { assignmentInput, replacementInput } from "./inputs";
import { getBatchMachines } from "./read";
import { withSurplusRefunds } from "./shortage";
import { refundCaseOf, refundCauseOf } from "./status";

// ─── Attribution ───

type LockedLine = {
  id: string;
  batch_id: string;
  user_id?: string;
  configuration_id?: string;
  machine_id: string | null;
  functional_status: MachineFunctionalStatus | null;
};



/** Verrouille une ligne (ordre : après les factures, avant les machines) et vérifie la machine affichée. */
async function lockLine(tx: Tx, lineId: string, expectedMachineId: string | null): Promise<LockedLine> {
  const [line] = await tx.$queryRaw<LockedLine[]>`
    SELECT l."id", l."batch_id", l."user_id", l."configuration_id", l."machine_id", m."functional_status"::text AS "functional_status"
    FROM "OrderLine" l LEFT JOIN "Machine" m ON m."id" = l."machine_id"
    WHERE l."id" = ${lineId}::uuid FOR NO KEY UPDATE OF l`;
  if (!line) throw lineNotFound();
  if (line.machine_id !== expectedMachineId) {
    throw new ApiError(409, "assignment_changed", "La machine de cette ligne a changé entre-temps : rechargez la page.");
  }
  return line;
}



/**
 * Écrit l'attribution (journal). Machine dégradée : l'acceptation du client de la ligne est enregistrée avec l'instant
 * (horloge de la base) si `acceptedByCustomer` ; sans elle, la base refuse (`OrderLineAssignment_degraded_acceptance`).
 */
async function assign(
  tx: Tx,
  line: LockedLine,
  machineId: string | null,
  reason: string | null,
  actor: Actor | null,
  acceptedByCustomer = false,
) {
  let acceptance: { degraded_accepted_by_user_id: string; degraded_accepted_at: Date } | undefined;
  if (acceptedByCustomer && machineId && line.user_id) {
    const target = await tx.machine.findUnique({ where: { id: machineId }, select: { functional_status: true } });
    if (target?.functional_status === "degraded") {
      const [{ at }] = await tx.$queryRaw<{ at: Date }[]>`SELECT now() AS "at"`;
      acceptance = { degraded_accepted_by_user_id: line.user_id, degraded_accepted_at: at };
    }
  }
  return tx.orderLineAssignment.create({
    data: {
      order_line_id: line.id,
      batch_id: line.batch_id,
      machine_id: machineId,
      reason,
      changed_by_auth_user_id: actor ? authUserIdToDb(actor.authUserId) : null,
      ...acceptance,
    },
  });
}



/**
 * Meilleure machine libre attribuable à une configuration du lot : en main et OK, d'aucune ligne non remboursée, avec
 * le montage exact de la configuration (machine_fits_configuration : une ligne à kit n'a que des machines prêtes
 * montées comme elle, une ligne brute que des machines brutes) ; lot de stock : vendable (machine_sellable). Prêtes
 * d'abord, puis reçues en premier. Les machines dégradées ne sont jamais choisies d'office (décision du technicien,
 * avec motif).
 */
async function freeMachine(tx: Tx, batchId: string, configurationId: string, exclude: readonly string[]): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m."id" FROM "Machine" m JOIN "Batch" b ON b."id" = m."batch_id"
    WHERE m."batch_id" = ${batchId}::uuid AND m."id" <> ALL(${[...exclude]}::uuid[])
      AND "machine_in_hand"(m."logistical_status") AND m."functional_status" = 'ok'
      AND (b."kind" = 'wholesale' OR "machine_sellable"(m))
      AND "machine_fits_configuration"(m, ${configurationId}::uuid)
      AND NOT EXISTS (SELECT 1 FROM "OrderLine" l WHERE l."machine_id" = m."id" AND l."refund_id" IS NULL)
    ORDER BY (m."logistical_status" = 'ready') DESC, m."received_at", m."id"
    LIMIT 1`;
  return row?.id ?? null;
}



/** Une machine libre conforme par configuration (même rang), `null` quand il n'y en a plus ; jamais deux fois la même. */
export async function freeMachinesFor(tx: Tx, batchId: string, configurationIds: readonly string[], exclude: readonly string[] = []) {
  const taken = [...exclude];
  const found: (string | null)[] = [];
  for (const configurationId of configurationIds) {
    const id = await freeMachine(tx, batchId, configurationId, taken);
    if (id) taken.push(id);
    found.push(id);
  }
  return found;
}



/**
 * Attribution automatique à l'encaissement : les lignes sans machine d'une facture qui vient d'être acceptée sur un
 * lot de stock reçoivent une machine vendable libre portant le montage de leur configuration (freeMachinesFor), dans la transaction du paiement. Rien à faire sur
 * une palette (attribution au Contrôle). `actor` nul : attribution automatique du système (auteur NULL au journal). S'il manque des machines libres, les
 * lignes restent sans machine (ou en partie), jamais d'erreur : l'admin traite la commande. Renvoie le nombre d'attributions.
 */
export async function assignOrderMachines(tx: Tx, orderId: string, actor: Actor | null): Promise<number> {
  const lines = await tx.$queryRaw<{ id: string; batch_id: string; configuration_id: string }[]>`
    SELECT l."id", l."batch_id", l."configuration_id" FROM "OrderLine" l
    JOIN "Order" o ON o."id" = l."order_id" JOIN "Batch" b ON b."id" = l."batch_id"
    WHERE l."order_id" = ${orderId}::uuid AND b."kind" = 'stock' AND o."status" = 'paid'
      AND l."refund_id" IS NULL AND l."machine_id" IS NULL
    ORDER BY l."position"
    FOR NO KEY UPDATE OF l`;
  return assignFree(tx, lines, actor);
}



/** Donne à chaque ligne sa machine libre conforme (freeMachinesFor) ; les lignes sans machine conforme restent sans machine. */
async function assignFree(tx: Tx, lines: { id: string; batch_id: string; configuration_id: string }[], actor: Actor | null) {
  if (lines.length === 0) return 0;
  const machineIds = await freeMachinesFor(tx, lines[0].batch_id, lines.map((l) => l.configuration_id));
  let assigned = 0;
  for (const [i, machineId] of machineIds.entries()) {
    if (!machineId) continue;
    await assign(tx, { ...lines[i], machine_id: null, functional_status: null }, machineId, null, actor);
    assigned++;
  }
  return assigned;
}



/** Lot d'une ligne (404 si elle n'existe pas). */
async function batchOfLine(lineId: string) {
  const line = await getDb().orderLine.findUnique({ where: { id: lineId }, select: { batch_id: true } });
  if (!line) throw lineNotFound();
  return line.batch_id;
}



/**
 * Attribuer, remplacer ou retirer la machine d'une ligne payée (règles de la base : OrderLineAssignment_apply).
 * Un remplacement qui prend la dernière machine vendable d'un lot de stock plein fait rembourser la commande payée
 * la plus récente à servir (withSurplusRefunds). Renvoie les machines et commandes du lot, et les lignes remboursées.
 */
export async function assignLine(lineId: string, input: z.output<typeof assignmentInput>, actor: Actor) {
  const batchId = await batchOfLine(lineId);
  const current = await getDb().orderLine.findUnique({
    where: { id: lineId },
    select: { machine: { select: { functional_status: true, logistical_status: true } } },
  });
  const cause = await refundCauseOf(
    refundCaseOf({ functional: current?.machine?.functional_status, logistical: current?.machine?.logistical_status }),
  );
  const { refunds } = await withSurplusRefunds(
    { confirm: input.confirmRefunds, cause, actor },
    async (tx, refunded) => {
      const line = await lockLine(tx, lineId, input.expectedMachineId);
      if (!refunded.has(lineId)) await assign(tx, line, input.machineId, input.reason ?? null, actor, input.customerAcceptsDegraded === true);
      return [line.batch_id];
    },
  );
  return { ...(await getBatchMachines(batchId)), refunds };
}



/**
 * Remplacer en un clic la machine d'une ligne (morte, perdue, ou autre) : la meilleure machine libre OK du lot. S'il
 * n'y en a pas, la machine est retirée de la ligne ; si le lot manque alors de machines, la commande payée la plus
 * récente est remboursée (`409 machine_shortage`, puis confirmation) et sa machine, si elle est en main et OK, est
 * donnée à cette ligne ; si la ligne remboursée est celle-ci, elle est simplement remboursée.
 */
export async function replaceLineMachine(lineId: string, input: z.output<typeof replacementInput>, actor: Actor) {
  const batchId = await batchOfLine(lineId);
  const current = await getDb().machine.findUnique({
    where: { id: input.expectedMachineId },
    select: { functional_status: true, logistical_status: true },
  });
  const cause = await refundCauseOf(refundCaseOf({ functional: current?.functional_status, logistical: current?.logistical_status }));
  const { refunds } = await withSurplusRefunds(
    { confirm: input.confirmRefunds, cause, actor },
    async (tx, refunded) => {
      const line = await lockLine(tx, lineId, input.expectedMachineId);
      if (refunded.has(lineId)) return [line.batch_id];
      const [replacement] = await freeMachinesFor(tx, line.batch_id, [line.configuration_id!], [input.expectedMachineId]);
      await assign(tx, line, replacement ?? null, input.reason, actor);
      return [line.batch_id];
    },
  );
  return { ...(await getBatchMachines(batchId)), refunds };
}




/**
 * Attribution automatique (action explicite du technicien) : chaque ligne payée sans machine reçoit une machine libre OK
 * du lot qui porte exactement le montage de sa configuration, premier payé d'abord (ordre de batch_surplus_lines,
 * inverse), machines prêtes d'abord. Une ligne sans machine conforme reste sans machine (le plan de montage dit quoi monter). Lignes verrouillées d'abord : deux attributions
 * simultanées se suivent sans attribuer deux fois. Renvoie les machines et commandes du lot et le nombre d'attributions.
 */
export async function autoAssign(batchId: string, actor: Actor) {
  const assigned = await getDb().$transaction(async (tx) => {
    const batch = await tx.batch.findUnique({ where: { id: batchId }, select: { kind: true, status: true } });
    if (!batch) throw batchNotFound();
    if (batch.kind === "wholesale" && !ASSIGNABLE_PALETTE.has(batch.status)) {
      throw new ApiError(
        409,
        "assignment_batch_status",
        `Les machines d'une palette s'attribuent du Contrôle à En transit (statut actuel : « ${batchStatusLabel(batch.kind, batch.status)} »).`,
      );
    }
    const lines = await tx.$queryRaw<{ id: string; batch_id: string; configuration_id: string }[]>`
      SELECT l."id", l."batch_id", l."configuration_id" FROM "OrderLine" l JOIN "Order" o ON o."id" = l."order_id"
      WHERE l."batch_id" = ${batchId}::uuid AND l."refund_id" IS NULL AND o."status" = 'paid' AND l."machine_id" IS NULL
      ORDER BY o."paid_at", o."id", l."position"
      FOR NO KEY UPDATE OF l`;
    return assignFree(tx, lines, actor);
  }, BULK);
  return { ...(await getBatchMachines(batchId)), assigned };
}



/** Machine à remplacer (faulty, lost) ou attribuée dégradée ; null sinon. */
export function lineProblem(r: {
  functional_status: string | null;
  logistical_status: string | null;
}): "faulty" | "lost" | "degraded" | null {
  if (r.functional_status === "faulty") return "faulty";
  if (r.logistical_status === "lost") return "lost";
  return r.functional_status === "degraded" ? "degraded" : null;
}
