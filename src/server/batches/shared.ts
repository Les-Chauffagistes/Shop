import { ApiError } from "../errors";

export const batchNotFound = () => new ApiError(404, "batch_not_found", "Lot introuvable.");



export const unknownOptionValue = () =>
  new ApiError(422, "unknown_option_value", "Une des valeurs d'option indiquées n'appartient pas au modèle du lot.");
