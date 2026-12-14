import { z } from "zod";
import { type BatchKind, type BatchStatus, MachineFunctionalStatus, MachineLogisticalStatus, Prisma, type RefundCause } from "../../../prisma/generated/client";
import { batchStatusLabel } from "../batch-status";
import { batchNotFound } from "../batches";
import { getDb } from "../db";
import { isInHand, MACHINE_FUNCTIONAL_LABELS, MACHINE_LOGISTICAL_LABELS, nextMachineChanges } from "../machine-status";
import { shipmentDto } from "../orders";
import type { Db } from "../types";
import { ASSIGNABLE_PALETTE, SHIPPED, machineNotFound } from "./shared";
import { machineListQuery } from "./inputs";
import { lineProblem } from "./assignment";

// ─── Lecture ───

export const ISO = (column: Prisma.Sql) => Prisma.sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;



type MachineRow = {
  id: string;
  model_id: string;
  model_name: string;
  hashboard_qtt: number;
  batch_id: string;
  batch_name: string;
  batch_kind: BatchKind;
  batch_status: BatchStatus;
  origin_batch_id: string | null;
  origin_batch_name: string | null;
  restock_id: string | null;
  custom_number: number;
  serial: string | null;
  psu_serial: string | null;
  logistical_status: MachineLogisticalStatus;
  functional_status: MachineFunctionalStatus;
  note: string | null;
  received_at: Date | null;
  in_hand_since: Date | null;
  shipped_at: Date | null;
  delivered_at: Date | null;
  sellable: boolean;
  updated_at: string;
  line_id: string | null;
  order_id: string | null;
  line_position: number | null;
  paid_at: Date | null;
  contact_email: string | null;
  auth_user_id: bigint;
  /** machine_fits_configuration avec la ligne active ; null sans ligne active */
  line_fits: boolean | null;
  carrier: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  shipment_shipped_at: Date | null;
  shipment_delivered_at: Date | null;
  has_shipment: boolean;
};



/** Machines (avec lot, origine, vendabilité machine_sellable et ligne active) qui satisfont `where`. */
function selectMachines(db: Db, where: Prisma.Sql, tail: Prisma.Sql = Prisma.empty) {
  return db.$queryRaw<MachineRow[]>`
    SELECT m."id", m."model_id", mo."name" AS "model_name", mo."hashboard_qtt",
      m."batch_id", b."name" AS "batch_name", b."kind"::text AS "batch_kind", b."status"::text AS "batch_status",
      m."origin_batch_id", ob."name" AS "origin_batch_name", m."restock_id",
      m."custom_number", m."serial", m."psu_serial", m."logistical_status"::text AS "logistical_status",
      m."functional_status"::text AS "functional_status", m."note",
      m."received_at", m."in_hand_since", m."shipped_at", m."delivered_at",
      "machine_sellable"(m) AS "sellable", ${ISO(Prisma.sql`m."updated_at"`)} AS "updated_at",
      al."id" AS "line_id", al."order_id", al."position" AS "line_position", al."paid_at", al."contact_email", al."auth_user_id",
      al."fits" AS "line_fits",
      sh."carrier", sh."tracking_number", sh."tracking_url", sh."shipped_at" AS "shipment_shipped_at",
      sh."delivered_at" AS "shipment_delivered_at", (sh."id" IS NOT NULL) AS "has_shipment"
    FROM "Machine" m
    JOIN "Model" mo ON mo."id" = m."model_id"
    JOIN "Batch" b ON b."id" = m."batch_id"
    LEFT JOIN "Batch" ob ON ob."id" = m."origin_batch_id"
    LEFT JOIN LATERAL (
      SELECT l."id", l."order_id", l."position", o."paid_at", o."contact_email", u."auth_user_id",
        "machine_fits_configuration"(m, l."configuration_id") AS "fits"
      FROM "OrderLine" l JOIN "Order" o ON o."id" = l."order_id" JOIN "User" u ON u."id" = o."user_id"
      WHERE l."machine_id" = m."id" AND l."refund_id" IS NULL AND o."status" = 'paid'
    ) al ON true
    LEFT JOIN "Shipment" sh ON sh."order_id" = al."order_id"
    WHERE ${where}
    ${tail}`;
}



