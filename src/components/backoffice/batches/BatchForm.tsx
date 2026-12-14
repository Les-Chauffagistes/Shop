"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BatchKind } from "../../../../prisma/generated/enums";
import { EDITABLE_FIELDS, type BatchField } from "@/server/batch-status";
import type { BatchDetail } from "@/server/batches";
import { eurosToCents, formatCents } from "@/lib/decimal";
import { api, ApiFailure, detailOf, toFailure } from "@/lib/api-client";
import { ConfirmDialog } from "../ConfirmDialog";
import { ErrorAlert, Field, MoneyInput, splitFieldFailure } from "../ui";
import { useUnsavedChanges } from "./UnsavedChanges";
import { MAX_QUANTITY, MAX_PURCHASE_CENTS, MAX_RESALE_CENTS, ORDERED_STATUSES, defaultNameOf, optionsFromModel, settingsFromBatch, hiddenFromBatch, EMPTY_SETTING, baseline, sameSetting, sameSet, reconcileAfterSave, type ModelSummary, type ModelDetail, type OptionValueRow, type OptionRow, type Setting, type BatchDraft, type FormValues } from "./batch-draft";
import { OptionsRefusal, OfferDialog, OptionSettings } from "./BatchOptionSettings";

/** Confirmation demandée avant d'envoyer l'enregistrement (`sent` : valeurs des champs à l'envoi). */
type Pending =
  | { kind: "ordered"; body: Record<string, unknown>; sent: FormValues }
  | { kind: "hidden_choices"; message: string; body: Record<string, unknown>; sent: FormValues }
  | { kind: "withdrawn_choices"; message: string; wishlists: number | null; body: Record<string, unknown>; sent: FormValues };



/**
 * Création d'un lot (sans `batch`) ou modification de ses réglages (avec `batch`) :
 * seuls les champs de `batch.editableFields` sont actifs ; le serveur reste seul juge.
 */
