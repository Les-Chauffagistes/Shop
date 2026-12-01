import type { ReactNode } from "react";

/**
 * Bloc repliable (`<details>`) pour ce qui n'appelle pas d'action : l'écran montre d'abord ce qu'il reste à faire.
 * Le contenu reste monté quand le bloc est replié (formulaires et grilles gardent leur état).
 */
export function Collapsible({
  title,
  hint,
  open = false,
  id,
  children,
}: Readonly<{ title: string; hint?: string; open?: boolean; id?: string; children: ReactNode }>) {
  return (
    <details className="bo-card bo-collapsible" id={id} open={open}>
      <summary>
        <h2>{title}</h2>
        {hint && <span className="bo-muted">{hint}</span>}
      </summary>
      <div className="bo-collapsible-body">{children}</div>
    </details>
  );
}
