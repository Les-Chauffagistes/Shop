import { type BatchStatus, MachineLogisticalStatus } from "../../../prisma/generated/client";
import { ApiError } from "../errors";

export const ASSIGNABLE_PALETTE: ReadonlySet<BatchStatus> = new Set(["inspection", "tuning", "packaging", "in_transit"]);


/** Machine remise au transporteur ou livrée : plus de remplacement ni de retrait (OrderLineAssignment_shipped) */
export const SHIPPED: ReadonlySet<MachineLogisticalStatus> = new Set(["in_transit", "delivered"]);



/** Écritures en bloc (jusqu'à quelques milliers de machines) : délai de transaction relevé (défaut Prisma : 5 s). */
export const BULK = { timeout: 60_000 } as const;



export const machineNotFound = () => new ApiError(404, "machine_not_found", "Machine introuvable.");


/** `422 serial_required` : numéro de série obligatoire dès la réception (`details.machineIds` : machines sans numéro). */
export const serialRequired = (machineIds: readonly string[] = []) =>
  new ApiError(
    422,
    "serial_required",
    "Le numéro de série est obligatoire dès la réception d'une machine : saisissez-le avant de la marquer reçue.",
    undefined,
    machineIds.length > 0 ? { details: { machineIds: [...machineIds] } } : {},
  );


export const lineNotFound = () => new ApiError(404, "line_not_found", "Ligne de commande introuvable.");