export function BatchForm({
  models,
  batch,
  kind: createKind = "wholesale",
  initialModel,
  draft,
  onSubmitStart,
  onSaved,
  onConflict,
}: Readonly<{
  models: ModelSummary[];
  batch?: BatchDetail;
  /** Type du lot à créer (sans `batch`) : palette par défaut, ou lot de stock (ni quantité ni prix d'achat) */
  kind?: BatchKind;
  initialModel?: ModelDetail | null;
  /** Saisies reprises par-dessus les valeurs du lot (après un conflit) */
  draft?: BatchDraft;
  onSubmitStart?: () => void;
  /**
   * Lot enregistré (le lot renvoyé par l'API), avec un message de confirmation éventuel.
   * `adopted` : le formulaire a déjà repris cette version en place (sans être recréé), en gardant
   * les champs modifiés pendant l'envoi ; sinon l'appelant doit le recréer sur `saved`.
   */
  onSaved?: (saved: BatchDetail, message?: string, adopted?: boolean) => void;
  /** Lot modifié entre-temps (409 batch_modified) : la saisie est remise à l'appelant */
  onConflict?: (message: string, draft: BatchDraft) => void;
}>) {
  const router = useRouter();
  const kind = batch?.kind ?? createKind;
  const stock = kind === "stock";
  // Création : un lot naît en brouillon (en pause pour un lot de stock), ses champs modifiables sont ceux du brouillon,
  // plus le modèle (choisi à la création, jamais modifiable ensuite sur un lot de stock)
  const editable = new Set<BatchField>(batch ? batch.editableFields : [...EDITABLE_FIELDS[kind].draft, "modelId"]);
  const can = (field: BatchField) => editable.has(field);
  const lockHint = (field: BatchField) =>
    batch && !can(field) ? `Non modifiable au statut « ${batch.statusLabel} ».` : undefined;

  // Valeurs du serveur au chargement : `expectedUpdatedAt` et détection des saisies non enregistrées
  // (mises à jour en place par la réponse d'un enregistrement, voir reconcileAfterSave)
  const [initial, setInitial] = useState(() => (batch ? baseline(batch) : null));
  const [modelId, setModelId] = useState(batch?.model.id ?? initialModel?.id ?? "");
  const [quantity, setQuantity] = useState(draft?.quantity ?? initial?.quantity ?? "");
  const [purchasePrice, setPurchasePrice] = useState(draft?.purchasePrice ?? initial?.purchasePrice ?? "");
  const [resalePrice, setResalePrice] = useState(draft?.resalePrice ?? initial?.resalePrice ?? "");
  const [name, setName] = useState(draft?.name ?? initial?.name ?? "");
  const [options, setOptions] = useState<OptionRow[] | null>(
    batch?.options ?? (initialModel ? optionsFromModel(initialModel) : null),
  );
  const [settings, setSettings] = useState<Record<string, Setting>>(() =>
    initial ? { ...initial.settings, ...draft?.settings } : {},
  );
  const [hidden, setHidden] = useState<string[]>(draft?.hidden ?? initial?.hidden ?? []);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsFailure, setOptionsFailure] = useState<ApiFailure | null>(null);
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [confirm, setConfirm] = useState<Pending | null>(null);
  const [offering, setOffering] = useState<{ value: OptionValueRow; menu: string } | null>(null);

  // Menus d'options du modèle choisi (création, ou changement de modèle en brouillon)
  const request = useRef(0);
  async function selectModel(id: string) {
    setModelId(id);
    setOptionsFailure(null);
    const ticket = ++request.current;
    if (!id) {
      setOptions(null);
      setHidden([]);
      return;
    }
    if (id === batch?.model.id) {
      setOptions(batch.options);
      setSettings(settingsFromBatch(batch));
      setHidden(hiddenFromBatch(batch));
      return;
    }
    setOptionsLoading(true);
    try {
      const model = await api<ModelDetail>("GET", `/api/backoffice/models/${id}`);
      if (ticket !== request.current) return; // réponse périmée : un autre modèle a été choisi
      setOptions(optionsFromModel(model));
      setSettings({});
      setHidden([]);
    } catch (error) {
      if (ticket === request.current) setOptionsFailure(toFailure(error));
    } finally {
      if (ticket === request.current) setOptionsLoading(false);
    }
  }

  const model = models.find((m) => m.id === modelId);
  const qty = Number(quantity);
  const qtyValid = quantity.trim() !== "" && Number.isInteger(qty) && qty >= 1 && qty <= MAX_QUANTITY;
  const purchaseCents = eurosToCents(purchasePrice);
  const purchaseValid = purchaseCents !== null && BigInt(purchaseCents) >= 1n && BigInt(purchaseCents) <= MAX_PURCHASE_CENTS;
  const resaleCents = resalePrice.trim() === "" ? null : eurosToCents(resalePrice);
  const resaleValid =
    resalePrice.trim() === "" || (resaleCents !== null && BigInt(resaleCents) >= 1n && BigInt(resaleCents) <= MAX_RESALE_CENTS);
  const placeholderName = stock ? "Stock {modèle}" : "{quantité} {modèle}";
  const defaultName = model && (stock || qtyValid) ? defaultNameOf(kind, model.name, String(qty)) : placeholderName;

  const errors = {
    model: touched && !modelId ? "Choisissez un modèle." : null,
    quantity: touched && !stock && !qtyValid ? "Nombre entier de machines compris entre 1 et 10 000." : null,
    purchase: touched && !stock && !purchaseValid ? "Montant en euros compris entre 0,01 et 100 000 000,00, ex. 15 000." : null,
    resale: touched && !resaleValid ? "Montant en euros compris entre 0,01 et 1 000 000,00, ex. 1 800." : null,
  };

  const setting = (valueId: string) => settings[valueId] ?? EMPTY_SETTING;
  const updateSetting = (valueId: string, patch: Partial<Setting>) =>
    setSettings((s) => ({ ...s, [valueId]: { ...(s[valueId] ?? EMPTY_SETTING), ...patch } }));
  const toggleHidden = (optionId: string, hide: boolean) =>
    setHidden((h) => (hide ? [...h.filter((id) => id !== optionId), optionId] : h.filter((id) => id !== optionId)));

  function buildOptionValues(): { ok: true; value: object[] } | { ok: false; message: string } {
    const out: object[] = [];
    for (const o of options ?? []) {
      for (const v of o.values) {
        if (v.availability === "not_offered") continue; // à proposer d'abord (« Proposer sur ce lot »)
        const s = setting(v.id);
        const override = s.priceOverride.trim() === "" ? null : eurosToCents(s.priceOverride);
        if (s.priceOverride.trim() !== "" && override === null) {
          return { ok: false, message: `Prix pour ce lot invalide pour « ${v.label} » : montant en euros attendu.` };
        }
        if (v.isDefault && override !== null && override !== "0") {
          return {
            ok: false,
            message: `« ${v.label} » est la valeur par défaut du menu « ${o.title} » : elle reste gratuite, son prix pour ce lot ne peut être que 0.`,
          };
        }
        const maxQty = s.maxQty.trim() === "" ? null : Number(s.maxQty);
        if (maxQty !== null && !(Number.isInteger(maxQty) && maxQty >= 0)) {
          return { ok: false, message: `Quantité maximale invalide pour « ${v.label} » : entier positif ou vide.` };
        }
        if (s.enabled && override === null && maxQty === null) continue;
        out.push({ optionValueId: v.id, enabled: s.enabled, priceOverride: override, maxQty });
      }
    }
    return { ok: true, value: out };
  }

  /** Champs dont la valeur diffère de celle chargée du serveur. */
  function currentDraft(): BatchDraft {
    if (!initial) return {};
    const out: BatchDraft = {};
    if (modelId !== initial.modelId) out.modelId = modelId;
    if (quantity.trim() !== initial.quantity) out.quantity = quantity;
    if (purchasePrice.trim() !== initial.purchasePrice) out.purchasePrice = purchasePrice;
    if (resalePrice.trim() !== initial.resalePrice) out.resalePrice = resalePrice;
    if (name.trim() !== initial.name) out.name = name;
    if (modelId === initial.modelId) {
      const changed = Object.entries(settings).filter(([id, s]) => !sameSetting(s, initial.settings[id] ?? EMPTY_SETTING));
      if (changed.length > 0) out.settings = Object.fromEntries(changed);
      if (!sameSet(hidden, initial.hidden)) out.hidden = hidden;
    }
    return out;
  }

  // Saisies non enregistrées : signalées aux actions qui rechargent le lot (transitions, propositions)
  const dirty = batch ? Object.keys(currentDraft()).length > 0 : false;
  const { setDirty } = useUnsavedChanges();
  useEffect(() => {
    setDirty(dirty);
  }, [dirty, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  /** Valeurs actuelles des champs, lues au moment de l'envoi et à la réponse du serveur. */
  const values = useRef<FormValues | null>(null);
  useLayoutEffect(() => {
    values.current = { modelId, quantity, purchasePrice, resalePrice, name, settings, hidden };
  });

  async function send(body: Record<string, unknown>, sent: FormValues) {
    setPending(true);
    setFailure(null);
    try {
      if (batch) {
        const saved = await api<BatchDetail>("PATCH", `/api/backoffice/batches/${batch.id}`, body);
        setConfirm(null);
        // Le formulaire reprend la version enregistrée sans être recréé : une saisie faite pendant
        // l'envoi n'est pas écrasée, ni par cette réponse ni par le rafraîchissement de la page
        const next = reconcileAfterSave(values.current ?? sent, sent, saved);
        setInitial(baseline(saved));
        if (next.modelId === saved.model.id) setOptions(saved.options);
        setModelId(next.modelId);
        setQuantity(next.quantity);
        setPurchasePrice(next.purchasePrice);
        setResalePrice(next.resalePrice);
        setName(next.name);
        setSettings(next.settings);
        setHidden(next.hidden);
        onSaved?.(saved, undefined, true);
        router.refresh();
      } else {
        const created = await api<BatchDetail>("POST", "/api/backoffice/batches", body);
        router.push(`/backoffice/lots/${created.id}`);
      }
    } catch (error) {
      const route = routeSendFailure(toFailure(error), body, sent, onConflict !== undefined);
      if (route.kind === "redirect") router.push(route.url);
      else if (route.kind === "confirm") setConfirm(route.pending);
      else if (route.kind === "conflict") {
        setConfirm(null);
        onConflict?.(route.message, currentDraft());
      } else {
        setConfirm(null);
        setFailure(route.failure);
      }
    } finally {
      setPending(false);
    }
  }

  /** Corps de la requête : seuls les champs modifiables, avec la version lue pour détecter un conflit. */
  function buildBody(optionValue: unknown): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (!batch && stock) body.kind = "stock";
    if (can("modelId")) body.modelId = modelId;
    if (can("quantity")) body.quantity = qty;
    if (can("purchasePrice")) body.purchasePrice = purchaseCents;
    if (can("resaleUnitPrice")) {
      if (!batch || resaleCents !== null || batch.status === "draft") body.resaleUnitPrice = resaleCents;
    }
    if (can("name")) body.name = name.trim() || null;
    if (can("optionAvailability") || can("optionMaxQty")) body.optionValues = optionValue;
    if (can("hiddenOptions")) {
      const menus = new Set((options ?? []).map((o) => o.id));
      body.hiddenOptions = hidden.filter((id) => menus.has(id));
    }
    if (!batch && body.resaleUnitPrice === null) delete body.resaleUnitPrice;
    // Version lue au chargement : le serveur refuse (409 batch_modified) si le lot a changé depuis
    if (batch) body.expectedUpdatedAt = batch.updatedAt;
    return body;
  }

  async function submit(e: React.SubmitEvent) {
    e.preventDefault();
    setTouched(true);
    setFailure(null);
    onSubmitStart?.();
    if (!modelId || (!stock && (!qtyValid || !purchaseValid)) || !resaleValid) return; // erreurs affichées (touched)
    const optionValues = buildOptionValues();
    if (!optionValues.ok) {
      setFailure(new ApiFailure(0, "local", optionValues.message));
      return;
    }
    const body = buildBody(optionValues.value);

    const sent: FormValues = { modelId, quantity, purchasePrice, resalePrice, name, settings, hidden };
    if (orderedChange) {
      setConfirm({ kind: "ordered", body, sent });
      return;
    }
    await send(body, sent);
  }

  // Palette déjà commandée au fournisseur : quantité ou prix d'achat modifiés seulement après confirmation
  const orderedChange =
    batch &&
    ORDERED_STATUSES.has(batch.status) &&
    initial &&
    (quantity.trim() !== initial.quantity || purchasePrice.trim() !== initial.purchasePrice);

  const anyEditable = editable.size > 0;
  const unitCost = purchaseValid && qtyValid ? (BigInt(purchaseCents!) / BigInt(qty)).toString() : null;
  // Alerte de marge, non bloquante : revente unitaire × quantité < prix d'achat du lot entier
  // (comparaison exacte en centimes, sans arrondir le coût par machine)
  const belowCost =
    unitCost !== null && resaleValid && resaleCents !== null && BigInt(resaleCents) * BigInt(qty) < BigInt(purchaseCents!);
  const marginWarning = belowCost
    ? `Prix de revente inférieur au coût d'achat d'une machine (${formatCents(unitCost)}) : le lot serait vendu à perte. Vous pouvez tout de même enregistrer.`
    : null;
  // Menu « choix » réduit à moins de deux valeurs sur un lot publié : refus affiché avec les options
  const { fieldError: menuWithoutChoice, rest: formFailure } = splitFieldFailure(failure, "menu_without_choice");

  return (
    <>
      <form className="bo-form" onSubmit={submit} noValidate>
        <div className="bo-fields">
          <Field
            label="Modèle de mineur"
            error={errors.model}
            hint={
              lockHint("modelId") ??
              (batch ? undefined : (
                <>
                  Absent de la liste ? <Link href="/backoffice/modeles/nouveau?retour=lot">Créer un modèle</Link>
                </>
              ))
            }
          >
            {(p) => (
              <select
                {...p}
                className="bo-select"
                value={modelId}
                onChange={(e) => selectModel(e.target.value)}
                disabled={!can("modelId")}
                required
              >
                <option value="">Choisir un modèle…</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {!stock && (
            <>
              <Field label="Quantité de machines" error={errors.quantity} hint={lockHint("quantity") ?? "Entre 1 et 10 000."}>
                {(p) => (
                  <input
                    {...p}
                    className="bo-input bo-num"
                    type="number"
                    min={1}
                    max={MAX_QUANTITY}
                    step={1}
                    value={quantity}
                    onChange={(e) => setQuantity(e.target.value)}
                    disabled={!can("quantity")}
                    required
                  />
                )}
              </Field>
              <Field
                label="Prix d'achat du lot"
                error={errors.purchase}
                hint={
                  lockHint("purchasePrice") ??
                  (unitCost ? `Prix du lot entier, soit ${formatCents(unitCost)} par machine (indicatif).` : "Prix du lot entier.")
                }
              >
                {(p) => <MoneyInput {...p} value={purchasePrice} onChange={setPurchasePrice} disabled={!can("purchasePrice")} required />}
              </Field>
            </>
          )}
          <Field
            label="Prix de revente unitaire"
            optional={!batch || batch.status === "draft"}
            error={errors.resale}
            hint={lockHint("resaleUnitPrice") ?? `Prix d'une machine pour le client. Requis pour ${stock ? "mettre le lot en vente" : "publier le lot"}.`}
            warning={marginWarning}
          >
            {(p) => <MoneyInput {...p} value={resalePrice} onChange={setResalePrice} disabled={!can("resaleUnitPrice")} />}
          </Field>
          <Field
            label="Nom du lot"
            optional
            wide
            hint={lockHint("name") ?? `Laissé vide, le lot s'appelle « ${defaultName} »${stock ? "" : " et suit la quantité"}.`}
          >
            {(p) => (
              <input
                {...p}
                className="bo-input"
                value={name}
                placeholder={defaultName}
                onChange={(e) => setName(e.target.value)}
                maxLength={120}
                disabled={!can("name")}
              />
            )}
          </Field>
        </div>
        {orderedChange && (
          <div className="bo-alert bo-alert-warning" role="note">
            Ce lot est déjà commandé au fournisseur (statut « {batch.statusLabel} »). Ne modifiez la
            quantité ou le prix d&apos;achat que pour corriger une erreur de saisie ou refléter ce qui a réellement été
            acheté : une confirmation vous sera demandée.
          </div>
        )}

        <fieldset style={{ border: 0 }}>
          <legend className="bo-label" style={{ fontSize: 16, marginBottom: 4 }}>
            Options d&apos;achat pour ce lot
          </legend>
          <p className="bo-hint mb-12">
            Décochez une valeur pour la retirer de ce lot. Un prix vide reprend le prix du catalogue ; une quantité vide est
            illimitée. La valeur par défaut d&apos;un menu est toujours proposée et gratuite. Un menu masqué n&apos;est pas
            présenté au client : sa valeur par défaut s&apos;applique d&apos;office.
          </p>
          {menuWithoutChoice && <OptionsRefusal message={menuWithoutChoice} />}
          <OptionSettings
            options={options}
            loading={optionsLoading}
            failure={optionsFailure}
            hasModel={Boolean(modelId)}
            setting={setting}
            update={updateSetting}
            hidden={hidden}
            toggleHidden={toggleHidden}
            initialHidden={initial?.hidden ?? []}
            canAvailability={can("optionAvailability")}
            canMaxQty={can("optionMaxQty")}
            canHide={can("hiddenOptions")}
            showUsage={Boolean(batch)}
            statusLabel={batch ? batch.statusLabel : ""}
            onOffer={(value, menu) => setOffering({ value, menu })}
          />
        </fieldset>

        <ErrorAlert failure={formFailure} />
        {menuWithoutChoice && (
          <p className="bo-field-error" style={{ marginTop: -8 }}>
            Rien n&apos;a été enregistré : corrigez les options du lot ci-dessus.
          </p>
        )}
        {anyEditable ? (
          <div className="bo-actions">
            <button type="submit" className="bo-btn bo-btn-primary" disabled={pending}>
              {submitLabel(pending, Boolean(batch), stock)}
            </button>
            {!batch && (
              <span className="bo-hint">
                {stock
                  ? "Il naît en pause : mettez-le en vente quand des machines sont contrôlées."
                  : "Le lot reste invisible des clients tant qu'il n'est pas publié."}
              </span>
            )}
          </div>
        ) : (
          <p className="bo-hint">Ce lot est terminé : plus rien n&apos;est modifiable.</p>
        )}
      </form>

      {/* Hors du formulaire : un formulaire de dialogue imbriqué soumettrait aussi celui du lot */}
      <ConfirmDialog
        open={confirm !== null}
        title={confirmCopy(confirm?.kind).title}
        confirmLabel={confirmCopy(confirm?.kind).confirmLabel}
        cancelLabel="Ne rien enregistrer"
        pending={pending}
        onConfirm={() => {
          if (!confirm) return;
          void send(confirm.kind === "ordered" ? confirm.body : { ...confirm.body, confirmResetChoices: true }, confirm.sent);
        }}
        onClose={() => setConfirm(null)}
      >
        {confirm?.kind === "hidden_choices" && (
          <>
            <div className="bo-alert bo-alert-warning">{confirm.message}</div>
            <p>
              Les clients concernés garderont leur manifestation d&apos;intérêt, avec la valeur par défaut (gratuite) dans
              ce menu.
            </p>
          </>
        )}
        {confirm?.kind === "withdrawn_choices" && (
          <>
            <div className="bo-alert bo-alert-warning">{confirm.message}</div>
            <p>
              {confirm.wishlists !== null && (
                <>
                  <strong>
                    {confirm.wishlists} manifestation{confirm.wishlists > 1 ? "s" : ""} d&apos;intérêt
                  </strong>{" "}
                  concernée{confirm.wishlists > 1 ? "s" : ""}.{" "}
                </>
              )}
              Elles reviennent tout de suite à la valeur par défaut du menu (gratuite) ; les clients gardent leur machine
              souhaitée et leur priorité, et sont prévenus dans « Mes intérêts ».
            </p>
          </>
        )}
        {confirm?.kind !== "hidden_choices" && confirm?.kind !== "withdrawn_choices" && batch && initial && (
            <>
              <p>
                Ce lot est déjà commandé au fournisseur (statut « {batch.statusLabel} »). Vérifiez que ce
                changement reflète ce qui a réellement été acheté :
              </p>
              <ul style={{ marginLeft: 18 }}>
                {quantity.trim() !== initial.quantity && (
                  <li>
                    Quantité : {initial.quantity} → <strong>{quantity.trim()}</strong>
                  </li>
                )}
                {purchasePrice.trim() !== initial.purchasePrice && purchaseCents && (
                  <li>
                    Prix d&apos;achat du lot : {formatCents(batch.purchasePrice)} → <strong>{formatCents(purchaseCents)}</strong>
                  </li>
                )}
              </ul>
            </>
        )}
      </ConfirmDialog>

      {batch && (
        <OfferDialog
          batch={batch}
          offering={offering}
          onClose={() => setOffering(null)}
          onOffered={(saved, label) => {
            setOffering(null);
            onSaved?.(saved, `« ${label} » est maintenant proposée sur ce lot.`);
            router.refresh();
          }}
        />
      )}
    </>
  );
}



function submitLabel(pending: boolean, editing: boolean, stock: boolean): string {
  if (pending) return "Enregistrement…";
  if (editing) return "Enregistrer les modifications";
  return stock ? "Créer le lot de stock" : "Créer le lot en brouillon";
}



function confirmCopy(kind: string | undefined): { title: string; confirmLabel: string } {
  if (kind === "hidden_choices") return { title: "Masquer ce menu ?", confirmLabel: "Masquer et ramener au défaut" };
  if (kind === "withdrawn_choices") return { title: "Retirer cette option ?", confirmLabel: "Retirer et ramener au défaut" };
  return { title: "Modifier un lot déjà commandé ?", confirmLabel: "Enregistrer quand même" };
}



type SendRoute =
  | { kind: "redirect"; url: string }
  | { kind: "confirm"; pending: Pending }
  | { kind: "conflict"; message: string }
  | { kind: "show"; failure: ApiFailure };



/** Que faire d'un refus du serveur à l'enregistrement : ouvrir le lot existant, demander confirmation, signaler un conflit ou afficher l'erreur. */
function routeSendFailure(f: ApiFailure, body: Record<string, unknown>, sent: FormValues, canResolveConflict: boolean): SendRoute {
  const existing = f.code === "stock_batch_exists" ? detailOf(f, "batchId") : null;
  // Un seul lot de stock par modèle : on ouvre celui qui existe
  if (existing) return { kind: "redirect", url: `/backoffice/lots/${existing}?existant=1` };
  // Masquer ramène des choix de clients au défaut : l'admin confirme, puis on renvoie la même requête
  if (f.code === "hidden_menu_has_choices") {
    return { kind: "confirm", pending: { kind: "hidden_choices", message: f.message, body, sent } };
  }
  // Retirer une valeur ramène des manifestations d'intérêt au défaut : même confirmation, même renvoi
  if (f.code === "withdrawn_value_has_choices") {
    const count = f.details?.wishlists;
    const wishlists = typeof count === "number" ? count : null;
    return { kind: "confirm", pending: { kind: "withdrawn_choices", message: f.message, wishlists, body, sent } };
  }
  if (f.code === "batch_modified" && canResolveConflict) return { kind: "conflict", message: f.message };
  return { kind: "show", failure: f };
}
