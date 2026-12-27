import { DietType } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { signToken } from "../src/lib/auth.js";
import { computeEta, projectOrderStatus } from "../src/lib/eta.js";
import { computeCartHash, EMPTY_CART_HASH } from "../src/lib/hash.js";
import { prisma } from "../src/lib/prisma.js";
import { createApp } from "../src/routes/index.js";
import { OrderServiceError, cancel_order, place_order, preview_order, track_order } from "../src/services/order.service.js";

const userIds: string[] = [];

type TestUser = { id: string };
type CartFixture = {
  restaurantId: string;
  dishId: string;
  dishPrice: number;
  cartId: string;
};

async function createUser(): Promise<TestUser> {
  const user = await prisma.user.create({
    data: {
      isEvalUser: true,
      diet: DietType.nonveg,
      allergens: [],
      city: "Bengaluru",
      budget: 10_000,
    },
    select: { id: true },
  });
  userIds.push(user.id);
  return user;
}

async function createCart(userId: string, quantity = 1): Promise<CartFixture> {
  const restaurant = await prisma.restaurant.findFirst({
    where: { city: "Bengaluru", isOpen: true },
    orderBy: { id: "asc" },
  });
  if (!restaurant) throw new Error("TEST_RESTAURANTS_NOT_SEEDED");
  const dish = await prisma.dish.findFirst({
    where: { restaurantId: restaurant.id, price: { gt: 0 } },
    orderBy: { price: "desc" },
  });
  if (!dish) throw new Error("TEST_DISHES_NOT_SEEDED");
  const cartHash = computeCartHash(restaurant.id, [{ dishId: dish.id, quantity }]);
  const cart = await prisma.cart.create({
    data: {
      userId,
      restaurantId: restaurant.id,
      version: 1,
      cartHash,
    },
  });
  await prisma.cartItem.create({
    data: { cartId: cart.id, dishId: dish.id, quantity },
  });
  return {
    restaurantId: restaurant.id,
    dishId: dish.id,
    dishPrice: dish.price,
    cartId: cart.id,
  };
}

async function createOrderFixture(
  userId: string,
  cart: CartFixture,
  placedAt: Date,
  estimatedMinutes: number,
  itemsJson: Prisma.InputJsonValue = [{
    dish_id: cart.dishId,
    name: "Test dish",
    unit_price: cart.dishPrice,
    quantity: 1,
    diet_type: "veg",
    allergens_at_order_time: [],
  }],
) {
  const confirmation = await prisma.orderConfirmation.create({
    data: {
      userId,
      cartId: cart.cartId,
      cartVersion: 1,
      cartHash: computeCartHash(cart.restaurantId, [
        { dishId: cart.dishId, quantity: 1 },
      ]),
      totalAmount: cart.dishPrice,
      requiresHighValueConsent: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    },
  });
  return prisma.order.create({
    data: {
      userId,
      confirmationId: confirmation.id,
      restaurantId: cart.restaurantId,
      itemsJson,
      totalAmount: cart.dishPrice,
      status: "PLACED",
      placedAt,
      estimatedMinutes,
      etaSource: "fallback_default",
    },
  });
}

afterEach(async () => {
  for (const userId of userIds.splice(0)) {
    await prisma.order.deleteMany({ where: { userId } });
    await prisma.orderConfirmation.deleteMany({ where: { userId } });
    const carts = await prisma.cart.findMany({ where: { userId }, select: { id: true } });
    const cartIds = carts.map(({ id }) => id);
    await prisma.cartItem.deleteMany({ where: { cartId: { in: cartIds } } });
    await prisma.cart.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  }
});

