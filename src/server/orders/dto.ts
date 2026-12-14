import { z } from "zod";
import type { Prisma, RefundFeePayer, RefundKind } from "../../../prisma/generated/client";
import { batchStatusLabel } from "../batch-status";
import { getDb } from "../db";
import { bigintToJson } from "../http";
import { displayStatus, OFFCHAIN_MEANS_LABELS, ORDER_KIND_LABELS, ORDER_STATUS_LABELS, orderKind, REFUND_CAUSE_LABELS } from "../order-rules";
import type { Db } from "../types";
import { orderNotFound } from "./shared";
import { orderListQuery } from "./inputs";
import { loadBalances, type OrderBalance } from "./balance";

// ─── Lecture ───

const orderInclude = {
  batch: { select: { id: true, name: true, kind: true, status: true, model: { select: { id: true, name: true } } } },
  user: { select: { auth_user_id: true, email: true } },
  shipment: true,
  // Ordre de la requête : position posée par la base à l'insertion (unique par facture)
  lines: {
    orderBy: { position: "asc" },
    include: {
      machine: { select: { serial: true } },
      configuration: {
        include: {
          items: {
            include: {
              option: { select: { title: true, position: true } },
              option_value: { select: { label: true, is_default: true } },
            },
          },
        },
      },
    },
  },
  payments: { orderBy: [{ received_at: "asc" }, { id: "asc" }] },
  refunds: { orderBy: [{ created_at: "asc" }, { id: "asc" }] },
  billing_address: true,
  shipping_address: true,
  excess_dismissal: true,
} satisfies Prisma.OrderInclude;



type OrderRow = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;



const REFUND_KIND_LABELS: Record<RefundKind, string> = {
  cancellation: "Annulation",
  discount: "Rabais",
  overpayment: "Excédent",
};



function addressDto(a: OrderRow["billing_address"]) {
  return {
    id: a.id,
    fullName: a.full_name,
    company: a.company,
    line1: a.line1,
    line2: a.line2,
    postalCode: a.postal_code,
    city: a.city,
    country: a.country,
    phone: a.phone,
  };
}



/** Facture au format JSON (utilisateur et backoffice). Montants : centimes et sats en chaînes. */
/** Envoi d'une facture (R6) : transporteur et suivi saisis, dates posées par la base. `null` : pas encore d'envoi. */
export function shipmentDto(
  s: { carrier: string | null; tracking_number: string | null; tracking_url: string | null; shipped_at: Date | null; delivered_at: Date | null } | null,
) {
  return s
    ? {
        carrier: s.carrier,
        trackingNumber: s.tracking_number,
        trackingUrl: s.tracking_url,
        shippedAt: s.shipped_at?.toISOString() ?? null,
        deliveredAt: s.delivered_at?.toISOString() ?? null,
      }
    : null;
}



