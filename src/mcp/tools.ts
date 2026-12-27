import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuthUser } from "../lib/auth.js";
import {
  cancel_order,
  place_order,
  preview_order,
  track_order,
} from "../services/order.service.js";
import { addToCart, getCart } from "../services/cart.service.js";
import { get_menu, search_restaurants } from "../services/catalog.service.js";

export const TOOL_SCHEMAS = {
  search_restaurants: z.object({
    restaurant_id: z.string().optional(),
    query: z.string().optional(),
    cuisine: z.string().optional(),
    min_rating: z.number().min(0).max(5).optional(),
    budget: z.number().int().nonnegative().optional(),
    is_open: z.boolean().optional(),
  }).strict(),
  get_menu: z.object({ restaurant_id: z.string().min(1) }).strict(),
  add_to_cart: z.object({
    dish_id: z.string().min(1),
    quantity: z.number().int().nonnegative(),
    replace_dish_id: z.string().min(1).optional(),
  }).strict(),
  view_cart: z.object({}).strict(),
  preview_order: z.object({}).strict(),
  place_order: z.object({ confirmation_id: z.string().min(1) }).strict(),
  track_order: z.object({ order_id: z.string().min(1) }).strict(),
  cancel_order: z.object({ order_id: z.string().min(1) }).strict(),
};

export const TOOL_DESCRIPTIONS = {
  search_restaurants: "Find open restaurants and dishes in the authenticated user's city and budget. City, diet, and allergens are implicit profile constraints; do not pass them as arguments.",
  get_menu: "Show a restaurant menu filtered by the authenticated user's diet and allergens.",
  add_to_cart: "Add, remove, or atomically replace a dish in the authenticated user's cart.",
  view_cart: "View the authenticated user's live cart.",
  preview_order: "Create an expiring confirmation preview for the current non-empty cart.",
  place_order: "Place an order using a confirmation_id after the user confirms the preview.",
  track_order: "Track an order owned by the authenticated user.",
  cancel_order: "Cancel an eligible order owned by the authenticated user.",
};

export type TwiggyToolName = keyof typeof TOOL_SCHEMAS;

export function createToolHandlers(user: AuthUser) {
  return {
    search_restaurants: (args: z.infer<typeof TOOL_SCHEMAS.search_restaurants>) =>
      search_restaurants(user, {
        restaurantId: args.restaurant_id,
        query: args.query,
        cuisine: args.cuisine,
        minRating: args.min_rating,
        budget: args.budget,
        isOpen: args.is_open,
      }),
    get_menu: (args: z.infer<typeof TOOL_SCHEMAS.get_menu>) =>
      get_menu(user, args.restaurant_id),
    add_to_cart: (args: z.infer<typeof TOOL_SCHEMAS.add_to_cart>) =>
      addToCart(user, {
        dishId: args.dish_id,
        quantity: args.quantity,
        replaceDishId: args.replace_dish_id,
      }),
    view_cart: () => getCart(user.id),
    preview_order: () => preview_order(user.id),
    place_order: (args: z.infer<typeof TOOL_SCHEMAS.place_order>) =>
      place_order(user.id, args.confirmation_id),
    track_order: (args: z.infer<typeof TOOL_SCHEMAS.track_order>) =>
      track_order(args.order_id, user.id),
    cancel_order: (args: z.infer<typeof TOOL_SCHEMAS.cancel_order>) =>
      cancel_order(args.order_id, user.id),
  };
}

export async function executeToolCall(
  user: AuthUser,
  name: string,
  input: unknown,
): Promise<unknown> {
  const handlers = createToolHandlers(user);
  switch (name) {
    case "search_restaurants":
      return handlers.search_restaurants(TOOL_SCHEMAS.search_restaurants.parse(input));
    case "get_menu":
      return handlers.get_menu(TOOL_SCHEMAS.get_menu.parse(input));
    case "add_to_cart":
      return handlers.add_to_cart(TOOL_SCHEMAS.add_to_cart.parse(input));
    case "view_cart":
      TOOL_SCHEMAS.view_cart.parse(input);
      return handlers.view_cart();
    case "preview_order":
      TOOL_SCHEMAS.preview_order.parse(input);
      return handlers.preview_order();
    case "place_order":
      return handlers.place_order(TOOL_SCHEMAS.place_order.parse(input));
    case "track_order":
      return handlers.track_order(TOOL_SCHEMAS.track_order.parse(input));
    case "cancel_order":
      return handlers.cancel_order(TOOL_SCHEMAS.cancel_order.parse(input));
    default:
      throw new Error("UNKNOWN_TOOL");
  }
}

async function asMcpResult(operation: () => Promise<unknown>) {
  try {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(await operation()) }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "TOOL_FAILED";
    return {
      isError: true,
      content: [{ type: "text" as const, text: message }],
    };
  }
}

export function createTwiggyMcpServer(user: AuthUser): McpServer {
  const server = new McpServer({ name: "twiggy-genie", version: "1.0.0" });
  const handlers = createToolHandlers(user);

  server.registerTool("search_restaurants", {
    description: TOOL_DESCRIPTIONS.search_restaurants,
    inputSchema: TOOL_SCHEMAS.search_restaurants,
  }, (args) => asMcpResult(() => handlers.search_restaurants(args)));
  server.registerTool("get_menu", {
    description: TOOL_DESCRIPTIONS.get_menu,
    inputSchema: TOOL_SCHEMAS.get_menu,
  }, (args) => asMcpResult(() => handlers.get_menu(args)));
  server.registerTool("add_to_cart", {
    description: TOOL_DESCRIPTIONS.add_to_cart,
    inputSchema: TOOL_SCHEMAS.add_to_cart,
  }, (args) => asMcpResult(() => handlers.add_to_cart(args)));
  server.registerTool("view_cart", {
    description: TOOL_DESCRIPTIONS.view_cart,
    inputSchema: TOOL_SCHEMAS.view_cart,
  }, () => asMcpResult(() => handlers.view_cart()));
  server.registerTool("preview_order", {
    description: TOOL_DESCRIPTIONS.preview_order,
    inputSchema: TOOL_SCHEMAS.preview_order,
  }, () => asMcpResult(() => handlers.preview_order()));
  server.registerTool("place_order", {
    description: TOOL_DESCRIPTIONS.place_order,
    inputSchema: TOOL_SCHEMAS.place_order,
  }, (args) => asMcpResult(() => handlers.place_order(args)));
  server.registerTool("track_order", {
    description: TOOL_DESCRIPTIONS.track_order,
    inputSchema: TOOL_SCHEMAS.track_order,
  }, (args) => asMcpResult(() => handlers.track_order(args)));
  server.registerTool("cancel_order", {
    description: TOOL_DESCRIPTIONS.cancel_order,
    inputSchema: TOOL_SCHEMAS.cancel_order,
  }, (args) => asMcpResult(() => handlers.cancel_order(args)));

  return server;
}