describe("order confirmation gate", () => {
  it("rejects empty carts with CART_EMPTY", async () => {
    const user = await createUser();
    await expect(preview_order(user.id)).rejects.toMatchObject({
      code: "CART_EMPTY",
      status: 400,
    });
  });

  it("returns one CONFIRMATION_NOT_FOUND error for invalid confirmation states", async () => {
    const user = await createUser();
    const otherUser = await createUser();
    const cart = await createCart(user.id);
    const expired = await preview_order(user.id);
    const mutated = await preview_order(user.id);
    const invalidated = await preview_order(user.id);
    const alreadyExpired = await preview_order(user.id);
    await prisma.orderConfirmation.update({
      where: { id: expired.confirmation_id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    await prisma.orderConfirmation.update({
      where: { id: invalidated.confirmation_id },
      data: { status: "INVALIDATED" },
    });
    await prisma.orderConfirmation.update({
      where: { id: alreadyExpired.confirmation_id },
      data: { status: "EXPIRED" },
    });
    await prisma.cart.update({
      where: { id: cart.cartId },
      data: { version: { increment: 1 } },
    });

    const failures: string[] = [];
    for (const [userId, confirmationId] of [
      [user.id, "unknown-confirmation-id"],
      [otherUser.id, expired.confirmation_id],
      [user.id, expired.confirmation_id],
      [user.id, mutated.confirmation_id],
      [user.id, invalidated.confirmation_id],
      [user.id, alreadyExpired.confirmation_id],
    ]) {
      try {
        await place_order(userId, confirmationId);
        throw new Error("EXPECTED_CONFIRMATION_FAILURE");
      } catch (error) {
        if (error instanceof OrderServiceError) failures.push(error.code);
        else throw error;
      }
    }

    expect(failures).toEqual(Array(6).fill("CONFIRMATION_NOT_FOUND"));
    const savedExpired = await prisma.orderConfirmation.findUniqueOrThrow({
      where: { id: expired.confirmation_id },
    });
    expect(savedExpired.status).toBe("EXPIRED");
  });

  it("fails closed above ₹2,000 until authenticated out-of-band consent, then replays idempotently", async () => {
    const user = await createUser();
    const otherUser = await createUser();
    const dish = await prisma.dish.findFirst({
      where: { restaurant: { city: "Bengaluru", isOpen: true }, price: { gt: 0 } },
      orderBy: { price: "desc" },
    });
    if (!dish) throw new Error("TEST_DISHES_NOT_SEEDED");
    const quantity = Math.floor(2_000 / dish.price) + 1;
    await createCartWithDish(user.id, dish.restaurantId, dish.id, quantity);
    const preview = await preview_order(user.id);
    expect(preview.total_amount).toBeGreaterThan(2_000);
    await expect(place_order(user.id, preview.confirmation_id)).rejects.toMatchObject({
      code: "HIGH_VALUE_CONFIRMATION_REQUIRED",
    });

    const server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TEST_SERVER_ADDRESS_UNAVAILABLE");
    let order: Awaited<ReturnType<typeof place_order>>;
    try {
      const wrongUserResponse = await fetch(
        `http://127.0.0.1:${address.port}/api/confirmations/${preview.confirmation_id}/confirm-high-value`,
        { method: "POST", headers: { Authorization: `Bearer ${signToken(otherUser.id, 60)}` } },
      );
      expect(wrongUserResponse.status).toBe(404);

      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/confirmations/${preview.confirmation_id}/confirm-high-value`,
        { method: "POST", headers: { Authorization: `Bearer ${signToken(user.id, 60)}` } },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        confirmation_id: preview.confirmation_id,
        high_value_confirmed: true,
      });

      order = await place_order(user.id, preview.confirmation_id);
      expect(order.eta_source).toBe("fallback_default");
      expect(order.items).toHaveLength(1);
      expect(await track_order(order.order_id, user.id)).toMatchObject({
        order_id: order.order_id,
        eta_source: "fallback_default",
        items: order.items,
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()),
      );
    }

    const replay = await place_order(user.id, preview.confirmation_id);
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.order_id).toBe(order!.order_id);
    const cart = await prisma.cart.findUniqueOrThrow({ where: { userId: user.id } });
    expect(cart.restaurantId).toBeNull();
    expect(cart.cartHash).toBe(EMPTY_CART_HASH);
    expect(await prisma.cartItem.count({ where: { cartId: cart.id } })).toBe(0);
  });

  it("validates stored snapshots and rejects cancellation after projected delivery, including races", async () => {
    const user = await createUser();
    const cart = await createCart(user.id);
    const delivered = await createOrderFixture(
      user.id,
      cart,
      new Date(Date.now() - 15 * 60_000),
      5,
    );
    await expect(cancel_order(delivered.id, user.id)).rejects.toMatchObject({
      code: "ORDER_NOT_CANCELLABLE",
      status: 409,
    });

    const invalidSnapshot = await createOrderFixture(
      user.id,
      cart,
      new Date(),
      120,
      [{ dish_id: cart.dishId, name: "Bad snapshot", unit_price: cart.dishPrice, quantity: 0 }],
    );
    await expect(track_order(invalidSnapshot.id, user.id)).rejects.toThrow();

    const cancellable = await createOrderFixture(user.id, cart, new Date(), 120);
    const results = await Promise.allSettled([
      cancel_order(cancellable.id, user.id),
      cancel_order(cancellable.id, user.id),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: { code: "ORDER_ALREADY_CANCELLED" },
    });
  }, 60_000);
});

async function createCartWithDish(
  userId: string,
  restaurantId: string,
  dishId: string,
  quantity: number,
) {
  const cart = await prisma.cart.create({
    data: {
      userId,
      restaurantId,
      version: 1,
      cartHash: computeCartHash(restaurantId, [{ dishId, quantity }]),
    },
  });
  await prisma.cartItem.create({ data: { cartId: cart.id, dishId, quantity } });
}

describe("ETA projection", () => {
  it("selects explicit ETA sources and projects each lifecycle stage", () => {
    expect(computeEta({
      prepMinutes: 10,
      restaurant: { latitude: 0, longitude: 0 },
      destination: { latitude: 0, longitude: 0.1 },
    })).toMatchObject({ etaSource: "prep_plus_haversine", estimatedMinutes: 49 });
    expect(computeEta({ prepMinutes: 10, restaurantEstimateMinutes: 25 })).toEqual({
      etaSource: "restaurant_estimate",
      estimatedMinutes: 25,
    });
    expect(computeEta({ prepMinutes: 10 })).toMatchObject({ etaSource: "fallback_default" });

    const placedAt = new Date("2026-01-01T00:00:00.000Z");
    const statusAt = (minutes: number) =>
      projectOrderStatus(placedAt, new Date(placedAt.getTime() + minutes * 60_000), 100);
    expect(statusAt(0)).toBe("PLACED");
    expect(statusAt(15)).toBe("ACCEPTED");
    expect(statusAt(35)).toBe("PREPARING");
    expect(statusAt(75)).toBe("OUT_FOR_DELIVERY");
    expect(statusAt(100)).toBe("DELIVERED");
  });
});