type HashboardRow = {
  machine_id: string;
  index: number;
  status: "ok" | "degraded" | "dead";
  checked_by_auth_user_id: bigint;
  updated_at: Date;
  /** Saisie depuis la dernière entrée en main (même comparaison que machine_sellable, à la microseconde) */
  current: boolean;
};



async function hashboardsOf(db: Db, ids: string[]) {
  const rows =
    ids.length === 0
      ? []
      : await db.$queryRaw<HashboardRow[]>`
          SELECT h."machine_id", h."index", h."status"::text AS "status", h."checked_by_auth_user_id", h."updated_at",
            coalesce(h."updated_at" >= m."in_hand_since", false) AS "current"
          FROM "HashboardStatus" h JOIN "Machine" m ON m."id" = h."machine_id"
          WHERE h."machine_id" = ANY(${ids}::uuid[])`;
  const byMachine = new Map<string, HashboardRow[]>();
  for (const r of rows) byMachine.set(r.machine_id, [...(byMachine.get(r.machine_id) ?? []), r]);
  return byMachine;
}



type MountingItem = { optionValueId: string; option: string; value: string };



/** Valeurs d'option à kit de chaque machine (montage déclaré), dans l'ordre des menus. */
async function mountingsOf(db: Db, ids: string[]) {
  const byMachine = new Map<string, MountingItem[]>();
  if (ids.length === 0) return byMachine;
  const rows = await db.$queryRaw<{ machine_id: string; option_value_id: string; option: string; value: string }[]>`
    SELECT mm."machine_id", mm."option_value_id", o."title" AS "option", v."label" AS "value"
    FROM "MachineMounting" mm JOIN "OptionValue" v ON v."id" = mm."option_value_id" JOIN "Option" o ON o."id" = v."option_id"
    WHERE mm."machine_id" = ANY(${ids}::uuid[]) ORDER BY o."position", o."title", v."label"`;
  for (const r of rows) {
    byMachine.set(r.machine_id, [...(byMachine.get(r.machine_id) ?? []), { optionValueId: r.option_value_id, option: r.option, value: r.value }]);
  }
  return byMachine;
}



