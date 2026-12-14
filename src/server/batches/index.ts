/**
 * Lots (backoffice) : création en brouillon (palette ou lot de stock), lecture avec compteurs, modification selon le
 * type et le statut (EDITABLE_FIELDS), changement de statut par le journal BatchStatusTransition, réassort d'un lot
 * de stock (StockRestock) et transfert de machines d'une palette vers le lot de stock (MachineTransfer).
 * Batch.status n'est jamais écrit directement : la base le met à jour à l'insertion d'une transition.
 * Menus et valeurs d'un lot : catalogue vivant en brouillon, instantané à la publication
 * (fonctions SQL batch_menus / batch_offered_values, voir ./batch-settings.ts).
 */

export { batchNotFound } from "./shared";
export { BATCH_LIMITS, batchInput, batchPatch, offerValueInput, transitionInput, restockInput, transferInput, batchListQuery } from "./inputs";
export { loadFacts } from "./facts";
export { listBatches, getBatch } from "./read";
export type { BatchDetail } from "./read";
export { createBatch, updateBatch, offerOptionValue } from "./write";
export { changeBatchStatus } from "./status";
export { restockBatch, listRestocks, transferToStock } from "./stock";
