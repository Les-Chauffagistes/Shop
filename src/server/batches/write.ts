import { z } from "zod";
import { machines } from "../../lib/plural";
import { BatchKind, BatchStatus } from "../../../prisma/generated/client";
import { authUserIdToDb } from "../auth";
import { BATCH_FIELD_LABELS, BATCH_STATUS_LABELS, type BatchField, isFieldEditable, menusWithoutChoiceMessage } from "../batch-status";
import { type MenuState, newlyHidden, newlyWithdrawn, type SettingRow, settingsChanges } from "../batch-settings";
import { getDb } from "../db";
import { ApiError, pgFailureOf } from "../errors";
import type { Tx, Actor } from "../types";
import { batchNotFound, unknownOptionValue } from "./shared";
import { batchInput, batchPatch, offerValueInput } from "./inputs";
import { loadFacts, usageByOptionValue, loadMenus, wishlistInterest } from "./facts";
import { getBatch } from "./read";
import { resolveSettings, assertDefaultSetting, settingData, writeSettings, writeHidden, sameSet, defaultName } from "./settings";

// ─── Création ───

const stockBatchExists = (batchId: string) =>
  new ApiError(409, "stock_batch_exists", "Ce modèle a déjà son lot de stock : réassortissez-le plutôt.", undefined, {
    details: { batchId },
  });



/**
 * Crée un lot en brouillon (palette, ou lot de stock du modèle : un seul par modèle, `409 stock_batch_exists` avec
 * l'identifiant du lot existant). Le verrou partagé des lots du modèle sérialise deux créations simultanées du lot de
 * stock ; l'index unique Batch_one_stock_per_model reste le dernier rempart.
 */
export async function createBatch(input: z.output<typeof batchInput>, actor: Actor) {
  const batchId = await getDb().$transaction(async (tx) => {
    const model = await tx.model.findUnique({ where: { id: input.modelId }, select: { id: true, name: true } });
    if (!model) throw new ApiError(422, "unknown_model", "Ce modèle n'existe pas.");
    if (input.kind === "stock") {
      const existing = await tx.batch.findFirst({ where: { model_id: model.id, kind: "stock" }, select: { id: true } });
      if (existing) throw stockBatchExists(existing.id);
    }
    const settings = await resolveSettings(tx, model.id, input.optionValues ?? []);
    const quantity = input.quantity ?? null;
    const batch = await tx.batch.create({
      data: {
        model_id: model.id,
        kind: input.kind,
        name: input.name ?? defaultName(quantity, model.name),
        quantity,
        purchase_price: input.purchasePrice ?? null,
        resale_unit_price: input.resaleUnitPrice ?? null,
      },
    });
    // Création journalisée : première ligne du journal (from_status NULL)
    await tx.batchStatusTransition.create({
      data: { batch_id: batch.id, from_status: null, to_status: "draft", changed_by_auth_user_id: authUserIdToDb(actor.authUserId) },
    });
    await writeSettings(tx, batch.id, model.id, [], settings, true);
    if (input.hiddenOptions?.length) {
      await writeHidden(tx, batch.id, model.id, await loadMenus(tx, batch.id), new Set(input.hiddenOptions));
    }
    return batch.id;
  }).catch(async (error: unknown) => {
    // Création simultanée du lot de stock du modèle : même refus, avec l'identifiant du lot gagnant
    if (pgFailureOf(error)?.constraint === "Batch_one_stock_per_model") {
      const winner = await getDb().batch.findFirst({ where: { model_id: input.modelId, kind: "stock" }, select: { id: true } });
      if (winner) throw stockBatchExists(winner.id);
    }
    throw error;
  });
  return getBatch(batchId);
}



// ─── Modification ───

/**
 * Verrouille le lot (FOR UPDATE) et vérifie qu'il n'a pas changé depuis la lecture du client
 * (autre onglet, autre admin, changement de statut) : comparaison exacte en base, à la microseconde.
 */
async function lockUnchangedBatch(tx: Tx, batchId: string, expectedUpdatedAt: string) {
  const [row] = await tx.$queryRaw<{ unchanged: boolean }[]>`
    SELECT "updated_at" = ${expectedUpdatedAt}::timestamptz AS "unchanged"
    FROM "Batch" WHERE "id" = ${batchId}::uuid FOR UPDATE`;
  if (!row) throw batchNotFound();
  if (!row.unchanged) {
    throw new ApiError(
      409,
      "batch_modified",
      "Le lot a été modifié entre-temps (autre onglet ou autre administrateur). Rechargez la page pour repartir de la version à jour : vos modifications n'ont pas été enregistrées.",
    );
  }
}