export function orderDto(o: OrderRow, b: OrderBalance) {
  const status = displayStatus(o.status, o.expires_at, b.now);
  const kind = orderKind(b.statusAtCreation);
  return {
    id: o.id,
    status,
    statusLabel: ORDER_STATUS_LABELS[status],
    /** Précommande, ou commande simple (palette en Tuning ou Packaging à la création, lot de stock) */
    kind,
    kindLabel: ORDER_KIND_LABELS[kind],
    createdAt: o.created_at.toISOString(),
    /** Fin de la réservation (30 min après la création ; 24 h au plus après la prolongation si le paiement a été vu) */
    expiresAt: o.expires_at.toISOString(),
    /** Paiement complet vu avant ses confirmations : le décompte de 30 min s'est arrêté. null sinon */
    paymentSeenAt: o.payment_seen_at?.toISOString() ?? null,
    paidAt: o.paid_at?.toISOString() ?? null,
    cancelledAt: o.cancelled_at?.toISOString() ?? null,
    /**
     * Cause de l'annulation, posée par la base au passage à cancelled et conservée ensuite (facture annulée
     * puis acceptée ou remboursée) : user (le client), batch_closed (le lot a fermé aux commandes : annulé, en
     * transit, clôturé), admin (la boutique). null : facture jamais annulée.
     */
    cancelReason: o.cancel_reason ?? null,
    refundedAt: o.refunded_at?.toISOString() ?? null,
    /** online : tunnel de la boutique ; manual : vente saisie par l'équipe (backoffice) */
    channel: o.channel,
    /** bitcoin (montants en sats) ou offchain (vente manuelle réglée hors chaîne : montants en centimes) */
    paymentMethod: o.payment_method,
    /** Envoi de la facture (transporteur, numéro, lien, dates) ; null tant que rien n'est saisi ni expédié */
    shipment: shipmentDto(o.shipment),
    batch: {
      id: o.batch.id,
      name: o.batch.name,
      /** wholesale (palette) ou stock */
      kind: o.batch.kind,
      status: o.batch.status,
      statusLabel: batchStatusLabel(o.batch.kind, o.batch.status),
      /** Fiche du lot visible par le public (lien « Voir le lot ») */
      isPublic: b.batchPublic,
      /** Le lot accepte encore des commandes (appoint possible) */
      acceptsOrders: b.batchOpen,
      model: o.batch.model,
    },
    /** Total facturé, centimes */
    totalAmount: bigintToJson(o.total_amount),
    payment: {
      method: o.payment_method,
      /** Adresse Bitcoin de cette facture : à payer en une ou plusieurs fois (appoint) ; null hors chaîne */
      address: o.payment_address,
      /** null hors chaîne */
      expectedSats: bigintToJson(o.expected_sats),
      receivedSats: bigintToJson(o.received_sats),
      /** Hors chaîne : centimes encaissés ("0" pour une facture Bitcoin) */
      receivedCents: bigintToJson(b.receivedCents),
      /** Hors chaîne : centimes remboursés, rendus ou à rendre ("0" pour une facture Bitcoin) */
      refundedCents: bigintToJson(b.refundedCents),
      /** Appoint attendu (facture en attente ou expirée) */
      outstandingSats: bigintToJson(b.outstandingSats),
      /** Tout est payé mais la facture n'est pas acceptée (`settling`, `no_room`, `batch_closed`) : rien à payer ; null sinon (contrat : docs/api.md) */
      fullPaymentHold: b.fullPaymentHold,
      /** Sats sortis du solde par les remboursements (frais à la charge de l'utilisateur compris) */
      refundedSats: bigintToJson(b.refundedSats),
      /**
       * Sats reçus que l'équipe doit encore traiter (« à traiter » côté admin) : excédent d'une facture
       * payée, paiement reçu après un remboursement intégral ou une annulation (lot annulé compris), ou sur
       * un lot qui n'accepte plus de commande. "0" : rien. Aucun remboursement automatique : l'équipe contacte l'utilisateur.
       */
      underReviewSats: bigintToJson(b.needsAdminDecision || b.overpaymentUnrefunded ? b.unsettledSats : 0n),
      /**
       * Facture remboursée seulement ("0" sinon) : sats reçus avant le remboursement intégral et restés non
       * traités (excédent d'une commande payée puis annulée en entier, renoncement compris).
       */
      surplusLeftSats: bigintToJson(b.surplusLeftSats),
      /**
       * Facture remboursée seulement ("0" sinon) : sats non traités venus de versements arrivés après le
       * remboursement intégral. Facture remboursée : surplusLeftSats + paidAfterRefundSats = underReviewSats.
       */
      paidAfterRefundSats: bigintToJson(b.paidAfterRefundSats),
    },
    /** Adresse Bitcoin où rembourser (saisie par l'utilisateur ou l'admin) ; null : facture antérieure à l1, pas encore donnée */
    refundAddress: o.refund_address,
    /** E-mail de contact donné pour cette facture (instantané figé) ; null : facture antérieure à la v5i */
    contactEmail: o.contact_email,
    /**
     * Sats reçus classés sans suite par l'équipe (somme au plus égale aux frais réseau d'un remboursement,
     * une fois par facture) ; null : aucun classement
     */
    dismissal: o.excess_dismissal
      ? {
          sats: bigintToJson(o.excess_dismissal.sats),
          networkFeeSats: bigintToJson(o.excess_dismissal.network_fee_sats),
          createdAt: o.excess_dismissal.created_at.toISOString(),
        }
      : null,
    /** Machines dans l'ordre de la requête de création (« Machine 1, 2… ») */
    lines: o.lines.map((l) => ({
      id: l.id,
      position: l.position,
      amount: bigintToJson(l.amount),
      basePrice: bigintToJson(l.configuration.base_price),
      wishlistId: l.wishlist_id,
      refunded: l.refund_id !== null,
      /** « Machine attribuée » (vue client, jalon 5 bis) : une machine est réservée à cette ligne ; jamais son numéro de série (suivi détaillé au jalon 7) */
      machineAssigned: l.machine_id !== null && l.refund_id === null,
      items: [...l.configuration.items]
        .sort((x, y) => x.option.position - y.option.position || x.option.title.localeCompare(y.option.title))
        .map((i) => ({
          optionId: i.option_id,
          optionTitle: i.option.title,
          optionValueId: i.option_value_id,
          label: i.option_value.label,
          isDefault: i.option_value.is_default,
          unitPrice: bigintToJson(i.unit_price),
        })),
    })),
    /** Bitcoin : sortie de transaction (amountSats, txid, vout) ; hors chaîne : encaissement (amountCents, moyen, référence) */
    payments: o.payments.map((p) => ({
      id: p.id,
      method: p.method,
      amountSats: bigintToJson(p.amount_sats),
      txid: p.txid,
      vout: p.vout,
      amountCents: bigintToJson(p.amount_cents),
      offchainMeans: p.offchain_means,
      offchainMeansLabel: p.offchain_means ? OFFCHAIN_MEANS_LABELS[p.offchain_means] : null,
      reference: p.reference,
      receivedAt: p.received_at.toISOString(),
    })),
    refunds: o.refunds.map((r) => ({
      id: r.id,
      /** Moyen de la facture : bitcoin (sats envoyés à une adresse) ou offchain (euros rendus, sans adresse) */
      method: r.method,
      kind: r.kind,
      kindLabel: REFUND_KIND_LABELS[r.kind],
      /** Motif : il fixe qui paie les frais réseau */
      cause: r.cause,
      causeLabel: REFUND_CAUSE_LABELS[r.cause],
      /** Qui l'a décidé : l'utilisateur, l'admin ou le traitement automatique */
      initiatedBy: r.initiated_by,
      /** Centimes remboursés (0 pour un excédent) */
      amount: bigintToJson(r.amount),
      /** Sats versés à l'utilisateur ; null hors chaîne (`amount` en euros) */
      amountSats: bigintToJson(r.amount_sats),
      networkFeeSats: bigintToJson(r.network_fee_sats),
      networkFeePayer: r.network_fee_payer as RefundFeePayer,
      /** Adresse choisie pour ce remboursement (par l'admin), ou celle de l'envoi ; null : celle de la facture */
      destinationAddress: r.destination_address,
      reason: r.reason,
      createdAt: r.created_at.toISOString(),
      /** Envoyé (transaction `reference`) ; null tant que le remboursement n'est pas parti */
      sentAt: r.sent_at?.toISOString() ?? null,
      reference: r.reference,
    })),
    billingAddress: addressDto(o.billing_address),
    shippingAddress: addressDto(o.shipping_address),
    /**
     * Indications pour l'UI (elle n'empêche rien : l'API tranche) : annulation possible (en attente,
     * rien reçu, réservation vivante) ; remboursement du versement possible (paiement partiel, lot
     * ouvert) ; appoint attendu (un premier versement reçu, incomplet) ; renoncement possible (commande
     * payée, lot au plus en Précommande) ; adresse de remboursement modifiable (aucun remboursement envoyé).
     */
    actions: {
      canCancel: status === "pending_payment" && o.received_sats === 0n,
      canRequestRefund: b.userRefundAllowed,
      awaitingTopUp:
        (status === "pending_payment" || status === "expired") && o.received_sats > 0n && b.outstandingSats > 0n && b.batchOpen,
      canRenounce: b.userRenounceAllowed,
      canEditRefundAddress: o.payment_method === "bitcoin" && o.refunds.every((r) => r.sent_at === null),
    },
    /** Facture expirée partiellement payée : l'utilisateur choisit l'appoint ou le remboursement */
    awaitingUserDecision: b.awaitingUserDecision,
  };
}



