import type { BatchKind } from "../../../../prisma/generated/enums";
import type { BatchField } from "@/server/batch-status";
import type { BatchDetail } from "@/server/batches";
import type { getModel, listModels } from "@/server/catalog";
import { centsToInput } from "@/lib/decimal";

export type ModelSummary = Awaited<ReturnType<typeof listModels>>["items"][number];


export type ModelDetail = Awaited<ReturnType<typeof getModel>>;



type Availability = BatchDetail["options"][number]["values"][number]["availability"];



/** Menus d'options vus par le formulaire (catalogue, plus l'état sur le lot quand il existe). */
export type OptionValueRow = {
  id: string;
  label: string;
  isDefault: boolean;
  price: string;
  used?: number;
  availability?: Availability;
  canOffer?: boolean;
};


export type OptionRow = {
  id: string;
  title: string;
  hidden?: boolean;
  wishlistChoices?: number;
  values: OptionValueRow[];
};


export type Setting = { enabled: boolean; priceOverride: string; maxQty: string };



/**
 * Saisies non enregistrées d'un formulaire de lot (valeurs brutes des champs), conservées
 * quand l'enregistrement est refusé parce que le lot a changé entre-temps (409 batch_modified).
 */
export type BatchDraft = {
  modelId?: string;
  quantity?: string;
  purchasePrice?: string;
  resalePrice?: string;
  name?: string;
  /** Réglages modifiés, par valeur d'option */
  settings?: Record<string, Setting>;
  /** Menus masqués (liste complète), s'ils ont changé */
  hidden?: string[];
};



/** Bornes de l'API (docs/api.md, « Bornes de saisie »), pour prévenir avant l'envoi. */
export const MAX_QUANTITY = 10_000;


export const MAX_PURCHASE_CENTS = 10_000_000_000n;


export const MAX_RESALE_CENTS = 100_000_000n;



/** Statuts où la palette est déjà commandée au fournisseur (confirmation sur quantité et prix d'achat). */
export const ORDERED_STATUSES: ReadonlySet<BatchDetail["status"]> = new Set([
  "ordering",
  "awaiting_reception",
  "inspection",
  "tuning",
  "packaging",
  "in_transit",
  "closed",
]);



/** Nom par défaut d'un lot : « {quantité} {modèle} » pour une palette, « Stock {modèle} » pour un lot de stock. */
export const defaultNameOf = (kind: BatchKind, model: string, quantity: string) =>
  kind === "stock" ? `Stock ${model}` : `${quantity} ${model}`;



export function optionsFromModel(model: ModelDetail): OptionRow[] {
  return model.options.map((o) => ({
    id: o.id,
    title: o.title,
    values: o.values.map((v) => ({ id: v.id, label: v.label, isDefault: v.isDefault, price: v.price })),
  }));
}



export function settingsFromBatch(batch: BatchDetail): Record<string, Setting> {
  const out: Record<string, Setting> = {};
  for (const o of batch.options) {
    for (const v of o.values) {
      if (v.availability === "not_offered") continue; // pas de réglage : à proposer d'abord
      out[v.id] = {
        enabled: v.enabled,
        priceOverride: v.priceOverride === null ? "" : centsToInput(v.priceOverride),
        maxQty: v.maxQty === null ? "" : String(v.maxQty),
      };
    }
  }
  return out;
}



export const hiddenFromBatch = (batch: BatchDetail) => batch.options.filter((o) => o.hidden).map((o) => o.id);



export const EMPTY_SETTING: Setting = { enabled: true, priceOverride: "", maxQty: "" };



/** Valeurs des champs telles que le serveur les a renvoyées (référence pour détecter les saisies). */
export function baseline(batch: BatchDetail) {
  const quantity = batch.quantity === null ? "" : String(batch.quantity);
  const nameIsDefault = batch.name === defaultNameOf(batch.kind, batch.model.name, quantity);
  return {
    modelId: batch.model.id,
    quantity,
    purchasePrice: centsToInput(batch.purchasePrice),
    resalePrice: centsToInput(batch.resaleUnitPrice),
    name: nameIsDefault ? "" : batch.name,
    settings: settingsFromBatch(batch),
    hidden: hiddenFromBatch(batch),
  };
}



export const sameSetting = (a: Setting, b: Setting) =>
  a.enabled === b.enabled && a.priceOverride.trim() === b.priceOverride.trim() && a.maxQty.trim() === b.maxQty.trim();



export const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));



/**
 * Saisies d'un brouillon reprises sur une version plus récente du lot : seuls les champs encore
 * modifiables à son statut sont repris (le serveur reste seul juge à l'enregistrement).
 */
export function applicableDraft(draft: BatchDraft, batch: BatchDetail): BatchDraft {
  const can = new Set<BatchField>(batch.editableFields);
  const out: BatchDraft = {};
  if (draft.quantity !== undefined && can.has("quantity")) out.quantity = draft.quantity;
  if (draft.purchasePrice !== undefined && can.has("purchasePrice")) out.purchasePrice = draft.purchasePrice;
  if (draft.resalePrice !== undefined && can.has("resaleUnitPrice")) out.resalePrice = draft.resalePrice;
  if (draft.name !== undefined && can.has("name")) out.name = draft.name;
  if (draft.settings && (can.has("optionAvailability") || can.has("optionMaxQty"))) {
    const current = settingsFromBatch(batch);
    const settings: Record<string, Setting> = {};
    for (const [id, s] of Object.entries(draft.settings)) {
      const now = current[id];
      if (!now) continue; // valeur d'un autre modèle, ou plus proposée : plus applicable
      settings[id] = {
        enabled: can.has("optionAvailability") ? s.enabled : now.enabled,
        priceOverride: can.has("optionAvailability") ? s.priceOverride : now.priceOverride,
        maxQty: can.has("optionMaxQty") ? s.maxQty : now.maxQty,
      };
    }
    if (Object.keys(settings).length > 0) out.settings = settings;
  }
  if (draft.hidden && can.has("hiddenOptions")) {
    const menus = new Set(batch.options.map((o) => o.id));
    out.hidden = draft.hidden.filter((id) => menus.has(id));
  }
  return out;
}



