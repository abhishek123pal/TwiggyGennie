import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { HIGH_VALUE_LIMIT_RUPEES } from "../config/env.js";
import { computeEta, ProjectedOrderStatus, projectOrderStatus } from "../lib/eta.js";
import { EMPTY_CART_HASH } from "../lib/hash.js";
import { prisma } from "../lib/prisma.js";
import { OrderItemSnapshotSchema, sanitizeLabel } from "../lib/security.js";
import { ensureAndLockCart } from "./cart-lock.js";

const CONFIRMATION_TTL_SECONDS = 10 * 60;

export class OrderServiceError extends Error {
  constructor(
    public readonly code:
      | "CART_EMPTY"
      | "CONFIRMATION_NOT_FOUND"
      | "HIGH_VALUE_CONFIRMATION_REQUIRED"
      | "RESTAURANT_CLOSED"
      | "ORDER_NOT_FOUND"
      | "ORDER_ALREADY_CANCELLED"
      | "ORDER_NOT_CANCELLABLE",
    public readonly status: number,
  ) {
    super(code);
  }
}

type LockedConfirmation = {
  id: string;
  userId: string;
  cartId: string;
  cartVersion: number;
  cartHash: string;
  totalAmount: number;
  status: string;
  requiresHighValueConsent: boolean;
  highValueConfirmed: boolean;
  expiresAt: Date;
};

type LockedRestaurant = {
  id: string;
  isOpen: boolean;
  lat: number;
  lng: number;
};

type OrderDbRow = {
  id: string;
  userId: string;
  confirmationId: string;
  restaurantId: string;
  itemsJson: unknown;
  totalAmount: number;
  status: ProjectedOrderStatus | "CANCELLED";
  placedAt: Date;
  estimatedMinutes: number;
  etaSource: string;
  cancelledAt: Date | null;
  dbNow: Date;
};

type OrderItemSnapshot = z.infer<typeof OrderItemSnapshotSchema>;

type OrderResponse = {
  order_id: string;
  user_id: string;
  confirmation_id: string;
  restaurant_id: string;
  items: OrderItemSnapshot[];
  total_amount: number;
  status: string;
  placed_at: Date;
  estimated_minutes: number;
  eta_source: string;
  cancelled_at: Date | null;
};

function isRetryableTransactionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; meta?: { code?: unknown } };
  const code = typeof candidate.meta?.code === "string"
    ? candidate.meta.code
    : candidate.code;
  return code === "40P01" || code === "40001" || code === "P2034";
}

