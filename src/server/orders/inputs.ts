import { z } from "zod";
import { label, optionalText } from "../http";
import { optionalContactEmail } from "../profile";

// ─── Entrées ───

/** Adresse Bitcoin de l'utilisateur pour un remboursement (formats courants, sans vérification de somme de contrôle). */
export const bitcoinAddress = z
  .string({ error: "Adresse Bitcoin attendue" })
  .trim()
  .regex(/^(bc1|tb1|bcrt1|[13mn2])[a-zA-HJ-NP-Z0-9]{25,87}$/, { error: "Adresse Bitcoin attendue" });



export const choices = z.array(z.strictObject({ optionId: z.uuid(), optionValueId: z.uuid() })).max(100);



/** Une machine : la configuration d'une manifestation d'intérêt de l'utilisateur, ou des choix libres. */
const orderLineInput = z
  .strictObject({
    /** Manifestation d'intérêt convertie par cette ligne (sa configuration est reprise, prix relus) */
    wishlistId: z.uuid().optional(),
    /** Choix par menu ; un menu non choisi reçoit sa valeur par défaut (0 €) */
    choices: choices.optional(),
  })
  .refine((line) => !(line.wishlistId && line.choices), {
    error: "Une ligne reprend une manifestation d'intérêt ou porte des choix, pas les deux",
  });



const addressFields = z.strictObject({
  fullName: label(120),
  company: optionalText(120).optional(),
  line1: label(200),
  line2: optionalText(200).optional(),
  postalCode: label(20),
  city: label(120),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, { error: "Code pays à deux lettres attendu (ex. FR)" }),
  phone: optionalText(40).optional(),
});



/** Adresse : une adresse déjà enregistrée de l'utilisateur (`addressId`), ou une nouvelle. */
export const addressInput = z.union([z.strictObject({ addressId: z.uuid() }), addressFields]);



/** Plafond technique d'une requête ; le plafond métier (ShopSettings.order_max_lines) est vérifié ensuite. */
const MAX_LINES_PER_REQUEST = 1000;



export const orderInput = z
  .strictObject({
    batchId: z.uuid(),
    lines: z.array(orderLineInput).min(1, { error: "Au moins une machine attendue" }).max(MAX_LINES_PER_REQUEST),
    billingAddress: addressInput,
    /** Absente : même adresse que la facturation */
    shippingAddress: addressInput.optional(),
    /**
     * Adresse Bitcoin où rembourser, obligatoire (la base l'impose aussi : Order_refund_address_required) ;
     * remplaçable ensuite tant qu'aucun remboursement n'est envoyé
     */
    refundAddress: bitcoinAddress,
    /**
     * E-mail de contact pour cette facture, facultatif si le profil en a un (`profileEmail` de
     * `GET /api/orders/eligibility`) ; un e-mail qui diffère du profil y est mémorisé
     */
    contactEmail: optionalContactEmail,
  })
  .refine(
    (input) => {
      const ids = input.lines.flatMap((l) => (l.wishlistId ? [l.wishlistId] : []));
      return new Set(ids).size === ids.length;
    },
    { error: "Une manifestation d'intérêt est commandée deux fois", path: ["lines"] },
  );



export const orderListQuery = z.object({ batchId: z.uuid().optional() });



export const orderingQuery = z.object({ batchId: z.uuid() });



/**
 * Remboursement du versement partiel ; `refundAddress` facultative : écrite sur la facture (comme
 * `PATCH …/refund-address`), sinon celle déjà saisie sur la facture, sinon l'admin contacte l'utilisateur.
 */
export const userRefundInput = z.strictObject({ refundAddress: bitcoinAddress.optional() });



/** Nouvelle adresse de remboursement de la facture (tant qu'aucun remboursement n'est envoyé) ; elle ne s'efface pas. */
export const refundAddressInput = z.strictObject({ refundAddress: bitcoinAddress });



/** Renoncement : machines visées (absent : toutes les machines encore actives, donc toute la facture). */
export const renounceInput = z.strictObject({
  lineIds: z
    .array(z.uuid())
    .min(1, { error: "Choisissez au moins une machine" })
    .max(1000)
    .refine((ids) => new Set(ids).size === ids.length, { error: "Une machine est listée deux fois" })
    .optional(),
});



/** Corps d'une action sans paramètre (`{}`) : JSON exigé comme toute écriture (protection CSRF). */
export const emptyInput = z.strictObject({});
