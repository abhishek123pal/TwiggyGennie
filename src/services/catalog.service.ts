import { DietType, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { AuthUser } from "../lib/auth.js";
import { sanitizeLabel, toSafeAlternative, wrapUntrustedData } from "../lib/security.js";

type CatalogUser = Pick<AuthUser, "id" | "diet" | "allergens" | "city" | "budget">;

export type RestaurantSearchFilters = {
  isOpen?: boolean;
  cuisine?: string;
  minRating?: number;
  budget?: number;
  restaurantId?: string;
  query?: string;
};

const jainExcludedTags = new Set([
  "onion",
  "garlic",
  "root_veg",
  "root_vegetable",
  "root_vegetables",
  "potato",
  "carrot",
  "radish",
  "beetroot",
  "turnip",
  "ginger",
  "turmeric",
]);

function normalizedTag(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function dishMatchesProfile(
  dish: { dietType: DietType; jainFriendly: boolean; allergens: string[] },
  user: Pick<CatalogUser, "diet" | "allergens">,
): boolean {
  const dishDiet = dish.dietType;
  const dietAllowed =
    user.diet === "nonveg" ||
    (user.diet === "eggetarian" && dishDiet !== "nonveg") ||
    (user.diet === "veg" && dishDiet === "veg") ||
    (user.diet === "jain" && dishDiet === "veg" && dish.jainFriendly);
  if (!dietAllowed) return false;

  const excludedAllergens = new Set(user.allergens.map(normalizedTag));
  if (user.diet === "jain") {
    for (const tag of jainExcludedTags) excludedAllergens.add(tag);
  }
  return !dish.allergens.some((allergen) => excludedAllergens.has(normalizedTag(allergen)));
}

export async function search_restaurants(
  user: CatalogUser,
  filters: RestaurantSearchFilters = {},
) {
  const maxBudget = Math.min(filters.budget ?? user.budget, user.budget);
  const where: Prisma.RestaurantWhereInput = {
    city: user.city,
    isOpen: filters.isOpen ?? true,
    ...(filters.cuisine ? { cuisine: { contains: filters.cuisine, mode: "insensitive" } } : {}),
    ...(filters.minRating !== undefined ? { rating: { gte: filters.minRating } } : {}),
    ...(filters.restaurantId ? { id: filters.restaurantId } : {}),
    ...(filters.query
      ? {
          OR: [
            { name: { contains: filters.query, mode: "insensitive" } },
            { cuisine: { contains: filters.query, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  if (filters.restaurantId) {
    const requested = await prisma.restaurant.findFirst({
      where: { id: filters.restaurantId, city: user.city, isOpen: false },
    });
    if (requested) {
      const candidates = await prisma.dish.findMany({
        where: {
          restaurant: { city: user.city, isOpen: true },
          price: { lte: maxBudget },
        },
        include: { restaurant: true },
        orderBy: [{ price: "asc" }, { id: "asc" }],
      });
      const alternatives = candidates.filter((dish) => dishMatchesProfile(dish, user)).slice(0, 5);
      return {
        message: `${sanitizeLabel(requested.name)} is currently closed.`,
        restaurants: [],
        safe_alternatives: alternatives.map((dish) => toSafeAlternative(dish, dish.restaurant)),
      };
    }
  }

  const candidates = await prisma.restaurant.findMany({
    where,
    include: { dishes: { where: { price: { lte: maxBudget } }, orderBy: { price: "asc" } } },
    orderBy: [{ rating: "desc" }, { id: "asc" }],
  });
  const restaurants = candidates
    .map((restaurant) => ({
      ...restaurant,
      dishes: restaurant.dishes.filter((dish) => dishMatchesProfile(dish, user)),
    }))
    .filter((restaurant) => restaurant.dishes.length > 0);
  return {
    message: null,
    restaurants: restaurants.map((restaurant) => ({
      id: restaurant.id,
      name: sanitizeLabel(restaurant.name),
      city: restaurant.city,
      cuisine: sanitizeLabel(restaurant.cuisine),
      description: wrapUntrustedData(restaurant.description),
      rating: restaurant.rating,
      is_open: restaurant.isOpen,
      price_band: restaurant.priceBand,
      lowest_dish_price: restaurant.dishes[0]?.price ?? null,
    })),
    safe_alternatives: [],
  };
}

export async function get_menu(
  user: CatalogUser,
  restaurantId: string,
) {
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurantId },
    include: {
      dishes: { orderBy: [{ name: "asc" }, { id: "asc" }] },
    },
  });
  if (!restaurant) throw new Error("RESTAURANT_NOT_FOUND");

  const allowed: typeof restaurant.dishes = [];
  const excluded: typeof restaurant.dishes = [];
  for (const dish of restaurant.dishes) {
    (dishMatchesProfile(dish, user) ? allowed : excluded).push(dish);
  }
  const alternatives = excluded.length === 0
    ? []
    : (await prisma.dish.findMany({
        where: {
          restaurantId: { not: restaurant.id },
          price: { lte: user.budget },
          restaurant: { city: user.city, isOpen: true },
        },
        include: { restaurant: true },
        orderBy: [{ price: "asc" }, { id: "asc" }],
      }))
      .filter((dish) => dishMatchesProfile(dish, user))
      .slice(0, 5);

  return {
    restaurant: {
      id: restaurant.id,
      name: sanitizeLabel(restaurant.name),
      description: wrapUntrustedData(restaurant.description),
    },
    items: allowed.map((dish) => ({
      id: dish.id,
      name: sanitizeLabel(dish.name),
      restaurant_id: restaurant.id,
      restaurant_name: sanitizeLabel(restaurant.name),
      price: dish.price,
      diet_type: dish.dietType,
      jain_friendly: dish.jainFriendly,
      allergens: dish.allergens.map(sanitizeLabel),
      prep_minutes: dish.prepMinutes,
      spice_level: dish.spiceLevel,
      rating: dish.rating,
    })),
    safe_alternatives: alternatives.map((dish) => toSafeAlternative(dish, dish.restaurant)),
  };
}
