"use client";

import { AllCommunityModule, ModuleRegistry, themeQuartz, type GridOptions } from "ag-grid-community";
import { AgGridReact, type AgGridReactProps } from "ag-grid-react";

ModuleRegistry.registerModules([AllCommunityModule]);

/** Thème Ag Grid aligné sur le backoffice : jetons de couleur de globals.css. */
const theme = themeQuartz.withParams({
  accentColor: "var(--accent)",
  backgroundColor: "var(--surface)",
  foregroundColor: "var(--text)",
  borderColor: "var(--line-soft)",
  headerBackgroundColor: "var(--surface)",
  headerTextColor: "var(--muted)",
  headerFontWeight: 600,
  headerFontSize: 12.5,
  fontFamily: ["-apple-system", "BlinkMacSystemFont", "SF Pro Text", "Helvetica Neue", "Arial", "sans-serif"],
  fontSize: 14,
  rowHeight: 52,
  headerHeight: 44,
  wrapperBorderRadius: 20,
  wrapperBorder: { color: "var(--line-soft)" },
  rowBorder: { color: "var(--line-faint)" },
  columnBorder: false,
  rowHoverColor: "var(--hover)",
  selectedRowBackgroundColor: "var(--accent-soft)",
  spacing: 8,
  cellHorizontalPaddingScale: 1,
  // Le focus est dessiné par backoffice.css (anneau unique) : on coupe celui d'Ag Grid en édition
  cellEditingBorder: false,
  cellEditingShadow: "none",
  inputFocusBorder: false,
  inputFocusShadow: "none",
});

/** Textes de la grille en français. */
const localeText: GridOptions["localeText"] = {
  noRowsToShow: "Aucune ligne",
  loadingOoo: "Chargement…",
  page: "Page",
  of: "sur",
  to: "à",
  more: "plus",
  next: "Suivante",
  last: "Dernière",
  first: "Première",
  previous: "Précédente",
  pageSizeSelectorLabel: "Lignes par page :",
  filterOoo: "Filtrer…",
  equals: "Égal à",
  notEqual: "Différent de",
  contains: "Contient",
  notContains: "Ne contient pas",
  startsWith: "Commence par",
  endsWith: "Se termine par",
  blank: "Vide",
  notBlank: "Non vide",
  andCondition: "ET",
  orCondition: "OU",
  ariaLabelColumnMenu: "Menu de la colonne",
  ariaSortableColumn: "Appuyez sur Entrée pour trier",
};

export function DataGrid<T>({ label, ...props }: AgGridReactProps<T> & { label: string }) {
  return (
    <div className="bo-grid" role="region" aria-label={label}>
      <AgGridReact<T>
        theme={theme}
        localeText={localeText}
        domLayout="autoHeight"
        suppressCellFocus={false}
        ensureDomOrder
        animateRows={false}
        {...props}
      />
    </div>
  );
}