function machineDto(r: MachineRow, boards: Awaited<ReturnType<typeof hashboardsOf>>, mounting: MountingItem[]) {
  const inHand = isInHand(r.logistical_status);
  const hasActiveLine = r.line_id !== null;
  const saved = new Map((boards.get(r.id) ?? []).map((h) => [h.index, h]));
  return {
    id: r.id,
    model: { id: r.model_id, name: r.model_name, hashboardQtt: r.hashboard_qtt },
    /** Lot d'appartenance (celui dont la machine alimente le stock) */
    batchId: r.batch_id,
    batch: {
      id: r.batch_id,
      name: r.batch_name,
      kind: r.batch_kind,
      status: r.batch_status,
      statusLabel: batchStatusLabel(r.batch_kind, r.batch_status),
    },
    /** Origine immuable : la palette d'où elle vient, ou le réassort du lot de stock */
    originBatchId: r.origin_batch_id,
    originBatch: r.origin_batch_id ? { id: r.origin_batch_id, name: r.origin_batch_name! } : null,
    restockId: r.restock_id,
    /** Compteur du technicien, 1 à n dans la palette ou le réassort d'origine ; backoffice seulement */
    customNumber: r.custom_number,
    serial: r.serial,
    psuSerial: r.psu_serial,
    logisticalStatus: r.logistical_status,
    logisticalLabel: MACHINE_LOGISTICAL_LABELS[r.logistical_status],
    functionalStatus: r.functional_status,
    functionalLabel: MACHINE_FUNCTIONAL_LABELS[r.functional_status],
    note: r.note,
    /** Montage déclaré (valeurs d'option à kit montées) ; vide = machine brute */
    mounting,
    receivedAt: r.received_at?.toISOString() ?? null,
    /** Dernière entrée en main (réception, retour, machine retrouvée) : un contrôle compte depuis cette date */
    inHandSince: r.in_hand_since?.toISOString() ?? null,
    shippedAt: r.shipped_at?.toISOString() ?? null,
    deliveredAt: r.delivered_at?.toISOString() ?? null,
    /** Envoi de la facture de la machine (partagé par toutes ses machines) ; null sans facture payée ou sans envoi */
    shipment: r.has_shipment
      ? shipmentDto({
          carrier: r.carrier,
          tracking_number: r.tracking_number,
          tracking_url: r.tracking_url,
          shipped_at: r.shipment_shipped_at,
          delivered_at: r.shipment_delivered_at,
        })
      : null,
    /**
     * Une entrée par hashboard du modèle ; `status: null` = jamais contrôlée ; `current` : saisie depuis la dernière
     * entrée en main (sinon à ressaisir pour que la machine redevienne vendable depuis le stock)
     */
    hashboards: Array.from({ length: r.hashboard_qtt }, (_, index) => {
      const h = saved.get(index);
      return {
        index,
        status: h?.status ?? null,
        checkedBy: h ? h.checked_by_auth_user_id.toString() : null,
        updatedAt: h ? h.updated_at.toISOString() : null,
        current: h?.current ?? false,
      };
    }),
    /** Ligne de commande active (facture payée) dont c'est la machine */
    line: hasActiveLine
      ? {
          lineId: r.line_id!,
          orderId: r.order_id!,
          position: r.line_position!,
          paidAt: r.paid_at?.toISOString() ?? null,
          customer: { authUserId: r.auth_user_id.toString(), contactEmail: r.contact_email },
        }
      : null,
    inHand,
    /** Vendable depuis un lot de stock (machine_sellable : en main, OK, contrôle complet depuis l'entrée en main) */
    sellable: r.sellable,
    /** En main et OK, mais hashboards à ressaisir depuis son retour en main */
    toRecheck: inHand && r.functional_status === "ok" && !r.sellable,
    /** Attribuable à une ligne payée de son lot : palette, en main OK ou dégradée ; lot de stock, vendable */
    assignable:
      !hasActiveLine &&
      inHand &&
      r.batch_status !== "cancelled" &&
      (r.batch_kind === "stock" ? r.sellable : r.functional_status === "ok" || r.functional_status === "degraded"),
    nextChanges: nextMachineChanges({
      logistical: r.logistical_status,
      functional: r.functional_status,
      batchStatus: r.batch_status,
      hasActiveLine,
      mountingConform: r.line_fits !== false,
    }),
    /** À la microseconde : à renvoyer tel quel dans `expectedUpdatedAt` */
    updatedAt: r.updated_at,
  };
}



export type MachineDto = ReturnType<typeof machineDto>;



async function machinesDto(db: Db, rows: MachineRow[]) {
  const ids = rows.map((r) => r.id);
  const [boards, mountings] = await Promise.all([hashboardsOf(db, ids), mountingsOf(db, ids)]);
  return rows.map((r) => machineDto(r, boards, mountings.get(r.id) ?? []));
}



export async function machinesByIds(db: Db, ids: string[]) {
  const rows = await selectMachines(db, Prisma.sql`m."id" = ANY(${ids}::uuid[])`, Prisma.sql`ORDER BY m."created_at", m."id"`);
  return machinesDto(db, rows);
}



