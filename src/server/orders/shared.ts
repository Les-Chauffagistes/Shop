import { ApiError } from "../errors";

export const orderNotFound = () => new ApiError(404, "order_not_found", "Facture introuvable.");