async function withBoundedTransactionRetry<T>(
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= 2 || !isRetryableTransactionError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

function orderResponse(order: OrderDbRow): OrderResponse {
  const items = OrderItemSnapshotSchema.array().parse(order.itemsJson);
  const status = order.status === "CANCELLED"
    ? "CANCELLED"
    : projectOrderStatus(order.placedAt, order.dbNow, order.estimatedMinutes);
  return {
    order_id: order.id,
    user_id: order.userId,
    confirmation_id: order.confirmationId,
    restaurant_id: order.restaurantId,
    items,
    total_amount: order.totalAmount,
    status,
    placed_at: order.placedAt,
    estimated_minutes: order.estimatedMinutes,
    eta_source: order.etaSource,
    cancelled_at: order.cancelledAt,
  };
}

async function lockRestaurant(
  tx: Prisma.TransactionClient,
  restaurantId: string,
): Promise<LockedRestaurant | undefined> {
  const rows = await tx.$queryRaw<LockedRestaurant[]>`
    SELECT id, "isOpen", lat, lng
    FROM "Restaurant"
    WHERE id = ${restaurantId}
    FOR SHARE
  `;
  return rows[0];
}

export async function preview_order(userId: string) {
  return withBoundedTransactionRetry(() => prisma.$transaction(async (tx) => {
    const cart = await ensureAndLockCart(tx, userId);
    const items = await tx.cartItem.findMany({
      where: { cartId: cart.id },
      include: { dish: true },
      orderBy: { dishId: "asc" },
    });
    if (items.length === 0 || !cart.restaurantId) {
      throw new OrderServiceError("CART_EMPTY", 400);
    }

    const restaurant = await lockRestaurant(tx, cart.restaurantId);
    if (!restaurant) throw new OrderServiceError("RESTAURANT_CLOSED", 409);
    if (!restaurant.isOpen) throw new OrderServiceError("RESTAURANT_CLOSED", 409);

    const totals = await tx.$queryRaw<Array<{ total: number; prepMinutes: number }>>`
      SELECT COALESCE(SUM(d."price" * ci."quantity"), 0)::int AS total,
        COALESCE(MAX(d."prepMinutes"), 0)::int AS "prepMinutes"
      FROM "CartItem" ci
      JOIN "Dish" d ON d.id = ci."dishId"
      WHERE ci."cartId" = ${cart.id}
    `;
    const total = totals[0]?.total ?? 0;
    const eta = computeEta({ prepMinutes: totals[0]?.prepMinutes ?? 0 });
    const confirmationId = randomUUID();
    const confirmation = await tx.$queryRaw<Array<{ id: string; expiresAt: Date }>>`
      INSERT INTO "OrderConfirmation"
        ("id", "userId", "cartId", "cartVersion", "cartHash", "totalAmount",
         "status", "requiresHighValueConsent", "highValueConfirmed", "expiresAt", "createdAt")
      VALUES (
        ${confirmationId}, ${userId}, ${cart.id}, ${cart.version}, ${cart.cartHash}, ${total},
        'PENDING', ${total > HIGH_VALUE_LIMIT_RUPEES}, false,
        NOW() + (${CONFIRMATION_TTL_SECONDS} * INTERVAL '1 second'), NOW()
      )
      RETURNING id, "expiresAt" AS "expiresAt"
    `;

    return {
      confirmation_id: confirmation[0].id,
      total_amount: total,
      requires_high_value_consent: total > HIGH_VALUE_LIMIT_RUPEES,
      expires_at: confirmation[0].expiresAt,
      estimated_minutes: eta.estimatedMinutes,
      eta_source: eta.etaSource,
    };
  }, { maxWait: 10_000, timeout: 30_000 }));
}

export async function place_order(userId: string, confirmationId: string) {
  const result = await withBoundedTransactionRetry(() => prisma.$transaction(async (tx) => {
    const cart = await ensureAndLockCart(tx, userId);

    const existingOrders = await tx.$queryRaw<OrderDbRow[]>`
      SELECT id, "userId", "confirmationId", "restaurantId", "itemsJson",
        "totalAmount", status, "placedAt", "estimatedMinutes", "etaSource",
        "cancelledAt", NOW() AS "dbNow"
      FROM "Order"
      WHERE "confirmationId" = ${confirmationId} AND "userId" = ${userId}
    `;
    if (existingOrders[0]) {
      return { kind: "order" as const, order: orderResponse(existingOrders[0]), replay: true };
    }

    const confirmations = await tx.$queryRaw<LockedConfirmation[]>`
      SELECT id, "userId", "cartId", "cartVersion", "cartHash", "totalAmount",
        status, "requiresHighValueConsent", "highValueConfirmed", "expiresAt"
      FROM "OrderConfirmation"
      WHERE id = ${confirmationId}
      FOR UPDATE
    `;
    const confirmation = confirmations[0];
    if (!confirmation || confirmation.userId !== userId) {
      return { kind: "failure" as const, code: "CONFIRMATION_NOT_FOUND" as const };
    }
    if (confirmation.status !== "PENDING" || confirmation.cartId !== cart.id) {
      return { kind: "failure" as const, code: "CONFIRMATION_NOT_FOUND" as const };
    }
    if (cart.dbNow >= confirmation.expiresAt) {
      await tx.$executeRaw`
        UPDATE "OrderConfirmation" SET status = 'EXPIRED'
        WHERE id = ${confirmation.id} AND status = 'PENDING'
      `;
      return { kind: "failure" as const, code: "CONFIRMATION_NOT_FOUND" as const };
    }
    if (
      confirmation.cartVersion !== cart.version ||
      confirmation.cartHash !== cart.cartHash
    ) {
      return { kind: "failure" as const, code: "CONFIRMATION_NOT_FOUND" as const };
    }
    if (
      confirmation.totalAmount > HIGH_VALUE_LIMIT_RUPEES &&
      confirmation.highValueConfirmed !== true
    ) {
      return { kind: "failure" as const, code: "HIGH_VALUE_CONFIRMATION_REQUIRED" as const };
    }

    const restaurant = await lockRestaurant(tx, cart.restaurantId ?? "");
    if (!restaurant) return { kind: "failure" as const, code: "RESTAURANT_CLOSED" as const };
    if (!restaurant.isOpen) {
      return { kind: "failure" as const, code: "RESTAURANT_CLOSED" as const };
    }

    const cartItems = await tx.cartItem.findMany({
      where: { cartId: cart.id },
      include: { dish: true },
      orderBy: { dishId: "asc" },
    });
    if (cartItems.length === 0) {
      return { kind: "failure" as const, code: "CONFIRMATION_NOT_FOUND" as const };
    }
    const total = cartItems.reduce((sum, item) => sum + item.dish.price * item.quantity, 0);
    if (
      total > HIGH_VALUE_LIMIT_RUPEES &&
      confirmation.highValueConfirmed !== true
    ) {
      return { kind: "failure" as const, code: "HIGH_VALUE_CONFIRMATION_REQUIRED" as const };
    }

    const snapshots = OrderItemSnapshotSchema.array().parse(
      cartItems.map(({ dish, quantity }) => ({
        dish_id: dish.id,
        name: sanitizeLabel(dish.name),
        unit_price: dish.price,
        quantity,
        diet_type: dish.dietType,
        allergens_at_order_time: dish.allergens.map(sanitizeLabel),
      })),
    );
    const prepMinutes = Math.max(...cartItems.map((item) => item.dish.prepMinutes));
    const eta = computeEta({
      prepMinutes,
      restaurant: { latitude: restaurant.lat, longitude: restaurant.lng },
    });
    const orderId = randomUUID();
    const inserted = await tx.$queryRaw<OrderDbRow[]>`
      INSERT INTO "Order"
        ("id", "userId", "confirmationId", "restaurantId", "itemsJson", "totalAmount",
         status, "placedAt", "estimatedMinutes", "etaSource", "cancelledAt")
      VALUES (
        ${orderId}, ${userId}, ${confirmation.id}, ${restaurant.id},
        ${JSON.stringify(snapshots)}::jsonb, ${total}, 'PLACED', ${cart.dbNow},
        ${eta.estimatedMinutes}, ${eta.etaSource}, NULL
      )
      RETURNING id, "userId", "confirmationId", "restaurantId", "itemsJson",
        "totalAmount", status, "placedAt", "estimatedMinutes", "etaSource",
        "cancelledAt", ${cart.dbNow}::timestamptz AS "dbNow"
    `;
    await tx.$executeRaw`
      UPDATE "OrderConfirmation"
      SET status = 'CONSUMED', "consumedAt" = ${cart.dbNow}
      WHERE id = ${confirmation.id}
    `;
    await tx.$executeRaw`
      DELETE FROM "CartItem" WHERE "cartId" = ${cart.id}
    `;
    await tx.$executeRaw`
      UPDATE "Cart"
      SET "restaurantId" = NULL, version = version + 1,
        "cartHash" = ${EMPTY_CART_HASH}, "updatedAt" = ${cart.dbNow}
      WHERE id = ${cart.id}
    `;

    return {
      kind: "order" as const,
      order: orderResponse(inserted[0]),
      replay: false,
    };
  }, { maxWait: 10_000, timeout: 30_000 }));

  if (result.kind === "failure") {
    const code = result.code;
    if (code === "HIGH_VALUE_CONFIRMATION_REQUIRED") {
      throw new OrderServiceError(code, 409);
    }
    if (code === "RESTAURANT_CLOSED") throw new OrderServiceError(code, 409);
    throw new OrderServiceError("CONFIRMATION_NOT_FOUND", 404);
  }
  return { ...result.order, idempotent_replay: result.replay };
}

export async function track_order(orderId: string, userId: string) {
  const rows = await prisma.$queryRaw<OrderDbRow[]>`
    SELECT id, "userId", "confirmationId", "restaurantId", "itemsJson",
      "totalAmount", status, "placedAt", "estimatedMinutes", "etaSource",
      "cancelledAt", NOW() AS "dbNow"
    FROM "Order"
    WHERE id = ${orderId} AND "userId" = ${userId}
  `;
  if (!rows[0]) throw new OrderServiceError("ORDER_NOT_FOUND", 404);
  return orderResponse(rows[0]);
}

export async function cancel_order(orderId: string, userId: string) {
  return prisma.$transaction(async (tx) => {
    const orders = await tx.$queryRaw<Array<{
      id: string;
      status: string;
      placedAt: Date;
      estimatedMinutes: number;
      dbNow: Date;
    }>>`
      SELECT id, status, "placedAt", "estimatedMinutes", NOW() AS "dbNow"
      FROM "Order"
      WHERE id = ${orderId} AND "userId" = ${userId}
      FOR UPDATE
    `;
    const order = orders[0];
    if (!order) throw new OrderServiceError("ORDER_NOT_FOUND", 404);
    if (order.status === "CANCELLED") {
      throw new OrderServiceError("ORDER_ALREADY_CANCELLED", 409);
    }

    const projectedStatus = projectOrderStatus(
      order.placedAt,
      order.dbNow,
      order.estimatedMinutes,
    );
    if (!["PLACED", "ACCEPTED", "PREPARING"].includes(projectedStatus)) {
      throw new OrderServiceError("ORDER_NOT_CANCELLABLE", 409);
    }
    await tx.$executeRaw`
      UPDATE "Order" SET status = 'CANCELLED', "cancelledAt" = ${order.dbNow}
      WHERE id = ${order.id}
    `;
    return { order_id: order.id, status: "CANCELLED", cancelled_at: order.dbNow };
  }, { maxWait: 10_000, timeout: 30_000 });
}

export async function confirmHighValue(confirmationId: string, userId: string) {
  return withBoundedTransactionRetry(() => prisma.$transaction(async (tx) => {
    const cart = await ensureAndLockCart(tx, userId);
    const confirmations = await tx.$queryRaw<LockedConfirmation[]>`
      SELECT id, "userId", "cartId", "cartVersion", "cartHash", "totalAmount",
        status, "requiresHighValueConsent", "highValueConfirmed", "expiresAt"
      FROM "OrderConfirmation"
      WHERE id = ${confirmationId}
      FOR UPDATE
    `;
    const confirmation = confirmations[0];
    if (
      !confirmation ||
      confirmation.userId !== userId ||
      confirmation.cartId !== cart.id ||
      confirmation.status !== "PENDING" ||
      cart.dbNow >= confirmation.expiresAt ||
      !confirmation.requiresHighValueConsent
    ) {
      throw new OrderServiceError("CONFIRMATION_NOT_FOUND", 404);
    }

    await tx.$executeRaw`
      UPDATE "OrderConfirmation"
      SET "highValueConfirmed" = true, "highValueConfirmedAt" = ${cart.dbNow}
      WHERE id = ${confirmation.id}
    `;
    return {
      confirmation_id: confirmation.id,
      high_value_confirmed: true,
      high_value_confirmed_at: cart.dbNow,
    };
  }, { maxWait: 10_000, timeout: 30_000 }));
}
