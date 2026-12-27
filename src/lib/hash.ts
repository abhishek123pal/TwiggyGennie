import { createHash } from "node:crypto";

export const EMPTY_CART_HASH = createHash("sha256").update("EMPTY_CART").digest("hex");

export type CartHashItem = {
  dishId: string;
  quantity: number;
};

export function computeCartHash(
  restaurantId: string | null,
  items: readonly CartHashItem[],
): string {
  if (items.length === 0) return EMPTY_CART_HASH;
  if (!restaurantId) throw new Error("RESTAURANT_REQUIRED_FOR_NONEMPTY_CART");

  if (items.some(({ dishId, quantity }) => !dishId || !Number.isInteger(quantity) || quantity <= 0)) {
    throw new Error("INVALID_CART_HASH_ITEM");
  }
  const sortedItems = [...items].sort((a, b) =>
    a.dishId < b.dishId ? -1 : a.dishId > b.dishId ? 1 : 0,
  );
  const payload = JSON.stringify([
    restaurantId,
    ...sortedItems.map(({ dishId, quantity }) => [dishId, quantity]),
  ]);
  return createHash("sha256").update(payload).digest("hex");
}