/** Description lisible d'un brouillon (« Quantité : 18 »), pour que l'admin sache ce qui n'est pas enregistré. */
export function describeDraft(draft: BatchDraft, batch: BatchDetail, models: { id: string; name: string }[]): string[] {
  const lines: string[] = [];
  const money = (v: string) => (v.trim() === "" ? "vide" : `${v.trim()} €`);
  if (draft.modelId !== undefined) {
    lines.push(`Modèle : ${models.find((m) => m.id === draft.modelId)?.name ?? "autre modèle"} (à choisir de nouveau)`);
  }
  if (draft.quantity !== undefined) lines.push(`Quantité : ${draft.quantity.trim() || "vide"}`);
  if (draft.purchasePrice !== undefined) lines.push(`Prix d'achat du lot : ${money(draft.purchasePrice)}`);
  if (draft.resalePrice !== undefined) lines.push(`Prix de revente unitaire : ${money(draft.resalePrice)}`);
  if (draft.name !== undefined) {
    const name = draft.name.trim() ? `« ${draft.name.trim()} »` : "nom par défaut";
    lines.push(`Nom du lot : ${name}`);
  }
  const labels = new Map(batch.options.flatMap((o) => o.values.map((v) => [v.id, v.label] as const)));
  for (const [id, s] of Object.entries(draft.settings ?? {})) {
    const priceLabel = s.priceOverride.trim() ? `${s.priceOverride.trim()} €` : "du catalogue";
    const parts = [
      s.enabled ? "proposée" : "retirée",
      s.enabled ? `prix ${priceLabel}` : null,
      s.enabled ? `quantité max. ${s.maxQty.trim() || "illimitée"}` : null,
    ].filter(Boolean);
    lines.push(`Option « ${labels.get(id) ?? "?"} » : ${parts.join(", ")}`);
  }
  if (draft.hidden !== undefined) {
    const titles = new Map(batch.options.map((o) => [o.id, o.title]));
    const names = draft.hidden.map((id) => `« ${titles.get(id) ?? "?"} »`);
    lines.push(`Menus masqués : ${names.length > 0 ? names.join(", ") : "aucun"}`);
  }
  return lines;
}



/** Valeurs des champs du formulaire (saisies brutes). */
export type FormValues = ReturnType<typeof baseline>;



/**
 * Nouvel état du formulaire quand le serveur renvoie la version `saved` de son enregistrement :
 * un champ que l'admin n'a pas retouché depuis l'envoi (`sent`) prend la valeur enregistrée (mise
 * en forme par le serveur) ; un champ modifié pendant l'envoi garde la saisie, qui reste « non
 * enregistrée ». Un champ devenu non modifiable prend toujours la valeur du serveur.
 */
export function reconcileAfterSave(
  current: FormValues,
  sent: FormValues,
  saved: BatchDetail,
): FormValues {
  const next = baseline(saved);
  const can = new Set<BatchField>(saved.editableFields);
  const pick = (field: BatchField, key: "quantity" | "purchasePrice" | "resalePrice" | "name") =>
    can.has(field) && current[key] !== sent[key] ? current[key] : next[key];
  const modelKept = can.has("modelId") && current.modelId !== sent.modelId;
  const out: FormValues = {
    modelId: modelKept ? current.modelId : next.modelId,
    quantity: pick("quantity", "quantity"),
    purchasePrice: pick("purchasePrice", "purchasePrice"),
    resalePrice: pick("resaleUnitPrice", "resalePrice"),
    name: pick("name", "name"),
    settings: next.settings,
    hidden: next.hidden,
  };
  if (modelKept) {
    // Autre modèle choisi pendant l'envoi : ses menus et réglages restent ceux de la saisie
    out.settings = current.settings;
    out.hidden = current.hidden;
    return out;
  }
  if (can.has("optionAvailability") || can.has("optionMaxQty")) {
    const settings: Record<string, Setting> = { ...next.settings };
    for (const id of new Set([...Object.keys(current.settings), ...Object.keys(sent.settings)])) {
      const now = current.settings[id] ?? EMPTY_SETTING;
      if (sameSetting(now, sent.settings[id] ?? EMPTY_SETTING) || !next.settings[id]) continue;
      const server = next.settings[id];
      settings[id] = {
        enabled: can.has("optionAvailability") ? now.enabled : server.enabled,
        priceOverride: can.has("optionAvailability") ? now.priceOverride : server.priceOverride,
        maxQty: can.has("optionMaxQty") ? now.maxQty : server.maxQty,
      };
    }
    out.settings = settings;
  }
  if (can.has("hiddenOptions") && !sameSet(current.hidden, sent.hidden)) {
    const menus = new Set(saved.options.map((o) => o.id));
    out.hidden = current.hidden.filter((id) => menus.has(id));
  }
  return out;
}