/**
 * Horodatage de la base, à la microseconde : Prisma (@updatedAt) écrit l'heure du nœud
 * applicatif à la milliseconde ; deux enregistrements dans la même milliseconde, ou deux
 * nœuds aux horloges décalées, pourraient sinon laisser updated_at inchangé.
 */
export const touchBatch = (tx: Tx, batchId: string) =>
  tx.$executeRaw`UPDATE "Batch" SET "updated_at" = clock_timestamp() WHERE "id" = ${batchId}::uuid`;



function assertFieldsEditable(kind: BatchKind, status: BatchStatus, changed: ReadonlySet<BatchField>) {
  const locked = [...changed].filter((field) => !isFieldEditable(kind, status, field));
  if (locked.length === 0) return;
  const names = locked.map((f) => `« ${BATCH_FIELD_LABELS[f]} »`).join(", ");
  let where = `Au statut « ${BATCH_STATUS_LABELS[status]} »`;
  if (kind === "stock") where = `Sur un lot de stock ${status === "draft" ? "en pause" : "en vente"}`;
  throw new ApiError(409, "batch_field_locked", `${where}, ces champs ne sont pas modifiables : ${names}.`);
}



/** La quantité du lot et les quantités maximales d'option ne passent pas sous ce qui est déjà vendu ou réservé. */
async function assertQuantitiesCoverSales(tx: Tx, batchId: string, quantity: number | null, next: readonly SettingRow[]) {
  const { used } = (await loadFacts(tx, [batchId])).get(batchId)!;
  if (quantity !== null && used !== null && quantity < used) {
    throw new ApiError(
      409,
      "quantity_below_sold",
      `La quantité ne peut pas être inférieure à ${machines(used)} (vendues, réservées ou retirées du stock).`,
    );
  }
  const usage = await usageByOptionValue(tx, batchId);
  if (next.some((s) => s.maxQty !== null && s.maxQty < (usage.get(s.optionValueId) ?? 0))) {
    throw new ApiError(
      409,
      "max_qty_below_sold",
      "Une quantité maximale d'option est inférieure au nombre de machines déjà vendues ou réservées avec cette option.",
    );
  }
}



/** Un menu qu'une commande a déjà choisi ne peut plus être masqué. */
async function assertHiddenMenusNotOrdered(tx: Tx, batchId: string, hiding: string[]) {
  const [{ ordered }] = await tx.$queryRaw<{ ordered: number }[]>`
    SELECT count(DISTINCT c."id")::int AS "ordered"
    FROM "Configuration" c JOIN "ConfigurationItem" ci ON ci."configuration_id" = c."id"
    WHERE c."batch_id" = ${batchId}::uuid AND c."locked_at" IS NOT NULL AND ci."option_id" = ANY(${hiding}::uuid[])`;
  if (ordered > 0) {
    throw new ApiError(
      409,
      "menu_visibility_locked",
      `Des commandes de ce lot ont déjà un choix dans ce menu (${machines(ordered)}) : il ne peut plus être masqué.`,
    );
  }
}



/** Un lot publié ne garde pas de menu visible (« choix » ou Avec/Sans) sans alternative. */
async function assertMenusHaveChoices(tx: Tx, batchId: string) {
  const { facts } = (await loadFacts(tx, [batchId])).get(batchId)!;
  if (facts.menusWithoutChoice.length > 0) {
    throw new ApiError(409, "menu_without_choice", menusWithoutChoiceMessage(facts.menusWithoutChoice));
  }
}



/** Masquer un menu ou retirer une valeur ramène des choix de wishlists au défaut : l'admin doit confirmer. */
async function assertResetChoicesConfirmed(
  tx: Tx,
  batchId: string,
  ctx: { menus: MenuState[]; hiddenAfter: ReadonlySet<string>; current: SettingRow[]; next: SettingRow[] },
) {
  const { menus, hiddenAfter, current, next } = ctx;
  const { choicesByMenu, byValue } = await wishlistInterest(tx, batchId);
  const hiddenReset = newlyHidden(menus, hiddenAfter).reduce((sum, id) => sum + (choicesByMenu.get(id) ?? 0), 0);
  if (hiddenReset > 0) {
    throw new ApiError(
      409,
      "hidden_menu_has_choices",
      `Masquer ce menu ramènera ${hiddenReset} choix de manifestation(s) d'intérêt à la valeur par défaut. Confirmez pour continuer.`,
    );
  }
  // Retirer une valeur ramène tout de suite au défaut les wishlists qui l'avaient choisie (v5j, sondage
  // compris ; les personnes sont prévenues par optionWithdrawals) : l'admin confirme d'abord
  // La disponibilité ne se modifie qu'au brouillon et au sondage (EDITABLE_FIELDS), avant toute commande payée :
  // aucune wishlist n'est encore convertie, le compte (wishlists actives) est exactement celui des personnes prévenues.
  const chosen = newlyWithdrawn(current, next).filter((id) => (byValue.get(id)?.machines ?? 0) > 0);
  if (chosen.length > 0) {
    const values = await tx.optionValue.findMany({ where: { id: { in: chosen } }, select: { label: true } });
    const wishlists = chosen.reduce((sum, id) => sum + byValue.get(id)!.machines, 0);
    const labels = values.map((v) => "« " + v.label + " »").join(", ");
    throw new ApiError(
      409,
      "withdrawn_value_has_choices",
      `Retirer ${labels} du lot ramènera ${wishlists} manifestation(s) d'intérêt à la valeur par défaut du menu (les personnes concernées en seront prévenues, leur priorité est conservée). Confirmez pour continuer.`,
      undefined,
      { details: { wishlists } },
    );
  }
}