/** Liste filtrée et paginée (ordre : lot, puis création). */
export async function listMachines(query: z.output<typeof machineListQuery>) {
  const db = getDb();
  const conditions: Prisma.Sql[] = [Prisma.sql`true`];
  if (query.batchId) conditions.push(Prisma.sql`m."batch_id" = ${query.batchId}::uuid`);
  if (query.modelId) conditions.push(Prisma.sql`m."model_id" = ${query.modelId}::uuid`);
  if (query.logistical.length > 0) {
    conditions.push(Prisma.sql`m."logistical_status"::text = ANY(${query.logistical}::text[])`);
  }
  if (query.functional.length > 0) {
    conditions.push(Prisma.sql`m."functional_status"::text = ANY(${query.functional}::text[])`);
  }
  if (query.q) {
    const escaped = query.q.replace(/[\\%_]/g, (c) => "\\" + c);
    const pattern = `%${escaped}%`;
    conditions.push(Prisma.sql`(m."custom_number"::text = ${query.q} OR m."serial" ILIKE ${pattern} OR m."psu_serial" ILIKE ${pattern})`);
  }
  const where = Prisma.join(conditions, " AND ");
  // Numéro de série exact (casse ignorée, sans tenir compte des autres filtres) : la fiche peut s'ouvrir d'office
  const exact = query.q
    ? await db.$queryRaw<{ id: string }[]>`
        SELECT m."id" FROM "Machine" m WHERE lower(m."serial") = lower(${query.q}) OR lower(m."psu_serial") = lower(${query.q}) LIMIT 2`
    : [];
  const [rows, [{ total }]] = await Promise.all([
    selectMachines(
      db,
      where,
      Prisma.sql`ORDER BY b."created_at", m."batch_id", m."created_at", m."id"
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`,
    ),
    db.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS "total" FROM "Machine" m WHERE ${where}`,
  ]);
  return {
    items: await machinesDto(db, rows),
    total,
    page: query.page,
    pageSize: query.pageSize,
    /** Machine dont un numéro de série (machine ou alimentation) est exactement `q` ; null : aucune, ou plusieurs (ambigu) */
    exactMatchId: exact.length === 1 ? exact[0].id : null,
  };
}



/** Fiche d'une machine : la machine, son journal des statuts, ses attributions et ses transferts. */
export async function getMachine(machineId: string, db: Db = getDb()) {
  const [machine] = await machinesByIds(db, [machineId]);
  if (!machine) throw machineNotFound();
  const [changes, assignments, transfers] = await Promise.all([
    db.machineStatusChange.findMany({ where: { machine_id: machineId }, orderBy: [{ created_at: "asc" }, { id: "asc" }] }),
    db.orderLineAssignment.findMany({
      where: { OR: [{ machine_id: machineId }, { order_line: { assignments: { some: { machine_id: machineId } } } }] },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      include: { order_line: { select: { order_id: true, position: true } } },
    }),
    db.machineTransfer.findMany({
      where: { machine_id: machineId },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      include: { from_batch: { select: { id: true, name: true } }, to_batch: { select: { id: true, name: true } } },
    }),
  ]);
  return {
    ...machine,
    /** Journal des statuts, du plus ancien au plus récent */
    statusChanges: changes.map((c) => ({
      id: c.id,
      fromLogistical: c.from_logistical,
      toLogistical: c.to_logistical,
      fromFunctional: c.from_functional,
      toFunctional: c.to_functional,
      note: c.note,
      changedBy: c.changed_by_auth_user_id.toString(),
      createdAt: c.created_at.toISOString(),
    })),
    /**
     * Journal des attributions des lignes où la machine est passée (attribution, remplacement, retrait), du plus
     * ancien au plus récent ; `machineId` : machine donnée à la ligne (null : retirée)
     */
    assignments: assignments.map((a) => ({
      id: a.id,
      lineId: a.order_line_id,
      orderId: a.order_line.order_id,
      position: a.order_line.position,
      machineId: a.machine_id,
      reason: a.reason,
      changedBy: a.changed_by_auth_user_id?.toString() ?? null,
      createdAt: a.created_at.toISOString(),
    })),
    /** Transferts palette → lot de stock */
    transfers: transfers.map((t) => ({
      id: t.id,
      from: t.from_batch,
      to: t.to_batch,
      reason: t.reason,
      note: t.note,
      changedBy: t.changed_by_auth_user_id.toString(),
      createdAt: t.created_at.toISOString(),
    })),
  };
}



const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());



/** Ligne de la vue batch_machine_summary en camelCase (sans batchId ni batchStatus). */
async function machineSummary(db: Db, batchId: string) {
  const [row] = await db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM "batch_machine_summary" WHERE "batch_id" = ${batchId}::uuid`;
  if (!row) throw batchNotFound();
  return Object.fromEntries(
    Object.entries(row)
      .filter(([k]) => k !== "batch_id" && k !== "batch_status")
      .map(([k, v]) => [camel(k), v]),
  ) as Record<string, number | string | null>;
}



type LineRow = {
  id: string;
  order_id: string;
  position: number;
  paid_at: Date | null;
  contact_email: string | null;
  auth_user_id: bigint;
  amount: bigint;
  configuration_id: string;
  machine_id: string | null;
  serial: string | null;
  logistical_status: MachineLogisticalStatus | null;
  functional_status: MachineFunctionalStatus | null;
  surplus_rank: number | null;
  degraded_accepted_at: Date | null;
  batch_kind: BatchKind;
  batch_status: BatchStatus;
  refund_cause: string | null;
  /** Valeurs d'option à kit que la configuration exige (configuration_mounting) */
  required_mounting: string[];
  /** Montage et état de la machine conformes à la configuration (machine_fits_configuration) ; null sans machine */
  fits: boolean | null;
};



/** Libellés (menu, valeur) de valeurs d'option, dans l'ordre des menus. */
async function mountingItems(db: Db, ids: readonly string[]): Promise<Map<string, MountingItem>> {
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<{ id: string; option: string; value: string }[]>`
    SELECT v."id", o."title" AS "option", v."label" AS "value"
    FROM "OptionValue" v JOIN "Option" o ON o."id" = v."option_id" WHERE v."id" = ANY(${[...ids]}::uuid[])`;
  return new Map(rows.map((r) => [r.id, { optionValueId: r.id, option: r.option, value: r.value }]));
}



/** Lignes payées actives d'un lot, premier payé d'abord, avec leur configuration et leur rang de surplus. */
async function activeLines(db: Db, batchId: string) {
  const rows = await db.$queryRaw<LineRow[]>`
    SELECT l."id", l."order_id", l."position", o."paid_at", o."contact_email", u."auth_user_id", l."amount", l."configuration_id",
      l."machine_id", m."serial", m."logistical_status"::text AS "logistical_status",
      m."functional_status"::text AS "functional_status", s."rank" AS "surplus_rank",
      (SELECT a."degraded_accepted_at" FROM "OrderLineAssignment" a WHERE a."order_line_id" = l."id"
        ORDER BY a."created_at" DESC, a."id" DESC LIMIT 1) AS "degraded_accepted_at",
      b."kind"::text AS "batch_kind", b."status"::text AS "batch_status",
      "configuration_mounting"(l."configuration_id") AS "required_mounting",
      CASE WHEN m."id" IS NULL THEN NULL ELSE "machine_fits_configuration"(m, l."configuration_id") END AS "fits",
      "machine_refund_cause"(CASE WHEN m."functional_status" = 'faulty' THEN 'faulty' WHEN m."logistical_status" = 'lost' THEN 'lost'
        WHEN m."functional_status" = 'degraded' THEN 'degraded' END)::text AS "refund_cause"
    FROM "OrderLine" l
    JOIN "Order" o ON o."id" = l."order_id"
    JOIN "Batch" b ON b."id" = l."batch_id"
    JOIN "User" u ON u."id" = o."user_id"
    LEFT JOIN "Machine" m ON m."id" = l."machine_id"
    LEFT JOIN "batch_surplus_lines"(${batchId}::uuid) s ON s."line_id" = l."id"
    WHERE l."batch_id" = ${batchId}::uuid AND l."refund_id" IS NULL AND o."status" = 'paid'
    ORDER BY o."paid_at", o."id", l."position"`;
  const items = await db.configurationItem.findMany({
    where: { configuration_id: { in: rows.map((r) => r.configuration_id) } },
    include: { option: { select: { title: true, position: true } }, option_value: { select: { label: true } } },
  });
  const labels = await mountingItems(db, [...new Set(rows.flatMap((r) => r.required_mounting))]);
  return rows.map((r) => ({
    lineId: r.id,
    orderId: r.order_id,
    position: r.position,
    paidAt: r.paid_at?.toISOString() ?? null,
    customer: { authUserId: r.auth_user_id.toString(), contactEmail: r.contact_email },
    amount: r.amount.toString(),
    /** Choix de la configuration (menus dans l'ordre du lot) : options à monter */
    configuration: items
      .filter((i) => i.configuration_id === r.configuration_id)
      .sort((a, b) => a.option.position - b.option.position || a.option.title.localeCompare(b.option.title))
      .map((i) => ({ option: i.option.title, value: i.option_value.label })),
    machineId: r.machine_id,
    machineSerial: r.serial,
    /**
     * Montage que la ligne exige (valeurs d'option à kit de sa configuration ; vide = machine brute) et conformité de sa
     * machine : `conform` false = attribuée mais pas montée comme la commande (à corriger avant l'envoi, la base refuse
     * la remise au transporteur) ; null sans machine
     */
    mounting: {
      required: r.required_mounting.flatMap((id) => labels.get(id) ?? []),
      conform: r.fits,
    },
    /**
     * Actions que la base acceptera sur cette ligne (l'UI propose seulement celles-ci) : `canAssign` (sans machine ;
     * palette : du Contrôle à En transit, lot de stock : toujours), `canReplace` et `canRemove` (avec une machine pas
     * encore remise au transporteur ni livrée ; lot annulé : aucune)
     */
    canAssign: r.machine_id === null && r.batch_status !== "cancelled" && (r.batch_kind === "stock" || ASSIGNABLE_PALETTE.has(r.batch_status)),
    canReplace: r.machine_id !== null && r.batch_status !== "cancelled" && !SHIPPED.has(r.logistical_status!),
    canRemove: r.machine_id !== null && r.batch_status !== "cancelled" && !SHIPPED.has(r.logistical_status!),
    /** Machine à remplacer (faulty, lost) ou attribuée dégradée (decision tracée) ; null sinon */
    problem: lineProblem(r),
    /** Motif du remboursement de cette ligne si on l'annule (table MachineRefundCause, cas de la machine) ; null sans problème */
    refundCause: r.refund_cause as RefundCause | null,
    /** Rang dans batch_surplus_lines (ligne payée en trop : lignes à servir d'abord, paiement le plus récent d'abord dans chaque groupe) ; null sinon */
    surplusRank: r.surplus_rank,
    /** Machine dégradée attribuée : instant où le client l'a acceptée (le client est celui de la ligne) ; null sinon */
    degradedAcceptedAt: r.degraded_accepted_at?.toISOString() ?? null,
  }));
}



type LineView = Awaited<ReturnType<typeof activeLines>>[number];



const mountingKey = (items: readonly { optionValueId: string }[]) =>
  items.map((i) => i.optionValueId).sort().join(",");



/**
 * Machines que la ligne peut recevoir : attribuables, au montage exact de la configuration, prêtes si la ligne a des
 * kits (même règle que machine_fits_configuration, que la base applique à l'attribution).
 */
function fittingMachines(machines: MachineDto[], lines: LineView[]) {
  const byLine = new Map<string, string[]>();
  for (const line of lines) {
    const key = mountingKey(line.mounting.required);
    byLine.set(
      line.lineId,
      machines
        .filter(
          (m) =>
            m.assignable && mountingKey(m.mounting) === key && (key === "" || m.logisticalStatus === "ready"),
        )
        .map((m) => m.id),
    );
  }
  return byLine;
}



/**
 * Plan de montage : ce que le technicien doit monter. Une entrée par montage exigé par des lignes payées (kits
 * d'options) : lignes à servir (sans machine, ou machine non conforme), machines déjà en montage ou prêtes avec ce
 * montage et libres, reste à monter. Le technicien ne choisit pas : il monte ce que dit le plan.
 */
function mountingPlan(machines: MachineDto[], lines: LineView[]) {
  const plan = new Map<string, { items: MountingItem[]; lines: number; inPreparation: number; ready: number }>();
  for (const line of lines) {
    const key = mountingKey(line.mounting.required);
    if (key === "") continue;
    const entry = plan.get(key) ?? { items: line.mounting.required, lines: 0, inPreparation: 0, ready: 0 };
    if (line.machineId === null || line.mounting.conform === false) entry.lines++;
    plan.set(key, entry);
  }
  // Une machine déjà attribuée mais pas encore conforme (en cours de montage) compte pour sa propre ligne
  const unfinished = new Set(lines.filter((l) => l.mounting.conform === false).map((l) => l.lineId));
  for (const m of machines) {
    const entry = plan.get(mountingKey(m.mounting));
    if (!entry || (m.line && !unfinished.has(m.line.lineId)) || m.functionalStatus === "faulty") continue;
    if (m.logisticalStatus === "in_preparation") entry.inPreparation++;
    if (m.logisticalStatus === "ready") entry.ready++;
  }
  return [...plan.entries()].map(([key, e]) => ({
    key,
    optionValueIds: e.items.map((i) => i.optionValueId),
    items: e.items,
    lines: e.lines,
    inPreparation: e.inPreparation,
    ready: e.ready,
    toBuild: Math.max(0, e.lines - e.inPreparation - e.ready),
  }));
}



/** Machines et commandes d'un lot : résumé (vue), machines (ordre de création), lignes payées (premier payé d'abord). */
export async function getBatchMachines(batchId: string, db: Db = getDb()) {
  const summary = await machineSummary(db, batchId);
  const [rows, lines, batch] = await Promise.all([
    selectMachines(db, Prisma.sql`m."batch_id" = ${batchId}::uuid`, Prisma.sql`ORDER BY m."created_at", m."id"`),
    activeLines(db, batchId),
    db.batch.findUnique({ where: { id: batchId }, select: { kind: true, status: true } }),
  ]);
  // « Machine en plus » : seulement une palette pleine (aucune machine encore attendue) ; la base et receiveExtraMachines tranchent
  const canReceiveExtra =
    batch?.kind === "wholesale" &&
    batch.status !== "cancelled" &&
    rows.length > 0 &&
    !rows.some((r) => r.logistical_status === "expected");
  // Aucune machine libre pour remplacer une ligne (sert à proposer l'annulation de la ligne ou de la facture à la place)
  const replacementAvailable = (await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS "n" FROM "Machine" m JOIN "Batch" b ON b."id" = m."batch_id"
    WHERE m."batch_id" = ${batchId}::uuid AND "machine_in_hand"(m."logistical_status") AND m."functional_status" = 'ok'
      AND (b."kind" = 'wholesale' OR "machine_sellable"(m))
      AND NOT EXISTS (SELECT 1 FROM "OrderLine" l WHERE l."machine_id" = m."id" AND l."refund_id" IS NULL)`)[0].n > 0;
  const machines = await machinesDto(db, rows);
  const fitting = fittingMachines(machines, lines);
  return {
    summary,
    machines,
    lines: lines.map((l) => ({ ...l, fittingMachineIds: fitting.get(l.lineId) ?? [] })),
    mountingPlan: mountingPlan(machines, lines),
    canReceiveExtra,
    replacementAvailable,
  };
}



type StockRow = {
  model_id: string;
  model_name: string;
  stock_batch_id: string | null;
  stock_batch_name: string | null;
  stock_batch_status: BatchStatus | null;
  expected: number;
  to_check: number;
  sellable: number;
  available: number;
  reserved: number;
  assigned: number;
  degraded: number;
  assigned_degraded: number;
  faulty: number;
  in_palettes: number;
  in_palettes_degraded: number;
};



/** Stock par modèle (vue model_stock_summary), modèles par nom. */
export async function listModelStock() {
  const rows = await getDb().$queryRaw<StockRow[]>`
    SELECT s."model_id", mo."name" AS "model_name", s."stock_batch_id", b."name" AS "stock_batch_name",
      s."stock_batch_status"::text AS "stock_batch_status", s."expected", s."to_check", s."sellable", s."available",
      s."reserved", s."assigned", s."assigned_degraded", s."degraded", s."faulty", s."in_palettes", s."in_palettes_degraded"
    FROM "model_stock_summary" s
    JOIN "Model" mo ON mo."id" = s."model_id"
    LEFT JOIN "Batch" b ON b."id" = s."stock_batch_id"
    ORDER BY mo."name", mo."id"`;
  return {
    items: rows.map((r) => ({
      model: { id: r.model_id, name: r.model_name },
      /** Lot de stock du modèle ; null tant qu'il n'existe pas (créé au premier transfert, clôture ou création) */
      stockBatch:
        r.stock_batch_id === null
          ? null
          : {
              id: r.stock_batch_id,
              name: r.stock_batch_name!,
              status: r.stock_batch_status!,
              statusLabel: batchStatusLabel("stock", r.stock_batch_status!),
            },
      expected: r.expected,
      toCheck: r.to_check,
      sellable: r.sellable,
      available: r.available,
      reserved: r.reserved,
      assigned: r.assigned,
      /** Parmi `assigned`, les machines dégradées (corrigées après l'attribution) */
      assignedDegraded: r.assigned_degraded,
      /** En main, dégradées, d'aucune ligne : jamais vendables depuis le stock */
      degraded: r.degraded,
      faulty: r.faulty,
      inPalettes: r.in_palettes,
      /** Parmi `inPalettes`, les machines dégradées */
      inPalettesDegraded: r.in_palettes_degraded,
    })),
  };
}
