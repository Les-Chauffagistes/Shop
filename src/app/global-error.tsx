"use client";

import "./globals.css";

/**
 * Dernier recours : erreur dans la mise en page racine, ou dans une page sans error.tsx plus
 * proche. Remplace tout le document : on réimporte globals.css pour les jetons de couleur (dérivés
 * de --accent), styles en ligne pour le reste. Texte blanc sur --accent. Aucun détail technique affiché.
 */
export default function GlobalError({ error, retry }: Readonly<{ error: Error & { digest?: string }; retry: () => void }>) {
  return (
    <html lang="fr">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          background: "var(--bg)",
          color: "var(--text)",
          fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif',
        }}
      >
        <title>Page indisponible · Les Chauffagistes</title>
        <main style={{ maxWidth: 520, margin: "12vh auto 0", padding: "0 24px", textAlign: "center" }}>
          <p style={{ fontSize: 13, fontWeight: 650, color: "var(--accent)", letterSpacing: "0.08em" }}>PAGE INDISPONIBLE</p>
          <h1 style={{ fontSize: 32, fontWeight: 650, margin: "8px 0 12px" }}>Impossible d&apos;afficher cette page</h1>
          <p style={{ color: "var(--muted)", marginBottom: 24, lineHeight: 1.45 }}>
            Le service ne répond pas pour le moment. Réessayez dans quelques instants.
          </p>
          <button
            type="button"
            onClick={() => retry()}
            style={{
              font: "inherit",
              fontWeight: 600,
              background: "var(--accent)",
              color: "var(--on-accent)",
              border: 0,
              borderRadius: 980,
              padding: "11px 22px",
              cursor: "pointer",
            }}
          >
            Réessayer
          </button>
          {error.digest && (
            <p style={{ color: "var(--muted)", fontSize: 12.5, marginTop: 24 }}>Référence de l&apos;incident : {error.digest}</p>
          )}
        </main>
      </body>
    </html>
  );
}
