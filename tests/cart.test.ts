import { DietType } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { signToken } from "../src/lib/auth.js";
import { EMPTY_CART_HASH } from "../src/lib/hash.js";
import { prisma } from "../src/lib/prisma.js";
import { createApp } from "../src/routes/index.js";
import { addToCart, getCart } from "../src/services/cart.service.js";

const userIds: string[] = [];

type TestFixtures = {
  user: { id: string; diet: "nonveg"; allergens: string[] };
  firstDishId: string;
  sameRestaurantDishId: string;
  otherRestaurantDishId: string;
};

async function createFixtures(): Promise<TestFixtures> {
  const user = await prisma.user.create({
    data: {
      isEvalUser: true,
      diet: DietType.nonveg,
      allergens: [],
      city: "Bengaluru",
      budget: 1000,
    },
    select: { id: true },
  });
  userIds.push(user.id);
  const restaurants = await prisma.restaurant.findMany({
    where: { city: "Bengaluru", isOpen: true },
    orderBy: { id: "asc" },
    take: 2,
  });
  if (restaurants.length < 2) throw new Error("TEST_RESTAURANTS_NOT_SEEDED");
  const dishes = await Promise.all(
    restaurants.map((restaurant) =>
      prisma.dish.findFirst({
        where: { restaurantId: restaurant.id },
        orderBy: { id: "asc" },
        select: { id: true },
      }),
    ),
  );
  if (!dishes[0] || !dishes[1]) throw new Error("TEST_DISHES_NOT_SEEDED");
  const sameRestaurantDish = await prisma.dish.findFirst({
    where: { restaurantId: restaurants[0].id, id: { not: dishes[0].id } },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  if (!sameRestaurantDish) throw new Error("TEST_REPLACEMENT_DISH_NOT_SEEDED");
  return {
    user: { ...user, diet: "nonveg", allergens: [] },
    firstDishId: dishes[0].id,
    sameRestaurantDishId: sameRestaurantDish.id,
    otherRestaurantDishId: dishes[1].id,
  };
}

afterEach(async () => {
  for (const userId of userIds.splice(0)) {
    const carts = await prisma.cart.findMany({ where: { userId }, select: { id: true } });
    const cartIds = carts.map((cart) => cart.id);
    await prisma.orderConfirmation.deleteMany({ where: { userId } });
    await prisma.cartItem.deleteMany({ where: { cartId: { in: cartIds } } });
    await prisma.cart.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  }
});

describe("cart mutations", () => {
  it("enforces one restaurant and atomically rolls back an invalid replacement", async () => {
    const { user, firstDishId, sameRestaurantDishId, otherRestaurantDishId } =
      await createFixtures();
    const initial = await addToCart(user, { dishId: firstDishId, quantity: 1 });
    expect(initial.items).toHaveLength(1);

    await expect(
      addToCart(user, { dishId: otherRestaurantDishId, quantity: 1 }),
    ).rejects.toMatchObject({ code: "RESTAURANT_MISMATCH" });

    const beforeInvalidReplacement = await getCart(user.id);
    await expect(
      addToCart(user, {
        dishId: otherRestaurantDishId,
        replaceDishId: firstDishId,
        quantity: 1,
      }),
    ).rejects.toMatchObject({ code: "RESTAURANT_MISMATCH" });
    expect(await getCart(user.id)).toEqual(beforeInvalidReplacement);

    const replaced = await addToCart(user, {
      dishId: sameRestaurantDishId,
      replaceDishId: firstDishId,
      quantity: 2,
    });
    expect(replaced.items.map((item) => item.dish_id)).toEqual([sameRestaurantDishId]);
    expect(replaced.items[0].quantity).toBe(2);
  });

  it("removes with quantity zero, resets the empty hash, and soft-invalidates confirmations", async () => {
    const { user, firstDishId } = await createFixtures();
    await addToCart(user, { dishId: firstDishId, quantity: 1 });
    const cart = await prisma.cart.findUniqueOrThrow({ where: { userId: user.id } });
    const confirmation = await prisma.orderConfirmation.create({
      data: {
        userId: user.id,
        cartId: cart.id,
        cartVersion: cart.version,
        cartHash: cart.cartHash,
        totalAmount: 100,
        requiresHighValueConsent: false,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const emptied = await addToCart(user, { dishId: firstDishId, quantity: 0 });
    expect(emptied.items).toHaveLength(0);
    expect(emptied.restaurant_id).toBeNull();
    expect(emptied.cart_hash).toBe(EMPTY_CART_HASH);
    const savedConfirmation = await prisma.orderConfirmation.findUniqueOrThrow({
      where: { id: confirmation.id },
    });
    expect(savedConfirmation.status).toBe("INVALIDATED");
    expect(savedConfirmation.invalidatedReason).toBe("CART_MUTATED");
  });

  it("uses the same removal transaction for REST DELETE and protects it with auth", async () => {
    const { user, firstDishId } = await createFixtures();
    await addToCart(user, { dishId: firstDishId, quantity: 1 });
    const server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TEST_SERVER_ADDRESS_UNAVAILABLE");

    try {
      const url = `http://127.0.0.1:${address.port}/api/cart/items/${firstDishId}`;
      const unauthorized = await fetch(url, { method: "DELETE" });
      expect(unauthorized.status).toBe(401);

      const response = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${signToken(user.id, 60)}` },
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { items: unknown[]; cart_hash: string };
      expect(body.items).toHaveLength(0);
      expect(body.cart_hash).toBe(EMPTY_CART_HASH);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()),
      );
    }
  });
});
