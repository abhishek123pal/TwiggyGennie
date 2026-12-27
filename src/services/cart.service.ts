import { Prisma } from "@prisma/client";
import { AuthUser } from "../lib/auth.js";
import { computeCartHash, EMPTY_CART_HASH } from "../lib/hash.js";
import { prisma } from "../lib/prisma.js";
import { sanitizeLabel } from "../lib/security.js";
import { dishMatchesProfile } from "./catalog.service.js";
import { ensureAndLockCart } from "./cart-lock.js";

type CartUser = Pick<AuthUser, "id" | "diet" | "allergens">;
type CartMutation = {
  dishId: string;
  quantity: number;
  replaceDishId?: string;
};
type RestaurantLock = { id: string; isOpen: boolean };

export class CartError extends Error {
  constructor(
    public readonly code:
      | "DISH_NOT_FOUND"
      | "RESTAURANT_MISMATCH"
      | "RESTAURANT_CLOSED"
      | "DISH_NOT_ALLOWED"
      | "CART_ITEM_NOT_FOUND"
      | "INVALID_QUANTITY",
  ) {
    super(code);
  }
}

async function lockPendingConfirmations(
  tx: Prisma.TransactionClient,
  cartId: string,
): Promise<void> {
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "OrderConfirmation"
    WHERE "cartId" = ${cartId} AND status = 'PENDING'
    FOR UPDATE
  `;
}

async function lockRestaurant(
  tx: Prisma.TransactionClient,
  restaurantId: string,
): Promise<RestaurantLock | undefined> {
  const rows = await tx.$queryRaw<RestaurantLock[]>`
    SELECT id, "isOpen" FROM "Restaurant" WHERE id = ${restaurantId} FOR SHARE
  `;
  return rows[0];
}

async function refreshCart(
  tx: Prisma.TransactionClient,
  cart: Awaited<ReturnType<typeof ensureAndLockCart>>,
  restaurantId: string | null,
): Promise<{
  restaurant_id: string | null;
  version: number;
  cart_hash: string;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  total: number;
  eta_source: "fallback_default";
}> {
  const items = await tx.cartItem.findMany({
    where: { cartId: cart.id },
    include: { dish: true },
    orderBy: { dishId: "asc" },
  });
  const nextRestaurantId = items.length === 0 ? null : restaurantId;
  const cartHash = computeCartHash(
    nextRestaurantId,
    items.map(({ dishId, quantity }) => ({ dishId, quantity })),
  );
  await tx.cart.update({
    where: { id: cart.id },
    data: {
      restaurantId: nextRestaurantId,
      version: { increment: 1 },
      cartHash,
    },
  });
  await tx.orderConfirmation.updateMany({
    where: { cartId: cart.id, status: "PENDING" },
    data: { status: "INVALIDATED", invalidatedReason: "CART_MUTATED" },
  });
  const responseItems = items.map(({ dish, quantity }) => ({
    dish_id: dish.id,
    name: sanitizeLabel(dish.name),
    quantity,
    unit_price: dish.price,
    line_total: dish.price * quantity,
  }));
  return {
    restaurant_id: nextRestaurantId,
    version: cart.version + 1,
    cart_hash: cartHash,
    items: responseItems,
    total: responseItems.reduce((sum, item) => sum + item.line_total, 0),
    eta_source: "fallback_default" as const,
  };
}

export async function getCart(userId: string) {
  const cart = await prisma.cart.findUnique({
    where: { userId },
    include: {
      items: {
        include: { dish: true },
        orderBy: { dishId: "asc" },
      },
      restaurant: true,
    },
  });
  if (!cart) {
    return {
      restaurant_id: null,
      version: 1,
      cart_hash: EMPTY_CART_HASH,
      items: [],
      total: 0,
      eta_source: "fallback_default" as const,
    };
  }
  const items = cart.items.map(({ dish, quantity }) => ({
    dish_id: dish.id,
    name: sanitizeLabel(dish.name),
    quantity,
    unit_price: dish.price,
    line_total: dish.price * quantity,
  }));
  return {
    restaurant_id: cart.restaurantId,
    version: cart.version,
    cart_hash: cart.cartHash,
    items,
    total: items.reduce((sum, item) => sum + item.line_total, 0),
    eta_source: "fallback_default" as const,
  };
}

export async function addToCart(user: CartUser, mutation: CartMutation) {
  if (!Number.isInteger(mutation.quantity) || mutation.quantity < 0) {
    throw new CartError("INVALID_QUANTITY");
  }
  if (mutation.replaceDishId && mutation.quantity === 0) {
    throw new CartError("INVALID_QUANTITY");
  }

  const runTransaction = () => prisma.$transaction(async (tx) => {
    const cart = await ensureAndLockCart(tx, user.id);
    await lockPendingConfirmations(tx, cart.id);

    if (mutation.quantity === 0 && !mutation.replaceDishId) {
      const currentItem = await tx.cartItem.findUnique({
        where: { cartId_dishId: { cartId: cart.id, dishId: mutation.dishId } },
      });
      if (!currentItem) return getCartFromTransaction(tx, cart.id);
      await tx.cartItem.delete({ where: { id: currentItem.id } });
      return refreshCart(tx, cart, cart.restaurantId);
    }

    const dish = await tx.dish.findUnique({
      where: { id: mutation.dishId },
      select: { restaurantId: true },
    });
    if (!dish) throw new CartError("DISH_NOT_FOUND");
    const targetRestaurantId = cart.restaurantId ?? dish.restaurantId;
    if (dish.restaurantId !== targetRestaurantId) {
      throw new CartError("RESTAURANT_MISMATCH");
    }
    if (mutation.replaceDishId && cart.restaurantId !== dish.restaurantId) {
      throw new CartError("RESTAURANT_MISMATCH");
    }

    const restaurant = await lockRestaurant(tx, targetRestaurantId);
    if (!restaurant) throw new CartError("DISH_NOT_FOUND");
    if (!restaurant.isOpen) throw new CartError("RESTAURANT_CLOSED");
    const currentDish = await tx.dish.findUnique({ where: { id: mutation.dishId } });
    if (!currentDish) throw new CartError("DISH_NOT_FOUND");
    if (!dishMatchesProfile(currentDish, user)) throw new CartError("DISH_NOT_ALLOWED");

    if (mutation.replaceDishId) {
      const oldItem = await tx.cartItem.findUnique({
        where: { cartId_dishId: { cartId: cart.id, dishId: mutation.replaceDishId } },
      });
      if (!oldItem) throw new CartError("CART_ITEM_NOT_FOUND");
      if (mutation.replaceDishId === mutation.dishId) {
        await tx.cartItem.update({
          where: { id: oldItem.id },
          data: { quantity: mutation.quantity },
        });
      } else {
        await tx.cartItem.delete({ where: { id: oldItem.id } });
        await tx.cartItem.upsert({
          where: { cartId_dishId: { cartId: cart.id, dishId: currentDish.id } },
          create: {
            cartId: cart.id,
            dishId: currentDish.id,
            quantity: mutation.quantity,
          },
          update: { quantity: { increment: mutation.quantity } },
        });
      }
    } else {
      await tx.cartItem.upsert({
        where: { cartId_dishId: { cartId: cart.id, dishId: currentDish.id } },
        create: {
          cartId: cart.id,
          dishId: currentDish.id,
          quantity: mutation.quantity,
        },
        update: { quantity: { increment: mutation.quantity } },
      });
    }

    return refreshCart(tx, cart, targetRestaurantId);
  }, { maxWait: 10_000, timeout: 30_000 });

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runTransaction();
    } catch (error) {
      const code = errorCode(error);
      if (attempt >= 2 || !["40P01", "40001", "P2034"].includes(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

export async function removeCartItem(user: CartUser, dishId: string) {
  return addToCart(user, { dishId, quantity: 0 });
}

async function getCartFromTransaction(tx: Prisma.TransactionClient, cartId: string) {
  const cart = await tx.cart.findUniqueOrThrow({
    where: { id: cartId },
    include: {
      items: { include: { dish: true }, orderBy: { dishId: "asc" } },
    },
  });
  const items = cart.items.map(({ dish, quantity }) => ({
    dish_id: dish.id,
    name: sanitizeLabel(dish.name),
    quantity,
    unit_price: dish.price,
    line_total: dish.price * quantity,
  }));
  return {
    restaurant_id: cart.restaurantId,
    version: cart.version,
    cart_hash: cart.cartHash,
    items,
    total: items.reduce((sum, item) => sum + item.line_total, 0),
    eta_source: "fallback_default" as const,
  };
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; meta?: { code?: unknown } };
  if (typeof candidate.meta?.code === "string") return candidate.meta.code;
  return typeof candidate.code === "string" ? candidate.code : undefined;
}