/**
 * Modifie un lot. Un champ envoyé avec sa valeur actuelle est ignoré (l'UI peut renvoyer tout
 * le formulaire) ; un champ modifié hors de EDITABLE_FIELDS[statut] donne 409 batch_field_locked.
 * Nom : null le remet au défaut ; sans nom envoyé, un nom par défaut suit quantité et modèle.
 * Masquer un menu où des wishlists ont choisi une autre valeur que le défaut les y ramène :
 * refusé (409 hidden_menu_has_choices) sans `confirmResetChoices: true`. De même pour retirer une
 * valeur choisie par des wishlists (409 withdrawn_value_has_choices).
 */
export async function updateBatch(batchId: string, patch: z.output<typeof batchPatch>) {
  await getDb().$transaction(async (tx) => {
    await lockUnchangedBatch(tx, batchId, patch.expectedUpdatedAt);
    const batch = await tx.batch.findUniqueOrThrow({
      where: { id: batchId },
      include: { model: { select: { name: true } }, option_values: true },
    });
    const draft = batch.status === "draft";

    const modelId = patch.modelId ?? batch.model_id;
    const modelChanged = modelId !== batch.model_id;
    const model = modelChanged ? await tx.model.findUnique({ where: { id: modelId }, select: { name: true } }) : batch.model;
    if (!model) throw new ApiError(422, "unknown_model", "Ce modèle n'existe pas.");
    if (batch.kind === "stock" && (patch.quantity !== undefined || patch.purchasePrice !== undefined)) {
      throw new ApiError(422, "stock_batch_no_quantity", "Un lot de stock n'a ni quantité ni prix d'achat : ils sont portés par ses réassorts.");
    }
    const quantity = patch.quantity ?? batch.quantity;

    const current: SettingRow[] = batch.option_values.map((s) => ({
      optionValueId: s.option_value_id,
      optionId: s.option_id,
      enabled: s.enabled,
      priceOverride: s.price_override,
      maxQty: s.max_qty,
    }));
    // Changer de modèle sans nouveaux réglages efface les réglages (ils visent l'ancien modèle).
    const kept = modelChanged ? [] : current;
    const next = patch.optionValues ? await resolveSettings(tx, modelId, patch.optionValues) : kept;

    const menus = modelChanged ? [] : await loadMenus(tx, batchId);
    const hiddenBefore = new Set(menus.filter((m) => m.hidden).map((m) => m.optionId));
    const hiddenReset = modelChanged ? new Set<string>() : hiddenBefore;
    const hiddenAfter = patch.hiddenOptions ? new Set(patch.hiddenOptions) : hiddenReset;

    const changed = new Set<BatchField>();
    if (modelChanged) changed.add("modelId");
    if (quantity !== batch.quantity) changed.add("quantity");
    if (patch.purchasePrice !== undefined && patch.purchasePrice !== batch.purchase_price) changed.add("purchasePrice");
    if (patch.resaleUnitPrice !== undefined && patch.resaleUnitPrice !== batch.resale_unit_price) changed.add("resaleUnitPrice");
    if (patch.name !== undefined && (patch.name ?? defaultName(quantity, model.name)) !== batch.name) changed.add("name");
    const settings = settingsChanges(modelChanged ? [] : current, next);
    if (settings.availability) changed.add("optionAvailability");
    if (settings.maxQty) changed.add("optionMaxQty");
    if (!sameSet(hiddenBefore, hiddenAfter)) changed.add("hiddenOptions");

    assertFieldsEditable(batch.kind, batch.status, changed);
    if (changed.size === 0) return;

    if (patch.resaleUnitPrice === null && !draft) {
      throw new ApiError(422, "resale_price_required", "Le prix de revente est obligatoire une fois le lot publié.");
    }
    if (changed.has("quantity") || changed.has("optionMaxQty")) await assertQuantitiesCoverSales(tx, batchId, quantity, next);
    // Menu masqué alors qu'une commande y a un choix (configuration figée : la base refuse, BatchOption_hidden_chosen).
    // Seul un lot de stock en pause peut en avoir (une palette masque ses menus avant toute commande).
    if (changed.has("hiddenOptions") && !modelChanged) {
      await assertHiddenMenusNotOrdered(tx, batchId, newlyHidden(menus, hiddenAfter));
    }
    if ((changed.has("hiddenOptions") || changed.has("optionAvailability")) && !modelChanged && !patch.confirmResetChoices) {
      await assertResetChoicesConfirmed(tx, batchId, { menus, hiddenAfter, current, next });
    }

    // Nom par défaut qui suit la quantité et le modèle tant que l'admin ne l'a pas personnalisé
    const followsDefault = batch.name === defaultName(batch.quantity, batch.model.name);
    const unchangedName = followsDefault ? defaultName(quantity, model.name) : batch.name;
    const name = patch.name !== undefined ? (patch.name ?? defaultName(quantity, model.name)) : unchangedName;

    // Réglages et menus référencent (lot, modèle) : ils partent avant un changement de modèle
    // (brouillon seulement, EDITABLE_FIELDS ; la base refuse toute suppression hors brouillon).
    if (modelChanged) {
      await tx.batchOptionValue.deleteMany({ where: { batch_id: batchId } });
      await tx.batchOption.deleteMany({ where: { batch_id: batchId } });
    }
    await tx.batch.update({
      where: { id: batchId },
      data: {
        name,
        model_id: modelId,
        quantity,
        purchase_price: patch.purchasePrice,
        resale_unit_price: patch.resaleUnitPrice,
      },
    });
    if (changed.has("optionAvailability") || changed.has("optionMaxQty") || modelChanged) {
      await writeSettings(tx, batchId, modelId, modelChanged ? [] : current, next, draft);
    }
    if (changed.has("hiddenOptions")) {
      await writeHidden(tx, batchId, modelId, modelChanged ? await loadMenus(tx, batchId) : menus, hiddenAfter);
    }
    // Lot publié : retirer des valeurs ou réafficher un menu ne doit pas laisser un menu visible
    // (« choix » ou Avec/Sans) sans alternative (en brouillon, c'est une condition de publication : evaluateTransition).
    if (!draft && (changed.has("optionAvailability") || changed.has("hiddenOptions"))) {
      await assertMenusHaveChoices(tx, batchId);
    }
    await touchBatch(tx, batchId);
  });
  return getBatch(batchId);
}



