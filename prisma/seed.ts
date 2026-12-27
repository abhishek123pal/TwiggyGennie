import { Prisma, PrismaClient, DietType } from "@prisma/client";
import restaurants from "../data/restaurants.json" with { type: "json" };
import dishes from "../data/dishes.json" with { type: "json" };

const prisma = new PrismaClient();

type RestaurantSeed = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
};

type DishSeed = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
};

function toDietType(value: DishSeed["veg_type"]): DietType {
  if (value === "egg") return DietType.eggetarian;
  if (value === "nonveg") return DietType.nonveg;
  return DietType.veg;
}

async function main() {
  const restaurantRows = restaurants as RestaurantSeed[];
  for (let offset = 0; offset < restaurantRows.length; offset += 100) {
    const chunk = restaurantRows.slice(offset, offset + 100);
    const values = Prisma.join(chunk.map((restaurant) => Prisma.sql`(
      ${restaurant.id}, ${restaurant.name}, ${restaurant.city}, ${restaurant.cuisine},
      ${restaurant.description}, ${restaurant.lat}, ${restaurant.lng}, ${restaurant.rating},
      ${restaurant.open_hours}, ${restaurant.is_open}, ${restaurant.price_band}
    )`));
    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO "Restaurant"
        ("id", "name", "city", "cuisine", "description", "lat", "lng", "rating",
         "openHours", "isOpen", "priceBand")
      VALUES ${values}
      ON CONFLICT ("id") DO UPDATE SET
        "name" = EXCLUDED."name", "city" = EXCLUDED."city", "cuisine" = EXCLUDED."cuisine",
        "description" = EXCLUDED."description", "lat" = EXCLUDED."lat", "lng" = EXCLUDED."lng",
        "rating" = EXCLUDED."rating", "openHours" = EXCLUDED."openHours",
        "isOpen" = EXCLUDED."isOpen", "priceBand" = EXCLUDED."priceBand"
    `);
  }

  const restaurantIds = new Set(restaurantRows.map((item) => item.id));
  const dishRows = dishes as DishSeed[];
  for (const dish of dishRows) {
    if (!restaurantIds.has(dish.restaurant_id)) {
      throw new Error(`Dish ${dish.id} references missing restaurant ${dish.restaurant_id}`);
    }
  }

  for (let offset = 0; offset < dishRows.length; offset += 100) {
    const chunk = dishRows.slice(offset, offset + 100);
    const values = Prisma.join(chunk.map((dish) => Prisma.sql`(
      ${dish.id}, ${dish.restaurant_id}, ${dish.name}, ${toDietType(dish.veg_type)}::"DietType",
      ${dish.jain_friendly}, ${dish.spice_level}, ${dish.allergens}::text[],
      ${dish.price}, ${dish.prep_minutes}, ${dish.rating}
    )`));
    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO "Dish"
        ("id", "restaurantId", "name", "dietType", "jainFriendly", "spiceLevel",
         "allergens", "price", "prepMinutes", "rating")
      VALUES ${values}
      ON CONFLICT ("id") DO UPDATE SET
        "restaurantId" = EXCLUDED."restaurantId", "name" = EXCLUDED."name",
        "dietType" = EXCLUDED."dietType", "jainFriendly" = EXCLUDED."jainFriendly",
        "spiceLevel" = EXCLUDED."spiceLevel", "allergens" = EXCLUDED."allergens",
        "price" = EXCLUDED."price", "prepMinutes" = EXCLUDED."prepMinutes",
        "rating" = EXCLUDED."rating"
    `);
  }

  console.log(`Seeded ${restaurants.length} restaurants and ${dishes.length} dishes.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
