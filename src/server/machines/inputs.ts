import { MAX_CSV_LENGTH } from "@/lib/machine-csv";
import { z } from "zod";
import { MachineFunctionalStatus, MachineLogisticalStatus } from "../../../prisma/generated/client";
import { intBetween, optionalText } from "../http";

// ─── Entrées ───

export const logistical = z.enum(MachineLogisticalStatus);


export const functional = z.enum(MachineFunctionalStatus);



const uniqueIds = (max: number, what: string) =>
  z
    .array(z.uuid())
    .min(1, { error: `Choisissez au moins une ${what}` })
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, { error: `Une ${what} est listée deux fois` });



/** Numéro de série : texte court, espaces de bord retirés. */
export const serial = z.string().trim().min(1, { error: "Numéro de série vide" }).max(100, { error: "100 caractères au plus" });



/**
 * Numéros de série collés en bloc (une ligne par machine) : lignes vides ignorées, doublons refusés. Appariés dans
 * l'ordre aux machines reçues.
 */
const serialList = z
  .array(z.string().trim().max(100, { error: "100 caractères au plus" }))
  .max(10_000)
  .transform((lines) => lines.filter((l) => l !== ""))
  .refine((lines) => new Set(lines).size === lines.length, { error: "Un numéro de série est collé deux fois" });



const hashboardValue = z.enum(["ok", "degraded", "dead"], { error: "État de hashboard attendu : ok, degraded ou dead" });



export const hashboards = z
  .array(z.strictObject({ index: z.int().min(0).max(19), status: hashboardValue }))
  .max(20)
  .refine((h) => new Set(h.map((x) => x.index)).size === h.length, { error: "Une hashboard est listée deux fois" });



export const trackingUrl = z
  .string()
  .trim()
  .max(500, { error: "500 caractères au plus" })
  .refine((url) => url === "" || /^https?:\/\/\S+$/i.test(url), { error: "Lien http:// ou https:// attendu" })
  .nullable()
  .transform((url) => url || null);



/** Suivi du transporteur (facultatif) ; `null` ou `""` efface. */
const tracking = {
  carrier: optionalText(100),
  trackingNumber: optionalText(100),
  trackingUrl,
};



/**
 * Lignes annoncées par `409 machine_shortage` (`details.refunds[].lineId`), renvoyées telles quelles pour confirmer
 * leur remboursement : la requête est refusée si la liste ne correspond plus (autre paiement entre-temps).
 */
const confirmRefunds = z.array(z.uuid()).max(1000).optional();



const statusItem = z.strictObject({
  machineId: z.uuid(),
  /** Statuts affichés (obligatoires) : 409 machine_status_changed s'ils ont changé entre-temps */
  from: z.strictObject(
    { logistical, functional },
    { error: "Statuts affichés attendus : renvoyez logistical et functional de la machine affichée" },
  ),
  to: z
    .strictObject({ logistical: logistical.optional(), functional: functional.optional() })
    .refine((to) => to.logistical !== undefined || to.functional !== undefined, {
      error: "Indiquez le statut logistique ou l'état fonctionnel visé",
    }),
  /** Hashboards saisies avec le changement ; `to.functional: "ok"` sans liste : toutes OK */
  hashboards: hashboards.optional(),
  note: optionalText(1000).optional(),
  /** Remise au transporteur : transporteur, numéro et lien de suivi */
  tracking: z.strictObject(tracking).partial().optional(),
  /**
   * « Démarrer le montage » : valeurs d'option à kit qu'on monte sur la machine (le plan de montage du lot dit lesquelles) ;
   * `[]` = machine brute. Remplace le montage déclaré ; absent = inchangé.
   */
  mounting: z.array(z.uuid()).max(50).optional(),
});



export const statusChangesInput = z
  .strictObject({
    items: z
      .array(statusItem)
      .min(1, { error: "Au moins une machine" })
      .max(1000)
      .refine((items) => new Set(items.map((i) => i.machineId)).size === items.length, {
        error: "Une machine est listée deux fois",
      }),
    confirmRefunds,
  })
  .superRefine((input, ctx) => {
    input.items.forEach((item, i) => {
      if (item.mounting && item.to.logistical !== "in_preparation" && item.to.logistical !== "ready") {
        ctx.addIssue({ code: "custom", path: ["items", i, "mounting"], message: "Le montage se déclare au démarrage du montage" });
      }
      if (item.tracking && item.to.logistical !== "in_transit") {
        ctx.addIssue({ code: "custom", path: ["items", i, "tracking"], message: "Le suivi se donne à la remise au transporteur" });
      }
    });
  });



/** Retour du rebut vers « En stock » : motif obligatoire (`422 note_required` sinon). */
export const scrapReturnInput = z.strictObject({ note: optionalText(1000).optional() });



export const hashboardsInput = z.strictObject({
  hashboards: hashboards.refine((h) => h.length > 0, { error: "Au moins une hashboard" }),
});



