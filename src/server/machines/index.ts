/**
 * Machines (backoffice, jalon 5 et refonte R3) : lecture (liste filtrée, fiche, machines et commandes d'un lot,
 * stock par modèle), réception (en bloc, numéros de série collés), machine reçue en plus d'une palette, contrôle
 * (état fonctionnel et hashboards, « Tout OK » en bloc), statuts logistiques jusqu'à la livraison, attribution aux
 * lignes payées (manuelle, automatique, remplacement).
 *
 * Toutes les règles sont celles de la base (migration machines) : le serveur insère dans les journaux
 * (MachineStatusChange, HashboardStatus, OrderLineAssignment) et traduit les refus. Statuts et dates d'une machine
 * ne s'écrivent jamais directement.
 *
 * Machines en moins (« commandes en trop ») : toute écriture qui laisserait un lot avec plus de lignes payées et
 * réservées que de machines utilisables (batch_available_stock < 0, refusée par Batch_stock au COMMIT) est
 * détectée avant le COMMIT ; les lignes à rembourser sont les premières de batch_surplus_lines (paiement le plus
 * récent d'abord parmi les lignes à servir avant celles déjà servies, source unique en base ; seules les lignes dont le remboursement rend une place, `frees_place`, sont retenues). Sans confirmation : `409 machine_shortage` (rien n'est écrit) ; avec
 * `confirmRefunds` = exactement ces lignes : même transaction, factures verrouillées d'abord, lignes annulées par le
 * moteur de remboursement des commandes (cancelOrderLines, frais à la charge de la boutique), puis l'écriture.
 * Ordre des verrous : factures → lignes → machines (par id) → lot(s).
 */

export { machineNotFound, lineNotFound } from "./shared";
export { statusChangesInput, scrapReturnInput, hashboardsInput, checkOkInput, importChecksInput, machinePatch, receptionInput, extraMachinesInput, assignmentInput, replacementInput, machineListQuery } from "./inputs";
export { listMachines, getMachine, getBatchMachines, listModelStock } from "./read";
export type { MachineDto } from "./read";
export { changeMachineStatuses, returnScrappedMachine, setHashboards, checkMachinesOk, updateMachine } from "./status";
export { importMachineChecks } from "./import-checks";
export { receiveMachines, receiveExtraMachines } from "./reception";
export { freeMachinesFor, assignOrderMachines, assignLine, replaceLineMachine, autoAssign } from "./assignment";
