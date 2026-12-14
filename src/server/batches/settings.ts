import { z } from "zod";
import { type MenuState, planHiddenWrites, planSettingWrites, type SettingRow } from "../batch-settings";
import { ApiError } from "../errors";
import type { Tx } from "../types";
import { unknownOptionValue } from "./shared";
import { optionValueSettings } from "./inputs";

// ─── Réglages d'options par lot ───

type Setting = z.output<typeof optionValueSettings>[number];



/** Valide les réglages contre le modèle ; écarte ceux qui n'ont aucun effet (hériter du catalogue). */
export async function resolveSettings(tx: Tx, modelId: string, settings: Setting[]): Promise<SettingRow[]> {
  const values = await tx.optionValue.findMany({
    where: { id: { in: settings.map((s) => s.optionValueId) }, option: { model_id: modelId } },
    select: { id: true, option_id: true, is_default: true, label: true },
  });
  const byId = new Map(values.map((v) => [v.id, v]));
  const rows: SettingRow[] = [];
  for (const s of settings) {
    const value = byId.get(s.optionValueId);
    if (!value) throw unknownOptionValue();
    if (value.is_default) assertDefaultSetting(value.label, s);
    if (s.enabled && s.priceOverride === null && s.maxQty === null) continue;
    rows.push({ ...s, optionId: value.option_id });
  }
  return rows;
}



/** Le défaut d'un menu n'est jamais retiré et reste gratuit (pas de dérogation non nulle). */
export function assertDefaultSetting(label: string, s: { enabled: boolean; priceOverride: bigint | null }) {
  if (!s.enabled) {
    throw new ApiError(
      409,
      "default_value_withdrawn",
      `« ${label} » est la valeur par défaut de son menu : elle ne peut pas être retirée du lot (masquez plutôt le menu).`,
    );
  }
  if (s.priceOverride !== null && s.priceOverride !== 0n) {
    throw new ApiError(422, "default_value_not_free", `« ${label} » est la valeur par défaut de son menu : elle reste gratuite.`);
  }
}



export const settingData = (batchId: string, modelId: string, r: SettingRow) => ({
  batch_id: batchId,
  model_id: modelId,
  option_id: r.optionId,
  option_value_id: r.optionValueId,
  enabled: r.enabled,
  price_override: r.priceOverride,
  max_qty: r.maxQty,
});



/** Écrit les réglages ligne par ligne (voir planSettingWrites) ; ne supprime qu'en brouillon. */
export async function writeSettings(tx: Tx, batchId: string, modelId: string, current: SettingRow[], next: SettingRow[], draft: boolean) {
  const writes = planSettingWrites(current, next, { draft });
  if (writes.remove.length > 0) {
    await tx.batchOptionValue.deleteMany({ where: { batch_id: batchId, option_value_id: { in: writes.remove } } });
  }
  for (const r of writes.update) {
    await tx.batchOptionValue.update({
      where: { batch_id_option_value_id: { batch_id: batchId, option_value_id: r.optionValueId } },
      data: { enabled: r.enabled, price_override: r.priceOverride, max_qty: r.maxQty },
    });
  }
  if (writes.create.length > 0) {
    await tx.batchOptionValue.createMany({ data: writes.create.map((r) => settingData(batchId, modelId, r)) });
  }
}



/** Masque exactement les menus `hidden` (voir planHiddenWrites) ; jamais de suppression. */
export async function writeHidden(tx: Tx, batchId: string, modelId: string, menus: MenuState[], hidden: ReadonlySet<string>) {
  const writes = planHiddenWrites(menus, hidden);
  for (const w of writes.update) {
    await tx.batchOption.update({
      where: { batch_id_option_id: { batch_id: batchId, option_id: w.optionId } },
      data: { hidden: w.hidden },
    });
  }
  if (writes.create.length > 0) {
    await tx.batchOption.createMany({
      data: writes.create.map((optionId) => ({ batch_id: batchId, model_id: modelId, option_id: optionId, hidden: true })),
    });
  }
}



export const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x));



/** Nom par défaut : « {quantité} {modèle} » pour une palette, « Stock {modèle} » pour le lot de stock (quantité NULL). */
export const defaultName = (quantity: number | null, modelName: string) =>
  quantity === null ? `Stock ${modelName}` : `${quantity} ${modelName}`;