/** « Tout OK » : hashboards toutes OK et machine OK (contrôle ou recontrôle après un retour en main). */
export const checkOkInput = z.strictObject({
  machineIds: uniqueIds(1000, "machine"),
  /** Obligatoire pour corriger une machine déjà saisie dégradée ou défectueuse */
  note: optionalText(1000).optional(),
});



/**
 * Import CSV du contrôle (`name,serial,board1_statut,…`) : le fichier est du texte dans un corps JSON (l'API n'accepte
 * que `application/json`). `dryRun` : analyse seule, rien n'est écrit.
 */
export const importChecksInput = z.strictObject({
  modelId: z.uuid(),
  csv: z.string().max(MAX_CSV_LENGTH, { error: "Fichier trop gros" }),
  dryRun: z.boolean().default(false),
  confirmRefunds,
});



export const expectedUpdatedAt = z.iso.datetime({
  offset: true,
  error: "Horodatage ISO 8601 attendu : renvoyez tel quel le champ updatedAt de la machine",
});



export const machinePatch = z.strictObject({
  expectedUpdatedAt,
  serial: serial.nullable().optional(),
  psuSerial: serial.nullable().optional(),
  note: optionalText(1000).optional(),
  ...z.strictObject(tracking).partial().shape,
});



/**
 * Réception en bloc des machines attendues d'un lot (palette ou réassort du lot de stock). Au choix :
 * `machineIds` (ces machines), sinon `serials` (autant de machines attendues que de numéros, les plus anciennes
 * d'abord), sinon `count` (défaut : toutes les attendues). `serials` est apparié dans l'ordre aux machines reçues.
 */
export const receptionInput = z
  .strictObject({
    machineIds: uniqueIds(10_000, "machine").optional(),
    serials: serialList.optional(),
    count: intBetween(1, 10_000, "Nombre entier de machines").optional(),
  })
  .superRefine((input, ctx) => {
    if (input.machineIds && input.count !== undefined) {
      ctx.addIssue({ code: "custom", path: ["count"], message: "Choisissez des machines ou un nombre, pas les deux" });
    }
    if (input.serials && input.count !== undefined && input.serials.length > 0 && input.serials.length !== input.count) {
      ctx.addIssue({ code: "custom", path: ["count"], message: "Autant de machines que de numéros de série" });
    }
    if (input.machineIds && input.serials && input.serials.length > 0 && input.serials.length !== input.machineIds.length) {
      ctx.addIssue({ code: "custom", path: ["serials"], message: "Un numéro de série par machine choisie (ou aucun)" });
    }
  });



/** Machines reçues en plus d'une palette pleine : créées reçues au lot de stock du modèle. */
export const extraMachinesInput = z
  .strictObject({
    serials: serialList.optional(),
    count: intBetween(1, 1000, "Nombre entier de machines").optional(),
    note: optionalText(500).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.serials && input.serials.length > 0 && input.count !== undefined && input.count !== input.serials.length) {
      ctx.addIssue({ code: "custom", path: ["count"], message: "Autant de machines que de numéros de série" });
    }
  });



export const reason = optionalText(500);



export const assignmentInput = z.strictObject({
  /** Machine affichée pour la ligne (`null` si aucune) : 409 assignment_changed si elle a changé */
  expectedMachineId: z.uuid({ error: "Machine affichée attendue (null si aucune)" }).nullable(),
  /** Nouvelle machine ; `null` retire la machine (motif obligatoire) */
  machineId: z.uuid().nullable(),
  /** Obligatoire pour un remplacement, un retrait ou une machine dégradée */
  reason: reason.optional(),
  /**
   * Acceptation explicite du client pour une machine dégradée (jalon 5 bis) : `true` seulement si le client a
   * accepté la machine ; la base enregistre le client de la ligne et l'instant. Sans effet pour une machine OK.
   * Machine dégradée sans cette acceptation : `422 degraded_acceptance_required`.
   */
  customerAcceptsDegraded: z.boolean().optional(),
  confirmRefunds,
});



export const replacementInput = z.strictObject({
  expectedMachineId: z.uuid({ error: "Machine affichée attendue" }),
  reason: z.string().trim().min(1, { error: "Motif obligatoire" }).max(500, { error: "500 caractères au plus" }),
  confirmRefunds,
});



const csv = <T extends z.ZodType<unknown, string>>(item: T) =>
  z
    .string()
    .optional()
    .transform((raw) => (raw ? raw.split(",").filter(Boolean) : []))
    .pipe(z.array(item));



export const machineListQuery = z.object({
  batchId: z.uuid().optional(),
  modelId: z.uuid().optional(),
  /** Statuts logistiques, séparés par des virgules */
  logistical: csv(logistical),
  /** États fonctionnels, séparés par des virgules */
  functional: csv(functional),
  /** Recherche dans les numéros de série (machine et alimentation), sans tenir compte de la casse */
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});