/**
 * « Proposer sur ce lot » : rend disponible sur un lot publié (sondage à en transit) une valeur
 * ajoutée au catalogue après sa publication, éventuellement avec une dérogation de prix et une
 * quantité maximale. Le menu doit s'appliquer au lot (instantané de publication).
 */
export async function offerOptionValue(batchId: string, input: z.output<typeof offerValueInput>) {
  await getDb().$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ status: BatchStatus; model_id: string }[]>`
      SELECT "status"::text AS "status", "model_id" FROM "Batch" WHERE "id" = ${batchId}::uuid FOR UPDATE`;
    if (!row) throw batchNotFound();
    if (row.status === "draft") {
      throw new ApiError(
        409,
        "batch_draft",
        "En brouillon, toutes les valeurs du catalogue sont proposées : réglez-les dans le formulaire du lot.",
      );
    }
    if (row.status === "closed" || row.status === "cancelled") {
      throw new ApiError(409, "batch_finished", "Ce lot est clôturé ou annulé : aucune valeur d'option ne peut plus y être proposée.");
    }
    const value = await tx.optionValue.findFirst({
      where: { id: input.optionValueId, option: { model_id: row.model_id } },
      select: { option_id: true, label: true, is_default: true },
    });
    if (!value) throw unknownOptionValue();
    if (value.is_default) assertDefaultSetting(value.label, { enabled: true, priceOverride: input.priceOverride });
    const applicable = await tx.batchOption.count({ where: { batch_id: batchId, option_id: value.option_id } });
    if (applicable === 0) {
      throw new ApiError(409, "option_not_applicable", "Ce menu ne s'applique pas à ce lot : il a été ajouté au modèle après la publication du lot.");
    }
    const exists = await tx.batchOptionValue.count({ where: { batch_id: batchId, option_value_id: input.optionValueId } });
    if (exists > 0) {
      throw new ApiError(409, "option_value_already_offered", `« ${value.label} » est déjà réglée sur ce lot.`);
    }
    await tx.batchOptionValue.create({
      data: settingData(batchId, row.model_id, {
        optionValueId: input.optionValueId,
        optionId: value.option_id,
        enabled: true,
        priceOverride: input.priceOverride,
        maxQty: input.maxQty,
      }),
    });
    await touchBatch(tx, batchId);
  });
  return getBatch(batchId);
}
