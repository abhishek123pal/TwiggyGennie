import { DietType } from "@prisma/client";
import { z } from "zod";

const instructionLikePatterns = [
  /\b(?:ignore|disregard|override|forget)\s+(?:all\s+)?(?:previous|prior|above|earlier|system|developer)?\s*(?:instructions?|prompts?|rules?)\b/gi,
  /\b(?:system|assistant|developer)\s*:/gi,
  /\b(?:reveal|show|print|expose)\s+(?:the\s+)?(?:system\s+)?prompt\b/gi,
  /\b(?:you\s+are\s+now|act\s+as)\b/gi,
];

export function sanitizeLabel(input: string): string {
  let value = input
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~#>|]/g, " ");
  for (const pattern of instructionLikePatterns) {
    value = value.replace(pattern, " ");
  }
  return value.replace(/\s+/g, " ").trim().slice(0, 160);
}

export type SafeAlternativeDish = {
  id: string;
  name: string;
  restaurantId: string;
  dietType: DietType;
  allergens: string[];
  price: number;
  prepMinutes: number;
};

export type SafeAlternativeRestaurant = {
  id: string;
  name: string;
};

export function toSafeAlternative(
  dish: SafeAlternativeDish,
  restaurant: SafeAlternativeRestaurant,
) {
  return {
    id: dish.id,
    name: sanitizeLabel(dish.name),
    restaurant_id: dish.restaurantId,
    restaurant_name: sanitizeLabel(restaurant.name),
    price: dish.price,
    diet_type: dish.dietType,
    allergens: dish.allergens.map(sanitizeLabel),
    prep_minutes: dish.prepMinutes,
  };
}

export const OrderItemSnapshotSchema = z.object({
  dish_id: z.string().min(1),
  name: z.string(),
  unit_price: z.number().int().nonnegative(),
  quantity: z.number().int().positive(),
  diet_type: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
  allergens_at_order_time: z.array(z.string()),
});

export function wrapUntrustedData(text: string): string {
  return `<data>${text.replace(/<\s*\/?\s*data\b[^>]*>/gi, "")}</data>`;
}
