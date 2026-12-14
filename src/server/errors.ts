import { z, ZodError } from "zod";
import { type Mapped, describeConstraint, INTERNAL, pgFailureOf } from "./db-errors";
import { isCrossOriginWrite } from "./origin";

// Messages de validation par défaut de Zod en français (« UUID invalide », « objet attendu, tableau
// reçu »). Réglage global du module zod, posé ici car toute route importe ce fichier ; les messages
// propres à un champ (`error: "…"`) l'emportent.
z.config(z.locales.fr());

/**
 * Corps JSON de toute réponse d'erreur des routes :
 * `{ "error": { "code": "out_of_stock", "message": "…" } }` (+ `issues` pour une entrée invalide).
 * `code` est stable (le frontend s'y branche), `message` est en français et affichable.
 * Jamais de stack, de requête SQL, de valeur saisie ni de donnée personnelle.
 */
export type ErrorBody = {
  error: {
    code: string;
    message: string;
    issues?: { path: string; message: string }[];
    blockers?: Blocker[];
    details?: ErrorDetails;
  };
};

/**
 * Données structurées d'une erreur, pour que l'UI les affiche sans analyser le message
 * (ex. `{ "cooldownEndsAt": "2026-10-07T14:35:00.000Z" }`, `{ "machinesLeft": 2 }`).
 */
export type ErrorDetails = Record<string, JsonValue>;

/** Valeur JSON des `details` (listes et objets permis : ex. `refunds` d'un manque de machines). */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * Élément qui empêche une opération (suppression refusée, prix figé…), pour que l'UI le nomme
 * et propose un lien : `kind` = "batch" (lot), "option_value" (valeur d'option), "part_order"
 * (commande de produit d'un lot), "stock_movement" (mouvements du stock d'un produit).
 */
export type Blocker = { kind: "batch" | "option_value" | "part_order" | "stock_movement"; id: string; label: string };

/**
 * Erreur métier typée, levée par le domaine ou les gardes et renvoyée telle quelle au client.
 * `details` : données structurées (dates ISO, nombres) ; `retryAfterSeconds` : en-tête `Retry-After` (429).
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly blockers?: Blocker[],
    readonly extra: { details?: ErrorDetails; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// Le catalogue des refus de la base est dans ./db-errors ; ces noms restent importables d'ici.
export {
  CONTACT_EMAIL_REQUIRED,
  EXCESS_ALREADY_DISMISSED,
  NOTHING_TO_DISMISS,
  REFUND_ADDRESS_OFFCHAIN,
  WISHLIST_CONVERTED_CANCEL,
  describeConstraint,
  pgFailureOf,
} from "./db-errors";

/** Erreur métier de la table des refus nommés (`message` : pour préciser le texte standard). */
export const apiErrorOf = (mapped: Mapped, message: string = mapped.message) => new ApiError(mapped.status, mapped.code, message);

type Described = Mapped & Pick<ErrorBody["error"], "issues" | "blockers" | "details"> & { retryAfterSeconds?: number };


function describe(error: unknown): Described {
  if (error instanceof ApiError) {
    const { status, code, message, blockers, extra } = error;
    return {
      status,
      code,
      message,
      ...(blockers ? { blockers } : {}),
      ...(extra.details ? { details: extra.details } : {}),
      ...(extra.retryAfterSeconds !== undefined ? { retryAfterSeconds: extra.retryAfterSeconds } : {}),
    };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      code: "invalid_input",
      message: "Certaines données envoyées sont invalides.",
      issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    };
  }
  return describeConstraint(error) ?? INTERNAL;
}

/** Convertit n'importe quelle erreur en réponse JSON uniforme. */
export function toErrorResponse(error: unknown): Response {
  const { status, code, message, issues, blockers, details, retryAfterSeconds } = describe(error);
  if (status >= 500) logUnexpected(error);
  const body: ErrorBody = {
    error: { code, message, ...(issues ? { issues } : {}), ...(blockers ? { blockers } : {}), ...(details ? { details } : {}) },
  };
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (retryAfterSeconds !== undefined) headers["Retry-After"] = String(Math.max(1, Math.ceil(retryAfterSeconds)));
  return Response.json(body, { status, headers });
}

/** 403 `cross_origin` : écriture venue d'un autre site (CSRF), voir `./origin.ts`. */
export const crossOriginError = () =>
  new ApiError(403, "cross_origin", "Requête refusée : elle ne provient pas de la boutique. Rechargez la page et réessayez.");

/**
 * Enveloppe un handler de route : refuse d'abord une écriture cross-origin (403 `cross_origin`),
 * puis convertit toute erreur levée en réponse JSON uniforme.
 */
export function withErrorHandling<A extends unknown[]>(
  handler: (...args: A) => Promise<Response>,
): (...args: A) => Promise<Response> {
  return async (...args) => {
    try {
      const request = args[0];
      if (request instanceof Request && isCrossOriginWrite(request)) throw crossOriginError();
      return await handler(...args);
    } catch (error) {
      return toErrorResponse(error);
    }
  };
}

// Journal minimal : les messages d'erreur (Prisma, Postgres) peuvent contenir des valeurs
// de lignes, donc des données personnelles. On ne trace que le type, le code et la contrainte.
function logUnexpected(error: unknown) {
  const pg = pgFailureOf(error);
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  console.error(
    JSON.stringify({
      level: "error",
      msg: "unhandled route error",
      name,
      code: typeof code === "string" ? code : undefined,
      sqlstate: pg?.sqlstate,
      constraint: pg?.constraint,
    }),
  );
}
