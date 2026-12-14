"use client";

import { useEffect, useRef, useState } from "react";
import type { BatchDetail } from "@/server/batches";
import { centsToInput, eurosToCents, formatCents } from "@/lib/decimal";
import { api, ApiFailure, toFailure } from "@/lib/api-client";
import { ConfirmDialog } from "../ConfirmDialog";
import { ErrorAlert, Field, MoneyInput } from "../ui";
import { UnsavedWarning } from "./UnsavedChanges";
import { plural } from "@/lib/plural";
import { type OptionValueRow, type OptionRow, type Setting } from "./batch-draft";

/** Refus du serveur sur les options du lot, affiché au-dessus des menus et amené à l'écran. */
export function OptionsRefusal({ message }: Readonly<{ message: string }>) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "center" });
  }, [message]);
  return (
    <div ref={ref} className="bo-alert bo-alert-error mb-12" role="alert">
      {message}
    </div>
  );
}



// ─── « Proposer sur ce lot » une valeur ajoutée au catalogue après la publication ───

export function OfferDialog({
  batch,
  offering,
  onClose,
  onOffered,
}: Readonly<{
  batch: BatchDetail;
  offering: { value: OptionValueRow; menu: string } | null;
  onClose: () => void;
  onOffered: (saved: BatchDetail, label: string) => void;
}>) {
  const [price, setPrice] = useState("");
  const [maxQty, setMaxQty] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [opened, setOpened] = useState<string | null>(null);

  // Nouvelle valeur ouverte : champs remis à zéro
  if (offering && opened !== offering.value.id) {
    setOpened(offering.value.id);
    setPrice("");
    setMaxQty("");
    setFailure(null);
  }

  async function offer() {
    if (!offering) return;
    const override = price.trim() === "" ? null : eurosToCents(price);
    if (price.trim() !== "" && override === null) {
      setFailure(new ApiFailure(0, "local", "Prix pour ce lot : montant en euros attendu, ex. 30 ou 30,50 (vide = prix du catalogue)."));
      return;
    }
    const max = maxQty.trim() === "" ? null : Number(maxQty);
    if (max !== null && !(Number.isInteger(max) && max >= 0)) {
      setFailure(new ApiFailure(0, "local", "Quantité maximale : entier positif, ou vide pour illimitée."));
      return;
    }
    setPending(true);
    setFailure(null);
    try {
      const saved = await api<BatchDetail>("POST", `/api/backoffice/batches/${batch.id}/offered-values`, {
        optionValueId: offering.value.id,
        priceOverride: override,
        maxQty: max,
      });
      setOpened(null);
      onOffered(saved, offering.value.label);
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <ConfirmDialog
      open={offering !== null}
      title={offering ? `Proposer « ${offering.value.label} » sur ce lot ?` : ""}
      confirmLabel="Proposer sur ce lot"
      pending={pending}
      onConfirm={offer}
      onClose={() => {
        setOpened(null);
        onClose();
      }}
    >
      {offering && (
        <>
          <p>
            Cette valeur du menu « {offering.menu} » a été ajoutée au catalogue après la publication du lot. Une fois
            proposée, les clients pourront la choisir.
          </p>
          <UnsavedWarning action="proposer cette valeur" />
          <div className="bo-fields">
            <Field label="Prix pour ce lot" optional hint={`Vide : prix du catalogue (${formatCents(offering.value.price)}).`}>
              {(p) => <MoneyInput {...p} value={price} onChange={setPrice} placeholder={centsToInput(offering.value.price)} />}
            </Field>
            <Field label="Quantité maximale" optional hint="Vide : illimitée.">
              {(p) => (
                <input
                  {...p}
                  className="bo-input bo-num"
                  type="number"
                  min={0}
                  step={1}
                  value={maxQty}
                  onChange={(e) => setMaxQty(e.target.value)}
                />
              )}
            </Field>
          </div>
          <ErrorAlert failure={failure} />
        </>
      )}
    </ConfirmDialog>
  );
}



// ─── Réglages par menu ───

export function OptionSettings({
  options,
  loading,
  failure,
  hasModel,
  setting,
  update,
  hidden,
  toggleHidden,
  initialHidden,
  canAvailability,
  canMaxQty,
  canHide,
  showUsage,
  statusLabel,
  onOffer,
}: Readonly<{
  options: OptionRow[] | null;
  loading: boolean;
  failure: ApiFailure | null;
  hasModel: boolean;
  setting: (valueId: string) => Setting;
  update: (valueId: string, patch: Partial<Setting>) => void;
  hidden: string[];
  toggleHidden: (optionId: string, hide: boolean) => void;
  initialHidden: string[];
  canAvailability: boolean;
  canMaxQty: boolean;
  canHide: boolean;
  showUsage: boolean;
  statusLabel: string;
  onOffer: (value: OptionValueRow, menu: string) => void;
}>) {
  if (!hasModel) return <p className="bo-muted">Choisissez d&apos;abord un modèle.</p>;
  if (loading) return <p className="bo-muted" role="status">Chargement des options du modèle…</p>;
  if (failure) return <ErrorAlert failure={failure} />;
  if (!options || options.length === 0) return <p className="bo-muted">Ce modèle n&apos;a aucun menu d&apos;options.</p>;

  return (
    <div className="bo-stack">
      {!canAvailability && statusLabel && (
        <p className="bo-locked">
          Au statut « {statusLabel} », les retraits, prix dérogatoires et menus masqués sont figés
          {canMaxQty ? " ; seules les quantités maximales restent modifiables." : "."}
        </p>
      )}
      {options.map((o) => {
        const isHidden = hidden.includes(o.id);
        const defaultValue = o.values.find((v) => v.isDefault);
        const choices = o.wishlistChoices ?? 0;
        // Choix de clients ramenés au défaut si l'on masque le menu (annoncé avant l'enregistrement)
        const resetWarning = isHidden && !initialHidden.includes(o.id) && choices > 0;
        const heading = (
          <div className="bo-menu-head">
            <h3 className="bo-menu-title">
              {o.title}
              {isHidden && <span className="bo-badge bo-badge-neutral">Masqué</span>}
            </h3>
            {canHide && (
              <button
                type="button"
                className="bo-btn bo-btn-ghost bo-btn-sm"
                onClick={() => toggleHidden(o.id, !isHidden)}
                aria-label={`${isHidden ? "Afficher" : "Masquer"} le menu « ${o.title} »`}
              >
                {isHidden ? "Afficher ce menu" : "Masquer ce menu"}
              </button>
            )}
          </div>
        );
        if (isHidden) {
          return (
            <section key={o.id} className="bo-menu-hidden" aria-label={`Menu ${o.title}`}>
              {heading}
              <p className="bo-hint">
                Le client ne voit pas ce menu :{" "}
                {defaultValue ? <>la valeur par défaut « {defaultValue.label} » (gratuite) s&apos;applique d&apos;office.</> : "aucune valeur ne s'applique."}
              </p>
              {resetWarning && (
                <p className="bo-alert bo-alert-warning mt-8" role="note">
                  {plural(choices, "client a fait un choix", "choix de clients ont été faits")} dans ce menu : à
                  l&apos;enregistrement, {choices > 1 ? "ils seront ramenés" : "il sera ramené"} à la valeur par défaut.
                </p>
              )}
            </section>
          );
        }
        return (
          <section key={o.id} aria-label={`Menu ${o.title}`}>
            {heading}
            <div className="bo-table-scroll">
              <table className="bo-table">
                <caption className="bo-visually-hidden">Valeurs du menu {o.title}</caption>
                <thead>
                  <tr>
                    <th scope="col">Proposée</th>
                    <th scope="col">Valeur</th>
                    <th scope="col">Prix catalogue</th>
                    <th scope="col">Prix pour ce lot</th>
                    <th scope="col">Quantité max.</th>
                    {showUsage && <th scope="col" title="Machines payées ou réservées avec cette valeur">Utilisées</th>}
                  </tr>
                </thead>
                <tbody>
                  {o.values.map((v) => {
                    if (v.availability === "not_offered") {
                      return (
                        <tr key={v.id}>
                          <td>
                            <span className="bo-muted fs-125">
                              Non
                            </span>
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {v.label}
                            <span className="bo-kind">ajoutée après la publication</span>
                          </td>
                          <td className="bo-num">{formatCents(v.price)}</td>
                          <td colSpan={showUsage ? 3 : 2}>
                            {v.canOffer ? (
                              <button
                                type="button"
                                className="bo-btn bo-btn-secondary bo-btn-sm"
                                onClick={() => onOffer(v, o.title)}
                                aria-label={`Proposer « ${v.label} » sur ce lot`}
                              >
                                Proposer sur ce lot
                              </button>
                            ) : (
                              <span className="bo-muted">Ne peut plus être proposée sur ce lot terminé.</span>
                            )}
                          </td>
                        </tr>
                      );
                    }
                    const s = setting(v.id);
                    return (
                      <tr key={v.id}>
                        <td style={{ width: 90 }}>
                          <input
                            type="checkbox"
                            className="bo-default-radio"
                            checked={s.enabled}
                            disabled={!canAvailability || v.isDefault}
                            onChange={(e) => update(v.id, { enabled: e.target.checked })}
                            aria-label={`Proposer « ${v.label} » (${o.title}) pour ce lot`}
                            title={v.isDefault ? "Valeur par défaut : toujours proposée" : undefined}
                          />
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {v.label}
                          {v.isDefault && <span className="bo-kind">par défaut, gratuite</span>}
                        </td>
                        <td className="bo-num">{formatCents(v.price)}</td>
                        <td style={{ width: 170 }}>
                          {v.isDefault ? (
                            <span className="bo-muted">Gratuite</span>
                          ) : (
                            <MoneyInput
                              small
                              value={s.priceOverride}
                              placeholder={centsToInput(v.price)}
                              onChange={(priceOverride) => update(v.id, { priceOverride })}
                              disabled={!canAvailability || !s.enabled}
                              aria-label={`Prix dérogatoire de « ${v.label} »`}
                            />
                          )}
                        </td>
                        <td style={{ width: 130 }}>
                          <input
                            className="bo-input bo-input-sm bo-num"
                            type="number"
                            min={v.used ?? 0}
                            step={1}
                            value={s.maxQty}
                            placeholder="Illimitée"
                            onChange={(e) => update(v.id, { maxQty: e.target.value })}
                            disabled={!canMaxQty || !s.enabled}
                            aria-label={`Quantité maximale de « ${v.label} »`}
                          />
                        </td>
                        {showUsage && <td className="bo-num">{v.used ?? 0}</td>}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