export type OrderDto = ReturnType<typeof orderDto>;



/** Factures avec leur solde, au format JSON, dans l'ordre de `rows`. */
async function ordersDto(db: Db, rows: OrderRow[]) {
  const balances = await loadBalances(db, rows.map((r) => r.id));
  return rows.map((r) => orderDto(r, balances.get(r.id)!));
}



export function findOrders(db: Db, where: Prisma.OrderWhereInput) {
  return db.order.findMany({ where, include: orderInclude, orderBy: [{ created_at: "desc" }, { id: "asc" }] });
}



/** Factures de l'utilisateur (option : d'un lot), de la plus récente à la plus ancienne. */
export async function listOrders(userId: string, query: z.output<typeof orderListQuery>) {
  const db = getDb();
  const rows = await findOrders(db, { user_id: userId, ...(query.batchId ? { batch_id: query.batchId } : {}) });
  return { items: await ordersDto(db, rows) };
}



/** Une facture de l'utilisateur ; 404 si elle est inconnue ou à un autre utilisateur. */
export async function getOrder(userId: string, orderId: string) {
  const db = getDb();
  const [row] = await findOrders(db, { id: orderId, user_id: userId });
  if (!row) throw orderNotFound();
  return (await ordersDto(db, [row]))[0];
}



/** Adresses enregistrées de l'utilisateur (non archivées), de la plus récente à la plus ancienne. */
export async function listAddresses(userId: string) {
  const rows = await getDb().address.findMany({
    where: { user_id: userId, archived_at: null },
    orderBy: [{ created_at: "desc" }, { id: "asc" }],
  });
  return { items: rows.map(addressDto) };
}
