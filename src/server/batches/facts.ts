import { BatchKind, BatchStatus, Prisma } from "../../../prisma/generated/client";
import { type BatchFacts } from "../batch-status";
import { type MenuState } from "../batch-settings";
import type { Db } from "../types";

// ─── Données agrégées d'un lot (compteurs + conditions de transition) ───

/**
 * `Batch.updated_at` (timestamptz(6)) en chaîne ISO UTC sans perte : la base l'écrit à la
 * microseconde (now(), clock_timestamp()), un `Date` JS tronquerait à la milliseconde et le
 * contrôle `expectedUpdatedAt` échouerait sur un lot pourtant inchangé.
 */
const UPDATED_AT_ISO = Prisma.sql`to_char(b."updated_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;



type FactsRow = {
  id: string;
  /** updated_at en ISO 8601 UTC à la microseconde (Date JS : milliseconde seulement) */
  updated_at: string;
  kind: BatchKind;
  quantity: number | null;
  status: BatchStatus;
  capacity: number;
  sellable_machines: number;
  expected_machines: number;
  to_check_machines: number;
  transferred_out: number;
  machines_to_stock: number;
  ok_machines: number;
  degraded_machines: number;
  unsold_degraded: number;
  ok_lines: number;
  unassigned_lines: number;
  lines_to_replace: number;
  lines_to_remount: number;
  surplus_lines: number;
  degraded_lines: number;
  has_resale_price: boolean;
  menus_without_choice: string[];
  paid_lines: number;
  stock_lines: number;
  available_stock: number;
  paid_orders: number;
  pending_orders: number;
  unpaid_pending_orders: number;
  wished_machines: number;
  interested_users: number;
  received_machines: number;
  unchecked_machines: number;
  checked_machines: number;
  assigned_lines: number;
  lines_needing_parts: number;
  undelivered_part_orders: number;
  machines_in_preparation: number;
  shipped_machines: number;
  undelivered_lines: number;
  attention_orders: number;
  blocked_users: number;
  priority_ends_at: Date | null;
};



/**
 * Une requête pour plusieurs lots. Les définitions sont celles de la base, sources uniques avec les triggers :
 * compteurs de machines et de lignes payées lus dans la vue batch_machine_summary (capacité, vendables, reçues,
 * contrôlées, attribuées, en montage, expédiées, invendues…), batch_stock_lines (+ réservations vivantes),
 * batch_available_stock (capacité − lignes payées et réservées), order_holds_stock (facture payée ou réservation
 * vivante). Seuls les compteurs propres aux factures, aux options et aux pièces sont calculés ici.
 */
export async function loadFacts(db: Db, ids: string[]): Promise<Map<string, FactsEntry>> {
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<FactsRow[]>`
    SELECT b."id", ${UPDATED_AT_ISO} AS "updated_at", b."kind"::text AS "kind", b."quantity", b."status"::text AS "status",
      b."resale_unit_price" IS NOT NULL AS "has_resale_price",
      ms."capacity", ms."sellable_machines", ms."expected" AS "expected_machines",
      (ms."unchecked" + ms."to_recheck")::int AS "to_check_machines", ms."transferred_out",
      ms."unsold" AS "machines_to_stock", ms."ok" AS "ok_machines", ms."degraded" AS "degraded_machines",
      ms."unsold_degraded", ms."ok_lines", ms."degraded_lines", ms."unassigned_lines", ms."lines_to_replace", ms."lines_to_remount", ms."surplus_lines",
      ms."received" AS "received_machines", ms."unchecked" AS "unchecked_machines",
      (ms."ok" + ms."degraded" + ms."faulty")::int AS "checked_machines",
      ms."paid_lines", ms."assigned_lines", ms."in_preparation" AS "machines_in_preparation",
      (ms."in_transit" + ms."delivered")::int AS "shipped_machines", ms."undelivered_lines",
      -- Menus visibles (« choix » ou Avec/Sans) qui proposent moins de deux valeurs
      -- (batch_offered_values) : choix sans alternative, ou Avec/Sans dont « Avec » est retiré
      ARRAY(
        SELECT o."title"
        FROM "batch_menus"(b."id") m
        JOIN "Option" o ON o."id" = m."option_id"
        LEFT JOIN (SELECT ov."option_id", count(*) AS "n" FROM "batch_offered_values"(b."id") ov GROUP BY 1) c
          ON c."option_id" = o."id"
        WHERE NOT m."hidden" AND coalesce(c."n", 0) < 2
        ORDER BY o."position", o."title") AS "menus_without_choice",
      (SELECT count(*) FROM "batch_stock_lines"(b."id"))::int AS "stock_lines",
      "batch_available_stock"(b."id") AS "available_stock",
      (SELECT count(*) FROM "Order" o WHERE o."batch_id" = b."id" AND o."status" = 'paid')::int AS "paid_orders",
      (SELECT count(*) FROM "Order" o
        WHERE o."batch_id" = b."id" AND o."status" = 'pending_payment'
          AND "order_holds_stock"(o."status", o."expires_at"))::int AS "pending_orders",
      -- Annulées par une transition qui ferme les commandes (même condition que BatchStatusTransition_cancel_orders)
      (SELECT count(*) FROM "Order" o
        WHERE o."batch_id" = b."id" AND o."status" = 'pending_payment'
          AND o."received_sats" = 0 AND o."expires_at" > now())::int AS "unpaid_pending_orders",
      (SELECT count(*) FROM "Wishlist" w WHERE w."batch_id" = b."id" AND w."cancelled_at" IS NULL)::int AS "wished_machines",
      (SELECT count(DISTINCT w."user_id") FROM "Wishlist" w
        WHERE w."batch_id" = b."id" AND w."cancelled_at" IS NULL)::int AS "interested_users",
      (SELECT count(*) FROM "batch_active_lines"(b."id") a
        WHERE EXISTS (
          SELECT 1 FROM "ConfigurationItem" ci
          JOIN "OptionValuePart" p ON p."option_value_id" = ci."option_value_id"
          WHERE ci."configuration_id" = a."configuration_id"))::int AS "lines_needing_parts",
      (SELECT count(*) FROM "BatchPartOrder" p
        WHERE p."batch_id" = b."id" AND p."status" <> 'delivered')::int AS "undelivered_part_orders",
      -- « À traiter » (needs_admin_attention : décision de l'admin, choix attendu de l'utilisateur, paiement
      -- complet non traité, excédent non remboursé, remboursement sans adresse)
      (SELECT count(*) FROM "order_payment_balance" pb
        WHERE pb."batch_id" = b."id" AND pb."needs_admin_attention")::int AS "attention_orders",
      (SELECT count(*) FROM "order_creation_blocks" ocb WHERE ocb."batch_id" = b."id")::int AS "blocked_users",
      "batch_priority_ends_at"(b."id") AS "priority_ends_at"
    FROM "Batch" b
    JOIN "batch_machine_summary" ms ON ms."batch_id" = b."id"
    WHERE b."id" = ANY(${ids}::uuid[])`;

  return new Map(
    rows.map((r) => {
      const facts: BatchFacts = {
        kind: r.kind,
        status: r.status,
        hasResalePrice: r.has_resale_price,
        availableStock: r.available_stock,
        machinesToStock: r.machines_to_stock,
        menusWithoutChoice: r.menus_without_choice,
        paidOrders: r.paid_orders,
        pendingOrders: r.pending_orders,
        unpaidPendingOrders: r.unpaid_pending_orders,
        receivedMachines: r.received_machines,
        uncheckedMachines: r.unchecked_machines,
        checkedMachines: r.checked_machines,
        assignedLines: r.assigned_lines,
        linesNeedingParts: r.lines_needing_parts,
        undeliveredPartOrders: r.undelivered_part_orders,
        machinesInPreparation: r.machines_in_preparation,
        shippedMachines: r.shipped_machines,
        undeliveredLines: r.undelivered_lines,
        expectedMachines: r.expected_machines,
        surplusLines: r.surplus_lines,
        linesToReplace: r.lines_to_replace,
        linesToRemount: r.lines_to_remount,
        unassignedLines: r.unassigned_lines,
      };
      const counters = {
        /** Machines payées (lignes actives de commandes payées) */
        paidMachines: r.paid_lines,
        /** Machines réservées par une facture en attente (30 min) */
        pendingMachines: r.stock_lines - r.paid_lines,
        /** Payées + réservées : ce qui consomme le stock */
        orderedMachines: r.stock_lines,
        /**
         * Places vendables du lot (batch_capacity) : palette, quantity − transferts vers le stock − machines sorties ;
         * lot de stock, machines vendables + machines des lignes actives
         */
        capacity: r.capacity,
        /**
         * Machines encore vendables (batch_available_stock = capacity − orderedMachines). Non bornée à 0 : une valeur
         * négative signale un lot survendu (impossible après COMMIT, mais visible si une règle change).
         */
        availableStock: r.available_stock,
        /** Machines vendables d'aucune ligne active (lot de stock : « en rayon ») */
        sellableMachines: r.sellable_machines,
        /** Machines attendues (réassort ou palette pas encore reçus) */
        expectedMachines: r.expected_machines,
        /** Machines en main à contrôler : jamais contrôlées, ou à recontrôler depuis leur retour en main */
        toCheckMachines: r.to_check_machines,
        /** Palette : machines transférées vers le lot de stock (0 pour un lot de stock) */
        transferredOut: r.transferred_out,
        /** Machines 100 % opérationnelles (contrôle OK) ; jamais confondues avec les dégradées */
        okMachines: r.ok_machines,
        /** Machines dégradées (hashboard défectueuse) : assignables avec l'acceptation du client, jamais « OK » */
        degradedMachines: r.degraded_machines,
        /** Machines invendues (parties au stock) dont dégradées */
        machinesToStockDegraded: r.unsold_degraded,
        /** Lignes payées dont la machine est OK / dégradée */
        okLines: r.ok_lines,
        degradedLines: r.degraded_lines,
        paidOrders: r.paid_orders,
        pendingOrders: r.pending_orders,
        /** Wishlists actives (une par machine souhaitée) */
        interestedMachines: r.wished_machines,
        interestedUsers: r.interested_users,
        /** Factures « à traiter » (GET /api/backoffice/orders/attention) */
        attentionOrders: r.attention_orders,
        /** Utilisateurs bloqués après trop d'abandons (GET /api/backoffice/order-blocks) */
        blockedUsers: r.blocked_users,
      };
      // used : places de la palette déjà prises (vendues, réservées, transférées, machines hors stock) ; null pour le stock
      return [
        r.id,
        {
          facts,
          counters,
          used: r.quantity === null ? null : r.quantity - r.available_stock,
          updatedAt: r.updated_at,
          priorityEndsAt: r.priority_ends_at?.toISOString() ?? null,
        },
      ] as const;
    }),
  );
}



export type FactsEntry = { facts: BatchFacts; counters: Counters; used: number | null; updatedAt: string; priorityEndsAt: string | null };



type Counters = {
  paidMachines: number;
  pendingMachines: number;
  orderedMachines: number;
  capacity: number;
  availableStock: number;
  sellableMachines: number;
  expectedMachines: number;
  toCheckMachines: number;
  transferredOut: number;
  okMachines: number;
  degradedMachines: number;
  machinesToStockDegraded: number;
  okLines: number;
  degradedLines: number;
  paidOrders: number;
  pendingOrders: number;
  interestedMachines: number;
  interestedUsers: number;
  attentionOrders: number;
  blockedUsers: number;
};



/** Lignes payées ou réservées portant chaque valeur d'option, défauts compris (batch_option_usage, source de max_qty). */
export async function usageByOptionValue(db: Db, batchId: string) {
  const rows = await db.$queryRaw<{ option_value_id: string; used: number }[]>`
    SELECT "option_value_id", "used" FROM "batch_option_usage"(${batchId}::uuid)`;
  return new Map(rows.map((r) => [r.option_value_id, r.used]));
}



/** Menus applicables au lot (batch_menus) et existence de leur ligne BatchOption. */
export async function loadMenus(db: Db, batchId: string): Promise<MenuState[]> {
  return db.$queryRaw<MenuState[]>`
    SELECT m."option_id" AS "optionId", m."hidden",
      EXISTS (SELECT 1 FROM "BatchOption" bo WHERE bo."batch_id" = ${batchId}::uuid AND bo."option_id" = m."option_id") AS "hasRow"
    FROM "batch_menus"(${batchId}::uuid) m`;
}



/**
 * Intérêt des wishlists actives par valeur d'option, défauts compris : machines souhaitées et
 * utilisateurs distincts. Un menu masqué n'a pas d'item (son défaut s'applique d'office) : il
 * n'apparaît pas. `choices` par menu = machines dont le choix n'est pas le défaut, ce que masquer
 * le menu ramènerait au défaut (trigger BatchOption_sync_choices).
 */
export async function wishlistInterest(db: Db, batchId: string) {
  const rows = await db.$queryRaw<
    { option_id: string; option_value_id: string; is_default: boolean; machines: number; users: number }[]
  >`
    SELECT ci."option_id", ci."option_value_id", v."is_default",
      count(*)::int AS "machines", count(DISTINCT w."user_id")::int AS "users"
    FROM "Wishlist" w
    JOIN "ConfigurationItem" ci ON ci."configuration_id" = w."configuration_id"
    JOIN "OptionValue" v ON v."id" = ci."option_value_id"
    WHERE w."batch_id" = ${batchId}::uuid AND w."cancelled_at" IS NULL
    GROUP BY ci."option_id", ci."option_value_id", v."is_default"`;
  const byValue = new Map(rows.map((r) => [r.option_value_id, { machines: r.machines, users: r.users }]));
  const choicesByMenu = new Map<string, number>();
  for (const r of rows) {
    if (!r.is_default) choicesByMenu.set(r.option_id, (choicesByMenu.get(r.option_id) ?? 0) + r.machines);
  }
  return { byValue, choicesByMenu };
}
