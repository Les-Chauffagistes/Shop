import type { Prisma } from "../../prisma/generated/client";
import type { getDb } from "./db";

/** Transaction Prisma interactive (le `tx` de `db.$transaction(async (tx) => …)`). */
export type Tx = Prisma.TransactionClient;

/** Client ou transaction : pour les fonctions qui servent dans les deux contextes. */
export type Db = Tx | ReturnType<typeof getDb>;

/** Personne qui déclenche une action du backoffice (journalisée dans l'historique). */
export type Actor = { authUserId: string };
