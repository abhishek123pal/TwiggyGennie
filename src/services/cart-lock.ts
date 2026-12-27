import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { EMPTY_CART_HASH } from "../lib/hash.js";

export type LockedCart = {
  id: string;
  userId: string;
  restaurantId: string | null;
  version: number;
  cartHash: string;
  dbNow: Date;
};

export async function ensureAndLockCart(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<LockedCart> {
  await tx.$executeRaw`
    INSERT INTO "Cart" ("id", "userId", "version", "cartHash", "updatedAt")
    VALUES (${randomUUID()}, ${userId}, 1, ${EMPTY_CART_HASH}, NOW())
    ON CONFLICT ("userId") DO NOTHING
  `;
  const rows = await tx.$queryRaw<LockedCart[]>`
    SELECT id, "userId", "restaurantId", version, "cartHash", NOW() AS "dbNow"
    FROM "Cart"
    WHERE "userId" = ${userId}
    FOR UPDATE
  `;
  const cart = rows[0];
  if (!cart) throw new Error("CART_LOCK_FAILED");
  return cart;
}
