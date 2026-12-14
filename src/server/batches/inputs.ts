import { z } from "zod";
import { BatchKind, BatchStatus } from "../../../prisma/generated/client";
import { cents, centsBetween, intBetween, optionalText } from "../http";

// ─── Entrées ───

const statusEnum = z.enum(BatchStatus);



export const maxQty = z.int().min(0).max(1_000_000).nullable();



export const optionValueSettings = z
  .array(
    z.strictObject({
      optionValueId: z.uuid(),
      /** false = valeur retirée pour ce lot */
      enabled: z.boolean().default(true),
      /** Dérogation au prix catalogue, centimes ; null = prix catalogue */
      priceOverride: cents.nullable().default(null),
      /** Nombre maximal de ventes de cette valeur ; null = illimité */
      maxQty: maxQty.default(null),
    }),
  )
  .max(500)
  .refine((settings) => new Set(settings.map((s) => s.optionValueId)).size === settings.length, {
    error: "Une valeur d'option est listée deux fois",
  });



export const hiddenOptions = z
  .array(z.uuid())
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, { error: "Un menu est listé deux fois" });



/** Bornes de saisie (docs/api.md, « Bornes ») : refusent les fautes de frappe, pas les cas réels. */
export const BATCH_LIMITS = {
  maxQuantity: 10_000,
  /** Prix d'achat du lot entier : 0,01 à 100 000 000,00 */
  maxPurchasePrice: 10_000_000_000n,
  /** Prix de revente d'une machine : 0,01 à 1 000 000,00 */
  maxResaleUnitPrice: 100_000_000n,
} as const;



const batchFields = {
  modelId: z.uuid(),
  quantity: intBetween(1, BATCH_LIMITS.maxQuantity, "Nombre entier de machines"),
  purchasePrice: centsBetween(1n, BATCH_LIMITS.maxPurchasePrice),
  resaleUnitPrice: centsBetween(1n, BATCH_LIMITS.maxResaleUnitPrice).nullable(),
  /** Vide ou null : nom par défaut « {quantité} {modèle} » */
  name: optionalText(120),
  /** Réglages par valeur d'option ; liste complète (remplace les réglages existants) */
  optionValues: optionValueSettings,
  /** Menus masqués (identifiants de menus) ; liste complète */
  hiddenOptions,
};



/**
 * Création. `kind` (défaut `wholesale`) est immuable ensuite. Palette : `quantity` et `purchasePrice` obligatoires ;
 * lot de stock (un par modèle) : ni l'un ni l'autre (ils sont portés par ses réassorts).
 */
export const batchInput = z
  .strictObject({
    kind: z.enum(BatchKind).default("wholesale"),
    ...batchFields,
    quantity: batchFields.quantity.optional(),
    purchasePrice: batchFields.purchasePrice.optional(),
    resaleUnitPrice: batchFields.resaleUnitPrice.optional(),
    name: batchFields.name.optional(),
    optionValues: batchFields.optionValues.optional(),
    hiddenOptions: batchFields.hiddenOptions.optional(),
  })
  .superRefine((input, ctx) => {
    for (const field of ["quantity", "purchasePrice"] as const) {
      if (input.kind === "wholesale" && input[field] === undefined) {
        ctx.addIssue({ code: "custom", path: [field], message: "Ce champ est obligatoire pour une palette" });
      }
      if (input.kind === "stock" && input[field] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Un lot de stock n'a ni quantité ni prix d'achat : ils sont portés par ses réassorts",
        });
      }
    }
  });


/**
 * Horodatage ISO 8601 exact de `updatedAt` (jusqu'à la microseconde, précision Postgres).
 * Plus de 6 décimales refusé : Postgres arrondirait et la comparaison ne serait plus exacte.
 */
export const expectedUpdatedAt = z
  .iso.datetime({ offset: true, error: "Horodatage ISO 8601 attendu : renvoyez tel quel le champ updatedAt du lot" })
  .refine((value) => !/\.\d{7,}/.test(value), {
    error: "Horodatage ISO 8601 attendu : renvoyez tel quel le champ updatedAt du lot",
  });



export const batchPatch = z.strictObject({
  ...z.strictObject(batchFields).partial().shape,
  /** `updatedAt` du lot lu par le client : 409 batch_modified si le lot a changé depuis */
  expectedUpdatedAt,
  /**
   * Masquer un menu où des wishlists ont fait un choix, ou retirer une valeur que des wishlists ont choisie,
   * les ramène au défaut : confirmation requise (409 hidden_menu_has_choices, withdrawn_value_has_choices)
   */
  confirmResetChoices: z.literal(true).optional(),
});



/** « Proposer sur ce lot » une valeur ajoutée au catalogue après la publication. */
export const offerValueInput = z.strictObject({
  optionValueId: z.uuid(),
  priceOverride: cents.nullable().default(null),
  maxQty: maxQty.default(null),
});



export const transitionInput = z.strictObject({
  to: statusEnum,
  /** Statut affiché à l'écran (obligatoire) : 409 batch_status_changed s'il a changé entre-temps */
  from: z.enum(BatchStatus, {
    error: "Statut de départ attendu : renvoyez le statut du lot affiché à l'écran",
  }),
  note: optionalText(1000).optional(),
});



/** Réassort d'un lot de stock : machines achetées, prix d'achat total (centimes, 0 admis), note (fournisseur…). */
export const restockInput = z.strictObject({
  quantity: intBetween(1, BATCH_LIMITS.maxQuantity, "Nombre entier de machines"),
  purchasePrice: centsBetween(0n, BATCH_LIMITS.maxPurchasePrice),
  note: optionalText(500).optional(),
});



/** Transfert de machines d'une palette vers le lot de stock de son modèle (motif `admin`). */
export const transferInput = z.strictObject({
  machineIds: z
    .array(z.uuid())
    .min(1, { error: "Choisissez au moins une machine" })
    .max(BATCH_LIMITS.maxQuantity)
    .refine((ids) => new Set(ids).size === ids.length, { error: "Une machine est listée deux fois" }),
  note: optionalText(500).optional(),
});



export const batchListQuery = z.object({
  status: z
    .string()
    .optional()
    .transform((raw) => (raw ? raw.split(",").filter(Boolean) : []))
    .pipe(z.array(statusEnum)),
  modelId: z.uuid().optional(),
  kind: z.enum(BatchKind).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
